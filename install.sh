#!/bin/sh
set -eu
if ! command -v node >/dev/null 2>&1 || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)'; then
  echo 'Install Node.js 20 or later before installing Codex Live Bridge.' >&2
  exit 1
fi
script_dir=$(CDPATH= cd -P "$(dirname "$0")" && pwd)
exec node "$script_dir/scripts/install-plugin.mjs" "$@"
