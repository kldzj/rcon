# @kldzj/rcon

An rcon client for Node.js. `await rcon.send('status')` resolves with the whole reply to that command, whichever
protocol the server speaks: Source (Minecraft, Counter-Strike 2, Factorio, Project Zomboid and the other srcds games),
GoldSrc (Counter-Strike 1.6, Sven Co-op), Quake 3 (OpenArena, Urban Terror, ET: Legacy), BattlEye (Arma, DayZ) or
Rust's WebRCON.

You can send many commands at once, and each one still gets its own reply, even when that reply is split over several
packets. If the connection drops, the client logs in again and picks up where it left off in the connection queue.
It [never replays commands already handed to the protocol](#reconnecting). A rejected password stops the reconnecting,
so the server doesn't ban your address for retrying it (Rust and CS2
[don't always say a password is wrong](#wrong-passwords-on-rust-and-cs2)). Chat and log lines that the server sends on
its own arrive as events.

Pass `game: 'minecraft'` and you get that game's protocol, default port and quirks. There are presets for 24 games.
11 of them were tested against their real servers, and so was every protocol, through at least one game. Every failure
is an `RconError` with one of five codes, and no error contains the password.

Node.js 22 or later, TypeScript 5.2 or later for the types, and no dependencies ([requirements](#requirements)).

- [Install](#install)
- [Quick start](#quick-start)
- [Games](#games)
- [Connecting](#connecting)
- [Sending commands](#sending-commands)
- [Events](#events)
- [Reconnecting](#reconnecting)
- [Errors](#errors)
- [Protocol notes](#protocol-notes)
- [Custom protocols](#custom-protocols)

## Install

```sh
npm install @kldzj/rcon
pnpm add @kldzj/rcon
yarn add @kldzj/rcon
bun add @kldzj/rcon
```

### Requirements

- Node.js 22 or later. Browsers can't open the sockets rcon needs.
- No runtime dependencies.
- For the types, TypeScript 5.2 or later and a compatible version of `@types/node` (22 or later). With TypeScript 6.0
  or later, include `"node"` in `compilerOptions.types` in your `tsconfig.json`.
- `require('@kldzj/rcon')` and `import { connect } from '@kldzj/rcon'` both work.

## Quick start

```ts
import { connect } from '@kldzj/rcon';

await using rcon = await connect({
  game: 'minecraft',
  host: 'mc.example.com',
  password: process.env.RCON_PASSWORD!,
});

console.log(await rcon.send('list'));
```

`connect()` resolves once the server has accepted the password, and `send()` resolves with the command's reply as a
string. `await using` closes the connection at the end of the block. Node.js 24 supports it natively; on Node.js 22,
TypeScript 5.2 or later compiles it down as long as the `target` is ES2024 or lower. In plain JavaScript on Node.js
22, close the connection yourself:

```js
// bot.mjs
import { connect } from '@kldzj/rcon';

const rcon = await connect({ game: 'minecraft', host: 'mc.example.com', password: process.env.RCON_PASSWORD });
try {
  console.log(await rcon.send('list'));
} finally {
  await rcon.close();
}
```

The examples use top-level `await`, which needs an ES module (a `.mjs` file, or `"type": "module"` in `package.json`).
In CommonJS, wrap them in an `async` function.

To find your game's preset, see [Games](#games). For a bot that stays connected and listens to chat, see
[Events](#events).

## Games

Pass the game's name as `game` to get its protocol, default port and quirks. For a server that isn't listed, pass
`protocol` and `port` instead, as in the last rows of the table. "Protocol tested" in those rows means the protocol was
tested with one of the games above, not with that server.

| Game | `game:` | Protocol | Default port | Status |
|---|---|---|---|---|
| Minecraft: Java Edition, vanilla and Paper | `'minecraft'` | Source, minecraft mode | 25575 | tested |
| Counter-Strike 2 | `'cs2'` | Source, cs2 mode | 27015 | tested |
| Counter-Strike: Global Offensive | `'csgo'` | Source | 27015 | documented |
| Team Fortress 2 | `'tf2'` | Source | 27015 | documented |
| Garry's Mod | `'gmod'` | Source | 27015 | documented |
| Factorio | `'factorio'` | Source, single mode | none: `--rcon-port` | tested |
| Project Zomboid | `'project-zomboid'` | Source | 27015 | tested |
| ARK: Survival Evolved and Survival Ascended | `'ark'` | Source | 27020 | documented |
| Squad | `'squad'` | Source | 21114 | documented |
| Conan Exiles | `'conan-exiles'` | Source | 25575 | documented |
| Half-Life | `'half-life'` | GoldSrc | 27015 | documented |
| Counter-Strike 1.6 | `'cs16'` | GoldSrc | 27015 | tested |
| Day of Defeat | `'dod'` | GoldSrc | 27015 | documented |
| Team Fortress Classic | `'tfc'` | GoldSrc | 27015 | documented |
| Sven Co-op | `'sven-coop'` | GoldSrc | 27015 | tested |
| Quake 3 on ioquake3 or Quake3e | `'quake3'` | Quake 3 | 27960 | documented |
| OpenArena | `'openarena'` | Quake 3 | 27960 | tested |
| Urban Terror 4.3 | `'urban-terror'` | Quake 3, 180 ms apart | 27960 | tested |
| ET: Legacy | `'et-legacy'` | Quake 3, its own rejections | 27960 | tested |
| Arma 2 | `'arma2'` | BattlEye | none: `RConPort` | documented |
| Arma 3 | `'arma3'` | BattlEye | none: `RConPort` | documented |
| DayZ | `'dayz'` | BattlEye | none: `RConPort` | documented |
| Arma Reforger, BattlEye's RCon | `'arma-reforger'` | BattlEye | none: `RConPort` | tested |
| Rust | `'rust'` | WebRCON | 28016 | tested |
| Counter-Strike: Source, and other Source servers | `protocol: 'source'` | Source, marker mode | required | tested on CS:S |
| Other HLDS games and mods | `protocol: 'goldsrc'` | GoldSrc | required | protocol tested |
| Other ioquake3 servers | `protocol: 'quake3'` | Quake 3 | required | protocol tested |
| Other BattlEye RCon servers | `protocol: 'battleye'` | BattlEye | required | protocol tested |
| Other WebRCON servers | `protocol: 'webrcon'` | WebRCON | required | protocol tested |

Games without a default port need `port`, set to the port the server was started with: `--rcon-port` for Factorio, or
`RConPort` in BattlEye's config.

### Tested and documented

**Tested** means the library's test scripts ran against that game's real server, in Docker, in December 2026. They
covered logging in, a wrong password, long replies, bursts of commands sent at once, and a server restart. These were
the servers:

- Minecraft: Java Edition 26.3, vanilla and Paper 26.3-273
- Counter-Strike 2 1.42.0.1
- Factorio 2.1.26
- Project Zomboid 42.22.2
- Counter-Strike 1.6 on Valve's HLDS (build 10211) and on ReHLDS 3.15.0.896
- Sven Co-op 5.0.1.8
- OpenArena 0.8.8
- Urban Terror 4.3.4
- ET: Legacy 2.86.2
- Arma Reforger 1.9.0.42, with BattlEye 1.220
- Rust 2637
- Counter-Strike: Source (srcds build 11003710), through `protocol: 'source'`

**Documented** means the port and protocol come from the game's documentation, a hosting provider's guide or the
engine's source. [src/presets.ts](https://github.com/kldzj/rcon/blob/main/src/presets.ts) names the source next to
each preset. Most documented games run the same server software as a tested one:

- CS:GO, TF2 and Garry's Mod run srcds, like Counter-Strike: Source.
- Half-Life, Day of Defeat and TFC run on HLDS, like Counter-Strike 1.6.
- The `quake3` preset is for ioquake3, which OpenArena is built on.
- Arma 2, Arma 3 and DayZ use the same BattlEye RCon as Reforger.

ARK, Squad and Conan Exiles don't share server software with any tested game, so the tests say nothing about how they
answer. If a game doesn't behave as described here, please [open an issue](https://github.com/kldzj/rcon/issues).

The full results of each run are in
[scripts/verify-servers/FINDINGS.md](https://github.com/kldzj/rcon/blob/main/scripts/verify-servers/FINDINGS.md).

### Presets

A preset is a plain object, `{ protocol, port?, encoding? }`, and `presets` holds all of them by name. Options you
pass alongside `game` override the preset's, and spreading a preset works the same as passing its name, so you can
change a preset's port or its protocol's options:

```ts
import { connect, presets, quake3 } from '@kldzj/rcon';

const minecraft = await connect({ game: 'minecraft', host, port: 25576, password });

const arena = await connect({ ...presets.openarena, protocol: quake3({ replyEnd: 'quiet' }), host, password });
```

`presets` is frozen, so no other code in the process can change a preset under you.

### Games without a preset

- **Palworld.** Its server (v1.0.5.102999) answered every command with id 0 rather than the command's own id, so
  there is no way to match a reply to its command. The developers call rcon deprecated and point to
  [their REST API](https://docs.palworldgame.com/api/rcon/) instead.
- **Arma Reforger's own `rcon` block**, in the server config (port 19999 by default). It uses BattlEye's packet format,
  but answers every command immediately with an empty reply and sends the output later, as separate messages. The
  library recognizes it and closes the connection ([BattlEye](#battleye) has the details). The `arma-reforger` preset
  is for BattlEye's RCon, which you set up with `RConPort` and `RConPassword` in `battleye/BEServer_x64.cfg`.
- **Rust's legacy rcon** (`rcon.web 0`). Use `rcon.web 1`.
- **Wolfenstein: Enemy Territory 2.60b.** Its `echo` prints nothing on the server, and the library relies on `echo` to
  find where a reply ends. ET: Legacy, the open-source continuation of the game, has a preset.
- **Call of Duty 1, 2 and 4.** None of them was tested.
  - Call of Duty 2's server, as rebuilt by CoD2rev, has no `echo` command, and `quake3()` needs one to log in.
  - CoD4x, the Call of Duty 4 server, answers a wrong password with `Bad rcon`, which you can list in `rejections`.
  - No source was found on how the original Call of Duty server answers.

  If you try CoD4x, or id's original Quake 3 1.32 server, start with `quake3()`'s `gap` and `rejections` options
  ([Quake 3](#quake-3)).
- **Not rcon at all:** Minecraft: Bedrock Edition, 7 Days to Die (telnet), and games managed through an HTTP API, such
  as Satisfactory.
- **An rcon of their own:** Battlefield and SA-MP. Either could be added as a [custom protocol](#custom-protocols).

## Connecting

`connect(options)` opens the connection, logs in, and resolves once the server has accepted the password. If that
fails, it rejects with an [`RconError`](#errors) and doesn't retry.
[A bot that starts before its server](#a-bot-that-starts-before-its-server) shows how to wait for a server that isn't
up yet.

| Option | Default | What it does |
|---|---|---|
| `host` | required | Host name or IP address. IPv6 works. |
| `password` | required | The rcon password. It never appears in an error. |
| `game` | | A game from the [games table](#games). Pass `game` or `protocol`, not both. |
| `protocol` | | `'source'`, `'goldsrc'`, `'quake3'`, `'battleye'` or `'webrcon'`, or a protocol object, such as `source({ mode: 'cs2' })` or a [custom protocol](#custom-protocols). |
| `port` | the game's | The rcon port. Required with `protocol`, and for a game without a default port. |
| `timeout` | `10_000` | Milliseconds a command may take, counted from the `send()` call, so time spent waiting in the queue counts too. `send()` can change it per command. |
| `connectTimeout` | `10_000` | Milliseconds for connecting and logging in, for `connect()` and for each reconnect attempt. |
| `reconnect` | `true` | `false`, or `{ initialDelay, maxDelay, maxAttempts }`. See [Reconnecting](#reconnecting). |
| `encoding` | `'utf8'` | `'utf8'` or `'latin1'`, for encoding commands and decoding replies. Old GoldSrc and Quake 3 servers often send Latin-1. Rust's text is always UTF-8. |
| `signal` | | An `AbortSignal` that cancels connecting. `connect()` then rejects with its reason. |

Mistakes in the options, such as a missing `port`, reject with a `TypeError` before anything is sent.

How `connect()` confirms the login depends on the protocol. Source and BattlEye servers answer the login. Rust only
accepts the WebSocket with the right password. GoldSrc and Quake 3 have no login step, so `connect()` sends an `echo`
over rcon, with the password, and checks the reply.

The connection has `send()` and `close()` ([Sending commands](#sending-commands)), the [events](#events), a `state` of
`'open'`, `'reconnecting'` or `'closed'`, and `host`, `port` and `protocol` (the protocol's name).

### Protocol options

Each protocol has a function that takes its options: `source()`, `goldsrc()`, `quake3()`, `battleye()` and
`webrcon()`. Passing just the name, such as `protocol: 'quake3'`, is the same as calling the function with no options.
[Protocol notes](#protocol-notes) lists the options of each.

```ts
import { connect, goldsrc } from '@kldzj/rcon';

const rcon = await connect({ protocol: goldsrc({ queryLimit: 120 }), host, port: 27015, password });
```

### TypeScript

Every option, event and protocol has a type you can import:

```ts
import type {
  // connect() and the connection
  ConnectOptions,
  GameConnectOptions,
  ProtocolConnectOptions,
  GameName,
  Preset,
  Rcon,
  RconState,
  RconEvents,
  RconMessage,
  ReconnectOptions,
  ReconnectFailure,
  RconErrorCode,
  Encoding,
  // the protocols' options
  SourceOptions,
  GoldSrcOptions,
  Quake3Options,
  BattlEyeOptions,
  WebRconOptions,
  // custom protocols
  ProtocolName,
  RconProtocol,
  ProtocolContext,
  ProtocolSession,
} from '@kldzj/rcon';
```

`GameName` is a union of the preset names, so editors autocomplete them and a misspelled one is a compile error. A game
without a default port needs `port`, and so does a game name that's only known at runtime:

```ts
import { connect } from '@kldzj/rcon';
import type { GameName } from '@kldzj/rcon';

const game = process.env.RCON_GAME as GameName;
const rcon = await connect({ game, host, port: Number(process.env.RCON_PORT), password });
```

Passing both `game` and `protocol` is a compile error, but TypeScript's message doesn't say why. It reads
`Type 'string' is not assignable to type 'RconProtocol | ProtocolName | undefined'`. Remove one of the two.

If you write a function that fills in some of the options for its caller, build its parameter type on
`GameConnectOptions` or `ProtocolConnectOptions` rather than `ConnectOptions`. `ConnectOptions` is a union of the two,
and `Omit` or `Partial` over a union merges its members into one type that matches neither:

```ts
import { connect } from '@kldzj/rcon';
import type { ConnectOptions, GameConnectOptions, ProtocolConnectOptions, Rcon } from '@kldzj/rcon';

// Any game. Some games have no default port, so `port` is required here.
function connectToLocal(options: Omit<GameConnectOptions, 'host'>): Promise<Rcon> {
  return connect({ ...options, host: '127.0.0.1' });
}

// Only games that have a default port, so `port` is optional.
function connectToLan(options: Omit<GameConnectOptions<'minecraft' | 'rust'>, 'host'>): Promise<Rcon> {
  return connect({ ...options, host: '192.168.1.20' });
}

// Defaults that the caller's options override.
function connectWithDefaults(options: Partial<ProtocolConnectOptions>): Promise<Rcon> {
  return connect({ protocol: 'source', host: '127.0.0.1', port: 27015, password, ...options });
}

// Every kind of options at once, with an Omit that keeps the union's members apart.
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
function connectAnywhere(options: DistributiveOmit<ConnectOptions, 'host'>): Promise<Rcon> {
  return connect({ ...options, host: '127.0.0.1' });
}
```

## Sending commands

`send(command, options?)` sends one command and resolves with its whole reply as a decoded string, with the protocol's
framing removed. A command that prints nothing resolves with `''`.

```ts
const status = await rcon.send('status');

// Many at once: each still gets its own reply.
const [list, seed] = await Promise.all([rcon.send('list'), rcon.send('seed')]);

// A slow command gets a longer timeout.
await rcon.send('save-all', { timeout: 60_000 });

// A command that the bot cancels when it shuts down.
const shutdown = new AbortController();
process.once('SIGINT', () => shutdown.abort());
const players = await rcon.send('list', { signal: shutdown.signal });
```

- You can call `send()` as often as you like without waiting for replies. Commands queue and go out as fast as the
  protocol allows: up to 16 at a time in Source's marker and single modes, 32 on Rust, and one at a time everywhere
  else.
- `timeout` defaults to the one given to `connect()` (10 seconds) and counts from the `send()` call, including time
  spent in the queue. A command that times out rejects with code `timeout`, but the server may still run it. The
  library doesn't send it again, and its late output never ends up in another command's reply. On GoldSrc and Quake 3
  that last part holds only as long as the network doesn't lose or reorder packets ([GoldSrc](#goldsrc) explains why).
- `signal` cancels the command, and `send()` rejects with `signal.reason`, like `fetch`. If the command was already
  sent, the server may still run it.
- To give up on a command, use `timeout` or `signal` rather than `Promise.race`. A command that loses the race still
  runs and keeps its place until it settles, so on protocols that run one command at a time, everything behind it
  waits.
- If you don't await a `send()`, give it a `.catch()`. Otherwise a timeout, a drop, `close()` or a bad argument becomes
  an unhandled rejection, which ends the process on current Node.js.
- During a [reconnect](#reconnecting), new commands wait in the connection queue alongside any that were still
  there when the connection dropped. Their timeouts keep running.
- On a closed connection, `send()` rejects with code `closed`.
- A command the protocol can't carry (too long, with a character it doesn't allow, or empty in Source's single mode)
  rejects right away with a `TypeError` or `RangeError` that names the limit, and nothing is sent. For example:
  `A command can be at most 1446 bytes in the Source protocol's minecraft mode`.

### Limits

| Protocol | Longest command | Password |
|---|---|---|
| Source, marker mode | 4,086 bytes | at most 4,086 bytes |
| Source, minecraft mode | 1,446 bytes | at most 1,446 bytes |
| Source, single mode | 4,194,294 bytes, and not empty | at most 4,194,294 bytes |
| Source, cs2 mode | 510 bytes | at most 1,014 bytes |
| GoldSrc | 492 bytes, command and password together; no newline | at most 453 bytes; no `"` or newline |
| Quake 3 | 1,017 bytes, command and password together; no newline | 1 to 978 bytes of printable ASCII, without a space, `"`, `//`, `/*` or `%` |
| BattlEye | 1,391 bytes | 1 to 32 bytes |
| WebRCON | none | any |

Source, GoldSrc, Quake 3 and BattlEye don't allow a NUL character in a command or password. Replies can be up to about
16 MiB. If a server sends more, the library drops the connection with code `protocol`.

### Closing the connection

`close()` closes the connection for good. It stops reconnecting, rejects every command still waiting with code
`closed`, and resolves once the socket is closed. Calling it again returns the same promise. `await using` calls it
at the end of its block.

## Events

The connection is an `EventEmitter`. It never emits `'error'`, so you don't need an `'error'` listener. Failures
arrive as rejected promises and as the events below.

| Event | Listener gets | When |
|---|---|---|
| `message` | an `RconMessage`: `{ text, type? }` | The server sent something on its own, such as a chat line. `type` is the protocol's label for it, such as Rust's `'Chat'`. |
| `disconnect` | `RconError` | The connection dropped. A reconnect follows, unless `reconnect` is `false` or reconnecting [can't help](#reconnecting) (after a rejected password, for example); then `close` follows instead. |
| `reconnectFailed` | a `ReconnectFailure`: `{ attempt, error, delay }` | A reconnect attempt failed, and the next one comes in `delay` ms. `attempt` counts from 1 since the drop. |
| `reconnect` | nothing | Logged in again after a drop. |
| `close` | `RconError` or `undefined` | Closed for good: `undefined` after `close()`, otherwise the reason. |

`RconMessage`, `ReconnectFailure` and `RconEvents`, which maps each event to its listener's arguments, can be
imported as types ([TypeScript](#typescript)).

Here's a bot that relays a Rust server's chat and logs what happens to its connection:

```ts
import { connect } from '@kldzj/rcon';

const rcon = await connect({ game: 'rust', host, password });

rcon.on('message', ({ text, type }) => {
  if (type !== 'Chat') return;
  const chat = JSON.parse(text) as { Username: string; Message: string };
  console.log(`${chat.Username}: ${chat.Message}`);
});
rcon.on('disconnect', (error) => console.warn(`rcon: connection lost (${error.code}): ${error.message}`));
rcon.on('reconnectFailed', ({ attempt, error, delay }) => {
  console.warn(`rcon: attempt ${attempt} failed (${error.code}); trying again in ${Math.round(delay / 1000)} s`);
});
rcon.on('reconnect', () => console.info('rcon: logged in again'));
rcon.on('close', (error) => {
  if (error) console.error(`rcon: gave up (${error.code}): ${error.message}`);
});
```

Only Rust and BattlEye send messages on their own. Rust sends chat and log lines, and its `Type` field becomes `type`
(`'Chat'`, `'Warning'`, `'Error'` and others). A chat line's `text` is JSON with `Username`, `Message`, `UserId` and
`Channel`. BattlEye sends chat and admin notices, such as `RCon admin #4 (172.16.0.1:51798) logged in`, without a
`type`. Source, GoldSrc and Quake 3 servers send nothing on their own, so those connections never emit `message`.
Messages sent while the connection is down are lost, because neither BattlEye nor Rust sends them again.

After a drop, you get `disconnect` first, then `reconnectFailed` for each failed attempt that will be retried, and
finally `reconnect` once logged in again, or `close` if it gives up. In between, `state` is `'reconnecting'`. Some drops
end the connection without a reconnect: a rejected password, any drop with `reconnect: false`, and a server that speaks
another variant of the protocol (see [Reconnecting](#reconnecting)). Those emit `disconnect` and then `close`, and
`state` is already `'closed'` when `disconnect` fires.

If a listener throws, the remaining listeners still run and the connection carries on with what it was doing. The
error is then rethrown as an uncaught exception. Async listeners aren't awaited, so a listener whose promise rejects
causes an unhandled rejection, even with `EventEmitter.captureRejections` turned on.

## Reconnecting

When the connection drops, it logs in again on its own unless you pass `reconnect: false`.

Drops are detected on every protocol, even the ones over UDP, which have no connection to lose. On BattlEye, the
keep-alive notices a server that stopped answering. On GoldSrc and Quake 3, when a command times out or the network
reports the port unreachable, the library sends the server a query that carries no password, and treats no answer
as a drop. Linux passes on every such report. macOS passed on only some in our tests, and Windows passes on none. On
those two, the library finds a closed port when the query times out (on Windows, only after the command's own
timeout), and the drop has code `timeout` instead of `refused`.

`connect()` itself doesn't retry, so a wrong host, port or password fails right away. Reconnecting only starts once a
connection has been made. If your bot may start before its server,
[retry `connect()` yourself](#a-bot-that-starts-before-its-server).

What happens to a command depends on where it was when the connection dropped.

- A command still in the connection queue waits for the new connection, along with any commands you submit during
  the reconnect. Its original timeout still applies.
- A command already handed to the protocol is in flight. If the connection drops before you get a reply, it rejects
  with code `closed`, or `auth` if the server rejected the password. The client won't replay it on a new connection,
  because the server may already have run it.

For example, if a Minecraft command times out, the protocol can hold the next command while it waits for the late
reply. A drop at that point fails the held command even though it hasn't reached the server. A third command still in
the connection queue runs after the reconnect, provided it hasn't timed out.

Attempts back off. The first comes after 1 second, and each wait doubles up to 30 seconds, give or take 20%. By default
it keeps trying forever, so it survives a long restart. The waits only go back to `initialDelay` once a connection has
stayed up for `maxDelay` (30 seconds by default). That way a server that accepts the login and drops at once gets tried
less and less often, instead of every second. `reconnect: { initialDelay, maxDelay, maxAttempts }` changes the numbers.
Once `maxAttempts` attempts have failed, the connection closes with the last attempt's error.

A rejected password closes the connection with code `auth`, and the waiting commands reject with that error. The
library never tries that password again, because servers ban an address that keeps sending a wrong one. On GoldSrc and
Quake 3, every command carries the password, so if someone changes it on the server, the next command fails with
`auth`.

The library also gives up when the server turns out to speak another variant of the protocol, since logging in again
won't fix that. This happens with Counter-Strike 2 through `protocol: 'source'`, and with Arma Reforger's own `rcon`
block through `arma-reforger`. The connection closes with code `protocol` and a message that says what to use
instead. Commands still in the connection queue reject with that error. Those in flight reject with `closed` and
the original error as the `cause`. None of them resolves with `''`. Every other `protocol` error reconnects.

[Events](#events) lists the events of a drop in the order they come.

```ts
import { connect } from '@kldzj/rcon';

const rcon = await connect({
  game: 'minecraft',
  host,
  password,
  reconnect: { initialDelay: 2_000, maxDelay: 60_000, maxAttempts: 20 },
});
```

### Wrong passwords on Rust and CS2

Rust and Counter-Strike 2 don't always tell you that a password is wrong.

- **Rust** closes the connection without answering. It does the same to an address that's over its connection limits,
  and a proxy in front of a server that's down does it too (Docker's, for one). So the library can't tell a wrong
  password from a server that's restarting. It reports `refused` and keeps trying. After 5 wrong passwords, Rust bans
  the address for 5 minutes, and during that time it turns away even the right password.
- **Counter-Strike 2** rejects the first five wrong passwords, which gives `auth`. From the sixth on, it closes the
  connection without answering, which gives `refused`. In testing it was still doing that 2.5 minutes later (the
  longest the test waited); a restart of the server ended it. The right password still logs in.

Say the password changes while your bot is connected, for example in the config before a restart. After the next drop,
the bot keeps reconnecting with the old password, and on Rust that keeps its address banned, along with every other
rcon tool you run from that address. Each failed attempt that will be retried emits `reconnectFailed`. Log it and
decide when to stop: either set `maxAttempts`, after which the connection closes with the last attempt's error, or
call `close()` from the listener:

```ts
import { connect } from '@kldzj/rcon';

const rcon = await connect({ game: 'rust', host, password });

rcon.on('reconnectFailed', ({ attempt, error }) => {
  console.warn(`rcon: attempt ${attempt} failed: ${error.message}`);
  if (attempt >= 10) void rcon.close(); // about 3 minutes at the default backoff
});
```

Allow enough attempts to cover your server's slowest restart, and not many more. On Rust, a bot that keeps trying a
changed password gets its address banned again every 5 minutes.

### A bot that starts before its server

Since `connect()` doesn't retry, a bot that may start before its server needs a retry loop of its own. Retry only the
errors that can clear up by themselves: `refused` while the server is still starting, and `timeout`.

```ts
import { setTimeout as sleep } from 'node:timers/promises';
import { connect, RconError } from '@kldzj/rcon';
import type { ConnectOptions, Rcon } from '@kldzj/rcon';

function startingUp(error: unknown): error is RconError {
  return error instanceof RconError && (error.code === 'refused' || error.code === 'timeout');
}

/** Connects, waiting for a server that may still be starting: about 2.5 minutes, at 10 attempts. */
async function connectWhenUp(options: ConnectOptions, attempts = 10): Promise<Rcon> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await connect(options);
    } catch (error) {
      if (!startingUp(error) || attempt === attempts) throw error;
      const delay = Math.min(30_000, 1_000 * 2 ** (attempt - 1));
      console.warn(`rcon: ${error.message}; trying again in ${delay / 1000} s`);
      await sleep(delay);
    }
  }
}

const rcon = await connectWhenUp({ game: 'minecraft', host, password });
```

On Rust, `refused` can also mean a wrong password ([see above](#wrong-passwords-on-rust-and-cs2)), so keep `attempts`
low there.

## Errors

Connections and commands fail with an `RconError`. Its `code` tells you what kind of failure it was, `message`
describes it, and `cause` holds the underlying error if there is one, such as Node's `ECONNREFUSED`.

```ts
import { RconError } from '@kldzj/rcon';

try {
  await rcon.send('kick Alice');
} catch (error) {
  if (error instanceof RconError && (error.code === 'timeout' || error.code === 'closed')) {
    // The server may have run it: check before sending it again.
  }
  throw error;
}
```

| `code` | What happened | What to do |
|---|---|---|
| `refused` | The server can't be reached. Nothing listens on the port, the host name doesn't resolve, or the network is down. On Rust and CS2, it can also be a [wrong password](#wrong-passwords-on-rust-and-cs2). | Check the host and the port, and that rcon is turned on in the server's config. |
| `auth` | The server rejected the password, or has no rcon password set. | Fix the password. The library never sends a rejected password again. |
| `timeout` | No answer in time, while connecting or for a command. Over UDP, a wrong port, a firewall or a busy server also gets no answer. | Check the port and the firewall. A command that timed out may still have run. |
| `closed` | The connection closed or dropped while the command was waiting, or `send()` was called after `close()`. | A command in flight may have run. Only commands still in the connection queue wait for a [reconnect](#reconnecting). |
| `protocol` | The server sent something the protocol doesn't allow. Usually the port belongs to something else, or the game or protocol is wrong. | Check `game`, `protocol` and `port`. For a server known to speak another variant, such as CS2 through `'source'`, the message names the fix, and the connection closes instead of reconnecting. |

Some example messages:

- `refused`: `Could not connect to 127.0.0.1:27015`, `Nothing answers on 127.0.0.1:27015`
- `auth`: `The server rejected the password`, `The server has no rcon password set`
- `timeout`: `No reply within 10000 ms`, `Could not connect and log in to 127.0.0.1:27015 within 10000 ms`
- `closed`: `The connection dropped before the reply arrived`, `The connection is closed`
- `protocol`: `The server sent a packet with an invalid size; it may not be a Source rcon server`

### Mistakes in your code

Mistakes that retrying can't fix are a `TypeError` or `RangeError`, never an `RconError`, and they come before
anything is sent:

- options `connect()` can't use: `Give either game or protocol, not both: the game's preset brings its protocol`;
- a command too long for the protocol, or with a character it can't carry, such as a newline over UDP:
  `A GoldSrc rcon command cannot contain a newline or a NUL character`;
- a password the protocol can't carry: `A Quake 3 rcon password cannot contain a space or a control character: the
  server reads it up to the first one`;
- with `encoding: 'latin1'`, a character above U+00FF.

A cancelled command or `connect()` rejects with the signal's reason, like `fetch`.

### Passwords stay out of errors

The password never appears in an error, whether in its message, its stack, its `cause` or any other property. The
tests check this with `util.inspect`. GoldSrc and Quake 3 put the password in every packet, so errors never quote a
packet. They do name the host and port. An unknown `game` or `protocol` isn't quoted back either, in case the
arguments got mixed up and it's really the password.

## Protocol notes

All five protocols were tested against real servers, which [Games](#games) lists.

### Source

Many servers speak Source rcon, and they don't all behave the same way, so the library has four modes. A game's preset
picks the right one; `protocol: 'source'` uses marker mode.

| Mode | For | Commands at once |
|---|---|---|
| `marker` | srcds games (Counter-Strike: Source, CS:GO, TF2, Garry's Mod), Project Zomboid, ARK, Squad, Conan Exiles | 16 |
| `minecraft` | Minecraft: Java Edition and servers built on it, such as Paper | 1 |
| `single` | Factorio | 16 |
| `cs2` | Counter-Strike 2 | 1 |

```ts
import { connect, source } from '@kldzj/rcon';

const rcon = await connect({ protocol: source({ mode: 'minecraft' }), host, port: 25575, password });
```

- **marker:** after each command the library sends an empty packet, which the server answers once it has sent the
  command's output. Counter-Strike: Source always answered the command itself first, under the command's id, with its
  output or with an empty packet if the command prints nothing. It did so for a single command and in bursts
  ([raw packets](https://github.com/kldzj/rcon/blob/main/scripts/verify-servers/FINDINGS.md#css-counter-strike-source-dedicated-server-srcds-steam-app-232330)).
  Project Zomboid answered under the command's id first too. If a server's first answer comes under the empty
  packet's id instead, the connection closes with code `protocol`, as it does for CS2 below.
- **minecraft:** Minecraft closes the connection when it gets that empty packet, and needs each packet to arrive in a
  read of its own, so commands go one at a time. A reply ends with a packet shorter than 4,096 characters. After a
  full one, the library sends the login packet again, and Minecraft's answer to it ends the reply. A burst of 20
  commands still came back in 0.1 seconds.
- **single:** for a server that answers every command with exactly one packet, however long, and never answers the
  empty one. The first packet with the command's id is taken as the whole reply, so a server that splits long replies
  over several packets would have them cut short. Use it only for servers that don't.
- **cs2:** one packet on the wire at a time, about 60 ms per command. See Counter-Strike 2 below.

**Minecraft.** Turn rcon on in `server.properties` with `enable-rcon=true` and `rcon.password`; the port is
`rcon.port`. Minecraft splits a long reply every 4,096 characters, and an emoji that falls on a split arrives as `??`.
The server breaks it before sending, and the library returns what it got. Paper shortens long `data get` output with
`...` on its own. `protocol: 'source'` doesn't work with Minecraft; use `game: 'minecraft'`.

**Counter-Strike 2.** Use `game: 'cs2'` or `source({ mode: 'cs2' })`, and start the server with `-usercon`, which CS2
needs for rcon. CS2 answers all packets that arrive within one server frame under the id of the last of them. With
`protocol: 'source'`, that means a command's answer, even an empty one, comes back under the id of the empty packet
sent after it, before anything arrives under the command's own id, and the library can't tell replies apart. At the
first such answer it closes the connection without reconnecting, with code `protocol` and a message that names both
fixes. The waiting commands reject as [Reconnecting](#reconnecting) describes.
- CS2 runs no command over 510 bytes, but answers one as if it had, so the library rejects longer commands with a
  `RangeError`.
- A packet over 1,024 bytes makes CS2 ban the address for "rcon hacking attempts". The mode's limits keep every packet
  below that.
- For what CS2 does after five wrong passwords, see [Wrong passwords on Rust and CS2](#wrong-passwords-on-rust-and-cs2).

**Factorio.** There's no default rcon port. Start the server with `--rcon-port` and `--rcon-password`, and pass the
same `port`. Commands go 16 at a time and can be about 4 MiB long, and a reply can be up to about 16 MiB (5,000,000
characters printed with `rcon.print` came back whole). `send('')` rejects with a `TypeError`, because Factorio never
answers an empty command. On a save that still has achievements on, the first `/c` or `/sc` command may only print a
warning that it turns them off, and reply `''`. Send it again.

**Project Zomboid** answers like srcds. Its port is `RCONPort`, 27015 by default.

**ARK, Squad and Conan Exiles** are untested, and this comes from their documentation. ARK's rcon password is its
`ServerAdminPassword`. Squad keeps rcon off while `Password=` in `Rcon.cfg` is empty. Conan Exiles sets rcon up under
`[RconPlugin]` in `Game.ini`.

### GoldSrc

This covers Valve's Half-Life Dedicated Server (HLDS) and the games it runs: Half-Life, Counter-Strike 1.6, Day of
Defeat and Team Fortress Classic. ReHLDS and Sven Co-op's server answer the same way. Set `rcon_password` in
`server.cfg` rather than on the command line, where HLDS cuts `+rcon_password abc-def` at the `-` or `+` and the
password becomes `abc`.

GoldSrc replies carry no id, and nothing marks a reply's last packet. So after each command the library sends
`echo rcon-end-…`, and everything that arrives before that echo comes back is the command's reply. This is why the
server's rcon log shows two lines for each command. Commands go one at a time.

**Lost and reordered packets.** The library counts on replies arriving in the order the server sent them. The server
sends them in order, but the network doesn't always deliver them that way. On a LAN that practically never happens,
and on the internet it's rare. When it does:
- Part of one reply can end up in another command's reply, a reply can be cut short (because its echo overtook its
  last packet), or a packet duplicated on the way can show up twice.
- If a whole reply is lost, or a piece of a split packet, the command fails with `timeout`:
  `Part of the reply was lost on the network`. Any other packet lost from a reply, the first or one in the middle,
  goes unnoticed.
- If the echo is lost, the command times out with `No reply within … ms`, and the next command may fail as lost too.
- That comes with ending replies by an echo, and GoldSrc has nothing else to end them by. If a command's result
  matters, check it afterwards, with `status` for example.

**Rate limit.** HLDS silently drops packets from an address beyond `max_queries_sec` × `max_queries_window` (3 × 60,
so 180 a minute). Each command takes two packets, itself and its echo, so the library sends at most 90 commands a
minute to a server and queues the rest. On the real servers, all 120 commands in a burst got their replies in 62
seconds. We passed `{ timeout: 240_000 }` to each `send()` because the default 10 seconds includes queue time.
The count covers every connection from your process to that server, but it can't see:
- other programs on the same address, such as server browsers, monitoring or a second bot (lower `queryLimit` to leave
  them room);
- the server's limit for all addresses together, `max_queries_sec_global` (30 packets a second by default).

**Restarts.** After a restart the server has forgotten its challenge, so it rejects the first command. The library
fetches a new challenge and sends the command again, once. That's safe, because the server didn't run it.

Old servers send Latin-1 text, so set `encoding: 'latin1'` for them. A banned address gets `auth`, with the message
`The server has banned this address`.

`goldsrc()` takes:
- `queryLimit`: the most packets per `queryWindow`, 180 by default. Set it to `max_queries_sec` × `max_queries_window`
  if the server changed those, lower if other programs share your address, or to `Infinity` to turn pacing off.
- `queryWindow`: the server's `max_queries_window` in milliseconds, 60,000 by default.
- `probeTimeout`: how many milliseconds to wait for an answer to the password-free query that follows a timed-out
  command or a port the network reported unreachable. If none comes, the connection counts as dropped. 5,000 by
  default.

### Quake 3

This covers ioquake3 and the servers built on it: OpenArena, Urban Terror, ET: Legacy and Quake3e. Set `rconpassword`
in the server's config.

Quake 3 replies carry no id either, so the library uses the same `echo rcon-end-…` as on GoldSrc to find where a reply
ends, and the server's log shows two lines for each command. Lost or reordered packets can mix up replies
[in the same way](#goldsrc).

**Rate limit.** ioquake3 takes a burst of 10 packets from an address, then one more each second, and silently drops
the rest. The library keeps to that and queues commands. With the echo, each command takes two packets, which comes to
5 commands at once and then one every 2 seconds. On OpenArena, all 20 commands in a burst got their replies in 32
seconds. We set `timeout: 90_000` on `connect()` to allow for queue time beyond the default 10 seconds.
The count covers every connection from your process to that server. Lower `burst` if other programs on your
address query it too, or set `burst: Infinity` for a server without the limit.

**Quiet period.** `quake3({ replyEnd: 'quiet' })` skips the echo and ends a reply once no packet has come for
`quietPeriod`, 150 ms by default. That halves the packets per command: 15 commands took 7.3 seconds on OpenArena. It
has three drawbacks:
- If a command prints more than one packet holds (1,007 bytes) and pauses between prints, as `map` does while it loads,
  its reply is cut at the first pause longer than `quietPeriod`, and the rest ends up in the next command's reply. On
  Urban Terror, `map ut4_casa` paused for 929 ms and its reply was cut after 956 bytes. Raise `quietPeriod`, or keep
  the echo for such commands.
- A packet the network delays by more than `quietPeriod` has the same effect, so raise it on a network with jitter.
- A command the server doesn't answer at all, as Urban Terror does with `set`, times out.

**Timeouts.** After a command times out or is cancelled, the library asks the server for its info, which carries no
password, and the next command waits for the answer. A server still busy with the command, such as one loading a map,
gets nothing more until it's done. If no answer comes within `probeTimeout`, the connection drops. When the library
reconnects to a server that's still that busy, one packet can be dropped, and the login's retry recovers from it.

**Passwords** must be printable ASCII without spaces, `"`, `//`, `/*` or `%`, or the server can never match them. In
commands, the server turns `%` and non-ASCII characters into `.`, and reads `//` as the start of a comment.

`connect()` can time out instead of failing with `auth`. The server answers at most 10 wrong passwords in a burst, then
one a second, counted across all addresses together, and ignores the rest. A server in single-player mode doesn't
answer the info query at all.

`quake3()` takes:
- `replyEnd`: `'echo'` (the default) or `'quiet'`.
- `quietPeriod`: how many milliseconds without a packet end a reply, with `replyEnd: 'quiet'` only. 150 by default.
- `burst` and `refillInterval`: how many packets can go at once, and the milliseconds until one more can. 10 and 1,000
  by default.
- `gap`: the milliseconds the server needs between any two rcon packets. None by default.
- `rejections`: the exact answers the server refuses rcon with, each the whole printed text. Any of them
  closes the connection with `auth`. They replace ioquake3's, `'Bad rconpassword.\n'` and
  `'No rconpassword set on the server.\n'`, so list those too if your server uses them. A command whose whole reply is
  one of them, such as `echo Bad rconpassword.`, closes the connection the same way.
- `probeTimeout`: how many milliseconds to wait for the answer to the info query. 5,000 by default.

**Urban Terror 4.3** drops any rcon packet that comes within 180 ms of the previous one from anyone, or within 600 ms
of a wrong password. The `urban-terror` preset is `quake3({ burst: Infinity, gap: 180 })`, and with it 20 commands took
11.3 seconds.
- A wrong password within 180 ms of another client's rcon packet gets no answer, so `connect()` fails with `timeout`
  instead of `auth`.
- Outside your LAN, the server answers its info query only 3 times in 2 seconds for each /24 network, so opening more
  than 3 connections at once from one network can make `connect()` time out.

**ET: Legacy** refuses rcon with `Bad rconpassword` and `No rconpassword set on the server`, without the final `.` of
ioquake3's, and the `et-legacy` preset lists those in `rejections`. With `sv_protect 1`, which its `etl_server.cfg`
sets, it has ioquake3's rate limit. Without it there's no limit, and pacing only costs time. If you spread the preset to
change the protocol, the new protocol replaces the preset's rejections too, so pass them again. For a server with
`sv_protect 0`, without pacing:

```ts
import { connect, presets, quake3 } from '@kldzj/rcon';

const rejections = ['Bad rconpassword\n', 'No rconpassword set on the server\n'];
// burst: Infinity only for a server with sv_protect 0. With 1, as etl_server.cfg sets, it would drop packets.
const protocol = quake3({ burst: Infinity, rejections });
const rcon = await connect({ ...presets['et-legacy'], protocol, host, password });
```

The `quake3` preset is for ioquake3 and Quake3e. id's original 1.32 server takes only one rcon packet every 500 ms,
from all clients together, so it drops the echo. `gap` exists for servers like that, though none has been tested.

### BattlEye

Arma 2, Arma 3, DayZ and Arma Reforger use BattlEye. Set `RConPassword` and `RConPort` in BattlEye's config,
`BEServer_x64.cfg`. `RConPort` has no default, so pass `port`. If it isn't set, DayZ picks a random port.

**Password.** BattlEye keeps RCon off, and answers nothing, until it has a password. `connect()` waits 5 seconds for an
answer to the login, then fails with `timeout` and a message that says why:
`127.0.0.1:2306 did not answer the login within 5000 ms; a BattlEye server has RCon off, and answers nothing, until it
has a password`. With a `connectTimeout` under 5 seconds, that timeout fires first and you don't get the hint. A host
name with several addresses that all drop packets takes 5 seconds for each address. A single lost login packet fails
that attempt.

**One command at a time.** BattlEye sends a long reply in parts, and each part carries the number of the last command
the server ran, which isn't necessarily the command it answers. With two commands on the way, one could take the
other's parts.

**Timeouts.** If a command times out, or is cancelled after it was sent, the rest of its reply could still arrive with
the next command's number. So the library ends the session and logs in again on a new socket, where those parts can't
arrive, the same way it reconnects after a drop (about a second later, by default). The command rejects and is never
sent again, and the waiting commands go out on the new session. With `reconnect: false`, such a timeout or cancel closes
the connection.

**Limits.** A password can be at most 32 bytes and a command at most 1,391 bytes. BattlEye never answers longer ones,
so the library rejects them with a `RangeError`. These limits were measured on BattlEye 1.220, on Arma Reforger. Arma
2, Arma 3 and DayZ run other builds, which may differ.

**Messages.** Chat and admin notices arrive as `message` events. The library acknowledges each one, since BattlEye
logs out a client that doesn't, and drops the repeats.

**Keep-alive.** BattlEye logs out a client that has sent nothing for 45 seconds, so after 30 seconds without a command
the library sends an empty one. This is also how it notices a server that stopped answering.

`battleye()` takes:
- `keepAliveInterval`: milliseconds without a command before the keep-alive, at most 45,000. 30,000 by default.
- `keepAliveTimeout`: milliseconds to wait for the keep-alive's answer. It's retried once before the connection drops.
  If it's under 5,000, it's also how long the login waits. 10,000 by default.

**Arma Reforger** has two kinds of rcon. The `arma-reforger` preset is for BattlEye's, set up in
`battleye/BEServer_x64.cfg`. Reforger's own, the `rcon` block of its server config (port 19999 by default), isn't
supported: it answers every command immediately with nothing and sends the output later as messages. The library
recognizes it by the greeting it sends after a login, `Logged In! Client ID: #1`. When it sees the greeting:
- `connect()` succeeds, since the login did, and right after it the connection closes with code `protocol` and a
  message telling you to use the `RConPort` from `battleye/BEServer_x64.cfg`.
- It doesn't log in again, even with reconnecting on, because each login takes one of the block's client slots for 45
  seconds.
- Commands sent in the meantime reject as [Reconnecting](#reconnecting) describes.

To make sure the greeting is seen first, a reply that comes back empty waits for the server's first message, for at
most half a second after the login. BattlEye's RCon tells every admin, the new one included, about each login, so on
BattlEye the wait ends at once. A reply with text never waits. In testing, the greeting came within 50 ms of the login.
If it comes later than half a second, an empty reply can resolve before it, and if it's lost on the way, the block
goes unrecognized. In the first half second after a login, until a message comes, a command whose answer is empty and
whose `timeout` is under 500 ms can time out even though the server ran it.

### WebRCON (Rust)

Start Rust with `+rcon.web 1`, `+rcon.port 28016` and `+rcon.password`. The preset's 28016 comes from Facepunch's
example. Without `rcon.port`, rcon listens on the game's port, 28015.

**Wrong passwords** look like a server that's down, as [described above](#wrong-passwords-on-rust-and-cs2). The error
says so: `The server at 127.0.0.1:28016 closed the connection without answering the WebSocket handshake, as Rust
does for a wrong password, past 5 connections in 5 seconds, and for 5 minutes after 5 wrong passwords`.

The login can fail in other ways too. HTTP 401 or 403, or a WebSocket close frame (from older Rust servers), gives
`auth`. Any other HTTP status, a redirect or a broken handshake gives `protocol`. A network failure before any answer
gives `refused`.

**Connection limit.** Rust takes 5 connections from an address in 5 seconds and closes the rest without
answering, which gives `refused`. One connection carries up to 32 commands at once, so open one and keep it.

**Replies.** Rust answers a command with one message for each line it logs, then one with the result. After each
command the library sends `rcon.web`, which changes nothing, and its answer marks the end of the reply. The reply is
the command's messages joined by newlines, leaving out the empty ones. An unknown command resolves with `''`.

**Restarts.** Rust accepts connections long before it has loaded its world. On the test server, the library
reconnected 21 seconds after a restart. Rust then answered a few commands before going quiet for minutes, and a
command sent after the restart got its reply 240 seconds later. A command sent in that window needs a
`timeout` that long, and one that timed out may still run once the world has loaded.

- The password goes in the WebSocket URL in clear text, like every rcon password. There is no TLS (`wss://`).
- Rust's text is always UTF-8, so leave `encoding` unset. `'latin1'` would only reject characters above U+00FF.
- After about a billion commands on one connection, the library starts a fresh one. You get a `disconnect` with
  `closed`, then a reconnect. With `reconnect: false`, the connection closes instead.
- Rust doesn't answer WebSocket pings, and the library sends none. TCP keep-alive notices a server that vanished while
  the connection is idle.

`webrcon()` takes no options yet.

## Custom protocols

To use a protocol the library doesn't ship, pass your own protocol object as `protocol`; you don't need to fork the
library. The five built-in protocols implement the same interface.

```ts
interface RconProtocol {
  readonly name: string;
  /** Throws a TypeError or RangeError for a password the protocol can't carry. */
  checkPassword?(password: string, encoding: Encoding): void;
  /** Throws a TypeError or RangeError for a command the protocol can't carry. */
  checkCommand?(command: string, encoding: Encoding, password: string): void;
  /** Connects and logs in; resolves only once the login is confirmed. */
  open(context: ProtocolContext, signal: AbortSignal): Promise<ProtocolSession>;
}

interface ProtocolContext {
  readonly host: string;
  readonly port: number;
  readonly password: string;
  readonly encoding: Encoding;
  /** The server sent something on its own. */
  message(message: RconMessage): void;
  /** The session is gone: the connection reconnects, or closes on code 'auth' or { reconnect: false }. */
  drop(error: RconError, options?: { readonly reconnect?: boolean }): void;
}

interface ProtocolSession {
  /** How many commands may wait for their replies at once. */
  readonly maxInFlight: number;
  /** Resolves with the command's whole reply. */
  send(command: string, signal: AbortSignal): Promise<string>;
  close(): Promise<void>;
}
```

The connection handles the queue, timeouts, cancelling, reconnecting and the events. The protocol logs in, matches
replies to commands, finds where each reply ends, and reports drops and messages. It has to follow these rules:

- Don't keep per-connection state on the protocol object. Any number of connections can share one object, and every
  connection made through a preset does. Ids, buffers and sockets belong to the session that `open()` returns, and
  each connect and reconnect gets a new session. State that has to outlive a session, such as a rate limit the server
  keeps per address, belongs in a module-level map keyed by the server's address.
- `open()` resolves only once the login is confirmed. Otherwise it rejects with an `RconError` with code `refused`,
  `auth`, `timeout` or `protocol`. When its `signal` aborts, it rejects at once with the signal's reason and leaves no
  socket open.
- As soon as the connection calls your session's `send()`, that command is in flight, even if your protocol waits
  before writing it. The connection won't hand it to another session.
- `send()` rejects when its `signal` aborts. The caller's `send()` has rejected by then, but the command counts as in
  flight until yours settles, so reject at once unless the next command has to wait, as it does on Quake 3 until the
  server answers a probe. If the command's late reply could be taken for the next command's, end the session with
  `drop()`.
- When the session ends, call `drop()` before you reject the commands waiting on it. Each rejection frees a slot, and
  the connection would otherwise send the next command into the dying session. A command rejected with code `auth`
  ends the session even without `drop()`, so no other command goes out with a password the server rejected.
- `drop(error, { reconnect: false })` ends the connection permanently, whatever the error's code. Use it for a server
  that logging in again can't help, such as one that speaks another variant of your protocol. The connection closes
  with `error` instead of reconnecting, and the waiting commands reject as [Reconnecting](#reconnecting) describes. If
  a reconnect is logging in at the time, it stops. Without `reconnect: false`, the connection's own `reconnect` option
  decides, except that an error with code `auth` always ends the connection.
- `close()` mustn't wait long on the server. The connection gives it at most `connectTimeout`.
- No error may contain the password or a raw packet, and nothing may throw out of a socket listener.

Here's a toy protocol over TCP. The client sends the password as a line, and the server answers `OK` or `DENIED`. After
that, each command is a line, and the server answers it with one line.

```ts
import { createConnection } from 'node:net';
import type { Socket } from 'node:net';
import { connect, RconError } from '@kldzj/rcon';
import type { ProtocolContext, ProtocolSession, RconProtocol } from '@kldzj/rcon';

const lines: RconProtocol = {
  name: 'lines',
  checkPassword(password) {
    if (/[\r\n]/.test(password)) throw new TypeError('The password cannot contain a line break');
  },
  checkCommand(command) {
    if (/[\r\n]/.test(command)) throw new TypeError('A command cannot contain a line break');
  },
  // Every connect and reconnect gets a session of its own: the protocol object keeps nothing of a connection.
  open: (context, signal) => LineSession.open(context, signal),
};

class LineSession implements ProtocolSession {
  // A reply carries nothing that names its command, so one command at a time.
  readonly maxInFlight = 1;
  readonly #context: ProtocolContext;
  readonly #socket: Socket;
  #buffer = '';
  #waiting: { resolve(line: string): void; reject(error: unknown): void } | undefined;
  #loggedIn = false;
  #ended = false;

  static async open(context: ProtocolContext, signal: AbortSignal): Promise<ProtocolSession> {
    const session = new LineSession(context);
    const answer = await session.#exchange(context.password, signal);
    if (answer !== 'OK') {
      const error = new RconError('auth', 'The server rejected the password');
      session.#end(error, false);
      throw error;
    }
    session.#loggedIn = true;
    return session;
  }

  private constructor(context: ProtocolContext) {
    this.#context = context;
    const where = `${context.host}:${context.port}`;
    this.#socket = createConnection({ host: context.host, port: context.port });
    this.#socket.setEncoding(context.encoding);
    this.#socket.on('data', (chunk: string) => this.#onData(chunk));
    this.#socket.on('error', () => {}); // 'close' follows, and reports it
    this.#socket.on('close', () => {
      // Never the password, nor what the server sent, in an error.
      if (this.#loggedIn) this.#end(new RconError('closed', `The server at ${where} closed the connection`));
      else this.#end(new RconError('refused', `Could not connect to ${where}`));
    });
  }

  send(command: string, signal: AbortSignal): Promise<string> {
    return this.#exchange(command, signal);
  }

  async close(): Promise<void> {
    this.#end(new RconError('closed', 'The connection was closed'), false);
  }

  /** Writes a line and resolves with the next line the server sends. */
  #exchange(line: string, signal: AbortSignal): Promise<string> {
    if (this.#ended) return Promise.reject(new RconError('closed', 'The connection is closed'));
    return new Promise<string>((resolve, reject) => {
      const onAbort = () => {
        this.#waiting = undefined;
        reject(signal.reason);
        // Its reply may still come, and would be taken for the next command's: this session ends instead, and the
        // connection logs in again.
        this.#end(new RconError('timeout', 'A command got no reply in time'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.#waiting = {
        resolve: (reply) => {
          signal.removeEventListener('abort', onAbort);
          resolve(reply);
        },
        reject: (error) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      };
      this.#socket.write(`${line}\n`);
    });
  }

  #onData(chunk: string): void {
    this.#buffer += chunk;
    let end: number;
    while ((end = this.#buffer.indexOf('\n')) !== -1) {
      const line = this.#buffer.slice(0, end);
      this.#buffer = this.#buffer.slice(end + 1);
      const waiting = this.#waiting;
      this.#waiting = undefined;
      waiting?.resolve(line); // a line no command waits for is dropped
    }
  }

  /** Ends the session once: reports the drop (if logged in and `report`), then fails what waits. */
  #end(error: RconError, report = true): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#socket.destroy();
    if (this.#loggedIn && report) this.#context.drop(error);
    this.#waiting?.reject(error);
    this.#waiting = undefined;
  }
}

const rcon = await connect({ protocol: lines, host: '127.0.0.1', port: 4000, password: 'secret' });
console.log(await rcon.send('status'));
```

## License

[MIT](https://github.com/kldzj/rcon/blob/main/LICENSE)
