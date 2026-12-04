# Hypershield ADM for Splunk

An application dependency map (ADM) for Cisco Hypershield, built in Splunk from Smart Switch DPU flow records (IPFIX) and DPU policy logs (syslog). Endpoints are named by Hypershield network object groups (NOGs) and NetBox. The map draws each application tier by tier, with group and host views and the matching DPU policy for every dependency.

The Policy tab turns one application's dependencies into an ordered list of allow rules between NOGs: a zero-trust allow-list you can edit, keep as a draft in Splunk and download as the Hypershield REST API request body, in YAML or JSON.

![ADM Map in Splunk 10.6.2.5](docs/screenshots/live-01-map-1.1.0.png)

## Contents

* [What is in this repository](#what-is-in-this-repository)
* [How it works](#how-it-works)
* [Requirements](#requirements)
* [Try it on a laptop with Podman](#try-it-on-a-laptop-with-podman)
* [Install on a Splunk deployment](#install-on-a-splunk-deployment)
* [Send Hypershield data to Splunk](#send-hypershield-data-to-splunk)
* [Use the map](#use-the-map)
* [Build a policy](#build-a-policy)
* [Upload a policy to Hypershield](#upload-a-policy-to-hypershield)
* [Scale out ingestion](#scale-out-ingestion)
* [Caveats](#caveats)
* [Troubleshooting](#troubleshooting)
* [Objects the app creates](#objects-the-app-creates)
* [Build and test](#build-and-test)
* [Sources](#sources)

## What is in this repository

| Path | What it is |
|---|---|
| `hypershield_adm/` | The Splunk app: indexes, parsing, the 15-minute edge summary, the map with its Policy tab, the Setup page and the context refresh |
| `hs-goflow2/` | The IPFIX collector: goflow2 v2.2.7 with the DPU field mapping, as a systemd service or a container, plus `export_nogs.sh` for the CSV context source |
| `dist/` | Release packages `hypershield_adm-1.1.0.tgz` and `hs-goflow2-1.0.1.tgz`, with `SHA256SUMS`. `build.sh` rebuilds them from the folders above |
| `demo/` | Scripts for a throwaway Splunk on Podman, a demo data loader, test NOGs and an AppInspect runner |
| `test/` | Unit tests, browser tests and the dashboard test harness. `package.json` holds the npm scripts and the Playwright version for them |
| `docs/screenshots/` | Screenshots from Splunk 10.6.2.5 |
| `CHANGELOG.md`, `TESTING.md` | Release notes, and the test report with the AppInspect results |

The repository has no license file.

## How it works

```mermaid
flowchart LR
  DPU["Smart Switch DPUs"] -- "IPFIX, UDP 4739" --> GF["goflow2 collector"]
  GF -- "JSON lines" --> F["/var/log/goflow2/flows.json"]
  F -- "file monitor" --> RAW[("index hypershield_flow")]
  RAW -- "every 15 minutes" --> SUM[("index hypershield_adm<br/>edge summary")]
  DPU -- "syslog, FWPOLICY records" --> SYS["syslog receiver, for example SC4S"]
  SYS --> LOGS[("index hypershield")]
  API["Hypershield REST API<br/>or CSV export"] -- "context refresh" --> NOG["hs_nog_members lookup"]
  NB["NetBox"] -- "context refresh" --> IPN["hs_ip_names lookup"]
  SUM --> MAP["ADM Map and Policy tab"]
  LOGS --> MAP
  NOG --> MAP
  IPN --> MAP
  MAP -- "YAML or JSON" --> TS["Timescape REST API"]
```

1. The DPUs export IPFIX flow records to goflow2, which writes one JSON line per record. Splunk reads the file into `index=hypershield_flow`.
2. The scheduled search `Hypershield ADM - 15m edge summary` rolls the raw records into client-to-server edges in `index=hypershield_adm`.
3. The DPU syslog `FWPOLICY` records give the policy name and verdict for each dependency, and add hops that were seen only in the policy logs.
4. The context refresh, a scripted input that checks every minute, loads the NOGs from the Hypershield REST API or a CSV export, and host names from NetBox, into lookups.
5. ADM Map names every endpoint: a NOG in the same VRF, then a NOG valid in any VRF, then a NetBox name, then the bare IP.

## Requirements

* Splunk Enterprise 9.x or 10.x. On Splunk 10.2 and later the context refresh runs on Python 3.13 or 3.14 (`python.required` in `inputs.conf`); earlier versions use their default Python 3.
* Splunk Cloud: install it as a private app after vetting. The map is a classic dashboard with its own JavaScript. [TESTING.md](TESTING.md) has the AppInspect results. The app has not been tested on a Splunk Cloud stack.
* The KV store running on the search head, for policy drafts.
* A Linux host for the collector. The simplest layout puts it on the Splunk server. In a distributed deployment, run it on a universal forwarder.
* Hypershield sending IPFIX to the collector and DPU syslog to Splunk. See [Send Hypershield data to Splunk](#send-hypershield-data-to-splunk).
* Optional: NetBox with a read-only API token, and the Hypershield public REST API with an OIDC client for the NOGs.
* To upload policies: a Timescape API identity in the `policy_manager` or `admin` group. A read-only role gets HTTP 403 on any change.

## Try it on a laptop with Podman

The `demo/` folder starts a throwaway Splunk Enterprise in a container, installs the app and loads demo data for an "Invoice" application. You need no Hypershield and no switches. The scripts were run on an Apple Silicon Mac with Splunk 10.6.2.5. The loader ran against a container that already had the app and the demo data, so its first-install path has not been run.

1. **Install Podman** from [podman.io](https://podman.io/docs/installation) or with `brew install podman`. Splunk needs about 6 GB of memory:
   ```
   podman machine init --cpus 4 --memory 6144 --disk-size 60
   podman machine start
   ```
2. **Start Splunk.** Read the license notes at the top of `start-splunk.sh` first: running it accepts the Splunk license and the Splunk General Terms.
   ```
   git clone https://github.com/jgmitter-cisco/hypershield-splunk-adm.git
   cd hypershield-splunk-adm/demo
   bash start-splunk.sh
   ```
   The script finds Podman on your PATH or in `/opt/podman/bin` or `/opt/homebrew/bin`, starts the Podman machine if it is stopped, writes a generated admin password to `demo/.splunk-admin-password` and waits until Splunk answers. Expect a slow first start on Apple Silicon: the `splunk/splunk` image is x86-64 only, and Podman 5.6 and later emulate it with QEMU because Rosetta is off by default. It can take 10 to 30 minutes.
3. **Load the app and the demo data:**
   ```
   bash load-demo-data.sh
   ```
   This installs the newest package in `dist/` and sets the NOG source to `demo/nogs.csv`. It loads 14 NetBox names and 30 IPFIX edges stamped two hours ago, then waits until the context refresh has loaded the NOGs. A second run loads the edges again only after the first set has left the map's default Last 24 hours, so the map never counts them twice. Run it only against the demo container: it replaces the `hs_ip_names` lookup and the app's NOG source settings. If Splunk needs a restart before the app's indexes or drafts collection exist, the script says so: run `podman restart hsadm-test`, wait for Splunk, and run the script again. If the install itself fails, `bash install-app.sh` installs the app with the Splunk CLI inside the container and restarts Splunk.
4. **Open Splunk** at http://localhost:8000, user `admin`, with the password from `cat demo/.splunk-admin-password`. Open the Hypershield ADM app, then ADM Map. Pick VRF `prod`, then open the Policy tab.
5. **Remove the container** when you are done: `podman rm -f hsadm-test`.

The demo has no DPU policy logs, so every dependency shows as "No policy log". The map, the Policy tab, drafts and downloads all work.

With Docker instead of Podman, start the same image and run the loader against it. The loader reads the package from the folder mounted at `/tmp/hstest`:
```
cd demo
printf 'Hs1-%s' "$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 14)" > .splunk-admin-password
docker run -d --name hsadm-test --platform linux/amd64 -p 127.0.0.1:8000:8000 -p 127.0.0.1:8089:8089 \
  -e SPLUNK_START_ARGS=--accept-license -e SPLUNK_GENERAL_TERMS=--accept-sgt-current-at-splunk-com \
  -e SPLUNK_PASSWORD="$(cat .splunk-admin-password)" -v "$PWD:/tmp/hstest:ro" splunk/splunk:latest
# wait until http://localhost:8000 shows the login page, then:
bash load-demo-data.sh
```

`bash appinspect.sh` runs Splunk AppInspect in a Python container on the newest package in `dist/`, once for each tag Splunk Cloud uses for private apps: cloud, private_victoria and private_classic. Name other packages as arguments. The reports go to `demo/appinspect/`. The container installs AppInspect from PyPI, so it needs internet access.

## Install on a Splunk deployment

### Single Splunk server

1. **Install the app.** In Splunk Web go to Apps, Manage Apps, Install app from file, and upload `dist/hypershield_adm-1.1.0.tgz`. Restart Splunk if it asks.
2. **Install the collector** on the same server:
   ```
   tar xzf hs-goflow2-1.0.1.tgz && cd hs-goflow2
   sudo ./install.sh
   ```
   The script downloads goflow2 v2.2.7 from GitHub and checks its SHA-256. On an air-gapped host, copy the binary in and run `sudo ./install.sh --binary ./goflow2-2.2.7-linux-amd64`. A container works too: `docker compose up -d` in the same folder. `--port` and `--out` change the UDP port (4739) and the output file (`/var/log/goflow2/flows.json`), and a different output file needs the same path in the monitor stanza of the app's `inputs.conf`.
3. **Point Hypershield at it.** See [Send Hypershield data to Splunk](#send-hypershield-data-to-splunk).
4. **Run Setup.** Open the app; the Setup page opens first. Set the syslog index and the context sources, then press Save and refresh now. The Context refresh log on the same page shows the result.
5. **Open the map.** ADM Map is the app's home page. The edge summary runs at minutes 1, 16, 31 and 46, so the first dependencies appear after the next quarter hour.

### Distributed deployment

| Tier | Install | Inputs to keep |
|---|---|---|
| Search heads | The app | The context refresh (`hs_adm_refresh.py`). Disable the file monitor unless the collector runs there |
| Indexers | The app, for its two indexes, or the indexes alone | Disable both inputs |
| Collector hosts (universal forwarders) | The app, for the file monitor and the `hs:ipfix:json` parsing | The file monitor. Disable the context refresh |

Disable an input in the app's `local/inputs.conf`:
```
[script://$SPLUNK_HOME/etc/apps/hypershield_adm/bin/hs_adm_refresh.py]
disabled = 1

[monitor:///var/log/goflow2/flows.json]
disabled = 1
```

On a search head cluster, `server.conf` replicates `hs_adm.conf` (the Setup settings) to every member. Each member then runs its own context refresh. A search head cluster has not been tested.

### Context sources

| Source | Setup fields | Notes |
|---|---|---|
| Hypershield REST API | API base URL, OIDC token URL, client ID and secret, or a read-only user with the password grant | Reads `/api/hs/v1/network-object-groups`, including each NOG's namespace. The identity needs read access to network object groups |
| CSV export | Path to a CSV with columns `nog,vrf,cidr` and optionally `namespace` | Use where the public API is not enabled. `hs-goflow2/export_nogs.sh` writes the file from the follower cluster with read-only kubectl. Copy it to the Splunk server on a schedule |
| NetBox | URL and read-only API token | Names hosts that are not in any NOG, and the members of each group |

Secrets are stored encrypted in Splunk under `storage/passwords`, realm `hypershield_adm`, and never in the app's files.

### Upgrade from 1.0.0

1. Upload `hypershield_adm-1.1.0.tgz` with Install app from file and tick Upgrade app.
2. On the Setup page press Save and refresh now. The refresh adds a namespace column to the NOG lookup. Until it runs, the Policy tab skips its namespace check.
3. If you use the CSV export, also copy the new `hs-goflow2/export_nogs.sh`, which writes a fourth column, `namespace`. Old files still load.

The upgrade keeps your settings, secrets and lookups. On Splunk 10.6.2.5 the drafts collection existed straight after the upgrade, without a restart. On other versions, restart Splunk if the Policy tab says the collection does not exist.

## Send Hypershield data to Splunk

Hypershield exports two streams from the enforcement points: syslog, with per-flow permit and deny records, and IPFIX, with connection-oriented flow records. You configure both in Timescape. A telemetry destination is one collector endpoint. A logging group connects destinations to follower clusters.

### Flow records (IPFIX) to the collector

1. In Timescape, go to **Operations ‣ Telemetry Destinations** and create a destination:
   * Type **IPFIX**
   * Protocol **UDP**
   * Hostname or IP: the collector host
   * Port **4739**
2. Go to **Operations ‣ Logging Groups** and create a logging group:
   * Type **IPFIX**
   * Destinations: the one you just created
   * Members: the follower clusters whose switches should export
   
   Save the group.
3. On the collector, check that records arrive: `sudo tcpdump -ni any udp port 4739`, and in Splunk `index=hypershield_flow | head 10`.

goflow2 can decode a record only after it has received the template for it, so expect template errors in its log after a restart, until each DPU has resent its templates. IPFIX over UDP requires exporters to resend their templates periodically (RFC 7011, section 8.4). The interval is set on the exporter.

### Policy logs (syslog) to Splunk

1. Run a syslog receiver that sends to Splunk. [Splunk Connect for Syslog (SC4S)](https://splunk.github.io/splunk-connect-for-syslog/main/gettingstarted/podman-systemd-general/) is Splunk's syslog container: it receives syslog and sends it to Splunk through the HTTP Event Collector (HEC), and runs on Podman or Docker. A syslog server that writes files for a universal forwarder also works. A UDP input on Splunk itself is fine for a lab.
2. In Timescape, create a telemetry destination: Type **Syslog**, Protocol **UDP** or **TCP**, and the receiver's host and port. The SC4S documentation advises UDP unless a message does not fit in one UDP packet.
3. Create a logging group of type **Syslog** with that destination and the same follower clusters.
4. Store the records in the index you set on the app's Setup page (default `hypershield`).
5. Check that the map can read them:
   ```
   index=hypershield "[FWPOLICY]" | table _time src_vrf src_ip dst_ip dst_port protocol decision policy
   ```
   The map reads these field names, and relies on Splunk's automatic key=value field extraction to produce them. The Hypershield guide does not document the syslog message format. If the columns are empty, add search-time field extractions for your syslog source type.

### Before you turn it on

* Where management traffic and data share a steered VRF, the DPU default deny also applies to the export traffic. The guide lists syslog and IPFIX export among the management flows that need allow rules.
* The guide warns that an older, statically named `smartswitch-log-config` or `smartswitch-flow-export-config` ConfigMap on a follower can stop the Timescape configuration from reaching switches. Its fix: remove the obsolete ConfigMap, reapply the telemetry configuration and check delivery.
* IPFIX covers only traffic the DPU inspects. Traffic switched inside one subnet does not reach it.

## Use the map

* **Application, VRF and time range.** The Application list ranks applications by their number of groups. A wider time range catches weekly and monthly jobs.
* **Group view and Host view.** Group view draws one box per NOG, NetBox name or unmapped IP. Host view draws every host.
* **Tiers.** NOG names are read as `<application>-<tier>`, for example `billing-app-lb` or `billing-db-servers`. The tier sets the leftmost column a group can take, and a group is always drawn to the right of the groups that call it:

  | Column | Tier suffixes |
  |---|---|
  | Clients | `users`, `clients`, `admins`, `quarantine`, `partner-<name>` |
  | Load balancers | `lb`, `app-lb`, `web` |
  | Application | `app`, `app-servers`, `app-subnet`, `api` |
  | Database load balancers | `db-lb` |
  | Databases | `db`, `db-servers`, `db-subnet` |
  | A row underneath, shared by all tiers | `common-services`, `shared`, `dns`, `ntp`, `internet`, `world` |

  `vms` and `vrf-any` also mark the application but set no column. For names that don't follow the pattern, add `nog,app,tier` lines on the Setup page under Application and tier overrides. The Policy tab prints these lines for its proposed NOGs, such as `invoice-clients-2,invoice,users`. Paste them there, so that each new group stays with its application on the map once it exists.
* **Lines.** Colour shows the DPU verdict: permit, policy log only, deny or dropped, or no policy log. Line width shows the number of distinct host pairs. A loop on a group is traffic between hosts of that group, such as database replication.
* **Details panel.** Click a node or a line to see members, ports, flows and the matched policy. Hover a node to trace what it talks to. The × in the panel's corner or the Hide details button hides the panel, and the map takes the full width. Show details brings it back. A click on a node or a line also brings it back, for that page only. Your browser remembers the choice you make with the button or the ×.
* **Download.** SVG and PNG save the map as it is drawn, without the fading around a selected node. The PNG is twice the screen size, up to 8,000 pixels a side. The file name and the title inside the file name the application, VRF and time range of the map on screen. Policy YAML opens the Policy tab and downloads the application's policy. If the saved draft cannot be read, for example while the KV store is down, the tab opens first and shows why, and Download YAML there saves the file.
* **PDF report.** One PDF with the map and the application's policy, from the button on the map toolbar or in the Policy tab. The app writes the file in the browser, on US Letter landscape pages:
  * Page 1: the map at twice screen size, the legend, and a list of the sections with their page numbers.
  * Then the policy: its summary and any problems with the draft or the NOG lookup, the checks, the rules table with every port and the catch-all row, and the proposed NOGs with their hosts.
  * An appendix with the YAML request body, as Download YAML saves it.

  With All applications selected, the report is the map with a note. The map is a picture in the file. The text uses the PDF's built-in Helvetica and Courier fonts, so characters outside Western European ones print as "?". NOG names are Kubernetes names, so they are not affected.
* **Print.** **Export ‣ Print** prints the map on the first landscape page, in the screen colours, and the Policy tab after it, with every port, all the checks and the catch-all row once at the end. With All applications selected, or while the policy is still loading, only the tab on screen prints. Save as PDF in the browser's print dialog gives a PDF in the screen's look. **Export ‣ Export PDF** produces an empty page for this dashboard; see [Caveats](#caveats).

![The map with the Details panel hidden](docs/screenshots/live-02-map-details-hidden.png)

The first two pages of a PDF report from Splunk 10.6.2.5:

![PDF report, page 1: the map, legend and contents](docs/screenshots/live-06-pdf-report-map.png)
![PDF report, page 2: the policy summary, checks and rules](docs/screenshots/live-07-pdf-report-policy.png)

## Build a policy

Pick an application, a VRF and a time range on ADM Map, then open the Policy tab. Choose a time range long enough to catch weekly and monthly jobs such as backups, since a dependency that never ran in the range gets no rule.

![The Policy tab in Splunk 10.6.2.5](docs/screenshots/live-03-policy-tab.png)

How the rules are built:

* One allow rule per consumer NOG and provider NOG, with every port seen between them. Rules reference NOGs by name (`networkRefs`).
* Tiers of the application that call the same provider on the same ports share one rule. The access is the same as separate rules.
* Traffic between hosts of one group, such as database replication, becomes a rule from the group to itself.
* Rules come in tier order: users, lb, app, db-lb, db, shared services, Internet.
* Denied flows are left out. Tick Include denied flows to add them.
* Each port is its own `protoPorts` entry, because the guide's REST examples show single ports only. Its capacity table, though, recommends ranges such as 8000-9000 over many single ports (p.168), so check rules with many ports. If you type a range in the editor, it is expanded, up to 64 ports. ICMPv6 is written as `ICMP`. Protocols with no `protoPorts` form, such as VRRP, are left out and listed in the checks.
* Hosts in no NOG are grouped by what they talk to, and hosts with the same NetBox name stay together, as on the map. Each group becomes a proposed NOG of /32 or /128 prefixes, named after the application: `invoice-clients`, `invoice-shared`, `invoice-internet`. The capacity table recommends larger prefixes where they fit, such as one /24 instead of 256 /32s. Rename the groups in the Proposed network object groups section, and create them in Hypershield before you upload the policy; a name that an existing NOG, another proposed NOG or a rule already uses is refused.

The table follows the policy table in Hypershield and Secure Workload, with one difference. Hypershield has no rank or priority field, so the order of the rules is what counts. The guide calls a rule shadowed when an earlier, broader rule matches all of its traffic, so that it is never evaluated (p.192). Use the arrows to reorder a rule, the pencil to edit it, and the copy and bin icons to copy or delete it. The On box keeps a rule in the draft but out of the file. Grouped shows one row per rule and Ungrouped one row per port.

The last row, Catch-all, shows the Hypershield default: traffic that matches no rule is denied, and that default rule cannot be removed (p.187). Nothing is written to the file for it.

The checks run while you edit:

| Check | Level |
|---|---|
| Policy name, namespace and labels are valid Kubernetes values | Error |
| Every referenced NOG is in the NOG lookup or is a proposed NOG | Error |
| Two proposed NOGs share a name, or a proposed NOG has the name of a different existing NOG | Error |
| An earlier rule with the opposite action matches all of a rule's traffic, so the rule is never reached (p.192) | Error |
| A rule pairs an IPv4-only group with an IPv6-only group, which Hypershield leaves Pending (p.178) | Error |
| More than 4,096 rules (p.167) or a body over 1.5 MB (p.177) | Error |
| An earlier rule already covers a rule, or an earlier rule with the opposite action covers part of it | Warning |
| A referenced NOG is in another namespace than the policy | Warning |
| A destination port is 32768 or higher, which can be return traffic logged as a new flow | Warning |
| More than 1,000 rules, more than 64 ports in one rule, or the map search hit its 5,000-row limit | Warning |
| A dependency uses only protocols with no `protoPorts` form, such as VRRP | Warning |
| The NOG lookup could not be read, so the reference, namespace and IPv4/IPv6 checks are off | Warning |
| NOGs to create first, proposed NOGs that now exist, denied flows left out, ICMPv6 written as ICMP, TCP or UDP records with no port | Note |

The checks do not cover the other capacity limits on p.167: source prefixes, destination groups and port combinations per policy.

**Drafts.** Save draft keeps the draft in the KV store, one per application and VRF, with who saved it and when. Everyone can open a draft; the admin, power and sc_admin roles can save and delete. Other users see the reason when Save fails.

When you reopen a draft, the tab lists the dependencies in the current map data that the draft does not allow:
* Proposed NOGs are compared by their hosts, not their names. A new host is listed even when a fresh build would give its group a name the draft already uses.
* Add them appends rules for them. A group whose name the draft uses for other hosts gets a new name.
* Ignore them keeps them out of the list for that draft, and Show them again brings them back.
* A proposed NOG created in Hypershield since then, with the same hosts, is recognised from the NOG lookup and left out of the NOG download.

If someone else saved the same draft after you opened it, Save asks before it replaces their version. Unsaved edits survive a switch to another application and back. Leaving the page with unsaved edits asks first.

Page numbers refer to the [Hypershield 10.0 user guide PDF](https://www.cisco.com/c/dam/en/us/td/docs/security/hypershield/v10-0-0/user-documentation/hypershield.pdf).

## Upload a policy to Hypershield

Download YAML sits in the Policy tab's top bar. The Export section at the bottom of the tab has every format:

| Download | Use |
|---|---|
| `<name>.json` | Request body for `POST /api/hs/v1/policies` |
| `<name>.yaml` | The same content as YAML, with a comment header |
| `<name>-nogs.json` | The proposed NOGs as a JSON array. Post each item to `/api/hs/v1/network-object-groups` |
| `<name>-nogs.yaml` | The same NOGs, one YAML document each |
| `<name>-rules.csv` | The rules table with evidence and check results |
| `adm-report-<application>-<vrf>-<date>.pdf` | The PDF report: the map and the policy in one file, to review or share |

The guide says to change policies and NOGs only through Timescape or its REST API, not with kubectl. The API takes JSON. A successful POST records the desired state, so check the deployment status afterwards.

```
TIMESCAPE_API=https://<timescape-host>/api/hs/v1
TOKEN=<OIDC token your deployment accepts, for a policy_manager or admin identity>

# 1. Proposed NOGs first. Each call prints the response, then the HTTP status.
#    409 means a NOG with that namespace and name exists.
jq -c '.[]' invoice-allow-nogs.json | while read -r nog; do
  curl -sS -w '\nHTTP %{http_code}\n' -X POST "$TIMESCAPE_API/network-object-groups" -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" -d "$nog"
done

# 2. The policy. HTTP 201 returns the policy, its Location and an ETag.
curl -sS -w '\nHTTP %{http_code}\n' -X POST "$TIMESCAPE_API/policies" -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" -d @invoice-allow.json

# 3. Deployment status: inSync, pending, outOfSync or unknown.
curl -sS "$TIMESCAPE_API/policies/hypershield/invoice-allow?includeStatus=true" -H "Authorization: Bearer $TOKEN"
```

To replace a policy that already exists, send `PUT /api/hs/v1/policies/<namespace>/<name>` with only the `labels` and `spec` from the file, and the ETag from a GET in an `If-Match` header. Without `If-Match` the API returns HTTP 428. HTTP 412 means someone changed the policy in between.

Before you rely on the allow-list:

* Order matters. A broad rule that matches the same traffic first, such as a VRF-wide `0.0.0.0/0` allow, makes the narrower application rules ineffective (p.18, p.192). The guide does not say how separate policies are ordered against each other.
* In a shared VRF the DPU default deny also covers management traffic. Keep allow rules for the follower-to-switch channel, syslog and IPFIX export, DNS, Timescape and the OIDC provider (p.28). This app's own IPFIX and syslog feeds are on that list.
* The guide shows the REST body and refers to the Timescape public API reference for the complete contract (p.183). That reference was not available for this build. Two details come from outside the guide: proposed NOGs carry their VRF as `spec.virtualNetwork.vrfs`, the field the context refresh reads from the NOG API, and ICMPv6 is written as `ICMP`. Compare one export with a policy and a NOG from your own Timescape before the first upload.

## Scale out ingestion

The pipeline has three places to scale: the collectors that receive IPFIX, the forwarders that send their files to Splunk, and the syslog path. Measure your record rate first. A short `tcpdump` capture on the collector port, or the event count of `index=hypershield_flow` per minute, gives the numbers to plan with.

### More capacity on one collector

* **More sockets.** goflow2 can open several sockets on one port: `-listen 'netflow://0.0.0.0:4739?count=4'`. To use it, add `?count=4` to the `-listen` value in `/etc/systemd/system/hs-goflow2.service`, then run `sudo systemctl daemon-reload && sudo systemctl restart hs-goflow2`. For the container, change the `-listen=` line in `docker-compose.yml` and run `docker compose up -d`. The kernel spreads the packets across the sockets by a hash of source and destination address and port, so one exporter's packets all land on the same socket.
* **Bigger receive buffers.** UDP drops packets when the receive buffer is full. Check with `netstat -su` and look at the receive buffer errors. To raise the limits, for example:
  ```
  sudo sysctl -w net.core.rmem_max=33554432 net.core.rmem_default=33554432
  ```
  Make it permanent in `/etc/sysctl.d/`. In goflow2 issue #152 about UDP drops, a project member suggested a larger `net.core.rmem_max`, checking the sockets with `ss -ulpn`, a higher `count`, and scaling out, for example with ECMP. The issue was closed without a confirmed fix.
* **Watch it.** goflow2 exposes Prometheus metrics.

### More collectors

IPFIX templates belong to one exporter: a Template ID is unique only within the transport session and observation domain that sent it (RFC 7011, section 3.4.1). A collector that receives an exporter's data but not its templates cannot decode it. So keep each DPU on one collector:

* **Split by logging group (no load balancer).** Create one telemetry destination per collector host. Then create one IPFIX logging group per set of follower clusters, each with its own destination. Logging groups are assigned per follower cluster, so this spreads the switches across collectors.
* **Or put a UDP load balancer in front.** It must hash on the source address, so each exporter always reaches the same collector, and it must not rewrite the source address. goflow2 records the packet's source address as `sampler_address`, which the app keeps as the DPU that saw the flow. ECMP routing to several collectors works the same way, as long as the hash keeps each exporter on one collector.

Each collector host runs a universal forwarder with the app's file monitor. A forwarder spreads its data across the indexers in its `outputs.conf` server list, switching every 30 seconds by default (`autoLBFrequency`). `autoLBVolume` switches by volume instead.

### Beyond files

The goflow2 README advises its JSON format only for small volumes, and recommends Kafka and protobuf for a larger production setting. The app parses goflow2 JSON lines as source type `hs:ipfix:json`. To keep that parsing, have goflow2 write JSON to Kafka:
```
goflow2 -listen 'netflow://0.0.0.0:4739?count=4' -mapping /etc/goflow2/mapping.yaml -format=json \
  -transport=kafka -transport.kafka.brokers=<broker:9092> -transport.kafka.topic=hypershield-flows
```
Then send the topic to Splunk with Splunk Connect for Kafka:

| Setting | Value | Why |
|---|---|---|
| `splunk.indexes` | `hypershield_flow` | The index the edge summary reads |
| `splunk.sourcetypes` | `hs:ipfix:json` | The app's parsing for goflow2 JSON |
| `splunk.hec.raw` | `true` | The raw HEC endpoint runs the full parsing pipeline, so the source type's line breaking and timestamp rules apply |
| `splunk.hec.raw.line.breaker` | a newline (`"\n"` in the connector's JSON configuration) | The connector appends it to every Kafka record, and the source type breaks events on newlines |
| `splunk.hec.uri` | the HEC URIs of your indexers | The connector spreads the data across them round robin |

Protobuf would need a consumer that turns the records into the same JSON fields first. None of this has been tested with the app.

### Syslog at scale

The SC4S documentation recommends no load balancer between the syslog sources and SC4S. For HA it recommends multi-node clustering of the container environment. Behind SC4S, it recommends HEC endpoints on the indexers, not on heavy forwarders, behind a load balancer set to HTTPS round robin without sticky sessions. SC4S's own load balancing across HEC endpoints is an option with 10 or fewer indexers whose HEC is used only for syslog.

### Splunk searches and retention

* The edge summary search runs every 15 minutes over the previous 15 minutes of `index=hypershield_flow`. If it starts to run long, check its run time in the Job Inspector and add search capacity.
* The map reads only the summary, and stops at 5,000 rows. With more, pick a VRF or a shorter time range.
* Retention is 14 days for `hypershield_flow` and one year for `hypershield_adm`, set in the app's `indexes.conf`. Change it in `local/indexes.conf` on the indexers.

## Caveats

**Hypershield policy export**
* The export follows the REST examples in the Hypershield 10.0 guide. The full API reference was not available, so `spec.virtualNetwork.vrfs` on proposed NOGs and `ICMP` for ICMPv6 are unconfirmed. Compare one export with your Timescape before the first upload.
* Each port is a separate `protoPorts` entry, and proposed NOGs use one /32 or /128 per host. The guide recommends ranges and larger prefixes to save capacity. The checks cover the rule count and body size, not the other capacity limits on p.167.
* "First match decides" is inferred from the guide's description of shadowed rules. The guide does not describe the matching algorithm, or how separate policies are ordered.
* The tab reads the NOG lookup once per page load. Reload the page after a context refresh.

**Data**
* A dependency that did not run in the time range gets no rule.
* IPFIX covers only traffic the DPU inspects. Some DPU builds do not export the VRF name, and then proposed NOGs have no VRF scope.
* The map stops at 5,000 summary rows.
* The demo data has no DPU policy logs.

**Splunk**
* **Export ‣ Export PDF** produces an empty page for ADM Map. Splunk generates that PDF on the server without the dashboard's JavaScript. Its PDF generation does not support forms, the dark theme or custom visualizations, and ADM Map is a dark-theme form drawn by its own JavaScript. Splunk also lists PDF export from classic Simple XML dashboards as deprecated since 9.4.0. Use the app's **PDF report** button, or **Export ‣ Print**, instead. Schedule PDF Delivery uses the same server-side PDF generation.
* The dashboard is classic Simple XML with custom JavaScript, which Dashboard Studio does not run.
* Splunk Cloud installs the app only after vetting. AppInspect 4.4.0 reports no failures for the cloud, private_victoria and private_classic tags. The app has not been run on a Splunk Cloud stack.
* Tested on Splunk 10.6.2.5. Other versions in the requirements have not been tested.
* The context refresh was tested on Python 3.13; 3.14 has not been tested.
* Browsers tested: Chromium and the browser built into the Claude desktop app. Firefox and Safari have not been tested.

**Demo**
* On Apple Silicon the Splunk image runs under emulation and starts slowly. The KV store worked in the test run.

## Troubleshooting

| Symptom | Check |
|---|---|
| No IPFIX records | `systemctl status hs-goflow2` and `tcpdump -ni any udp port 4739` on the collector. Check that the destination is in an IPFIX logging group with the right follower clusters |
| goflow2 logs "template error" | Normal after the collector starts, until each DPU has resent its templates |
| Map is empty | The edge summary runs at minute 1, 16, 31 and 46. Check `index=hypershield_adm source=hs_adm_edges` |
| Groups show as bare IPs | Look at the Context refresh log on the Setup page for an error |
| A hop is missing | IPFIX only covers traffic the DPU inspects. Traffic switched inside one subnet does not reach the DPU |
| VRF field is empty | The switch runs a DPU build that does not export the VRF name. Upgrade the DPU firmware. Proposed NOGs then have no VRF scope, and the checks say so |
| No policy names on the map | Run the `[FWPOLICY]` search under [Policy logs](#policy-logs-syslog-to-splunk) and check the syslog index on the Setup page |
| Splunk keeps showing "App configuration" after Setup | Fixed in 1.1.0. In 1.0.0 one REST call of the Setup page failed on Splunk 10.6 |
| Export PDF gives an empty page | Splunk cannot render this dashboard as a PDF. Use the PDF report button on the map toolbar or in the Policy tab, or Export ‣ Print and Save as PDF |
| PDF report says the policy is still loading | The draft or the NOG lookup was still being read. Press PDF report again a moment later |
| Policy tab says the NOG lookup is empty | Set a NOG source on the Setup page and press Save and refresh now. Until then every reference shows as missing |
| A rule says there is no network object group with that name | The name is not in the NOG lookup. Correct it, create the NOG in Hypershield, or run the context refresh |
| Policy tab says the NOG lookup could not be read | The reference, namespace and IPv4/IPv6 checks are off until it can. Run Save and refresh now on the Setup page, and check that the `hs_nog_members` lookup exists |
| Policy tab says the map search failed | The tab builds only from a search that succeeded. The map's status line shows the failure; change the time range or the inputs to run it again |
| Drafts are unavailable | The KV store is down. Run `$SPLUNK_HOME/bin/splunk show kvstore-status`. The tab reads the draft again when you open the tab again or come back to the application |
| Policy tab says the collection `hs_adm_policy_drafts` does not exist | Splunk has not created it from the app's `collections.conf` yet. Restart Splunk after installing or upgrading the app |
| Save says it needs write access | Give the role write permission on the `hs_adm_policy_drafts` collection, or save as an admin, power or sc_admin user |
| The policy has fewer rules than the map has lines | Lines from several tiers to one service merge into one rule, denied flows are left out, and protocols without a `protoPorts` form are listed in the checks |

## Objects the app creates

| Object | Name |
|---|---|
| Indexes | `hypershield_flow` (raw IPFIX, 14 days), `hypershield_adm` (edge summary and refresh log, 1 year) |
| Source types | `hs:ipfix:json`, `hs:adm:refresh` |
| Scheduled search | `Hypershield ADM - 15m edge summary` |
| Macros | `hs_adm_flow_index`, `hs_adm_summary_index`, `hs_adm_policy_logs`, `hs_adm_enrich`, `hs_adm_pairs(1)` |
| Lookups | `hs_nog_members` (with a namespace column since 1.1.0), `hs_ip_names`, `hs_app_map` (created and rebuilt by the context refresh, kept across upgrades), and `hs_adm_policy_drafts` over the KV store |
| KV store collection | `hs_adm_policy_drafts`, one record per application and VRF. Read for everyone, write for admin, power and sc_admin |
| Inputs | File monitor on `/var/log/goflow2/flows.json`, scripted input `hs_adm_refresh.py` |
| Settings | `hs_adm.conf`, replicated across a search head cluster by `server.conf` |

## Build and test

```
./build.sh                                        # dist/hypershield_adm-<version>.tgz, dist/hs-goflow2-1.0.1.tgz, SHA256SUMS
node --test test/unit/core.test.js                # policy logic
node --test test/unit/pdf.test.js                 # the PDF writer, read back with qpdf and poppler
python3 -I -B test/unit/test_refresh.py           # context refresh
node --expose-internals test/unit/es5check.js     # the dashboard scripts stay ES5
node test/e2e/policy_e2e.js                       # map and Policy tab in a browser
node test/e2e/edge_e2e.js                         # failure paths
node test/e2e/fallback_e2e.js                     # the map still works if the Policy tab cannot load
```

`build.sh` needs GNU tar for reproducible archives. On macOS, install it with `brew install gnu-tar`, and the script uses `gtar`.

The tests need Node 18 or later and Python 3 with PyYAML and jsonschema, and the PDF tests need qpdf and poppler's `pdfinfo`, `pdftotext` and `pdfimages`. The browser tests also need Playwright with Chromium (`npm install`, then `npx playwright install chromium`) and poppler's `pdfinfo` and `pdftotext`. `npm test` runs the unit tests and `npm run test:browser` the browser tests. These run the dashboard in a harness that imitates Splunk Web's dashboard JavaScript (see `test/harness/README.md`), and write screenshots, downloads and PDFs to `test/out/`. [TESTING.md](TESTING.md) has the results, including the live run on Splunk 10.6.2.5 and AppInspect.

## Sources

* Cisco Hypershield 10.0 user guide: [HTML](https://www.cisco.com/c/dam/en/us/td/docs/security/hypershield/v10-0-0/user-documentation/hypershield.html) and [PDF](https://www.cisco.com/c/dam/en/us/td/docs/security/hypershield/v10-0-0/user-documentation/hypershield.pdf). Pages used: Logging and observability, Manage telemetry destinations, Manage logging groups, VRF management traffic, Security policies (Evaluation and rule order), Manage security policies, Manage network objects, and the capacity and glossary pages cited by page number.
* goflow2: [README](https://github.com/netsampler/goflow2) and [issue #152 on UDP drops](https://www.github.com/netsampler/goflow2/issues/152).
* [RFC 7011, IPFIX protocol](https://www.rfc-editor.org/rfc/rfc7011): sections 3.4.1, 8.4 and 9.3.
* Vincent Bernat, [Using eBPF to load-balance traffic across UDP sockets with Go](https://vincent.bernat.ch/en/blog/2026-reuseport-ebpf-go) (January 2026), on how `SO_REUSEPORT` hashing keeps one exporter on one socket.
* Splunk documentation: [Set up load balancing](https://help.splunk.com/en/data-management/forward-data/forwarding-and-receiving-data/10.6/perform-advanced-configuration/set-up-load-balancing) for forwarders, [Deploy and run Splunk Enterprise inside a Docker container](https://help.splunk.com/en/splunk-enterprise/get-started/install-and-upgrade/10.6/install-splunk-enterprise-in-virtual-and-containerized-environments/deploy-and-run-splunk-enterprise-inside-a-docker-container), [Generate dashboard PDFs](https://help.splunk.com/en/splunk-enterprise/create-dashboards-and-reports/simple-xml-dashboards/10.6/manage-and-share-dashboards/generate-dashboard-pdfs), [Specify Python compatibility](https://dev.splunk.com/enterprise/docs/developapps/python-compatibility/specify-python-compatibility) and [Data ingestion parameters for Splunk Connect for Kafka](https://help.splunk.com/en/data-management/integrate-data-with-add-ons/splunk-connect-for-kafka/2.2/overview/data-ingestion-parameters-for-splunk-connect-for-kafka).
* Splunk Community: [Note about how HEC events are parsed based on the endpoint](https://community.splunk.com/t5/Getting-Data-In/Note-about-how-HEC-events-are-parsed-based-on-the-Endpoint/m-p/762318), on the raw and event endpoints.
* Splunk Connect for Syslog: [Podman and systemd setup](https://splunk-connect-for-syslog.readthedocs.io/en/main/gettingstarted/podman-systemd-general/) and [Getting started](https://splunk.github.io/splunk-connect-for-syslog/2.29.0/gettingstarted) (version 2.29 documentation), for the architecture and load-balancing advice.
* Podman: [Podman 5.6 Released: Rosetta Status Update](https://blog.podman.io/2025/08/podman-5-6-released-rosetta-status-update/) and [Troubleshooting Podman on macOS](https://podman-desktop.io/docs/troubleshooting/troubleshooting-podman-on-macos).
* GitHub Docs: [Licensing a repository](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/licensing-a-repository).
