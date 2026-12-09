import { connect, source } from '@kldzj/rcon';
import type { RconProtocol, SourceOptions } from '@kldzj/rcon';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <_T extends true>() => {};

declare const host: string;
declare const password: string;

export async function check(): Promise<void> {
  assertType<Equal<ReturnType<typeof source>, RconProtocol>>();
  assertType<Equal<SourceOptions['mode'], 'marker' | 'minecraft' | 'single' | 'cs2' | undefined>>();

  const marker: RconProtocol = source();
  const minecraft = source({ mode: 'minecraft' });
  const single: RconProtocol = source({ mode: 'single' });
  const cs2: RconProtocol = source({ mode: 'cs2' });
  // @ts-expect-error an unknown mode is an error
  source({ mode: 'udp' });

  const rcon = await connect({ protocol: minecraft, host, port: 25575, password });
  await rcon.close();
  await (await connect({ protocol: marker, host, port: 27015, password })).close();
  await (await connect({ protocol: single, host, port: 27015, password })).close();
  await (await connect({ protocol: cs2, host, port: 27015, password })).close();
}
