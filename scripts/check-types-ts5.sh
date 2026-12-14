#!/usr/bin/env bash
# Checks that the published package's .d.ts files compile on TypeScript 5: on 5.2, the oldest version we support, and on
# the newest 5.9 (`pnpm test:types` checks the repo's own TypeScript). Test 5.9 with Node 26's declarations too:
# its EventEmitter permits unknown event names. Each version compiles every file in test-types/
# with moduleResolution nodenext, which reads `exports`. The package has no subpath exports, so there is no
# `typesVersions` and no check with the old `node` resolution. Needs a built package: run `pnpm build` first.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# The oldest TypeScript we support (the .d.ts files use nothing older than this).
ts52="${TS52_VERSION:-5.2}"
# The newest TypeScript 5.9, the last 5.x line.
ts59="${TS59_VERSION:-5.9.3}"
# The newest @types/node on the 22 line (22.20.7 when this was written), which passes its own checks on TypeScript 5.2.
# Checked by compiling a file that imports node:fs on 5.2.2, from 22.16 up to 22.20.7. We deliberately do not set
# skipLibCheck, because that would also skip our own .d.ts files, which are what this script is here to check.
types_node="${TYPES_NODE_VERSION:-22.20.7}"
types_node26="${TYPES_NODE26_VERSION:-26.6.12}"

scratch="${RUNNER_TEMP:-$HOME/.cache/claude-scratch}"
mkdir -p "$scratch"
work="$(mktemp -d "$scratch/rcon-ts5.XXXXXX")"
trap 'rm -rf "$work"' EXIT

tarball="$(cd "$root" && npm pack --ignore-scripts --silent --pack-destination "$work")"

installed() { node -p "require('./node_modules/$1/package.json').version"; }

check() {
  local typescript="$1" node_types="$2" version
  local dir="$work/ts-$typescript-node-$node_types"
  mkdir "$dir"
  cd "$dir"
  npm init -y > /dev/null
  npm install --ignore-scripts --no-audit --no-fund --no-package-lock --loglevel=error \
    "$work/$tarball" "typescript@$typescript" "@types/node@$node_types"
  version="$(installed typescript)"
  echo "TypeScript $version, @types/node $(installed @types/node)"

  mkdir src
  cp "$root"/test-types/*.ts src/
  echo "-- moduleResolution nodenext"
  npx --no-install tsc --noEmit --strict --target es2022 --types node --module nodenext --moduleResolution nodenext src/*.ts
}

check "$ts52" "$types_node"
check "$ts59" "$types_node"
check "$ts59" "$types_node26"
echo "ok: the package compiles on TypeScript $ts52 and $ts59 with Node $types_node, and $ts59 with Node $types_node26"
