import { connect, webrcon } from '@kldzj/rcon';
import type { RconMessage, RconProtocol, WebRconOptions } from '@kldzj/rcon';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <_T extends true>() => {};

declare const host: string;
declare const password: string;

export async function check(): Promise<void> {
  assertType<Equal<ReturnType<typeof webrcon>, RconProtocol>>();

  const defaults: RconProtocol = webrcon();
  const empty = webrcon({});
  const options: WebRconOptions = {};
  webrcon(options);
  // @ts-expect-error webrcon() has no options yet: an unknown one is an error, not silently ignored
  webrcon({ timeout: 1_000 });
  // @ts-expect-error the options are an object
  webrcon(5);

  const rcon = await connect({ protocol: 'webrcon', host, port: 28016, password });
  rcon.on('message', (message) => {
    assertType<Equal<typeof message, RconMessage>>();
    // Rust's Type, such as 'Chat' or 'Generic'
    assertType<Equal<typeof message.type, string | undefined>>();
  });
  await rcon.close();
  await (await connect({ protocol: defaults, host, port: 28016, password })).close();
  await (await connect({ protocol: empty, host, port: 28016, password })).close();
}
