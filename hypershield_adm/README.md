# Hypershield ADM

Application dependency map from Cisco Smart Switch DPU IPFIX and DPU policy logs, with a Policy tab that turns one application's dependencies into Hypershield allow rules.

Install the `hs-goflow2` collector, point a Hypershield IPFIX destination at it, then open this app and complete the Setup page. The full steps, caveats and troubleshooting are in README.md at the root of the hypershield-splunk-adm repository.

The context refresh (`bin/hs_adm_refresh.py`) uses only the Python standard library and the `splunk.rest` module that ships with Splunk. It reads settings from `hs_adm.conf` and secrets from `storage/passwords` (realm `hypershield_adm`).

The Policy tab (`appserver/static/hs_adm_policy.js`, with the rule logic in `hs_adm_policy_core.js`) runs in the browser. It reads the NOG lookup, saves drafts in the KV store collection `hs_adm_policy_drafts`, and downloads the request body for `POST /api/hs/v1/policies` as YAML or JSON. It never calls Hypershield itself. `hs_adm_pdf.js` writes the PDF report, with the map and the policy, in the browser.
