#!/usr/bin/env bash
# Splunk AppInspect for hypershield_adm packages, in a throwaway Python container (Podman), in precert mode,
# once per tag: cloud, private_victoria, private_classic (the tags Splunk Cloud uses for private apps).
#
#   bash appinspect.sh                                 the newest ../dist/hypershield_adm-*.tgz, else the newest one here
#   bash appinspect.sh hypershield_adm-1.1.0.tgz ...   packages by path, or by name in this folder
#
# Reports: ./appinspect/<package>.<tag>.json and .txt. The container needs internet access to install AppInspect.
# If the Podman machine is stopped, the script starts it.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
. "$HERE/podman-lib.sh"

newest() { ls -1 "$@" 2>/dev/null | sort | tail -1; }
PKGS=()
if [ $# -eq 0 ]; then
  p="$(newest "$HERE"/../dist/hypershield_adm-*.tgz)"
  [ -n "$p" ] || p="$(newest "$HERE"/hypershield_adm-*.tgz)"
  [ -n "$p" ] || { echo "No hypershield_adm-*.tgz in ../dist or in this folder. Build one with ../build.sh or pass its path." >&2; exit 1; }
  PKGS=("$p")
else
  for a in "$@"; do
    if [ -f "$a" ]; then PKGS+=("$a")
    elif [ -f "$HERE/$a" ]; then PKGS+=("$HERE/$a")
    else echo "No such package: $a" >&2; exit 1
    fi
  done
fi

need_podman
# The container sees this folder as /work, so the packages are copied into appinspect/pkgs for the run.
STAGE="$HERE/appinspect/pkgs"
mkdir -p "$STAGE"
trap 'rm -rf "$STAGE"' EXIT
for p in "${PKGS[@]}"; do cp "$p" "$STAGE/"; done

"$PODMAN" run --rm -v "$HERE:/work" docker.io/library/python:3.12-slim bash -c '
set -e
apt-get update -qq >/dev/null && apt-get install -y -qq --no-install-recommends libmagic1 >/dev/null
pip install -q --root-user-action=ignore --disable-pip-version-check splunk-appinspect
splunk-appinspect list version | tee /work/appinspect/version.txt
for pkg in /work/appinspect/pkgs/*.tgz; do
  base=$(basename "$pkg" .tgz)
  for tag in cloud private_victoria private_classic; do
    echo "== $base, tag $tag"
    splunk-appinspect inspect "$pkg" --mode precert --included-tags "$tag" \
      --data-format json --output-file "/work/appinspect/$base.$tag.json" > "/work/appinspect/$base.$tag.txt" 2>&1 || true
    tail -n 8 "/work/appinspect/$base.$tag.txt"
  done
done
'
echo "Done. Reports are in $HERE/appinspect."
