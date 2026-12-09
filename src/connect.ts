import { checkDelay, checkEncodable, openConnection } from './connection';
import type { ConnectionConfig, Rcon } from './connection';
import { presets } from './presets';
import type { GameName, Preset } from './presets';
import { builtinProtocols } from './protocols';
import type { Encoding, ProtocolName, RconProtocol, ReconnectOptions } from './types';

/** What every connection takes, whether it names a game or a protocol. */
interface CommonOptions {
  /** Host name or IP address. IPv6 works. */
  host: string;
  /** The rcon password. It never appears in an error. */
  password: string;
  /** Milliseconds a command may take, queue time included; send() can override it. Default 10 000. */
  timeout?: number;
  /** Milliseconds for connecting and logging in, also when reconnecting. Default 10 000. */
  connectTimeout?: number;
  /** Reconnect after a drop: `true` (the default), `false`, or how to back off. */
  reconnect?: boolean | ReconnectOptions;
  /** How the byte protocols decode and encode text. Default: the game's, else `'utf8'`. */
  encoding?: Encoding;
  /** Cancels connecting; connect() then rejects with `signal.reason`. */
  signal?: AbortSignal;
}

/** The games whose preset has a default port. */
type GameWithPort = { [G in GameName]: (typeof presets)[G] extends { readonly port: number } ? G : never }[GameName];

/**
 * connect()'s options for a connection through a protocol, built in or custom. A wrapper that fills in some options
 * builds on this, as in `Omit<ProtocolConnectOptions, 'host'>` or `Partial<ProtocolConnectOptions>`: see
 * ConnectOptions.
 */
export interface ProtocolConnectOptions extends CommonOptions {
  /** A built-in protocol's name, or a protocol object, such as a custom one. */
  protocol: ProtocolName | RconProtocol;
  /** The server's rcon port. */
  port: number;
  /** Give either a game or a protocol: a game's preset brings its protocol. */
  game?: never;
}

/**
 * connect()'s options for a connection to a game's server, through its preset: see `presets`. `G` narrows the games:
 * when each of them has a default port, as in `GameConnectOptions<'minecraft'>`, `port` is optional; otherwise, as
 * with every game, the default, it is required. A wrapper that fills in some options builds on this, as in
 * `Omit<GameConnectOptions, 'host'>`: see ConnectOptions.
 */
export type GameConnectOptions<G extends GameName = GameName> = CommonOptions & GameTarget<G> & GamePort<G>;

/** A game, and no protocol. */
interface GameTarget<G extends GameName> {
  /** The game, whose preset gives the protocol and the default port. */
  game: G;
  /** Comes from the game's preset. */
  protocol?: never;
}

/** The port: optional when every game in `G` has a default port, required otherwise. */
type GamePort<G extends GameName> = [G] extends [GameWithPort]
  ? {
      /** The server's rcon port. Default: the game's. */
      port?: number;
    }
  : {
      /** The server's rcon port. Required, as the game may have no default port. */
      port: number;
    };

/**
 * connect()'s options. Name either a `game`, whose preset gives the protocol and the default port, or a `protocol`,
 * with a `port`; a preset spread into the options, as in `{ ...presets.rust, host, password }`, counts as a protocol.
 *
 * A wrapper that fills in some options builds on one of the variants, GameConnectOptions or ProtocolConnectOptions:
 * `Omit` or `Partial` over this union merges them into one type that fits none of them.
 */
export type ConnectOptions = GameConnectOptions<GameWithPort> | GameConnectOptions | ProtocolConnectOptions;

const ENCODINGS: readonly string[] = ['utf8', 'latin1'] satisfies Encoding[];

/**
 * Connects and logs in. Resolves once the server accepted the password; rejects with an RconError, and doesn't
 * retry, when it can't be reached, doesn't answer or rejects the password. Invalid options are TypeErrors.
 */
export async function connect(options: ConnectOptions): Promise<Rcon> {
  return openConnection(resolveOptions(options), options.signal);
}

/** Checks connect()'s options and fills in the defaults and the game's preset. Throws a TypeError for invalid ones. */
export function resolveOptions(options: ConnectOptions): ConnectionConfig {
  if (typeof options !== 'object' || options === null) throw new TypeError('connect() needs an options object');
  const { host, password, timeout = 10_000, connectTimeout = 10_000, signal } = options;
  if (typeof host !== 'string' || host === '') throw new TypeError('host must be a non-empty string');
  const { protocol, port, encoding } = resolveTarget(options);
  if (typeof password !== 'string') throw new TypeError('password must be a string');
  checkDelay('timeout', timeout);
  checkDelay('connectTimeout', connectTimeout);
  if (!ENCODINGS.includes(encoding)) throw new TypeError("encoding must be 'utf8' or 'latin1'");
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('signal must be an AbortSignal');
  const reconnect = resolveReconnect(options.reconnect === undefined ? true : options.reconnect);
  checkEncodable('password', password, encoding);
  protocol.checkPassword?.(password, encoding);
  return { host, port, password, protocol, encoding, timeout, connectTimeout, reconnect };
}

/**
 * The protocol, port and encoding: from the game's preset unless given, or from the protocol and port given. Only
 * `undefined` counts as not given: `null` is checked, and rejected, like any other wrong value.
 */
function resolveTarget(options: ConnectOptions): Pick<ConnectionConfig, 'protocol' | 'port' | 'encoding'> {
  const { game, port, encoding } = options;
  if (game === undefined) {
    if (options.protocol === undefined) {
      throw new TypeError("connect() needs a game, such as 'minecraft', or a protocol, such as 'source'");
    }
    const protocol = resolveProtocol(options.protocol);
    checkPort(port);
    return { protocol, port, encoding: encoding === undefined ? 'utf8' : encoding };
  }
  if (options.protocol !== undefined) {
    throw new TypeError("Give either game or protocol, not both: the game's preset brings its protocol");
  }
  const preset = findPreset(game);
  const resolved = port === undefined ? preset.port : port;
  if (resolved === undefined) {
    throw new TypeError(`The ${game} preset has no default port: give port, the server's rcon port`);
  }
  checkPort(resolved);
  const gameEncoding = encoding === undefined ? (preset.encoding ?? 'utf8') : encoding;
  return { protocol: preset.protocol, port: resolved, encoding: gameEncoding };
}

function checkPort(port: unknown): asserts port is number {
  if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65_535) {
    throw new TypeError('port must be a whole number from 1 to 65535');
  }
}

// An unknown game or protocol is never quoted back, nor matched to a name it resembles: a CLI or a config that mixes up
// its arguments can pass the password as either, and an error must never show it.

function findPreset(game: unknown): Preset {
  if (typeof game !== 'string' || !Object.hasOwn(presets, game)) {
    throw new TypeError(`game must be one of the presets' names: ${Object.keys(presets).join(', ')}`);
  }
  return presets[game as GameName];
}

function resolveProtocol(protocol: unknown): RconProtocol {
  if (typeof protocol === 'string' && Object.hasOwn(builtinProtocols, protocol)) {
    return builtinProtocols[protocol as ProtocolName]();
  }
  const candidate = protocol as Partial<RconProtocol> | null;
  if (typeof candidate === 'object' && candidate !== null) {
    if (typeof candidate.name === 'string' && typeof candidate.open === 'function') return candidate as RconProtocol;
  }
  const known = Object.keys(builtinProtocols).join(', ');
  throw new TypeError(
    `protocol must be one of the built-in protocols' names (${known}) or an object with a name and an open() method`,
  );
}

function resolveReconnect(reconnect: unknown): Required<ReconnectOptions> | false {
  if (reconnect === false) return false;
  if (reconnect === true) return { initialDelay: 1_000, maxDelay: 30_000, maxAttempts: Infinity };
  if (typeof reconnect !== 'object' || reconnect === null) {
    throw new TypeError('reconnect must be true, false or an object with initialDelay, maxDelay and maxAttempts');
  }
  const { initialDelay = 1_000, maxDelay = 30_000, maxAttempts = Infinity } = reconnect as ReconnectOptions;
  checkDelay('reconnect.initialDelay', initialDelay);
  checkDelay('reconnect.maxDelay', maxDelay);
  if (maxAttempts !== Infinity && !(Number.isInteger(maxAttempts) && maxAttempts >= 1)) {
    throw new TypeError(
      'reconnect.maxAttempts must be a whole number from 1, or Infinity; reconnect: false turns reconnecting off',
    );
  }
  return { initialDelay, maxDelay, maxAttempts };
}
