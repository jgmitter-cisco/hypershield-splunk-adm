"""Hypershield ADM context refresh (Splunk scripted input).

Runs every minute. When the refresh interval is due, or Refresh now was pressed on the Setup page, it rebuilds:
  lookups/hs_nog_members.csv  from the Hypershield public REST API or a CSV export
  lookups/hs_ip_names.csv     from NetBox
  lookups/hs_app_map.csv      from the app/tier overrides on the Setup page
and prints one JSON status event (sourcetype hs:adm:refresh).

Uses only the Python standard library and the splunk.rest module that ships with Splunk.
Settings come from hs_adm.conf [settings]; secrets from storage/passwords, realm hypershield_adm.
"""
import csv
import ipaddress
import json
import os
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

import splunk.rest as rest

APP = "hypershield_adm"
REALM = APP
APP_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOOKUPS = os.path.join(APP_DIR, "lookups")
STATE_FILE = os.path.join(os.environ.get("SPLUNK_HOME", "/opt/splunk"), "var", "run", "splunk", APP + "_state.json")
NS = "/servicesNS/nobody/" + APP
LOOKUP_HEADERS = {
    # namespace (added in 1.1.0) lets the Policy tab check that a rule references NOGs in the policy's namespace.
    "hs_nog_members.csv": ["vrf", "cidr", "nog", "prefixlen", "namespace"],
    "hs_ip_names.csv": ["ip", "name", "dns_name", "tenant", "vrf"],
    "hs_app_map.csv": ["nog", "app", "tier"],
}


def emit(**fields):
    print(json.dumps(fields, sort_keys=True))
    sys.stdout.flush()


def splunk_get(path, key, **args):
    args.setdefault("output_mode", "json")
    resp, content = rest.simpleRequest(path, sessionKey=key, getargs=args, raiseAllErrors=True)
    return json.loads(content)


def load_settings(key):
    entry = splunk_get(NS + "/configs/conf-hs_adm/settings", key)["entry"][0]["content"]
    return {k: (v if v is not None else "") for k, v in entry.items() if not k.startswith("eai:")}


def load_secrets(key):
    out = {}
    data = splunk_get(NS + "/storage/passwords", key, count=0, search="realm=" + REALM)
    for e in data.get("entry", []):
        c = e["content"]
        if c.get("realm") == REALM:
            out[c.get("username")] = c.get("clear_password", "")
    return out


def ssl_context(verify):
    ctx = ssl.create_default_context()
    if not verify:
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    # Some gateways negotiate h2 over ALPN, which urllib cannot speak.
    ctx.set_alpn_protocols(["http/1.1"])
    return ctx


def http_json(url, ctx, headers=None, data=None, timeout=60):
    body = urllib.parse.urlencode(data).encode() if data is not None else None
    req = urllib.request.Request(url, data=body, headers=dict({"Accept": "application/json"}, **(headers or {})))
    with urllib.request.urlopen(req, context=ctx, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


def lookup_empty(name):
    try:
        with open(os.path.join(LOOKUPS, name)) as f:
            return sum(1 for _ in f) <= 1
    except OSError:
        return True


def write_csv(name, header, rows):
    path = os.path.join(LOOKUPS, name)
    tmp = path + ".tmp"
    with open(tmp, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(header)
        w.writerows(rows)
    os.replace(tmp, path)


# ---------- network object groups ----------

def nog_rows_from_items(items):
    """items: iterable of (name, cidrs, vrfs or ["*"], namespace). Returns lookup rows, most specific prefix first."""
    rows = []
    for item in items:
        name, cidrs, vrfs = item[0], item[1], item[2]
        namespace = item[3] if len(item) > 3 else ""
        for c in cidrs:
            try:
                net = ipaddress.ip_network(c.strip(), strict=False)
            except ValueError:
                continue
            for v in vrfs or ["*"]:
                rows.append((v or "*", str(net), name, net.prefixlen, namespace or ""))
    rows.sort(key=lambda r: (-r[3], r[2], r[0], r[1], r[4]))
    return rows


def hs_token(s, secrets, ctx):
    data = {"grant_type": s.get("hs_grant_type") or "client_credentials", "client_id": s.get("hs_client_id", "")}
    if secrets.get("hs_client_secret"):
        data["client_secret"] = secrets["hs_client_secret"]
    if data["grant_type"] == "password":
        data["username"] = s.get("hs_username", "")
        data["password"] = secrets.get("hs_password", "")
    if s.get("hs_scope"):
        data["scope"] = s["hs_scope"]
    tok = http_json(s["hs_token_url"], ctx, data=data)
    # The Hypershield gateway validates the OIDC id_token when one is issued.
    t = tok.get("id_token") or tok.get("access_token")
    if not t:
        raise RuntimeError("token endpoint returned no id_token or access_token")
    return t


def nogs_from_api(s, secrets, ctx):
    token = hs_token(s, secrets, ctx)
    base = s["hs_api_url"].rstrip("/") + "/api/hs/v1/network-object-groups"
    namespaces = [n.strip() for n in (s.get("hs_namespaces") or "").split(",") if n.strip()] or [None]
    items = []
    for ns in namespaces:
        page = None
        for _ in range(1000):
            q = {"pageSize": "200"}
            if ns:
                q["namespace"] = ns
            if page:
                q["pageToken"] = page
            d = http_json(base + "?" + urllib.parse.urlencode(q), ctx, headers={"Authorization": "Bearer " + token})
            for r in d.get("results") or d.get("items") or []:
                spec = r.get("spec") or {}
                meta = r.get("metadata") or {}
                vn = spec.get("virtualNetwork") or {}
                anyvrf = vn.get("any") or vn.get("anyVrfs")
                items.append((r.get("name") or meta.get("name"), spec.get("cidrs") or [],
                              ["*"] if anyvrf else (vn.get("vrfs") or ["*"]),
                              r.get("namespace") or meta.get("namespace") or ns or ""))
            page = d.get("nextPageToken") or d.get("next_page_token")
            if not page:
                break
    return nog_rows_from_items(i for i in items if i[0])


def nogs_from_csv(path):
    """CSV with columns nog,vrf,cidr and an optional namespace column (vrf blank or * means any VRF).
    hs-goflow2/export_nogs.sh writes this format; files from version 1.0.0 have no namespace column."""
    by = {}
    with open(path, newline="") as f:
        for r in csv.DictReader(f):
            k = ((r.get("nog") or "").strip(), (r.get("vrf") or "*").strip() or "*", (r.get("namespace") or "").strip())
            if k[0]:
                by.setdefault(k, []).append(r.get("cidr") or "")
    return nog_rows_from_items((n, cidrs, [v], ns) for (n, v, ns), cidrs in by.items())


# ---------- NetBox ----------

def names_from_netbox(s, secrets, ctx):
    url = s["netbox_url"].rstrip("/") + "/api/ipam/ip-addresses/?limit=1000"
    hdr = {"Authorization": "Token " + secrets.get("netbox_token", "")}
    seen = {}
    while url:
        d = http_json(url, ctx, headers=hdr)
        for a in d.get("results", []):
            ip = a["address"].split("/")[0]
            ao = a.get("assigned_object") or {}
            host = (ao.get("virtual_machine") or ao.get("device") or {}).get("name", "")
            name = host or a.get("dns_name") or a.get("description") or ""
            if name and ip not in seen:
                seen[ip] = (ip, name, a.get("dns_name", ""), (a.get("tenant") or {}).get("name", ""),
                            (a.get("vrf") or {}).get("name", ""))
        url = d.get("next")
    return list(seen.values())


# ---------- main ----------

def app_map_rows(text):
    """Setup page text: one 'nog,app,tier' per line, saved with ';' between lines."""
    rows = []
    for line in (text or "").replace("\n", ";").split(";"):
        parts = [p.strip() for p in line.split(",")]
        if len(parts) >= 2 and parts[0]:
            rows.append((parts[0], parts[1], parts[2] if len(parts) > 2 else ""))
    return rows


def main():
    key = sys.stdin.readline().strip()
    if not key:
        emit(status="error", stage="auth", message="no session key on stdin; check passAuth in inputs.conf")
        return
    s = load_settings(key)
    # The package ships no lookup files, so an upgrade never overwrites the refreshed ones. Create empty ones on first run.
    for name, header in LOOKUP_HEADERS.items():
        if not os.path.exists(os.path.join(LOOKUPS, name)):
            os.makedirs(LOOKUPS, exist_ok=True)
            write_csv(name, header, [])
    try:
        with open(STATE_FILE) as f:
            state = json.load(f)
    except (OSError, ValueError):
        state = {}
    now = time.time()
    interval = max(int(float(s.get("refresh_interval_minutes") or 60)), 5) * 60
    requested = float(s.get("refresh_requested") or 0)
    last = float(state.get("last_run", 0))
    # An app upgrade replaces the lookups with the shipped empty ones, so refresh straight away when that happens.
    emptied = ((s.get("nog_source") or "none") != "none" and lookup_empty("hs_nog_members.csv")) or \
        (bool(s.get("netbox_url")) and lookup_empty("hs_ip_names.csv"))
    # Retry an empty lookup every 5 minutes at most, so a broken source does not log an error every minute.
    emptied = emptied and now - last >= 300
    if now - last < interval and requested <= last and not emptied:
        return

    state["last_run"] = now
    os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
    with open(STATE_FILE, "w") as f:
        json.dump(state, f)

    secrets = load_secrets(key)
    ctx = ssl_context(str(s.get("verify_tls", "1")).lower() in ("1", "true", "yes"))
    result = {"status": "ok", "trigger": "manual" if requested > last else ("empty lookup" if emptied else "schedule")}

    write_csv("hs_app_map.csv", LOOKUP_HEADERS["hs_app_map.csv"], app_map_rows(s.get("app_map")))
    result["app_map_rows"] = len(app_map_rows(s.get("app_map")))

    src = (s.get("nog_source") or "none").lower()
    try:
        if src == "api":
            rows = nogs_from_api(s, secrets, ctx)
        elif src == "csv":
            rows = nogs_from_csv(s.get("nog_csv_path", ""))
        else:
            rows = None
        if rows is not None:
            write_csv("hs_nog_members.csv", LOOKUP_HEADERS["hs_nog_members.csv"], rows)
            result["nog_rows"] = len(rows)
            result["nogs"] = len({r[2] for r in rows})
        result["nog_source"] = src
    except (urllib.error.URLError, OSError, ValueError, KeyError, RuntimeError) as e:
        result.update(status="error", stage="nogs", message="%s: %s" % (type(e).__name__, e))

    if s.get("netbox_url"):
        try:
            rows = names_from_netbox(s, secrets, ctx)
            write_csv("hs_ip_names.csv", LOOKUP_HEADERS["hs_ip_names.csv"], rows)
            result["netbox_names"] = len(rows)
        except (urllib.error.URLError, OSError, ValueError, KeyError) as e:
            result.update(status="error", stage="netbox", message="%s: %s" % (type(e).__name__, e))

    result["duration_s"] = round(time.time() - now, 2)
    emit(**result)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # never die silently inside a scripted input
        emit(status="error", stage="refresh", message="%s: %s" % (type(e).__name__, e))
