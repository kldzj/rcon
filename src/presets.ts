/**
 * Game presets: for each game, the protocol its server speaks and the rcon port it listens on by default.
 * `connect({ game: 'minecraft', host, password })` uses one, and so does spreading it:
 * `connect({ ...presets.minecraft, host, password })`. Options given next to `game` override the preset's.
 *
 * Next to each preset is the source of its port and protocol: the game's or engine's documentation, a server-hosting
 * provider's, or the engine's source. A game whose port or protocol has no such source isn't here. Neither is a game
 * whose server a built-in protocol can't serve as it is:
 * - Wolfenstein: Enemy Territory (id's 2.60b): its `echo` prints nothing on the server: it hands its words to the
 *   client game as a `cpm` command (Cmd_Echo_f in src/qcommon/cmd.c, github.com/id-Software/Enemy-Territory), so
 *   quake3()'s echo never comes back, and the check at connect() needs it. Its server also takes one rcon packet per
 *   500 ms from all clients together (SVC_RemoteCommand in src/server/sv_main.c). ET: Legacy, which carries the game
 *   on, has a preset.
 * - Call of Duty 2: its server takes one rcon packet per 500 ms, and answers a wrong password with `Invalid password.`
 *   (SVC_RemoteCommand in src/server/sv_main_pc_mp.cpp, github.com/voron00/CoD2rev_Server, a reverse-engineered copy).
 * - Call of Duty 4 (CoD4x): it answers a wrong password with `Bad rcon` (SVC_RemoteCommand in src/sv_main.c,
 *   github.com/callofduty4x/CoD4x_Server), which quake3() doesn't take for a rejection either.
 * - Call of Duty: no source shows how its server answers rcon; CoDExtended (github.com/xtnded/codextended) calls the
 *   original server's function, whose code isn't public.
 * - Palworld: a real server (v1.0.5.102999, December 2026: scripts/verify-servers/FINDINGS.md) answered every command
 *   with id 0, not the command's, and never answered the empty packet, so source() matches none of its replies, in any
 *   mode. Its documentation calls RCON deprecated, "scheduled to stop functioning in an upcoming update", and points
 *   to its REST API instead (https://docs.palworldgame.com/api/rcon/).
 */
import { battleye } from './protocols/battleye';
import { goldsrc } from './protocols/goldsrc';
import { quake3 } from './protocols/quake3';
import { source } from './protocols/source';
import { webrcon } from './protocols/webrcon';
import type { Encoding, RconProtocol } from './types';

/** A game's rcon setup. Its fields are named like connect()'s options, so a preset can be spread into them. */
export interface Preset {
  /** The protocol the game's server speaks, with the options it needs. */
  readonly protocol: RconProtocol;
  /** The rcon port the game's server listens on by default. Absent when it has none: connect() then needs `port`. */
  readonly port?: number;
  /** How the game's server encodes text, when it isn't UTF-8. */
  readonly encoding?: Encoding;
}

/**
 * Freezes the presets, each preset and its protocol, so that nothing can change them for the whole process; each is
 * shared by every connection made with it. Sharing a protocol object is safe: it holds no state of a connection (see
 * RconProtocol).
 */
function freeze<T extends Record<string, Preset>>(table: T): T {
  for (const preset of Object.values(table)) {
    Object.freeze(preset.protocol);
    Object.freeze(preset);
  }
  return Object.freeze(table);
}

/** Every game's preset, by the name `connect({ game })` takes. */
export const presets = freeze({
  // Port: `rcon.port` defaults to 25575 (https://minecraft.wiki/w/Server.properties). Protocol: "an implementation of
  // the Source RCON protocol for Minecraft" (https://minecraft.wiki/w/RCON), which needs the minecraft mode.
  minecraft: { protocol: source({ mode: 'minecraft' }), port: 25575 },

  // Port, for the four srcds games below: "TCP local port 27015 (default): SRCDS Rcon port"
  // (https://help.steampowered.com/en/faqs/view/2EA8-4D75-DA21-31EB). Protocol: Valve's Source RCON Protocol
  // (https://developer.valvesoftware.com/wiki/Source_RCON_Protocol). Mode: CS2's own, see SourceOptions; checked
  // against a real CS2 server (1.42.0.1, scripts/verify-servers/FINDINGS.md).
  cs2: { protocol: source({ mode: 'cs2' }), port: 27015 },
  csgo: { protocol: source(), port: 27015 },
  tf2: { protocol: source(), port: 27015 },
  // Garry's Mod's server is srcds (https://wiki.facepunch.com/gmod/Downloading_a_Dedicated_Server).
  gmod: { protocol: source(), port: 27015 },

  // Port: none; RCON runs only with `--rcon-port` and `--rcon-password` given
  // (https://wiki.factorio.com/Command_line_parameters). Protocol: "The network protocol is specified here:
  // https://developer.valvesoftware.com/wiki/Source_RCON_Protocol" (release notes of 0.13.0, which added RCON:
  // https://forums.factorio.com/viewtopic.php?t=27101). Mode: tested against Factorio 2.1.26, which never answers the
  // empty packet of the marker mode, and sends each reply as one packet (scripts/verify-servers/FINDINGS.md).
  factorio: { protocol: source({ mode: 'single' }) },

  // Port: `RCONPort=27015`, "Default: 27015" (https://pzwiki.net/wiki/Server_settings). Protocol: "uses the Source RCON
  // packet types" (https://playyourwayhosting.com/help/how-to-use-rcon-on-your-project-zomboid-server). Checked
  // against a real Project Zomboid server (42.22.2, scripts/verify-servers/FINDINGS.md), which answers the marker.
  'project-zomboid': { protocol: source(), port: 27015 },
  // Port: `RCONPort`, "Default value: 27020" (https://ark.wiki.gg/wiki/Server_configuration), for ARK: Survival
  // Evolved and Ascended. Protocol: "ARK uses Valve's Source RCON protocol over TCP"
  // (https://hanhosting.com/en/ark-rcon-setup-and-admin-cheat-commands-guide). Not checked against a real server.
  ark: { protocol: source(), port: 27020 },
  // Port: Rcon.cfg's `Port=21114` (https://squad.fandom.com/wiki/Server_Configuration). Protocol: "Squad uses the
  // Source RCON protocol over TCP" (https://zap-hosting.com/en/help/articles/squad-rcon-remote-console). Not checked
  // against a real server.
  squad: { protocol: source(), port: 21114 },
  // Port: RCON on 25575 over TCP, "Default value: 25575" (https://www.conanexiles.com/dedicated-servers/). Protocol:
  // the Source RCON Protocol, "the same network protocol as Minecraft" (https://conanexiles.fandom.com/wiki/Rcon).
  // Not checked against a real server.
  'conan-exiles': { protocol: source(), port: 25575 },

  // Port, for the HLDS games: the `port` cvar defaults to 27015 (`defport` in rehlds/engine/net_ws.cpp,
  // github.com/rehlds/rehlds, a reverse-engineered copy of HLDS); rcon goes to the game's own UDP port. Protocol: see
  // protocols/goldsrc.ts. Day of Defeat and TFC are mods that HLDS runs.
  'half-life': { protocol: goldsrc(), port: 27015 },
  cs16: { protocol: goldsrc(), port: 27015 },
  dod: { protocol: goldsrc(), port: 27015 },
  tfc: { protocol: goldsrc(), port: 27015 },
  // Port and protocol: 27015 over UDP, for "Game & content transfers traffic, remote console (RCON) traffic"
  // (https://wiki.svencoop.com/Running_a_server/Connectivity), rcon on the game's port as HLDS has it. Its server runs
  // Sven Co-op's own engine ("a mod on our engine", https://www.svencoop.com/manual/server-basic.html): a real one
  // (engine 5.0.1.8) answered as HLDS does, with the same limits, but split long packets with its own header, which
  // goldsrc() also reads (scripts/verify-servers/FINDINGS.md).
  'sven-coop': { protocol: goldsrc(), port: 27015 },

  // Port: `PORT_SERVER` is 27960 (code/qcommon/qcommon.h, github.com/ioquake/ioq3). Protocol: protocols/quake3.ts,
  // from ioquake3; Quake3e answers rcon the same way. id's own 1.32 server takes one rcon packet per 500 ms from all
  // clients together (code/server/sv_main.c, github.com/id-Software/Quake-III-Arena), which drops quake3()'s echoes.
  quake3: { protocol: quake3(), port: 27960 },
  // Port: `PORT_SERVER` is 27960 (code/qcommon/qcommon.h, github.com/OpenArena/engine). Protocol: its
  // SVC_RemoteCommand (code/server/sv_main.c) is ioquake3's: the same rate limit and the same answers. Tested against
  // OpenArena 0.8.8 (ioq3+oa 1.36): echo and quiet replies, the rate limit, a silent command's empty packet
  // (scripts/verify-servers/FINDINGS.md).
  openarena: { protocol: quake3(), port: 27960 },
  // Port: `PORT_SERVER` is 27960 (code/qcommon/qcommon.h, github.com/Barbatos/ioq3-for-UrbanTerror-4, Urban Terror
  // 4.3's engine). Protocol: ioquake3's, but its SVC_RemoteCommand (code/server/sv_main.c) has no per-address limit
  // for rcon; instead it drops an rcon packet that comes within 180 ms of the last one it took from anyone (600 ms for
  // a wrong password), except from `sv_rconAllowedSpamIP` and the server's own host. So commands and their echoes go
  // 180 ms apart. Its echo ends each word with a space (Cmd_Echo_f in code/qcommon/cmd.c), which quake3() reads. Its
  // getinfo answers are limited to 3 per 2 s for each /24 outside the LAN (SV_CheckDRDoS): more than 3 connections
  // opened at once from one network can have a check that the server is there go unanswered.
  'urban-terror': { protocol: quake3({ burst: Infinity, gap: 180 }), port: 27960 },
  // Port: `PORT_SERVER` is 27960 (src/qcommon/qcommon.h, github.com/etlegacy/etlegacy). Protocol: ioquake3's, but it
  // turns rcon down with `Bad rconpassword` and `No rconpassword set on the server`, without the period
  // (SVC_RemoteCommand in src/server/sv_main.c), which `rejections` names. With `sv_protect` 1, as its etl_server.cfg
  // sets, rcon goes through ioquake3's limit of 10 and one more a second for each address, which quake3() keeps to;
  // without it there is no limit.
  'et-legacy': {
    protocol: quake3({ rejections: ['Bad rconpassword\n', 'No rconpassword set on the server\n'] }),
    port: 27960,
  },

  // Port, for the BattlEye games: none. BattlEye's `RConPort` is "required"
  // (https://www.battleye.com/support/documentation/), and DayZ picks a random one without it
  // (https://feedback.bistudio.com/T159179). Protocol: https://www.battleye.com/downloads/BERConProtocol.txt, for
  // Arma 2, Arma 3 and DayZ (https://community.bistudio.com/wiki/BattlEye,
  // https://cftools.com/help/technical/battleye-rcon).
  arma2: { protocol: battleye() },
  arma3: { protocol: battleye() },
  dayz: { protocol: battleye() },
  // Arma Reforger runs BattlEye's own RCon, set up like the others' by RConPort and RConPassword in
  // battleye/BEServer_x64.cfg (https://community.bistudio.com/wiki/Arma_Reforger:Server_Hosting), so without a port.
  // This preset is for that one, which a real server checked (BattlEye 1.220, Reforger 1.9.0.42:
  // scripts/verify-servers/FINDINGS.md). Reforger's own RCON, the `rcon` block of its server config (port 19999 by
  // default, https://community.bistudio.com/wiki/Arma_Reforger:Server_Config), speaks BattlEye's packets, but "a
  // modified BattlEye RCON protocol" (https://blog.battlemetrics.com/posts/reforger-support-added/): it answers every
  // command at once with nothing, runs it only if its sequence number is the next, and sends what the command prints
  // later as messages. battleye() logs in to it, then knows it by the message it sends after a login,
  // `Logged In! Client ID: #N`, and ends the connection with code protocol, without reconnecting, saying to use
  // RConPort instead.
  'arma-reforger': { protocol: battleye() },

  // Port: Facepunch's example sets `+rcon.port 28016 ... +rcon.web 1`; without `rcon.port`, RCON listens on the
  // game's port, 28015 (https://wiki.facepunch.com/rust/Creating-a-server). Protocol: WebRCON, see
  // protocols/webrcon.ts. Checked against a real Rust server (2637, scripts/verify-servers/FINDINGS.md).
  rust: { protocol: webrcon(), port: 28016 },
} as const satisfies Record<string, Preset>);

/** A game's name, as `connect({ game })` takes it: one of the presets' keys. */
export type GameName = keyof typeof presets;
