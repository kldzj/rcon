import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { once } from 'node:events';
import { inspect } from 'node:util';
import { connect, quake3 } from '../src/index';
import type { RconError } from '../src/index';
import { ReplyParts } from '../src/protocols/shared';
import { MAX_LINE, Quake3Server, SPLIT } from './servers/quake3';
import type { Outgoing } from './servers/quake3';
import { assertNoSecret, echoTokens, until } from './helpers';
import {
  answered,
  FAST,
  fixture,
  freePort,
  isEcho,
  isRconError,
  MAX_PAYLOAD,
  oobPacket,
  password,
  ran,
  rejection,
  sentWith,
  sleep,
} from './quake3-helpers';

/** 60 prints of 50 bytes, 3,000 in all: 20 fit the 1,007 bytes of a packet, so three packets of 1,000. */
const THREE_PACKETS = Array.from({ length: 60 }, (_, i) => `line ${String(i).padStart(2, '0')} ${'.'.repeat(41)}\n`).join('');

/** A server whose `map q3dm17` prints THREE_PACKETS and works 2 s after each full packet, as map does while it loads. */
const MAP = 'map q3dm17';
const loadsLikeMap = {
  reply: (command: string) => (command === MAP ? THREE_PACKETS : `ran ${command}\n`),
  flushPause: (command: string) => (command === MAP ? 2_000 : 0),
};

// These tests have their own servers and buckets, so they run side by side to keep the suite short.
describe('quake3', { concurrency: true }, () => {
  test('a 3 KB reply split across packets comes back whole', async (t) => {
    const f = fixture(t);
    assert.equal(Buffer.byteLength(THREE_PACKETS), 3_000);
    const replies: Record<string, string> = { big: THREE_PACKETS, lines: 'one\ntwo\n', unterminated: 'no newline' };
    const server = await f.server({ reply: (command) => replies[command] ?? `ran ${command}\n` });
    const rcon = await f.connect(server);
    assert.equal(rcon.protocol, 'quake3');
    assert.equal(await rcon.send('big'), THREE_PACKETS);
    const packets = server.sent.filter((packet) => packet.command === 'big');
    assert.deepEqual(
      packets.map((packet) => Buffer.byteLength(packet.text)),
      [1_000, 1_000, 1_000],
    );
    assert.equal(SPLIT, 1_007);
    assert.equal(await rcon.send('lines'), 'one\ntwo\n');
    assert.equal(await rcon.send('unterminated'), 'no newline');
    // A command that prints nothing still gets its packet, an empty print.
    assert.equal(await rcon.send(''), '');
    assert.equal(await rcon.send('   '), '');
    assert.equal(await rcon.send('echo hi   there'), 'hi there\n');
    assert.deepEqual(ran(server), ['big', 'lines', 'unterminated', '', '', 'echo hi   there']);
    // Each command was followed by its echo, whose answer is a packet of its own: the token and a newline.
    const echoes = server.sent.filter((packet) => isEcho(packet.command));
    assert.equal(echoes.length, 1 + 6); // with the login check's
    for (const echo of echoes) assert.equal(echo.text, `${echo.command!.slice('echo '.length)}\n`);
  });

  test('echo: a command that prints as it works, like map, comes back whole however long it pauses between packets', async (t) => {
    const f = fixture(t);
    const server = await f.server(loadsLikeMap);
    const rcon = await f.connect(server);
    const started = performance.now();
    assert.equal(await rcon.send(MAP, { timeout: 10_000 }), THREE_PACKETS);
    const took = performance.now() - started;
    assert.ok(took >= 4_000, `two pauses of 2 s took ${took} ms`);
    assert.equal(server.sent.filter((packet) => packet.command === MAP).length, 3);
    assert.equal(await rcon.send('next'), 'ran next\n');
    assert.deepEqual(ran(server), [MAP, 'next']);
    assert.equal(server.infoRequests.length, 1, 'only the connect probed');
  });

  test("quiet: a reply ends at the command's first pause longer than quietPeriod, and the rest lands in the next reply", async (t) => {
    // The documented limit of replyEnd: 'quiet', pinned: ioquake3 sends a full buffer while the command still runs.
    const f = fixture(t);
    const server = await f.server(loadsLikeMap);
    const rcon = await f.connect(server, { replyEnd: 'quiet', quietPeriod: 150 });
    const texts = () => server.sent.filter((packet) => packet.command === MAP).map((packet) => packet.text);
    const first = await rcon.send(MAP, { timeout: 10_000 });
    assert.equal(first, texts()[0], 'the reply is the first packet');
    assert.notEqual(first, THREE_PACKETS);
    // `next` went during the pause, so the next packet of map's output was taken for its reply.
    assert.equal(await rcon.send('next'), texts()[1]);
    await until(() => server.sent.some((packet) => packet.command === 'next'), 5_000);
    await sleep(200);
    assert.equal(await rcon.send('after'), 'ran after\n');
    assert.deepEqual(ran(server), [MAP, 'next', 'after']);
  });

  test('quiet: the quiet period starts at the first reply packet: a command whose reply comes after 2 s (timeout 5 s) succeeds', async (t) => {
    const f = fixture(t);
    const slow = 'slow line\n'.repeat(250); // 2,500 bytes: three packets
    const server = await f.server({
      delay: (command) => (command === 'slow' ? 2_000 : 0),
      reply: (command) => (command === 'slow' ? slow : `ran ${command}\n`),
    });
    const rcon = await f.connect(server, { replyEnd: 'quiet', quietPeriod: 150 });
    const started = performance.now();
    assert.equal(await rcon.send('slow', { timeout: 5_000 }), slow);
    const took = performance.now() - started;
    assert.ok(took >= 2_000, `it took ${took} ms`);
    assert.equal(server.sent.filter((packet) => packet.command === 'slow').length, 3);
    assert.equal(await rcon.send('after'), 'ran after\n');
    assert.equal(server.infoRequests.length, 1, 'only the connect probed');
  });

  test('wrong password → connect rejects auth; no server password → auth', async (t) => {
    const f = fixture(t);
    const wrong = await f.server({ password: 'something else' });
    await assert.rejects(f.connect(wrong), (error) => {
      isRconError('auth')(error);
      assert.equal((error as Error).message, 'The server rejected the password');
      assertNoSecret(error, password);
      return true;
    });
    await sleep(50);
    // The login sent one check, with the password, once; it never retried.
    assert.equal(wrong.failures, 1);
    assert.equal(wrong.rconPackets.length, 1);

    const none = await f.server({ password: '' });
    await assert.rejects(f.connect(none), (error) => {
      isRconError('auth')(error);
      assert.match((error as Error).message, /no rcon password set/);
      return true;
    });
    assert.equal(none.rconPackets.length, 1);
  });

  test('password changed mid-session → that send rejects auth, the drop comes first, and nothing more is sent', async (t) => {
    const f = fixture(t);
    const server = await f.server();
    const rcon = await f.connect(server);
    assert.equal(await rcon.send('before'), 'ran before\n');
    const order: string[] = [];
    rcon.on('disconnect', (error) => order.push(`disconnect ${error.code}`));
    rcon.on('reconnect', () => order.push('reconnect'));
    const closed = once(rcon, 'close');
    server.password = 'changed';
    const rejected = rcon.send('rejected').catch((error: RconError) => order.push(`rejected ${error.code}`));
    const queued = rcon.send('queued').catch((error: RconError) => order.push(`queued ${error.code}`));
    await Promise.all([rejected, queued]);
    const [reason] = (await closed) as [RconError];
    isRconError('auth')(reason);
    assert.equal(rcon.state, 'closed');
    assert.deepEqual(order, ['disconnect auth', 'rejected auth', 'queued auth']);

    await sleep(50);
    // The rejected command and its echo, which went with it, carried the old password; nothing went out after them:
    // no probe, no queued command.
    assert.equal(server.failures, 2);
    assert.equal(sentWith(server, 'queued'), 0);
    assert.equal(server.infoRequests.length, 1);
    assert.deepEqual(ran(server), ['before']);
  });

  test('password containing a space → TypeError at connect; a line over 1023 bytes → RangeError', async (t) => {
    const f = fixture(t);
    const server = await f.server();
    const rcon = await f.connect(server);
    // ioquake3 keeps 1,023 bytes of a line: `rcon <password> <command>`.
    const limit = MAX_PAYLOAD - Buffer.byteLength(password);
    const longest = 'x'.repeat(limit);
    assert.equal(await rcon.send(longest), `ran ${longest}\n`);
    assert.equal(server.rconPackets.find((packet) => packet.text.endsWith(longest))?.length, 4 + MAX_LINE);

    const received = server.received.length;
    const namesTheLimit = (error: unknown) => {
      assert.ok(error instanceof RangeError, `expected a RangeError, got ${inspect(error)}`);
      assert.match(error.message, new RegExp(`${MAX_PAYLOAD} bytes`));
      // The limit for this password would tell the password's length.
      assert.doesNotMatch(error.message, new RegExp(`\\b${limit}\\b`));
      assertNoSecret(error, password);
      return true;
    };
    await assert.rejects(rcon.send(`${longest}x`), namesTheLimit);
    // One character short of the limit, but one byte over: the limit counts bytes.
    await assert.rejects(rcon.send(`${'x'.repeat(limit - 1)}é`), namesTheLimit);
    await assert.rejects(rcon.send('say a\nb'), TypeError);
    await assert.rejects(rcon.send('say a\0b'), TypeError);
    assert.equal(server.received.length, received, 'a rejected command was sent');
    assert.equal(rcon.state, 'open');
    assert.equal(await rcon.send('still works'), 'ran still works\n');

    // Passwords the server can never match: TypeErrors at connect, before anything is sent, saying why.
    const unused = await f.server();
    const reasons: [string, RegExp][] = [
      ['pass word', /space/],
      ['pass\tword', /space or a control character/],
      ['"password"', /double quote/],
      ['pass//word', /comment/],
      ['pass/*word', /comment/],
      ['pass%word', /%/],
      ['pässword', /ASCII/],
      ['', /empty/],
    ];
    for (const [bad, why] of reasons) {
      await assert.rejects(f.connect(unused, { password: bad }), (error) => {
        assert.ok(error instanceof TypeError, inspect(error));
        assert.match(error.message, why);
        if (bad !== '') assertNoSecret(error, bad);
        return true;
      });
    }
    // The echo, `echo rcon-end-<8 hex digits>-<n>` with up to 16 digits, has to fit beside the password.
    const tooLong = (error: unknown) => error instanceof RangeError && /978 bytes/.test(error.message);
    await assert.rejects(f.connect(unused, { password: 'p'.repeat(979) }), tooLong);
    assert.equal(unused.received.length, 0);
  });

  test('the longest password that fits leaves room for the echo', async (t) => {
    const f = fixture(t);
    const longest = 'p'.repeat(978);
    const server = await f.server({ password: longest });
    const rcon = await f.connect(server, { password: longest });
    assert.equal(await rcon.send('status'), 'ran status\n');
    const echo = server.rconPackets.at(-1)!;
    assert.ok(isEcho(echo.text.slice(`rcon ${longest} `.length)), echo.text);
  });

  for (const replyEnd of ['echo', 'quiet'] as const) {
    test(`${replyEnd}: a late packet after a timeout is not given to the next command`, async (t) => {
      const f = fixture(t);
      const late = 'late output\n'.repeat(200); // three packets
      const server = await f.server({
        delay: (command) => (command === 'slow' ? 300 : 0),
        reply: (command) => (command === 'slow' ? late : `ran ${command}\n`),
      });
      const rcon = await f.connect(server, { replyEnd });
      let disconnects = 0;
      rcon.on('disconnect', () => disconnects++);
      await assert.rejects(rcon.send('slow', { timeout: 100 }), isRconError('timeout'));
      // Sent while the server is still busy with `slow`, so its late output arrives first.
      assert.equal(await rcon.send('next'), 'ran next\n');
      assert.equal(await rcon.send('after'), 'ran after\n');
      assert.deepEqual(ran(server), ['slow', 'next', 'after']);
      // The probe after the timeout, which checks the server is still there.
      assert.equal(server.infoRequests.length, 2);
      const kinds = answered(server);
      const expected =
        replyEnd === 'echo'
          ? // `slow`'s echo ends the discarding; `next` went without waiting for it.
            ['slow', 'slow', 'slow', 'echo', 'info', 'next', 'echo', 'after', 'echo']
          : // The probe's answer ends the discarding; `next` went only after it.
            ['slow', 'slow', 'slow', 'info', 'next', 'after'];
      assert.deepEqual(kinds.slice(kinds.indexOf('slow')), expected);
      assert.equal(disconnects, 0);
    });
  }

  test("echo: when an abandoned command's echo is lost, the next command fails with timeout instead of taking output", async (t) => {
    const f = fixture(t);
    const server = await f.server({
      delay: (command) => (command === 'slow' ? 300 : 0),
      reply: (command) => (command === 'slow' ? 'late output\n'.repeat(200) : `ran ${command}\n`),
    });
    const rcon = await f.connect(server);
    server.fault((packet) => isEcho(packet.command), { kind: 'drop' }); // `slow`'s echo
    await assert.rejects(rcon.send('slow', { timeout: 100 }), isRconError('timeout'));
    // Its output and echo come after `slow`'s, while the client still discards: `next`'s echo shows the loss.
    await assert.rejects(rcon.send('next'), (error) => {
      isRconError('timeout')(error);
      assert.match((error as Error).message, /lost/);
      return true;
    });
    assert.equal(await rcon.send('after'), 'ran after\n');
    assert.deepEqual(ran(server), ['slow', 'next', 'after']);
    assert.equal(rcon.state, 'open');
  });

  test("echo: an earlier command's echo that arrives while an abandoned command's output is discarded doesn't end it", async (t) => {
    const f = fixture(t);
    const server = await f.server({ delay: (command) => (command === 'slow' ? 200 : command === 'next' ? 200 : 0) });
    const rcon = await f.connect(server);
    const loginToken = server.rconPackets[0]!.text.split(' ').at(-1)!; // `rcon <password> echo <token>`
    server.fault((packet) => isEcho(packet.command), { kind: 'drop' }); // `slow`'s echo
    await assert.rejects(rcon.send('slow', { timeout: 50 }), isRconError('timeout'));
    // `next` goes once the probe is answered, while the client still discards `slow`'s output.
    const next = rcon.send('next');
    await until(() => server.executed.includes('next'));
    // While it runs: a late copy of the login check's echo, then what could be more of `slow`'s output.
    server.injectPrint(`${loginToken}\n`);
    server.injectPrint('late output of slow\n');
    await assert.rejects(next, (error) => {
      isRconError('timeout')(error);
      assert.match((error as Error).message, /lost/);
      return true;
    });
    assert.equal(await rcon.send('after'), 'ran after\n');
  });

  test('echo: a copy of an earlier echo never ends a reply early; a reply lost whole fails with timeout', async (t) => {
    const f = fixture(t);
    const replies: Record<string, string> = { second: THREE_PACKETS, nothing: '' };
    const server = await f.server({ reply: (command) => replies[command] ?? `ran ${command}\n` });
    const rcon = await f.connect(server);
    // A copy of `first`'s echo arrives between the packets of `second`'s reply.
    server.fault((packet) => isEcho(packet.command), { kind: 'duplicate', after: (packet) => packet.command === 'second' });
    assert.equal(await rcon.send('first'), 'ran first\n');
    assert.equal(await rcon.send('second'), THREE_PACKETS);
    assert.equal(server.released.length, 1, 'the copy went');

    // Every command gets at least one packet: none before the echo means it was lost.
    server.fault((packet) => packet.command === 'nothing', { kind: 'drop' });
    await assert.rejects(rcon.send('nothing'), isRconError('timeout'));
    assert.equal(await rcon.send('nothing'), '');
    assert.equal(rcon.state, 'open');
  });

  test("quiet: a probe's late answer can't end the discarding of another's: only the answer with its own challenge does", async (t) => {
    const f = fixture(t);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const server = await f.server({
      delay: (command) => (command === 'held' ? held : 0),
      reply: (command) => (command === 'held' ? 'late output\n' : `ran ${command}\n`),
    });
    const rcon = await f.connect(server, { replyEnd: 'quiet' });
    await assert.rejects(rcon.send('held', { timeout: 50 }), isRconError('timeout'));
    await until(() => server.infoRequests.length === 2); // the probe is out, waiting behind `held`
    const next = rcon.send('next');
    // An answer to another getinfo, such as a copy of the connect's, arriving before `held`'s output.
    server.inject(oobPacket('infoResponse\n\\hostname\\noname\\challenge\\0123456789abcdef'));
    await sleep(50);
    release();
    assert.equal(await next, 'ran next\n');
    assert.deepEqual(ran(server), ['held', 'next']);
  });

  test('quiet: a stray print between commands holds the next one for the quiet period, and never joins its reply', async (t) => {
    const f = fixture(t);
    const server = await f.server();
    const rcon = await f.connect(server, { replyEnd: 'quiet', quietPeriod: 200 });
    assert.equal(await rcon.send('first'), 'ran first\n');
    const stray = performance.now();
    server.injectPrint('stray\n');
    await sleep(20); // for it to land
    assert.equal(await rcon.send('second'), 'ran second\n');
    const arrived = server.rconPackets.find((packet) => packet.text.endsWith(' second'))!.at;
    assert.ok(arrived - stray >= 190, `the command reached the server ${arrived - stray} ms after a stray packet`);
  });

  for (const replyEnd of ['echo', 'quiet'] as const) {
    test(`${replyEnd}: send() cancelled through its own AbortSignal after it went out rejects at once; its late output is discarded`, async (t) => {
      const f = fixture(t);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const server = await f.server({
        delay: (command) => (command === 'held' ? held : 0),
        reply: (command) => (command === 'held' ? 'late output\n'.repeat(200) : `ran ${command}\n`),
      });
      const rcon = await f.connect(server, { replyEnd });
      const controller = new AbortController();
      const cancelled = rcon.send('held', { signal: controller.signal });
      await until(() => server.executed.includes('held'));
      const reason = new Error('the user gave up');
      const aborted = performance.now();
      controller.abort(reason);
      await assert.rejects(cancelled, (error) => error === reason);
      assert.ok(performance.now() - aborted < 1_000);

      const next = rcon.send('next');
      await sleep(50);
      release();
      assert.equal(await next, 'ran next\n');
      // An already-aborted signal rejects before anything is sent.
      const before = server.received.length;
      await assert.rejects(rcon.send('never', { signal: AbortSignal.abort(reason) }), (error) => error === reason);
      assert.equal(server.received.length, before);
      assert.deepEqual(ran(server), ['held', 'next']);
    });
  }

  test('send() settles at once when it is aborted, or times out, while it waits for a token or for the quiet period', async (t) => {
    const f = fixture(t);
    // A bucket of 2 that takes 5 s to refill: the connect used both tokens, and a command needs two, with its echo.
    const slow = { burst: 2, period: 5_000 };
    const server = await f.server({ rateLimit: slow });
    const rcon = await f.connect(server, { burst: slow.burst, refillInterval: slow.period });
    const reason = new Error('stop');
    const atOnce = async (send: Promise<string>, abort: () => void, check: (error: unknown) => boolean) => {
      await sleep(50);
      const started = performance.now();
      abort();
      await assert.rejects(send, check);
      const waited = performance.now() - started;
      assert.ok(waited < 1_000, `it settled ${waited} ms after the abort`);
    };
    const waitsForToken = new AbortController();
    await atOnce(
      rcon.send('waits for a token', { signal: waitsForToken.signal }),
      () => waitsForToken.abort(reason),
      (error) => error === reason,
    );
    // A timeout spent waiting for a token asks the server nothing.
    await assert.rejects(rcon.send('times out', { timeout: 100 }), isRconError('timeout'));

    // The quiet period: a stray print every 20 ms, so that 100 ms never pass without one.
    const quiet = await f.server();
    const patient = await f.connect(quiet, { replyEnd: 'quiet', quietPeriod: 100 });
    const stream = setInterval(() => quiet.injectPrint('stray\n'), 20);
    t.after(() => clearInterval(stream));
    await sleep(50);
    const waitsForQuiet = new AbortController();
    const waiting = patient.send('waits for quiet', { signal: waitsForQuiet.signal });
    await sleep(300);
    await atOnce(waiting, () => waitsForQuiet.abort(reason), (error) => error === reason);
    await assert.rejects(patient.send('times out', { timeout: 200 }), isRconError('timeout'));
    clearInterval(stream);
    await sleep(100);
    assert.deepEqual(ran(server), []);
    assert.deepEqual(ran(quiet), []);
    // Nothing was sent, so nothing is discarded later: no probe.
    assert.equal(server.infoRequests.length, 1);
    assert.equal(quiet.infoRequests.length, 1);
    assert.equal(rcon.state, 'open');
  });

  test('server gone → probe with getinfo → disconnect; back → reconnect', async (t) => {
    const f = fixture(t);
    const server = await f.server();
    const rcon = await f.connect(server, { probeTimeout: 100 });
    const events: string[] = [];
    rcon.on('disconnect', (error) => events.push(`disconnect ${error.code}`));
    rcon.on('reconnect', () => events.push('reconnect'));
    const disconnected = once(rcon, 'disconnect');

    server.answering = false;
    await assert.rejects(rcon.send('unanswered', { timeout: 100 }), isRconError('timeout'));
    const [error] = (await disconnected) as [RconError];
    isRconError('timeout')(error);
    assert.match(error.message, /did not answer/);
    assert.equal(rcon.state, 'reconnecting');
    // The probe was a getinfo, which carries no password.
    assert.ok(server.infoRequests.length >= 2);

    // A command sent while reconnecting waits for the new session.
    const queued = rcon.send('queued', { timeout: 5_000 });
    await sleep(200);
    assert.equal(rcon.state, 'reconnecting');
    const reconnected = once(rcon, 'reconnect');
    server.answering = true;
    await reconnected;
    assert.equal(await queued, 'ran queued\n');
    assert.deepEqual(events, ['disconnect timeout', 'reconnect']);
    assert.deepEqual(ran(server), ['queued']);
  });

  test('server gone: a command queued behind one that times out is never sent before the drop, and waits for the reconnect', async (t) => {
    const f = fixture(t);
    const server = await f.server();
    const rcon = await f.connect(server, { probeTimeout: 100 });
    const disconnected = once(rcon, 'disconnect');

    server.answering = false;
    const unanswered = rejection(rcon.send('unanswered', { timeout: 100 }));
    // Queued behind it: once it times out, the probe has to answer before this goes. The probe gets no answer, so this
    // never went, and the drop leaves it waiting for the new session instead of failing it.
    const queued = rcon.send('queued', { timeout: 5_000 }).then(
      (reply) => ({ reply }),
      (error: unknown) => ({ error }),
    );
    isRconError('timeout')(await unanswered);
    const [error] = (await disconnected) as [RconError];
    isRconError('timeout')(error);
    assert.match(error.message, /did not answer/);
    assert.ok(!server.rconPackets.some((packet) => packet.text.endsWith(' queued')), 'queued went before the drop');

    const reconnected = once(rcon, 'reconnect');
    server.answering = true;
    await reconnected;
    assert.deepEqual(await queued, { reply: 'ran queued\n' });
    assert.deepEqual(ran(server), ['queued']);
  });

  test('a command queued behind one that times out goes once the probe is answered, with its own reply', async (t) => {
    const f = fixture(t);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const server = await f.server({ delay: (command) => (command === 'slow' ? held : 0) });
    const rcon = await f.connect(server, { probeTimeout: 2_000 });
    const slow = rejection(rcon.send('slow', { timeout: 100 }));
    const next = rcon.send('next', { timeout: 5_000 });
    isRconError('timeout')(await slow);
    // The server is still busy with `slow`, so the probe waits behind it, and so does `next`.
    await sleep(200);
    const nextWent = server.rconPackets.some((packet) => packet.text.endsWith(' next'));
    assert.ok(!nextWent, 'next went before the probe was answered');
    release();
    assert.equal(await next, 'ran next\n');
    assert.deepEqual(ran(server), ['slow', 'next']);
    assert.equal(rcon.state, 'open');
  });

  test('connections made with one quake3() object, as with a preset, and each reconnect use echo tokens of their own', async (t) => {
    const f = fixture(t);
    // One protocol object for connections to two servers: neither server learns the tokens used with the other, which
    // would let anyone who can spoof that server's address forge an echo, nor how many commands went to it.
    const protocol = quake3({ probeTimeout: 100, burst: FAST.burst, refillInterval: FAST.period });
    const [a, b] = await Promise.all([f.server(), f.server()]);
    const toA = await f.connect(a, { protocol });
    const toB = await f.connect(b, { protocol });
    assert.equal(await toA.send('status'), 'ran status\n');
    assert.equal(await toB.send('status'), 'ran status\n');

    // A reconnect is a session of its own, with tokens of its own; it works as before.
    const disconnected = once(toA, 'disconnect');
    a.answering = false;
    await assert.rejects(toA.send('unanswered', { timeout: 100 }), isRconError('timeout'));
    await disconnected;
    const reconnected = once(toA, 'reconnect');
    a.answering = true;
    await reconnected;
    assert.equal(await toA.send('again'), 'ran again\n');
    assert.deepEqual(ran(a), ['status', 'again']);

    // Each session's tokens share a prefix no other session has, and count from 1, the login check's.
    const seenByA = echoTokens(a.executed);
    const seenByB = echoTokens(b.executed);
    assert.deepEqual([...seenByA.values()], [[1, 2], [1, 2]]);
    assert.deepEqual([...seenByB.values()], [[1, 2]]);
    const prefixes = [...seenByA.keys(), ...seenByB.keys()];
    assert.equal(new Set(prefixes).size, 3, prefixes.join(' '));
  });

  test("the server's port closes → the ICMP answer drops the connection; back on the same port → reconnect", async (t) => {
    const f = fixture(t);
    const server = await f.server();
    const { port } = server;
    const rcon = await f.connect(server, { probeTimeout: 300 });
    const disconnected = once(rcon, 'disconnect');
    await server.close();
    const inFlight = rejection(rcon.send('in flight', { timeout: 2_000 }));
    // Settled here, so that a failure shows as this test's, not as an unhandled rejection.
    const queued = rcon.send('queued', { timeout: 10_000 }).then(
      (reply) => ({ reply }),
      (error: unknown) => ({ error }),
    );
    const [error] = (await disconnected) as [RconError];
    const rejected = await inFlight;
    // Linux reports each ICMP answer. Elsewhere an answer may go unreported. In CI, macOS reported the command's but
    // not the probe's, so the probe timed out; Windows reports none, so the command timed out first, then the probe.
    const linux = process.platform === 'linux';
    if (linux || error.code !== 'timeout') isRconError('refused')(error);
    else assert.match(error.message, /did not answer within 300 ms/);
    if (linux || (rejected as RconError).code !== 'timeout') {
      isRconError('closed')(rejected);
      assert.equal((rejected as RconError).cause, error);
    }

    const back = await Quake3Server.start({ password, port, rateLimit: FAST });
    t.after(() => back.close());
    await once(rcon, 'reconnect');
    // Whichever way the drop came, `queued` never went: it waited for the new session.
    assert.deepEqual(await queued, { reply: 'ran queued\n' });
    assert.deepEqual(ran(back), ['queued']);
    assert.deepEqual(back.rateLimited, []);
  });

  test('localhost works with a 127.0.0.1-only server', async (t) => {
    const f = fixture(t);
    const server = await f.server({ host: '127.0.0.1' });
    const rcon = await f.connect(server, { host: 'localhost' });
    assert.equal(await rcon.send('status'), 'ran status\n');
  });

  test("latin1 decodes 0xE9 as é; ioquake3 turns % and every non-ASCII byte of a command into '.'", async (t) => {
    const f = fixture(t);
    const server = await f.server({ encoding: 'latin1', reply: (command) => `${command} café\n` });
    const rcon = await f.connect(server, { encoding: 'latin1' });
    assert.equal(await rcon.send('say 100%'), 'say 100. café\n');
    assert.equal(await rcon.send('say é'), 'say . café\n');
    assert.deepEqual(ran(server), ['say 100.', 'say .']);
    // A character Latin-1 can't carry is a TypeError, never a silently changed byte.
    await assert.rejects(rcon.send('say 5 €'), (error) => error instanceof TypeError && /'latin1'/.test(error.message));

    const utf8 = await f.server({ reply: (command) => `${command} ✓\n` });
    const other = await f.connect(utf8);
    assert.equal(await other.send('say é'), 'say .. ✓\n'); // two bytes in UTF-8
  });

  test('the login check has to come back: a server that answers rcon with something else fails connect with protocol', async (t) => {
    const f = fixture(t);
    const server = await f.raw((data, reply) => {
      const text = data.subarray(4).toString('latin1');
      const challenge = /^getinfo (\S+)/.exec(text)?.[1];
      if (challenge) reply(oobPacket(`infoResponse\n\\challenge\\${challenge}`));
      else if (text.startsWith('rcon ')) reply(oobPacket('print\nUnknown command "echo"\n'));
    });
    await assert.rejects(f.connect(server), (error) => {
      isRconError('protocol')(error);
      assertNoSecret(error, password);
      return true;
    });
  });

  test("a packet that isn't Quake 3's: at the login, connect rejects code protocol; mid-session, the connection drops with protocol", async (t) => {
    const f = fixture(t);
    const junk = await f.raw((_data, reply) => reply(Buffer.from('RAW-PACKET-BYTES')));
    await assert.rejects(f.connect(junk), (error) => {
      isRconError('protocol')(error);
      assertNoSecret(error, 'RAW-PACKET-BYTES');
      return true;
    });

    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const server = await f.server({ delay: (command) => (command === 'held' ? held : 0) });
    const rcon = await f.connect(server);
    const disconnected = once(rcon, 'disconnect');
    const reconnected = once(rcon, 'reconnect');
    const pending = rejection(rcon.send('held'));
    await until(() => server.executed.includes('held'));
    server.inject(Buffer.from('RAW-PACKET-BYTES'));
    const [error] = (await disconnected) as [RconError];
    isRconError('protocol')(error);
    const rejected = await pending;
    isRconError('closed')(rejected);
    assert.equal((rejected as RconError).cause, error);
    assertNoSecret(error, 'RAW-PACKET-BYTES');
    release();
    await reconnected;
    assert.equal(await rcon.send('after'), 'ran after\n');
  });

  test('no password in any error', async (t) => {
    const f = fixture(t);
    const errors: unknown[] = [];
    const base = { password, protocol: quake3({ probeTimeout: 200 }) };

    // auth: a wrong password, and no password on the server
    errors.push(await rejection(f.connect(await f.server({ password: 'not the one the client has' }))));
    errors.push(await rejection(f.connect(await f.server({ password: '' }))));
    // refused, by the port and by DNS
    errors.push(await rejection(connect({ ...base, host: '127.0.0.1', port: await freePort() })));
    errors.push(await rejection(connect({ ...base, host: 'name.invalid', port: 27960 })));
    // timeout while connecting
    const silent = await f.server();
    silent.answering = false;
    errors.push(await rejection(connect({ ...base, host: '127.0.0.1', port: silent.port })));
    // protocol while connecting
    errors.push(await rejection(f.connect(await f.raw((_data, reply) => reply(Buffer.from('RAW-PACKET-BYTES'))))));
    // passwords the server can't match
    errors.push(await rejection(f.connect(silent, { password: `${password} x` })));
    errors.push(await rejection(f.connect(silent, { password: `${password}%` })));

    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const server = await f.server({ delay: (command) => (command === 'slow' ? 200 : command === 'held' ? held : 0) });
    const rcon = await f.connect(server);
    rcon.on('disconnect', (error) => errors.push(error));
    rcon.on('close', (error) => errors.push(error));
    // a command too long for the line
    errors.push(await rejection(rcon.send('x'.repeat(1_000))));
    // a command timeout
    errors.push(await rejection(rcon.send('slow', { timeout: 50 })));
    assert.equal(await rcon.send('in step'), 'ran in step\n');
    // a reply lost on the network
    server.fault((packet) => packet.command === 'lost', { kind: 'drop' });
    errors.push(await rejection(rcon.send('lost')));
    // closed, and protocol: a packet that isn't Quake 3's drops the connection with a command in flight
    const reconnected = once(rcon, 'reconnect');
    const inFlight = rejection(rcon.send('held'));
    await until(() => server.executed.includes('held'));
    server.inject(Buffer.from('RAW-PACKET-BYTES'));
    errors.push(await inFlight);
    release();
    await reconnected;
    // auth mid-session
    const closed = once(rcon, 'close');
    server.password = 'changed';
    errors.push(await rejection(rcon.send('rejected password')));
    await closed;

    const codes = new Set(errors.map((error) => (error as RconError).code).filter((code) => code !== undefined));
    assert.deepEqual([...codes].sort(), ['auth', 'closed', 'protocol', 'refused', 'timeout']);
    assert.ok(errors.some((error) => error instanceof TypeError));
    assert.ok(errors.some((error) => error instanceof RangeError));
    for (const error of errors) {
      assertNoSecret(error, password);
      assertNoSecret(error, 'RAW-PACKET-BYTES');
    }
  });
});

// These replace methods every connection uses, block the event loop, or depend on timing, so they run alone.

test('quiet: a print that arrives while a command waits for its token holds it for a quiet period too', async (t) => {
  const f = fixture(t);
  const limit = { burst: 3, period: 1_000 };
  const server = await f.server({ rateLimit: limit });
  const started = performance.now();
  const rcon = await f.connect(server, { replyEnd: 'quiet', quietPeriod: 300, burst: 3, refillInterval: 1_000 });
  assert.equal(await rcon.send('a'), 'ran a\n'); // with the connect's two packets, the bucket is full
  // `b`'s token comes 1,100 ms after the connect. A print 150 ms before, and one 100 ms after: as late output that
  // keeps coming.
  const at = (ms: number, text: string) => setTimeout(() => server.injectPrint(text), started + ms - performance.now());
  at(950, 'stray 1\n');
  at(1_200, 'stray 2\n');
  assert.equal(await rcon.send('b', { timeout: 5_000 }), 'ran b\n');
  assert.ok(performance.now() - started >= 1_500, 'b went before a quiet period had passed after the prints');
});

test('quiet: packets that arrive while the event loop is busy still join their reply: it ends only once they are read', async (t) => {
  const f = fixture(t);
  const part = 'long line\n'.repeat(100); // 1,000 bytes: one packet
  const server = await f.server({ reply: (command) => (command === 'long' ? part : `ran ${command}\n`) });
  const rcon = await f.connect(server, { replyEnd: 'quiet', quietPeriod: 150 });
  // The reply's first packet goes at once. 10 ms later two more go, and the event loop is blocked for 400 ms. The
  // server shares this event loop, so they go before the block starts: on the next tick, as dgram sends to an address
  // do, and then the block. It runs in the check phase, so once it ends the loop runs its timers first: the quiet
  // period is over by the clock, and the two packets are waiting unread, however long the OS took to deliver them.
  // The quiet period leaves 140 ms for the burst to come first: a stall that long would let both run in one check
  // phase, and the reply end before the burst's packets are read.
  const block = () => {
    const until = performance.now() + 400;
    while (performance.now() < until);
  };
  const burst = () => {
    server.injectPrint(part);
    server.injectPrint(part);
    process.nextTick(block);
  };
  let seen = 0;
  const watch = (packet: Outgoing) => {
    if (packet.command === 'long' && ++seen === 1) setTimeout(() => setImmediate(burst), 10);
    return false; // it only watches
  };
  server.fault(watch, { kind: 'drop' });
  assert.equal(await rcon.send('long'), part.repeat(3));
  assert.equal(seen, 1);
  assert.equal(await rcon.send('next'), 'ran next\n');
});

for (const replyEnd of ['echo', 'quiet'] as const) {
  test(`${replyEnd}: a reply over the size limit ends the session with code protocol`, async (t) => {
    const f = fixture(t);
    const server = await f.server({ reply: (command) => (command === 'huge' ? 'huge\n' : `ran ${command}\n`) });
    const rcon = await f.connect(server, { replyEnd });
    const disconnected = once(rcon, 'disconnect');
    const reconnected = once(rcon, 'reconnect');
    // The limit is 16 MiB; reaching it over UDP takes 17,000 packets, so the reply's parts say it is full instead.
    const add = t.mock.method(ReplyParts.prototype, 'add', () => false);
    const rejected = await rejection(rcon.send('huge'));
    add.mock.restore();
    const [error] = (await disconnected) as [RconError];
    isRconError('protocol')(error);
    assert.match(error.message, /over/);
    isRconError('closed')(rejected);
    await reconnected;
    assert.equal(await rcon.send('after'), 'ran after\n');
  });
}

test('a reply that fails to decode ends the session with code protocol, and nothing escapes the socket listener', async (t) => {
  const f = fixture(t);
  // Two packets: the server never decodes a buffer of this length, the client joins them into one.
  const odd = 1_333;
  const server = await f.server({
    reply: (command) => (command === 'odd' ? `${'z'.repeat(999)}\n${'z'.repeat(333)}` : `ran ${command}\n`),
  });
  const rcon = await f.connect(server);
  const disconnected = once(rcon, 'disconnect');
  const reconnected = once(rcon, 'reconnect');
  const toString = Buffer.prototype.toString;
  const decode = t.mock.method(Buffer.prototype, 'toString', function (this: Buffer, ...args: unknown[]) {
    if (this.length === odd) throw new Error('decoding failed');
    return (toString as (...args: unknown[]) => string).apply(this, args);
  });
  const rejected = await rejection(rcon.send('odd'));
  decode.mock.restore();
  const [error] = (await disconnected) as [RconError];
  isRconError('protocol')(error);
  isRconError('closed')(rejected);
  await reconnected;
  assert.equal(await rcon.send('after'), 'ran after\n');
});

test('gap: against a server that drops an rcon packet within 180 ms of the last (Urban Terror), each command and its echo go that far apart, and every reply comes back', async (t) => {
  const f = fixture(t);
  const urbanTerror = { gap: { valid: 180, invalid: 600 }, rateLimit: { burst: Infinity, period: 1_000 } };
  const server = await f.server(urbanTerror);
  const rcon = await f.connect(server, { burst: Infinity, gap: 180 });
  const commands = ['say one', 'say two', 'say three'];
  assert.deepEqual(
    await Promise.all(commands.map((command) => rcon.send(command))),
    commands.map((command) => `ran ${command}\n`),
  );
  assert.deepEqual(server.gapDropped, []);
  const times = server.rconPackets.map((packet) => packet.at);
  assert.equal(times.length, 1 + 2 * commands.length, 'the login check, then each command and its echo');
  for (let i = 1; i < times.length; i++) assert.ok(times[i]! - times[i - 1]! >= 180, `packet ${i} came too soon`);

  // Without the gap, the echo right behind a command is dropped (and the command too, so soon after the login check),
  // and the command never ends.
  const other = await f.server(urbanTerror);
  const plain = await f.connect(other, { burst: Infinity });
  isRconError('timeout')(await rejection(plain.send('say four', { timeout: 500 })));
  assert.ok(other.gapDropped.some((packet) => isEcho(packet.text.split(' ').slice(2).join(' '))), 'no echo was dropped');
});

test("Urban Terror's echo ends each word with a space: its token still ends the reply, and the reply is what the server printed", async (t) => {
  const f = fixture(t);
  const server = await f.server({ echoEachWord: true });
  const rcon = await f.connect(server);
  assert.equal(await rcon.send('say hello'), 'ran say hello\n');
  assert.equal(await rcon.send('echo two  words'), 'two words \n');
  const replies = await Promise.all(['one', 'two', 'three'].map((word) => rcon.send(`echo ${word}`)));
  assert.deepEqual(replies, ['one \n', 'two \n', 'three \n']);
});

test('rejections: a server that turns rcon down in other words, as ET: Legacy does, rejects with auth once they are named', async (t) => {
  const f = fixture(t);
  const legacy = { bad: 'Bad rconpassword\n', none: 'No rconpassword set on the server\n' };
  const rejections = [legacy.bad, legacy.none];
  const wrong = await f.server({ password: 'something else', rejections: legacy });
  await assert.rejects(f.connect(wrong, { rejections }), (error) => {
    isRconError('auth')(error);
    assert.equal((error as Error).message, 'The server rejected the password');
    return true;
  });
  const none = await f.server({ password: '', rejections: legacy });
  await assert.rejects(f.connect(none, { rejections }), (error) => {
    isRconError('auth')(error);
    assert.match((error as Error).message, /no rcon password set/);
    return true;
  });
  // Without them, the answer to the login check is none a Quake 3 server gives.
  await sleep(50);
  await assert.rejects(f.connect(wrong), isRconError('protocol'));
  // A text the module doesn't know still means auth; the message quotes nothing the server sent.
  const odd = await f.server({ password: 'something else', rejections: { bad: 'Go away\n', none: 'Not here\n' } });
  await assert.rejects(f.connect(odd, { rejections: ['Go away\n'] }), (error) => {
    isRconError('auth')(error);
    assert.equal((error as Error).message, 'The server turned rcon down');
    return true;
  });
});

test('quake3() options are checked', () => {
  assert.equal(quake3().name, 'quake3');
  const quiet = { replyEnd: 'quiet', quietPeriod: 1, burst: 1, refillInterval: 1, probeTimeout: 1 } as const;
  assert.equal(quake3(quiet).name, 'quake3');
  assert.equal(quake3({ replyEnd: 'echo', burst: 2 }).name, 'quake3');
  assert.equal(quake3({ burst: Infinity }).name, 'quake3');
  assert.throws(() => quake3(null as unknown as {}), TypeError);
  for (const replyEnd of ['', 'Echo', 'timeout', null, 1]) {
    assert.throws(() => quake3({ replyEnd: replyEnd as 'echo' }), TypeError, String(replyEnd));
  }
  // quietPeriod means nothing when the echo ends a reply: a TypeError that says so.
  for (const options of [{ quietPeriod: 150 }, { replyEnd: 'echo', quietPeriod: 150 }] as const) {
    assert.throws(
      () => quake3(options),
      (error) => error instanceof TypeError && /quietPeriod/.test(error.message) && /'quiet'/.test(error.message),
    );
  }
  for (const value of [0, -1, Number.NaN, Infinity, '100', null]) {
    assert.throws(() => quake3({ replyEnd: 'quiet', quietPeriod: value as number }), TypeError, `quietPeriod: ${value}`);
  }
  for (const name of ['refillInterval', 'probeTimeout'] as const) {
    for (const value of [0, -1, Number.NaN, Infinity, '100', null]) {
      assert.throws(() => quake3({ [name]: value as number }), TypeError, `${name}: ${String(value)}`);
    }
  }
  for (const burst of [0, -1, 2.5, Number.NaN, -Infinity, '10', null]) {
    assert.throws(() => quake3({ burst: burst as number }), TypeError, String(burst));
    assert.throws(() => quake3({ replyEnd: 'quiet', burst: burst as number }), TypeError, String(burst));
  }
  // A command and its echo go together, so echo needs a burst of 2; with a gap they go apart, so 1 will do.
  assert.throws(() => quake3({ burst: 1 }), (error) => error instanceof TypeError && /echo/.test(error.message));
  assert.equal(quake3({ burst: 1, gap: 500 }).name, 'quake3');
  assert.equal(quake3({ burst: Infinity, gap: 180, replyEnd: 'quiet' }).name, 'quake3');
  for (const value of [0, -1, Number.NaN, Infinity, '100', null]) {
    assert.throws(() => quake3({ gap: value as number }), TypeError, `gap: ${String(value)}`);
  }
  assert.equal(quake3({ rejections: ['Bad rconpassword\n', 'Bad rcon'] }).name, 'quake3');
  for (const value of [[], [''], ['ok', 2], 'Bad rcon', null, [null]]) {
    assert.throws(() => quake3({ rejections: value as string[] }), TypeError, `rejections: ${JSON.stringify(value)}`);
  }
});
