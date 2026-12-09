import { connect } from '@kldzj/rcon';
import type {
  Encoding,
  ProtocolSession,
  Rcon,
  RconError,
  RconMessage,
  RconProtocol,
  RconState,
  ReconnectFailure,
} from '@kldzj/rcon';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <_T extends true>() => {};

declare const host: string;
declare const port: number;
declare const password: string;

export async function check(): Promise<void> {
  const rcon: Rcon = await connect({ protocol: 'source', host, port, password });

  // @ts-expect-error a missing port is an error
  await connect({ protocol: 'source', host, password });
  // @ts-expect-error an unknown protocol name is an error
  await connect({ protocol: 'nope', host, port, password });

  rcon.on('message', (m) => {
    assertType<Equal<typeof m, RconMessage>>();
    return m.text;
  });
  rcon.on('disconnect', (error) => assertType<Equal<typeof error, RconError>>());
  rcon.on('reconnectFailed', (failure) => {
    assertType<Equal<typeof failure, ReconnectFailure>>();
    assertType<Equal<typeof failure.attempt, number>>();
    assertType<Equal<typeof failure.error, RconError>>();
    assertType<Equal<typeof failure.delay, number>>();
    // @ts-expect-error a failure is read-only
    failure.attempt = 2;
  });
  rcon.on('reconnect', () => {});
  rcon.on('close', (error) => assertType<Equal<typeof error, RconError | undefined>>());
  // @ts-expect-error an unknown event is an error
  rcon.on('nope', () => {});

  assertType<Equal<typeof rcon.state, RconState>>();
  assertType<Equal<typeof rcon.protocol, string>>();
  const reply: string = await rcon.send('status', { timeout: 5_000, signal: AbortSignal.timeout(1_000) });
  void reply;
  // @ts-expect-error state is read-only
  rcon.state = 'open';

  // A custom protocol as an object literal: its parameters are typed by RconProtocol.
  const custom = await connect({
    host,
    port,
    password,
    reconnect: { initialDelay: 500, maxAttempts: 5 },
    encoding: 'latin1',
    protocol: {
      name: 'toy',
      checkCommand(command, encoding, password) {
        assertType<Equal<typeof encoding, Encoding>>();
        assertType<Equal<typeof password, string>>();
        if (command.includes('\n')) throw new TypeError('no newlines');
        if (Buffer.byteLength(command + password, encoding) > 500) throw new RangeError('too long');
      },
      checkPassword(password, encoding) {
        assertType<Equal<typeof encoding, Encoding>>();
        if (Buffer.byteLength(password, encoding) > 100) throw new RangeError('too long');
      },
      async open(context, signal): Promise<ProtocolSession> {
        assertType<Equal<typeof context.encoding, 'utf8' | 'latin1'>>();
        signal.throwIfAborted();
        return {
          maxInFlight: 1,
          async send(command) {
            return `${context.host}: ${command}`;
          },
          async close() {},
        };
      },
    },
  });
  await custom.close();

  const protocol: RconProtocol = {
    name: 'other',
    open: async () => ({ maxInFlight: 1, send: async () => '', close: async () => {} }),
  };
  {
    await using disposable = await connect({ protocol, host, port, password });
    assertType<Equal<typeof disposable, Rcon>>();
  }
}
