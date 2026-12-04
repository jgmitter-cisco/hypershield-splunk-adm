#!/usr/bin/env bash
# Starts a throwaway Splunk Enterprise container for testing hypershield_adm.
#   Image: docker.io/splunk/splunk:latest. It is x86-64 only, so on Apple Silicon Podman emulates it.
#   Podman 5.6 and later emulate with QEMU (Rosetta is off by default), so the first start is slow.
#   Splunk Web: http://localhost:8000, user admin, password in ./.splunk-admin-password (generated on first run).
#   This folder is mounted read-only at /tmp/hstest inside the container.
# Running it accepts the Splunk license (--accept-license) and the Splunk General Terms
# (SPLUNK_GENERAL_TERMS=--accept-sgt-current-at-splunk-com). Read both before you run it.
# If the Podman machine is stopped, the script starts it.
# Remove the container afterwards:  podman rm -f hsadm-test
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
NAME=hsadm-test
. "$HERE/podman-lib.sh"
need_podman

MEM=$("$PODMAN" machine inspect --format '{{.Resources.Memory}}' 2>/dev/null | head -1 || true)
if [ -n "$MEM" ] && [ "$MEM" -lt 5000 ] 2>/dev/null; then
  echo "The Podman machine has ${MEM} MB of memory. Splunk needs about 6 GB. To raise it:" >&2
  echo "  $PODMAN machine stop && $PODMAN machine set --memory 6144 && $PODMAN machine start" >&2
  exit 1
fi

PW_FILE="$HERE/.splunk-admin-password"
if [ ! -s "$PW_FILE" ]; then
  printf 'Hs1-%s' "$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 14)" > "$PW_FILE"
fi
PW="$(cat "$PW_FILE")"

if "$PODMAN" container exists "$NAME"; then
  echo "Container $NAME exists; starting it."
  "$PODMAN" start "$NAME" >/dev/null
else
  echo "Pulling and starting $NAME (the image is about 1.5 GB)..."
  "$PODMAN" run -d --name "$NAME" --platform linux/amd64 \
    -p 127.0.0.1:8000:8000 -p 127.0.0.1:8089:8089 \
    -e SPLUNK_START_ARGS=--accept-license \
    -e SPLUNK_GENERAL_TERMS=--accept-sgt-current-at-splunk-com \
    -e SPLUNK_PASSWORD="$PW" \
    -v "$HERE:/tmp/hstest:ro" \
    docker.io/splunk/splunk:latest >/dev/null
fi

echo "Waiting for Splunk to come up. Under emulation this can take 10 to 30 minutes."
start=$(date +%s)
for i in $(seq 1 240); do
  state=$("$PODMAN" inspect -f '{{.State.Status}}' "$NAME" 2>/dev/null || echo unknown)
  if [ "$state" = "exited" ] || [ "$state" = "stopped" ]; then
    echo "The container stopped. Its last log lines:" >&2
    "$PODMAN" logs --tail 40 "$NAME" >&2 || true
    exit 1
  fi
  api=$(curl -sk -o /dev/null -w '%{http_code}' -u "admin:$PW" https://127.0.0.1:8089/services/server/info || true)
  web=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8000/en-US/account/login || true)
  if [ "$api" = "200" ] && [ "$web" = "200" ]; then
    VER=$(curl -sk -u "admin:$PW" 'https://127.0.0.1:8089/services/server/info?output_mode=json' | grep -o '"version":"[^"]*"' | head -1 | cut -d'"' -f4)
    echo "Splunk ${VER:-?} is up at http://localhost:8000 (user admin, password in $PW_FILE)."
    echo "Next: bash load-demo-data.sh installs the app and loads the demo data."
    exit 0
  fi
  if [ $((i % 6)) -eq 0 ]; then
    echo "  still starting after $(( ($(date +%s) - start) / 60 )) min (container $state, management port $api, web $web)"
  fi
  sleep 10
done
echo "Splunk did not come up within 40 minutes. Check the log: $PODMAN logs --tail 80 $NAME" >&2
exit 1
