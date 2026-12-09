import { RconError } from '@kldzj/rcon';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <_T extends true>() => {};

assertType<Equal<RconError['code'], 'refused' | 'auth' | 'timeout' | 'closed' | 'protocol'>>();
