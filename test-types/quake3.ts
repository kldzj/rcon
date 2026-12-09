import { connect, quake3 } from '@kldzj/rcon';
import type { Quake3Options, RconProtocol } from '@kldzj/rcon';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <_T extends true>() => {};

declare const host: string;
declare const password: string;

export async function check(): Promise<void> {
  assertType<Equal<ReturnType<typeof quake3>, RconProtocol>>();
  assertType<Equal<Quake3Options['replyEnd'], 'echo' | 'quiet' | undefined>>();
  assertType<Equal<Quake3Options['quietPeriod'], number | undefined>>();
  assertType<Equal<Quake3Options['burst'], number | undefined>>();
  assertType<Equal<Quake3Options['refillInterval'], number | undefined>>();
  assertType<Equal<Quake3Options['probeTimeout'], number | undefined>>();
  assertType<Equal<Quake3Options['gap'], number | undefined>>();
  assertType<Equal<Quake3Options['rejections'], readonly string[] | undefined>>();

  const defaults: RconProtocol = quake3();
  const relaxed = quake3({ replyEnd: 'quiet', quietPeriod: 300, burst: 20, refillInterval: 500, probeTimeout: 10_000 });
  quake3({ replyEnd: 'echo', burst: Infinity });
  quake3({ burst: Infinity, gap: 180, rejections: ['Bad rconpassword\n', 'No rconpassword set on the server\n'] });
  // @ts-expect-error replyEnd is 'echo' or 'quiet'
  quake3({ replyEnd: 'timeout' });
  // @ts-expect-error quietPeriod is a number of milliseconds
  quake3({ replyEnd: 'quiet', quietPeriod: '150ms' });
  // @ts-expect-error an unknown option is an error
  quake3({ timeout: 1_000 });

  await (await connect({ protocol: 'quake3', host, port: 27960, password })).close();
  await (await connect({ protocol: relaxed, host, port: 27960, password })).close();
  await (await connect({ protocol: defaults, host, port: 27960, password })).close();
}
