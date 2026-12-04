#!/usr/bin/env bash
# Exports Hypershield network object groups to CSV (nog,vrf,cidr) for the hypershield_adm "CSV export" source.
# Use it where the Hypershield public REST API is not enabled. Needs kubectl access to the follower cluster.
#
#   KUBECONFIG=follower.yaml ./export_nogs.sh > nogs.csv
#   scp nogs.csv splunk:/opt/hypershield_adm/nogs.csv      (path set on the app Setup page)
set -euo pipefail
kubectl get networkobjectgroups.isovalent.com -A -o json | python3 -c '
import csv, json, sys
w = csv.writer(sys.stdout)
w.writerow(["nog", "vrf", "cidr"])
for i in json.load(sys.stdin)["items"]:
    s = i.get("spec", {})
    vn = s.get("virtualNetwork") or {}
    vrfs = ["*"] if (vn.get("any") or vn.get("anyVrfs")) else (vn.get("vrfs") or ["*"])
    for c in s.get("cidrs", []):
        for v in vrfs:
            w.writerow([i["metadata"]["name"], v, c])
'
