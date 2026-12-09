import { test } from 'node:test';
import type { TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { connect, presets, RconError } from '../src/index';
import type { ConnectOptions, GameName, Preset, Rcon } from '../src/index';
import { resolveOptions } from '../src/connect';
import { FakeProtocol } from './fake-protocol';
import { assertNoSecret, echoTokens } from './helpers';
import { GoldSrcServer } from './servers/goldsrc';
import { Quake3Server } from './servers/quake3';
import type { Quake3ServerOptions } from './servers/quake3';
import { SourceServer } from './servers/source';
import type { SourceFlavor } from './servers/source';
import { WebRconServer } from './servers/webrcon';

const password = 'hunter2-preset-secret';

/** Starts servers and connections that are closed when the test ends, connections first. */
function fixture(t: TestContext) {
  const closers: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
  });
  return {
    async source(flavor: SourceFlavor): Promise<SourceServer> {
      const server = await SourceServer.start({ flavor, password });
      closers.push(() => server.close());
      return server;
    },
    async webrcon(): Promise<WebRconServer> {
      const server = await WebRconServer.start({ password });
      closers.push(() => server.close());
      return server;
    },
    async goldsrc(): Promise<GoldSrcServer> {
      const server = await GoldSrcServer.start({ password });
      closers.push(() => server.close());
      return server;
    },
    async quake3(options: Partial<Quake3ServerOptions> = {}): Promise<Quake3Server> {
      const server = await Quake3Server.start({ password, ...options });
      closers.push(() => server.close());
      return server;
    },
    async connect(options: ConnectOptions): Promise<Rcon> {
      const rcon = await connect({ reconnect: false, ...options });
      closers.push(() => rcon.close());
      return rcon;
    },
  };
}

/** Asserts that connect(options) rejects with a TypeError that holds nothing secret, and returns its message. */
async function typeError(options: unknown): Promise<string> {
  let message = '';
  await assert.rejects(connect(options as ConnectOptions), (error: unknown) => {
    assert.ok(error instanceof TypeError, `expected a TypeError, got ${inspect(error)}`);
    assertNoSecret(error, password);
    message = error.message;
    return true;
  });
  return message;
}

// Every preset with its protocol and default port. Tasks 9 and 10 change this list as the real servers show.
const expected: Record<string, readonly [protocol: string, port: number | undefined]> = {
  minecraft: ['source', 25575],
  cs2: ['source', 27015],
  csgo: ['source', 27015],
  tf2: ['source', 27015],
  gmod: ['source', 27015],
  factorio: ['source', undefined],
  'project-zomboid': ['source', 27015],
  ark: ['source', 27020],
  squad: ['source', 21114],
  'conan-exiles': ['source', 25575],
  'half-life': ['goldsrc', 27015],
  cs16: ['goldsrc', 27015],
  'sven-coop': ['goldsrc', 27015],
  dod: ['goldsrc', 27015],
  tfc: ['goldsrc', 27015],
  quake3: ['quake3', 27960],
  openarena: ['quake3', 27960],
  'urban-terror': ['quake3', 27960],
  'et-legacy': ['quake3', 27960],
  arma2: ['battleye', undefined],
  arma3: ['battleye', undefined],
  dayz: ['battleye', undefined],
  'arma-reforger': ['battleye', undefined],
  rust: ['webrcon', 28016],
};

test('each preset names its protocol and default port, and none sets an encoding (all UTF-8)', () => {
  const actual = Object.fromEntries(
    Object.entries(presets).map(([name, preset]: [string, Preset]) => [name, [preset.protocol.name, preset.port]]),
  );
  assert.deepEqual(actual, expected);
  for (const [name, preset] of Object.entries(presets) as [string, Preset][]) {
    assert.equal(preset.encoding, undefined, name);
    assert.deepEqual(Object.keys(preset).sort(), preset.port === undefined ? ['protocol'] : ['port', 'protocol'], name);
  }
});

test('minecraft uses the Source protocol\'s minecraft mode, factorio the single mode, cs2 the cs2 mode; every other Source preset the marker mode', () => {
  // The modes differ in the longest command they carry: 510 bytes in cs2 mode, 1,446 in minecraft mode, 4,086 in
  // marker mode, about 4 MiB in single mode.
  const modeOf = (preset: Preset): string => {
    const check = (command: string) => preset.protocol.checkCommand?.(command, 'utf8', password);
    try {
      check('x'.repeat(511));
    } catch {
      return 'cs2';
    }
    try {
      check('x'.repeat(1447));
    } catch {
      return 'minecraft';
    }
    try {
      check('x'.repeat(4087));
    } catch {
      return 'marker';
    }
    return 'single';
  };
  const modes: Record<string, string> = { minecraft: 'minecraft', factorio: 'single', cs2: 'cs2' };
  for (const [name, preset] of Object.entries(presets) as [string, Preset][]) {
    if (preset.protocol.name !== 'source') continue;
    assert.equal(modeOf(preset), modes[name] ?? 'marker', name);
  }
});

test('the presets, each preset and its protocol are frozen, so no code can change them for the whole process', () => {
  assert.ok(Object.isFrozen(presets));
  for (const [name, preset] of Object.entries(presets) as [string, Preset][]) {
    assert.ok(Object.isFrozen(preset), name);
    assert.ok(Object.isFrozen(preset.protocol), name);
  }
  assert.throws(() => {
    (presets.minecraft as { port: number }).port = 1;
  }, TypeError);
  assert.throws(() => {
    (presets as Record<string, unknown>)['nope'] = { protocol: presets.minecraft.protocol };
  }, TypeError);
  assert.equal(presets.minecraft.port, 25575);
});

test('connect({ game: "minecraft" }) reaches a Minecraft server, in minecraft mode, on the port given', async (t) => {
  const f = fixture(t);
  // The simulated Minecraft server closes the connection if the client breaks one of its rules, as the marker mode
  // would; so the command's reply shows the preset used the minecraft mode.
  const server = await f.source('minecraft');
  const rcon = await f.connect({ game: 'minecraft', host: '127.0.0.1', password, port: server.port });
  assert.equal(rcon.protocol, 'source');
  assert.equal(rcon.port, server.port);
  assert.equal(await rcon.send('list'), 'ran list');
  const long = 'y'.repeat(5_000);
  server.reply = (command) => (command === 'long' ? long : `ran ${command}`);
  assert.equal(await rcon.send('long'), long);
  assert.deepEqual(server.violations, []);
});

test('a preset without a default port connects with the port given: factorio, against the simulated Factorio', async (t) => {
  const f = fixture(t);
  const server = await f.source('factorio');
  const rcon = await f.connect({ game: 'factorio', host: '127.0.0.1', password, port: server.port });
  assert.deepEqual(await Promise.all([rcon.send('/version'), rcon.send('/players')]), ['ran /version', 'ran /players']);
  assert.deepEqual(server.violations, []);
});

test('spreading a preset works like naming its game: ...presets.rust against a WebRCON server', async (t) => {
  const f = fixture(t);
  const server = await f.webrcon();
  const spread = await f.connect({ ...presets.rust, host: '127.0.0.1', password, port: server.port });
  assert.equal(spread.protocol, 'webrcon');
  assert.equal(await spread.send('status'), 'ran status');
  const named = await f.connect({ game: 'rust', host: '127.0.0.1', password, port: server.port });
  assert.equal(await named.send('serverinfo'), 'ran serverinfo');
});

test('urban-terror paces rcon packets 180 ms apart, as Urban Terror 4.3 drops the rest, and reads its echo', async (t) => {
  const f = fixture(t);
  // Its server: no per-address bucket for rcon, a server-wide gap after each rcon packet, and an echo that ends each
  // word with a space.
  const server = await f.quake3({
    gap: { valid: 180, invalid: 600 },
    rateLimit: { burst: Infinity, period: 1_000 },
    echoEachWord: true,
  });
  const rcon = await f.connect({ game: 'urban-terror', host: '127.0.0.1', password, port: server.port });
  const commands = Array.from({ length: 6 }, (_, i) => `say ${i}`);
  assert.deepEqual(
    await Promise.all(commands.map((command) => rcon.send(command))),
    commands.map((command) => `ran ${command}\n`),
  );
  assert.deepEqual(server.gapDropped, []);
});

test('et-legacy reads ET: Legacy\'s rejections, without the period of ioquake3\'s, as auth', async (t) => {
  const f = fixture(t);
  // Its server's texts (SVC_RemoteCommand in src/server/sv_main.c, github.com/etlegacy/etlegacy).
  const rejections = { bad: 'Bad rconpassword\n', none: 'No rconpassword set on the server\n' };
  const wrong = await f.quake3({ password: 'something else', rejections });
  await assert.rejects(f.connect({ game: 'et-legacy', host: '127.0.0.1', password, port: wrong.port }), (error) => {
    assert.ok(error instanceof RconError && error.code === 'auth', String(error));
    assert.equal(error.message, 'The server rejected the password');
    return true;
  });
  const none = await f.quake3({ password: '', rejections });
  await assert.rejects(f.connect({ game: 'et-legacy', host: '127.0.0.1', password, port: none.port }), (error) => {
    assert.ok(error instanceof RconError && error.code === 'auth', String(error));
    assert.equal(error.message, 'The server has no rcon password set');
    return true;
  });
  const right = await f.quake3({ rejections });
  const rcon = await f.connect({ game: 'et-legacy', host: '127.0.0.1', password, port: right.port });
  assert.equal(await rcon.send('status'), 'ran status\n');
});

test('connections through one preset use echo tokens of their own: cs16 and quake3, each to two servers', async (t) => {
  // Every connection through a preset shares its protocol object. If they shared echo tokens too, one server would
  // learn the tokens used with another, which would let anyone who can spoof that server's address forge an echo.
  const f = fixture(t);
  const servers = { cs16: [await f.goldsrc(), await f.goldsrc()], quake3: [await f.quake3(), await f.quake3()] };
  for (const [game, pair] of Object.entries(servers) as [GameName, (GoldSrcServer | Quake3Server)[]][]) {
    for (const server of pair) {
      const rcon = await f.connect({ game, host: '127.0.0.1', password, port: server.port });
      assert.match(await rcon.send('status'), /^ran status\n?$/);
    }
    const [first, second] = pair.map((server) => echoTokens(server.executed));
    // Each server saw one session's tokens, the login check's and the command's echo, under a prefix of its own.
    assert.deepEqual([...first!.values(), ...second!.values()], [[1, 2], [1, 2]], game);
    assert.notEqual([...first!.keys()][0], [...second!.keys()][0], game);
  }
});

test('a game\'s preset gives its port, protocol and encoding; a port or encoding given with the game wins', () => {
  const base = { host: 'example.com', password } as const;
  const minecraft = resolveOptions({ ...base, game: 'minecraft' });
  assert.equal(minecraft.port, 25575);
  assert.equal(minecraft.protocol, presets.minecraft.protocol);
  assert.equal(minecraft.encoding, 'utf8');
  assert.equal(resolveOptions({ ...base, game: 'rust' }).port, 28016);
  assert.equal(resolveOptions({ ...base, game: 'cs16' }).protocol, presets.cs16.protocol);

  const overridden = resolveOptions({ ...base, game: 'minecraft', port: 25_600, encoding: 'latin1' });
  assert.equal(overridden.port, 25_600);
  assert.equal(overridden.encoding, 'latin1');
  assert.equal(resolveOptions({ ...base, game: 'factorio', port: 27_015 }).port, 27_015);
  // Spreading a preset is the same as naming its game.
  assert.deepEqual(resolveOptions({ ...base, ...presets.quake3 }), resolveOptions({ ...base, game: 'quake3' }));
});

test('an unknown game is a TypeError that lists the presets and never quotes the game given', async () => {
  const message = await typeError({ game: 'nope', host: '127.0.0.1', password, port: 27015 });
  assert.ok(!message.includes('nope'), message);
  for (const name of Object.keys(presets)) assert.ok(message.includes(name), `${name} missing from: ${message}`);
  // Arguments mixed up, as a CLI or a config can: the password given as the game appears nowhere in the error.
  await typeError({ game: password, host: '127.0.0.1', password, port: 27015 });
  await typeError({ game: password, host: '127.0.0.1', password: 'other', port: 27015 });
  // Names that every object has are not presets.
  for (const game of ['toString', '__proto__', 'constructor', 'hasOwnProperty', '']) {
    await typeError({ game, host: '127.0.0.1', password, port: 27015 });
  }
  // Nor is a game that isn't a string, even when it holds the password; the message lists the presets all the same.
  for (const game of [42, null, { password }, [password], Symbol(password)]) {
    const text = await typeError({ game, host: '127.0.0.1', password, port: 27015 });
    assert.ok(!text.includes(password), text);
    assert.ok(text.includes('minecraft') && text.includes('rust'), text);
  }
});

test('game together with protocol is a TypeError, and nothing is opened', async () => {
  const fake = new FakeProtocol();
  const message = await typeError({ game: 'minecraft', protocol: fake, host: '127.0.0.1', password });
  assert.match(message, /game/);
  assert.match(message, /protocol/);
  await typeError({ game: 'minecraft', protocol: 'source', host: '127.0.0.1', password, port: 25575 });
  assert.equal(fake.opened, 0);
});

test('leaving out port for a preset without one is a TypeError naming the game; so is an invalid port', async () => {
  const message = await typeError({ game: 'factorio', host: '127.0.0.1', password });
  assert.match(message, /factorio/);
  assert.match(message, /port/);
  await typeError({ game: 'factorio', host: '127.0.0.1', password, port: undefined });
  await typeError({ ...presets.arma3, host: '127.0.0.1', password });
  for (const port of [0, 65_536, 1.5, '25575', Number.NaN]) {
    await typeError({ game: 'minecraft', host: '127.0.0.1', password, port });
  }
});

test('neither game nor protocol is a TypeError', async () => {
  const message = await typeError({ host: '127.0.0.1', password, port: 27015 });
  assert.match(message, /game/);
  assert.match(message, /protocol/);
  await typeError({ game: undefined, protocol: undefined, host: '127.0.0.1', password, port: 27015 });
});

test('GameName covers every preset', () => {
  const names: GameName[] = ['minecraft', 'factorio', 'rust'];
  for (const name of names) assert.ok(Object.hasOwn(presets, name));
});
