/**
 * The checks scripts/verify-servers.sh runs against one real game server. It loads @kldzj/rcon by its own name: the
 * script copies this file into a scratch project where the package is installed from its tarball, as a user has it.
 *
 *   node run.mjs ready   waits until the server answers its protocol's cheapest request; exits 1 if it never does
 *   node run.mjs check   runs the server's checks and writes its section of FINDINGS.md
 *
 * verify-servers.sh sets the environment: VERIFY_SERVER (its name), VERIFY_PROFILE (minecraft, factorio, srcds,
 * source-game, goldsrc, quake3, battleye or webrcon), VERIFY_GAME (the preset, if any), VERIFY_PORT, VERIFY_PASSWORD,
 * VERIFY_CONTAINER, and for the report VERIFY_FINDINGS, VERIFY_TITLE, VERIFY_IMAGE, VERIFY_MEMORY, VERIFY_VERSION and
 * VERIFY_REVISION.
 *
 * Checks of the library go through connect() and send() only. The raw probes (RawSource, RawUdp, RawWebSocket) speak
 * the protocols without the library, to record what the server itself sends: they answer questions about the servers,
 * and are reported as `info`, never as a check of the library.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import { inspect, promisify } from 'node:util';
import { battleye, connect, quake3, RconError, source } from '@kldzj/rcon';

const execFileAsync = promisify(execFile);
const HOST = '127.0.0.1';

function setting(name, fallback) {
  const value = process.env[name] ?? fallback;
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
}

const SERVER = setting('VERIFY_SERVER');
const PROFILE = setting('VERIFY_PROFILE');
const PORT = Number(setting('VERIFY_PORT'));
const PASSWORD = setting('VERIFY_PASSWORD');
/** A wrong password as long as the right one: BattlEye answers no login with a password over 32 bytes. */
const WRONG_PASSWORD = `${PASSWORD.slice(0, -1)}${PASSWORD.endsWith('x') ? 'y' : 'x'}`;
const CONTAINER = setting('VERIFY_CONTAINER');
const GAME = process.env.VERIFY_GAME || undefined;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

/** Resolves or rejects as `promise` does, but rejects once `ms` passed: no wait in this file is without a limit. */
async function within(ms, what, promise) {
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: no result within ${seconds(ms)}`)), ms);
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function docker(...args) {
  const { stdout } = await execFileAsync('docker', args, { timeout: 180_000, maxBuffer: 256 * 1024 * 1024 });
  return stdout.trim();
}

// ---------------------------------------------------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------------------------------------------------

/** @type {{ name: string, status: 'pass' | 'fail' | 'info', detail: string }[]} */
const results = [];
const notes = [];

/** The password never goes into the output, even from a raw packet. */
function scrub(text) {
  return String(text).split(PASSWORD).join('<password>');
}

function oneLine(text) {
  return scrub(text).replace(/\r?\n/g, '⏎').replace(/[\x00-\x08\x0b-\x1f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

function record(name, status, detail) {
  results.push({ name, status, detail: oneLine(detail) });
  console.log(`[${status}] ${name}: ${oneLine(detail)}`);
}

function note(text) {
  notes.push(oneLine(text));
  console.log(`[note] ${oneLine(text)}`);
}

class Mismatch extends Error {
  name = 'Mismatch';
}

function expect(condition, message) {
  if (!condition) throw new Mismatch(message);
}

function describe(error) {
  if (error instanceof RconError) return `RconError ${error.code}: ${error.message}`;
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

/**
 * Runs a check and records it: `pass` when `fn` resolves (or whatever status it resolves with), `fail` when it throws
 * or takes longer than `limit`. Resolves with what `fn` resolved with, or undefined after a failure.
 */
async function check(name, fn, limit = 180_000) {
  const started = Date.now();
  try {
    const outcome = (await within(limit, name, fn())) ?? {};
    record(name, outcome.status ?? 'pass', `${outcome.detail ?? ''} [${seconds(Date.now() - started)}]`);
    return outcome;
  } catch (error) {
    record(name, 'fail', `${describe(error)} [${seconds(Date.now() - started)}]`);
    return undefined;
  }
}

/** A reply check: true, or why the reply is wrong. Both texts are compared after `normalize`. */
function exactly(expected, normalize = (text) => text) {
  const want = normalize(expected);
  return (raw) => {
    const reply = normalize(raw);
    if (reply === want) return true;
    let at = 0;
    while (at < reply.length && reply[at] === want[at]) at++;
    return (
      `got ${reply.length} chars, expected ${want.length}; they differ from char ${at}: ` +
      `${JSON.stringify(reply.slice(at, at + 40))} instead of ${JSON.stringify(want.slice(at, at + 40))}`
    );
  };
}

/** The reply names `token` and no other token of the same kind. */
function mentions(token) {
  const kind = new RegExp(`${token.replace(/-\d+$/, '')}-\\d+\\b`, 'g');
  return (reply) => {
    const found = reply.match(kind) ?? [];
    if (found.length > 0 && found.every((t) => t === token)) return true;
    return `expected only ${token}, got ${JSON.stringify(reply.slice(0, 120))}`;
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Raw probes: the protocols without the library, to see what the server itself sends
// ---------------------------------------------------------------------------------------------------------------------

/** Collects what a socket receives; `quiet()` waits until nothing arrived for a while. */
class Collector {
  /** @type {{ at: number, data: any }[]} */
  items = [];
  #waiters = [];

  push(data) {
    this.items.push({ at: Date.now(), data });
    for (const wake of this.#waiters.splice(0)) wake();
  }

  /** Waits until nothing arrived for `idle` ms, or `max` ms passed; resolves with everything collected since `from`. */
  async quiet(idle, max, from = 0) {
    const started = Date.now();
    const deadline = started + max;
    for (;;) {
      const last = Math.max(started, this.items.at(-1)?.at ?? 0);
      const wait = Math.min(last + idle, deadline) - Date.now();
      if (wait <= 0) return this.items.slice(from);
      await this.#nap(wait);
    }
  }

  /** Waits for an item that `test` accepts, at most `max` ms; resolves with it, or undefined. */
  async until(test, max) {
    const deadline = Date.now() + max;
    for (let seen = 0; ; ) {
      for (; seen < this.items.length; seen++) if (test(this.items[seen].data)) return this.items[seen].data;
      const wait = deadline - Date.now();
      if (wait <= 0) return undefined;
      await this.#nap(wait);
    }
  }

  /** Sleeps `ms`, or until the next item arrives. */
  #nap(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.#waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

/** A Source rcon connection without the library: it logs every packet, and whether the server closed the connection. */
class RawSource {
  packets = new Collector();
  closed = false;
  #buffer = Buffer.alloc(0);

  static async open(limit = 5_000) {
    const socket = net.connect({ host: HOST, port: PORT });
    const raw = new RawSource(socket);
    await within(limit, 'a TCP connection', once(socket, 'connect'));
    return raw;
  }

  constructor(socket) {
    this.socket = socket;
    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('close', () => {
      this.closed = true;
      this.packets.push({ closed: true });
    });
    socket.on('error', () => {});
  }

  static packet(id, type, body) {
    const bytes = Buffer.from(body, 'utf8');
    const packet = Buffer.alloc(bytes.length + 14);
    packet.writeInt32LE(bytes.length + 10, 0);
    packet.writeInt32LE(id, 4);
    packet.writeInt32LE(type, 8);
    bytes.copy(packet, 12);
    return packet;
  }

  write(...packets) {
    this.socket.write(Buffer.concat(packets));
  }

  /** Logs in; resolves with true when accepted, false when rejected. */
  async login(id = 1_000_001, limit = 5_000) {
    this.write(RawSource.packet(id, 3, PASSWORD));
    const answer = await this.packets.until((p) => p.closed || (p.type === 2 && (p.id === id || p.id === -1)), limit);
    if (!answer) throw new Error('no answer to the login');
    if (answer.closed) throw new Error('the server closed the connection during the login');
    return answer.id === id;
  }

  #onData(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    while (this.#buffer.length >= 4) {
      const size = this.#buffer.readInt32LE(0);
      if (size < 10 || size > 16 * 1024 * 1024) {
        this.packets.push({ invalid: size });
        this.socket.destroy();
        return;
      }
      if (this.#buffer.length < size + 4) break;
      const packet = this.#buffer.subarray(0, size + 4);
      this.#buffer = this.#buffer.subarray(size + 4);
      this.packets.push({ id: packet.readInt32LE(4), type: packet.readInt32LE(8), body: Buffer.from(packet.subarray(12, size + 2)) });
    }
  }

  close() {
    this.socket.destroy();
  }
}

/**
 * A WebSocket to Rust's WebRCON without the library: the handshake by hand, then every text message parsed, and
 * whatever came instead of a handshake's answer. Frames it sends are masked; it doesn't answer pings on its own.
 */
class RawWebSocket {
  /** The bytes before the handshake's answer ended, or all of them if it never did. */
  head = Buffer.alloc(0);
  answered = false;
  /** Each frame: `{ opcode, payload }`; `{ upgraded }` for the handshake's answer; `{ closed: true, at }` at the end. */
  frames = new Collector();
  #buffer = Buffer.alloc(0);

  static async open(password = PASSWORD, limit = 5_000, paced = true) {
    if (paced) await pace();
    const socket = net.connect({ host: HOST, port: PORT });
    const raw = new RawWebSocket(socket);
    await within(limit, 'a TCP connection', once(socket, 'connect'));
    raw.connectedAt = Date.now();
    const key = randomBytes(16).toString('base64');
    socket.write(
      `GET /${encodeURIComponent(password)} HTTP/1.1\r\nHost: ${HOST}:${PORT}\r\nUpgrade: websocket\r\n` +
        `Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    return raw;
  }

  constructor(socket) {
    this.socket = socket;
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('close', () => this.frames.push({ closed: true, at: Date.now() }));
    socket.on('error', (error) => (this.error = error.code ?? error.message));
  }

  /** Waits for the handshake's answer: true for a 101, false when the connection closed or answered otherwise. */
  async handshake(limit = 5_000) {
    const outcome = await this.frames.until((f) => f.closed || f.upgraded !== undefined, limit);
    return outcome?.upgraded === true;
  }

  send(opcode, payload) {
    const body = Buffer.from(payload);
    const length = body.length < 126 ? Buffer.of(0x80 | body.length) : Buffer.of(0x80 | 126, body.length >> 8, body.length & 0xff);
    const mask = randomBytes(4);
    this.socket.write(Buffer.concat([Buffer.of(0x80 | opcode), length, mask, body.map((byte, i) => byte ^ mask[i % 4])]));
  }

  command(identifier, message) {
    this.send(1, JSON.stringify({ Identifier: identifier, Message: message, Name: 'WebRcon' }));
  }

  /** The text messages so far, parsed. */
  messages(from = 0) {
    return this.frames.items.slice(from).filter((f) => f.data.opcode === 1).map((f) => JSON.parse(f.data.payload.toString('utf8')));
  }

  #onData(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    if (!this.answered) {
      const end = this.#buffer.indexOf('\r\n\r\n');
      if (end === -1) {
        this.head = Buffer.from(this.#buffer);
        return;
      }
      this.head = this.#buffer.subarray(0, end);
      this.#buffer = this.#buffer.subarray(end + 4);
      this.answered = true;
      this.frames.push({ upgraded: /^HTTP\/1\.1 101/.test(this.head.toString('latin1')) });
    }
    while (this.#buffer.length >= 2) {
      let length = this.#buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) [length, offset] = [this.#buffer.length >= 4 ? this.#buffer.readUInt16BE(2) : Infinity, 4];
      else if (length === 127) [length, offset] = [this.#buffer.length >= 10 ? Number(this.#buffer.readBigUInt64BE(2)) : Infinity, 10];
      if (this.#buffer.length < offset + length) return;
      this.frames.push({ opcode: this.#buffer[0] & 0x0f, payload: Buffer.from(this.#buffer.subarray(offset, offset + length)) });
      this.#buffer = this.#buffer.subarray(offset + length);
    }
  }

  close() {
    this.socket.destroy();
  }
}

function oob(text) {
  return Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xff]), Buffer.isBuffer(text) ? text : Buffer.from(text, 'latin1')]);
}

/** A UDP socket to the server without the library. */
class RawUdp {
  packets = new Collector();
  errors = [];

  static async open() {
    const socket = dgram.createSocket('udp4');
    const raw = new RawUdp(socket);
    await new Promise((resolve, reject) => socket.connect(PORT, HOST, (error) => (error ? reject(error) : resolve())));
    return raw;
  }

  constructor(socket) {
    this.socket = socket;
    socket.on('message', (data) => this.packets.push(data));
    socket.on('error', (error) => this.errors.push(error.code ?? error.message));
  }

  send(data) {
    this.socket.send(data);
  }

  close() {
    try {
      this.socket.close();
    } catch {}
  }
}

/**
 * A GoldSrc split fragment's header: GoldSrc's, 9 bytes with the number and the count in one byte, or Sven Co-op's,
 * 10 bytes with the count, then the number. A GoldSrc byte 8 is under 16 only in a first fragment, whose byte 9 is the
 * packet's own 0xFF.
 */
function splitHeader(d) {
  return d.length >= 10 && d[8] < 16 && d[9] < d[8]
    ? { layout: 'sven', count: d[8], number: d[9], size: 10 }
    : { layout: 'goldsrc', count: d[8] & 0x0f, number: d[8] >> 4, size: 9 };
}

/** What a datagram is, for the report: its length, and its first bytes as text. */
function datagram(data) {
  const split = data.readInt32LE(0) === -2 ? splitHeader(data) : undefined;
  const kind = split ? `split ${split.number}/${split.count} (${split.layout} header) seq ${data.readInt32LE(4)}` : 'oob';
  const text = data.subarray(4, 4 + 48).toString('latin1');
  return `${data.length} B ${kind} ${JSON.stringify(scrub(text))}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Readiness: the cheapest request each protocol has
// ---------------------------------------------------------------------------------------------------------------------

/** When readyOnce() last sent the password to a GoldSrc server. */
let lastGoldSrcLogin = 0;

async function readyOnce() {
  if (PROFILE === 'goldsrc') {
    // Ready once it takes the password, which says the command line set it. At most one try in 10 s: five wrong
    // ones in 30 s get the address banned (sv_rcon_minfailures, sv_rcon_minfailuretime).
    const raw = await RawUdp.open();
    try {
      raw.send(oob('challenge rcon\n'));
      const answer = await raw.packets.until((d) => d.includes('challenge rcon'), 3_000);
      if (answer === undefined) return false;
      if (Date.now() - lastGoldSrcLogin < 10_000) return false;
      lastGoldSrcLogin = Date.now();
      const challenge = /challenge rcon (\d+)/.exec(answer.toString('latin1'))[1];
      raw.send(oob(`rcon ${challenge} "${PASSWORD}" echo rcon-ready`));
      const reply = await raw.packets.until((d) => d.includes('rcon-ready') || d.includes('Bad rcon_password'), 3_000);
      return reply !== undefined && reply.includes('rcon-ready');
    } finally {
      raw.close();
    }
  }
  if (PROFILE === 'quake3') {
    const raw = await RawUdp.open();
    try {
      raw.send(oob('getinfo ready'));
      return (await raw.packets.until((d) => d.includes('infoResponse'), 3_000)) !== undefined;
    } finally {
      raw.close();
    }
  }
  if (PROFILE === 'battleye') {
    const raw = await RawBattlEye.open();
    try {
      return (await raw.login(PASSWORD, 3_000)) === 1;
    } finally {
      raw.logout();
      raw.close();
    }
  }
  if (PROFILE === 'webrcon') {
    // A wrong password and a server not listening yet look the same through Docker's proxy: a connection closed
    // without an answer. So this waits for the handshake to succeed, and never concludes the password is wrong. Rust
    // takes WebRCON connections, and answers a few commands, minutes before it has loaded its world, then answers
    // nothing while it does: it is ready once its log says so.
    const raw = await RawWebSocket.open();
    try {
      if (!(await raw.handshake(5_000))) return false;
    } finally {
      raw.close();
    }
    return (await docker('logs', CONTAINER)).includes('Server startup complete');
  }
  const raw = await RawSource.open(3_000);
  try {
    if (await raw.login(1_000_001, 5_000)) return true;
    throw new Error('the server rejected the password');
  } finally {
    raw.close();
  }
}

async function waitReady(limit) {
  const deadline = Date.now() + limit;
  let last = 'no attempt';
  while (Date.now() < deadline) {
    try {
      if (await within(10_000, 'one readiness probe', readyOnce())) return;
    } catch (error) {
      last = describe(error);
      if (last.includes('rejected the password')) throw error;
    }
    await sleep(2_000);
  }
  throw new Error(`the server did not answer within ${seconds(limit)} (last: ${last})`);
}

// ---------------------------------------------------------------------------------------------------------------------
// Checks every server gets
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Waits until a new connection may go: Rust closes, without an answer, a WebRCON connection past 5 in 5 seconds from
 * one address (scripts/verify-servers/FINDINGS.md), so for webrcon they go at least 1.1 s apart. Other servers: at
 * once.
 */
let lastConnection = 0;
async function pace() {
  if (PROFILE !== 'webrcon') return;
  const wait = lastConnection + 1_100 - Date.now();
  if (wait > 0) await sleep(wait);
  lastConnection = Date.now();
}

/** connect(), paced. Every connection the checks open goes through this. */
async function connectPaced(options) {
  await pace();
  return connect(options);
}

/** connect() options for the server: its preset if it has one, else the given protocol. */
function target(protocol) {
  return GAME ? { game: GAME, port: PORT } : { protocol, port: PORT };
}

function open(t, extra = {}) {
  return connectPaced({ ...t, host: HOST, password: PASSWORD, reconnect: false, ...extra });
}

async function checkLogin(t) {
  return check('login', async () => {
    const started = Date.now();
    const rcon = await open(t);
    const took = Date.now() - started;
    const state = rcon.state;
    await rcon.close();
    return { detail: `connect() resolved in ${took} ms, state ${state}` };
  });
}

async function checkWrongPassword(t, code = 'auth') {
  return check(`wrong password gives ${code}`, async () => {
    try {
      const rcon = await connectPaced({ ...t, host: HOST, password: WRONG_PASSWORD, reconnect: false });
      await rcon.close();
    } catch (error) {
      const dump = [inspect(error, { depth: Infinity, showHidden: true }), error?.stack, String(error?.cause)].join('\n');
      expect(!dump.includes(PASSWORD) && !dump.includes(WRONG_PASSWORD), 'the error shows the password');
      expect(error instanceof RconError && error.code === code, `expected ${code}, got ${describe(error)}`);
      return { detail: `connect() rejected: ${describe(error)}; no password in the error, its stack or its cause` };
    }
    throw new Mismatch('connect() resolved with a wrong password');
  });
}

/** Sends every command at once and checks each reply. */
async function checkBurst(rcon, name, commands, limit) {
  return check(
    name,
    async () => {
      const started = Date.now();
      const settled = await Promise.allSettled(commands.map(({ command, timeout }) => rcon.send(command, { timeout })));
      const took = Date.now() - started;
      const wrong = [];
      settled.forEach((result, i) => {
        if (result.status === 'rejected') wrong.push(`#${i} ${JSON.stringify(commands[i].command.slice(0, 40))}: ${describe(result.reason)}`);
        else {
          const verdict = commands[i].accept(result.value);
          if (verdict !== true) wrong.push(`#${i} ${JSON.stringify(commands[i].command.slice(0, 40))}: ${verdict}`);
        }
      });
      expect(wrong.length === 0, `${wrong.length} of ${commands.length} wrong: ${wrong.slice(0, 4).join('; ')}`);
      const bytes = settled.reduce((sum, r) => sum + Buffer.byteLength(r.value), 0);
      return { detail: `${commands.length} commands sent at once, each got its own reply (${bytes} bytes in all) in ${seconds(took)}` };
    },
    limit,
  );
}

/**
 * The server stops and starts again: `disconnect`, then `reconnect`, and a command after it works. A UDP protocol only
 * notices the server is gone when a command goes unanswered, so `drive` is sent until the disconnect.
 */
async function checkRestart(t, { drive, probe, startLimit = 300_000, probeTimeout = 30_000 }) {
  return check(
    'restart: disconnect, then reconnect',
    async () => {
      const rcon = await connectPaced({ ...t, host: HOST, password: PASSWORD, reconnect: { initialDelay: 1_000, maxDelay: 5_000 } });
      const started = Date.now();
      const log = [];
      const at = () => seconds(Date.now() - started);
      rcon.on('disconnect', (error) => log.push(`disconnect (${error.code}) at ${at()}`));
      rcon.on('reconnect', () => log.push(`reconnect at ${at()}`));
      rcon.on('close', (error) => log.push(`close (${error?.code ?? 'by us'}) at ${at()}`));
      const disconnected = once(rcon, 'disconnect');
      const reconnected = once(rcon, 'reconnect');
      try {
        try {
          await docker('stop', '-t', '30', CONTAINER);
          log.push(`stopped at ${at()}`);
          let driving = drive !== undefined;
          const driver = (async () => {
            while (driving && rcon.state === 'open') await rcon.send(drive, { timeout: 5_000 }).catch(() => {});
          })();
          try {
            await within(90_000, 'the disconnect event', disconnected);
          } finally {
            driving = false;
          }
          await within(15_000, 'the last driving command', driver);
        } finally {
          await docker('start', CONTAINER);
          log.push(`started at ${at()}`);
        }
        await within(startLimit, 'the reconnect event', reconnected);
        const verdict = probe.accept(await rcon.send(probe.command, { timeout: probeTimeout }));
        expect(verdict === true, `after the reconnect: ${verdict}; events: ${log.join(', ')}`);
        return { detail: `${log.join(', ')}; a command after it got its own reply` };
      } catch (error) {
        if (error instanceof Error) error.message += `; events: ${log.join(', ')}`;
        throw error;
      } finally {
        await rcon.close();
      }
    },
    startLimit + probeTimeout + 180_000,
  );
}

/** The server restarts while the connection is idle; the next command still gets its reply, with no event. */
async function checkIdleRestart(rcon, probe) {
  return check(
    'restart while idle: the next command still works, without a disconnect',
    async () => {
      const events = [];
      const onDisconnect = (error) => events.push(`disconnect (${error.code})`);
      const onReconnect = () => events.push('reconnect');
      rcon.on('disconnect', onDisconnect);
      rcon.on('reconnect', onReconnect);
      try {
        await docker('restart', '-t', '30', CONTAINER);
        await waitReady(300_000);
        const verdict = probe.accept(await rcon.send(probe.command, { timeout: 30_000 }));
        expect(verdict === true, verdict);
        expect(events.length === 0, `events: ${events.join(', ')}`);
        return { detail: 'the command after the restart got its own reply; no disconnect or reconnect' };
      } finally {
        rcon.off('disconnect', onDisconnect);
        rcon.off('reconnect', onReconnect);
      }
    },
    420_000,
  );
}

/** Raw Source: is the empty RESPONSE_VALUE answered, written with the command (as the library does) and on its own? */
async function probeMarker(command) {
  return check('raw: does the server answer the empty marker packet?', async () => {
    const parts = [];
    let answered = 0;
    for (const together of [true, false]) {
      const raw = await RawSource.open();
      try {
        expect(await raw.login(), 'login rejected');
        const from = raw.packets.items.length;
        const exec = RawSource.packet(11, 2, command);
        const marker = RawSource.packet(12, 0, '');
        if (together) raw.write(exec, marker);
        else {
          raw.write(exec);
          await sleep(300);
          raw.write(marker);
        }
        const got = await raw.packets.quiet(1_500, 8_000, from);
        const seen = got.map(({ data: p }) =>
          p.closed ? 'closed' : p.invalid !== undefined ? `invalid size ${p.invalid}` : `id ${p.id} type ${p.type} ${p.body.length} B ${JSON.stringify(p.body.subarray(0, 24).toString('latin1'))}`,
        );
        if (got.some(({ data: p }) => p.id === 12)) answered++;
        parts.push(`${together ? 'in one write' : 'in two writes'}: ${seen.join(' | ') || 'nothing'}`);
      } finally {
        raw.close();
      }
    }
    return { status: 'info', detail: `${answered === 2 ? 'answered' : answered === 0 ? 'NOT answered' : 'answered once'}; ${parts.join('; ')}` };
  });
}

/** Every packet in `got`, in order: its id, type, length and the start of its body, as probeMarker shows them. */
function rawPackets(got) {
  return got.map(({ data: p }) =>
    p.closed ? 'closed' : p.invalid !== undefined ? `invalid size ${p.invalid}` : `id ${p.id} type ${p.type} ${p.body.length} B ${JSON.stringify(p.body.subarray(0, 24).toString('latin1'))}`,
  ).join(' | ') || 'nothing';
}

/**
 * Raw Source: what the server sends for commands that print nothing, each followed by the empty marker packet as
 * marker mode sends it, written together and apart; then a burst of a quiet command, `status` and another quiet one,
 * each with its marker, in one write. Marker mode takes the first packet with a marker's id before any with its
 * command's own id for Counter-Strike 2's answers, so this shows whether srcds answers a quiet command with its own id.
 */
async function probeQuiet() {
  const quiet = ['sv_gravity 800', 'alias rcontest ""', 'sv_rcon_banpenalty 0', 'wait'];
  return check('raw: commands that print nothing, each followed by the empty marker packet: every packet, by id', async () => {
    const parts = [];
    let commands = 0;
    let ownFirst = 0;
    /** Whether the first packet of `got` with one of the two ids has the command's. */
    const firstIsOwn = (got, exec, marker) => got.find(({ data: p }) => p.id === exec || p.id === marker)?.data.id === exec;
    let id = 60;
    for (const together of [true, false]) {
      const raw = await RawSource.open();
      try {
        expect(await raw.login(), 'login rejected');
        for (const command of quiet) {
          const [exec, marker] = [++id, ++id];
          const from = raw.packets.items.length;
          if (together) raw.write(RawSource.packet(exec, 2, command), RawSource.packet(marker, 0, ''));
          else {
            raw.write(RawSource.packet(exec, 2, command));
            await sleep(300);
            raw.write(RawSource.packet(marker, 0, ''));
          }
          const got = await raw.packets.quiet(1_500, 8_000, from);
          commands++;
          if (firstIsOwn(got, exec, marker)) ownFirst++;
          parts.push(`${JSON.stringify(command)} (ids ${exec}, ${marker}) ${together ? 'in one write' : 'in two writes'}: ${rawPackets(got)}`);
        }
        if (together) {
          const burst = [quiet[0], 'status', quiet[1]].map((command) => ({ command, exec: ++id, marker: ++id }));
          const from = raw.packets.items.length;
          raw.write(...burst.flatMap(({ command, exec, marker }) => [RawSource.packet(exec, 2, command), RawSource.packet(marker, 0, '')]));
          const got = await raw.packets.quiet(1_500, 8_000, from);
          for (const { command, exec, marker } of burst) {
            if (command === 'status') continue;
            commands++;
            if (firstIsOwn(got, exec, marker)) ownFirst++;
          }
          const ids = burst.map(({ command, exec, marker }) => `${JSON.stringify(command)} ${exec}, ${marker}`).join('; ');
          parts.push(`burst in one write (${ids}): ${rawPackets(got)}`);
        }
      } finally {
        raw.close();
      }
    }
    const verdict = `the command's own id came first for ${ownFirst} of ${commands} quiet commands`;
    return { status: 'info', detail: `${verdict}; ${parts.join('; ')}` };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Minecraft (vanilla and Paper)
// ---------------------------------------------------------------------------------------------------------------------

/** The most bytes in one marker's string: the summon command must stay within the 1,446-byte limit. */
const MAX_ELEMENT = 1_300;

/**
 * Replies of a chosen length. `data get storage` won't do: Paper prints at most six elements of a list or compound,
 * then `...`. So each reply is a set of marker entities, one string each in its `data`, printed one line per entity by
 * `execute ... as @e[...] run data get entity @s data.t`, which joins the lines; `sort=nearest` from 0 0 0 keeps them
 * in the order they were placed. calibrate() learns how a line wraps its string, and what joins the lines.
 */
class McStore {
  #rcon;
  /** @type {{ head: string, tail: string, quote: string, sep: string }} */
  format;

  constructor(rcon) {
    this.#rcon = rcon;
  }

  /** Keys are six characters, as entity tags. */
  get(key) {
    return `execute positioned 0 0 0 as @e[type=minecraft:marker,tag=${key},sort=nearest] run data get entity @s data.t`;
  }

  async set(key, elements) {
    await this.#rcon.send(`kill @e[type=minecraft:marker,tag=${key}]`);
    for (const [i, element] of elements.entries()) {
      const reply = await this.#rcon.send(`summon minecraft:marker ${i + 0.5} 0 0.5 {Tags:["${key}"],data:{t:"${element}"}}`);
      expect(/Summoned/.test(reply), `summon: ${JSON.stringify(reply.slice(0, 80))}`);
    }
    // Vanilla finds a new entity in a chunk only once the chunk ticks, a moment after `forceload` or the summon.
    const counted = `Test passed. Count: ${elements.length}`;
    for (let tries = 0; ; tries++) {
      const reply = await this.#rcon.send(`execute if entity @e[type=minecraft:marker,tag=${key}]`);
      if (reply === counted) return;
      expect(tries < 50, `the markers of ${key} never all showed up: ${JSON.stringify(reply)}`);
      await sleep(100);
    }
  }

  render(elements) {
    const { head, tail, quote, sep } = this.format;
    return elements.map((element) => head + quote + element + quote + tail).join(sep);
  }

  async calibrate() {
    // Markers stay in a chunk that is kept loaded, at x 0.5 to 15.5, z 0.5.
    await this.#rcon.send('forceload add 0 0');
    await this.set('cal001', ['Z']);
    const one = await this.#rcon.send(this.get('cal001'));
    await this.set('cal002', ['Z', 'Y']);
    const two = await this.#rcon.send(this.get('cal002'));
    const at = one.indexOf('"Z"') + 1;
    expect(at > 0, `unexpected reply: ${JSON.stringify(one)}`);
    const quote = one[at - 1];
    const head = one.slice(0, at - 1);
    const tail = one.slice(at + 2);
    const sep = two.slice(one.length, two.length - one.length);
    this.format = { head, tail, quote, sep };
    expect(this.render(['Z', 'Y']) === two, `unexpected reply for two markers: ${JSON.stringify(two)}`);
    expect(!head.includes('cal00'), 'the reply names the tag');
    return {
      detail: `one line per marker: ${JSON.stringify(head)} + its string in ${quote} + ${JSON.stringify(tail)}, lines joined by ${JSON.stringify(sep)}`,
    };
  }

  /** String lengths whose reply is exactly `bytes` long, as even as they can be. */
  lengths(bytes) {
    const line = Buffer.byteLength(this.format.head + this.format.tail) + 2;
    const sep = Buffer.byteLength(this.format.sep);
    for (let n = 1; n <= 16; n++) {
      const content = bytes - n * line - (n - 1) * sep;
      if (content < n) break;
      if (content > n * MAX_ELEMENT) continue;
      return Array.from({ length: n }, (_, i) => Math.floor(content / n) + (i < content % n ? 1 : 0));
    }
    throw new Mismatch(`no reply of ${bytes} bytes can be built`);
  }

  /** ASCII strings of these lengths; `seed` varies the letters, so that different replies differ. */
  fill(lengths, seed) {
    const letters = 'abcdefghijklmnopqrstuvwxyz';
    return lengths.map((length, i) => {
      let element = '';
      for (let j = 0; j < length; j++) element += letters[(seed + i * 7 + Math.floor(j / 50)) % 26];
      return element;
    });
  }

  /** ASCII strings whose reply is exactly `bytes` long. */
  plan(bytes, seed) {
    const elements = this.fill(this.lengths(bytes), seed);
    expect(Buffer.byteLength(this.render(elements)) === bytes, `plan(${bytes}) is off`);
    return elements;
  }

  /**
   * Like plan(), with `insert` (4 bytes in UTF-8, such as an emoji) starting at byte `offset` of the reply. String
   * lengths shift until `offset` falls well inside one, not in the text around it.
   */
  planWith(bytes, seed, insert, offset) {
    const size = Buffer.byteLength(insert);
    const lengths = this.lengths(bytes);
    const before = Buffer.byteLength(this.format.head) + 1;
    const after = 1 + Buffer.byteLength(this.format.tail) + Buffer.byteLength(this.format.sep);
    for (let attempt = 0; attempt < 60; attempt++) {
      // String i's characters are bytes [start, start + lengths[i]) of the reply.
      let start = before;
      let i = 0;
      while (i < lengths.length - 1 && offset >= start + lengths[i] + after + before) {
        start += lengths[i] + after + before;
        i++;
      }
      const inside = offset - start;
      if (inside >= 8 && inside + size + 8 <= lengths[i]) {
        const elements = this.fill(lengths, seed);
        elements[i] = elements[i].slice(0, inside) + insert + elements[i].slice(inside + size);
        const reply = Buffer.from(this.render(elements));
        expect(reply.length === bytes && reply.indexOf(Buffer.from(insert)) === offset, 'planWith is off');
        return elements;
      }
      // Too close to an edge of string i: near its start, the one before gets shorter; else string i gets longer.
      const [shorter, longer] = inside < 8 ? [i - 1, i] : [i + 1, i];
      expect(shorter >= 0 && shorter < lengths.length, `byte ${offset} can't be placed`);
      lengths[shorter] -= 40;
      lengths[longer] += 40;
      expect(Math.max(...lengths) <= MAX_ELEMENT && Math.min(...lengths) > 0, `byte ${offset} can't be placed`);
    }
    throw new Mismatch(`byte ${offset} can't be placed inside a string`);
  }
}

/** Sends `command` over a raw connection; resolves with the bodies of its reply, and their bytes joined and decoded. */
async function rawReply(command, id = 61) {
  const raw = await RawSource.open();
  try {
    expect(await raw.login(), 'login rejected');
    const from = raw.packets.items.length;
    raw.write(RawSource.packet(id, 2, command));
    const got = (await raw.packets.quiet(1_500, 10_000, from)).map((item) => item.data).filter((p) => p.id === id);
    const bodies = got.map((p) => p.body);
    return { bodies, text: Buffer.concat(bodies).toString('utf8') };
  } finally {
    raw.close();
  }
}

async function minecraftChecks() {
  const t = target();
  await checkLogin(t);
  await checkWrongPassword(t);
  const rcon = await open(t, { timeout: 30_000 });
  const store = new McStore(rcon);
  const expected = new Map();
  let empty;
  try {
    if (!(await check('calibrate: how `execute ... run data get entity` prints marker strings', () => store.calibrate()))) return;

    await check('a command whose reply is empty (0 bytes)', async () => {
      const candidates = ['say rcon-verify', 'tellraw @a "rcon-verify"', 'return 0'];
      const tried = [];
      for (const command of candidates) {
        const reply = await rcon.send(command);
        if (reply === '') {
          empty = command;
          return { detail: `\`${command}\` replies with 0 bytes, and the next command still gets its own reply` };
        }
        tried.push(`${command}: ${JSON.stringify(reply.slice(0, 60))}`);
      }
      throw new Mismatch(`none of these replies with nothing: ${tried.join('; ')}`);
    });

    const sizes = [4095, 4096, 4097, 8192, 8193, 10000, 12288];
    await check('prepare replies of each size', async () => {
      for (const size of sizes) {
        const key = `s${String(size).padStart(5, '0')}`;
        const elements = store.plan(size, size);
        await store.set(key, elements);
        expected.set(key, store.render(elements));
      }
      return { detail: `${sizes.length} sets of markers` };
    });

    await check(`replies of exactly ${sizes.join(', ')} bytes, one at a time`, async () => {
      for (const size of sizes) {
        const key = `s${String(size).padStart(5, '0')}`;
        const verdict = exactly(expected.get(key))(await rcon.send(store.get(key)));
        expect(verdict === true, `${size}: ${verdict}`);
      }
      return { detail: 'each byte-exact' };
    });

    await checkBurst(
      rcon,
      'the same sizes, all sent at once (twice each)',
      [...sizes, ...sizes].map((size) => {
        const key = `s${String(size).padStart(5, '0')}`;
        return { command: store.get(key), accept: exactly(expected.get(key)) };
      }),
    );

    await check('raw: does Minecraft split replies at 4,096 bytes or 4,096 characters?', async () => {
      // 'é' is two bytes in UTF-8 and one UTF-16 character: a split by characters gives 8,192-byte bodies.
      const elements = Array.from({ length: 10 }, () => 'é'.repeat(600));
      await store.set('mb0001', elements);
      const want = store.render(elements);
      const raw = await RawSource.open();
      try {
        expect(await raw.login(), 'login rejected');
        const from = raw.packets.items.length;
        raw.write(RawSource.packet(21, 2, store.get('mb0001')));
        const got = (await raw.packets.quiet(1_500, 10_000, from)).map((item) => item.data).filter((p) => p.id === 21);
        const bodies = got.map((p) => `${p.body.length} B/${p.body.toString('utf8').length} ch`);
        const joined = Buffer.concat(got.map((p) => p.body)).toString('utf8');
        const byBytes = got.slice(0, -1).every((p) => p.body.length === 4096);
        expect(joined === want, `the bodies joined are not the reply (${joined.length} vs ${want.length} chars)`);
        const verdict = exactly(want)(await rcon.send(store.get('mb0001')));
        expect(verdict === true, `through the library: ${verdict}`);
        return {
          status: 'info',
          detail:
            `a ${Buffer.byteLength(want)}-byte reply of ${want.length} characters came as bodies of ${bodies.join(', ')}: ` +
            `${byBytes ? 'split by BYTES' : 'split by CHARACTERS'}; the library's reply is exact`,
        };
      } finally {
        raw.close();
      }
    });

    await check('an emoji at offsets 4,092 to 4,096: the reply is what the server sent', async () => {
      const broken = [];
      for (const offset of [4092, 4093, 4094, 4095, 4096]) {
        const key = `em${offset}`;
        const elements = store.planWith(6_000, offset, '😀', offset);
        await store.set(key, elements);
        const meant = store.render(elements);
        const { bodies, text: served } = await rawReply(store.get(key));
        const verdict = exactly(served)(await rcon.send(store.get(key)));
        expect(verdict === true, `emoji at ${offset}: the library's reply isn't the server's bodies joined: ${verdict}`);
        if (served !== meant) broken.push(`${offset} (bodies of ${bodies.map((b) => b.length).join(' + ')} B; ${exactly(meant)(served)})`);
      }
      // Everything before the emoji is ASCII, so its byte offset is its character offset too.
      record(
        'server: does it keep an emoji that straddles its split intact?',
        'info',
        broken.length === 0 ? 'yes, at every offset' : `no, it broke the emoji at offset ${broken.join('; ')}`,
      );
      return { detail: 'at every offset, the library returned exactly what the server sent, its bodies joined as bytes' };
    });

    await checkBurst(
      rcon,
      'burst of 20 concurrent commands (10,000 B, 4,096 B, empty and unknown-command replies)',
      Array.from({ length: 20 }, (_, i) => {
        if (i % 4 === 0) return { command: store.get('s10000'), accept: exactly(expected.get('s10000')) };
        if (i % 4 === 1) return { command: `rcon-burst-${i}`, accept: mentions(`rcon-burst-${i}`) };
        if (i % 4 === 2) return { command: store.get('s04096'), accept: exactly(expected.get('s04096')) };
        return empty ? { command: empty, accept: exactly('') } : { command: `rcon-burst-${i}`, accept: mentions(`rcon-burst-${i}`) };
      }),
    );

    await check('a 1,446-byte command runs; 1,447 bytes is refused before sending', async () => {
      const command = `say ${'x'.repeat(1446 - 'say '.length)}`;
      const reply = await rcon.send(command);
      const after = exactly(expected.get('s04095'))(await rcon.send(store.get('s04095')));
      expect(after === true, `the next command: ${after}`);
      try {
        await rcon.send(`${command}x`);
      } catch (error) {
        expect(error instanceof RangeError, `1,447 bytes: ${describe(error)}`);
        return { detail: `1,446 bytes got ${JSON.stringify(reply.slice(0, 80))} and the connection stayed up; 1,447: ${describe(error)}` };
      }
      throw new Mismatch('1,447 bytes was sent');
    });
  } finally {
    await rcon.close();
  }

  await check('marker mode (the empty packet) against this server', async () => {
    const marker = await connect({ protocol: source({ mode: 'marker' }), host: HOST, port: PORT, password: PASSWORD, reconnect: false });
    const closed = once(marker, 'close');
    try {
      const reply = await marker.send('list', { timeout: 15_000 });
      return { status: 'info', detail: `the command got a reply (${JSON.stringify(reply.slice(0, 60))}): this server answers the marker` };
    } catch (error) {
      const [reason] = await within(5_000, 'the close event', closed);
      const fine = error instanceof RconError && error.code === 'closed';
      return { status: fine ? 'pass' : 'fail', detail: `send() rejected with ${describe(error)}; the connection closed with ${reason?.code}, as designed` };
    } finally {
      await marker.close();
    }
  });

  await checkRestart(t, { probe: { command: 'rcon-burst-99', accept: mentions('rcon-burst-99') } });
}

// ---------------------------------------------------------------------------------------------------------------------
// Factorio
// ---------------------------------------------------------------------------------------------------------------------

/** Factorio's reply to `/sc rcon.print(<n characters>)`: the text, as calibrate() learned it. */
function factorioText(length) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return alphabet.repeat(Math.ceil(length / alphabet.length) + 1).slice(0, length);
}
function factorioPrint(length) {
  return `/sc rcon.print(string.sub(string.rep("abcdefghijklmnopqrstuvwxyz0123456789", ${Math.ceil(length / 36) + 1}), 1, ${length}))`;
}

async function factorioChecks() {
  const t = target();
  await checkLogin(t);
  await checkWrongPassword(t);
  const rcon = await open(t, { timeout: 30_000 });
  let suffix = '';
  try {
    await check('Lua commands: the first /sc may only warn that it disables achievements', async () => {
      const replies = [];
      for (let i = 0; i < 3; i++) {
        const reply = await rcon.send('/sc rcon.print("rcon-ready")');
        replies.push(reply);
        if (reply.startsWith('rcon-ready')) {
          suffix = reply.slice('rcon-ready'.length);
          return { detail: `replies: ${replies.map((r) => JSON.stringify(r.slice(0, 90))).join(' then ')}; rcon.print adds ${JSON.stringify(suffix)}` };
        }
      }
      throw new Mismatch(`/sc never ran: ${replies.map((r) => JSON.stringify(r.slice(0, 80))).join('; ')}`);
    });

    await probeMarker('/sc rcon.print("rcon-marker")');

    // 5,000,000 is over the 4 MiB the reader takes from srcds and Minecraft: single mode takes a reply up to 16 MiB.
    const sizes = [0, 1, 4095, 4096, 4097, 8192, 10000, 100000, 1000000, 3900000, 5000000];
    await check(`replies of ${sizes.join(', ')} characters through rcon.print, one at a time`, async () => {
      for (const size of sizes) {
        const reply = await rcon.send(factorioPrint(size));
        const verdict = exactly(factorioText(size) + suffix)(reply);
        expect(verdict === true, `${size}: ${verdict}`);
      }
      const silent = await rcon.send('/sc local x = 1');
      expect(silent === '', `a Lua command that prints nothing replied ${JSON.stringify(silent)}`);
      return { detail: 'each exact; a Lua command that prints nothing replies with 0 bytes' };
    });

    await checkBurst(
      rcon,
      'burst of 20 concurrent commands (10,000, 4,096 and short replies)',
      Array.from({ length: 20 }, (_, i) => {
        if (i % 3 === 0) return { command: factorioPrint(10000), accept: exactly(factorioText(10000) + suffix) };
        if (i % 3 === 1) return { command: `/sc rcon.print("rcon-burst-${i}")`, accept: exactly(`rcon-burst-${i}${suffix}`) };
        return { command: factorioPrint(4096), accept: exactly(factorioText(4096) + suffix) };
      }),
    );

    await check('raw: how Factorio sends a 100,000-character reply', async () => {
      const raw = await RawSource.open();
      try {
        expect(await raw.login(), 'login rejected');
        const from = raw.packets.items.length;
        raw.write(RawSource.packet(41, 2, factorioPrint(100000)));
        const got = (await raw.packets.quiet(1_500, 10_000, from)).map((item) => item.data).filter((p) => p.id === 41);
        return { status: 'info', detail: `${got.length} packet(s) with the command's id, bodies of ${got.map((p) => p.body.length).join(', ')} B` };
      } finally {
        raw.close();
      }
    });

    await check('Lua commands of about 100,000 and 4,000,000 bytes run', async () => {
      const details = [];
      for (const size of [100_000, 4_000_000]) {
        const filler = 'y'.repeat(size - 40);
        const command = `/sc local s = "${filler}" rcon.print(#s)`;
        const reply = await rcon.send(command);
        expect(reply === `${filler.length}${suffix}`, `${size}: replied ${JSON.stringify(reply.slice(0, 80))}`);
        details.push(`${Buffer.byteLength(command)} bytes replied ${JSON.stringify(reply)}`);
      }
      return { detail: details.join('; ') };
    });

    await check('raw: which packets Factorio answers, and when it answers a login', async () => {
      const raw = await RawSource.open();
      try {
        expect(await raw.login(), 'login rejected');
        const from = raw.packets.items.length;
        // A command, a second login right behind it, an empty command, an empty type-0 packet (the marker mode's
        // marker), a type-0 packet with a command in it, then a last command.
        raw.write(
          RawSource.packet(61, 2, '/sc rcon.print("first")'),
          RawSource.packet(62, 3, PASSWORD),
          RawSource.packet(63, 2, ''),
          RawSource.packet(64, 0, ''),
          RawSource.packet(65, 0, '/sc rcon.print("type 0")'),
          RawSource.packet(66, 2, '/sc rcon.print("last")'),
        );
        const got = (await raw.packets.quiet(2_000, 15_000, from)).map((item) => item.data);
        const order = got.map((p) => (p.closed ? 'closed' : `id ${p.id} type ${p.type} ${JSON.stringify(p.body.toString())}`));
        const answered = new Set(got.map((p) => p.id));
        const silent = [63, 64, 65].filter((id) => !answered.has(id));
        return { status: 'info', detail: `in order: ${order.join('; ')}; no answer to ids ${silent.join(', ')}` };
      } finally {
        raw.close();
      }
    });
  } finally {
    await rcon.close();
  }

  await check('minecraft mode against Factorio', async () => {
    const mc = await connect({ protocol: source({ mode: 'minecraft' }), host: HOST, port: PORT, password: PASSWORD, reconnect: false });
    try {
      for (const size of [0, 4095, 10000]) {
        const verdict = exactly(factorioText(size) + suffix)(await mc.send(factorioPrint(size), { timeout: 15_000 }));
        expect(verdict === true, `${size}: ${verdict}`);
      }
      return { status: 'info', detail: 'replies of 0, 4,095 and 10,000 characters are exact in minecraft mode too' };
    } finally {
      await mc.close();
    }
  });

  await checkRestart(t, { probe: { command: '/sc rcon.print("rcon-burst-99")', accept: exactly(`rcon-burst-99${suffix}`) } });
}

// ---------------------------------------------------------------------------------------------------------------------
// srcds (Counter-Strike: Source)
// ---------------------------------------------------------------------------------------------------------------------

async function srcdsChecks() {
  const t = target('source');
  await checkLogin(t);
  await checkWrongPassword(t);
  await probeMarker('echo rcon-marker');
  await probeQuiet();
  const rcon = await open(t, { timeout: 30_000 });
  let cvarlist = '';
  // srcds's echo ends each word with a space; another engine's may not: the first echo shows which.
  let echoed = (word) => `${word} \n`;
  try {
    await check('how echo prints', async () => {
      const reply = await rcon.send('echo rcon-calibrate');
      if (reply === 'rcon-calibrate\n') echoed = (word) => `${word}\n`;
      else expect(reply === 'rcon-calibrate \n', `got ${JSON.stringify(reply)}`);
      return { status: 'info', detail: JSON.stringify(reply) };
    });

    await check('the server\'s version', async () => {
      // CS2 has no version command; its status has a version line (and the server's addresses, left out).
      const status = GAME === 'cs2' ? (await rcon.send('status')).split('\n').filter((line) => /^version\s*:/.test(line)) : [];
      const version = GAME === 'cs2' ? status : (await rcon.send('version')).trim().split('\n');
      return { status: 'info', detail: version.map((line) => line.trim()).filter(Boolean).join(' / ') };
    });

    await check('a reply over 10 KB: cvarlist', async () => {
      cvarlist = await rcon.send('cvarlist');
      const footer = /(\d+) total convars\/concommands\s*$/.exec(cvarlist);
      expect(footer, `no footer at the end: ${JSON.stringify(cvarlist.slice(-120))}`);
      expect(Buffer.byteLength(cvarlist) > 10_240, `only ${cvarlist.length} chars`);
      const again = await rcon.send('cvarlist');
      expect(again === cvarlist, 'a second cvarlist differs');
      return { detail: `${Buffer.byteLength(cvarlist)} bytes ending with "${footer[0].trim()}", the same twice` };
    });

    await check('a command that prints nothing', async () => {
      const reply = await rcon.send(GAME === 'cs2' ? 'sv_cheats 0' : 'sv_rcon_banpenalty 0');
      return { detail: `replied ${JSON.stringify(reply)}` };
    });

    await checkBurst(
      rcon,
      'burst of 20 concurrent commands (cvarlist and echo)',
      Array.from({ length: 20 }, (_, i) =>
        i % 5 === 0 && cvarlist
          ? { command: 'cvarlist', accept: exactly(cvarlist) }
          : { command: `echo rcon-burst-${i}`, accept: exactly(echoed(`rcon-burst-${i}`)) },
      ),
    );

    await check('raw: the packets of a long reply', async () => {
      const raw = await RawSource.open();
      try {
        expect(await raw.login(), 'login rejected');
        const from = raw.packets.items.length;
        raw.write(RawSource.packet(51, 2, 'cvarlist'), RawSource.packet(52, 0, ''));
        const got = (await raw.packets.quiet(1_500, 10_000, from)).map((item) => item.data);
        const sizes = got.filter((p) => p.id === 51).map((p) => p.body.length);
        return { status: 'info', detail: `${sizes.length} packets of ${[...new Set(sizes)].join('/')} B; then ${got.filter((p) => p.id === 52).map((p) => `${p.body.length} B ${p.body.subarray(0, 8).toString('hex')}${p.body.length > 8 ? '…' : ''}`).join(', ')}` };
      } finally {
        raw.close();
      }
    });

    if (GAME === 'cs2') await cs2Checks(rcon, echoed);
  } finally {
    await rcon.close();
  }
  await checkRestart(t, { probe: { command: 'echo rcon-burst-99', accept: exactly(echoed('rcon-burst-99')) } });
}

/** The answers in `got` from `from` on, for a detail. */
function sourceAnswers(got) {
  return got.map(({ data: p }) =>
    p.closed ? 'closed' : p.invalid !== undefined ? `invalid size ${p.invalid}` : `id ${p.id} ${p.body.length} B ${JSON.stringify(p.body.subarray(0, 24).toString('utf8'))}`,
  ).join(' | ') || 'nothing';
}

/** CS2: what it does with the packets of one frame, and with long commands. */
async function cs2Checks(rcon, echoed) {
  await check('raw: two commands in one write; two 5 ms apart; two 50 ms apart', async () => {
    const raw = await RawSource.open();
    try {
      expect(await raw.login(), 'login rejected');
      const parts = [];
      for (const [gap, a, b] of [[undefined, 61, 62], [5, 63, 64], [50, 65, 66]]) {
        const from = raw.packets.items.length;
        const first = RawSource.packet(a, 2, `echo rcon-first-${a}`);
        const second = RawSource.packet(b, 2, `echo rcon-second-${b}`);
        if (gap === undefined) raw.write(first, second);
        else {
          raw.write(first);
          await sleep(gap);
          raw.write(second);
        }
        parts.push(`${gap === undefined ? 'one write' : `${gap} ms apart`} (ids ${a}, ${b}): ${sourceAnswers(await raw.packets.quiet(500, 5_000, from))}`);
      }
      return { status: 'info', detail: parts.join('; ') };
    } finally {
      raw.close();
    }
  });

  await check('after another client disconnects, each command still gets its own reply (3 rounds)', async () => {
    const rounds = [];
    for (let round = 1; round <= 3; round++) {
      const visitor = await open(target('source'));
      await visitor.send('echo rcon-visitor');
      await visitor.close();
      const got = [await rcon.send(`echo rcon-round-${round}`), await rcon.send('sv_cheats 0'), await rcon.send('echo rcon-after')];
      const want = [echoed(`rcon-round-${round}`), '', echoed('rcon-after')];
      expect(got.every((reply, i) => reply === want[i]), `round ${round}: got ${JSON.stringify(got)}`);
      rounds.push(JSON.stringify(got));
    }
    return { detail: `each round: an echo, a command that prints nothing, an echo: ${rounds.join('; ')}` };
  });

  await check('a command of 510 bytes runs; one of 511 is a RangeError, as CS2 runs none over 510', async () => {
    const word = 'x'.repeat(510 - 'echo '.length);
    const reply = await rcon.send(`echo ${word}`);
    expect(reply === echoed(word), `510 bytes: got ${JSON.stringify(reply.slice(0, 40))} (${reply.length} chars)`);
    const longer = await rcon.send(`echo ${word}x`).then(
      (text) => `sent, and got ${JSON.stringify(text.slice(0, 40))}`,
      (error) => error,
    );
    expect(longer instanceof RangeError, `511 bytes: ${longer instanceof Error ? `${longer.name}: ${longer.message}` : longer}`);
    return { detail: `510 bytes echoed back; 511: ${longer.message}` };
  });

  await check('raw: commands of 511 and 1,014 bytes (each then a check that it ran), then one of 1,015', async () => {
    const raw = await RawSource.open();
    try {
      expect(await raw.login(), 'login rejected');
      const parts = [];
      for (const [size, id] of [[511, 71], [1014, 73]]) {
        const from = raw.packets.items.length;
        raw.write(RawSource.packet(id, 2, `sv_gravity ${size}`.padEnd(size, ' ')));
        await sleep(300);
        raw.write(RawSource.packet(id + 1, 2, 'sv_gravity'));
        parts.push(`${size} bytes: ${sourceAnswers(await raw.packets.quiet(500, 5_000, from))}`);
      }
      const from = raw.packets.items.length;
      raw.write(RawSource.packet(75, 2, 'echo '.padEnd(1015, 'x')));
      parts.push(`1,015 bytes: ${sourceAnswers(await raw.packets.quiet(1_000, 5_000, from))}`);
      return { status: 'info', detail: parts.join('; ') };
    } finally {
      raw.close();
    }
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// GoldSrc ((Re)HLDS, Sven Co-op)
// ---------------------------------------------------------------------------------------------------------------------

/** Sends a raw rcon command with a fresh challenge and collects every datagram until the server is quiet. */
async function rawGoldSrc(command, { challenge, quietFor = 1_500 } = {}) {
  const raw = await RawUdp.open();
  try {
    let current = challenge;
    if (current === undefined) {
      raw.send(oob('challenge rcon\n'));
      const answer = await raw.packets.until((d) => d.includes('challenge rcon'), 5_000);
      expect(answer, 'no challenge');
      current = /challenge rcon (\d+)/.exec(answer.toString('latin1'))[1];
    }
    const from = raw.packets.items.length;
    raw.send(oob(`rcon ${current} "${PASSWORD}" ${command}`));
    const got = await raw.packets.quiet(quietFor, 15_000, from);
    return { challenge: current, datagrams: got.map((item) => item.data), errors: raw.errors };
  } finally {
    raw.close();
  }
}

/** The text of GoldSrc datagrams, split packets put together in order. */
function goldsrcText(datagrams) {
  const packets = [];
  const splits = new Map();
  for (const d of datagrams) {
    if (d.readInt32LE(0) === -2) {
      const seq = d.readInt32LE(4);
      const { count, number, size } = splitHeader(d);
      const parts = splits.get(seq) ?? [];
      parts[number] = d.subarray(size);
      splits.set(seq, parts);
      if (parts.filter(Boolean).length === count) packets.push(Buffer.concat(parts));
    } else packets.push(d);
  }
  return packets.map((p) => p.subarray(5).toString('latin1').replace(/\0+$/, '')).join('');
}

async function goldsrcChecks() {
  const t = target('goldsrc');
  await checkLogin(t);
  await checkWrongPassword(t);
  const rcon = await open(t, { timeout: 60_000 });
  let cvarlist = '';
  let aliases = '';
  // Sven Co-op's cvarlist holds mp_timeleft and mp_timeleft_empty, seconds left on the map, which count down between
  // two listings.
  const steady = (text) => text.replace(/^(mp_timeleft(?:_empty)? +: +)\d+/gm, '$1#');
  try {
    await check('the server\'s query limit and rcon ban cvars', async () => {
      const names = ['max_queries_sec', 'max_queries_window', 'max_queries_sec_global', 'sv_rcon_maxfailures', 'sv_rcon_minfailures', 'sv_rcon_minfailuretime', 'sv_rcon_banpenalty'];
      const values = [];
      for (const name of names) values.push(`${name}: ${JSON.stringify((await rcon.send(name)).trim())}`);
      values.push(`version: ${JSON.stringify((await rcon.send('version')).trim().split('\n').slice(0, 4).join(' / '))}`);
      return { status: 'info', detail: values.join('; ') };
    });

    await check('cvarlist', async () => {
      cvarlist = await rcon.send('cvarlist');
      const footer = /(\d+) Total CVars/i.exec(cvarlist);
      expect(footer, `no total at the end: ${JSON.stringify(cvarlist.slice(-160))}`);
      const again = await rcon.send('cvarlist');
      expect(steady(again) === steady(cvarlist), 'a second cvarlist differs');
      const aside = steady(cvarlist) === cvarlist ? '' : ', leaving out the seconds left on the map (mp_timeleft*)';
      return { detail: `${Buffer.byteLength(cvarlist)} bytes with "${footer[0]}", the same twice${aside}` };
    });

    // cvarlist is about 7 KB here, so the long reply is the alias list, made long by 28 aliases of 380 characters,
    // each in a command of its own (a GoldSrc rcon packet holds at most 511 bytes).
    await check('a reply over 10 KB: `alias`, the list of 28 aliases of 380 characters each', async () => {
      for (let i = 0; i < 28; i++) {
        const name = `rcon_verify_${String(i).padStart(2, '0')}`;
        await rcon.send(`alias ${name} "echo ${String.fromCharCode(97 + (i % 26)).repeat(380)}"`);
      }
      aliases = await rcon.send('alias');
      expect(Buffer.byteLength(aliases) > 10_240, `only ${aliases.length} chars: ${JSON.stringify(aliases.slice(0, 200))}`);
      for (let i = 0; i < 28; i++) {
        const line = `rcon_verify_${String(i).padStart(2, '0')}`;
        const value = `echo ${String.fromCharCode(97 + (i % 26)).repeat(380)}`;
        expect(aliases.includes(line) && aliases.includes(value), `alias ${line} or its value is missing`);
      }
      const again = await rcon.send('alias');
      expect(again === aliases, 'a second alias list differs');
      return { detail: `${Buffer.byteLength(aliases)} bytes holding every alias and its value, the same twice` };
    });

    await checkBurst(
      rcon,
      'burst of 20 concurrent commands (the alias list, cvarlist and echo)',
      Array.from({ length: 20 }, (_, i) => {
        if (i % 5 === 0 && aliases) return { command: 'alias', accept: exactly(aliases) };
        if (i % 5 === 1 && cvarlist) return { command: 'cvarlist', accept: exactly(cvarlist, steady) };
        return { command: `echo rcon-burst-${i}`, accept: exactly(`rcon-burst-${i} \n`) };
      }),
    );

    await check('raw: a command that prints nothing still gets an answer packet', async () => {
      const { datagrams } = await rawGoldSrc('sv_gravity 800');
      return { status: 'info', detail: `${datagrams.length} datagram(s): ${datagrams.map(datagram).join(' | ') || 'none'}` };
    });

    await check('raw: the datagrams of the long replies (cvarlist, the alias list)', async () => {
      const lines = [];
      let over = false;
      for (const [command, reply] of [['cvarlist', cvarlist], ['alias', aliases]]) {
        const { datagrams } = await rawGoldSrc(command);
        const splits = datagrams.filter((d) => d.readInt32LE(0) === -2);
        const longest = Math.max(...datagrams.map((d) => d.length));
        const text = goldsrcText(datagrams);
        expect(
          steady(text) === steady(reply),
          `${command}: the raw text differs from the library's reply (${text.length} vs ${reply.length} chars)`,
        );
        over ||= longest > 1400;
        const layouts = [...new Set(splits.map((d) => splitHeader(d).layout))].join('/');
        const sizes = [...new Set(splits.map((d) => d.length - splitHeader(d).size))].join('/');
        const payloads = splits.length > 0 ? ` (${layouts} header; payloads ${sizes} B)` : '';
        lines.push(
          `${command}: ${datagrams.length} datagrams, ${splits.length} of them split fragments${payloads}; ` +
            `the longest is ${longest} B (${longest <= 1400 ? 'within' : 'OVER'} 1,400)`,
        );
      }
      return { status: over ? 'fail' : 'info', detail: `${lines.join('; ')}; put together, each is the library's reply` };
    });

    await check('raw: what a wrong challenge gets', async () => {
      const { datagrams } = await rawGoldSrc('echo rcon-stale', { challenge: '12345' });
      return { status: 'info', detail: datagrams.map(datagram).join(' | ') || 'nothing' };
    });

    let stale = '';
    await check('raw: get a challenge to use after the restart', async () => {
      const { challenge } = await rawGoldSrc('echo rcon-before-restart');
      stale = challenge;
      return { status: 'info', detail: 'kept' };
    });

    await checkIdleRestart(rcon, { command: 'echo rcon-after-restart', accept: exactly('rcon-after-restart \n') });

    await check('raw: what the challenge from before the restart gets', async () => {
      const { datagrams } = await rawGoldSrc('echo rcon-stale', { challenge: stale });
      return { status: 'info', detail: datagrams.map(datagram).join(' | ') || 'nothing' };
    });

    await check(
      'pacing: 120 commands at once (240 packets) queue under the 180-per-minute budget, none lost',
      async () => {
        await sleep(65_000); // a fresh window on the server: nothing reached it for longer than max_queries_window
        const started = Date.now();
        const commands = Array.from({ length: 120 }, (_, i) => rcon.send(`echo rcon-pace-${i}`, { timeout: 240_000 }));
        const settled = await Promise.allSettled(commands);
        const wrong = settled.flatMap((r, i) =>
          r.status === 'rejected' ? [`#${i}: ${describe(r.reason)}`] : exactly(`rcon-pace-${i} \n`)(r.value) === true ? [] : [`#${i}: ${JSON.stringify(r.value)}`],
        );
        expect(wrong.length === 0, `${wrong.length} wrong: ${wrong.slice(0, 4).join('; ')}`);
        return { detail: `all 120 got their own reply in ${seconds(Date.now() - started)} (the budget makes the last ~30 wait a window)` };
      },
      400_000,
    );

    await check(
      'raw: the server\'s per-address limit, 200 challenge requests at 8 a second after a quiet minute',
      async () => {
        await sleep(65_000);
        const raw = await RawUdp.open();
        try {
          for (let i = 0; i < 200; i++) {
            raw.send(oob('challenge rcon\n'));
            await sleep(125);
          }
          const answers = (await raw.packets.quiet(3_000, 10_000)).filter((item) => item.data.includes('challenge rcon'));
          return { status: 'info', detail: `${answers.length} of 200 answered` };
        } finally {
          raw.close();
        }
      },
      200_000,
    );
  } finally {
    await rcon.close();
  }
  await sleep(65_000); // the limit's window from the raw requests
  await checkRestart(t, { drive: 'echo rcon-drive', probe: { command: 'echo rcon-burst-99', accept: exactly('rcon-burst-99 \n') } });
}

// ---------------------------------------------------------------------------------------------------------------------
// Quake 3 (OpenArena)
// ---------------------------------------------------------------------------------------------------------------------

async function rawQuake3(command, quietFor = 1_500) {
  const raw = await RawUdp.open();
  try {
    raw.send(oob(`rcon ${PASSWORD} ${command}`));
    const got = await raw.packets.quiet(quietFor, 20_000);
    return got.map((item) => ({ at: item.at, data: item.data }));
  } finally {
    raw.close();
  }
}

function quake3Text(datagrams) {
  return datagrams.map((d) => d.data.subarray(4).toString('latin1').replace(/^print\n/, '')).join('');
}

/**
 * What `echo <word>` prints: the word and a newline, as ioquake3 has it; Urban Terror ends each word with a space
 * (VERIFY_ECHO_SPACE=1).
 */
function echoed(word) {
  return process.env.VERIFY_ECHO_SPACE === '1' ? `${word} \n` : `${word}\n`;
}

/** The quake3() options of each Quake 3 preset, for the checks that use quake3() with other options too. */
const QUAKE3_OPTIONS = {
  'urban-terror': { burst: Infinity, gap: 180 },
  'et-legacy': { rejections: ['Bad rconpassword\n', 'No rconpassword set on the server\n'] },
};

async function quake3Checks() {
  const t = target('quake3');
  const map = setting('VERIFY_MAP', 'oasago2');
  await checkLogin(t);
  await sleep(11_000); // the server's bucket refills between checks that use it heavily
  await checkWrongPassword(t);

  await check('raw: does a command that prints nothing still get a packet?', async () => {
    const lines = [];
    for (const command of ['set rcon_verify 1', 'seta rcon_verify2 2', 'wait']) {
      const got = await rawQuake3(command, 2_000);
      lines.push(`${command}: ${got.length} packet(s) ${got.map((d) => JSON.stringify(d.data.subarray(4).toString('latin1'))).join(' ')}`);
    }
    return { status: 'info', detail: lines.join('; ') };
  });

  await sleep(11_000);
  await check('raw: the server\'s rate limit, 20 getinfo at once', async () => {
    const raw = await RawUdp.open();
    try {
      for (let i = 0; i < 20; i++) raw.send(oob(`getinfo burst${i}`));
      const answers = (await raw.packets.quiet(1_500, 5_000)).filter((item) => item.data.includes('infoResponse'));
      return { status: 'info', detail: `${answers.length} of 20 answered` };
    } finally {
      raw.close();
    }
  });
  await sleep(11_000);

  const rcon = await open(t, { timeout: 90_000 });
  let cvarlist = '';
  try {
    await checkBurst(
      rcon,
      'echo (the default): burst of 20 concurrent commands, paced, none lost',
      Array.from({ length: 20 }, (_, i) => ({ command: `echo rcon-burst-${i}`, accept: exactly(echoed(`rcon-burst-${i}`)) })),
    );

    await check('cvarlist', async () => {
      cvarlist = await rcon.send('cvarlist');
      // ioquake3: `403 total cvars` and `403 cvar indexes`; ET: Legacy: `414 total cvars, 414 selected cvars` first.
      const footer = /(\d+) total cvars(, \d+ selected cvars)?\n(\d+) cvar indexes\n$/.exec(cvarlist);
      expect(footer, `no totals at the end: ${JSON.stringify(cvarlist.slice(-120))}`);
      return { detail: `${Buffer.byteLength(cvarlist)} bytes ending with "${footer[0].trim().replace('\n', ' / ')}"` };
    });

    // cvarlist is about 9 KB here; the list of the game's sound files is about 15 KB.
    let sounds = '';
    await check('a reply over 10 KB: `fdir *.wav`, the game\'s sound files', async () => {
      sounds = await rcon.send('fdir *.wav');
      const footer = /(\d+) files listed\n$/.exec(sounds);
      expect(footer, `no count at the end: ${JSON.stringify(sounds.slice(-120))}`);
      const files = sounds.split('\n').filter((line) => /\.wav$/i.test(line)).length;
      expect(files === Number(footer[1]), `${files} file lines, but the count says ${footer[1]}`);
      expect(Buffer.byteLength(sounds) > 10_240, `only ${sounds.length} chars`);
      await sleep(3_000); // the server's bucket
      const again = await rcon.send('fdir *.wav');
      expect(again === sounds, 'a second listing differs');
      return { detail: `${Buffer.byteLength(sounds)} bytes, ${files} files as its count says, the same twice` };
    });

    await sleep(11_000);
    await check('raw: the packets of `fdir *.wav`', async () => {
      const got = await rawQuake3('fdir *.wav', 2_000);
      const text = quake3Text(got);
      expect(text === sounds, `the raw text differs from the library's reply (${text.length} vs ${sounds.length} chars)`);
      const longest = Math.max(...got.map((d) => d.data.length));
      return { status: 'info', detail: `${got.length} packets, the longest ${longest} B; put together, the library's reply` };
    });

    await check('a command that prints nothing', async () => {
      const reply = await rcon.send('set rcon_verify 3');
      const after = await rcon.send('echo rcon-after-silent');
      expect(after === echoed('rcon-after-silent'), `the next command got ${JSON.stringify(after)}`);
      return { detail: `replied ${JSON.stringify(reply)}; the next command got its own reply` };
    });

    let mapReply = '';
    await check(`a slow command that prints over 1 KB with pauses (map ${map}), then the next command`, async () => {
      mapReply = await rcon.send(`map ${map}`);
      const after = await rcon.send('echo rcon-after-map');
      expect(after === echoed('rcon-after-map'), `the next command got ${JSON.stringify(after.slice(0, 200))}`);
      expect(!mapReply.includes('rcon-after-map'), 'the map reply holds the next command');
      return { detail: `map replied ${Buffer.byteLength(mapReply)} bytes; the next command got exactly its own reply` };
    });

    await sleep(11_000);
    await check(`raw: the packets of map ${map}, with the time between them`, async () => {
      const got = await rawQuake3(`map ${map}`, 4_000);
      const gaps = got.map((d, i) => (i === 0 ? 0 : d.at - got[i - 1].at));
      const text = quake3Text(got);
      return {
        status: 'info',
        detail: `${got.length} packets of ${got.map((d) => d.data.length).join('/')} B; gaps ${gaps.join('/')} ms; ${Buffer.byteLength(text)} bytes of text`,
      };
    });
    await sleep(11_000);

    const quiet = await open({ protocol: quake3({ ...QUAKE3_OPTIONS[GAME], replyEnd: 'quiet' }), port: PORT }, { timeout: 90_000 });
    try {
      await checkBurst(
        quiet,
        "replyEnd: 'quiet': burst of 15 concurrent commands, paced, none lost",
        Array.from({ length: 15 }, (_, i) => ({ command: `echo rcon-quiet-${i}`, accept: exactly(echoed(`rcon-quiet-${i}`)) })),
      );
      await check("replyEnd: 'quiet': the slow map command", async () => {
        const reply = await quiet.send(`map ${map}`);
        const after = await quiet.send('echo rcon-after-map');
        const whole = after === echoed('rcon-after-map');
        return {
          status: 'info',
          detail: `map replied ${Buffer.byteLength(reply)} bytes (echo mode: ${Buffer.byteLength(mapReply)}); the next command got ${whole ? 'exactly its own reply' : JSON.stringify(after.slice(0, 160))}`,
        };
      });
    } finally {
      await quiet.close();
    }

    await sleep(11_000);
    await checkIdleRestart(rcon, { command: 'echo rcon-after-restart', accept: exactly(echoed('rcon-after-restart')) });
  } finally {
    await rcon.close();
  }
  await sleep(11_000);
  await checkRestart(t, { drive: 'echo rcon-drive', probe: { command: 'echo rcon-burst-99', accept: exactly(echoed('rcon-burst-99')) } });
}

// ---------------------------------------------------------------------------------------------------------------------
// Source RCON on servers that aren't Source: Project Zomboid, Palworld
// ---------------------------------------------------------------------------------------------------------------------

/**
 * For each server: a short command with a steady reply, a long one if it has one, and a broadcast to the players.
 * Palworld has no preset (its replies come with id 0), so its checks connect with `protocol: 'source'`.
 */
const SOURCE_GAMES = {
  'project-zomboid': { short: 'players', long: 'help', broadcast: (text) => `servermsg "${text}"` },
  palworld: { short: 'Info', long: undefined, broadcast: (text) => `Broadcast ${text}` },
};

async function sourceGameChecks() {
  const game = SOURCE_GAMES[SERVER];
  if (!game) throw new Error(`no commands for ${SERVER}`);
  const t = target('source');
  await checkLogin(t);
  await checkWrongPassword(t);
  await probeMarker(game.short);

  await check('raw: what a command, an unknown one and an empty one get, each with its own id', async () => {
    const raw = await RawSource.open();
    try {
      expect(await raw.login(), 'login rejected');
      const from = raw.packets.items.length;
      raw.write(RawSource.packet(21, 2, game.short));
      await sleep(300);
      raw.write(RawSource.packet(22, 2, 'no.such.command'));
      await sleep(300);
      raw.write(RawSource.packet(23, 2, ''));
      const got = await raw.packets.quiet(2_000, 8_000, from);
      const seen = got.map(({ data: p }) =>
        p.closed ? 'closed' : p.invalid !== undefined ? `invalid size ${p.invalid}` : `id ${p.id} type ${p.type} ${p.body.length} B ${JSON.stringify(p.body.subarray(0, 40).toString('utf8'))}`,
      );
      return { status: 'info', detail: seen.join(' | ') || 'nothing' };
    } finally {
      raw.close();
    }
  });

  const rcon = await open(t, { timeout: 30_000 });
  try {
    let short = '';
    await check(`a short command: ${game.short}`, async () => {
      short = await rcon.send(game.short);
      expect(short.length > 0, 'an empty reply');
      return { detail: `${Buffer.byteLength(short)} bytes: ${JSON.stringify(short.slice(0, 100))}` };
    });
    let long = '';
    if (game.long) {
      await check(`a long reply: ${game.long}`, async () => {
        long = await rcon.send(game.long);
        const again = await rcon.send(game.long);
        expect(again === long, 'a second reply differs');
        return { detail: `${Buffer.byteLength(long)} bytes, the same twice; it ends ${JSON.stringify(long.slice(-60))}` };
      });
    }
    await check('a broadcast in UTF-8 beyond Latin-1', async () => {
      const reply = await rcon.send(game.broadcast('rcon-grüße-🦀'));
      return { status: 'info', detail: `replied ${JSON.stringify(reply.slice(0, 120))}` };
    });
    await check('an unknown command', async () => {
      const reply = await rcon.send('no.such.command');
      return { status: 'info', detail: `replied ${JSON.stringify(reply.slice(0, 120))}` };
    });
    await checkBurst(
      rcon,
      `burst of 20 concurrent commands (${[game.short, game.long].filter(Boolean).join(' and ')})`,
      Array.from({ length: 20 }, (_, i) =>
        i % 4 === 0 && long ? { command: game.long, accept: exactly(long) } : { command: game.short, accept: exactly(short) },
      ),
    );
  } finally {
    await rcon.close();
  }
  await checkRestart(t, { probe: { command: game.short, accept: (reply) => reply.length > 0 || 'an empty reply' }, startLimit: 600_000 });
}

// ---------------------------------------------------------------------------------------------------------------------
// BattlEye (Arma Reforger)
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Which BattlEye RCon the server runs: `reforger-block` for the rcon block of Arma Reforger's config, `battleye` for
 * BattlEye's own (RConPort in BEServer_x64.cfg).
 */
const BE_FLAVOR = process.env.VERIFY_BATTLEYE_FLAVOR ?? 'battleye';

const BE_CRC = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function beCrc(bytes) {
  let c = -1;
  for (const byte of bytes) c = BE_CRC[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
/** `B`, `E`, the little-endian CRC-32 of 0xFF and the payload, 0xFF, the payload. */
function bePacket(payload) {
  const body = Buffer.concat([Buffer.of(0xff), payload]);
  const header = Buffer.from('BE\0\0\0\0', 'latin1');
  header.writeUInt32LE(beCrc(body), 2);
  return Buffer.concat([header, body]);
}

/** A raw BattlEye RCon client: logs in, sends commands, acknowledges messages unless told not to. */
/**
 * A UDP relay on a free local port to the server, both ways, that loses the first datagram from the client that a
 * `lose()` match takes: a packet lost on the way.
 */
async function udpRelay() {
  const front = dgram.createSocket('udp4');
  const back = dgram.createSocket('udp4');
  let client;
  const losses = [];
  let lost = 0;
  front.on('message', (data, rinfo) => {
    client = rinfo;
    const i = losses.findIndex((match) => match(data));
    if (i < 0) return back.send(data, PORT, HOST);
    losses.splice(i, 1);
    lost++;
  });
  back.on('message', (data) => client && front.send(data, client.port, client.address));
  await new Promise((resolve) => front.bind(0, HOST, resolve));
  await new Promise((resolve) => back.bind(0, HOST, resolve));
  return {
    port: front.address().port,
    lose: (match) => losses.push(match),
    get lost() {
      return lost;
    },
    close() {
      front.close();
      back.close();
    },
  };
}

class RawBattlEye {
  /** Each datagram: `{ type, seq, body, crc: 'LE' | 'BE' | 'bad', length }`. */
  packets = new Collector();

  static async open({ acknowledge = true } = {}) {
    const udp = await RawUdp.open();
    return new RawBattlEye(udp, acknowledge);
  }

  constructor(udp, acknowledge) {
    this.udp = udp;
    udp.packets.push = (data) => {
      const body = data.subarray(6);
      const crc = beCrc(body);
      const order = data.readUInt32LE(2) === crc ? 'LE' : data.readUInt32BE(2) === crc ? 'BE' : 'bad';
      const packet = { type: data[7], seq: data[8], body: data.subarray(9), crc: order, length: data.length };
      this.packets.push(packet);
      if (packet.type === 2 && acknowledge) this.send(Buffer.of(2, packet.seq));
    };
  }

  send(payload) {
    this.udp.send(bePacket(payload));
  }

  /** Logs in; resolves with the answer's byte (1 accepted, 0 rejected), or undefined for no answer within `limit`. */
  async login(password, limit = 3_000) {
    this.send(Buffer.concat([Buffer.of(0), Buffer.from(password, 'utf8')]));
    const answer = await this.packets.until((p) => p.type === 0, limit);
    return answer?.seq;
  }

  /** The sequence numbers of the commands sent. */
  sent = [];

  command(seq, text) {
    this.sent.push(seq);
    this.send(Buffer.concat([Buffer.of(1, seq), Buffer.from(text, 'utf8')]));
  }

  /**
   * Frees the rcon block's client slot at once with `@logout`, a Reforger command; BattlEye's own needs nothing. The
   * block runs a command only with the next sequence number, so `@logout` goes with each number that may be next.
   */
  logout() {
    if (BE_FLAVOR !== 'reforger-block') return;
    for (const seq of new Set([...this.sent.map((sent) => (sent + 1) % 256), 0])) {
      this.send(Buffer.concat([Buffer.of(1, seq), Buffer.from('@logout', 'utf8')]));
    }
  }

  /** Closes the socket a moment later, so that what was just sent, such as `@logout`, goes first. */
  close() {
    setTimeout(() => this.udp.close(), 200).unref();
  }
}

/** What a packet carries, for the report. */
function beText(packet) {
  return JSON.stringify(packet.body.toString('utf8').split(PASSWORD).join('<password>').slice(0, 80));
}

async function battleyeChecks() {
  const t = target('battleye');
  const block = BE_FLAVOR === 'reforger-block';
  await checkLogin(t);
  await checkWrongPassword(t);

  await check('raw: the login\'s answers, and the CRC\'s byte order', async () => {
    const right = await RawBattlEye.open();
    const wrong = await RawBattlEye.open();
    try {
      const accepted = await right.login(PASSWORD);
      const rejected = await wrong.login(WRONG_PASSWORD);
      const after = await right.packets.quiet(1_000, 3_000);
      const orders = [...new Set([...right.packets.items, ...wrong.packets.items].map((item) => item.data.crc))];
      return {
        status: 'info',
        detail:
          `right password: 00 ${accepted?.toString(16).padStart(2, '0')}; wrong: 00 ${rejected?.toString(16).padStart(2, '0')}; ` +
          `CRC: ${orders.join('/')}; then: ${after.filter((i) => i.data.type !== 0).map((i) => `type ${i.data.type} ${beText(i.data)}`).join(', ') || 'nothing'}`,
      };
    } finally {
      right.logout();
      right.close();
      wrong.close();
    }
  });

  await check('raw: a command before logging in', async () => {
    const raw = await RawBattlEye.open();
    try {
      raw.command(0, block ? '#players' : 'players');
      raw.command(1, '');
      const got = await raw.packets.quiet(2_000, 3_000);
      return { status: 'info', detail: got.length ? got.map((i) => `type ${i.data.type} ${beText(i.data)}`).join(', ') : 'no answer within 2 s' };
    } finally {
      raw.close();
    }
  });

  await check('raw: the longest login and command the server answers', async () => {
    const lines = [];
    for (const length of [32, 33, 2_040]) {
      const raw = await RawBattlEye.open();
      try {
        const answer = await raw.login('w'.repeat(length), 1_500);
        lines.push(`a wrong password of ${length} bytes: ${answer === undefined ? 'no answer' : `00 0${answer}`}`);
      } finally {
        raw.close();
      }
    }
    const raw = await RawBattlEye.open();
    try {
      await raw.login(PASSWORD);
      const sizes = [1_391, 1_392, 60_000];
      for (const [i, size] of sizes.entries()) {
        const text = `${block ? 'rcon-long-' : 'say -1 rcon-long-'}${'x'.repeat(size)}`.slice(0, size);
        raw.command(i, text);
        const answered = await raw.packets.until((p) => p.type === 1 && p.seq === i, 1_500);
        lines.push(`a command of ${size} bytes: ${answered ? 'answered' : 'no answer'}`);
        // The next command must have the next number, answered or not, unless this one was dropped unread.
        if (!answered) raw.command(i, '');
      }
      if (block) {
        // The rcon block echoes an unknown command in messages: how much of it it read.
        const echoes = (await raw.packets.quiet(1_500, 8_000))
          .map((item) => item.data)
          .filter((p) => p.type === 2 && /^(unknown command 'rcon-long-|x)/.test(p.body.toString('utf8')));
        lines.push(`its echoes come in messages of ${echoes.map((p) => p.length).join('/')} B datagrams`);
      }
      return { status: 'info', detail: lines.join('; ') };
    } finally {
      raw.logout();
      raw.close();
    }
  });

  await check('raw: which sequence numbers the server runs and answers', async () => {
    const lines = [];
    // Each case on a login of its own; a command is a message the server sends when it runs (an unknown command's echo
    // for the rcon block, `say -1` for BattlEye's own), or an empty one.
    const cases = [[0, 2, 3], [0, 1, 0], [0, 0, 1], [5, 6], [255, 0], [1, 0], [0, '2-', '1-', 2]];
    for (const steps of cases) {
      const raw = await RawBattlEye.open();
      try {
        await raw.login(PASSWORD);
        const tag = randomBytes(3).toString('hex');
        const sent = steps.map((step, i) => {
          const empty = typeof step === 'string';
          const seq = empty ? Number.parseInt(step, 10) : step;
          raw.command(seq, empty ? '' : `${block ? '' : 'say -1 '}rcon-${tag}-${i}`);
          return { seq, empty, i };
        });
        // The rcon block runs a command each 500 ms or so.
        const got = (await raw.packets.quiet(1_500, 2_000 + 700 * steps.length)).map((item) => item.data);
        const texts = got.filter((p) => p.type === 2).map((p) => p.body.toString('utf8'));
        const answers = got.filter((p) => p.type === 1).map((p) => p.seq);
        const outcome = sent.map(({ seq, empty, i }) => {
          if (empty) return `${seq} (empty)`;
          const ran = texts.some((text) => text.includes(`rcon-${tag}-${i}`) && !text.startsWith('Processing Command'));
          return `${seq} ${ran ? 'ran' : 'did not run'}`;
        });
        lines.push(`[${outcome.join(', ')}] answered ${JSON.stringify(answers)}`);
      } finally {
        raw.logout();
        await sleep(200);
        raw.close();
      }
    }
    return { status: 'info', detail: lines.join('; ') };
  });

  await check('raw: a message nobody acknowledges', async () => {
    const raw = await RawBattlEye.open({ acknowledge: false });
    try {
      await raw.login(PASSWORD);
      const got = await raw.packets.quiet(4_000, 14_000);
      const copies = got.filter((i) => i.data.type === 2 && i.data.seq === 0);
      const times = copies.map((i) => i.at - copies[0].at);
      raw.command(0, '');
      const answered = await raw.packets.until((p) => p.type === 1, 2_000);
      return {
        status: 'info',
        detail: `message 0 came ${copies.length} time(s), at ${times.join('/')} ms; then a keep-alive got ${answered ? 'an answer' : 'no answer: logged out'}`,
      };
    } finally {
      raw.logout();
      raw.close();
    }
  });

  const rcon = await open(t, { timeout: 15_000 });
  const seen = [];
  rcon.on('message', (message) => seen.push(message));
  /** The messages since `from`, joined, for the report. */
  const since = (from) => seen.slice(from).map((m) => m.text);
  try {
    if (block) {
      await check('a game command: #players, its output', async () => {
        const from = seen.length;
        const reply = await rcon.send('#players');
        // It runs one command about every half second, those of the raw checks before too.
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline && !since(from).some((text) => text.startsWith('Players on server'))) await sleep(100);
        const texts = since(from);
        expect(texts.some((text) => text.startsWith('Players on server')), `no "Players on server" message: ${JSON.stringify(texts)}`);
        return {
          status: 'info',
          detail: `send() replied ${JSON.stringify(reply)}; the output came as message events: ${texts.map((text) => JSON.stringify(text.slice(0, 70))).join(', ')}`,
        };
      });
      await check('a command in UTF-8 beyond Latin-1, echoed in a message', async () => {
        const from = seen.length;
        await rcon.send('rcon-grüße-🦀');
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline && !since(from).some((text) => text.startsWith('unknown command'))) await sleep(100);
        const echo = since(from).find((text) => text.startsWith('unknown command'));
        expect(echo === "unknown command 'rcon-grüße-🦀'", `got ${JSON.stringify(since(from))}`);
        return { detail: `message ${JSON.stringify(echo)}` };
      });
      await checkBurst(
        rcon,
        'burst of 20 concurrent commands',
        Array.from({ length: 20 }, (_, i) => ({ command: `rcon-burst-${i}`, accept: exactly('') })),
      );
    } else {
      await check("the server's version", async () => {
        const version = await rcon.send('version');
        expect(/^\d+\.\d+/.test(version), `got ${JSON.stringify(version)}`);
        return { status: 'info', detail: `BattlEye ${version}` };
      });
      let bans = '';
      await check('a reply in several parts: bans, after 40 addBan', async () => {
        const reasons = [];
        for (let i = 0; i < 40; i++) {
          const guid = randomBytes(16).toString('hex');
          reasons.push(guid);
          await rcon.send(`addBan ${guid} 0 rcon-verify reason ${i} ${'r'.repeat(60)}`);
        }
        bans = await rcon.send('bans');
        const missing = reasons.filter((guid) => !bans.includes(guid));
        expect(missing.length === 0, `${missing.length} of the 40 bans aren't in the list`);
        expect(Buffer.byteLength(bans) > 4_096, `only ${Buffer.byteLength(bans)} bytes`);
        return { detail: `${Buffer.byteLength(bans)} bytes, every ban in it` };
      });
      await check('raw: the parts of the bans reply', async () => {
        const raw = await RawBattlEye.open();
        try {
          await raw.login(PASSWORD);
          raw.command(0, 'bans');
          const parts = (await raw.packets.quiet(1_500, 6_000)).map((i) => i.data).filter((p) => p.type === 1 && p.seq === 0);
          const text = Buffer.concat(parts.map((p) => p.body.subarray(3))).toString('utf8');
          return {
            status: 'info',
            detail: `${parts.length} parts of ${parts.map((p) => p.length).join('/')} B (header \`00 count index\` each); put together, ${text === bans ? 'the library\'s reply' : 'NOT the library\'s reply'}`,
          };
        } finally {
          raw.close();
        }
      });
      await check('a message in UTF-8 beyond Latin-1: say -1', async () => {
        const from = seen.length;
        const reply = await rcon.send('say -1 rcon-grüße-🦀');
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline && !since(from).some((text) => text.includes('rcon-grüße-🦀'))) await sleep(100);
        const message = since(from).find((text) => text.includes('rcon-grüße-🦀'));
        expect(message !== undefined, `no message: ${JSON.stringify(since(from))}`);
        return { detail: `reply ${JSON.stringify(reply)}; message event ${JSON.stringify(message)}` };
      });
      await checkBurst(
        rcon,
        'burst of 20 concurrent commands (bans, players, version)',
        Array.from({ length: 20 }, (_, i) =>
          i % 4 === 0
            ? { command: 'bans', accept: exactly(bans) }
            : i % 4 === 1
              ? { command: 'players', accept: (reply) => reply.startsWith('Players on server') || `got ${JSON.stringify(reply.slice(0, 60))}` }
              : { command: 'version', accept: (reply) => /^\d+\.\d+/.test(reply) || `got ${JSON.stringify(reply)}` },
        ),
      );
      await check('a command lost on the way, then the next ones (a relay loses it)', async () => {
        const relay = await udpRelay();
        const lossy = await open(t, { port: relay.port, timeout: 3_000 });
        const events = [];
        lossy.on('disconnect', (error) => events.push(`disconnect ${error.code}`));
        lossy.on('reconnect', () => events.push('reconnect'));
        try {
          relay.lose((data) => data.includes('rcon-lost'));
          const lost = await lossy.send('say -1 rcon-lost').then(() => 'a reply', (error) => error.code ?? String(error));
          const next = await lossy.send('version');
          const after = await lossy.send('players');
          expect(relay.lost === 1, `the relay lost ${relay.lost} packets`);
          expect(lost === 'timeout', `the lost command got ${lost}`);
          expect(/^\d+\.\d+/.test(next) && after.startsWith('Players on server'), `then ${JSON.stringify([next, after])}`);
          expect(events.length === 0, `events: ${events.join(', ')}`);
          return { detail: 'the lost one failed with timeout; the next two got their own replies, on the same session' };
        } finally {
          await lossy.close();
          relay.close();
        }
      });
      await check('a keep-alive lost on the way (a relay loses it)', async () => {
        const relay = await udpRelay();
        const protocol = battleye({ keepAliveInterval: 1_000, keepAliveTimeout: 1_000 });
        const lossy = await open({ protocol, port: relay.port }, { timeout: 3_000 });
        const events = [];
        lossy.on('disconnect', (error) => events.push(`disconnect ${error.code}`));
        lossy.on('reconnect', () => events.push('reconnect'));
        try {
          relay.lose((data) => data.length === 9 && data[7] === 0x01); // an empty command
          await sleep(4_000);
          const next = await lossy.send('version');
          expect(relay.lost === 1, `the relay lost ${relay.lost} packets`);
          expect(/^\d+\.\d+/.test(next), `then ${JSON.stringify(next)}`);
          expect(events.length === 0, `events: ${events.join(', ')}`);
          return { detail: 'its retry got the answer; 4 s later a command got its reply, on the same session' };
        } finally {
          await lossy.close();
          relay.close();
        }
      });
    }

    await check('a command of 1,391 bytes gets its answer; a longer one is refused before sending', async () => {
      const longest = `${block ? 'rcon-' : 'say -1 '}${'x'.repeat(1_400)}`.slice(0, 1_391);
      const reply = await rcon.send(longest);
      try {
        await rcon.send(`${longest}x`);
      } catch (error) {
        expect(error instanceof RangeError, `expected a RangeError, got ${describe(error)}`);
        return { detail: `replied ${JSON.stringify(reply)}; then ${error.message}; the connection stayed ${rcon.state}` };
      }
      throw new Mismatch('the command was sent');
    });

    await check('a password over 32 bytes is refused before sending', async () => {
      try {
        const long = await connect({ ...t, host: HOST, password: PASSWORD.padEnd(33, 'x'), reconnect: false });
        await long.close();
      } catch (error) {
        expect(error instanceof RangeError, `expected a RangeError, got ${describe(error)}`);
        return { detail: error.message };
      }
      throw new Mismatch('connect() resolved');
    });

    await check('what the server says on its own arrives as a message event: another admin logs in', async () => {
      const from = seen.length;
      const raw = await RawBattlEye.open();
      try {
        await raw.login(PASSWORD);
        await sleep(2_000);
      } finally {
        raw.logout();
        raw.close();
      }
      return { status: 'info', detail: `${seen.length - from} message event(s): ${since(from).map((text) => JSON.stringify(text.slice(0, 70))).join(', ') || 'none'}` };
    });

    await check('idle for 60 s, past the 45 s the server allows, then a command still works', async () => {
      await sleep(60_000);
      const reply = await rcon.send(block ? '#players' : 'players');
      expect(rcon.state === 'open', `state ${rcon.state}`);
      return { detail: `the keep-alive held the login; the command replied ${JSON.stringify(reply.slice(0, 40))}` };
    }, 120_000);

    await check('messages the server sent on its own during the checks', async () => ({
      status: 'info',
      detail: `${seen.length}: ${[...new Set(seen.map((m) => m.text.replace(/\d+/g, '#').slice(0, 50)))].slice(0, 8).map((text) => JSON.stringify(text)).join(', ')}`,
    }));
  } finally {
    await rcon.close();
  }
  const probe = block ? '#players' : 'players';
  await checkRestart(t, {
    drive: probe,
    probe: { command: probe, accept: (reply) => (block ? reply === '' : reply.startsWith('Players on server')) || `got ${JSON.stringify(reply.slice(0, 60))}` },
    startLimit: 600_000,
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// WebRCON (Rust)
// ---------------------------------------------------------------------------------------------------------------------

/** Sends raw commands, each with Identifier 1000 + its index, and collects every message until the server is quiet. */
async function rawWebRcon(commands, quietFor = 2_000) {
  const raw = await RawWebSocket.open();
  try {
    expect(await raw.handshake(), 'the handshake failed');
    const from = raw.frames.items.length;
    commands.forEach((command, i) => raw.command(1000 + i, command));
    await raw.frames.quiet(quietFor, 20_000, from);
    return raw.messages(from);
  } finally {
    raw.close();
  }
}

async function webrconChecks() {
  const t = target('webrcon');
  await checkLogin(t);
  await checkWrongPassword(t, 'refused');

  await check('raw: how a wrong password is turned down', async () => {
    const raw = await RawWebSocket.open(`${PASSWORD}-wrong`);
    try {
      const closed = await raw.frames.until((f) => f.closed, 10_000);
      const after = closed ? `${closed.at - raw.connectedAt} ms after connecting` : 'still open after 10 s';
      const bytes = raw.head.length === 0 ? 'no byte' : `${raw.head.length} bytes: ${raw.head.subarray(0, 16).toString('hex')}`;
      return { status: 'info', detail: `the server sent ${bytes}, and closed the connection ${after}${raw.error ? ` (${raw.error})` : ''}` };
    } finally {
      raw.close();
    }
  });

  await check('raw: the messages each command answers with', async () => {
    const commands = ['server.save', 'echo rcon-raw', 'status', 'no.such.command', '', 'rcon.web'];
    const messages = await rawWebRcon(commands);
    const counts = commands.map((command, i) => {
      const mine = messages.filter((m) => m.Identifier === 1000 + i).map((m) => (m.Message === '' ? '(empty)' : 'text'));
      return `${JSON.stringify(command)}: ${mine.length} [${mine.join(', ')}]`;
    });
    const ids = messages.map((m) => m.Identifier).filter((id) => id >= 1000);
    const ordered = ids.every((id, i) => i === 0 || id >= ids[i - 1]);
    const others = messages.filter((m) => m.Identifier < 1000).map((m) => `${m.Identifier}/${m.Type}`);
    return { status: 'info', detail: `${counts.join('; ')}; by Identifier in the order sent: ${ordered}; others: ${others.join(', ') || 'none'}` };
  });

  await check('raw: does the server answer a WebSocket ping?', async () => {
    const raw = await RawWebSocket.open();
    try {
      expect(await raw.handshake(), 'the handshake failed');
      const from = raw.frames.items.length;
      raw.send(0x9, 'rcon-ping');
      const pong = await raw.frames.until((f) => f.opcode === 0xa, 3_000);
      const got = raw.frames.items.slice(from).map((f) => (f.data.closed ? 'close' : `opcode ${f.data.opcode}`));
      return { status: 'info', detail: pong ? `a pong with ${JSON.stringify(pong.payload.toString())}` : `no pong within 3 s (got: ${got.join(', ') || 'nothing'})` };
    } finally {
      raw.close();
    }
  });

  await check('raw: 8 connections right after one another, with the right password', async () => {
    await sleep(6_000); // what came before is out of the server's count
    const outcomes = [];
    for (let i = 0; i < 8; i++) {
      const raw = await RawWebSocket.open(PASSWORD, 5_000, false);
      try {
        outcomes.push((await raw.handshake()) ? 'accepted' : 'closed');
      } finally {
        raw.close();
      }
    }
    await sleep(6_000);
    const after = await RawWebSocket.open();
    try {
      outcomes.push(`and 6 s later: ${(await after.handshake()) ? 'accepted' : 'closed'}`);
    } finally {
      after.close();
    }
    return { status: 'info', detail: outcomes.join(', ') };
  });

  const rcon = await open(t, { timeout: 30_000 });
  const seen = [];
  rcon.on('message', (message) => seen.push(message));
  let find = '';
  try {
    await check("the server's version", async () => {
      const version = (await rcon.send('version')).split('\n').map((line) => line.trim()).filter(Boolean);
      return { status: 'info', detail: version.join(' / ') };
    });

    await check('a reply of several messages: server.save', async () => {
      const reply = await rcon.send('server.save');
      const lines = reply.split('\n');
      expect(lines.length >= 2 && lines.at(-1) === 'Saving complete', `got ${JSON.stringify(reply)}`);
      return { detail: `${lines.length} lines, the last "Saving complete": ${JSON.stringify(reply.slice(0, 120))}` };
    });

    await check("a command Rust doesn't know, and an empty one, reply '' at once", async () => {
      const started = Date.now();
      const replies = [await rcon.send('no.such.command'), await rcon.send('')];
      expect(replies.every((reply) => reply === ''), `got ${JSON.stringify(replies)}`);
      return { detail: `both replied '' in ${Date.now() - started} ms` };
    });

    await check('a reply in UTF-8 beyond Latin-1', async () => {
      const text = 'grüße 🦀 ✓ ünïcödé';
      const reply = await rcon.send(`echo ${text}`);
      expect(reply === text, `got ${JSON.stringify(reply)}`);
      return { detail: `echo answered ${JSON.stringify(reply)}` };
    });

    // `find .` lists every setting with its value, and a few of them, such as the game's clock, change between two
    // listings: compared with their numbers masked.
    const settled = (text) => text.replace(/\d+/g, '#');
    await check('a reply over 100 KB: find .', async () => {
      find = await rcon.send('find .');
      expect(Buffer.byteLength(find) > 100_000, `only ${find.length} chars`);
      const again = await rcon.send('find .');
      expect(settled(again) === settled(find), 'a second find . differs, its numbers masked');
      const lines = [find.split('\n'), again.split('\n')];
      const changed = lines[0].filter((line, i) => line !== lines[1][i]).length;
      return { detail: `${Buffer.byteLength(find)} bytes in ${lines[0].length} lines; the same twice but for ${changed} line(s) whose numbers changed` };
    });

    await checkBurst(
      rcon,
      'burst of 64 concurrent commands (find ., server.save, echo)',
      Array.from({ length: 64 }, (_, i) =>
        i % 16 === 0 && find
          ? { command: 'find .', accept: exactly(find, settled) }
          : i % 16 === 8
            ? { command: 'server.save', accept: (reply) => reply.endsWith('Saving complete') || `got ${JSON.stringify(reply.slice(-60))}` }
            : { command: `echo rcon-burst-${i}`, accept: exactly(`rcon-burst-${i}`) },
      ),
    );

    await check('what the server says on its own arrives as a message event: say', async () => {
      const from = seen.length;
      const reply = await rcon.send('say rcon-say-1');
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && !seen.slice(from).some((m) => m.text.includes('rcon-say-1'))) await sleep(100);
      const said = seen.slice(from).find((m) => m.text.includes('rcon-say-1'));
      expect(said, `no message event; the reply was ${JSON.stringify(reply)}`);
      return { detail: `reply ${JSON.stringify(reply)}; a message event of type ${said.type}: ${JSON.stringify(said.text.slice(0, 80))}` };
    });

    await check('idle for 70 s, then a command still works', async () => {
      const events = [];
      const onDisconnect = (error) => events.push(`disconnect (${error.code})`);
      rcon.on('disconnect', onDisconnect);
      try {
        await sleep(70_000);
        const reply = await rcon.send('echo rcon-after-idle');
        expect(reply === 'rcon-after-idle' && events.length === 0, `reply ${JSON.stringify(reply)}, events: ${events.join(', ')}`);
        return { detail: 'the connection stayed open; the command got its reply' };
      } finally {
        rcon.off('disconnect', onDisconnect);
      }
    }, 120_000);

    await check('messages the server sent on its own during the checks', async () => {
      const types = {};
      for (const m of seen) types[m.type ?? '(none)'] = (types[m.type ?? '(none)'] ?? 0) + 1;
      return { status: 'info', detail: `${seen.length}: ${Object.entries(types).map(([type, n]) => `${n} ${type}`).join(', ')}` };
    });
  } finally {
    await rcon.close();
  }
  // Rust takes the connection again long before it has loaded its world, and answers once it has.
  await checkRestart(t, {
    probe: { command: 'echo rcon-burst-99', accept: exactly('rcon-burst-99') },
    startLimit: 600_000,
    probeTimeout: 600_000,
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------------------------------------------------

function section() {
  const image = setting('VERIFY_IMAGE', '-');
  const lines = [
    `<!-- begin ${SERVER} -->`,
    `### ${setting('VERIFY_TITLE', SERVER)}`,
    '',
    `- Image: \`${image}\`, memory cap ${setting('VERIFY_MEMORY', '-')}, rcon port bound to 127.0.0.1.`,
    `- Server: ${setting('VERIFY_VERSION', 'unknown')}`,
    `- Run: ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC, @kldzj/rcon at ${setting('VERIFY_REVISION', '?')}, Node ${process.version}.`,
    `- Connected with ${GAME ? `\`game: '${GAME}'\`` : `\`protocol: '${PROFILE === 'srcds' || PROFILE === 'source-game' ? 'source' : PROFILE}'\``}.`,
    '',
    '| Check | Result | Detail |',
    '|---|---|---|',
    ...results.map((r) => `| ${r.name.replace(/\|/g, '\\|')} | ${r.status} | ${r.detail.replace(/\|/g, '\\|')} |`),
  ];
  if (notes.length > 0) lines.push('', 'Notes:', ...notes.map((n) => `- ${n}`));
  lines.push(`<!-- end ${SERVER} -->`);
  return lines.join('\n');
}

function writeFindings() {
  const path = setting('VERIFY_FINDINGS');
  const begin = `<!-- begin ${SERVER} -->`;
  const end = `<!-- end ${SERVER} -->`;
  let text = fs.existsSync(path) ? fs.readFileSync(path, 'utf8') : '# Real-server findings\n';
  const from = text.indexOf(begin);
  const to = text.indexOf(end);
  if (from !== -1 && to > from) text = text.slice(0, from) + section() + text.slice(to + end.length);
  else text = `${text.trimEnd()}\n\n${section()}\n`;
  fs.writeFileSync(path, text);
}

const profiles = {
  minecraft: minecraftChecks,
  factorio: factorioChecks,
  srcds: srcdsChecks,
  goldsrc: goldsrcChecks,
  quake3: quake3Checks,
  webrcon: webrconChecks,
  battleye: battleyeChecks,
  'source-game': sourceGameChecks,
};

async function main() {
  const mode = process.argv[2];
  if (mode === 'ready') {
    await waitReady(Number(setting('VERIFY_READY_TIMEOUT', '600')) * 1000);
    return;
  }
  if (mode !== 'check') throw new Error('usage: node run.mjs ready|check');
  const checks = profiles[PROFILE];
  if (!checks) throw new Error(`unknown profile ${PROFILE}`);
  try {
    await within(60 * 60_000, 'all checks', checks());
  } catch (error) {
    record('the run', 'fail', describe(error));
  }
  writeFindings();
  const failed = results.filter((r) => r.status === 'fail').length;
  console.log(`${results.length} results, ${failed} failed`);
  process.exitCode = failed > 0 ? 1 : 0;
}

main().catch((error) => {
  console.error(scrub(describe(error)));
  process.exit(2);
});
