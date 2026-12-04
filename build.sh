#!/usr/bin/env bash
# Builds dist/hypershield_adm-<version>.tgz and dist/hs-goflow2-1.0.1.tgz from the folders in this repository,
# and writes dist/SHA256SUMS. The app version comes from hypershield_adm/default/app.conf.
# Plain ustar archives: owner 0:0, fixed mtime, sorted names, no extended attributes, gzip without a timestamp.
# Needs GNU tar: on macOS install it with "brew install gnu-tar", and the script uses gtar.
set -euo pipefail
cd "$(dirname "$0")"
TAR=tar
command -v gtar >/dev/null 2>&1 && TAR=gtar
"$TAR" --version 2>/dev/null | grep -q 'GNU tar' || { echo "GNU tar is needed (on macOS: brew install gnu-tar)." >&2; exit 1; }
if command -v sha256sum >/dev/null 2>&1; then SHA() { sha256sum "$@"; }; else SHA() { shasum -a 256 "$@"; }; fi

# app.conf has the version in [id] and in [launcher]; they must agree.
VERS=$(sed -n 's/^version *= *//p' hypershield_adm/default/app.conf | sort -u)
[ "$(printf '%s\n' "$VERS" | wc -l | tr -d ' ')" -eq 1 ] || { echo "app.conf versions differ: $VERS" >&2; exit 1; }
APP_VER=$VERS
COL_VER=1.0.1
mkdir -p dist
find hypershield_adm hs-goflow2 \( -name '__pycache__' -o -name '*.pyc' -o -name '.DS_Store' -o -name '._*' \) -prune -exec rm -rf {} +
find hypershield_adm hs-goflow2 -type d -exec chmod 755 {} +
find hypershield_adm hs-goflow2 -type f -exec chmod 644 {} +
chmod 755 hs-goflow2/install.sh hs-goflow2/export_nogs.sh
pack() {
  "$TAR" --sort=name --owner=0 --group=0 --numeric-owner --mtime='2026-12-04 00:00:00Z' --format=ustar -cf - "$1" | gzip -n -9 > "$2"
}
pack hypershield_adm "dist/hypershield_adm-${APP_VER}.tgz"
pack hs-goflow2 "dist/hs-goflow2-${COL_VER}.tgz"
(cd dist && SHA "hypershield_adm-${APP_VER}.tgz" "hs-goflow2-${COL_VER}.tgz" > SHA256SUMS)
cat dist/SHA256SUMS
