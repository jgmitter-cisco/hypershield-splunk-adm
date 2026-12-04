# Changelog

## hypershield_adm 1.1.0 (build 14), hs-goflow2 1.0.1

### Added

**Policy tab on ADM Map**
* Builds an ordered list of allow rules between NOGs from the selected application's dependencies.
* Has a rule editor and checks.
* Downloads the Hypershield 10.0 request body for `POST /api/hs/v1/policies` as YAML or JSON.

**Policy drafts and NOGs**
* Proposed NOGs for hosts that are in no NOG, downloadable as NOG request bodies.
* Policy drafts in the KV store collection `hs_adm_policy_drafts`, with a KV lookup definition of the same name.
* A `namespace` column in the `hs_nog_members` lookup, filled from the REST API or from the CSV export.
* `export_nogs.sh` writes a fourth CSV column, `namespace`.

**PDF report**
* A PDF report button on the map toolbar and in the Policy tab. It downloads one PDF with the map and the application's policy, written in the browser by the new `hs_adm_pdf.js`:
  * Page 1: the map, the legend and the page numbers of the sections.
  * Then the policy: summary, checks, the rules table with every port, the catch-all row and the proposed NOGs.
  * An appendix with the YAML request body.
* Splunk's own Export ‣ Export PDF cannot render ADM Map, because Splunk builds that PDF on the server without the dashboard's JavaScript.

**Map**
* Hide details and Show details buttons, plus a × in the Details panel, so the map can use the full width. The browser remembers the choice.
* SVG and PNG downloads of the map as drawn. The file name and title give the application, VRF and time range, with its time zone.
* A Policy YAML button that opens the Policy tab and downloads the application's policy.
* A print layout for Export ‣ Print. The map prints on the first landscape page, in the screen colours, under a heading with the application, VRF and time range. The policy follows on the next pages, with every port, every check, and the catch-all row once. With All applications, only the tab on screen prints.

**Other**
* A Download YAML button in the Policy tab's top bar.
* `default/server.conf`, which replicates `hs_adm.conf` (the Setup page settings) across a search head cluster.

### Changed

**Map**
* Traffic between hosts of one group is drawn as a loop on the group. 1.0.0 dropped it, so dependencies such as database replication did not appear.
* Edges into the shared services row no longer create an empty label element. In 1.0.0 each one logged a browser console error.
* Node labels are cut without splitting an emoji.

**Setup page**
* Save marks the app as configured with one REST call (`POST apps/local/hypershield_adm`, `configured=1`). In 1.0.0, Splunk 10.6 rejected the reload call with HTTP 400, so Splunk kept opening the Setup page.

**Loading and the KV store**
* The Policy tab's files load from the same build-numbered path as the view's stylesheet. Splunk serves app files with a one-year cache, so without this an upgrade would leave browsers on the old files.
* KV store reads look a draft up by `_key` in a query. Before, a missing draft came back as HTTP 404, and Splunk Web logged a console error for it.

**Configuration**
* `inputs.conf`: the context refresh sets `python.required = 3.13, 3.14` for Splunk 10.2 and later, and keeps `python.version = python3` for earlier versions. AppInspect 4.4.0 fails 1.0.0 on this (`check_scripted_inputs_python_required`).
* `app.conf` has an `[id]` stanza with the app name and version, as AppInspect asks. The build number is 14, so browsers fetch the new static files.
* `default.meta`: `sc_admin` can write the app's objects as well as `admin`, for Splunk Cloud.

### Unchanged

* Indexes, source types, the edge summary search, the macros and the collector service.
