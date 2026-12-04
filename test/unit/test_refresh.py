"""Tests for the NOG namespace capture in bin/hs_adm_refresh.py. Run: python3 -I test/unit/test_refresh.py"""
import csv
import importlib.util
import os
import sys
import tempfile
import types
import unittest

W = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))

# The script imports splunk.rest, which only exists inside Splunk.
splunk = types.ModuleType("splunk")
splunk.rest = types.ModuleType("splunk.rest")
sys.modules["splunk"] = splunk
sys.modules["splunk.rest"] = splunk.rest

spec = importlib.util.spec_from_file_location("hs_adm_refresh", os.path.join(W, "hypershield_adm/bin/hs_adm_refresh.py"))
refresh = importlib.util.module_from_spec(spec)
spec.loader.exec_module(refresh)


class NogRows(unittest.TestCase):
    def test_header_has_namespace(self):
        self.assertEqual(refresh.LOOKUP_HEADERS["hs_nog_members.csv"], ["vrf", "cidr", "nog", "prefixlen", "namespace"])

    def test_items_with_and_without_namespace(self):
        rows = refresh.nog_rows_from_items([
            ("invoice-db", ["10.20.4.0/24"], ["prod"], "hypershield"),
            ("corp-ntp", ["10.0.0.123"], ["*"]),
            ("bad", ["not-a-cidr"], ["*"], "x"),
        ])
        self.assertEqual(rows, [
            ("*", "10.0.0.123/32", "corp-ntp", 32, ""),
            ("prod", "10.20.4.0/24", "invoice-db", 24, "hypershield"),
        ])

    def _csv(self, header, lines):
        fd, path = tempfile.mkstemp(suffix=".csv")
        with os.fdopen(fd, "w", newline="") as f:
            w = csv.writer(f)
            w.writerow(header)
            w.writerows(lines)
        self.addCleanup(os.remove, path)
        return path

    def test_csv_from_version_1_0_0(self):
        path = self._csv(["nog", "vrf", "cidr"], [["invoice-app", "prod", "10.20.2.0/24"], ["corp-dns", "", "10.0.0.53/32"]])
        self.assertEqual(sorted(refresh.nogs_from_csv(path)), sorted([
            ("prod", "10.20.2.0/24", "invoice-app", 24, ""),
            ("*", "10.0.0.53/32", "corp-dns", 32, ""),
        ]))

    def test_csv_with_namespace(self):
        path = self._csv(["nog", "vrf", "cidr", "namespace"], [
            ["invoice-app", "prod", "10.20.2.0/24", "hypershield"],
            ["invoice-app", "prod", "10.20.3.0/24", "hypershield"],
            ["corp-ntp", "*", "10.0.0.123/32", "infra"],
        ])
        self.assertEqual(refresh.nogs_from_csv(path), [
            ("*", "10.0.0.123/32", "corp-ntp", 32, "infra"),
            ("prod", "10.20.2.0/24", "invoice-app", 24, "hypershield"),
            ("prod", "10.20.3.0/24", "invoice-app", 24, "hypershield"),
        ])

    def test_api_records_namespace(self):
        pages = [
            {"results": [
                {"namespace": "hypershield", "name": "invoice-db", "spec": {"cidrs": ["10.20.4.0/24"], "virtualNetwork": {"vrfs": ["prod"]}}},
                {"metadata": {"name": "corp-ntp", "namespace": "infra"}, "spec": {"cidrs": ["10.0.0.123/32"], "virtualNetwork": {"any": True}}},
            ], "nextPageToken": "p2"},
            {"results": [{"name": "legacy", "spec": {"cidrs": ["10.9.0.0/16"]}}]},
        ]
        calls = []

        def fake_http_json(url, ctx, headers=None, data=None, timeout=60):
            calls.append(url)
            return pages[len(calls) - 1]

        orig = refresh.http_json, refresh.hs_token
        refresh.http_json = fake_http_json
        refresh.hs_token = lambda s, secrets, ctx: "tok"
        try:
            rows = refresh.nogs_from_api({"hs_api_url": "https://ts.example.com/", "hs_namespaces": "hypershield"}, {}, None)
        finally:
            refresh.http_json, refresh.hs_token = orig
        self.assertEqual(rows, [
            ("*", "10.0.0.123/32", "corp-ntp", 32, "infra"),
            ("prod", "10.20.4.0/24", "invoice-db", 24, "hypershield"),
            ("*", "10.9.0.0/16", "legacy", 16, "hypershield"),
        ])
        self.assertIn("namespace=hypershield", calls[0])
        self.assertIn("pageToken=p2", calls[1])


if __name__ == "__main__":
    unittest.main(verbosity=2)
