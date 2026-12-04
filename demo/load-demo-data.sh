#!/usr/bin/env bash
# Installs hypershield_adm in the demo container started by start-splunk.sh and loads the Invoice App demo data:
# 30 IPFIX edges in the edge summary, 14 NetBox names, and the NOGs in nogs.csv through the CSV context source.
# There are no DPU policy logs in the demo, so the map shows every dependency as "No policy log".
# For the demo container only: it replaces the hs_ip_names lookup and the app's NOG source settings.
#
#   bash load-demo-data.sh                         newest ../dist/hypershield_adm-*.tgz
#   bash load-demo-data.sh path/to/hypershield_adm-1.1.0.tgz
#
# The edges are stamped two hours ago, inside the map's default Last 24 hours. A later run loads them again only
# when the earlier ones have left that range, so the map never counts them twice.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
API=${SPLUNK_API:-https://127.0.0.1:8089}
PW="$(cat "$HERE/.splunk-admin-password" 2>/dev/null)" || { echo "Run start-splunk.sh first: no .splunk-admin-password here." >&2; exit 1; }

PKG="${1:-$(ls -1 "$HERE"/../dist/hypershield_adm-*.tgz 2>/dev/null | sort | tail -1)}"
[ -n "$PKG" ] && [ -f "$PKG" ] || { echo "No app package found. Build one with ../build.sh or pass its path." >&2; exit 1; }
# This folder is mounted in the container at /tmp/hstest, so the package is copied here for Splunk to read.
NAME=$(basename "$PKG")
[ "$(cd "$(dirname "$PKG")" && pwd)/$NAME" = "$HERE/$NAME" ] || cp "$PKG" "$HERE/$NAME"

rest() {   # rest GET|POST <path> [curl -d args...]: prints the body, fails on HTTP >= 400. GET sends the args as a query.
  local m=$1 p=$2 out code; shift 2
  if [ "$m" = GET ]; then set -- -G "$@"; fi
  out=$(curl -sk -u "admin:$PW" -w '\n%{http_code}' "$@" "$API$p") || { echo "Splunk is not reachable at $API" >&2; exit 1; }
  code=${out##*$'\n'}
  if [ "$code" -ge 400 ]; then echo "HTTP $code from $m $p: ${out%$'\n'*}" >&2; exit 1; fi
  printf '%s' "${out%$'\n'*}"
}
search() {   # a oneshot search; fails when Splunk reports an error, which comes back with HTTP 200
  local out
  out=$(rest POST /servicesNS/admin/hypershield_adm/search/jobs -d exec_mode=oneshot -d count=0 -d output_mode=json --data-urlencode "search=$1")
  if printf '%s' "$out" | grep -qE '"type": ?"(ERROR|FATAL)"'; then
    echo "The search failed: $(printf '%s' "$out" | grep -oE '"text": ?"[^"]*"' | head -3 | cut -d'"' -f4 | tr '\n' ' ')" >&2
    exit 1
  fi
  printf '%s' "$out"
}

echo "Installing $NAME..."
rest POST /services/apps/local -d "name=/tmp/hstest/$NAME" -d filename=true -d update=true >/dev/null
# A new app's indexes and KV store collection can need a restart before they exist.
for obj in /services/data/indexes/hypershield_adm /services/data/indexes/hypershield_flow \
           /servicesNS/nobody/hypershield_adm/storage/collections/config/hs_adm_policy_drafts; do
  if ! (rest GET "$obj" -d output_mode=json) >/dev/null 2>&1; then   # a subshell, since rest exits on an HTTP error
    echo "${obj##*/} is not there yet. Restart Splunk (podman restart hsadm-test), wait until it answers, then run this script again." >&2
    exit 1
  fi
done

echo "Setting the NOG source to the demo CSV and requesting a context refresh..."
rest POST /servicesNS/nobody/hypershield_adm/configs/conf-hs_adm/settings \
  -d nog_source=csv -d nog_csv_path=/tmp/hstest/nogs.csv -d "refresh_requested=$(date +%s)" >/dev/null
rest POST /servicesNS/nobody/hypershield_adm/apps/local/hypershield_adm -d configured=1 >/dev/null

count() { grep -oE '"n": ?"[0-9]+"' | grep -oE '[0-9]+' || true; }

echo "Loading NetBox names..."
search '| makeresults | eval e=split("10.10.4.21,pc-4021;10.20.1.10,inv-vip-web;10.10.4.22,pc-4022;10.20.1.11,inv-vip-web2;10.99.5.4,jump01;10.20.2.21,inv-app-01;10.20.2.22,inv-app-02;10.20.3.10,inv-vip-db;10.20.4.31,inv-db-01;10.20.4.32,inv-db-02;10.0.0.53,dc01;10.0.1.53,dc02;10.0.0.123,ntp01;10.40.9.15,backup01", ";") | mvexpand e | eval f=split(e, ",") | eval ip=mvindex(f,0), name=mvindex(f,1), dns_name=name.".demo.example", tenant="", vrf="prod" | table ip name dns_name tenant vrf | outputlookup hs_ip_names' >/dev/null
# The map's default time range is Last 24 hours (-24h@h). Edges still inside it are not loaded a second time.
left=$(search 'search index=hypershield_adm source=hs_adm_edges earliest=-24h@h | stats count AS n' | count)
if [ "${left:-0}" -gt 0 ]; then
  echo "The demo edges from an earlier run are still inside Last 24 hours, so they are not loaded again."
else
  echo "Loading IPFIX edges..."
  search '| makeresults | eval e=split("prod,10.10.4.21,10.20.1.10,443,TCP,812,7309200,forwarded;prod,10.10.4.22,10.20.1.10,443,TCP,455,4096200,forwarded;prod,10.10.7.9,10.20.1.11,80,TCP,120,1081200,forwarded;prod,10.10.4.21,10.20.1.10,80,TCP,64,577200,forwarded;prod,10.99.5.4,10.20.1.10,80,TCP,12,109200,forwarded;prod,10.20.1.10,10.20.2.21,8080,TCP,3021,27190200,forwarded;prod,10.20.1.11,10.20.2.22,8080,TCP,2875,25876200,forwarded;prod,10.20.1.10,10.20.2.21,8443,TCP,402,3619200,forwarded;prod,10.20.1.10,10.20.2.22,0,ICMP,288,2593200,forwarded;prod,10.20.2.21,10.20.3.10,5432,TCP,5110,45991200,forwarded;prod,10.20.2.22,10.20.3.10,5432,TCP,4987,44884200,forwarded;prod,10.20.3.10,10.20.4.31,5432,TCP,10097,90874200,forwarded;prod,10.20.4.31,10.20.4.32,5432,TCP,144,1297200,forwarded;prod,10.20.2.21,10.0.0.53,53,UDP,2200,19801200,forwarded;prod,10.20.2.22,10.0.1.53,53,UDP,2100,18901200,forwarded;prod,10.20.4.31,10.0.0.53,53,UDP,380,3421200,forwarded;prod,10.20.2.21,10.0.0.123,123,UDP,96,865200,forwarded;prod,10.20.4.32,10.0.0.123,123,UDP,96,865200,forwarded;prod,10.20.1.11,10.0.0.123,123,UDP,48,433200,forwarded;prod,10.20.2.21,52.84.150.10,443,TCP,310,2791200,forwarded;prod,10.20.2.22,104.18.22.7,443,TCP,290,2611200,forwarded;prod,10.20.2.21,104.18.22.7,80,TCP,22,199200,forwarded;prod,10.20.2.21,151.101.1.69,443,TCP,41,370200,forwarded;prod,10.30.1.77,10.20.1.10,443,TCP,77,694200,forwarded;prod,10.30.1.78,10.20.1.10,443,TCP,31,280200,forwarded;prod,10.40.9.15,10.20.4.31,5432,TCP,18,163200,forwarded;prod,10.10.4.21,10.20.4.31,5432,TCP,6,55200,dropped;prod,10.20.4.31,10.20.2.21,51544,TCP,3,28200,forwarded;prod,10.20.1.10,10.20.1.11,0,112,960,8641200,forwarded;prod,10.50.2.5,10.50.4.5,3306,TCP,700,6301200,forwarded", ";") | mvexpand e | eval f=split(e, ",") | eval vrf_name=mvindex(f,0), client=mvindex(f,1), server=mvindex(f,2), server_port=mvindex(f,3), proto=mvindex(f,4), flows=tonumber(mvindex(f,5)), bytes=tonumber(mvindex(f,6)), verdict=mvindex(f,7), packets=flows*12, dpus="10.1.1.1", _time=relative_time(now(), "-2h@h") | fields _time vrf_name client server server_port proto verdict bytes packets flows dpus | collect index=hypershield_adm source=hs_adm_edges' >/dev/null
fi

# Until the first refresh has run, the lookup file does not exist and the search fails, so failures only mean "not yet".
nogs() {
  { curl -sk -u "admin:$PW" "$API/servicesNS/admin/hypershield_adm/search/jobs" -d exec_mode=oneshot -d count=0 -d output_mode=json \
    --data-urlencode 'search=| inputlookup hs_nog_members | stats dc(nog) AS n' 2>/dev/null || true; } | count
}
echo "Waiting for the context refresh to load the NOGs (it runs every minute)..."
for i in $(seq 1 18); do
  n=$(nogs)
  if [ "${n:-0}" -gt 0 ]; then
    echo "Done: $n NOGs loaded. Open http://localhost:8000/en-US/app/hypershield_adm/hs_adm_map and pick VRF prod."
    exit 0
  fi
  sleep 10
done
echo "The NOG lookup is still empty after 3 minutes. Check the Context refresh log on the app's Setup page." >&2
exit 1
