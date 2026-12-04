// Smoke fixture for the original hs_adm_map.js: application "invoice" in VRF prod.
// Groups invoice-app-lb -> invoice-app -> invoice-db, plus the shared corp-ntp group.
// Rows are json_rows, in the field order of the SPL `table` command in hs_adm_map.js.
// Multi-value fields (decision, policy) appear as arrays, plain strings and null, as Splunk returns them.
window.__HS_FIXTURES__ = {
  tokens: { 'tr.earliest': '-7d@h', 'tr.latest': 'now', vrf: 'prod' },
  user: 'alice',
  earliestIso: '2026-11-27T14:00:00.000+00:00',
  latestIso: '2026-12-04T14:00:00.000+00:00',
  kvSeed: {},
  searches: [
    {
      match: 'hs_adm_pairs\\("(prod|\\*)"\\)',
      fields: ['vrf_name', 'client', 'client_app', 'client_name', 'client_kind', 'server', 'server_app', 'server_name',
        'server_kind', 'server_port', 'proto', 'port', 'pair', 'flows', 'bytes', 'deny', 'seen', 'decision', 'policy',
        'client_map_app', 'client_map_tier', 'server_map_app', 'server_map_tier'],
      rows: [
        // Load balancer VIPs to the app servers.
        ['prod', '10.10.1.10', 'invoice-app-lb', 'inv-lb-vip-01', 'nog', '10.10.2.21', 'invoice-app', 'inv-app-01', 'nog',
          '8443', 'TCP', '8443/tcp', '10.10.1.10 > 10.10.2.21', '1284', '48213504', '0', 'ipfix', ['permit'], ['invoice-lb-to-app'], null, null, null, null],
        ['prod', '10.10.1.10', 'invoice-app-lb', 'inv-lb-vip-01', 'nog', '10.10.2.22', 'invoice-app', 'inv-app-02', 'nog',
          '8443', 'TCP', '8443/tcp', '10.10.1.10 > 10.10.2.22', '1190', '44040192', '0', 'ipfix', ['permit'], ['invoice-lb-to-app'], null, null, null, null],
        ['prod', '10.10.1.11', 'invoice-app-lb', 'inv-lb-vip-02', 'nog', '10.10.2.23', 'invoice-app', 'inv-app-03', 'nog',
          '8443', 'TCP', '8443/tcp', '10.10.1.11 > 10.10.2.23', '1022', '39845888', '0', 'ipfix', ['permit'], ['invoice-lb-to-app'], null, null, null, null],
        // App servers to the database.
        ['prod', '10.10.2.21', 'invoice-app', 'inv-app-01', 'nog', '10.10.3.31', 'invoice-db', 'inv-db-01', 'nog',
          '5432', 'TCP', '5432/tcp', '10.10.2.21 > 10.10.3.31', '640', '125829120', '0', 'ipfix', 'permit', 'invoice-app-to-db', null, null, null, null],
        ['prod', '10.10.2.22', 'invoice-app', 'inv-app-02', 'nog', '10.10.3.31', 'invoice-db', 'inv-db-01', 'nog',
          '5432', 'TCP', '5432/tcp', '10.10.2.22 > 10.10.3.31', '588', '117440512', '0', 'ipfix', 'permit', 'invoice-app-to-db', null, null, null, null],
        ['prod', '10.10.2.23', 'invoice-app', 'inv-app-03', 'nog', '10.10.3.32', 'invoice-db', 'inv-db-02', 'nog',
          '5432', 'TCP', '5432/tcp', '10.10.2.23 > 10.10.3.32', '512', '98566144', '0', 'ipfix', 'permit', 'invoice-app-to-db', null, null, null, null],
        // Seen only in the DPU policy log.
        ['prod', '10.10.2.22', 'invoice-app', 'inv-app-02', 'nog', '10.10.3.32', 'invoice-db', 'inv-db-02', 'nog',
          '5432', 'TCP', '5432/tcp', '10.10.2.22 > 10.10.3.32', '0', '0', '0', 'syslog only', ['permit'], ['invoice-app-to-db'], null, null, null, null],
        // Database replication inside the invoice-db group (an edge in host view only).
        ['prod', '10.10.3.31', 'invoice-db', 'inv-db-01', 'nog', '10.10.3.32', 'invoice-db', 'inv-db-02', 'nog',
          '5432', 'TCP', '5432/tcp', '10.10.3.31 > 10.10.3.32', '24', '3145728', '0', 'ipfix', null, null, null, null, null, null],
        // Shared NTP, no policy log.
        ['prod', '10.10.2.21', 'invoice-app', 'inv-app-01', 'nog', '10.20.0.5', 'corp-ntp', 'ntp-01.corp', 'nog',
          '123', 'UDP', '123/udp', '10.10.2.21 > 10.20.0.5', '96', '8640', '0', 'ipfix', null, null, null, null, null, null],
        ['prod', '10.10.3.31', 'invoice-db', 'inv-db-01', 'nog', '10.20.0.5', 'corp-ntp', 'ntp-01.corp', 'nog',
          '123', 'UDP', '123/udp', '10.10.3.31 > 10.20.0.5', '48', '4320', '0', 'ipfix', null, null, null, null, null, null],
        // Denied: hidden until "Show denied" is ticked.
        ['prod', '10.10.1.11', 'invoice-app-lb', 'inv-lb-vip-02', 'nog', '10.10.3.32', 'invoice-db', 'inv-db-02', 'nog',
          '5432', 'TCP', '5432/tcp', '10.10.1.11 > 10.10.3.32', '0', '0', '1', 'syslog only', ['deny'], ['invoice-default-deny'], null, null, null, null]
      ]
    }
  ],
  oneshot: []
};
