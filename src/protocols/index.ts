import type { ProtocolName, RconProtocol } from '../types';
import { battleye } from './battleye';
import { goldsrc } from './goldsrc';
import { quake3 } from './quake3';
import { source } from './source';
import { webrcon } from './webrcon';

/** Creates each built-in protocol with its default options. */
export const builtinProtocols: Record<ProtocolName, () => RconProtocol> = {
  source: () => source(),
  goldsrc: () => goldsrc(),
  quake3: () => quake3(),
  battleye: () => battleye(),
  webrcon: () => webrcon(),
};
