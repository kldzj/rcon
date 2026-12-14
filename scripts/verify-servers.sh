#!/usr/bin/env bash
# Checks the packed @kldzj/rcon against real game servers in Docker, one server at a time. Manual check, not part of CI.
#
#   bash scripts/verify-servers.sh <server>...
#   bash scripts/verify-servers.sh --clean <server>...   deletes what KEEP=1 kept
#
# Servers: minecraft-vanilla, minecraft-paper, factorio, css (Counter-Strike: Source), cs2, hlds (Counter-Strike 1.6
# on Valve's HLDS), rehlds (the same with ReHLDS's engine), openarena, urban-terror, et-legacy, sven-coop, rust,
# project-zomboid, palworld, arma-reforger (BattlEye's own RCon), arma-reforger-rcon-block (the rcon block of its
# config).
#
# For each server, in turn: pull its image by digest (the Steam games are downloaded with steamcmd's anonymous login,
# in a container, into ~/.cache/claude-scratch/rcon-servers/), start it with a memory cap and its rcon port bound to
# 127.0.0.1 only, wait until rcon answers, and run scripts/verify-servers/run.mjs, which loads the package installed
# from its tarball by its own name. Then stop the server and delete its container, volumes, image and downloaded files,
# also when a check fails or the script is interrupted. run.mjs writes the server's section of
# scripts/verify-servers/FINDINGS.md.
#
# Environment: KEEP=1 keeps the image, the downloaded files and the servers' logs (in $SCRATCH/logs) for a re-run (the
# container is always deleted); delete them with --clean afterwards.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRATCH="${HOME}/.cache/claude-scratch/rcon-servers"
FINDINGS="$ROOT/scripts/verify-servers/FINDINGS.md"

# Node and the docker CLI run capped; each container gets its own cap below, as the daemon runs it outside this scope.
if [[ -z "${VERIFY_SERVERS_CAPPED:-}" ]] && command -v systemd-run >/dev/null 2>&1; then
  exec systemd-run --user --scope --quiet -p MemoryMax=4G -p MemorySwapMax=0 \
    env VERIFY_SERVERS_CAPPED=1 bash "${BASH_SOURCE[0]}" "$@"
fi

# Images, pinned by digest (the tag each was pulled as is in the comment).
MINECRAFT_IMAGE="itzg/minecraft-server@sha256:a24eddcd8030a3d1debf24ab0a569203838481abf77bcf8225c9ee4254b066b1" # stable, 2026.12.0 (Java 25)
FACTORIO_IMAGE="factoriotools/factorio@sha256:ddf3b123a191210be3a4c5a998c9462ec901de7c180ed5689af2e64f4e1cc77f" # 2.1.26
STEAMCMD_IMAGE="cm2network/steamcmd@sha256:6420fb40313fc00ee0d7fe1ae02c4c32f2b085980f5795b7171022d3409e29fb" # steam-bookworm
OPENARENA_IMAGE="sago007/openarena@sha256:8a9c39caa1027a156e7038e380c983d5e94aea10a13257be939af510063b5aab" # 1.0.8.8.3
SVENCOOP_IMAGE="lacledeslan/gamesvr-svencoop@sha256:232622459fab1991a5ff755327f20af229630267fe6ec74152d8f3ad3f0518c0" # latest, 2026-11-09
URBANTERROR_IMAGE="tomdesinto/urbanterror@sha256:49e00eb3edb342fd145bcd7b30a8084051271dc670e978858e66d517cf7c8955" # 4.3.4
ETLEGACY_IMAGE="etlegacy/server@sha256:89b68619e9c1f92cf56e60a4f47f9e2503dcccc79b075b0bd4b2bf530234afe3" # v2.86.2
MINECRAFT_VERSION=26.3
# Enemy Territory's game data, which the ET: Legacy image leaves out, from ET: Legacy's mirror, with the SHA-256 of the
# files as downloaded on 2026-12-08.
ETMAIN_URL="https://mirror.etlegacy.com/etmain"
ETMAIN_SHA256=(
  "712966b20e06523fe81419516500e499c86b2b4fec823856ddbd333fcb3d26e5  pak0.pk3"
  "5610fd749024405b4425a7ce6397e58187b941d22092ef11d4844b427df53e5d  pak1.pk3"
  "a48ab749a1a12ab4d9137286b1f23d642c29da59845b2bafc8f64e052cf06f3e  pak2.pk3"
)
# ReHLDS's release build, from github.com/rehlds/ReHLDS/releases, with the SHA-256 GitHub lists for it.
REHLDS_URL="https://github.com/rehlds/ReHLDS/releases/download/3.15.0.896/rehlds-bin-3.15.0.896.zip"
REHLDS_SHA256=997baeb7ef3842dab3e034d82dc651ebfe560c23b158adce660a6b97976b4e2b

# Each server gets a new random password; it never goes into the output.
PASSWORD=''
log() { printf '\n== %s\n' "$*"; }

# ---------------------------------------------------------------------------------------------------------------------
# Servers. Each sets: TITLE, IMAGE, MEMORY, PROFILE, GAME (the preset, or empty), PORT, PROTO, RUN_ARGS (docker run
# options), CMD (the command, or empty for the image's), VERSION_RE (finds the server's version in its log),
# READY_TIMEOUT (s), and optionally PREPARE (runs before the container is created) and FILES (downloads to delete).
# ---------------------------------------------------------------------------------------------------------------------

server_minecraft() { # flavor
  IMAGE="$MINECRAFT_IMAGE"
  MEMORY=3g
  PROFILE=minecraft
  GAME=minecraft
  PORT=25575
  PROTO=tcp
  RUN_ARGS=(-e EULA=TRUE -e "TYPE=$1" -e "VERSION=$MINECRAFT_VERSION" -e MEMORY=1536M -e ENABLE_RCON=true
    -e "RCON_PASSWORD=$PASSWORD" -e RCON_PORT=25575 -e ONLINE_MODE=FALSE -e LEVEL_TYPE=minecraft:flat
    -e GENERATE_STRUCTURES=false -e SPAWN_ANIMALS=false -e SPAWN_MONSTERS=false -e VIEW_DISTANCE=4)
  CMD=()
  READY_TIMEOUT=600
}
server_minecraft_vanilla() {
  TITLE="minecraft-vanilla: Minecraft Java $MINECRAFT_VERSION, vanilla"
  server_minecraft VANILLA
  VERSION_RE='Starting minecraft server version [^ ]+'
}
server_minecraft_paper() {
  TITLE="minecraft-paper: Minecraft Java $MINECRAFT_VERSION, Paper"
  server_minecraft PAPER
  VERSION_RE='(This server is running Paper version [^ ]+( [(][^)]*[)])?|Starting minecraft server version [^ ]+)'
}

server_factorio() {
  TITLE="factorio: Factorio headless server"
  IMAGE="$FACTORIO_IMAGE"
  MEMORY=3g
  PROFILE=factorio
  GAME=factorio
  PORT=27015
  PROTO=tcp
  RUN_ARGS=()
  CMD=()
  VERSION_RE='Factorio [0-9][^ ]* [(]build [0-9]+[^)]*[)]'
  READY_TIMEOUT=600
  AFTER_CREATE=factorio_password
}
factorio_password() { # the image reads the rcon password from config/rconpw, and makes up one if there is none
  local file="$SCRATCH/rconpw" status=0
  printf '%s' "$PASSWORD" > "$file" || return 1
  docker run --rm --memory=256m --memory-swap=256m --volumes-from "$CONTAINER" -v "$file:/in/rconpw:ro" \
    --entrypoint sh "$IMAGE" -c 'mkdir -p /factorio/config && cp /in/rconpw /factorio/config/rconpw && chmod 644 /factorio/config/rconpw' ||
    status=1
  rm -f "$file"
  return "$status"
}

steamcmd() { # dir, steamcmd arguments...: an anonymous login, in a container, into dir
  local dir=$1
  shift
  mkdir -p "$dir"
  docker run --rm --name rcon-verify-steamcmd --memory=2g --memory-swap=2g --user 1000:1000 -v "$dir:/game" \
    "$STEAMCMD_IMAGE" /home/steam/steamcmd/steamcmd.sh +force_install_dir /game +login anonymous "$@" +quit
}

steam_install() { # dir, the file that shows it's done, steamcmd arguments...: up to two attempts
  local dir=$1 done=$2
  shift 2
  local attempt
  for attempt in 1 2; do
    steamcmd "$dir" "$@" || true
    if [[ -e "$dir/$done" ]]; then return 0; fi
    echo "steamcmd attempt $attempt didn't install $done" >&2
  done
  return 1
}

server_css() {
  TITLE="css: Counter-Strike: Source dedicated server (srcds, Steam app 232330)"
  IMAGE="$STEAMCMD_IMAGE"
  MEMORY=3g
  PROFILE=srcds
  GAME=
  PORT=27015
  PROTO=tcp
  GAME_DIR="$SCRATCH/games/css"
  FILES=("$GAME_DIR")
  PREPARE=prepare_css
  RUN_ARGS=(--init --user 1000:1000 -v "$GAME_DIR:/game" -w /game)
  CMD=(./srcds_run -game cstrike -console -norestart -port 27015 +sv_lan 1 +maxplayers 2 +rcon_password "$PASSWORD"
    +map de_dust2)
  VERSION_RE='Version: [0-9]+ AppID: [0-9]+' # Breakpad's line; the checks ask the server for `version` too
  READY_TIMEOUT=300
}
# A fresh steamcmd's app_update of 232330 often fails with "Missing configuration", which ends the session; fetching
# and printing the app's info first, so steamcmd has it before app_update asks, made it work.
prepare_css() { steam_install "$GAME_DIR" srcds_run +app_info_update 1 +app_info_print 232330 +app_update 232330 validate; }

server_hlds() {
  TITLE="hlds: Counter-Strike 1.6 on Valve's HLDS (Steam app 90)"
  IMAGE="$STEAMCMD_IMAGE"
  MEMORY=2g
  PROFILE=goldsrc
  GAME=cs16
  PORT=27015
  PROTO=udp
  GAME_DIR="$SCRATCH/games/hlds"
  FILES=("$GAME_DIR")
  PREPARE=prepare_hlds
  RUN_ARGS=(--init --user 1000:1000 -v "$GAME_DIR:/game" -w /game -e LD_LIBRARY_PATH=/game)
  CMD=(./hlds_linux -game cstrike -port 27015 +sv_lan 1 +maxplayers 2 +rcon_password "$PASSWORD" +map de_dust2)
  VERSION_RE='(Exe version [^ ]+|Exe build: [^\r]*|Protocol version [0-9]+|ReHLDS version: [^\r]*)'
  READY_TIMEOUT=180
}
prepare_hlds() {
  # App 90 brings Half-Life's and Counter-Strike's content as depots shared with apps 70 and 10. Into an empty folder,
  # app_update (more than once: the first installs only the engine) put it all there; over a whole install, another
  # `app_update 90 validate` deleted that content again (no gfx.wad, no maps), so a whole install is left alone.
  # HLDS_BETA names a branch of app 90, such as steam_legacy; the install has to be of that branch.
  local content=(valve/gfx.wad cstrike/maps/de_dust2.bsp cstrike/dlls/cs.so) update=(+app_update 90)
  if [[ -n "$HLDS_BETA" ]]; then update+=(-beta "$HLDS_BETA"); fi
  update+=(validate)
  hlds_whole() {
    local file manifest="$GAME_DIR/steamapps/appmanifest_90.acf"
    for file in "${content[@]}"; do [[ -e "$GAME_DIR/$file" ]] || return 1; done
    if [[ -n "$HLDS_BETA" ]]; then
      grep -qE "\"BetaKey\"[[:space:]]+\"$HLDS_BETA\"" "$manifest"
    elif grep -q '"BetaKey"' "$manifest"; then
      return 1
    fi
  }
  if hlds_whole; then
    echo "HLDS${HLDS_BETA:+ ($HLDS_BETA)} is already installed in $GAME_DIR"
    return 0
  fi
  steam_install "$GAME_DIR" cstrike/maps/de_dust2.bsp +app_set_config 90 mod cstrike "${update[@]}" "${update[@]}" \
    "${update[@]}" || return 1
  hlds_whole || { echo "app 90 installed without its content, or not of its branch" >&2; return 1; }
}

server_rehlds() {
  server_hlds
  TITLE="rehlds: Counter-Strike 1.6 on HLDS (Steam app 90, branch steam_legacy) with the engine of ReHLDS 3.15.0.896"
  # ReHLDS's engine calls SteamGameServer_Init, which the libsteam_api.so of HLDS's current build (10211) no longer
  # exports ("undefined symbol: SteamGameServer_Init"); the steam_legacy branch, the build before it, still has it.
  HLDS_BETA=steam_legacy
  GAME_DIR="$SCRATCH/games/rehlds"
  FILES=("$GAME_DIR")
  RUN_ARGS=(--init --user 1000:1000 -v "$GAME_DIR:/game" -w /game -e LD_LIBRARY_PATH=/game)
  PREPARE=prepare_rehlds
}
prepare_rehlds() {
  # Runs where `set -e` doesn't reach (`if ! "$PREPARE"`), so each step that can fail stops it by hand: above all,
  # nothing is unpacked unless its checksum matched.
  prepare_hlds || return 1
  local zip="$GAME_DIR/rehlds.zip" unpacked="$GAME_DIR/rehlds-unpacked"
  curl -fsSL -o "$zip" "$REHLDS_URL" || return 1
  echo "$REHLDS_SHA256  $zip" | sha256sum -c - || return 1
  rm -rf "$unpacked"
  mkdir "$unpacked" || return 1
  bsdtar -xf "$zip" -C "$unpacked" || return 1
  cp -v "$unpacked"/bin/linux32/engine_i486.so "$GAME_DIR"/ || return 1
  rm -rf "$unpacked" "$zip"
}

server_openarena() {
  TITLE="openarena: OpenArena 0.8.8 (engine build 2016-04-23, 2d555ac)"
  IMAGE="$OPENARENA_IMAGE"
  MEMORY=1g
  PROFILE=quake3
  GAME=openarena
  PORT=27960
  PROTO=udp
  RUN_ARGS=(--init)
  # dedicated 1 keeps it off the master servers; the image's own start script would advertise it (dedicated 2).
  CMD=(/opt/openarena/oa_ded.x86_64 +set fs_homepath /data/openarena +set net_port 27960 +set dedicated 1
    +set rconpassword "$PASSWORD" +map oasago2)
  VERSION_RE='ioq3[^ ]* [^\r]*|OA [0-9.]+[^\r]*'
  READY_TIMEOUT=120
  export VERIFY_MAP=oasago2
}

server_urban_terror() {
  TITLE="urban-terror: Urban Terror 4.3.4 dedicated server"
  IMAGE="$URBANTERROR_IMAGE"
  MEMORY=1g
  PROFILE=quake3
  GAME=urban-terror
  PORT=27960
  PROTO=udp
  # The server itself, not the image's init system (which starts an SSH server too); dedicated 1 keeps it off the
  # master servers.
  RUN_ARGS=(--init --user urt -e HOME=/home/urt -w /home/urt/UrbanTerror43)
  CMD=(/home/urt/UrbanTerror43/Quake3-UrT-Ded.x86_64 +set fs_game q3ut4 +set fs_homepath /home/urt/home
    +set net_port 27960 +set dedicated 1 +set rconpassword "$PASSWORD" +set com_hunkmegs 128 +map ut4_abbey)
  VERSION_RE='ioq3[^ ]* [^\r]*|ioQ3 [^\r]*|Urban Terror[^\r]*'
  READY_TIMEOUT=120
  export VERIFY_MAP=ut4_casa VERIFY_ECHO_SPACE=1
}

server_et_legacy() {
  TITLE="et-legacy: ET: Legacy 2.86.2 dedicated server, with Wolfenstein: Enemy Territory's game data"
  IMAGE="$ETLEGACY_IMAGE"
  MEMORY=1g
  PROFILE=quake3
  GAME=et-legacy
  PORT=27960
  PROTO=udp
  GAME_DIR="$SCRATCH/games/etlegacy"
  FILES=("$GAME_DIR")
  PREPARE=prepare_etlegacy
  RUN_ARGS=(--init)
  local pak
  for pak in pak0 pak1 pak2; do RUN_ARGS+=(-v "$GAME_DIR/etmain/$pak.pk3:/legacy/server/etmain/$pak.pk3:ro"); done
  # The image's own config, with ioquake3's per-address limit on (sv_protect 1), but dedicated 1 to keep it off the
  # master servers.
  RUN_ARGS+=(--entrypoint ./etlded)
  CMD=(+set fs_homepath /legacy/homepath +exec etl_server.cfg +set dedicated 1 +set net_port 27960
    +set rconpassword "$PASSWORD" +map oasis)
  VERSION_RE='ET Legacy v[^ ]+[^\r]*|etlegacy v[^\r]*'
  READY_TIMEOUT=120
  export VERIFY_MAP=goldrush
}
prepare_etlegacy() {
  mkdir -p "$GAME_DIR/etmain" || return 1
  local line file
  for line in "${ETMAIN_SHA256[@]}"; do
    file=${line##* }
    if ! (cd "$GAME_DIR/etmain" && echo "$line" | sha256sum -c --quiet - 2>/dev/null); then
      curl -fsSL -o "$GAME_DIR/etmain/$file" "$ETMAIN_URL/$file" || return 1
      (cd "$GAME_DIR/etmain" && echo "$line" | sha256sum -c -) || return 1
    fi
  done
}

server_sven_coop() {
  TITLE="sven-coop: Sven Co-op dedicated server (Laclede's LAN image)"
  IMAGE="$SVENCOOP_IMAGE"
  MEMORY=2g
  PROFILE=goldsrc
  GAME=sven-coop
  PORT=27015
  PROTO=udp
  RUN_ARGS=(--init)
  CMD=(/app/svends_run -num_edicts 3072 -port 27015 +sv_lan 1 +maxplayers 2 +rcon_password "$PASSWORD" +map svencoop1)
  VERSION_RE='(Protocol version [0-9]+|Engine version [^\r]*|Engine build: [^\r]*)'
  READY_TIMEOUT=240
}

server_rust() {
  TITLE="rust: Rust dedicated server (Steam app 258550), WebRCON"
  IMAGE="$STEAMCMD_IMAGE"
  MEMORY=10g
  PROFILE=webrcon
  GAME=rust
  PORT=28016
  PROTO=tcp
  GAME_DIR="$SCRATCH/games/rust"
  FILES=("$GAME_DIR")
  PREPARE=prepare_rust
  RUN_ARGS=(--init --user 1000:1000 -v "$GAME_DIR:/game" -w /game
    -e LD_LIBRARY_PATH=/game:/game/RustDedicated_Data/Plugins/x86_64)
  # The smallest map Rust makes, 1,000 m, generated once into server/verify and loaded from there after a restart.
  CMD=(./RustDedicated -batchmode -nographics -logfile - +server.port 28015 +server.level "Procedural Map"
    +server.seed 12345 +server.worldsize 1000 +server.maxplayers 2 +server.hostname rcon-verify
    +server.identity verify +rcon.port 28016 +rcon.password "$PASSWORD" +rcon.web 1)
  VERSION_RE='Protocol: [0-9.]+|Engine Version: [^ ]+'
  READY_TIMEOUT=900
}
prepare_rust() { steam_install "$GAME_DIR" RustDedicated +app_info_update 1 +app_info_print 258550 +app_update 258550 validate; }

# Project Zomboid: its RCON settings go in the server's ini, written before its first start, which keeps them
# and adds the rest. Its JVM gets 2 GB instead of the 8 GB of ProjectZomboid64.json; -nosteam keeps it off Steam.
server_project_zomboid() {
  TITLE="project-zomboid: Project Zomboid dedicated server (Steam app 380870)"
  IMAGE="$STEAMCMD_IMAGE"
  MEMORY=4g
  PROFILE=source-game
  GAME=project-zomboid
  PORT=27015
  PROTO=tcp
  GAME_DIR="$SCRATCH/games/zomboid"
  FILES=("$GAME_DIR")
  PREPARE=prepare_project_zomboid
  RUN_ARGS=(--init --user 1000:1000 -v "$GAME_DIR:/game" -w /game)
  CMD=(./start-server.sh -cachedir=/game/Zomboid -servername verify -adminpassword "admin$PASSWORD" -nosteam)
  VERSION_RE='version=[^ ]+[^\r]*|Server Version [^\r]*'
  READY_TIMEOUT=900
}
prepare_project_zomboid() {
  steam_install "$GAME_DIR" start-server.sh +app_info_update 1 +app_info_print 380870 +app_update 380870 validate || return 1
  sed -i 's/"-Xmx[0-9]*[gGmM]"/"-Xmx2g"/' "$GAME_DIR/ProjectZomboid64.json" || return 1
  grep -q '"-Xmx2g"' "$GAME_DIR/ProjectZomboid64.json" || { echo "no -Xmx in ProjectZomboid64.json" >&2; return 1; }
  mkdir -p "$GAME_DIR/Zomboid/Server" || return 1
  printf 'RCONPort=27015\nRCONPassword=%s\nPublic=false\n' "$PASSWORD" > "$GAME_DIR/Zomboid/Server/verify.ini" || return 1
}

# Palworld: RCON is off until PalWorldSettings.ini turns it on, written from DefaultPalWorldSettings.ini before the
# first start. Its server loads steamclient.so from ~/.steam/sdk64, which steamcmd's image has elsewhere. It has no
# preset (it answers with id 0), so the checks connect with `protocol: 'source'`, to see whether a new version fixed it.
server_palworld() {
  TITLE="palworld: Palworld dedicated server (Steam app 2394010)"
  IMAGE="$STEAMCMD_IMAGE"
  MEMORY=8g
  PROFILE=source-game
  GAME=
  PORT=25575
  PROTO=tcp
  GAME_DIR="$SCRATCH/games/palworld"
  FILES=("$GAME_DIR")
  PREPARE=prepare_palworld
  RUN_ARGS=(--init --user 1000:1000 -v "$GAME_DIR:/game" -w /game)
  CMD=(bash -c 'mkdir -p ~/.steam/sdk64 && ln -sf ~/steamcmd/linux64/steamclient.so ~/.steam/sdk64/ && exec ./PalServer.sh -port=8211 -players=2')
  VERSION_RE='Pal Server ?\[v[0-9.]+\]|v[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+'
  READY_TIMEOUT=600
}
prepare_palworld() {
  steam_install "$GAME_DIR" PalServer.sh +app_info_update 1 +app_info_print 2394010 +app_update 2394010 validate || return 1
  local dir="$GAME_DIR/Pal/Saved/Config/LinuxServer"
  mkdir -p "$dir" || return 1
  sed -e 's/RCONEnabled=False/RCONEnabled=True/' -e 's/RCONPort=[0-9]*/RCONPort=25575/' \
    -e "s/AdminPassword=\"[^\"]*\"/AdminPassword=\"$PASSWORD\"/" "$GAME_DIR/DefaultPalWorldSettings.ini" > "$dir/PalWorldSettings.ini" || return 1
  grep -q 'RCONEnabled=True' "$dir/PalWorldSettings.ini" || { echo "RCONEnabled isn't in DefaultPalWorldSettings.ini" >&2; return 1; }
  grep -q "AdminPassword=\"$PASSWORD\"" "$dir/PalWorldSettings.ini" || { echo "AdminPassword isn't in it" >&2; return 1; }
}

# Counter-Strike 2: app 730's dedicated server, 67 GB; one try at its download, of at most 90 minutes, without validate,
# which would read it all again on the re-run of a KEEP=1 run. Its rcon needs -usercon. It loads steamclient.so from
# ~/.steam/sdk64, which steamcmd's image has elsewhere, and its libraries from where game/cs2.sh points.
server_cs2() {
  TITLE="cs2: Counter-Strike 2 dedicated server (Steam app 730)"
  IMAGE="$STEAMCMD_IMAGE"
  MEMORY=6g
  PROFILE=srcds
  GAME=cs2
  PORT=27015
  PROTO=tcp
  GAME_DIR="$SCRATCH/games/cs2"
  FILES=("$GAME_DIR")
  PREPARE=prepare_cs2
  RUN_ARGS=(--init --user 1000:1000 -v "$GAME_DIR:/game" -w /game)
  CMD=(bash -c 'mkdir -p ~/.steam/sdk64 && ln -sf ~/steamcmd/linux64/steamclient.so ~/.steam/sdk64/ && exec ./game/cs2.sh -dedicated -usercon -port 27015 -maxplayers 2 +sv_lan 1 +rcon_password "$0" +map de_dust2' "$PASSWORD")
  # Its log names no version before rcon is up; steam.inf does.
  VERSION_RE='(PatchVersion|VersionDate)=.+'
  VERSION_FILE="$GAME_DIR/game/csgo/steam.inf"
  READY_TIMEOUT=600
}
prepare_cs2() {
  mkdir -p "$GAME_DIR" || return 1
  local status=0
  timeout 5400 docker run --rm --name rcon-verify-steamcmd --memory=2g --memory-swap=2g --user 1000:1000 \
    -v "$GAME_DIR:/game" "$STEAMCMD_IMAGE" /home/steam/steamcmd/steamcmd.sh +force_install_dir /game +login anonymous \
    +app_info_update 1 +app_update 730 +quit || status=$?
  docker rm -f rcon-verify-steamcmd >/dev/null 2>&1 || true
  if [[ $status -eq 124 ]]; then echo "the CS2 download took over 90 minutes: not verified" >&2; fi
  [[ -e "$GAME_DIR/game/bin/linuxsteamrt64/cs2" ]]
}

# Arma Reforger, in two configurations: BattlEye's own RCon (RConPort and RConPassword appended to
# battleye/BEServer_x64.cfg), which the arma-reforger preset is for, or RCON from the `rcon` block of its server config
# (UDP 19999, the default port there). The smallest scenario Reforger ships, with AI off.
reforger_server() { # battleye | block
  IMAGE="$STEAMCMD_IMAGE"
  MEMORY=6g
  PROFILE=battleye
  PROTO=udp
  REFORGER_RCON=$1
  if [[ $1 == block ]]; then
    TITLE="arma-reforger-rcon-block: Arma Reforger dedicated server (Steam app 1874900), the rcon block of its config"
    GAME=
    PORT=19999
    export VERIFY_BATTLEYE_FLAVOR=reforger-block
  else
    TITLE="arma-reforger: Arma Reforger dedicated server (Steam app 1874900), BattlEye's own RCon"
    GAME=arma-reforger
    PORT=2306
    export VERIFY_BATTLEYE_FLAVOR=battleye
  fi
  GAME_DIR="$SCRATCH/games/reforger"
  CONFIG_DIR="$SCRATCH/games/reforger-config"
  FILES=("$GAME_DIR" "$CONFIG_DIR")
  PREPARE=prepare_reforger
  RUN_ARGS=(--init --user 1000:1000 -v "$GAME_DIR:/game" -v "$CONFIG_DIR:/config" -w /game)
  CMD=(./ArmaReforgerServer -config /config/server.json -profile /config/profile -maxFPS 30 -nothrow)
  VERSION_RE='Version: [0-9.]+|version [0-9]+\.[0-9.]+'
  READY_TIMEOUT=600
}
server_arma_reforger() { reforger_server battleye; }
server_arma_reforger_rcon_block() { reforger_server block; }
prepare_reforger() {
  steam_install "$GAME_DIR" ArmaReforgerServer +app_update 1874900 validate || return 1
  rm -rf "$CONFIG_DIR"
  mkdir -p "$CONFIG_DIR/profile" || return 1
  chmod 700 "$CONFIG_DIR" || return 1
  local rcon='' join admin
  join="join$(head -c 6 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  admin="admin$(head -c 6 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  if [[ $REFORGER_RCON == block ]]; then
    rcon='"rcon": { "address": "0.0.0.0", "port": 19999, "password": "'"$PASSWORD"'", "permission": "admin", "maxClients": 8 },'
  else
    # Appended, as Bohemia's wiki asks: the lines already there must stay as they are. A KEEP=1 run's go first.
    sed -i '/^RConPort /d; /^RConPassword /d' "$GAME_DIR/battleye/BEServer_x64.cfg" || return 1
    printf '\nRConPort 2306\nRConPassword %s\n' "$PASSWORD" >> "$GAME_DIR/battleye/BEServer_x64.cfg" || return 1
  fi
  cat > "$CONFIG_DIR/server.json" <<JSON || return 1
{
  "bindAddress": "0.0.0.0", "bindPort": 2001, "publicAddress": "127.0.0.1", "publicPort": 2001,
  "a2s": { "address": "0.0.0.0", "port": 17777 },
  $rcon
  "game": {
    "name": "rcon-verify", "password": "$join", "passwordAdmin": "$admin",
    "scenarioId": "{2BBBE828037C6F4B}Missions/22_GM_Arland.conf",
    "maxPlayers": 2, "visible": false, "crossPlatform": false,
    "gameProperties": { "serverMaxViewDistance": 500, "networkViewDistance": 500, "battlEye": true, "fastValidation": true },
    "mods": []
  },
  "operating": { "disableAI": true }
}
JSON
  chmod 600 "$CONFIG_DIR/server.json"
}

reset_server() {
  TITLE='' IMAGE='' MEMORY='' PROFILE='' GAME='' PORT='' PROTO='' VERSION_RE='' VERSION_FILE='' READY_TIMEOUT=300
  PREPARE='' AFTER_CREATE='' GAME_DIR='' CONFIG_DIR='' REFORGER_RCON='' HLDS_BETA='' RUN_ARGS=() CMD=() FILES=()
}

define_server() {
  reset_server
  local fn="server_${1//-/_}"
  if ! declare -F "$fn" >/dev/null; then
    echo "unknown server: $1" >&2
    return 1
  fi
  "$fn"
}

# ---------------------------------------------------------------------------------------------------------------------
# Running one server
# ---------------------------------------------------------------------------------------------------------------------

CONTAINER=
remove_container() {
  if [[ -n "$CONTAINER" ]]; then
    docker rm -f -v "$CONTAINER" >/dev/null 2>&1 || true
    CONTAINER=
  fi
}
remove_downloads() { # what the current server pulled and downloaded
  if [[ "${KEEP:-}" == 1 ]]; then
    echo "KEEP=1: kept $IMAGE ${FILES[*]:-}"
    return
  fi
  docker image rm "$IMAGE" >/dev/null 2>&1 || true
  local file
  for file in "${FILES[@]}"; do rm -rf "$file"; done
}

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  remove_container
  docker rm -f rcon-verify-steamcmd >/dev/null 2>&1 || true
  if [[ -n "${IMAGE:-}" ]]; then remove_downloads; fi
  rm -rf "$SCRATCH/consumer" "$SCRATCH/rconpw"
  if [[ "${KEEP:-}" != 1 ]]; then rm -rf "$SCRATCH/logs"; fi
  if [[ $status -ne 0 ]]; then echo "verify-servers: FAILED (exit $status)" >&2; fi
  exit "$status"
}

port_free() { # port proto
  [[ -z "$(ss -Hln "--$2" "sport = :$1")" ]]
}

verify_server() {
  # Runs as `verify_server ... || ...`, where `set -e` doesn't reach: every step that can fail is checked by hand, and
  # every way out after the pull goes through the cleanup at the end.
  local name=$1
  # Letters and digits only: GoldSrc ends a +command of its command line at the next '+' or '-', even inside a word
  # (Cmd_StuffCmds_f), so `+rcon_password verify-1a2b` would set the password "verify".
  PASSWORD="verify$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  define_server "$name"
  CONTAINER="rcon-verify-$name"
  log "$TITLE"
  free -h | head -2
  # A container left from an interrupted run holds the port: it goes first.
  docker rm -f -v "$CONTAINER" >/dev/null 2>&1 || true
  if ! port_free "$PORT" "$PROTO"; then
    echo "port $PORT/$PROTO is in use" >&2
    IMAGE=
    return 1
  fi

  local status=0
  if ! docker pull --quiet "$IMAGE"; then
    echo "$name: the image didn't pull: not verified" >&2
    status=1
  elif [[ -n "$PREPARE" ]] && ! { log "Download" && "$PREPARE"; }; then
    echo "$name: the download failed: not verified" >&2
    status=1
  elif ! docker create --name "$CONTAINER" --memory="$MEMORY" --memory-swap="$MEMORY" --no-healthcheck \
    -p "127.0.0.1:$PORT:$PORT/$PROTO" "${RUN_ARGS[@]}" "$IMAGE" "${CMD[@]}" >/dev/null ||
    { [[ -n "$AFTER_CREATE" ]] && ! "$AFTER_CREATE"; } || ! docker start "$CONTAINER" >/dev/null; then
    echo "$name: the container didn't start: not verified" >&2
    status=1
  else
    export VERIFY_SERVER="$name" VERIFY_PROFILE="$PROFILE" VERIFY_GAME="$GAME" VERIFY_PORT="$PORT"
    export VERIFY_PASSWORD="$PASSWORD" VERIFY_CONTAINER="$CONTAINER" VERIFY_FINDINGS="$FINDINGS" VERIFY_TITLE="$TITLE"
    export VERIFY_IMAGE="$IMAGE" VERIFY_MEMORY="$MEMORY" VERIFY_READY_TIMEOUT="$READY_TIMEOUT" VERIFY_REVISION="$REVISION"
    log "Waiting for rcon (up to $READY_TIMEOUT s)"
    if (cd "$SCRATCH/consumer" && node run.mjs ready); then
      VERIFY_VERSION="$({ docker logs "$CONTAINER" 2>&1; [[ -z $VERSION_FILE ]] || cat "$VERSION_FILE"; } | tr -d '\r' | grep -oE "$VERSION_RE" | awk '!seen[$0]++' | head -3 | paste -sd ';' | sed 's/;/; /g')"
      export VERIFY_VERSION="${VERIFY_VERSION:-not found in its log}"
      echo "server: $VERIFY_VERSION"
      docker stats --no-stream --format '{{.Name}}: {{.MemUsage}}' "$CONTAINER"
      log "Checks"
      (cd "$SCRATCH/consumer" && node run.mjs check) || status=$?
      docker stats --no-stream --format '{{.Name}}: {{.MemUsage}}' "$CONTAINER" 2>/dev/null || true
    else
      status=1
      echo "$name: rcon never answered" >&2
    fi
  fi
  if docker container inspect "$CONTAINER" >/dev/null 2>&1; then
    docker logs "$CONTAINER" 2>&1 | sed "s/$PASSWORD/<password>/g" > "$SCRATCH/logs/$name.log" || true
    if [[ $status -ne 0 ]]; then tail -n 40 "$SCRATCH/logs/$name.log"; fi
  fi
  remove_container
  remove_downloads
  IMAGE=
  return "$status"
}

if [[ "${1:-}" == --clean ]]; then
  shift
  for name in "$@"; do
    define_server "$name"
    docker rm -f -v "rcon-verify-$name" >/dev/null 2>&1 || true
    KEEP='' remove_downloads
  done
  docker image rm "$STEAMCMD_IMAGE" >/dev/null 2>&1 || true
  rm -rf "$SCRATCH/logs"
  exit 0
fi
if [[ $# -eq 0 ]]; then
  sed -n '2,8p' "${BASH_SOURCE[0]}"
  exit 1
fi
for name in "$@"; do define_server "$name"; done # fails early on an unknown name

trap cleanup EXIT INT TERM
mkdir -p "$SCRATCH/logs"
if [[ -n "${VERIFY_SERVERS_CAPPED:-}" ]]; then
  cgroup="/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)"
  echo "memory cap: memory.max $(cat "$cgroup/memory.max"), memory.swap.max $(cat "$cgroup/memory.swap.max")"
fi

log "Build and pack @kldzj/rcon"
(cd "$ROOT" && pnpm --reporter=silent run build)
REVISION="$(cd "$ROOT" && git rev-parse --short HEAD)$(cd "$ROOT" && git diff --quiet HEAD -- src || echo '+changes')"
rm -rf "$SCRATCH/consumer"
mkdir -p "$SCRATCH/consumer"
TARBALL="$(cd "$ROOT" && npm pack --ignore-scripts --silent --pack-destination "$SCRATCH/consumer" | tail -n1)"
cd "$SCRATCH/consumer"
printf '{ "name": "rcon-verify-servers", "private": true, "type": "module" }\n' > package.json
npm install --no-audit --no-fund --no-package-lock --loglevel=error "./$TARBALL" >/dev/null
cp "$ROOT/scripts/verify-servers/run.mjs" .
node -e "import('@kldzj/rcon').then((m) => console.log('loaded @kldzj/rcon', require('@kldzj/rcon/package.json').version, 'exports:', Object.keys(m).length))"

failed=()
for name in "$@"; do
  verify_server "$name" || failed+=("$name")
done
if [[ ${#failed[@]} -gt 0 ]]; then
  echo "failed: ${failed[*]}" >&2
  exit 1
fi
echo "all passed: $*"
