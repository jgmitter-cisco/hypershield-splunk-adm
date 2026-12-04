# Test report for hypershield_adm 1.1.0 (build 14)

Tested on 2026-12-04 in three places:

| Where | What ran | Result |
|---|---|---|
| Linux workspace, headless Chromium | Unit tests and browser tests of the map and the Policy tab in a harness that imitates Splunk Web | All pass |
| Splunk Enterprise 10.6.2.5 in a container on an Apple Silicon Mac | Install, upgrade from 1.0.0, Setup, context refresh, map, Policy tab, drafts, downloads, a read-only user | All pass, after the fixes listed below |
| Splunk AppInspect 4.4.0, precert mode | Tags cloud, private_victoria and private_classic | No failures, no errors |

No Hypershield deployment was available, so the Hypershield side (telemetry export, the REST API, policy upload) was not tested. See [Not tested](#not-tested).

## Harness tests

Node 22.23, Python 3.13 with PyYAML 6.0.3 and jsonschema 4.26, Playwright 1.63 with Chromium 158, qpdf and poppler 24.02. The harness in `test/harness/` runs the dashboard script without Splunk. It provides the require.js loader, `splunkjs/mvc`, the search manager, token models, the REST service and the KV store.

| Suite | Checks | Result |
|---|---|---|
| Policy logic (`test/unit/core.test.js`) | 34 | Pass |
| PDF writer, each file read back with qpdf, pdfinfo, pdftotext and pdfimages (`test/unit/pdf.test.js`) | 10 | Pass |
| Context refresh (`test/unit/test_refresh.py`) | 5 | Pass |
| Map and Policy tab in a browser (`test/e2e/policy_e2e.js`) | 41 | Pass |
| Failure paths, one fresh page each (`test/e2e/edge_e2e.js`) | 7 | Pass |
| Map keeps working when the Policy tab cannot load (`test/e2e/fallback_e2e.js`) | 1 | Pass |
| ES5 syntax of the dashboard scripts (`test/unit/es5check.js`) | 5 files | Pass |

The browser test loads modules the way stock require.js does, and ends with zero page errors and zero console errors.

### Test data

`test/fixtures/invoice.js` models an Invoice application: campus users and jump hosts call the app load balancer, then lb to app to db-lb to db, plus database replication, DNS, NTP and the Internet. It also holds cases a real network produces:

* two clients and a backup server in no NOG, and a public address outside the Internet NOG
* a denied flow, and return traffic recorded on port 51544
* VRRP between the two load balancers, which has no `protoPorts` form
* SSH seen only in DPU policy logs
* an NTP NOG in another namespace

### What the tests cover

**Rule building**
* 14 rules in tier order, with merged tier rules, a self rule for replication and three proposed NOGs.
* Denied flows left out and added back. VRRP reported as left out.
* The application and tier rules in `hs_adm_policy_core.js` match the map's own functions, and the map's row conversion matches 1.0.0.

**Checks**
* Policy name, namespace and labels.
* Missing NOGs, rules without ports, All traffic, and IPv4 paired with IPv6.
* Ephemeral ports, more than 64 ports, and the row limit.
* Rules never reached, rules that add nothing, partial overlap, and cover through a wider CIDR in any VRF.

**Output**
* The JSON body passes a JSON Schema that allows only the fields in the guide's REST examples.
* The YAML parses with PyYAML to exactly the JSON. Sixty strings YAML could misread (`yes`, `on`, `1e3`, `12:30`, dates, `#`, quotes, newlines) stay strings.
* CSV quoting is correct, and cells that look like formulas are prefixed.

**Editor and drafts**
* Edit, add, delete, reorder and copy rules. Rename a proposed NOG, with names in use refused.
* Save, reload and reopen a draft. Dependencies the draft does not allow are found, and Ignore, Show them again and Add them work.
* Delete draft, a KV store outage, a missing collection, and a KV record for another application under the same key.
* Typing in a field and clicking a download at once still downloads.

**Map features**
* The Details panel hides, stays hidden after a reload, and reopens on a click without changing the remembered choice.
* SVG and PNG downloads: the SVG parses as XML, and the PNG is twice the map size. The file has no fading from a selected node.
* Names with an emoji where the label is cut, and names with a control character, still give a valid SVG and a PNG.
* After a failed search for another VRF, a download is still named and titled for the map on screen.
* Export ‣ Print: the map alone on landscape page 1, then the policy from page 2. The policy pages have every port, every check, rule numbers as text, and the catch-all row once.
* Policy YAML on the map downloads the policy, and is disabled for All applications.

**PDF report**
* From the map toolbar and from the Policy tab: one valid PDF (qpdf), US Letter landscape. The map is a JPEG at twice its size, and the title and contents are on page 1. The policy name, the summary, the checks, the rules with their ports and service names, the proposed NOGs with host names, the catch-all row and the YAML appendix follow.
* All applications: the map page with a note instead of a policy. A failed map search: no file, and the status line says why.
* The writer on its own:
  * 300 rules make 18 pages in 28 ms, with the header row on every page that has rules.
  * A rule with 900 ports continues on the next page.
  * Names with emoji and Chinese characters print as "?", and parentheses and backslashes survive.
  * Port labels and the commas between them never break across lines.
* The time range and the generation time on page 1 carry their time zones.

**Context refresh**
* A 1.0.0 CSV without the namespace column still loads.
* A CSV with the column, and the REST API path with paging, record namespaces.

## Live test on Splunk 10.6.2.5

Splunk Enterprise 10.6.2.5, from the `splunk/splunk:latest` image, ran in Podman on an Apple Silicon Mac, under emulation because the image is x86-64 only. Pages were opened in the browser built into the Claude desktop app. Data: the Invoice demo from `demo/`.

| Check | Result |
|---|---|
| 1.0.0 installed, then upgraded to 1.1.0 | Settings, secrets and lookups kept |
| Drafts collection after the upgrade | Present without a restart |
| Setup page: Save and refresh now | App marked as configured. Failed in 1.0.0 on this version, fixed in 1.1.0 |
| Context refresh | Runs on `/opt/splunk/bin/python3.13` and adds the namespace column |
| ADM Map | Draws the Invoice application, including the loops for traffic inside a group |
| Policy tab | Builds 13 rules from the demo data. Shows the namespace warning once the refresh has run |
| Save draft, reload, reopen | Draft reopened with its edits |
| Save as a user without write access to the collection | HTTP 403, with the message that saving needs write access |
| SVG, PNG and Policy YAML downloads | SVG 1610 x 686 with a viewBox and 39 text elements, PNG 3220 x 1372, YAML with 13 rules that passes the schema |
| Hide details and Show details | Works, and the choice survives a reload |
| Print layout | The print styles applied in Splunk Web show only the map. The browser's print dialog was not used |
| Static files after an upgrade | The Policy tab's files load from the build-numbered path `/en-US/static/@<splunk build>-<app build>/app/hypershield_adm/` |
| Browser console | No errors from the app. Three HTTP 404 messages also appear on Splunk's own Reports page, so they come from Splunk Web |

Build 12, with the fixes from the second review, was then installed over build 11 with `demo/load-demo-data.sh`, through REST and without a restart:

| Check | Result |
|---|---|
| Demo loader on the running container | Upgraded the app, found the NOGs, and left the 30 demo edges from the earlier run alone, so none are counted twice. Its first-install path, on a fresh container, has not been run. The version in the repository also checks for the app's indexes and for search errors. Those checks ran against a stand-in server, and the Splunk responses they read (HTTP 404 for a missing index, HTTP 200 with ERROR messages for a failed search) were confirmed on this instance |
| Static files | Loaded from `/en-US/static/@b07ce3b48d58-12/app/hypershield_adm/` |
| SVG with a node selected | 28 elements faded on screen, none in the file. The file parses as XML |
| PNG | 3220 x 1372 |
| Policy YAML on the map | Downloaded in the click: the saved draft, 13 rules |
| Policy tab with the print styles applied | Every port of the 3 rules with several ports, rule numbers in the checks, every check, and the catch-all row once, in the same 8 columns as the header |
| Map with the print styles applied | 1243 x 530 pixels, inside the 175 mm height limit |
| Details panel | A click on a node reopened the hidden panel without changing the remembered choice |
| HTTP errors | Only Splunk Web's own three 404s for `conf-limits/structured_data_service` |

Builds 13 and 14 add the PDF report and print the map and the policy together. Build 13 was installed with `demo/load-demo-data.sh`; build 14 went in through the same REST call (`POST /services/apps/local`, `update=true`), without a restart:

| Check | Result |
|---|---|
| Static files | Loaded from `/en-US/static/@b07ce3b48d58-14/app/hypershield_adm/`, including `hs_adm_pdf.js` |
| PDF report from the map | A valid PDF (qpdf): 6 US Letter landscape pages, with the map as a 3220 x 1372 JPEG. It holds the saved draft invoice-zero-trust with its 13 rules, the checks, the 3 proposed NOGs and the YAML appendix |
| PDF report from the Policy tab | The same 6-page report |
| Time zones on page 1 (build 14) | "Map data from 2026-12-03 19:00 to 2026-12-04 19:03 UTC+00:00 · generated 2026-12-04 14:03 UTC-05:00 by admin" |
| Export ‣ Print, with the print styles applied | The map, then the policy from a new page with all 13 rules. The combined layout is gone again after printing |
| Downloads in the desktop app's browser | Every PDF report reached the Downloads folder. One took a few seconds to appear |

Screenshots from this run are in `docs/screenshots/`: the 1.0.0 map, the 1.1.0 map, the map with the Details panel hidden, the Policy tab, the print layout, the read-only user's Save message, and the first two pages of a build 14 PDF report.

## AppInspect

Splunk AppInspect 4.4.0, `--mode precert`, run with `demo/appinspect.sh`.

| Package | Tag | Failures | Errors | Warnings | Skipped | Passed |
|---|---|---|---|---|---|---|
| 1.0.0 | cloud | 1 | 0 | 7 | 0 | 131 |
| 1.0.0 | private_victoria | 1 | 0 | 7 | 0 | 130 |
| 1.0.0 | private_classic | 1 | 0 | 7 | 0 | 131 |
| 1.1.0, build 12 | cloud | 0 | 0 | 4 | 1 | 137 |
| 1.1.0, build 12 | private_victoria | 0 | 0 | 4 | 1 | 136 |
| 1.1.0, build 12 | private_classic | 0 | 0 | 4 | 1 | 137 |
| 1.1.0, build 13 | cloud | 0 | 0 | 4 | 1 | 137 |
| 1.1.0, build 13 | private_victoria | 0 | 0 | 4 | 1 | 136 |
| 1.1.0, build 13 | private_classic | 0 | 0 | 4 | 1 | 137 |
| 1.1.0, build 14 | cloud | 0 | 0 | 4 | 1 | 137 |
| 1.1.0, build 14 | private_victoria | 0 | 0 | 4 | 1 | 136 |
| 1.1.0, build 14 | private_classic | 0 | 0 | 4 | 1 | 137 |

The 1.0.0 failure is `check_scripted_inputs_python_required`: the scripted input did not set `python.required`. Build 13 added `hs_adm_pdf.js`, and no check flags it. Build 14, the release in `dist/`, gives the same result.

The warnings that remain need no change:

| Check | What AppInspect says |
|---|---|
| `check_for_splunk_js` | Telemetry on apps that use SplunkJS. "Please ignore this warning as it has no impact to your Splunk app." |
| `check_for_python_script_existence` | A reminder about Python 2 and 3 compatibility. The script runs on Python 3 only |
| `check_for_scripted_inputs` | The app has a scripted input. "No action required." |
| `check_collections_conf` | The app has a collections.conf. "No action required." |

One check is skipped: `check_for_valid_package_id` needs an `app.manifest`, which the app does not have.

## Performance

Timed in Node 22 on synthetic policies, the checks compare every rule with every earlier rule:

| Rules | Checks | Dependencies the draft does not allow |
|---|---|---|
| 1,000 | 152 ms | 113 ms |
| 2,000 | 489 ms | 627 ms |

The browser tests used up to 15 rules, so drawing a table of thousands of rows was not timed. The review's probe exported a host view with 2,400 extra hosts (21,797 SVG elements) as SVG and PNG.

## Problems found and fixed

Found by the harness tests:
1. A wrong module path in `hs_adm_policy.js` that would have broken the Policy tab in Splunk.
2. A click lost when a field edit re-rendered the panel under the pointer.
3. Page errors in the NOG chip input.
4. A false IPv4/IPv6 error on a rule with no provider.
5. Console errors from 1.0.0 for edges into the shared services row.

Found by the first independent review:
* NOG names such as `constructor` and `__proto__` broke the checks.
* A proposed NOG could be renamed to a name already in use, and a damaged draft with two NOGs of one name could not be repaired.
* A failed map search left the rules of the previous search on screen.
* An unreadable NOG lookup flagged every reference as missing.
* A KV record for another application under the same key could be opened.
* The rule editor could open twice and leave the page blocked.
* A rule selection carried over to another application.

Found on Splunk 10.6.2.5:
* The Setup page's reload call failed with HTTP 400, so the app never left the Setup page. This is a 1.0.0 bug.
* After an upgrade, browsers kept the old Policy tab files from their one-year cache.
* A missing draft logged an HTTP 404 console error.
* AppInspect failed 1.0.0 on `python.required`, and warned about the app version, replication of `hs_adm.conf` and object access for `sc_admin`. 1.1.0 fixes all four.

Found by the second review, of the map features:
* SVG and PNG kept the fading around a selected node, and could catch a fade half way.
* Printing the Policy tab dropped every port after the first, dropped rule numbers from the checks, and repeated the catch-all row on every page.
* A name with an emoji at the label cut stopped the PNG, and a control character made the SVG invalid.
* A tall map printed across several pages.
* After a failed search for another VRF, downloads were named for that VRF.
* Smaller issues with focus, a stale prompt after leaving the tab, and lookups and drafts that were not read again.

Found by the new tests while the PDF report was built:
* Blank lines in wrapped text were lost.
* A comma between two port labels could start the next line.

Found by reading the report from the live Splunk:
* Page 1 gave the map's time range without a time zone, next to a generation time with one (18:59 beside 13:59 UTC-05:00). Build 14 writes the zone for both. The map's print heading and the SVG title now carry it too.

The second review's probes still flag two behaviours, both deliberate:
* **Policy YAML while the KV store is down** opens the tab and shows why before you download, instead of downloading at once. Without the store, the saved draft cannot be read, and fresh rules could differ from it.
* **After a failed search**, SVG and PNG still save the map on screen. The file is named and titled for the search that drew it.

## Not tested

* **Hypershield.** No telemetry export, no REST API and no policy upload. Three details are not in the guide: `spec.virtualNetwork.vrfs` on proposed NOGs, `ICMP` for ICMPv6, and whether `labels` is required. Compare one export with `GET /api/hs/v1/policies/<namespace>/<name>` and `GET /api/hs/v1/network-object-groups/<namespace>/<name>` before the first upload.
* **Real IPFIX and syslog.** The live test used demo edges and no DPU policy logs. The goflow2 collector was not run against a DPU.
* **Other Splunk versions and topologies.** Only Splunk 10.6.2.5 on one server. Not a search head cluster, an indexer cluster, a universal forwarder or Splunk Cloud.
* **The browser's print dialog.** The print layout was checked with Chromium's PDF output in the harness and with the print styles applied in Splunk Web, not by printing from Splunk.
* **Firefox and Safari.** Only Chromium-based browsers.
* **Other PDF readers.** The PDF report was read back with qpdf and poppler, and its pages were looked at as images. It was not opened in Adobe Acrobat or macOS Preview.
* **Python 3.14** for the context refresh. Python 3.13 only.
* **The harness and the build number.** The harness serves the build-numbered path from the same folder, so the browser tests check the module id, not the URL. The URL was checked on the live Splunk.

## Rerun

```
node --test test/unit/core.test.js
node --test test/unit/pdf.test.js
python3 -I -B test/unit/test_refresh.py
node --expose-internals test/unit/es5check.js
node test/e2e/policy_e2e.js
node test/e2e/edge_e2e.js
node test/e2e/fallback_e2e.js
```

The browser tests write their screenshots, downloads and PDFs to `test/out/`.
