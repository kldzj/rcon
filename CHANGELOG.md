# Changelog

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package uses
[Semantic Versioning](https://semver.org/).

## 1.0.0 — 2026-12-15

`connect({ game: 'minecraft', host, password })` logs in to the server. You can send several commands at once.
Each `await rcon.send(command)` gives you that command's whole reply, even when it spans several packets.

- [24 game presets](https://github.com/kldzj/rcon/blob/v1.0.0/README.md#games) select the protocol and the
  default port when the game has one. The client supports Source, GoldSrc, Quake 3, BattlEye and Rust's WebRCON.
- After a disconnect, the client can log in again and send commands still in the connection queue. It never
  replays a command it already handed to the protocol.

Requires Node.js 22 or later and, for the types, TypeScript 5.2 or later. No runtime dependencies.
[Quick start](https://github.com/kldzj/rcon/blob/v1.0.0/README.md#quick-start)

### Fixed since 1.0.0-rc.0

- TypeScript rejects unknown events when subscribing or emitting with `@types/node` 26 as well as 22.

### Documentation

- [Reconnecting](https://github.com/kldzj/rcon/blob/v1.0.0/README.md#reconnecting) explains what happens to
  commands the protocol is still waiting to write.
- Documented the timeouts for GoldSrc and Quake 3 bursts. Time in the queue counts towards a command's timeout.

## 1.0.0-rc.0 — 2026-12-09

1.0 is a rewrite. Every part of the API changed, and the Breaking section below lists what to change.

### Highlights

- `await rcon.send(command)` resolves with that command's whole reply on every protocol, however many packets the
  reply comes in. Many commands can run at once, and each one still gets its own reply.
- `connect({ game: 'minecraft', host, password })` fills in the protocol, the default port and the game's quirks, for
  24 games. 11 of the presets were tested against their real servers, and every protocol through at least one game.
  [Games](https://github.com/kldzj/rcon#games)
- It speaks five protocols: Source (with modes for srcds, Minecraft, Factorio and Counter-Strike 2), GoldSrc, Quake 3,
  BattlEye RCon and Rust's WebRCON. [Protocol notes](https://github.com/kldzj/rcon#protocol-notes)
- After a drop, the connection logs in again by itself, with backoff, and no command runs twice. It gives up on a
  rejected password, and on a server that speaks another variant of the protocol, such as CS2 through `'source'`.
  [Reconnecting](https://github.com/kldzj/rcon#reconnecting)
- Every failure is an `RconError` with one of five codes, and no error contains the password.
  [Errors](https://github.com/kldzj/rcon#errors)
- No runtime dependencies.

### Breaking

- Requires Node.js 22 or later, and TypeScript 5.2 or later for the types (0.0.2 stated no Node.js version, and was
  built with TypeScript 4.8).
- `connect(options)` replaces `createConnection(options)` and the `connect()` method, and resolves once the server has
  accepted the password.
- `send(command, { timeout, signal })` replaces `send(data, type, timeout)` and resolves with the command's reply on
  every protocol. 0.0.2's UDP mode resolved with the command itself, and its replies came only as `response` events.
- The `game` or `protocol` option (`'source'`, `'goldsrc'`, `'quake3'`, `'battleye'`, `'webrcon'` or a protocol object)
  replaces the `RconProtocol.TCP` and `RconProtocol.UDP` enum and the `challenge` option. `RconProtocol.TCP` is now
  `'source'`, or your game, such as `game: 'minecraft'` or `game: 'cs2'`. `RconProtocol.UDP` with a challenge is now
  `'goldsrc'`, and without one `'quake3'`.
- IPv4 and IPv6 work alike, so `connect('udp6')` has no replacement.
- `timeout` is per command and 10 seconds by default (0.0.2: 5 seconds), counted from the `send()` call.
  `connectTimeout`, also 10 seconds, bounds connecting.
- `close()` replaces `disconnect()`.
- The events `message`, `disconnect`, `reconnectFailed`, `reconnect` and `close` replace `response`, `error`,
  `connect`, `auth` and `end`. There is no `'error'` event.
- Failures are an `RconError` with a `code` (`refused`, `auth`, `timeout`, `closed` or `protocol`) instead of a plain
  `Error`. Arguments the protocol can't carry, such as a command that's too long, reject with a `TypeError` or
  `RangeError` before anything is sent.
- `ConnectOptions` replaces the `RconConnectionOptions` type.
- `RconProtocol` is now the type of a custom protocol, not an enum.
- The package has an exports map, so only `@kldzj/rcon` and `@kldzj/rcon/package.json` can be imported.

### Added

- `connect()` with `game`, from 24 presets: `minecraft`, `cs2`, `csgo`, `tf2`, `gmod`, `factorio`, `project-zomboid`,
  `ark`, `squad`, `conan-exiles`, `half-life`, `cs16`, `dod`, `tfc`, `sven-coop`, `quake3`, `openarena`,
  `urban-terror`, `et-legacy`, `arma2`, `arma3`, `dayz`, `arma-reforger` and `rust`. `presets` has them all.
- Protocols, each from a function that takes its options:
  - `source({ mode })`, with `'marker'` for srcds games, `'minecraft'`, `'single'` for Factorio and `'cs2'`;
  - `goldsrc({ queryLimit, queryWindow, probeTimeout })`, paced to HLDS's limit of 180 packets a minute, which also
    reads Sven Co-op's split packets;
  - `quake3({ replyEnd, quietPeriod, burst, refillInterval, gap, rejections, probeTimeout })`, paced to ioquake3's
    limit, with options for Urban Terror and ET: Legacy;
  - `battleye({ keepAliveInterval, keepAliveTimeout })`, for Arma 2, Arma 3, DayZ and Arma Reforger;
  - `webrcon()`, for Rust.
- Commands run at once where the protocol allows (16 in Source's marker and single modes, 32 on Rust), and queue
  otherwise.
- Reconnecting after a drop, with backoff from 1 to 30 seconds and the `reconnect` option
  (`{ initialDelay, maxDelay, maxAttempts }` or `false`). GoldSrc and Quake 3, which run over UDP, notice drops too.
- The `reconnectFailed` event, with a `ReconnectFailure` (`{ attempt, error, delay }`) for each failed attempt that
  will be retried, so a bot can decide when to stop. Rust and CS2 don't always say that a password is wrong.
  [Wrong passwords on Rust and CS2](https://github.com/kldzj/rcon#wrong-passwords-on-rust-and-cs2)
- `message` events for what BattlEye and Rust send on their own, such as chat.
- `await using rcon = await connect(…)` closes the connection at the end of the block.
- `signal` on `connect()` and `send()`, to cancel.
- The `encoding` option, `'utf8'` or `'latin1'`.
- `state`, `host`, `port` and `protocol` on the connection.
- Custom protocols: pass an `RconProtocol` object as `protocol`. `drop(error, { reconnect: false })` ends the
  connection without reconnecting.
  [Custom protocols](https://github.com/kldzj/rcon#custom-protocols)
- Types for every option, event and protocol, such as `GameName`, `RconEvents`, `ReconnectFailure`, and
  `GameConnectOptions` and `ProtocolConnectOptions` for functions that fill in some options.
- A LICENSE file (MIT, as before).

### Removed

- The `tiny-typed-emitter` dependency. The connection is now a typed `EventEmitter` from `node:events`.
- `createConnection`, the default export, the `RconTCP` and `RconUDP` classes, the `RconConnectionOptions` type and
  the `RconProtocol` enum.
- The `challenge` option. `goldsrc` always uses a challenge, and `quake3` never does.
