// Invoice App test data, modeled on the ADM screenshot: campus and jump hosts call the app load balancer,
// lb -> app -> db-lb -> db, db replication, DNS, NTP and the Internet. Edge cases on purpose:
// hosts outside any NOG, a denied flow, a return-traffic ephemeral port, VRRP (no protoPorts form),
// a flow seen only in DPU policy logs, and a NOG in another namespace.
// Node: require() returns { fields, rows, nogResults }. Browser: sets window.__HS_FIXTURES__ for the harness.
(function (root) {
  var FIELDS = ['vrf_name', 'client', 'client_app', 'client_name', 'client_kind', 'server', 'server_app', 'server_name',
    'server_kind', 'server_port', 'proto', 'port', 'pair', 'flows', 'bytes', 'deny', 'seen', 'decision', 'policy',
    'client_map_app', 'client_map_tier', 'server_map_app', 'server_map_tier'];

  // Host -> [group, kind, NetBox name]
  var H = {
    '10.10.4.21': ['campus-users', 'nog', 'pc-4021'], '10.10.4.22': ['campus-users', 'nog', 'pc-4022'],
    '10.10.7.9': ['campus-users', 'nog', ''], '10.99.5.4': ['jumphost-admins', 'nog', 'jump01'],
    '10.20.1.10': ['invoice-app-lb', 'nog', 'inv-vip-web'], '10.20.1.11': ['invoice-app-lb', 'nog', 'inv-vip-web2'],
    '10.20.2.21': ['invoice-app', 'nog', 'inv-app-01'], '10.20.2.22': ['invoice-app', 'nog', 'inv-app-02'],
    '10.20.3.10': ['invoice-db-lb', 'nog', 'inv-vip-db'],
    '10.20.4.31': ['invoice-db', 'nog', 'inv-db-01'], '10.20.4.32': ['invoice-db', 'nog', 'inv-db-02'],
    '10.0.0.53': ['corp-dns', 'nog', 'dc01'], '10.0.1.53': ['corp-dns', 'nog', 'dc02'],
    '10.0.0.123': ['corp-ntp', 'nog', 'ntp01'],
    '52.84.150.10': ['pseudoco-internet', 'nog', ''], '104.18.22.7': ['pseudoco-internet', 'nog', ''],
    '151.101.1.69': ['151.101.1.69', 'ip', ''],
    '10.30.1.77': ['10.30.1.77', 'ip', ''], '10.30.1.78': ['10.30.1.78', 'ip', ''],
    '10.40.9.15': ['backup01', 'netbox', 'backup01'],
    '10.50.2.5': ['billing-app', 'nog', ''], '10.50.4.5': ['billing-db', 'nog', '']
  };

  var rows = [];
  // c, s, port, proto, flows, opts { deny, seen, decision, policy }
  function add(c, s, port, proto, flows, o) {
    o = o || {};
    var hc = H[c], hs = H[s];
    var decision = o.decision !== undefined ? o.decision : 'permit';
    var policy = o.policy !== undefined ? o.policy : 'redvrf-allow';
    rows.push(['prod', c, hc[0], hc[2] || null, hc[1], s, hs[0], hs[2] || null, hs[1], String(port), proto,
      port + '/' + proto.toLowerCase(), c + ' > ' + s, String(flows), String(flows * 9000 + 1200),
      o.deny ? '1' : '0', o.seen || 'ipfix', decision, policy, null, null, null, null]);
  }

  add('10.10.4.21', '10.20.1.10', 443, 'TCP', 812);
  add('10.10.4.22', '10.20.1.10', 443, 'TCP', 455, { decision: ['permit'], policy: ['redvrf-allow'] });
  add('10.10.7.9', '10.20.1.11', 80, 'TCP', 120);
  add('10.10.4.21', '10.20.1.10', 80, 'TCP', 64);
  add('10.99.5.4', '10.20.1.10', 80, 'TCP', 12);
  add('10.99.5.4', '10.20.2.21', 22, 'TCP', 0, { seen: 'syslog only' });
  add('10.20.1.10', '10.20.2.21', 8080, 'TCP', 3021);
  add('10.20.1.11', '10.20.2.22', 8080, 'TCP', 2875);
  add('10.20.1.10', '10.20.2.21', 8443, 'TCP', 402);
  add('10.20.1.10', '10.20.2.22', 0, 'ICMP', 288);
  add('10.20.2.21', '10.20.3.10', 5432, 'TCP', 5110);
  add('10.20.2.22', '10.20.3.10', 5432, 'TCP', 4987);
  add('10.20.3.10', '10.20.4.31', 5432, 'TCP', 10097);
  add('10.20.4.31', '10.20.4.32', 5432, 'TCP', 144);
  add('10.20.2.21', '10.0.0.53', 53, 'UDP', 2200);
  add('10.20.2.22', '10.0.1.53', 53, 'UDP', 2100);
  add('10.20.4.31', '10.0.0.53', 53, 'UDP', 380);
  add('10.20.2.21', '10.0.0.123', 123, 'UDP', 96);
  add('10.20.4.32', '10.0.0.123', 123, 'UDP', 96);
  add('10.20.1.11', '10.0.0.123', 123, 'UDP', 48, { decision: null, policy: null });
  add('10.20.2.21', '52.84.150.10', 443, 'TCP', 310);
  add('10.20.2.22', '104.18.22.7', 443, 'TCP', 290);
  add('10.20.2.21', '104.18.22.7', 80, 'TCP', 22);
  add('10.20.2.21', '151.101.1.69', 443, 'TCP', 41);
  add('10.30.1.77', '10.20.1.10', 443, 'TCP', 77);
  add('10.30.1.78', '10.20.1.10', 443, 'TCP', 31);
  add('10.40.9.15', '10.20.4.31', 5432, 'TCP', 18);
  add('10.10.4.21', '10.20.4.31', 5432, 'TCP', 6, { deny: true, decision: 'deny', policy: 'invoice-legacy-deny' });
  add('10.20.4.31', '10.20.2.21', 51544, 'TCP', 3);
  add('10.20.1.10', '10.20.1.11', 0, '112', 960, { decision: null, policy: null });
  add('10.50.2.5', '10.50.4.5', 3306, 'TCP', 700);

  // | inputlookup hs_nog_members | eval m=vrf."|".cidr | stats values(m) AS members values(namespace) AS namespaces BY nog
  var nogResults = [
    { nog: 'billing-app', members: 'prod|10.50.2.0/24', namespaces: 'hypershield' },
    { nog: 'billing-db', members: 'prod|10.50.4.0/24', namespaces: 'hypershield' },
    { nog: 'campus-users', members: 'prod|10.10.0.0/16', namespaces: 'hypershield' },
    { nog: 'corp-dns', members: ['*|10.0.0.53/32', '*|10.0.1.53/32'], namespaces: 'hypershield' },
    { nog: 'corp-ntp', members: '*|10.0.0.123/32', namespaces: 'infra' },
    { nog: 'invoice-app', members: 'prod|10.20.2.0/24', namespaces: 'hypershield' },
    { nog: 'invoice-app-lb', members: ['prod|10.20.1.10/32', 'prod|10.20.1.11/32'], namespaces: 'hypershield' },
    { nog: 'invoice-db', members: 'prod|10.20.4.0/24', namespaces: 'hypershield' },
    { nog: 'invoice-db-lb', members: 'prod|10.20.3.10/32', namespaces: 'hypershield' },
    { nog: 'jumphost-admins', members: 'prod|10.99.5.0/28', namespaces: 'hypershield' },
    { nog: 'pseudoco-internet', members: ['*|104.16.0.0/12', '*|52.0.0.0/8'], namespaces: 'hypershield' }
  ];

  var data = { fields: FIELDS, rows: rows, nogResults: nogResults };
  if (typeof module === 'object' && module.exports) {
    module.exports = data;
  } else {
    root.__HS_FIXTURES__ = {
      amdStrict: true,
      tokens: { 'tr.earliest': '-7d@h', 'tr.latest': 'now', vrf: 'prod' },
      user: 'alice',
      earliestIso: '2026-11-27T14:00:00.000+00:00',
      latestIso: '2026-12-04T14:00:00.000+00:00',
      searches: [
        // VRF "blue" stands for a map search that fails.
        { match: 'hs_adm_pairs\\("blue"\\)', failed: 'Error in \'hs_adm_pairs\' macro: test failure' },
        { match: 'hs_adm_pairs', fields: FIELDS, rows: rows },
        { match: 'stats count BY vrf_name', fields: ['vrf_name', 'count'], rows: [['prod', '31']] }
      ],
      oneshot: [
        { match: 'inputlookup hs_nog_members', results: nogResults }
      ],
      rest: [
        { method: 'GET', match: '^storage/collections/config/hs_adm_policy_drafts$', data: { entry: [{ name: 'hs_adm_policy_drafts' }] } }
      ]
    };
  }
}(this));
