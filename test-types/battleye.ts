import { battleye, connect } from '@kldzj/rcon';
import type { BattlEyeOptions, RconMessage, RconProtocol } from '@kldzj/rcon';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <_T extends true>() => {};

declare const host: string;
declare const password: string;

export async function check(): Promise<void> {
  assertType<Equal<ReturnType<typeof battleye>, RconProtocol>>();
  assertType<Equal<BattlEyeOptions['keepAliveInterval'], number | undefined>>();
  assertType<Equal<BattlEyeOptions['keepAliveTimeout'], number | undefined>>();

  const defaults: RconProtocol = battleye();
  const tuned = battleye({ keepAliveInterval: 20_000, keepAliveTimeout: 5_000 });
  // @ts-expect-error keepAliveInterval is a number of milliseconds
  battleye({ keepAliveInterval: '30s' });
  // @ts-expect-error an unknown option is an error
  battleye({ timeout: 1_000 });

  const rcon = await connect({ protocol: 'battleye', host, port: 2306, password });
  rcon.on('message', (message) => assertType<Equal<typeof message, RconMessage>>());
  await rcon.close();
  await (await connect({ protocol: tuned, host, port: 2306, password })).close();
  await (await connect({ protocol: defaults, host, port: 2306, password })).close();
}
