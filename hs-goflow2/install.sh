#!/usr/bin/env bash
# Installs the goflow2 IPFIX collector for Hypershield ADM as the systemd service hs-goflow2.
# Run as root on the Splunk server (or a forwarder running the hypershield_adm app).
#
#   sudo ./install.sh                       download goflow2 from GitHub and verify its checksum
#   sudo ./install.sh --binary ./goflow2    air gapped: use a binary you copied in
#   sudo ./install.sh --port 4739 --out /var/log/goflow2/flows.json
set -euo pipefail

VER=2.2.7
PORT=4739
OUT=/var/log/goflow2/flows.json
BINARY=
# SHA-256 of the official v2.2.7 release binaries.
SHA_amd64=63d3bb6c4e458f56ae3268eac74979da1fee0cea5342362295e7d587784af14b
SHA_arm64=${GOFLOW2_SHA256_ARM64:-}

while [ $# -gt 0 ]; do
  case "$1" in
    --binary) BINARY=$2; shift 2 ;;
    --port) PORT=$2; shift 2 ;;
    --out) OUT=$2; shift 2 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
[ "$(id -u)" = 0 ] || { echo "run as root (sudo)" >&2; exit 1; }
HERE=$(cd "$(dirname "$0")" && pwd)

case "$(uname -m)" in
  x86_64|amd64) ARCH=amd64; SHA=$SHA_amd64 ;;
  aarch64|arm64) ARCH=arm64; SHA=$SHA_arm64 ;;
  *) echo "unsupported CPU $(uname -m)" >&2; exit 1 ;;
esac

TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
if [ -z "$BINARY" ]; then
  URL="https://github.com/netsampler/goflow2/releases/download/v${VER}/goflow2-${VER}-linux-${ARCH}"
  echo "Downloading $URL"
  curl -fsSL -m 300 -o "$TMP/goflow2" "$URL"
  BINARY=$TMP/goflow2
fi
GOT=$(sha256sum "$BINARY" | awk '{print $1}')
if [ -n "$SHA" ]; then
  [ "$GOT" = "$SHA" ] || { echo "checksum mismatch: got $GOT, want $SHA" >&2; exit 1; }
  echo "Checksum OK ($GOT)"
else
  echo "No pinned checksum for $ARCH. Got $GOT. Set GOFLOW2_SHA256_ARM64 to enforce it." >&2
fi
install -m 0755 "$BINARY" /usr/local/bin/goflow2

GROUP=$(getent group nogroup >/dev/null && echo nogroup || echo nobody)
DIR=$(dirname "$OUT")
install -d -m 0755 -o nobody -g "$GROUP" "$DIR"
touch "$OUT" && chown nobody:"$GROUP" "$OUT"
install -d -m 0755 /etc/goflow2
install -m 0644 "$HERE/mapping.yaml" /etc/goflow2/mapping.yaml

sed -e "s|@PORT@|$PORT|g" -e "s|@OUT@|$OUT|g" -e "s|@DIR@|$DIR|g" -e "s|@GROUP@|$GROUP|g" \
  "$HERE/hs-goflow2.service" > /etc/systemd/system/hs-goflow2.service
sed -e "s|@OUT@|$OUT|g" "$HERE/hs-goflow2.logrotate" > /etc/logrotate.d/hs-goflow2

systemctl daemon-reload
systemctl enable --now hs-goflow2.service
sleep 2
systemctl --no-pager -l status hs-goflow2.service | head -5
ss -ulpn | grep -q ":$PORT " && echo "Listening on UDP $PORT. Point the Hypershield IPFIX destination at this host." \
  || { echo "WARNING: nothing listening on UDP $PORT; check journalctl -u hs-goflow2" >&2; exit 1; }
