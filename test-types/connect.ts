import { once, type EventEmitter } from 'node:events';
import { connect } from '@kldzj/rcon';
import type {
  Encoding,
  ProtocolSession,
  Rcon,
  RconError,
  RconEvents,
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
// @types/node 26 widened eventNames() and added both EventEmitter lifecycle events.
declare const listenerChange: string extends ReturnType<EventEmitter<RconEvents>['eventNames']>[number]
  ? 'newListener' | 'removeListener'
  : never;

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

  // Node's helpers and fluent listeners both work on a connection.
  const emitter: EventEmitter = rcon;
  const typedEmitter: EventEmitter<RconEvents> = rcon;
  const closed = once(rcon, 'close');
  void [emitter, typedEmitter, closed];
  rcon.once(listenerChange, function (name, listener) {
    assertType<Equal<typeof name, string | symbol>>();
    assertType<Equal<typeof this, Rcon>>();
    void listener;
  });
  rcon.emit(listenerChange, 'message', () => {});
  const receive = (m: RconMessage) => m.text;
  const chain = rcon.on('message', function (m) {
    assertType<Equal<typeof this, Rcon>>();
    assertType<Equal<typeof m, RconMessage>>();
  }).once('reconnect', () => {}).addListener('message', receive)
    .prependListener('message', receive).prependOnceListener('message', receive)
    .off('message', receive).removeListener('message', receive);
  assertType<Equal<typeof chain, Rcon>>();
  for (const name of rcon.eventNames()) {
    rcon.listenerCount(name);
    for (const listener of rcon.listeners(name)) rcon.off(name, listener);
    for (const listener of rcon.rawListeners(name)) rcon.removeListener(name, listener);
  }
  function subscribe<K extends keyof RconEvents>(event: K, listener: (...args: RconEvents[K]) => void) {
    return rcon.on(event, listener);
  }
  subscribe('message', receive);
  rcon.listeners('message')[0]?.({ text: 'chat' });
  rcon.emit('reconnect');
  rcon.emit('close', undefined);
  // @ts-expect-error a misspelt event remains an error after chaining
  chain.once('reconect', () => {});
  // @ts-expect-error aliases also reject unknown events
  rcon.addListener('mesage', receive);
  // @ts-expect-error a type argument must name a connection event
  rcon.on<string>('message', (value: number) => value);
  // @ts-expect-error not the payload of a 'message' event
  rcon.prependListener('message', (error: RconError) => error.code);
  // @ts-expect-error the raw listener still takes an RconMessage
  rcon.rawListeners('message')[0]?.(123);
  // @ts-expect-error emit requires the event's payload
  rcon.emit('message', 123);
  // @ts-expect-error a message cannot be emitted without its payload
  rcon.emit('message');
  // @ts-expect-error reconnect has no payload
  rcon.emit('reconnect', undefined);
  // @ts-expect-error emit rejects unknown events
  rcon.emit('mesage', { text: 'chat' });
  const event = host ? 'message' : 'disconnect';
  // @ts-expect-error a message-only listener cannot handle both events
  rcon.on(event, receive);
  // @ts-expect-error the payload is wrong if the event is disconnect
  rcon.emit(event, { text: 'chat' });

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
