#!/usr/bin/env bash
# ════════════════════════════════════════════════════════════════════════════
# package-build.sh — turn a finished `bun run build` into one installable file
#
#   bash deploy/scripts/package-build.sh <commit-sha> <out-dir>
#
# Output: <out-dir>/panel-build.tgz holding a `standalone/` folder (server.js,
# .next with static files, public, node_modules) plus a BUILD_COMMIT file, and
# <out-dir>/panel-build.tgz.sha256.
#
# Turbopack links some externals as .next/node_modules/<pkg>-<hash> pointing
# at absolute paths on the build machine; those links are rewritten to
# relative ones so they still resolve after being unpacked on the server.
# ════════════════════════════════════════════════════════════════════════════
set -euo pipefail

SHA="${1:?commit sha required}"
OUT="${2:?output directory required}"
SA=".next/standalone"

[[ -f "$SA/server.js" ]] || { echo "no $SA/server.js — run the build first" >&2; exit 1; }
[[ -d "$SA/.next/static" ]] || { echo "static files missing in $SA/.next" >&2; exit 1; }

# Relink hashed externals (and any other absolute link) inside the bundle.
fixed=0
while IFS= read -r link; do
  target="$(readlink "$link")"
  case "$target" in
    /*)
      # The package path after the last "/node_modules/".
      pkg="${target##*/node_modules/}"
      dir="$(dirname "$link")"
      # From <dir> back to $SA, then into node_modules/<pkg>.
      rel="$(realpath -m --relative-to="$dir" "$SA/node_modules/$pkg")"
      rm -f -- "$link"
      ln -s -- "$rel" "$link"
      fixed=$((fixed + 1))
      ;;
  esac
done < <(find "$SA" -type l)
echo "relinked $fixed absolute link(s)"

# Every link must resolve inside the bundle.
broken=0
while IFS= read -r link; do
  if [[ ! -e "$link" ]]; then echo "broken link: $link -> $(readlink "$link")" >&2; broken=1; fi
done < <(find "$SA" -type l)
[[ "$broken" == "0" ]] || exit 1

echo "$SHA" > "$SA/BUILD_COMMIT"

mkdir -p "$OUT"
tar -czf "$OUT/panel-build.tgz" -C .next standalone
( cd "$OUT" && sha256sum panel-build.tgz > panel-build.tgz.sha256 )
ls -la "$OUT"
