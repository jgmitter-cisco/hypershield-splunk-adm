# Hypershield ADM

Application dependency map from Cisco Smart Switch DPU IPFIX and DPU policy logs.

Install the `hs-goflow2` collector, point a Hypershield IPFIX destination at it, then open this app and complete the Setup page. See the README in the release package for the full steps.

The context refresh (`bin/hs_adm_refresh.py`) uses only the Python standard library and the `splunk.rest` module that ships with Splunk. It reads settings from `hs_adm.conf` and secrets from `storage/passwords` (realm `hypershield_adm`).
