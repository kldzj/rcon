# Real-server findings

What `@kldzj/rcon` 1.0 does against real game servers, checked locally in Docker by
`bash scripts/verify-servers.sh <server>...`, which isn't part of CI. Each run of a server rewrites that server's
section under "Servers", between its markers. The answers to the questions the protocol modules left for real servers
are written by hand, under "Answers".

In the tables, `pass` and `fail` are checks of the library, through `connect()` and `send()` of the package installed
from its tarball. `info` is what a raw probe saw: it speaks the protocol without the library, to record what the server
itself sends.

## Answers

Every server with a preset passed every check at the end, with the fixes below. Palworld didn't, and its preset is
gone; Reforger's rcon block passed what it could, but `battleye()` can't serve it, and no preset is for it.

Each run's header names the commit the library was at. `+changes` means uncommitted changes: for a run that checked a
fix, that fix, which the table's last column names; for the last runs of Minecraft vanilla and OpenArena, only
comments and the harness. Since each run, the library's code changed only by the later fixes in the table, and none
of them changes what an earlier run checked:
- Source: the single mode's reply size (92ccef5) and the cs2 mode (16ea4c6, f3e6252, e8a7cfa) leave the marker and
  minecraft modes as they were; Minecraft vanilla ran again at the end and passed.
- Quake 3: ff13da5 and aa6f560 added the `gap` and `rejections` options, whose defaults keep what was there, and read
  an echo that ends with a space; OpenArena ran again at the end and passed.
- GoldSrc hasn't changed since 20e8eb5, WebRCON since 8e6afa6, the runs' code.
- BattlEye changed after its run only in one way: a command given up on now ends the session (see "Reply parts"
  below), which the simulated tests check. Its run's restart check would now see that disconnect as `timeout`.

| Server | Version | Results | Library |
|---|---|---|---|
| minecraft-vanilla | Minecraft Java 26.3 | 14, none failed | e8a7cfa; 20e8eb5 before |
| minecraft-paper | Paper 26.3-273 | 14, none failed | 20e8eb5 |
| factorio | Factorio 2.1.26 (build 88119) | 11, none failed | 92ccef5; 20e8eb5 before |
| css | Counter-Strike: Source, srcds 11003710 | 9, none failed | d89f548 |
| cs2 | Counter-Strike 2 1.42.0.1 | 14, none failed | e8a7cfa |
| project-zomboid | Project Zomboid 42.22.2 | 10, none failed | 92ccef5 |
| palworld | Palworld v1.0.5.102999 | 9, 5 failed: the preset is gone | 92ccef5 |
| hlds | Valve's HLDS, build 10211 | 15, none failed | 20e8eb5 |
| rehlds | ReHLDS 3.15.0.896 on HLDS `steam_legacy` | 15, none failed | 20e8eb5 |
| sven-coop | Sven Co-op 5.0.1.8 (build 10269) | 15, none failed | 20e8eb5 |
| openarena | OpenArena 0.8.8 (ioq3+oa 1.36) | 15, none failed | e8a7cfa; c465c19 before |
| urban-terror | Urban Terror 4.3.4 | 15, none failed | ff13da5 |
| et-legacy | ET: Legacy 2.86.2 | 15, none failed | aa6f560 |
| rust | Rust 2637 (WebRCON) | 16, none failed | 8e6afa6 |
| arma-reforger | Arma Reforger 1.9.0.42, BattlEye 1.220 | 20, none failed | 51300d6 |
| arma-reforger-rcon-block | Arma Reforger 1.9.0.42, its rcon block | 16, none failed: no preset | 51300d6 |

What the servers revealed, and the fixes:

- Factorio never answers the empty packet that marker mode waits for: d89f548 adds `source({ mode: 'single' })` and
  the `factorio` preset uses it. It sends a reply of any length as one packet: 92ccef5 lets single mode take one of
  up to 16 MiB, a reply's limit.
- GoldSrc servers answer a stale challenge with the reject packet alone: 9258ef6 and c465c19 take it as Bad challenge.
- Sven Co-op splits long packets with its own header: 20e8eb5 reads it.
- Rust closes the handshake without a byte for a wrong password, as for an address over its limits: cad71a6 reports
  it as `refused` and says so. A Rust command answers with a message per line it logs: 8e6afa6 ends a reply with a
  marker command.
- Urban Terror drops an rcon packet within 180 ms of the last, and ends an echo with a space: ff13da5 adds quake3()'s
  `gap` and an `urban-terror` preset. ET: Legacy turns rcon down without ioquake3's period: aa6f560 adds `rejections`
  and an `et-legacy` preset.
- BattlEye 1.220 runs commands only in order, answers nothing over 1,400 bytes or a password over 32, sends a reply's
  parts with the number of the last command it ran, and loses no more than a packet: 05d8cdc, 9d49f5d and 51300d6.
- Palworld answers every command with id 0: 3c1fcb5 drops its preset.
- CS2 answers the packets of one server frame with the id of the last, may send an answer again after another client
  disconnects, and ignores a command over 510 bytes: 16ea4c6, f3e6252 (a new `source({ mode: 'cs2' })`) and e8a7cfa.

### Minecraft (vanilla 26.3 and Paper 26.3-273)

- **Does the split count characters or bytes?** Characters: Java's String length, UTF-16 code units. A 12,400-byte
  reply of 6,400 characters came as bodies of 7,913 bytes (4,096 characters) and 4,487 bytes (2,304 characters), on
  vanilla and Paper alike. Each body is encoded on its own, so a character outside the BMP (an emoji) that falls on a
  cut arrives as `??`: the server breaks it before sending. The library returns exactly what the server sent.
- **Does minecraft mode's end rule hold?** Yes. A body has at least as many bytes as characters, so a body under 4,096
  bytes is always the last; a last body of 4,096 bytes or more just costs the login marker's round trip. Replies of
  4,095, 4,096, 4,097, 8,192, 8,193, 10,000 and 12,288 bytes were byte-exact, one at a time and 14 at once (each size
  twice); an empty reply was too, alone and among a burst of 20. No library change; the simulated Minecraft now
  splits by characters as the real one does.
- **Also checked:** login, a wrong password (`auth`), a 20-command burst, a 1,446-byte command (the longest minecraft
  mode sends; 1,447 is a RangeError before sending), marker mode (`closed`, as designed) and a restart (`disconnect`
  then `reconnect`) all behave as the module says. An emoji was checked at offsets 4,092 to 4,096: only at 4,095 does
  it straddle a cut.
- Paper shortens long NBT output (`data get`) with `...` after six elements; that is Paper, not rcon.

### Source games: does each answer the empty marker packet?

- **Counter-Strike: Source (srcds, build 11003710): yes.** After the command's output it sends an empty
  RESPONSE_VALUE with the marker's id, then a second with the bytes `00 01 00 00`, in one write or two. Marker mode is
  right for srcds games.
- **CS:S, a command that prints nothing (2026-12-09, ec9bad6):** it still gets an empty RESPONSE_VALUE with its own id,
  before the marker's answers: `sv_gravity 800`, `alias rcontest ""`, `sv_rcon_banpenalty 0` and `wait`, 10 of 10,
  written with the marker or 300 ms apart. In a burst of `sv_gravity 800`, `status` and `alias rcontest ""`, each
  with its marker, in one write, every command's answer and every marker's empty packet came in order, and the three
  `00 01 00 00` packets last. So marker mode's check for CS2, a first packet with the marker's id before any with
  the command's own, can't fire on srcds; `test/source.test.ts` replays these answers.
- **Factorio 2.1.26: no, never.** It answers each command with exactly one packet however long the reply (100,000
  characters came as one packet of 100,001 bytes), an empty one when nothing was printed; it never answers an empty
  command or any packet of type 0. So the `factorio` preset now uses the new `source({ mode: 'single' })`: pipelined,
  the first packet with a command's id is its whole reply, commands up to 4,194,294 bytes (a harness check ran one of
  4,000,000 bytes; see the factorio section).
  Minecraft mode would also work, but caps commands at 1,446 bytes and runs one at a time.
- **Factorio, run again after 92ccef5:** replies of 1,000,000, 3,900,000 and 5,000,000 characters through
  `rcon.print` came back exact, each as one packet. Before 92ccef5, single mode's reader took packets of at most
  4 MiB, so by the code the last would have failed as `protocol`, with a message that the server might not be
  Source's (Task 9's review). Single mode now takes a packet as long as a reply may be, 16 MiB with its header, once
  the server answered the login.
- **Counter-Strike 2 (1.42.0.1): yes, with one packet, `00 01 00 00`, but marker mode fails.** CS2 gives every answer
  to the packets of one server frame the id of the last of them. See the next section.
- **Project Zomboid 42.22.2: yes.** After the command's output it sends two empty packets with the marker's id, in
  one write or two. The preset's marker mode passed every check: a burst of 20 (`players`, and `help` of 5,866 bytes)
  got each its own reply in 2.0 s, and after a restart the reconnect came 33 s later, once the server took connections
  again. An unknown command replies "Unknown command no.such.command", an empty one "Unknown command ". A `servermsg`
  in UTF-8 beyond Latin-1 replied "Message sent."; whether players saw it unchanged wasn't checked.
- **Palworld v1.0.5.102999: no, and no mode can serve it.** It answers every command with id 0, not the command's:
  `Info` got "Welcome to Pal Server[v1.0.5.102999] …" and an unknown command "Unknown command\n", both with id 0. It
  answered neither the empty packet nor an empty command. Through the preset every command timed out, and the
  connection dropped as soon as an unknown command went out. Its log, read during the run, showed the commands ran,
  and a `Broadcast` in UTF-8 logged as mojibake. Its documentation calls RCON deprecated, "scheduled to stop
  functioning in an upcoming update", and points to its REST API (https://docs.palworldgame.com/api/rcon/). So the
  `palworld` preset is gone (3c1fcb5), and presets.ts's header says why. The harness still runs it, now with
  `protocol: 'source'`, to see whether a later version answers with the command's id.

### Counter-Strike 2 (1.42.0.1)

- **Frames:** CS2 reads its rcon connections once per server frame and runs the packets that came since the last one
  together; every answer to them carries the id of the last. A command and its marker, written together, both came
  back with the marker's id, so marker mode's replies were all empty, a burst of 20 too. Two commands in one write,
  or written 5 ms apart, both got the second's id; written 50 ms apart, each its own. A manual probe saw the same at
  10 ms and 20 ms. So nothing but one packet on the wire at a time keeps the ids apart: 16ea4c6 gave the `cs2` preset
  the minecraft mode, and f3e6252 its own mode.
- **One packet per reply:** every command, an empty one too, is answered with exactly one packet however long the
  output (cvarlist: 361,350 bytes, one packet), an empty one when nothing was printed. The empty packet is answered
  with `00 01 00 00` alone, without srcds's empty one before it; a login with an AUTH_RESPONSE alone, also on a
  connection already logged in.
- **An answer sent again:** after another rcon client disconnected, CS2 often sent a command's output a second time,
  with the id of the connection's next packet, ahead of that packet's own answer and in the same frame. Through a
  logging proxy, with one packet at a time: `echo marker` (id 7) got "marker\n"; `sv_cheats 0` (id 8) then got
  "marker\n" and "", both with id 8, and the library took the first. It came only after a visitor, and not after
  every one. In the harness's run in minecraft mode, the check right after a probe connection closed got, for a
  511-byte command, the 506 characters of the 510-byte command before it.
- **The cs2 mode (f3e6252):** one packet on the wire at a time. Once a command's first answer came, the empty packet
  follows, and CS2 answers it in a later frame; the last packet with the command's id before that answer is the
  reply. Through the proxy, in 3 of 6 rounds after a visitor, the repeated answer came with the empty packet's id and
  ended the reply as its answer does; every reply was right. The harness's check of 3 rounds after a visitor passed. A
  command takes about 60 ms, two frames for it and two for the empty packet: the burst of 20 with 4 cvarlists took
  1.2 s and 1.3 s, against 0.8 s in minecraft mode.
- **Command length (e8a7cfa):** CS2 runs no command over 510 bytes. One of 511 to 1,014 bytes is answered with an
  empty packet, as if it ran, and the server logs `WARNING: Command too long... ignoring!`; `sv_gravity` set by one
  stayed as it was. A packet over 1,024 bytes by its size field, a command or password of 1,015 bytes, closes the
  connection, and the server logs `Banning <address> for rcon hacking attempts`. The cs2 mode refuses a command over
  510 bytes and a password over 1,014 with a RangeError; a wrong password of 1,014 bytes got `-1`.
- **Wrong passwords:** the first five got `-1`, which is `auth`. From the sixth on, the server closed the connection
  without an answer, which the library reports as `refused`; the right password still logged in. Wrong passwords were
  still turned away so 2.5 minutes later, the longest a probe waited; a restart of the server ended it. CS2 has none of
  srcds's `sv_rcon_*` settings for it (`find rcon` lists `rcon_password`, `rcon_address`,
  `rcon_connected_clients_allow` and `vconsole_rcon_server_details`). All from manual probes.
- **Version:** CS2 has no `version` command (it replies "Unknown command 'version'!"); `status` prints `version :
  1.42.0.1/14201 …`. Its log names the build only once rcon is up, so the harness reads steam.inf.
- **Restart:** `disconnect` (closed) at once, `reconnect` 2.4 s after the server started again, and the next command
  got its reply.
- **Running it:** app 730's dedicated server takes 67 GB. It starts through game/cs2.sh, which puts
  game/bin/linuxsteamrt64 on `LD_LIBRARY_PATH` (started directly, it fails to load libv8.so), with `-usercon` for rcon.

### GoldSrc: Valve's HLDS (build 10211), ReHLDS 3.15.0.896 and Sven Co-op 5.0.1.8

- **Does a burst over the query budget queue?** Yes. 120 commands sent at once are 240 packets (each command and its
  echo), more than the 180 a minute the servers take from one address. All 120 got their own replies in 62.3 s on
  all three servers, with none dropped: the module's budget held the last ~30 until the next window.
- **Do Valve's limiter defaults match ReHLDS's?** Yes, and Sven Co-op's too: `max_queries_sec` 3.0,
  `max_queries_window` 60, `max_queries_sec_global` 30; for rcon failures, `sv_rcon_maxfailures` 10,
  `sv_rcon_minfailures` 5, `sv_rcon_minfailuretime` 30 and `sv_rcon_banpenalty` 0. Of 200 challenge requests at 8 a
  second after a quiet minute, each server answered 180: 3 × 60 per window, as the module assumes.
- **Is the reject packet (`\xFF\xFF\xFF\xFF9…`) ignored?** It was, and that was a bug. No real server printed
  "Bad rcon_password.\nBad challenge.\n" for a stale challenge, which is what the module waited for. All three sent
  the reject packet and nothing else: `9Bad challenge.\n` from Valve's HLDS and Sven Co-op, and
  `9No challenge for your address.\n` from ReHLDS. ReHLDS's source reads as if the print followed, and the
  simulated server had copied that reading. So after a restart the next command timed out, and the one after it,
  sent while the first one's echo was still awaited, failed as lost.
  Two fixes (9258ef6, c465c19) now take the reject packet as Bad challenge. While a command is out, it takes one only
  with its partner, the command's and the echo's, so a stray copy never makes a command run twice. The command then
  goes again once, on a new challenge. The module still takes the print as Bad challenge, in case a server sends it.
- **Are fragments at most 1,400 bytes?** Yes, in the raw dumps taken, of cvarlist and the alias list: no datagram
  from any of the three was longer. Other replies went through the library only, whose reader takes longer ones too.
  The servers flush answer packets at about 1.4 KB, so long replies come mostly as whole packets under 1,400 bytes. One
  is split only when it goes over: two fragments, 1,391 bytes and the rest, behind GoldSrc's 9-byte header (cvarlist
  on HLDS: 1,391/10; on ReHLDS: 1,391/14).
- **Sven Co-op** speaks GoldSrc's rcon: the same challenge, limits and reject packet as Valve's HLDS, and an
  empty print for a silent command. It differs in one way: it splits with its own 10-byte header, a byte with the
  count and then a byte with the number, so 1,390 bytes per fragment. goldsrc() didn't read that header, so any Sven
  reply with a split packet failed as lost, cvarlist among them. Since 20e8eb5 it tells the two headers apart for
  each datagram (see goldsrc.ts, `SVEN_SPLIT_HEADER`). The `sven-coop` preset stays `goldsrc()`.
- **A command that prints nothing** gets an empty print, `\xFF\xFF\xFF\xFFl\0\0` (7 bytes), on all three.
- **Restarts:**
  - Restarted while idle, the server forgets the module's challenge. The next command got its own reply, with no
    disconnect. That the server answers it with Bad challenge and the module sends it again once, on a new challenge,
    is what the simulated tests show; the real runs checked only the reply.
  - Stopped while the module kept sending commands, the server's port answered with ICMP port unreachable. That
    gave `disconnect` (refused) at once, then `reconnect` once the server was back.
- **Setting a password on the command line:** HLDS's Cmd_StuffCmds_f ends a `+command` at the next `-` or `+`, even
  inside a word. So `+rcon_password abc-def` sets the password to `abc`, and a password with either character
  belongs in server.cfg. This isn't the library's to fix, but it is the first thing that fails.
- **Running ReHLDS 3.15.0.896:** it needs app 90's `steam_legacy` branch. Current HLDS (build 10211) ships a
  libsteam_api without `SteamGameServer_Init`, which ReHLDS's engine needs.

### Quake 3: OpenArena 0.8.8 (ioq3+oa 1.36)

- **Does a command that prints nothing still get a packet?** Yes, exactly one: `\xFF\xFF\xFF\xFFprint\n` with no
  text, for `set`, `seta` and `wait`. The library replies `""` in either mode.
- **Do echo mode and `replyEnd: 'quiet'` work?** Yes:
  - Bursts of 20 commands (echo) and 15 (quiet): each command got its own reply, and none was lost.
  - `map oasago2` prints 2,613 bytes in three packets, the last 11 ms after the others. Its reply was whole in both
    modes, and the next command got exactly its own reply.
- **Does pacing match SVC_RateLimit, with no losses?** Yes. Of 20 `getinfo` sent at once, the server answered 10,
  the burst ioquake3 has. The refill, one more each second, is ioquake3's code; no check measured it, but the paced
  bursts below, which rely on it, lost nothing.
  - In echo mode, 20 commands are 40 packets: 10 went at once and the rest one a second. They took 32.1 s, and none
    was dropped.
  - In quiet mode, 15 commands are 15 packets and took 7.3 s.
- **Does a wrong password give `auth`?** Yes: `RconError` with code `auth`, with no password in the error, its stack
  or its cause.
- **Long replies:** `fdir *.wav` (15,098 bytes) came as 16 packets of at most 1,016 bytes, and the library's reply
  equals the raw packets put together. cvarlist is only 8.9 KB here.
- The `openarena` preset stays `quake3()`; its "verify" mark is gone.

### Quake 3: Urban Terror 4.3.4 and ET: Legacy 2.86.2

- **Does quake3() serve Urban Terror as it is?** No. Its SVC_RemoteCommand (code/server/sv_main.c,
  github.com/Barbatos/ioq3-for-UrbanTerror-4) has no per-address limit for rcon. Instead it drops an rcon packet that
  comes within 180 ms of the last one it took from anyone, 600 ms after a wrong password, except from
  `sv_rconAllowedSpamIP` and its own host. quake3() sent each echo right behind its command, so the echo was dropped
  and the command timed out. Its echo also ends each word with a space, `<token> \n`. Since ff13da5, quake3() has a
  `gap` option and reads that echo, and the `urban-terror` preset is `quake3({ burst: Infinity, gap: 180 })`. With it
  every check passed:
  - 20 commands at once took 11.3 s, 40 packets 280 ms apart (the gap and the 100 ms margin), and none was lost.
  - `fdir *.wav` (25,870 bytes) came as 27 packets of at most 1,016 bytes, and the library's reply equals them put
    together.
  - `map ut4_casa` printed 2,938 bytes in 3 packets, the last 929 ms after the first; its reply was whole, and the
    next command got exactly its own reply.
- **Urban Terror's getinfo limit:** of 20 getinfo sent at once, all 20 were answered. SV_CheckDRDoS limits them to 3
  per 2 s for each /24 outside the LAN, and Docker's gateway, from which the harness reaches the server, counts as LAN.
  From another network, more than 3 connections opened at once can have a getinfo go unanswered, and that connect()
  time out.
- **A wrong password on Urban Terror** gave `auth`. One that comes within 180 ms of another client's rcon packet gets
  no answer at all, so connect() fails with `timeout` instead. The library's own connections to one server share its
  gap, so only another client's packets can cause it.
- **Does quake3() serve ET: Legacy?** All but its rejections, which lack ioquake3's period: `Bad rconpassword` and
  `No rconpassword set on the server` (src/server/sv_main.c, github.com/etlegacy/etlegacy). A wrong password failed as
  `protocol`. Since aa6f560 the `et-legacy` preset names them in `rejections`, and a wrong password is `auth`. Its
  echo is ioquake3's, `<token>\n`.
- **ET: Legacy's limit:** with `sv_protect 1`, which its etl_server.cfg sets, rcon and getinfo go through ioquake3's
  bucket: of 20 getinfo sent at once it answered 10. quake3()'s pacing lost nothing: 20 commands at once took 32.1 s,
  15 in quiet mode 7.3 s. Without that flag there is no limit, and the pacing only costs time.
- **ET: Legacy's packets** carry at most 249 bytes of text: `fdir *.wav` (38,690 bytes) came as 176 packets, and the
  library's reply equals them put together. `cvarlist` (27,119 bytes) ends with `414 total cvars, 414 selected
  cvars` and `414 cvar indexes`, a line more than ioquake3's.
- **A command that prints nothing:** ET: Legacy sends one empty `print` packet, as OpenArena does; Urban Terror sends
  none for `set` and one for `seta` and `wait`. Either way the echo ends the reply, `""`.
- **`replyEnd: 'quiet'` and a command that pauses:** on Urban Terror, `map ut4_casa` paused 929 ms between packets,
  longer than the quiet period, so its quiet-mode reply ended after 956 bytes, and the next command's reply began with
  the rest. That is quiet mode's known limit, not a loss; the echo, the default, has no such limit. On ET: Legacy the
  quiet-mode `map goldrush` was 2,347 bytes against 2,380 with the echo, and the next command got exactly its own
  reply.
- **Id's Enemy Territory 2.60b** has no preset and wasn't run: its `echo` hands its words to the client game as a
  `cpm` command and prints nothing on the server (Cmd_Echo_f in src/qcommon/cmd.c,
  github.com/id-Software/Enemy-Territory), so the echo that ends a reply, and the check in connect(), never come back.
  ET: Legacy carries the game on.
- **Call of Duty 1, 2 and 4** have no presets: no source shows CoD 1's rcon; CoD2rev's command list
  (github.com/voron00/CoD2rev_Server) has no `echo`; and CoD4x answers a wrong password with `Bad rcon` while no
  source shows what stock CoD 4 says. quake3()'s `rejections` and `gap` options are there for whoever runs one.

### Rust (2637, WebRCON)

- **Can one command produce several messages with its Identifier?** Yes. A command answers with one message per line
  it logs while it runs, then one with its return value, empty when it has none: `server.save` sent 4 (3 lines and
  an empty one), `echo` 2 (the text and an empty one), `status` 1, `rcon.web` 1; `no.such.command` and an empty
  command sent none at all. Taking the first message as the reply cut `server.save` to its first line and sent the
  rest out as message events. Since 8e6afa6 each command is followed by a marker, `rcon.web` with the next
  Identifier, whose answer ends the reply; the reply is the command's messages joined by newlines, without the empty
  ones. Rust runs a connection's commands in order and answers each before the next: raw probes sent hundreds of
  command and marker pairs at once, and every command's messages came before its marker's. Through the library, 64
  commands at once (`find .` of 287 KB, `server.save`, `echo`) each got exactly its own reply.
- **How is a wrong password signalled?** By closing the connection before the handshake's answer, without a byte (0
  to 2 ms after connecting). The server logs "attempted to connect with incorrect password". Rust closes the
  connection the same way for an address over its limits, which the log showed: more than 5 connections in 5 seconds
  (the 6th to 8th of 8 in a row were closed, and one 6 s later was taken; nothing logged), and for 300 seconds after 5
  wrong passwords ("banned for 300 seconds due to reaching max password failure attempts (5)"), the right password
  included ("Banned IP ... supplied the correct password. Access was still denied."); attempts during the ban don't
  make it longer. Docker's proxy closes a connection the same way when nothing listens behind it, so this can't be told
  apart from a server that is down: since cad71a6 it is `refused` with a message that says when Rust does it, and a
  reconnect goes on as for a server that is down. gorcon's close frame (`88 02 03 E8`, older Rust) stays `auth`.
  The ban is a manual probe's finding, from the server's log; the connection limit is the harness's.
- **The preset's port:** 28016 stays. Without `rcon.port`, Rust's RCON listens on the game's port, 28015; Facepunch's
  own example, LinuxGSM and Pterodactyl all set 28016, so that is what a server has unless its owner chose another.
- **Pings:** Rust didn't answer a WebSocket ping within 3 s; the library never sends one. A connection idle for 70 s
  stayed open, and its next command got its reply.
- **Text:** UTF-8 beyond Latin-1 (`grüße 🦀 ✓ ünïcödé`) came back as sent. `say` replies with an empty message and
  sends a `Chat` message, whose text is JSON, to every connection: it arrived as a `message` event.
- **Restart:** `disconnect` at once, then `reconnect` 21 s later, once Rust took connections again. That is long
  before it has loaded its world: it answers a few commands, then nothing for minutes, so the first command after the
  restart got its reply 240 s later. A command sent then needs a timeout that long; one that timed out may still run
  once the world has loaded. The harness waits for "Server startup complete" before its checks.
- **Library revision:** the run's header says abdebdd+changes: the WebRCON code then was what cad71a6 and 8e6afa6
  committed.
- **Rust's legacy RCON** (`rcon.web 0`, Source's packets on the same port) isn't supported. A manual probe: marker
  mode times out (no answer to the empty packet), minecraft mode replies to short commands but drops the connection on
  `find .`, single mode takes all of `find .` (286,910 characters) but only the first line of `server.save`; a wrong
  password is `auth`. Use `rcon.web 1`.

### BattlEye: Arma Reforger 1.9.0.42 (BattlEye 1.220), and Reforger's rcon block

One Reforger server, Arland with AI off, in two configurations: BattlEye's own RCon (`RConPort` and `RConPassword`
appended to battleye/BEServer_x64.cfg), and Reforger's own RCON, the `rcon` block of its server config.

- **Which of the two does `battleye()` fit?** BattlEye's own: after the fixes below, every check passed against it.
  The `arma-reforger` preset is for it, and has no port, as `RConPort` has no default (the harness used 2306).
- **CRC byte order:** little-endian, both ways, over 0xFF and the payload, as the module has it.
- **Login:** `00 01` for the right password, `00 00` for a wrong one, which is `auth`. After a login BattlEye sends
  every admin a message, "RCon admin #N (address:port) logged in".
- **A client that isn't logged in** gets no answer to a command, nor to an empty one.
- **Password length:** BattlEye answers no login with a password over 32 bytes, and keeps only the first 32 bytes of
  its own `RConPassword`. With a 40-byte `RConPassword` (a manual probe) the 40-byte login got no answer, and its first
  32 bytes logged in. The module took passwords up to 65,499 bytes, so a long one timed out with the hint that RCon is
  off. It now refuses a password over 32 bytes with a RangeError that says why.
- **Command length:** a command of 1,391 bytes, a 1,400-byte datagram, got its answer; one of 1,392 or 60,000 bytes
  none: BattlEye drops a datagram over 1,400 bytes unread. The module took commands up to 65,498 bytes, which then timed
  out. It now refuses one over 1,391 bytes with a RangeError.
- **Sequence numbers:** BattlEye runs and answers a command, an empty one too, only when its sequence number is that
  of the last command it ran, which then runs again, or the next one; at a login it starts afresh, as if the last were
  255. It drops any other command unanswered. On a login each, a raw probe sent:
  - 0, 2, 3: 0 ran; 2 and 3 didn't, and got no answer.
  - 0, 1, 0: 0 and 1 ran; the second 0 didn't.
  - 0, 0, 1: all three ran, 0 twice.
  - 5, 6: neither ran. 255, 0: both ran. 1, 0: only 0 ran.
  - 0, an empty 2, an empty 1, 2: 0, the empty 1 and 2 were answered; the empty 2 wasn't.
  - 0, then an empty 0, then 1 (a manual probe): all answered, so an empty command with the number of the last one
    run is answered too.

  So every command after a number the server never got goes unanswered. The module skipped numbers: one whose
  command timed out stayed taken until its answer came, and 256 numbers later the next command took the one after it,
  which stalled the session until the keep-alive's check dropped it. It now numbers commands strictly in order and
  never skips one; the session starts afresh before the numbers come round to one whose answers may still come, and a
  command the system wouldn't send gives its number to the next command (05d8cdc).
- **A lost packet:** after a command or keep-alive lost on the way, the server got no number in order again, so every
  later command went unanswered until the keep-alive's check gave up and the session started afresh, 20 s at the
  default options. Now the check after a command without an answer, and a keep-alive's retry, take that number: an
  empty command the server answers whether or not the lost packet reached it (51300d6). Through a UDP relay that lost
  one packet, against the real server: the lost command failed with `timeout`, and the next two got their own replies
  on the same session; after a lost keep-alive, its retry was answered and the session stayed. Since then a command
  without an answer ends the session instead (see "Reply parts"); a keep-alive's retry still takes its number.
- **Reply parts:** `bans` after 40 `addBan` (4,424 bytes) came as 5 parts, datagrams of 1,036 bytes: 1,024 bytes of
  text each, after `00 <count> <index>`. Put together, they are the library's reply. The parts go out one per server
  frame, about 33 ms apart at 30 frames a second, and each carries the sequence number of the last command the server
  ran when it goes out, a keep-alive too, not that of the command it answers. A manual probe sent `bans` and, right
  after it, `players`: `players` got its reply, then all 5 parts of `bans` came with `players`' number. With `bans`
  then another `bans`, the first got its part 0 and never the rest: a new reply in parts replaces one still going out.
  Message acknowledgements change nothing. So with 4 commands in flight, a burst of 20 lost 3 of its 5 `bans` replies,
  which timed out. The module now sends one command at a time, and no keep-alive while a command waits for its reply
  (9d49f5d); the same burst then came back right, 20 of 20.
  That left a command given up on. Once one timed out or was cancelled, the next went, and the rest of the first's
  parts came with its number: in the simulated server, a `bans` given up on after 100 ms handed its whole reply to
  the `players` after it (Task 10's review). On the real server that needs the first command to run late and the next
  one's own answer to be lost, but nothing would show it. So a command given up on now ends the session, and the
  reconnect logs in from a socket of its own, a new client to BattlEye; commands not yet sent wait for it.
- **Messages:** `say -1 rcon-grüße-🦀` replied `""`, and the text came as a message event, "RCon admin #0: (Global)
  rcon-grüße-🦀": UTF-8 beyond Latin-1 goes both ways unchanged. A message nobody acknowledges came 5 times, 2 s
  apart, then the client was logged out: a keep-alive after it got no answer. The module acknowledges every one.
- **Idle:** a connection idle for 60 s, past the 45 s after which BattlEye logs out a silent client, kept its login
  through the module's keep-alive, and its next command got its reply.
- **Restart:** `disconnect` (refused), `reconnect` 17 s after the server started again, and the next command got its
  reply. The disconnect came at once before the one-at-a-time fix, and 5 s after the stop since: a command was in
  flight, and no keep-alive goes while one waits; once it timed out, after the harness's 5 s, the check after it got
  the ICMP answer. Now that command's timeout ends the session itself, so the disconnect comes at the same moment,
  as `timeout`.

Reforger's own RCON, the `rcon` block (UDP 19999 by default), speaks BattlEye's packets, with the same CRC and the same
login answers, but isn't BattlEye's RCon, and `battleye()` can't serve it: no preset is for it.
- It answers every command at once with `01 <seq>` and nothing else, one it doesn't know or doesn't run too. It runs
  commands about half a second apart, one at a time, those of every client in one queue, and sends what a command
  prints as messages to that client only: "Processing Command: #players", then "Players on server: …". Through the
  library, `send('#players')` resolved with `""`, and the output came later as message events. A long message comes
  as several datagrams of at most 1,024 bytes.
- It runs a command only when its sequence number is exactly the next; the same number again, or any other, is
  answered and not run: on a login each, 0, 2, 3 ran only 0; 0, 1, 0 ran 0 and 1; 0, 0, 1 ran 0 and 1; 5, 6 and 255
  ran nothing; 1, 0 ran only 0. So after one lost command every later one is answered and none runs, and nothing
  shows it.
- It takes passwords and commands of any length: a wrong password of 2,040 bytes got `00 00`, and a 60,000-byte
  command was answered.
- After a login it sends "Logged In! Client ID: #N". It takes `maxClients` clients (with 4, in a manual probe, the 5th
  login got no answer, which the library reports as RCon off), and keeps a client's slot until it sends `@logout`, a
  command of its own with the next number, or stays silent for 45 s.
- A message nobody acknowledges came once, and the client stayed logged in.

## Presets: tested or documented

A preset is **tested** when it ran against its own game's server, in the run named. It is **documented** when its
port and protocol come only from the sources next to it in src/presets.ts; for most of these, a real server of
another game on the same engine checked the protocol.

| Preset | Protocol | Status | Checked against |
|---|---|---|---|
| minecraft | source, minecraft mode | tested | Minecraft Java 26.3, vanilla and Paper |
| cs2 | source, cs2 mode | tested | Counter-Strike 2 1.42.0.1 |
| csgo | source, marker mode | documented | srcds, through Counter-Strike: Source (srcds 11003710) |
| tf2 | source, marker mode | documented | srcds, through Counter-Strike: Source |
| gmod | source, marker mode | documented | srcds, through Counter-Strike: Source |
| factorio | source, single mode | tested | Factorio 2.1.26 |
| project-zomboid | source, marker mode | tested | Project Zomboid 42.22.2 |
| ark | source, marker mode | documented | nothing (see below) |
| squad | source, marker mode | documented | nothing (see below) |
| conan-exiles | source, marker mode | documented | nothing (see below) |
| half-life | goldsrc | documented | HLDS, through Counter-Strike 1.6 on HLDS 10211 and ReHLDS |
| cs16 | goldsrc | tested | Counter-Strike 1.6 on HLDS 10211 and ReHLDS 3.15.0.896 |
| dod | goldsrc | documented | HLDS, through Counter-Strike 1.6 |
| tfc | goldsrc | documented | HLDS, through Counter-Strike 1.6 |
| sven-coop | goldsrc | tested | Sven Co-op 5.0.1.8 |
| quake3 | quake3 | documented | ioquake3, through OpenArena 0.8.8 (ioq3+oa 1.36) |
| openarena | quake3 | tested | OpenArena 0.8.8 |
| urban-terror | quake3, `gap: 180` | tested | Urban Terror 4.3.4 |
| et-legacy | quake3, its `rejections` | tested | ET: Legacy 2.86.2 |
| arma2 | battleye | documented | BattlEye RCon, through Arma Reforger 1.9.0.42 (BattlEye 1.220) |
| arma3 | battleye | documented | BattlEye RCon, through Arma Reforger |
| dayz | battleye | documented | BattlEye RCon, through Arma Reforger |
| arma-reforger | battleye | tested | Arma Reforger 1.9.0.42, BattlEye's own RCon |
| rust | webrcon | tested | Rust 2637 |

- **ark, squad and conan-exiles:** no server of these ran; that they speak Source's RCON comes from a wiki or a
  hosting provider. Palworld, also an Unreal Engine game said to speak it, answered every command with id 0 and lost
  its preset, so how these three answer, the marker included, is unknown.
- **arma2, arma3 and dayz** run older BattlEye builds than Reforger's 1.220. The limits the module now enforces, 32
  bytes for a password and 1,391 for a command, come from 1.220 alone.
- **csgo, tf2 and gmod** run Source 1's srcds, as CS:S does; CS2's server is a different one (see above).

**Experimental protocols: none.** Every built-in protocol was checked against at least one real server: `source`
(Minecraft, Factorio, CS:S, CS2, Project Zomboid), `goldsrc` (HLDS, ReHLDS, Sven Co-op), `quake3` (OpenArena, Urban
Terror, ET: Legacy), `battleye` (Arma Reforger's BattlEye RCon) and `webrcon` (Rust).

**Not served, so no preset:** Palworld (replies with id 0; RCON deprecated), Reforger's own `rcon` block (replies come
as messages), Rust's legacy RCON (`rcon.web 0`), Wolfenstein: Enemy Territory 2.60b (its `echo` prints nothing on the
server) and Call of Duty 1, 2 and 4 (see the Quake 3 answers).

## Servers

<!-- begin minecraft-vanilla -->
### minecraft-vanilla: Minecraft Java 26.3, vanilla

- Image: `itzg/minecraft-server@sha256:a24eddcd8030a3d1debf24ab0a569203838481abf77bcf8225c9ee4254b066b1`, memory cap 3g, rcon port bound to 127.0.0.1.
- Server: Starting minecraft server version 26.3
- Run: 2026-12-08 21:29 UTC, @kldzj/rcon at e8a7cfa+changes, Node v24.22.2.
- Connected with `game: 'minecraft'`.

| Check | Result | Detail |
|---|---|---|
| login | pass | connect() resolved in 14 ms, state open [0.0 s] |
| wrong password gives auth | pass | connect() rejected: RconError auth: The server rejected the password; no password in the error, its stack or its cause [0.0 s] |
| calibrate: how `execute ... run data get entity` prints marker strings | pass | one line per marker: "Marker has the following entity data: " + its string in " + "", lines joined by "" [0.6 s] |
| a command whose reply is empty (0 bytes) | pass | `say rcon-verify` replies with 0 bytes, and the next command still gets its own reply [0.0 s] |
| prepare replies of each size | pass | 7 sets of markers [0.2 s] |
| replies of exactly 4095, 4096, 4097, 8192, 8193, 10000, 12288 bytes, one at a time | pass | each byte-exact [0.0 s] |
| the same sizes, all sent at once (twice each) | pass | 14 commands sent at once, each got its own reply (101922 bytes in all) in 0.1 s [0.1 s] |
| raw: does Minecraft split replies at 4,096 bytes or 4,096 characters? | info | a 12400-byte reply of 6400 characters came as bodies of 7913 B/4096 ch, 4487 B/2304 ch: split by CHARACTERS; the library's reply is exact [1.5 s] |
| server: does it keep an emoji that straddles its split intact? | info | no, it broke the emoji at offset 4095 (bodies of 4096 + 1902 B; got 5998 chars, expected 5998; they differ from char 4095: "??rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr" instead of "😀rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr") |
| an emoji at offsets 4,092 to 4,096: the reply is what the server sent | pass | at every offset, the library returned exactly what the server sent, its bodies joined as bytes [7.7 s] |
| burst of 20 concurrent commands (10,000 B, 4,096 B, empty and unknown-command replies) | pass | 20 commands sent at once, each got its own reply (70837 bytes in all) in 0.1 s [0.1 s] |
| a 1,446-byte command runs; 1,447 bytes is refused before sending | pass | 1,446 bytes got "Chat message was too long (1442 > maximum 256 characters)" and the connection stayed up; 1,447: RangeError: A command can be at most 1446 bytes in the Source protocol's minecraft mode [0.0 s] |
| marker mode (the empty packet) against this server | pass | send() rejected with RconError closed: The connection dropped before the reply arrived; the connection closed with closed, as designed [0.0 s] |
| restart: disconnect, then reconnect | pass | disconnect (closed) at 4.6 s, stopped at 5.9 s, started at 6.4 s, reconnect at 23.6 s; a command after it got its own reply [23.6 s] |
<!-- end minecraft-vanilla -->

<!-- begin minecraft-paper -->
### minecraft-paper: Minecraft Java 26.3, Paper

- Image: `itzg/minecraft-server@sha256:a24eddcd8030a3d1debf24ab0a569203838481abf77bcf8225c9ee4254b066b1`, memory cap 3g, rcon port bound to 127.0.0.1.
- Server: Starting minecraft server version 26.3; This server is running Paper version 26.3-273-main@f9a9898 (2026-12-01T09:41:35Z)
- Run: 2026-12-08 17:15 UTC, @kldzj/rcon at 20e8eb5, Node v24.22.2.
- Connected with `game: 'minecraft'`.

| Check | Result | Detail |
|---|---|---|
| login | pass | connect() resolved in 4 ms, state open [0.0 s] |
| wrong password gives auth | pass | connect() rejected: RconError auth: The server rejected the password; no password in the error, its stack or its cause [0.0 s] |
| calibrate: how `execute ... run data get entity` prints marker strings | pass | one line per marker: "Marker has the following entity data: " + its string in " + "", lines joined by "" [0.4 s] |
| a command whose reply is empty (0 bytes) | pass | `say rcon-verify` replies with 0 bytes, and the next command still gets its own reply [0.0 s] |
| prepare replies of each size | pass | 7 sets of markers [0.1 s] |
| replies of exactly 4095, 4096, 4097, 8192, 8193, 10000, 12288 bytes, one at a time | pass | each byte-exact [0.0 s] |
| the same sizes, all sent at once (twice each) | pass | 14 commands sent at once, each got its own reply (101922 bytes in all) in 0.0 s [0.0 s] |
| raw: does Minecraft split replies at 4,096 bytes or 4,096 characters? | info | a 12400-byte reply of 6400 characters came as bodies of 7913 B/4096 ch, 4487 B/2304 ch: split by CHARACTERS; the library's reply is exact [1.5 s] |
| server: does it keep an emoji that straddles its split intact? | info | no, it broke the emoji at offset 4095 (bodies of 4096 + 1902 B; got 5998 chars, expected 5998; they differ from char 4095: "??rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr" instead of "😀rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr") |
| an emoji at offsets 4,092 to 4,096: the reply is what the server sent | pass | at every offset, the library returned exactly what the server sent, its bodies joined as bytes [7.6 s] |
| burst of 20 concurrent commands (10,000 B, 4,096 B, empty and unknown-command replies) | pass | 20 commands sent at once, each got its own reply (70842 bytes in all) in 0.0 s [0.0 s] |
| a 1,446-byte command runs; 1,447 bytes is refused before sending | pass | 1,446 bytes got "Chat message was too long (1442 > maximum 256 characters)" and the connection stayed up; 1,447: RangeError: A command can be at most 1446 bytes in the Source protocol's minecraft mode [0.0 s] |
| marker mode (the empty packet) against this server | pass | send() rejected with RconError closed: The connection dropped before the reply arrived; the connection closed with closed, as designed [0.0 s] |
| restart: disconnect, then reconnect | pass | disconnect (closed) at 0.6 s, stopped at 0.8 s, started at 1.1 s, reconnect at 17.9 s; a command after it got its own reply [17.9 s] |
<!-- end minecraft-paper -->

<!-- begin factorio -->
### factorio: Factorio headless server

- Image: `factoriotools/factorio@sha256:ddf3b123a191210be3a4c5a998c9462ec901de7c180ed5689af2e64f4e1cc77f`, memory cap 3g, rcon port bound to 127.0.0.1.
- Server: Factorio 2.1.26 (build 88119, linux64, headless, space-age)
- Run: 2026-12-08 20:24 UTC, @kldzj/rcon at 51300d6+changes, Node v24.22.2.
- Connected with `game: 'factorio'`.

| Check | Result | Detail |
|---|---|---|
| login | pass | connect() resolved in 4 ms, state open [0.0 s] |
| wrong password gives auth | pass | connect() rejected: RconError auth: The server rejected the password; no password in the error, its stack or its cause [0.0 s] |
| Lua commands: the first /sc may only warn that it disables achievements | pass | replies: "" then "rcon-ready\n"; rcon.print adds "\n" [0.0 s] |
| raw: does the server answer the empty marker packet? | info | NOT answered; in one write: id 11 type 0 12 B "rcon-marker\n"; in two writes: id 11 type 0 12 B "rcon-marker\n" [3.3 s] |
| replies of 0, 1, 4095, 4096, 4097, 8192, 10000, 100000, 1000000, 3900000, 5000000 characters through rcon.print, one at a time | pass | each exact; a Lua command that prints nothing replies with 0 bytes [0.2 s] |
| burst of 20 concurrent commands (10,000, 4,096 and short replies) | pass | 20 commands sent at once, each got its own reply (94684 bytes in all) in 0.1 s [0.1 s] |
| raw: how Factorio sends a 100,000-character reply | info | 1 packet(s) with the command's id, bodies of 100001 B [1.5 s] |
| Lua commands of about 100,000 and 4,000,000 bytes run | pass | 99991 bytes replied "99960\n"; 3999991 bytes replied "3999960\n" [0.1 s] |
| raw: which packets Factorio answers, and when it answers a login | info | in order: id 62 type 2 ""; id 61 type 0 "first\n"; id 66 type 0 "last\n"; no answer to ids 63, 64, 65 [2.0 s] |
| minecraft mode against Factorio | info | replies of 0, 4,095 and 10,000 characters are exact in minecraft mode too [0.0 s] |
| restart: disconnect, then reconnect | pass | disconnect (closed) at 0.4 s, stopped at 0.7 s, started at 0.9 s, reconnect at 3.5 s; a command after it got its own reply [3.5 s] |
<!-- end factorio -->

<!-- begin css -->
### css: Counter-Strike: Source dedicated server (srcds, Steam app 232330)

- Image: `cm2network/steamcmd@sha256:6420fb40313fc00ee0d7fe1ae02c4c32f2b085980f5795b7171022d3409e29fb`, memory cap 3g, rcon port bound to 127.0.0.1.
- Server: Version: 11003710 AppID: 232330
- Run: 2026-12-09 09:30 UTC, @kldzj/rcon at ec9bad6, Node v24.22.2.
- Connected with `protocol: 'source'`.

| Check | Result | Detail |
|---|---|---|
| login | pass | connect() resolved in 29 ms, state open [0.0 s] |
| wrong password gives auth | pass | connect() rejected: RconError auth: The server rejected the password; no password in the error, its stack or its cause [0.0 s] |
| raw: does the server answer the empty marker packet? | info | answered; in one write: id 11 type 0 13 B "rcon-marker \n" \| id 12 type 0 0 B "" \| id 12 type 0 4 B "\u0000\u0001\u0000\u0000"; in two writes: id 11 type 0 13 B "rcon-marker \n" \| id 12 type 0 0 B "" \| id 12 type 0 4 B "\u0000\u0001\u0000\u0000" [3.4 s] |
| raw: commands that print nothing, each followed by the empty marker packet: every packet, by id | info | the command's own id came first for 10 of 10 quiet commands; "sv_gravity 800" (ids 61, 62) in one write: id 61 type 0 0 B "" \| id 62 type 0 0 B "" \| id 62 type 0 4 B "\u0000\u0001\u0000\u0000"; "alias rcontest \"\"" (ids 63, 64) in one write: id 63 type 0 0 B "" \| id 64 type 0 0 B "" \| id 64 type 0 4 B "\u0000\u0001\u0000\u0000"; "sv_rcon_banpenalty 0" (ids 65, 66) in one write: id 65 type 0 0 B "" \| id 66 type 0 0 B "" \| id 66 type 0 4 B "\u0000\u0001\u0000\u0000"; "wait" (ids 67, 68) in one write: id 67 type 0 0 B "" \| id 68 type 0 0 B "" \| id 68 type 0 4 B "\u0000\u0001\u0000\u0000"; burst in one write ("sv_gravity 800" 69, 70; "status" 71, 72; "alias rcontest \"\"" 73, 74): id 69 type 0 0 B "" \| id 70 type 0 0 B "" \| id 71 type 0 294 B "hostname: Counter-Strike" \| id 72 type 0 0 B "" \| id 73 type 0 0 B "" \| id 74 type 0 0 B "" \| id 70 type 0 4 B "\u0000\u0001\u0000\u0000" \| id 72 type 0 4 B "\u0000\u0001\u0000\u0000" \| id 74 type 0 4 B "\u0000\u0001\u0000\u0000"; "sv_gravity 800" (ids 75, 76) in two writes: id 75 type 0 0 B "" \| id 76 type 0 0 B "" \| id 76 type 0 4 B "\u0000\u0001\u0000\u0000"; "alias rcontest \"\"" (ids 77, 78) in two writes: id 77 type 0 0 B "" \| id 78 type 0 0 B "" \| id 78 type 0 4 B "\u0000\u0001\u0000\u0000"; "sv_rcon_banpenalty 0" (ids 79, 80) in two writes: id 79 type 0 0 B "" \| id 80 type 0 0 B "" \| id 80 type 0 4 B "\u0000\u0001\u0000\u0000"; "wait" (ids 81, 82) in two writes: id 81 type 0 0 B "" \| id 82 type 0 0 B "" \| id 82 type 0 4 B "\u0000\u0001\u0000\u0000" [15.1 s] |
| how echo prints | info | "rcon-calibrate \n" [0.0 s] |
| the server's version | info | Build Label:          11003710   # Uniquely identifies each build / Network PatchVersion: 11003710   # Determines client and server compatibility / Protocol version:           24   # High level network protocol version / Server version:       11003710 / Server AppID:           232330 [0.0 s] |
| a reply over 10 KB: cvarlist | pass | 173012 bytes ending with "1475 total convars/concommands", the same twice [0.0 s] |
| a command that prints nothing | pass | replied "" [0.0 s] |
| burst of 20 concurrent commands (cvarlist and echo) | pass | 20 commands sent at once, each got its own reply (692280 bytes in all) in 0.0 s [0.0 s] |
| raw: the packets of a long reply | info | 43 packets of 4067/4089/3957/3984/4048/4070/3967/3975/4014/4054/4024/4077/4016/4093/3988/4042/3973/4066/4005/4059/4074/4043/4075/4010/4071/4036/4085/4058/4063/3958/4030/4008/3493 B; then 0 B , 4 B 00010000 [1.6 s] |
| restart: disconnect, then reconnect | pass | disconnect (closed) at 0.0 s, stopped at 0.3 s, started at 0.4 s, reconnect at 7.1 s; a command after it got its own reply [7.2 s] |
<!-- end css -->

<!-- begin hlds -->
### hlds: Counter-Strike 1.6 on Valve's HLDS (Steam app 90)

- Image: `cm2network/steamcmd@sha256:6420fb40313fc00ee0d7fe1ae02c4c32f2b085980f5795b7171022d3409e29fb`, memory cap 2g, rcon port bound to 127.0.0.1.
- Server: Protocol version 48; Exe version 1.1.2.7/Stdio; Exe build: 01:34:04 Oct  8 2024 (10211)
- Run: 2026-12-08 17:06 UTC, @kldzj/rcon at 20e8eb5, Node v24.22.2.
- Connected with `game: 'cs16'`.

| Check | Result | Detail |
|---|---|---|
| login | pass | connect() resolved in 25 ms, state open [0.0 s] |
| wrong password gives auth | pass | connect() rejected: RconError auth: The server rejected the password; no password in the error, its stack or its cause [0.0 s] |
| the server's query limit and rcon ban cvars | info | max_queries_sec: "\"max_queries_sec\" is \"3.0\""; max_queries_window: "\"max_queries_window\" is \"60\""; max_queries_sec_global: "\"max_queries_sec_global\" is \"30\""; sv_rcon_maxfailures: "\"sv_rcon_maxfailures\" is \"10\""; sv_rcon_minfailures: "\"sv_rcon_minfailures\" is \"5\""; sv_rcon_minfailuretime: "\"sv_rcon_minfailuretime\" is \"30\""; sv_rcon_banpenalty: "\"sv_rcon_banpenalty\" is \"0\""; version: "Protocol version 48 / Exe version 1.1.2.7/Stdio (cstrike) / Exe build: 01:34:04 Oct  8 2024 (10211)" [0.1 s] |
| cvarlist | pass | 7102 bytes with "233 Total CVars", the same twice, leaving out the seconds left on the map (mp_timeleft*) [0.0 s] |
| a reply over 10 KB: `alias`, the list of 28 aliases of 380 characters each | pass | 11364 bytes holding every alias and its value, the same twice [0.3 s] |
| burst of 20 concurrent commands (the alias list, cvarlist and echo) | pass | 20 commands sent at once, each got its own reply (74038 bytes in all) in 0.2 s [0.2 s] |
| raw: a command that prints nothing still gets an answer packet | info | 1 datagram(s): 7 B oob "l\u0000\u0000" [1.5 s] |
| raw: the datagrams of the long replies (cvarlist, the alias list) | info | cvarlist: 7 datagrams, 2 of them split fragments (goldsrc header; payloads 1391/10 B); the longest is 1400 B (within 1,400); alias: 10 datagrams, 0 of them split fragments; the longest is 1246 B (within 1,400); put together, each is the library's reply [3.0 s] |
| raw: what a wrong challenge gets | info | 21 B oob "9Bad challenge.\n\u0000" [1.5 s] |
| raw: get a challenge to use after the restart | info | kept [1.5 s] |
| restart while idle: the next command still works, without a disconnect | pass | the command after the restart got its own reply; no disconnect or reconnect [5.4 s] |
| raw: what the challenge from before the restart gets | info | 21 B oob "9Bad challenge.\n\u0000" [1.5 s] |
| pacing: 120 commands at once (240 packets) queue under the 180-per-minute budget, none lost | pass | all 120 got their own reply in 62.3 s (the budget makes the last ~30 wait a window) [127.4 s] |
| raw: the server's per-address limit, 200 challenge requests at 8 a second after a quiet minute | info | 180 of 200 answered [93.2 s] |
| restart: disconnect, then reconnect | pass | stopped at 0.4 s, disconnect (refused) at 0.4 s, started at 0.6 s, reconnect at 1.3 s; a command after it got its own reply [1.4 s] |
<!-- end hlds -->

<!-- begin rehlds -->
### rehlds: Counter-Strike 1.6 on HLDS (Steam app 90, branch steam_legacy) with the engine of ReHLDS 3.15.0.896

- Image: `cm2network/steamcmd@sha256:6420fb40313fc00ee0d7fe1ae02c4c32f2b085980f5795b7171022d3409e29fb`, memory cap 2g, rcon port bound to 127.0.0.1.
- Server: Protocol version 48; Exe version 1.1.2.7/Stdio; Exe build: 13:37:29 May 18 2026 (4419)
- Run: 2026-12-08 17:12 UTC, @kldzj/rcon at 20e8eb5, Node v24.22.2.
- Connected with `game: 'cs16'`.

| Check | Result | Detail |
|---|---|---|
| login | pass | connect() resolved in 16 ms, state open [0.0 s] |
| wrong password gives auth | pass | connect() rejected: RconError auth: The server rejected the password; no password in the error, its stack or its cause [0.0 s] |
| the server's query limit and rcon ban cvars | info | max_queries_sec: "\"max_queries_sec\" is \"3.0\""; max_queries_window: "\"max_queries_window\" is \"60\""; max_queries_sec_global: "\"max_queries_sec_global\" is \"30\""; sv_rcon_maxfailures: "\"sv_rcon_maxfailures\" is \"10\""; sv_rcon_minfailures: "\"sv_rcon_minfailures\" is \"5\""; sv_rcon_minfailuretime: "\"sv_rcon_minfailuretime\" is \"30\""; sv_rcon_banpenalty: "\"sv_rcon_banpenalty\" is \"0\""; version: "Protocol version 48 / Exe version 1.1.2.7/Stdio (cstrike) / ReHLDS version: 3.15.0.896-dev / Build date: 13:37:29 May 18 2026 (4419)" [0.1 s] |
| cvarlist | pass | 13654 bytes with "270 Total CVars", the same twice, leaving out the seconds left on the map (mp_timeleft*) [0.0 s] |
| a reply over 10 KB: `alias`, the list of 28 aliases of 380 characters each | pass | 11336 bytes holding every alias and its value, the same twice [0.3 s] |
| burst of 20 concurrent commands (the alias list, cvarlist and echo) | pass | 20 commands sent at once, each got its own reply (100134 bytes in all) in 0.2 s [0.2 s] |
| raw: a command that prints nothing still gets an answer packet | info | 1 datagram(s): 7 B oob "l\u0000\u0000" [1.5 s] |
| raw: the datagrams of the long replies (cvarlist, the alias list) | info | cvarlist: 11 datagrams, 2 of them split fragments (goldsrc header; payloads 1391/14 B); the longest is 1400 B (within 1,400); alias: 10 datagrams, 0 of them split fragments; the longest is 1243 B (within 1,400); put together, each is the library's reply [3.0 s] |
| raw: what a wrong challenge gets | info | 37 B oob "9No challenge for your address.\n\u0000" [1.5 s] |
| raw: get a challenge to use after the restart | info | kept [1.5 s] |
| restart while idle: the next command still works, without a disconnect | pass | the command after the restart got its own reply; no disconnect or reconnect [5.4 s] |
| raw: what the challenge from before the restart gets | info | 37 B oob "9No challenge for your address.\n\u0000" [1.5 s] |
| pacing: 120 commands at once (240 packets) queue under the 180-per-minute budget, none lost | pass | all 120 got their own reply in 62.3 s (the budget makes the last ~30 wait a window) [127.4 s] |
| raw: the server's per-address limit, 200 challenge requests at 8 a second after a quiet minute | info | 180 of 200 answered [93.2 s] |
| restart: disconnect, then reconnect | pass | stopped at 0.3 s, disconnect (refused) at 0.3 s, started at 0.5 s, reconnect at 1.4 s; a command after it got its own reply [1.5 s] |
<!-- end rehlds -->

<!-- begin openarena -->
### openarena: OpenArena 0.8.8 (engine build 2016-04-23, 2d555ac)

- Image: `sago007/openarena@sha256:8a9c39caa1027a156e7038e380c983d5e94aea10a13257be939af510063b5aab`, memory cap 1g, rcon port bound to 127.0.0.1.
- Server: ioq3+oa 1.36+0.8.8_GIT_2d555ac-2016-04-23 linux-x86_64 May  8 2016
- Run: 2026-12-08 21:27 UTC, @kldzj/rcon at e8a7cfa+changes, Node v24.22.2.
- Connected with `game: 'openarena'`.

| Check | Result | Detail |
|---|---|---|
| login | pass | connect() resolved in 5 ms, state open [0.0 s] |
| wrong password gives auth | pass | connect() rejected: RconError auth: The server rejected the password; no password in the error, its stack or its cause [0.0 s] |
| raw: does a command that prints nothing still get a packet? | info | set rcon_verify 1: 1 packet(s) "print\n"; seta rcon_verify2 2: 1 packet(s) "print\n"; wait: 1 packet(s) "print\n" [6.0 s] |
| raw: the server's rate limit, 20 getinfo at once | info | 10 of 20 answered [1.5 s] |
| echo (the default): burst of 20 concurrent commands, paced, none lost | pass | 20 commands sent at once, each got its own reply (270 bytes in all) in 32.1 s [32.1 s] |
| cvarlist | pass | 8886 bytes ending with "279 total cvars / 279 cvar indexes" [2.0 s] |
| a reply over 10 KB: `fdir *.wav`, the game's sound files | pass | 15098 bytes, 496 files as its count says, the same twice [5.0 s] |
| raw: the packets of `fdir *.wav` | info | 16 packets, the longest 1016 B; put together, the library's reply [2.0 s] |
| a command that prints nothing | pass | replied ""; the next command got its own reply [0.0 s] |
| a slow command that prints over 1 KB with pauses (map oasago2), then the next command | pass | map replied 2613 bytes; the next command got exactly its own reply [0.1 s] |
| raw: the packets of map oasago2, with the time between them | info | 3 packets of 1014/1005/624 B; gaps 0/0/18 ms; 2613 bytes of text [4.1 s] |
| replyEnd: 'quiet': burst of 15 concurrent commands, paced, none lost | pass | 15 commands sent at once, each got its own reply (200 bytes in all) in 7.3 s [7.3 s] |
| replyEnd: 'quiet': the slow map command | info | map replied 2613 bytes (echo mode: 2613); the next command got exactly its own reply [2.0 s] |
| restart while idle: the next command still works, without a disconnect | pass | the command after the restart got its own reply; no disconnect or reconnect [5.7 s] |
| restart: disconnect, then reconnect | pass | stopped at 0.4 s, disconnect (refused) at 0.4 s, started at 0.8 s, reconnect at 1.4 s; a command after it got its own reply [1.4 s] |
<!-- end openarena -->

<!-- begin sven-coop -->
### sven-coop: Sven Co-op dedicated server (Laclede's LAN image)

- Image: `lacledeslan/gamesvr-svencoop@sha256:232622459fab1991a5ff755327f20af229630267fe6ec74152d8f3ad3f0518c0`, memory cap 2g, rcon port bound to 127.0.0.1.
- Server: Protocol version 48; Engine version 5.0.1.8 (svencoop); Engine build: 19:37:07 Dec  5 2024 (10269)
- Run: 2026-12-08 16:59 UTC, @kldzj/rcon at 20e8eb5, Node v24.22.2.
- Connected with `game: 'sven-coop'`.

| Check | Result | Detail |
|---|---|---|
| login | pass | connect() resolved in 19 ms, state open [0.0 s] |
| wrong password gives auth | pass | connect() rejected: RconError auth: The server rejected the password; no password in the error, its stack or its cause [0.0 s] |
| the server's query limit and rcon ban cvars | info | max_queries_sec: "\"max_queries_sec\" is \"3.0\""; max_queries_window: "\"max_queries_window\" is \"60\""; max_queries_sec_global: "\"max_queries_sec_global\" is \"30\""; sv_rcon_maxfailures: "\"sv_rcon_maxfailures\" is \"10\""; sv_rcon_minfailures: "\"sv_rcon_minfailures\" is \"5\""; sv_rcon_minfailuretime: "\"sv_rcon_minfailuretime\" is \"30\""; sv_rcon_banpenalty: "\"sv_rcon_banpenalty\" is \"0\""; version: "Protocol version 48 / Engine version 5.0.1.8 (svencoop) / Engine build: 19:37:07 Dec  5 2024 (10269)" [0.1 s] |
| cvarlist | pass | 22403 bytes with "405 Total CVars", the same twice, leaving out the seconds left on the map (mp_timeleft*) [0.0 s] |
| a reply over 10 KB: `alias`, the list of 28 aliases of 380 characters each | pass | 11518 bytes holding every alias and its value, the same twice [0.3 s] |
| burst of 20 concurrent commands (the alias list, cvarlist and echo) | pass | 20 commands sent at once, each got its own reply (135858 bytes in all) in 0.2 s [0.2 s] |
| raw: a command that prints nothing still gets an answer packet | info | 1 datagram(s): 7 B oob "l\u0000\u0000" [1.5 s] |
| raw: the datagrams of the long replies (cvarlist, the alias list) | info | cvarlist: 18 datagrams, 2 of them split fragments (sven header; payloads 1390/13 B); the longest is 1400 B (within 1,400); alias: 10 datagrams, 0 of them split fragments; the longest is 1246 B (within 1,400); put together, each is the library's reply [3.0 s] |
| raw: what a wrong challenge gets | info | 21 B oob "9Bad challenge.\n\u0000" [1.5 s] |
| raw: get a challenge to use after the restart | info | kept [1.5 s] |
| restart while idle: the next command still works, without a disconnect | pass | the command after the restart got its own reply; no disconnect or reconnect [5.4 s] |
| raw: what the challenge from before the restart gets | info | 21 B oob "9Bad challenge.\n\u0000" [1.5 s] |
| pacing: 120 commands at once (240 packets) queue under the 180-per-minute budget, none lost | pass | all 120 got their own reply in 62.3 s (the budget makes the last ~30 wait a window) [127.4 s] |
| raw: the server's per-address limit, 200 challenge requests at 8 a second after a quiet minute | info | 180 of 200 answered [93.2 s] |
| restart: disconnect, then reconnect | pass | stopped at 0.3 s, disconnect (refused) at 0.3 s, started at 0.5 s, reconnect at 2.3 s; a command after it got its own reply [2.3 s] |
<!-- end sven-coop -->

<!-- begin rust -->
### rust: Rust dedicated server (Steam app 258550), WebRCON

- Image: `cm2network/steamcmd@sha256:6420fb40313fc00ee0d7fe1ae02c4c32f2b085980f5795b7171022d3409e29fb`, memory cap 10g, rcon port bound to 127.0.0.1.
- Server: Protocol: 2637.291.1; Engine Version: 6000.3.28x1-1
- Run: 2026-12-08 18:56 UTC, @kldzj/rcon at abdebdd+changes, Node v24.22.2.
- Connected with `game: 'rust'`.

| Check | Result | Detail |
|---|---|---|
| login | pass | connect() resolved in 7 ms, state open [0.0 s] |
| wrong password gives refused | pass | connect() rejected: RconError refused: The server at 127.0.0.1:28016 closed the connection without answering the WebSocket handshake, as Rust does for a wrong password, past 5 connections in 5 seconds, and for 5 minutes after 5 wrong passwords; no password in the error, its stack or its cause [1.1 s] |
| raw: how a wrong password is turned down | info | the server sent no byte, and closed the connection 0 ms after connecting [1.1 s] |
| raw: the messages each command answers with | info | "server.save": 4 [text, text, text, (empty)]; "echo rcon-raw": 2 [text, (empty)]; "status": 1 [text]; "no.such.command": 0 []; "": 0 []; "rcon.web": 1 [text]; by Identifier in the order sent: true; others: none [3.2 s] |
| raw: does the server answer a WebSocket ping? | info | no pong within 3 s (got: opcode 1, opcode 1) [3.0 s] |
| raw: 8 connections right after one another, with the right password | info | accepted, accepted, accepted, accepted, accepted, closed, closed, closed, and 6 s later: accepted [12.0 s] |
| the server's version | info | Protocol: 2637.291.1 / Build Date: 12/04/2026 15:31:46 / Engine Version: 6000.3.28x1-1 / Changeset: 131657-f59316 / Branch: release [0.1 s] |
| a reply of several messages: server.save | pass | 3 lines, the last "Saving complete": "Invalidate Network Cache took 0.00 seconds\nSaved 1,047 ents, cache(0.01), write(0.00), disk(0.01), navmesh(0.00).\nSaving" [0.1 s] |
| a command Rust doesn't know, and an empty one, reply '' at once | pass | both replied '' in 184 ms [0.2 s] |
| a reply in UTF-8 beyond Latin-1 | pass | echo answered "grüße 🦀 ✓ ünïcödé" [0.1 s] |
| a reply over 100 KB: find . | pass | 287001 bytes in 2443 lines; the same twice but for 2 line(s) whose numbers changed [0.4 s] |
| burst of 64 concurrent commands (find ., server.save, echo) | pass | 64 commands sent at once, each got its own reply (1149240 bytes in all) in 0.7 s [0.7 s] |
| what the server says on its own arrives as a message event: say | pass | reply ""; a message event of type Chat: "{\n  \"Channel\": 2,\n  \"Message\": \"rcon-say-1\",\n  \"UserId\": \"0\",\n  \"Username\": \"SER" [0.1 s] |
| idle for 70 s, then a command still works | pass | the connection stayed open; the command got its reply [70.1 s] |
| messages the server sent on its own during the checks | info | 5: 1 Chat, 1 Error, 3 Warning [0.0 s] |
| restart: disconnect, then reconnect | pass | disconnect (closed) at 7.2 s, stopped at 7.9 s, started at 8.2 s, reconnect at 20.8 s; a command after it got its own reply [260.6 s] |
<!-- end rust -->

<!-- begin urban-terror -->
### urban-terror: Urban Terror 4.3.4 dedicated server

- Image: `tomdesinto/urbanterror@sha256:49e00eb3edb342fd145bcd7b30a8084051271dc670e978858e66d517cf7c8955`, memory cap 1g, rcon port bound to 127.0.0.1.
- Server: ioQ3 1.35 u
- Run: 2026-12-08 19:25 UTC, @kldzj/rcon at 8e6afa6+changes, Node v24.22.2.
- Connected with `game: 'urban-terror'`.

| Check | Result | Detail |
|---|---|---|
| login | pass | connect() resolved in 296 ms, state open [0.3 s] |
| wrong password gives auth | pass | connect() rejected: RconError auth: The server rejected the password; no password in the error, its stack or its cause [0.3 s] |
| raw: does a command that prints nothing still get a packet? | info | set rcon_verify 1: 0 packet(s) ; seta rcon_verify2 2: 1 packet(s) "print\n"; wait: 1 packet(s) "print\n" [6.0 s] |
| raw: the server's rate limit, 20 getinfo at once | info | 20 of 20 answered [1.5 s] |
| echo (the default): burst of 20 concurrent commands, paced, none lost | pass | 20 commands sent at once, each got its own reply (290 bytes in all) in 11.3 s [11.3 s] |
| cvarlist | pass | 11814 bytes ending with "403 total cvars / 403 cvar indexes" [0.6 s] |
| a reply over 10 KB: `fdir *.wav`, the game's sound files | pass | 25870 bytes, 867 files as its count says, the same twice [3.9 s] |
| raw: the packets of `fdir *.wav` | info | 27 packets, the longest 1016 B; put together, the library's reply [2.0 s] |
| a command that prints nothing | pass | replied ""; the next command got its own reply [0.8 s] |
| a slow command that prints over 1 KB with pauses (map ut4_casa), then the next command | pass | map replied 2938 bytes; the next command got exactly its own reply [1.9 s] |
| raw: the packets of map ut4_casa, with the time between them | info | 3 packets of 966/1014/988 B; gaps 0/929/80 ms; 2938 bytes of text [5.1 s] |
| replyEnd: 'quiet': burst of 15 concurrent commands, paced, none lost | pass | 15 commands sent at once, each got its own reply (215 bytes in all) in 4.4 s [4.4 s] |
| replyEnd: 'quiet': the slow map command | info | map replied 956 bytes (echo mode: 2938); the next command got "/home/urt/UrbanTerror43/q3ut4/zUrT43_010.pk3 (1423 files)\n/home/urt/UrbanTerror43/q3ut4/zUrT43_009.pk3 (476 files)\n/home/urt/UrbanTerror43/q3ut4/zUrT43_008.pk3 " [1.3 s] |
| restart while idle: the next command still works, without a disconnect | pass | the command after the restart got its own reply; no disconnect or reconnect [5.7 s] |
| restart: disconnect, then reconnect | pass | stopped at 0.3 s, disconnect (refused) at 0.8 s, started at 1.0 s, reconnect at 2.4 s; a command after it got its own reply [3.2 s] |
<!-- end urban-terror -->

<!-- begin et-legacy -->
### et-legacy: ET: Legacy 2.86.2 dedicated server, with Wolfenstein: Enemy Territory's game data

- Image: `etlegacy/server@sha256:89b68619e9c1f92cf56e60a4f47f9e2503dcccc79b075b0bd4b2bf530234afe3`, memory cap 1g, rcon port bound to 127.0.0.1.
- Server: ET Legacy v2.86.2 linux-x86_64 Oct 11 2026
- Run: 2026-12-08 19:38 UTC, @kldzj/rcon at ff13da5+changes, Node v24.22.2.
- Connected with `game: 'et-legacy'`.

| Check | Result | Detail |
|---|---|---|
| login | pass | connect() resolved in 7 ms, state open [0.0 s] |
| wrong password gives auth | pass | connect() rejected: RconError auth: The server rejected the password; no password in the error, its stack or its cause [0.0 s] |
| raw: does a command that prints nothing still get a packet? | info | set rcon_verify 1: 1 packet(s) "print\n"; seta rcon_verify2 2: 1 packet(s) "print\n"; wait: 1 packet(s) "print\n" [6.0 s] |
| raw: the server's rate limit, 20 getinfo at once | info | 10 of 20 answered [1.5 s] |
| echo (the default): burst of 20 concurrent commands, paced, none lost | pass | 20 commands sent at once, each got its own reply (270 bytes in all) in 32.1 s [32.1 s] |
| cvarlist | pass | 27119 bytes ending with "414 total cvars, 414 selected cvars / 414 cvar indexes" [2.0 s] |
| a reply over 10 KB: `fdir *.wav`, the game's sound files | pass | 38690 bytes, 1162 files as its count says, the same twice [5.1 s] |
| raw: the packets of `fdir *.wav` | info | 176 packets, the longest 249 B; put together, the library's reply [2.0 s] |
| a command that prints nothing | pass | replied ""; the next command got its own reply [0.0 s] |
| a slow command that prints over 1 KB with pauses (map goldrush), then the next command | pass | map replied 2380 bytes; the next command got exactly its own reply [0.2 s] |
| raw: the packets of map goldrush, with the time between them | info | 11 packets of 224/243/234/190/243/229/243/217/185/209/240 B; gaps 0/33/0/54/0/5/41/11/0/32/19 ms; 2347 bytes of text [4.2 s] |
| replyEnd: 'quiet': burst of 15 concurrent commands, paced, none lost | pass | 15 commands sent at once, each got its own reply (200 bytes in all) in 7.3 s [7.3 s] |
| replyEnd: 'quiet': the slow map command | info | map replied 2347 bytes (echo mode: 2380); the next command got exactly its own reply [2.0 s] |
| restart while idle: the next command still works, without a disconnect | pass | the command after the restart got its own reply; no disconnect or reconnect [5.4 s] |
| restart: disconnect, then reconnect | pass | stopped at 0.2 s, disconnect (refused) at 0.2 s, started at 0.4 s, reconnect at 1.2 s; a command after it got its own reply [1.2 s] |
<!-- end et-legacy -->

<!-- begin arma-reforger -->
### arma-reforger: Arma Reforger dedicated server (Steam app 1874900), BattlEye's own RCon

- Image: `cm2network/steamcmd@sha256:6420fb40313fc00ee0d7fe1ae02c4c32f2b085980f5795b7171022d3409e29fb`, memory cap 6g, rcon port bound to 127.0.0.1.
- Server: version 1.9.0.42
- Run: 2026-12-08 20:18 UTC, @kldzj/rcon at 51300d6+changes, Node v24.22.2.
- Connected with `game: 'arma-reforger'`.

| Check | Result | Detail |
|---|---|---|
| login | pass | connect() resolved in 33 ms, state open [0.0 s] |
| wrong password gives auth | pass | connect() rejected: RconError auth: The server rejected the password; no password in the error, its stack or its cause [0.0 s] |
| raw: the login's answers, and the CRC's byte order | info | right password: 00 01; wrong: 00 00; CRC: LE; then: type 2 "RCon admin #2 (172.16.0.1:38774) logged in" [1.1 s] |
| raw: a command before logging in | info | no answer within 2 s [2.0 s] |
| raw: the longest login and command the server answers | info | a wrong password of 32 bytes: 00 00; a wrong password of 33 bytes: no answer; a wrong password of 2040 bytes: no answer; a command of 1391 bytes: answered; a command of 1392 bytes: no answer; a command of 60000 bytes: no answer [6.1 s] |
| raw: which sequence numbers the server runs and answers | info | [0 ran, 2 did not run, 3 did not run] answered [0]; [0 ran, 1 ran, 0 did not run] answered [0,1]; [0 ran, 0 ran, 1 ran] answered [0,0,1]; [5 did not run, 6 did not run] answered []; [255 ran, 0 ran] answered [255,0]; [1 did not run, 0 ran] answered [0]; [0 ran, 2 (empty), 1 (empty), 2 ran] answered [0,1,2] [12.7 s] |
| raw: a message nobody acknowledges | info | message 0 came 5 time(s), at 0/2001/4000/6000/8001 ms; then a keep-alive got no answer: logged out [14.1 s] |
| the server's version | info | BattlEye 1.220 [0.0 s] |
| a reply in several parts: bans, after 40 addBan | pass | 8664 bytes, every ban in it [1.6 s] |
| raw: the parts of the bans reply | info | 9 parts of 1036/1036/1036/1036/1036/1036/1036/1036/484 B (header `00 count index` each); put together, the library's reply [1.8 s] |
| a message in UTF-8 beyond Latin-1: say -1 | pass | reply ""; message event "RCon admin #0: (Global) rcon-grüße-🦀" [0.1 s] |
| burst of 20 concurrent commands (bans, players, version) | pass | 20 commands sent at once, each got its own reply (44045 bytes in all) in 2.0 s [2.0 s] |
| a command lost on the way, then the next ones (a relay loses it) | pass | the lost one failed with timeout; the next two got their own replies, on the same session [3.1 s] |
| a keep-alive lost on the way (a relay loses it) | pass | its retry got the answer; 4 s later a command got its reply, on the same session [4.1 s] |
| a command of 1,391 bytes gets its answer; a longer one is refused before sending | pass | replied ""; then A BattlEye RCon command can be at most 1391 bytes: BattlEye drops a packet over 1400 bytes unanswered; the connection stayed open [0.0 s] |
| a password over 32 bytes is refused before sending | pass | A BattlEye RCon password can be at most 32 bytes: BattlEye answers no login with a longer one, and keeps only the first 32 bytes of its RConPassword [0.0 s] |
| what the server says on its own arrives as a message event: another admin logs in | info | 2 message event(s): "RCon admin #0: (Global) xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "RCon admin #4 (172.16.0.1:51798) logged in" [2.0 s] |
| idle for 60 s, past the 45 s the server allows, then a command still works | pass | the keep-alive held the login; the command replied "Players on server:\n[#] [IP Address]:[Por" [60.0 s] |
| messages the server sent on its own during the checks | info | 7: "RCon admin ## (#.#.#.#:#) logged in", "RCon admin ##: (Global) rcon-grüße-🦀", "RCon admin ##: (Global) xxxxxxxxxxxxxxxxxxxxxxxxxx" [0.0 s] |
| restart: disconnect, then reconnect | pass | stopped at 2.4 s, disconnect (refused) at 7.4 s, started at 7.6 s, reconnect at 24.1 s; a command after it got its own reply [24.1 s] |
<!-- end arma-reforger -->

<!-- begin arma-reforger-rcon-block -->
### arma-reforger-rcon-block: Arma Reforger dedicated server (Steam app 1874900), the rcon block of its config

- Image: `cm2network/steamcmd@sha256:6420fb40313fc00ee0d7fe1ae02c4c32f2b085980f5795b7171022d3409e29fb`, memory cap 6g, rcon port bound to 127.0.0.1.
- Server: version 1.9.0.42
- Run: 2026-12-08 20:23 UTC, @kldzj/rcon at 51300d6+changes, Node v24.22.2.
- Connected with `protocol: 'battleye'`.

| Check | Result | Detail |
|---|---|---|
| login | pass | connect() resolved in 9 ms, state open [0.0 s] |
| wrong password gives auth | pass | connect() rejected: RconError auth: The server rejected the password; no password in the error, its stack or its cause [0.0 s] |
| raw: the login's answers, and the CRC's byte order | info | right password: 00 01; wrong: 00 00; CRC: LE; then: type 2 "Logged In! Client ID: #1" [1.0 s] |
| raw: a command before logging in | info | no answer within 2 s [2.0 s] |
| raw: the longest login and command the server answers | info | a wrong password of 32 bytes: 00 00; a wrong password of 33 bytes: 00 00; a wrong password of 2040 bytes: 00 00; a command of 1391 bytes: answered; a command of 1392 bytes: answered; a command of 60000 bytes: answered; its echoes come in messages of 405/1024/403/406/1024/404/1024/38/1024/1024/36 B datagrams [3.0 s] |
| raw: which sequence numbers the server runs and answers | info | [0 ran, 2 did not run, 3 did not run] answered [0,2,3]; [0 ran, 1 ran, 0 did not run] answered [0,1,0]; [0 ran, 0 did not run, 1 ran] answered [0,0,1]; [5 did not run, 6 did not run] answered [5,6]; [255 did not run, 0 ran] answered [255,0]; [1 did not run, 0 ran] answered [1,0]; [0 ran, 2 (empty), 1 (empty), 2 ran] answered [0,2,1,2] [15.7 s] |
| raw: a message nobody acknowledges | info | message 0 came 1 time(s), at 0 ms; then a keep-alive got an answer [4.0 s] |
| a game command: #players, its output | info | send() replied ""; the output came as message events: "Logged In! Client ID: #1", "Processing Command: #players", "Players on server: [Player#] ; [Player UID] ; [Player Name]" [6.1 s] |
| a command in UTF-8 beyond Latin-1, echoed in a message | pass | message "unknown command 'rcon-grüße-🦀'" [0.1 s] |
| burst of 20 concurrent commands | pass | 20 commands sent at once, each got its own reply (0 bytes in all) in 0.3 s [0.3 s] |
| a command of 1,391 bytes gets its answer; a longer one is refused before sending | pass | replied ""; then A BattlEye RCon command can be at most 1391 bytes: BattlEye drops a packet over 1400 bytes unanswered; the connection stayed open [0.0 s] |
| a password over 32 bytes is refused before sending | pass | A BattlEye RCon password can be at most 32 bytes: BattlEye answers no login with a longer one, and keeps only the first 32 bytes of its RConPassword [0.0 s] |
| what the server says on its own arrives as a message event: another admin logs in | info | 8 message event(s): "Processing Command: rcon-burst-0", "unknown command 'rcon-burst-0'", "Processing Command: rcon-burst-1", "unknown command 'rcon-burst-1'", "Processing Command: rcon-burst-2", "unknown command 'rcon-burst-2'", "Processing Command: rcon-burst-3", "unknown command 'rcon-burst-3'" [2.0 s] |
| idle for 60 s, past the 45 s the server allows, then a command still works | pass | the keep-alive held the login; the command replied "" [60.0 s] |
| messages the server sent on its own during the checks | info | 37: "Logged In! Client ID: ##", "Processing Command: #players", "Players on server: [Player#] ; [Player UID] ; [Pla", "Processing Command: rcon-grüße-🦀", "unknown command 'rcon-grüße-🦀'", "Processing Command: rcon-burst-#", "unknown command 'rcon-burst-#'" [0.0 s] |
| restart: disconnect, then reconnect | pass | stopped at 2.3 s, disconnect (refused) at 7.3 s, started at 7.5 s, reconnect at 25.2 s; a command after it got its own reply [25.2 s] |
<!-- end arma-reforger-rcon-block -->

<!-- begin project-zomboid -->
### project-zomboid: Project Zomboid dedicated server (Steam app 380870)

- Image: `cm2network/steamcmd@sha256:6420fb40313fc00ee0d7fe1ae02c4c32f2b085980f5795b7171022d3409e29fb`, memory cap 4g, rcon port bound to 127.0.0.1.
- Server: version=42.22.2 3d39148846 integ; version=42.22.2 3d39148846
- Run: 2026-12-08 20:27 UTC, @kldzj/rcon at 92ccef5+changes, Node v24.22.2.
- Connected with `game: 'project-zomboid'`.

| Check | Result | Detail |
|---|---|---|
| login | pass | connect() resolved in 5 ms, state open [0.0 s] |
| wrong password gives auth | pass | connect() rejected: RconError auth: The server rejected the password; no password in the error, its stack or its cause [0.0 s] |
| raw: does the server answer the empty marker packet? | info | answered; in one write: id 11 type 0 24 B "Players connected (0): \n" \| id 12 type 0 0 B "" \| id 12 type 0 0 B ""; in two writes: id 11 type 0 24 B "Players connected (0): \n" \| id 12 type 0 0 B "" \| id 12 type 0 0 B "" [3.4 s] |
| raw: what a command, an unknown one and an empty one get, each with its own id | info | id 21 type 0 24 B "Players connected (0): \n" \| id 22 type 0 31 B "Unknown command no.such.command" \| id 23 type 0 16 B "Unknown command " [2.7 s] |
| a short command: players | pass | 24 bytes: "Players connected (0): \n" [0.1 s] |
| a long reply: help | pass | 5866 bytes, the same twice; it ends "dgen recheck', '/worldgen stop', and '/worldgen status'. Use" [0.2 s] |
| a broadcast in UTF-8 beyond Latin-1 | info | replied "Message sent." [0.1 s] |
| an unknown command | info | replied "Unknown command no.such.command" [0.1 s] |
| burst of 20 concurrent commands (players and help) | pass | 20 commands sent at once, each got its own reply (29690 bytes in all) in 2.0 s [2.0 s] |
| restart: disconnect, then reconnect | pass | disconnect (closed) at 0.2 s, stopped at 0.6 s, started at 0.8 s, reconnect at 33.8 s; a command after it got its own reply [33.9 s] |
<!-- end project-zomboid -->

<!-- begin palworld -->
### palworld: Palworld dedicated server (Steam app 2394010)

- Image: `cm2network/steamcmd@sha256:6420fb40313fc00ee0d7fe1ae02c4c32f2b085980f5795b7171022d3409e29fb`, memory cap 8g, rcon port bound to 127.0.0.1.
- Server: v1.0.5.102999
- Run: 2026-12-08 20:30 UTC, @kldzj/rcon at 92ccef5+changes, Node v24.22.2.
- Connected with `game: 'palworld'`.

| Check | Result | Detail |
|---|---|---|
| login | pass | connect() resolved in 13 ms, state open [0.0 s] |
| wrong password gives auth | pass | connect() rejected: RconError auth: The server rejected the password; no password in the error, its stack or its cause [0.0 s] |
| raw: does the server answer the empty marker packet? | info | NOT answered; in one write: id 0 type 0 61 B "Welcome to Pal Server[v1"; in two writes: id 0 type 0 61 B "Welcome to Pal Server[v1" [3.3 s] |
| raw: what a command, an unknown one and an empty one get, each with its own id | info | id 0 type 0 61 B "Welcome to Pal Server[v1.0.5.102999] Def" \| id 0 type 0 16 B "Unknown command\n" [2.6 s] |
| a short command: Info | fail | RconError timeout: No reply within 30000 ms [30.0 s] |
| a broadcast in UTF-8 beyond Latin-1 | fail | RconError timeout: No reply within 30000 ms [30.0 s] |
| an unknown command | fail | RconError closed: The connection dropped before the reply arrived [0.0 s] |
| burst of 20 concurrent commands (Info) | fail | Mismatch: 20 of 20 wrong: #0 "Info": RconError closed: The connection is closed; #1 "Info": RconError closed: The connection is closed; #2 "Info": RconError closed: The connection is closed; #3 "Info": RconError closed: The connection is closed [0.0 s] |
| restart: disconnect, then reconnect | fail | RconError timeout: No reply within 30000 ms; events: disconnect (closed) at 0.1 s, stopped at 0.4 s, started at 0.6 s, reconnect at 7.7 s [37.7 s] |
<!-- end palworld -->

<!-- begin cs2 -->
### cs2: Counter-Strike 2 dedicated server (Steam app 730)

- Image: `cm2network/steamcmd@sha256:6420fb40313fc00ee0d7fe1ae02c4c32f2b085980f5795b7171022d3409e29fb`, memory cap 6g, rcon port bound to 127.0.0.1.
- Server: PatchVersion=1.42.0.1; VersionDate=Dec 07 2026
- Run: 2026-12-08 21:22 UTC, @kldzj/rcon at f3e6252+changes, Node v24.22.2.
- Connected with `game: 'cs2'`.

| Check | Result | Detail |
|---|---|---|
| login | pass | connect() resolved in 33 ms, state open [0.0 s] |
| wrong password gives auth | pass | connect() rejected: RconError auth: The server rejected the password; no password in the error, its stack or its cause [0.0 s] |
| raw: does the server answer the empty marker packet? | info | answered; in one write: id 12 type 0 12 B "rcon-marker\n" \| id 12 type 0 4 B "\u0000\u0001\u0000\u0000"; in two writes: id 11 type 0 12 B "rcon-marker\n" \| id 12 type 0 4 B "\u0000\u0001\u0000\u0000" [3.4 s] |
| how echo prints | info | "rcon-calibrate\n" [0.1 s] |
| the server's version | info | version  : 1.42.0.1/14201 10955 insecure  public [0.1 s] |
| a reply over 10 KB: cvarlist | pass | 361350 bytes ending with "1941 total convars/concommands", the same twice [0.1 s] |
| a command that prints nothing | pass | replied "" [0.1 s] |
| burst of 20 concurrent commands (cvarlist and echo) | pass | 20 commands sent at once, each got its own reply (1445616 bytes in all) in 1.2 s [1.2 s] |
| raw: the packets of a long reply | info | 0 packets of  B; then 361350 B 63766172206c6973…, 4 B 00010000 [1.6 s] |
| raw: two commands in one write; two 5 ms apart; two 50 ms apart | info | one write (ids 61, 62): id 62 14 B "rcon-first-61\n" \| id 62 15 B "rcon-second-62\n"; 5 ms apart (ids 63, 64): id 64 14 B "rcon-first-63\n" \| id 64 15 B "rcon-second-64\n"; 50 ms apart (ids 65, 66): id 65 14 B "rcon-first-65\n" \| id 66 15 B "rcon-second-66\n" [1.7 s] |
| after another client disconnects, each command still gets its own reply (3 rounds) | pass | each round: an echo, a command that prints nothing, an echo: ["rcon-round-1\n","","rcon-after\n"]; ["rcon-round-2\n","","rcon-after\n"]; ["rcon-round-3\n","","rcon-after\n"] [0.8 s] |
| a command of 510 bytes runs; one of 511 is a RangeError, as CS2 runs none over 510 | pass | 510 bytes echoed back; 511: A command can be at most 510 bytes in the Source protocol's cs2 mode [0.0 s] |
| raw: commands of 511 and 1,014 bytes (each then a check that it ran), then one of 1,015 | info | 511 bytes: id 71 0 B "" \| id 72 17 B "sv_gravity = 800\n"; 1014 bytes: id 73 0 B "" \| id 74 17 B "sv_gravity = 800\n"; 1,015 bytes: closed [2.7 s] |
| restart: disconnect, then reconnect | pass | disconnect (closed) at 0.1 s, stopped at 0.3 s, started at 0.4 s, reconnect at 2.8 s; a command after it got its own reply [2.9 s] |
<!-- end cs2 -->
