// Every TypeScript block of README.md, so that each one compiles against the built package, as a reader would use it.
// Each block sits in a function of its own, between `// #region README: <its section>` and `// #endregion`, as it is in
// the README but for its import statements, which are gathered here; test/readme.test.ts checks that the two agree.
import { createConnection } from 'node:net';
import type { Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { connect, goldsrc, presets, quake3, RconError, source } from '@kldzj/rcon';
import type {
  BattlEyeOptions,
  ConnectOptions,
  Encoding,
  GameConnectOptions,
  GameName,
  GoldSrcOptions,
  Preset,
  ProtocolConnectOptions,
  ProtocolContext,
  ProtocolName,
  ProtocolSession,
  Quake3Options,
  Rcon,
  RconErrorCode,
  RconEvents,
  RconMessage,
  RconProtocol,
  RconState,
  ReconnectFailure,
  ReconnectOptions,
  SourceOptions,
  WebRconOptions,
} from '@kldzj/rcon';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <_T extends true>() => {};

// What the blocks take from the text around them.
declare const host: string;
declare const password: string;
declare const rcon: Rcon;

// The package's protocol interface, which a block declares again under the same names.
type PublicRconProtocol = RconProtocol;
type PublicProtocolContext = ProtocolContext;
type PublicProtocolSession = ProtocolSession;

export async function quickStart(): Promise<void> {
  // #region README: Quick start
  await using rcon = await connect({
    game: 'minecraft',
    host: 'mc.example.com',
    password: process.env.RCON_PASSWORD!,
  });

  console.log(await rcon.send('list'));
  // #endregion
}

export async function presetsExample(): Promise<void> {
  // #region README: Presets
  const minecraft = await connect({ game: 'minecraft', host, port: 25576, password });

  const arena = await connect({ ...presets.openarena, protocol: quake3({ replyEnd: 'quiet' }), host, password });
  // #endregion
}

export async function protocolOptions(): Promise<void> {
  // #region README: Protocol options
  const rcon = await connect({ protocol: goldsrc({ queryLimit: 120 }), host, port: 27015, password });
  // #endregion
}

export async function typeScriptExports(): Promise<void> {
  // #region README: TypeScript
  // #endregion
  // The block is only its import, which is at the top of this file: it compiles if every name exists.
}

export async function typeScriptGameName(): Promise<void> {
  // #region README: TypeScript
  const game = process.env.RCON_GAME as GameName;
  const rcon = await connect({ game, host, port: Number(process.env.RCON_PORT), password });
  // #endregion
}

export async function typeScriptWrappers(): Promise<void> {
  // #region README: TypeScript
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
  // #endregion
}

export async function sendingCommands(): Promise<void> {
  // #region README: Sending commands
  const status = await rcon.send('status');

  // Many at once: each still gets its own reply.
  const [list, seed] = await Promise.all([rcon.send('list'), rcon.send('seed')]);

  // A slow command gets a longer timeout.
  await rcon.send('save-all', { timeout: 60_000 });

  // A command that the bot cancels when it shuts down.
  const shutdown = new AbortController();
  process.once('SIGINT', () => shutdown.abort());
  const players = await rcon.send('list', { signal: shutdown.signal });
  // #endregion
}

export async function events(): Promise<void> {
  // #region README: Events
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
  // #endregion
}

export async function reconnecting(): Promise<void> {
  // #region README: Reconnecting
  const rcon = await connect({
    game: 'minecraft',
    host,
    password,
    reconnect: { initialDelay: 2_000, maxDelay: 60_000, maxAttempts: 20 },
  });
  // #endregion
}

export async function wrongPasswords(): Promise<void> {
  // #region README: Wrong passwords on Rust and CS2
  const rcon = await connect({ game: 'rust', host, password });

  rcon.on('reconnectFailed', ({ attempt, error }) => {
    console.warn(`rcon: attempt ${attempt} failed: ${error.message}`);
    if (attempt >= 10) void rcon.close(); // about 3 minutes at the default backoff
  });
  // #endregion
}

export async function botBeforeServer(): Promise<void> {
  // #region README: A bot that starts before its server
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
  // #endregion
}

export async function errors(): Promise<void> {
  // #region README: Errors
  try {
    await rcon.send('kick Alice');
  } catch (error) {
    if (error instanceof RconError && (error.code === 'timeout' || error.code === 'closed')) {
      // The server may have run it: check before sending it again.
    }
    throw error;
  }
  // #endregion
}

export async function sourceModes(): Promise<void> {
  // #region README: Source
  const rcon = await connect({ protocol: source({ mode: 'minecraft' }), host, port: 25575, password });
  // #endregion
}

export async function etLegacyProtocol(): Promise<void> {
  // #region README: Quake 3
  const rejections = ['Bad rconpassword\n', 'No rconpassword set on the server\n'];
  // burst: Infinity only for a server with sv_protect 0. With 1, as etl_server.cfg sets, it would drop packets.
  const protocol = quake3({ burst: Infinity, rejections });
  const rcon = await connect({ ...presets['et-legacy'], protocol, host, password });
  // #endregion
}

export async function customProtocolInterface(): Promise<void> {
  // #region README: Custom protocols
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
  // #endregion

  // The interfaces above are the package's, without their longer comments.
  assertType<Equal<RconProtocol, PublicRconProtocol>>();
  assertType<Equal<ProtocolContext, PublicProtocolContext>>();
  assertType<Equal<ProtocolSession, PublicProtocolSession>>();
}

export async function customProtocolExample(): Promise<void> {
  // #region README: Custom protocols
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
  // #endregion
}
