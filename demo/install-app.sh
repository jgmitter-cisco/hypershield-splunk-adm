#!/usr/bin/env bash
# Fallback for load-demo-data.sh: installs or upgrades the app in the demo container with the Splunk CLI inside the
# container, then restarts Splunk. Use it when the REST install in load-demo-data.sh fails.
#
#   bash install-app.sh                                newest ../dist/hypershield_adm-*.tgz
#   bash install-app.sh path/to/hypershield_adm-1.1.0.tgz
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/podman-lib.sh"
PW="$(cat "$HERE/.splunk-admin-password" 2>/dev/null)" || { echo "Run start-splunk.sh first: no .splunk-admin-password here." >&2; exit 1; }

PKG="${1:-$(ls -1 "$HERE"/../dist/hypershield_adm-*.tgz 2>/dev/null | sort | tail -1)}"
[ -n "$PKG" ] && [ -f "$PKG" ] || { echo "No app package found. Build one with ../build.sh or pass its path." >&2; exit 1; }
# This folder is mounted in the container at /tmp/hstest, so the package is copied here for Splunk to read.
NAME=$(basename "$PKG")
[ "$(cd "$(dirname "$PKG")" && pwd)/$NAME" = "$HERE/$NAME" ] || cp "$PKG" "$HERE/$NAME"

need_podman
"$PODMAN" exec -u splunk hsadm-test /opt/splunk/bin/splunk install app "/tmp/hstest/$NAME" -update 1 -auth "admin:$PW"
"$PODMAN" exec -u splunk hsadm-test /opt/splunk/bin/splunk restart
