import { connect } from '@kldzj/rcon';
import type { ConnectOptions, GameConnectOptions, GameName, ProtocolConnectOptions, Rcon } from '@kldzj/rcon';

// Wrappers around connect() that fill in some options themselves: they build on the named variants of ConnectOptions.

declare const host: string;
declare const port: number;
declare const password: string;
declare const someGame: GameName;

// Over a protocol's options.
function viaProtocol(options: Omit<ProtocolConnectOptions, 'host'>): Promise<Rcon> {
  return connect({ ...options, host });
}

// Over a game's options. Every game, so the port is required: a game may have no default port.
function viaGame(options: Omit<GameConnectOptions, 'host'>): Promise<Rcon> {
  return connect({ ...options, host });
}

// Over some games' options. These have a default port, so the port is optional.
function viaGameWithPort(options: Omit<GameConnectOptions<'minecraft' | 'rust'>, 'host'>): Promise<Rcon> {
  return connect({ ...options, host });
}

// Defaults that the caller's overrides replace, next to a protocol.
function withDefaults(overrides: Partial<ProtocolConnectOptions>): Promise<Rcon> {
  return connect({ protocol: 'source', host, port: 27015, password, ...overrides });
}

// Every variant at once, with an Omit that keeps the variants apart.
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
function viaAny(options: DistributiveOmit<ConnectOptions, 'host'>): Promise<Rcon> {
  return connect({ ...options, host });
}

// Plain Omit over the union merges its variants into one type that fits none of them: hence the named variants.
function viaPlainOmit(options: Omit<ConnectOptions, 'host'>): Promise<Rcon> {
  // @ts-expect-error Omit<ConnectOptions, 'host'> is no longer a ConnectOptions
  return connect({ ...options, host });
}

export async function check(): Promise<void> {
  await viaProtocol({ protocol: 'source', port, password });
  await viaProtocol({ protocol: 'quake3', port, password, timeout: 5_000 });
  // @ts-expect-error a protocol needs a port
  await viaProtocol({ protocol: 'source', password });
  // @ts-expect-error game and protocol are exclusive
  await viaProtocol({ protocol: 'source', port, password, game: 'minecraft' });

  await viaGame({ game: 'factorio', port, password });
  await viaGame({ game: someGame, port, password });
  // @ts-expect-error over every game, the port is required
  await viaGame({ game: 'minecraft', password });
  // @ts-expect-error game and protocol are exclusive
  await viaGame({ game: 'minecraft', port, password, protocol: 'source' });
  // @ts-expect-error an unknown game is an error
  await viaGame({ game: 'nope', port, password });

  await viaGameWithPort({ game: 'rust', password });
  await viaGameWithPort({ game: 'minecraft', port, password });
  // @ts-expect-error factorio isn't one of these games
  await viaGameWithPort({ game: 'factorio', port, password });

  await withDefaults({});
  await withDefaults({ port: 27_016, timeout: 5_000 });
  await withDefaults({ protocol: 'goldsrc' });
  // @ts-expect-error game and protocol are exclusive
  await withDefaults({ game: 'minecraft' });

  await viaAny({ game: 'minecraft', password });
  await viaAny({ game: 'factorio', port, password });
  await viaAny({ protocol: 'battleye', port, password });
  // @ts-expect-error factorio has no default port
  await viaAny({ game: 'factorio', password });
  // @ts-expect-error game and protocol are exclusive
  await viaAny({ game: 'minecraft', protocol: 'source', port, password });

  // The variants are ConnectOptions.
  const byProtocol: ConnectOptions = { protocol: 'webrcon', host, port, password } satisfies ProtocolConnectOptions;
  const byGame: ConnectOptions = { game: 'cs16', host, password } satisfies GameConnectOptions<'cs16'>;
  const byAnyGame: ConnectOptions = { game: someGame, host, port, password } satisfies GameConnectOptions;
  // @ts-expect-error a game without a default port needs a port
  const portless: GameConnectOptions<'factorio'> = { game: 'factorio', host, password };
  void [byProtocol, byGame, byAnyGame, portless, viaPlainOmit];
}
