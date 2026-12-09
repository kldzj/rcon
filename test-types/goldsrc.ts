import { connect, goldsrc } from '@kldzj/rcon';
import type { GoldSrcOptions, RconProtocol } from '@kldzj/rcon';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <_T extends true>() => {};

declare const host: string;
declare const password: string;

export async function check(): Promise<void> {
  assertType<Equal<ReturnType<typeof goldsrc>, RconProtocol>>();
  assertType<Equal<GoldSrcOptions['probeTimeout'], number | undefined>>();
  assertType<Equal<GoldSrcOptions['queryLimit'], number | undefined>>();
  assertType<Equal<GoldSrcOptions['queryWindow'], number | undefined>>();

  const defaults: RconProtocol = goldsrc();
  const patient = goldsrc({ probeTimeout: 10_000, queryLimit: 300, queryWindow: 60_000 });
  goldsrc({ queryLimit: Infinity });
  // @ts-expect-error probeTimeout is a number of milliseconds
  goldsrc({ probeTimeout: '10s' });
  // @ts-expect-error an unknown option is an error
  goldsrc({ timeout: 1_000 });

  await (await connect({ protocol: 'goldsrc', host, port: 27015, password })).close();
  await (await connect({ protocol: patient, host, port: 27015, password })).close();
  await (await connect({ protocol: defaults, host, port: 27015, password })).close();
}
