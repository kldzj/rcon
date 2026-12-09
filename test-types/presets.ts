import { connect, presets } from '@kldzj/rcon';
import type { ConnectOptions, Encoding, GameName, Preset, Rcon, RconProtocol } from '@kldzj/rcon';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <_T extends true>() => {};

declare const host: string;
declare const port: number;
declare const password: string;
declare const someGame: GameName;

export async function check(): Promise<void> {
  // A game's name is a literal union, so editors complete it and a typo doesn't compile.
  const name: GameName = 'minecraft';
  void name;
  // @ts-expect-error an unknown game is not a GameName
  const unknown: GameName = 'nope';
  void unknown;
  assertType<Equal<string extends GameName ? true : false, false>>();

  // A preset with a default port needs no port; one may still be given.
  const minecraft: Rcon = await connect({ game: 'minecraft', host, password });
  await connect({ game: 'minecraft', host, port, password, encoding: 'latin1', timeout: 5_000 });
  await connect({ game: 'rust', host, password, reconnect: false });
  // A preset without a default port needs one.
  await connect({ game: 'factorio', host, port, password });
  await connect({ game: 'dayz', host, port, password });
  // Any game, with a port, whichever it is.
  await connect({ game: someGame, host, port, password });

  // @ts-expect-error an unknown game is an error
  await connect({ game: 'nope', host, port, password });
  // @ts-expect-error factorio has no default port, so port is required
  await connect({ game: 'factorio', host, password });
  // @ts-expect-error a game that may have no default port needs port
  await connect({ game: someGame, host, password });
  // @ts-expect-error game and protocol are exclusive
  await connect({ game: 'minecraft', protocol: 'source', host, password });
  // @ts-expect-error game and protocol are exclusive, also with a port and a protocol object
  await connect({ game: 'factorio', protocol: presets.factorio.protocol, host, port, password });
  // @ts-expect-error a game needs a host and a password like any connection
  await connect({ game: 'minecraft', password });

  // Spreading a preset: its fields are connect()'s.
  await connect({ ...presets.rust, host, password });
  await connect({ ...presets.minecraft, host, password, port: 25_600 });
  await connect({ ...presets.factorio, host, port, password });
  // @ts-expect-error spreading a preset without a default port still needs a port
  await connect({ ...presets.factorio, host, password });

  // The presets are typed exactly, read-only, and each is a Preset.
  assertType<Equal<typeof presets.minecraft.port, 25575>>();
  assertType<Equal<typeof presets.rust.protocol, RconProtocol>>();
  assertType<Equal<'port' extends keyof typeof presets.factorio ? true : false, false>>();
  presets satisfies Record<GameName, Preset>;
  const preset: Preset = presets['conan-exiles'];
  assertType<Equal<Preset['encoding'], Encoding | undefined>>();
  void preset;
  // @ts-expect-error a preset is read-only
  presets.minecraft.port = 1;
  // @ts-expect-error the presets are read-only
  presets.minecraft = presets.cs2;

  // ConnectOptions takes every form.
  const byGame: ConnectOptions = { game: 'cs16', host, password };
  const byProtocol: ConnectOptions = { protocol: 'goldsrc', host, port, password };
  // @ts-expect-error a protocol without a port is no ConnectOptions
  const missing: ConnectOptions = { protocol: 'goldsrc', host, password };
  void [byGame, byProtocol, missing];

  await minecraft.close();
}
