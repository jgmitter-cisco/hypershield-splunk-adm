// Unit tests for hs_adm_policy_core.js. Run: node --test test/unit/
'use strict';
var test = require('node:test');
var assert = require('node:assert/strict');
var fs = require('fs');
var path = require('path');
var cp = require('child_process');

var W = path.resolve(__dirname, '..', '..');
var core = require(path.join(W, 'hypershield_adm/appserver/static/hs_adm_policy_core.js'));
var fx = require(path.join(W, 'test/fixtures/invoice.js'));

function py(script, args, input) {
  var r = cp.spawnSync('python3', ['-I', path.join(__dirname, script)].concat(args || []), { input: input, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function yamlParse(text) {
  var r = py('yaml_check.py', [], text);
  assert.equal(r.code, 0, r.err);
  return JSON.parse(r.out);
}
function schema(kind, obj) {
  var r = py('schema_check.py', [kind], JSON.stringify(obj));
  return { ok: r.code === 0, text: (r.out + r.err).trim() };
}

// Rows the way the map hands them over: json_rows -> objects, appMap from overrides, then normalizeRow.
function mapRows(data) {
  var appMap = {};
  var objs = data.rows.map(function (r) {
    var o = {};
    data.fields.forEach(function (k, i) { o[k] = r[i]; });
    if (o.client_map_app || o.client_map_tier) appMap[o.client_app] = { app: o.client_map_app, tier: o.client_map_tier };
    if (o.server_map_app || o.server_map_tier) appMap[o.server_app] = { app: o.server_map_app, tier: o.server_map_tier };
    return o;
  });
  return { rows: objs.map(function (o) { return core.normalizeRow(o, appMap); }), appMap: appMap };
}
var M = mapRows(fx);
var IDX = core.buildNogIndex(fx.nogResults);
var KNOWN = {};
Object.keys(IDX).forEach(function (k) { KNOWN[k] = 1; });

function build(extra) {
  var o = { app: 'invoice', vrf: 'prod', appMap: M.appMap, knownNames: KNOWN, now: '2026-12-04T14:05:00.000Z',
    from: '2026-11-27T14:00:00.000+00:00', to: '2026-12-04T14:00:00.000+00:00' };
  Object.keys(extra || {}).forEach(function (k) { o[k] = extra[k]; });
  return core.buildPolicy(M.rows, o);
}
function summary(rules) {
  return rules.map(function (r) {
    return r.sources.join('+') + ' > ' + r.destinations.join('+') + ' : ' + r.ports.map(core.portKey).join(',');
  });
}
function rule(id, action, src, dst, ports, extra) {
  var r = { id: id, enabled: true, action: action, sources: src, destinations: dst,
    ports: core.parsePortsText(ports).entries, allTraffic: false, description: '', autoDescription: false, origin: 'manual' };
  Object.keys(extra || {}).forEach(function (k) { r[k] = extra[k]; });
  return r;
}
function codes(checks, ruleId) {
  return checks.issues.filter(function (i) { return ruleId === undefined || i.rule === ruleId; })
    .map(function (i) { return i.level + ':' + i.code; }).sort();
}

// ---------- classification: same results as the 1.0.0 map code ----------

function mapFunctions(file) {
  var src = fs.readFileSync(path.join(W, file), 'utf8');
  var start = src.indexOf('var SVGNS'), end = src.indexOf('var SPL =');
  assert.ok(start > 0 && end > start, 'found the declarations in ' + file);
  return new Function(src.slice(start, end) +
    '\nreturn { roleOf: roleOf, tierHint: tierHint, appOf: appOf, SINK_ROLE: SINK_ROLE, setMap: function (m) { appMap = m; } };')();
}

['test/fixtures/hs_adm_map-1.0.0.js', 'hypershield_adm/appserver/static/hs_adm_map.js'].forEach(function (file) {
test('classification matches the map functions in ' + file.split('/')[0] + ' ' + path.basename(file), function () {
  var orig = mapFunctions(file);
  var names = ['billing-app-lb', 'billing-db-servers', 'invoice-app', 'invoice-app-lb', 'invoice-db-lb', 'invoice-db',
    'campus-users', 'corp-dns', 'corp-ntp', 'pseudoco-internet', 'world', 'foo', 'a-b-c-app', 'x-partner-acme-1',
    'web', '', 'invoice-clients-2', 'my-vrf-any', 'shared', 'hr-common-services', 'x-quarantine', 'inv-web',
    'backup01', '10.1.2.3', 'team-a-api', 'svc-app-subnet', 'svc-db-subnet', 'svc-db-servers'];
  var maps = [{}, { foo: { app: 'billing', tier: 'app' }, 'campus-users': { app: 'invoice', tier: '' }, web: { app: '', tier: 'lb' } }];
  maps.forEach(function (m) {
    orig.setMap(m);
    names.forEach(function (n) {
      ['nog', 'netbox', 'ip'].forEach(function (kind) {
        assert.equal(core.appOf(n, kind, m), orig.appOf(n, kind), 'appOf ' + n + ' ' + kind);
      });
      assert.equal(core.roleOf(n, m), orig.roleOf(n), 'roleOf ' + n);
      assert.equal(core.tierHint(core.roleOf(n, m)), orig.tierHint(orig.roleOf(n)), 'tierHint ' + n);
      assert.equal(core.isSinkRole(core.roleOf(n, m)), orig.SINK_ROLE.test(orig.roleOf(n)), 'sink ' + n);
    });
  });
});
});

test('map row conversion is unchanged from 1.0.0 and matches normalizeRow', function () {
  function block(file) {
    var src = fs.readFileSync(path.join(W, file), 'utf8');
    var a = src.indexOf('o.flows = +o.flows || 0;'), b = src.indexOf('return o;', a);
    assert.ok(a > 0 && b > a, 'row conversion found in ' + file);
    return src.slice(a, b).replace(/\s+/g, ' ');
  }
  assert.equal(block('hypershield_adm/appserver/static/hs_adm_map.js'), block('test/fixtures/hs_adm_map-1.0.0.js'));
  var conv = new Function('o', 'appOf', block('hypershield_adm/appserver/static/hs_adm_map.js') + ' return o;');
  var samples = fx.rows.map(function (r) { var o = {}; fx.fields.forEach(function (k, i) { o[k] = r[i]; }); return o; });
  samples.forEach(function (s) {
    var a = conv(JSON.parse(JSON.stringify(s)), function (g, k) { return core.appOf(g, k, {}); });
    var b = core.normalizeRow(JSON.parse(JSON.stringify(s)), {});
    assert.deepEqual(a, b);
  });
});

test('normalizeRow matches the 1.0.0 conversion and can run twice', function () {
  var o = core.normalizeRow({ flows: '12', bytes: 'x', deny: '1', decision: 'permit', policy: null,
    client_app: 'invoice-app', client_kind: 'nog', server_app: '10.1.1.1', server_kind: 'ip' }, {});
  assert.deepEqual([o.flows, o.bytes, o.deny, o.decision, o.policy, o.client_appname, o.server_appname],
    [12, 0, true, ['permit'], [], 'invoice', null]);
  core.normalizeRow(o, {});
  assert.equal(o.deny, true);
  assert.equal(core.normalizeRow({ deny: '0' }, {}).deny, false);
});

// ---------- addresses ----------

test('IP and CIDR parsing, containment and formatting', function () {
  assert.equal(core.parseCidr('10.1.2.3/8').text, '10.0.0.0/8');
  assert.equal(core.parseCidr('10.1.2.3').text, '10.1.2.3/32');
  assert.equal(core.parseCidr('2001:DB8:0:0:1:0:0:1').text, '2001:db8::1:0:0:1/128');
  assert.equal(core.parseCidr('2001:db8::/32').text, '2001:db8::/32');
  assert.equal(core.parseCidr('::').text, '::/128');
  assert.equal(core.parseCidr('::ffff:192.0.2.1').text, '::ffff:c000:201/128');
  assert.equal(core.parseCidr('fe80::1%eth0').text, 'fe80::1/128');
  assert.equal(core.parseCidr('1:0:0:2:0:0:0:3').text, '1:0:0:2::3/128');
  assert.equal(core.parseCidr('1:2:3:4:5:6:7::').text, '1:2:3:4:5:6:7:0/128');
  ['', '1.2.3', '256.1.1.1', '10.0.0.0/33', '1::2::3', '1:2:3:4:5:6:7:8:9', 'gggg::', '::/129', '10.0.0.0/x', '1:2:3:4:5:6:7:8::']
    .forEach(function (s) { assert.equal(core.parseCidr(s), null, s); });
  var c = core.parseCidr;
  assert.ok(core.cidrContains(c('10.0.0.0/8'), c('10.20.4.31')));
  assert.ok(core.cidrContains(c('0.0.0.0/0'), c('192.168.1.0/24')));
  assert.ok(!core.cidrContains(c('10.20.4.0/24'), c('10.20.5.1')));
  assert.ok(!core.cidrContains(c('10.20.4.0/24'), c('10.20.0.0/16')));
  assert.ok(!core.cidrContains(c('::/0'), c('10.0.0.1')), 'families never mix');
  assert.ok(core.cidrContains(c('2001:db8::/32'), c('2001:db8:ffff::1')));
  assert.ok(core.isPublicIp('151.101.1.69'));
  ['10.30.1.77', '172.20.1.1', '192.168.0.4', '100.64.3.3', '169.254.1.1', '127.0.0.1', 'fd00::1', 'fe80::2', '2001:db8::5', 'junk']
    .forEach(function (ip) { assert.ok(!core.isPublicIp(ip), ip); });
  assert.ok(core.isPublicIp('2606:4700::1111'));
  assert.deepEqual(['10.0.0.10', '10.0.0.9', '9.9.9.9', '::1'].sort(core.compareIp), ['9.9.9.9', '10.0.0.9', '10.0.0.10', '::1']);
});

// ---------- ports ----------

test('ports text parser', function () {
  function p(t) { var r = core.parsePortsText(t); return { keys: r.entries.map(core.portKey), errors: r.errors.length }; }
  assert.deepEqual(p('TCP 80, 443; UDP 53; ICMP'), { keys: ['TCP/80', 'TCP/443', 'UDP/53', 'ICMP'], errors: 0 });
  assert.deepEqual(p('tcp:8443 tcp:8080'), { keys: ['TCP/8080', 'TCP/8443'], errors: 0 });
  assert.deepEqual(p('443/tcp, 53/udp'), { keys: ['TCP/443', 'UDP/53'], errors: 0 });
  assert.deepEqual(p('TCP : 80 (HTTP); TCP : 443 (HTTPS)'), { keys: ['TCP/80', 'TCP/443'], errors: 0 });
  assert.deepEqual(p('TCP 8000-8003'), { keys: ['TCP/8000', 'TCP/8001', 'TCP/8002', 'TCP/8003'], errors: 0 });
  assert.deepEqual(p('TCP 8000 - 8001'), { keys: ['TCP/8000', 'TCP/8001'], errors: 0 });
  assert.deepEqual(p('icmpv6'), { keys: ['ICMP'], errors: 0 });
  assert.deepEqual(p('UDP 53, 53'), { keys: ['UDP/53'], errors: 0 });
  assert.equal(p('80').errors, 1, 'port without protocol');
  assert.equal(p('TCP 0').errors, 1);
  assert.equal(p('TCP 70000').errors, 1);
  assert.equal(p('TCP 9000-8000').errors, 1);
  assert.equal(p('TCP 1-1000').errors, 1, 'range over 64 ports');
  assert.equal(p('SCTP 9').errors, 2, 'unknown protocol, then a port with no protocol');
  assert.equal(p('ICMP 8').errors, 1);
  assert.equal(p('any').errors, 1);
  assert.equal(core.formatPortsText(core.parsePortsText('udp 53; icmp; tcp 443, 80').entries), 'TCP 80, 443; UDP 53; ICMP');
  assert.equal(core.portLabel({ protocol: 'TCP', port: 5432 }), 'TCP : 5432 (PostgreSQL)');
  assert.equal(core.portLabel({ protocol: 'TCP', port: 51544 }), 'TCP : 51544');
  assert.equal(core.portLabel({ protocol: 'ICMP' }), 'ICMP');
  assert.deepEqual(core.normProto('17'), { protocol: 'UDP' });
  assert.deepEqual(core.normProto('ipv6-icmp'), { protocol: 'ICMP', icmpv6: true });
  assert.deepEqual(core.normProto('112'), { protocol: null, raw: '112' });
});

// ---------- names ----------

test('Kubernetes names and labels', function () {
  assert.equal(core.toK8sName('Invoice App (Agent)!'), 'invoice-app-agent');
  assert.equal(core.toK8sName('---'), 'policy');
  assert.equal(core.toK8sName(new Array(80).join('ab-')).length <= 63, true);
  assert.ok(core.isDns1123Subdomain('invoice-allow'));
  assert.ok(core.isDns1123Subdomain('a.b-c'));
  assert.ok(!core.isDns1123Subdomain('Invoice'));
  assert.ok(!core.isDns1123Subdomain('-a'));
  assert.ok(core.isDns1123Label('hypershield'));
  assert.ok(!core.isDns1123Label('a.b'));
  var l = core.parseLabelsText('app=invoice, generated-by=hypershield-adm\nexample.com/team=net');
  assert.deepEqual(l, { labels: [['app', 'invoice'], ['generated-by', 'hypershield-adm'], ['example.com/team', 'net']], errors: [] });
  assert.equal(core.parseLabelsText('bad key=x').errors.length, 1);
  assert.equal(core.parseLabelsText('app=-x').errors.length, 1);
  assert.equal(core.parseLabelsText('app=a, app=b').errors.length, 1);
  assert.equal(core.toLabelValue('invoice app/2'), 'invoice-app-2');
  assert.equal(core.draftKey('invoice', '*'), 'p.invoice._002a');
  assert.equal(core.draftKey('invoice', 'prod'), 'p.invoice.prod');
  assert.equal(core.draftKey('a b/c', 'prod'), 'p.a_0020b_002fc.prod');
  // Pairs that shared a key in the first build no longer do.
  [[['a', 'b__c'], ['a__b', 'c']], [['x', '*'], ['x', 'all']], [['Invoice App', 'prod'], ['Invoice_App', 'prod']], [['a.b', 'c'], ['a', 'b.c']]]
    .forEach(function (pair) { assert.notEqual(core.draftKey(pair[0][0], pair[0][1]), core.draftKey(pair[1][0], pair[1][1]), JSON.stringify(pair)); });
  assert.match(core.draftKey('ünï/\u2028', 'v'), /^[A-Za-z0-9_.-]+$/);
});

// ---------- building rules ----------

var EXPECTED = [
  'campus-users > invoice-app-lb : TCP/80,TCP/443',
  'invoice-clients > invoice-app-lb : TCP/443',
  'jumphost-admins > invoice-app-lb : TCP/80',
  'jumphost-admins > invoice-app : TCP/22',
  'invoice-app-lb > invoice-app : TCP/8080,TCP/8443,ICMP',
  'invoice-db > invoice-app : TCP/51544',
  'invoice-app > invoice-db-lb : TCP/5432',
  'invoice-clients-2 > invoice-db : TCP/5432',
  'invoice-db-lb > invoice-db : TCP/5432',
  'invoice-db > invoice-db : TCP/5432',
  'invoice-app-lb+invoice-app+invoice-db > corp-ntp : UDP/123',
  'invoice-app+invoice-db > corp-dns : UDP/53',
  'invoice-app > invoice-internet : TCP/443',
  'invoice-app > pseudoco-internet : TCP/80,TCP/443'
];

test('builds the Invoice App rules in tier order', function () {
  var p = build();
  assert.deepEqual(summary(p.rules), EXPECTED);
  assert.deepEqual(p.rules.map(function (r) { return r.id; }), EXPECTED.map(function (x, i) { return 'r' + (i + 1); }));
  p.rules.forEach(function (r) { assert.equal(r.action, 'allow'); assert.equal(r.enabled, true); assert.equal(r.origin, 'observed'); });
  var r1 = p.rules[0];
  assert.equal(r1.description, 'campus-users to invoice-app-lb');
  assert.deepEqual([r1.evidence.flows, r1.evidence.pairs, r1.evidence.seen], [1451, 3, ['IPFIX']]);
  assert.deepEqual(r1.evidence.policies, [{ name: 'redvrf-allow', verdict: 'permit' }]);
  var r4 = p.rules[3];
  assert.deepEqual([r4.evidence.flows, r4.evidence.seen], [0, ['DPU policy log']], 'flow seen only in policy logs');
  assert.equal(p.rules[10].description, 'invoice-app-lb, invoice-app, invoice-db to corp-ntp');
  assert.equal(p.name, 'invoice-allow');
  assert.equal(p.namespace, 'hypershield');
  assert.deepEqual(p.labels, [['app', 'invoice'], ['generated-by', 'hypershield-adm']]);
});

test('proposes NOGs for hosts outside any NOG', function () {
  var p = build();
  assert.deepEqual(p.nogs.map(function (g) {
    return [g.name, g.category, g.tier, g.vrf, g.hosts.map(function (h) { return h.ip + (h.name ? ' ' + h.name : ''); }).join(',')];
  }), [
    ['invoice-clients', 'client', 'users', 'prod', '10.30.1.77,10.30.1.78'],
    ['invoice-clients-2', 'client', 'users', 'prod', '10.40.9.15 backup01'],
    ['invoice-internet', 'internet', 'internet', 'prod', '151.101.1.69']
  ]);
  assert.match(p.nogs[1].description, /backup01/);
  assert.deepEqual(core.overrideLines(p), ['invoice-clients,invoice,users', 'invoice-clients-2,invoice,users', 'invoice-internet,invoice,internet']);
});

test('records what it left out', function () {
  var s = build().source.stats;
  assert.equal(s.denied, 1);
  assert.equal(s.noPort, 0);
  assert.deepEqual(s.dropped, [{ from: 'invoice-app-lb', to: 'invoice-app-lb', protocols: ['112'] }]);
});

test('Include denied flows adds the denied dependency', function () {
  var p = build({ includeDenied: true });
  var r = p.rules.filter(function (x) { return x.sources[0] === 'campus-users' && x.destinations[0] === 'invoice-db'; });
  assert.equal(r.length, 1);
  assert.equal(r[0].evidence.denied, true);
  assert.deepEqual(r[0].evidence.policies, [{ name: 'invoice-legacy-deny', verdict: 'deny' }]);
});

test('tier merge can be turned off and never merges self-dependencies', function () {
  var d = core.deriveRules(M.rows, { app: 'invoice', appMap: M.appMap, knownNames: KNOWN, mergeTiers: false });
  var ntp = d.rules.filter(function (r) { return r.destinations[0] === 'corp-ntp'; });
  assert.equal(ntp.length, 3);
  assert.equal(d.rules.length, EXPECTED.length + 3);
  var self = build().rules.filter(function (r) { return r.sources[0] === r.destinations[0]; });
  assert.deepEqual(summary(self), ['invoice-db > invoice-db : TCP/5432']);
});

test('member hosts, IPv6 groups and several VRFs get distinct proposed names', function () {
  var rows = [
    { vrf_name: 'red', client: '10.1.1.5', client_app: 'shop-web', client_name: 'shop-web', client_kind: 'netbox',
      server: '10.1.2.5', server_app: 'shop-db', server_kind: 'nog', server_port: '5432', proto: 'TCP' },
    { vrf_name: 'blue', client: '10.1.1.5', client_app: '10.1.1.5', client_kind: 'ip',
      server: '10.1.2.5', server_app: 'shop-db', server_kind: 'nog', server_port: '5432', proto: 'TCP' },
    { vrf_name: 'red', client: '2001:db8:1::5', client_app: '2001:db8:1::5', client_kind: 'ip',
      server: '10.1.2.5', server_app: 'shop-db', server_kind: 'nog', server_port: '443', proto: 'TCP' }
  ].map(function (o) { return core.normalizeRow(o, {}); });
  var d = core.deriveRules(rows, { app: 'shop', appMap: {} });
  assert.deepEqual(d.nogs.map(function (g) { return g.name + ':' + g.category + ':' + g.tier; }).sort(), [
    'shop-clients-blue:client:users', 'shop-clients-v6-red:client:users', 'shop-web-red:member:web'
  ]);
});

// ---------- checks ----------

test('checks on the Invoice App policy', function () {
  var p = build();
  var v = core.validate(p, { nogIndex: IDX });
  assert.equal(v.counts.error, 0, JSON.stringify(v.issues, null, 1));
  assert.deepEqual(codes(v, null), ['info:create', 'info:denied', 'warning:dropped']);
  assert.deepEqual(codes(v, 'r6'), ['warning:ephemeral']);
  assert.deepEqual(codes(v, 'r11'), ['warning:namespace']);
  assert.match(v.issues.filter(function (i) { return i.code === 'create'; })[0].text, /invoice-clients, invoice-clients-2, invoice-internet/);
  assert.deepEqual(v.usedNogs.map(function (g) { return g.name; }), ['invoice-clients', 'invoice-clients-2', 'invoice-internet']);
  assert.ok(v.bytes > 1000 && v.bytes < 20000);
  var t = core.validate(p, { nogIndex: IDX, truncated: true });
  assert.ok(codes(t, null).indexOf('warning:truncated') >= 0);
});

test('policy field checks', function () {
  var p = build();
  p.name = 'Invoice_Allow';
  p.namespace = 'Hyper.shield';
  p.labels.push(['app', 'x']);
  var v = core.validate(p, { nogIndex: IDX });
  assert.deepEqual(codes(v, null).filter(function (c) { return /^error/.test(c); }), ['error:labels', 'error:name', 'error:namespace']);
});

test('rule checks: refs, ports, families, disabled rules', function () {
  var idx = core.buildNogIndex(fx.nogResults.concat([{ nog: 'v6-clients', members: 'prod|2001:db8:9::/48', namespaces: 'hypershield' }]));
  var p = core.newPolicy({ app: 'invoice' });
  p.rules = [
    rule('r1', 'allow', ['no-such-nog'], ['invoice-app'], 'TCP 80'),
    rule('r2', 'allow', ['campus-users'], [], ''),
    rule('r3', 'allow', ['campus-users'], ['invoice-app'], '', { allTraffic: true }),
    rule('r4', 'allow', ['v6-clients'], ['invoice-app'], 'TCP 443'),
    rule('r5', 'allow', ['campus-users'], ['invoice-db'], 'TCP 40000, 50000'),
    rule('r6', 'allow', ['no-such-nog-2'], ['invoice-db'], 'TCP 1', { enabled: false })
  ];
  var v = core.validate(p, { nogIndex: idx });
  assert.deepEqual(codes(v, 'r1'), ['error:ref']);
  assert.deepEqual(codes(v, 'r2'), ['error:destination', 'error:ports']);
  assert.deepEqual(codes(v, 'r3'), ['warning:all']);
  assert.deepEqual(codes(v, 'r4'), ['error:family']);
  assert.deepEqual(codes(v, 'r5'), ['warning:ephemeral']);
  assert.deepEqual(codes(v, 'r6'), [], 'disabled rules are not checked');
  var many = core.newPolicy({ app: 'invoice' });
  many.rules = [rule('r1', 'allow', ['campus-users'], ['invoice-app'], 'TCP 1000-1063; TCP 2000-2010')];
  assert.deepEqual(codes(core.validate(many, { nogIndex: idx }), 'r1'), ['warning:many']);
  var none = core.newPolicy({ app: 'invoice' });
  none.rules = [rule('r1', 'allow', ['campus-users'], ['invoice-app'], 'TCP 80', { enabled: false })];
  assert.ok(codes(core.validate(none, { nogIndex: idx }), null).indexOf('error:empty') >= 0);
});

test('rule order: never reached, adds nothing, partial overlap, CIDR cover', function () {
  var idx = core.buildNogIndex(fx.nogResults.concat([{ nog: 'all-private', members: '*|10.0.0.0/8', namespaces: 'hypershield' }]));
  var p = core.newPolicy({ app: 'invoice' });
  p.rules = [
    rule('a', 'allow', ['campus-users'], ['invoice-app-lb'], 'TCP 80, 443'),
    rule('b', 'deny', ['campus-users'], ['invoice-app-lb'], 'TCP 443'),
    rule('c', 'allow', ['campus-users'], ['invoice-app-lb'], 'TCP 80'),
    rule('d', 'deny', ['invoice-db-lb'], ['invoice-db'], 'TCP 5432'),
    rule('e', 'allow', ['invoice-db-lb'], ['invoice-db'], 'TCP 5432, 6432'),
    rule('f', 'allow', ['all-private'], ['corp-dns'], 'UDP 53'),
    rule('g', 'allow', ['campus-users'], ['corp-dns'], 'UDP 53'),
    rule('h', 'allow', ['pseudoco-internet'], ['corp-dns'], 'UDP 53')
  ];
  var v = core.validate(p, { nogIndex: idx });
  assert.deepEqual(codes(v, 'b'), ['error:shadow']);
  assert.match(v.byRule.b[0].text, /rule 1 matches all of this traffic first and allows it/);
  assert.deepEqual(codes(v, 'c'), ['warning:redundant']);
  assert.deepEqual(codes(v, 'e'), ['warning:overlap']);
  assert.deepEqual(codes(v, 'g'), ['warning:redundant'], 'covered through 10.0.0.0/8 in any VRF');
  assert.deepEqual(codes(v, 'h'), [], 'public ranges are not inside 10.0.0.0/8');
});

// ---------- coverage of new data against a saved draft ----------

test('uncovered dependencies', function () {
  var derived = core.deriveRules(M.rows, { app: 'invoice', appMap: M.appMap, knownNames: KNOWN });
  var p = build();
  assert.deepEqual(core.uncovered(p, derived, { nogIndex: IDX }), []);
  p.rules.splice(6, 1);
  p.rules[0].ports = p.rules[0].ports.filter(function (e) { return e.port !== 443; });
  var u = core.uncovered(p, derived, { nogIndex: IDX });
  assert.deepEqual(summary(u), ['campus-users > invoice-app-lb : TCP/443', 'invoice-app > invoice-db-lb : TCP/5432']);
  core.addRules(p, u, derived.nogs, { nogIndex: IDX });
  assert.deepEqual(core.uncovered(p, derived, { nogIndex: IDX }), []);
  assert.deepEqual(p.rules.slice(-2).map(function (r) { return r.id; }), ['r15', 'r16']);
  // An earlier deny wins over a later allow.
  p.rules.unshift(rule('r99', 'deny', ['invoice-app'], ['invoice-db-lb'], 'TCP 5432'));
  assert.deepEqual(summary(core.uncovered(p, derived, { nogIndex: IDX })), ['invoice-app > invoice-db-lb : TCP/5432']);
  // Ignored dependencies are not suggested again, and the list survives a draft round trip.
  var g = build();
  g.rules.splice(5, 1);
  var gu = core.uncovered(g, derived, { nogIndex: IDX });
  assert.deepEqual(summary(gu), ['invoice-db > invoice-app : TCP/51544']);
  core.ignoreRules(g, gu, derived.nogs, { nogIndex: IDX });
  core.ignoreRules(g, gu, derived.nogs, { nogIndex: IDX });
  assert.deepEqual(g.ignored, ['n:invoice-db>n:invoice-app|TCP/51544']);
  assert.deepEqual(core.uncovered(core.fromDraftDoc(JSON.stringify(g)), derived, { nogIndex: IDX }), []);
  assert.equal(core.toRestBody(g).spec.rules.length, EXPECTED.length - 1, 'ignoring changes nothing in the export');
  // A renamed proposed NOG still covers the same hosts.
  var q = build();
  core.renameNog(q, 'invoice-clients', 'campus-unmapped');
  assert.equal(q.rules[1].sources[0], 'campus-unmapped');
  assert.equal(q.rules[1].description, 'campus-unmapped to invoice-app-lb');
  assert.deepEqual(core.uncovered(q, derived, { nogIndex: IDX }), []);
});

// ---------- output ----------

test('REST body follows the documented layout and passes the schema', function () {
  var p = build();
  var body = core.toRestBody(p);
  assert.deepEqual(Object.keys(body), ['namespace', 'name', 'labels', 'spec']);
  assert.deepEqual(Object.keys(body.spec.rules[0]), ['description', 'action', 'source', 'destination']);
  assert.deepEqual(body.spec.rules[0].destination, {
    networkRefs: [{ name: 'invoice-app-lb' }],
    protoPorts: [{ protocol: 'TCP', port: 80 }, { protocol: 'TCP', port: 443 }]
  });
  assert.deepEqual(body.spec.rules[4].destination.protoPorts[2], { protocol: 'ICMP' });
  assert.deepEqual(body.spec.rules[10].source, { networkRefs: [{ name: 'invoice-app-lb' }, { name: 'invoice-app' }, { name: 'invoice-db' }] });
  var s = schema('policy', body);
  assert.ok(s.ok, s.text);
  p.rules[2].enabled = false;
  p.rules[3].allTraffic = true;
  var b2 = core.toRestBody(p);
  assert.equal(b2.spec.rules.length, EXPECTED.length - 1);
  assert.equal(b2.spec.rules[2].destination.protoPorts, undefined, 'All traffic leaves protoPorts out');
  assert.ok(schema('policy', b2).ok);
  p.labels = [];
  assert.equal(core.toRestBody(p).labels, undefined);
  var bad = JSON.parse(JSON.stringify(body));
  bad.spec.rules[0].destination.protoPorts[0].protocol = 'SCTP';
  assert.ok(!schema('policy', bad).ok, 'the schema check catches a bad protocol');
});

test('NOG bodies pass the schema and list host prefixes', function () {
  var p = build();
  var nogs = core.toNogBodies(p);
  assert.deepEqual(nogs.map(function (n) { return n.name + ' ' + n.spec.cidrs.join(','); }),
    ['invoice-clients 10.30.1.77/32,10.30.1.78/32', 'invoice-clients-2 10.40.9.15/32', 'invoice-internet 151.101.1.69/32']);
  assert.deepEqual(nogs[0].spec.virtualNetwork, { vrfs: ['prod'] });
  var s = schema('nogs', nogs);
  assert.ok(s.ok, s.text);
  p.rules = p.rules.filter(function (r) { return r.sources.indexOf('invoice-clients') < 0; });
  assert.equal(core.toNogBodies(p).length, 2, 'only groups an enabled rule uses');
});

test('YAML parses to exactly the JSON body', function () {
  var p = build();
  var body = core.toRestBody(p);
  var yaml = core.toYaml(body, core.headerComments(p, 'policy'));
  assert.match(yaml, /^# Hypershield security policy: request body for POST \/api\/hs\/v1\/policies\.\n/);
  assert.match(yaml, /\nnamespace: hypershield\nname: invoice-allow\nlabels:\n  app: invoice\n  generated-by: hypershield-adm\nspec:\n  rules:\n    - description: "campus-users to invoice-app-lb"\n      action: allow\n      source:\n        networkRefs:\n          - name: campus-users\n      destination:\n        networkRefs:\n          - name: invoice-app-lb\n        protoPorts:\n          - protocol: TCP\n            port: 80\n/);
  assert.deepEqual(yamlParse(yaml), [body]);
  var nogs = core.toNogBodies(p);
  assert.deepEqual(yamlParse(core.toYamlDocs(nogs, core.headerComments(p, 'nogs'))), nogs);
});

test('YAML quoting keeps every string a string', function () {
  var tricky = ['yes', 'No', 'on', 'OFF', 'y', 'N', 'true', 'null', '~', '', ' lead', 'trail ', '1e3', '0x1F', '0o17', '0b101',
    '.inf', '-.inf', '.nan', '1.0', '.5', '+1', '-1', '012', '1_000', '12:30', '1:20:30', '2026-12-04', '2026-12-04T10:00:00Z',
    '-dash', '#hash', 'a: b', 'a #b', 'quote"s', "apos'", 'back\\slash', 'tab\there', 'multi\nline', 'unicode é ✓',
    '@at', '`tick', '*star', '&anchor', '!bang', '%pct', '{brace', '[bracket', '|pipe', '>gt', '?q', ',comma', 'x,y',
    '10.30.1.77/32', '2001:db8::/32', 'invoice-app', 'example.com/team', '...', '---', '- x', '=eq'];
  var obj = { values: tricky, map: {} };
  tricky.forEach(function (t, i) { obj.map['k' + i] = t; });
  obj.map.yes = 'key that looks like a boolean';
  obj.map['a: b'] = 'key with a colon';
  obj.nested = [{ a: 1, b: [true, false, null] }, [], {}];
  assert.deepEqual(yamlParse(core.toYaml(obj)), [obj]);
});

test('CSV quotes fields and guards formula cells', function () {
  var p = build();
  p.rules[0].description = '=HYPERLINK("http://x")';
  p.rules[1].description = 'a, "b"\nc';
  var csv = core.toCsv(p, core.validate(p, { nogIndex: IDX }));
  var lines = csv.split('\r\n');
  assert.equal(lines[0], 'Order,Enabled,Action,Consumer,Provider,Protocols and ports,Description,Flows,Bytes,Host pairs,Seen in,Matched policies,Checks');
  assert.match(lines[1], /^1,yes,allow,campus-users,invoice-app-lb,TCP : 80 \(HTTP\); TCP : 443 \(HTTPS\),"'=HYPERLINK\(""http:\/\/x""\)",1451,/);
  assert.match(csv, /"a, ""b""\nc"/);
  assert.match(csv, /warning: TCP 51544 is in the ephemeral range/);
});

test('drafts round-trip', function () {
  var p = build();
  var back = core.fromDraftDoc(JSON.stringify(core.toDraftDoc(p)));
  assert.deepEqual(back, p);
  assert.throws(function () { core.fromDraftDoc('{"version":2}'); }, /unknown format/);
  var minimal = core.fromDraftDoc({ version: 1, rules: [{ id: 'r1', ports: [{ protocol: 'UDP', port: 53 }, { protocol: 'TCP', port: 1 }] }] });
  assert.deepEqual(minimal.rules[0], { id: 'r1', enabled: true, action: 'allow', sources: [], destinations: [],
    ports: [{ protocol: 'TCP', port: 1 }, { protocol: 'UDP', port: 53 }], allTraffic: false, description: '',
    autoDescription: false, origin: 'observed', evidence: null });
  // A damaged record is repaired, not fatal.
  var bad = core.fromDraftDoc({ version: 1, name: 7, labels: 'x', nogs: [null, { name: 'g', hosts: [{ ip: 'nope' }, { ip: '10.0.0.1' }, 'x'] }],
    rules: [null, { id: 'r1', sources: 'a', destinations: ['b', 3], ports: [{ protocol: 'TCP', port: '80' }, { protocol: 'SCTP', port: 1 }, { protocol: 'UDP', port: 53.5 }],
      evidence: { flows: 'x', seen: 'IPFIX', policies: [{ name: 'p', verdict: 'drop' }, 5] } }, { id: 'r1', ports: [{ protocol: 'ICMP' }] }] });
  assert.equal(bad.name, '7');
  assert.deepEqual(bad.labels, []);
  assert.deepEqual(bad.nogs.map(function (g) { return [g.name, g.hosts.length]; }), [['g', 1]]);
  assert.deepEqual(bad.rules.map(function (r) { return [r.id, r.sources, r.destinations, r.ports.length]; }), [['r1', [], ['b'], 0], ['r2', [], [], 1]]);
  assert.deepEqual(bad.rules[0].evidence, { flows: 0, bytes: 0, pairs: 0, seen: [], policies: [{ name: 'p', verdict: 'permit' }], denied: false, unsupported: [] });
  assert.doesNotThrow(function () { core.validate(bad, { nogIndex: IDX }); core.toYaml(core.toRestBody(bad)); });
});

// ---------- findings from the independent review ----------

test('review 1: a proposed NOG cannot be renamed to a name in use', function () {
  var p = build();
  assert.match(core.renameError(p, IDX, 'invoice-clients', 'campus-users'), /existing NOG/);
  assert.match(core.renameError(p, IDX, 'invoice-clients-2', 'invoice-clients'), /another proposed NOG/);
  assert.match(core.renameError(p, IDX, 'invoice-clients', 'Bad Name'), /not a valid Kubernetes name/);
  assert.match(core.renameError(p, IDX, 'invoice-clients', ''), /needs a name/);
  p.rules[0].sources.push('typed-by-hand');
  assert.match(core.renameError(p, IDX, 'invoice-clients', 'typed-by-hand'), /already used in rule 1/);
  assert.equal(core.renameError(p, IDX, 'invoice-clients', 'campus-unmapped'), '');
  // Two proposed NOGs with the same name are an error even if they got there another way.
  var q = build();
  q.nogs[1].name = 'invoice-clients';
  q.rules[7].sources = ['invoice-clients'];
  var v = core.validate(q, { nogIndex: IDX });
  assert.ok(v.issues.some(function (i) { return i.code === 'nogname' && /Two proposed NOGs are named "invoice-clients"/.test(i.text); }));
});

function reviewRow(o) {
  var base = { vrf_name: 'prod', client_name: null, server_name: null, server_kind: 'nog', proto: 'TCP', flows: '5', bytes: '100',
    deny: '0', seen: 'ipfix', decision: 'permit', policy: 'p1' };
  Object.keys(o).forEach(function (k) { base[k] = o[k]; });
  return core.normalizeRow(base, {});
}

test('review 2: a reopened draft compares proposed NOGs by hosts, not by name', function () {
  var draft = build();
  assert.deepEqual(draft.nogs[1].hosts.map(function (h) { return h.ip; }), ['10.40.9.15'], 'invoice-clients-2 is backup01 in the draft');
  [['invoice-db', '10.20.4.31'], ['invoice-db-lb', '10.20.3.10']].forEach(function (c) {
    var week = M.rows.filter(function (r) { return r.client !== '10.40.9.15'; }).concat([reviewRow({
      client: '10.77.0.1', client_app: '10.77.0.1', client_kind: 'ip', server: c[1], server_app: c[0], server_port: '5432' })]);
    var derived = core.deriveRules(week, { app: 'invoice', appMap: M.appMap, knownNames: KNOWN });
    var u = core.uncovered(draft, derived, { nogIndex: IDX });
    assert.deepEqual(summary(u), ['invoice-clients-2 > ' + c[0] + ' : TCP/5432'], 'reported for ' + c[0]);
    var p = JSON.parse(JSON.stringify(draft));
    core.addRules(p, u, derived.nogs, { nogIndex: IDX });
    var added = p.rules[p.rules.length - 1];
    assert.deepEqual(added.sources, ['invoice-clients-3'], 'the new host gets a new name');
    var byName = {};
    p.nogs.forEach(function (g) { byName[g.name] = g.hosts.map(function (h) { return h.ip; }); });
    assert.deepEqual(byName['invoice-clients-2'], ['10.40.9.15'], 'backup01 keeps its group');
    assert.deepEqual(byName['invoice-clients-3'], ['10.77.0.1']);
    assert.deepEqual(core.uncovered(p, derived, { nogIndex: IDX }), []);
  });
  // A new host that joins an existing group's dependency is reported too.
  var more = M.rows.concat([reviewRow({ client: '10.30.1.79', client_app: '10.30.1.79', client_kind: 'ip', server: '10.20.1.10',
    server_app: 'invoice-app-lb', server_port: '443' })]);
  var d2 = core.deriveRules(more, { app: 'invoice', appMap: M.appMap, knownNames: KNOWN });
  assert.deepEqual(summary(core.uncovered(draft, d2, { nogIndex: IDX })), ['invoice-clients > invoice-app-lb : TCP/443']);
  // The same hosts under a name the user chose are still covered, and Add them reuses that name.
  var r = build();
  core.renameNog(r, 'invoice-clients', 'campus-unmapped');
  r.rules.splice(1, 1);
  var u3 = core.uncovered(r, core.deriveRules(M.rows, { app: 'invoice', appMap: M.appMap, knownNames: KNOWN }), { nogIndex: IDX });
  assert.deepEqual(summary(u3), ['invoice-clients > invoice-app-lb : TCP/443']);
  core.addRules(r, u3, core.deriveRules(M.rows, { app: 'invoice', appMap: M.appMap, knownNames: KNOWN }).nogs, { nogIndex: IDX });
  assert.deepEqual(r.rules[r.rules.length - 1].sources, ['campus-unmapped']);
  assert.equal(r.nogs.length, 3, 'no duplicate group for the same hosts');
  // Ignore keys use the hosts, so a later build that reuses a name for other hosts is not hidden.
  var ig = build();
  ig.rules.splice(7, 1);
  var dA = core.deriveRules(M.rows, { app: 'invoice', appMap: M.appMap, knownNames: KNOWN });
  core.ignoreRules(ig, core.uncovered(ig, dA, { nogIndex: IDX }), dA.nogs, { nogIndex: IDX });
  assert.deepEqual(ig.ignored, ['h:prod|10.40.9.15/32>n:invoice-db|TCP/5432']);
  var weekB = M.rows.filter(function (x) { return x.client !== '10.40.9.15'; }).concat([reviewRow({
    client: '10.77.0.1', client_app: '10.77.0.1', client_kind: 'ip', server: '10.20.4.31', server_app: 'invoice-db', server_port: '5432' })]);
  var dB = core.deriveRules(weekB, { app: 'invoice', appMap: M.appMap, knownNames: KNOWN });
  assert.deepEqual(summary(core.uncovered(ig, dB, { nogIndex: IDX })), ['invoice-clients-2 > invoice-db : TCP/5432']);
});

test('review 4: names like constructor and __proto__ do not break anything', function () {
  var names = ['constructor', '__proto__', 'toString', 'hasOwnProperty'];
  var idx = core.buildNogIndex(names.map(function (n, i) { return { nog: n, members: 'prod|10.9.' + i + '.0/24', namespaces: 'hypershield' }; }));
  assert.deepEqual(Object.keys(idx).sort(), names.slice().sort());
  var p = core.newPolicy({ app: 'x' });
  p.rules = [rule('r1', 'allow', ['constructor'], ['__proto__'], 'TCP 80'), rule('r2', 'allow', ['toString'], ['hasOwnProperty'], 'TCP 80')];
  var v = core.validate(p, { nogIndex: idx });
  assert.equal(v.counts.error, 0, JSON.stringify(v.issues));
  var rows = [{ vrf_name: 'prod', client: '10.9.0.5', client_app: 'constructor', client_kind: 'nog', server: '10.9.1.5', server_app: '__proto__',
    server_kind: 'nog', server_port: '80', proto: 'TCP' }].map(function (o) { return core.normalizeRow(o, {}); });
  assert.doesNotThrow(function () { core.deriveRules(rows, { app: 'constructor', appMap: {}, knownNames: idx }); });
  assert.equal(core.validate(p, { nogIndex: core.buildNogIndex([]) }).counts.error, 4, 'unknown names are reported, not crashed on');
});

test('review 5: YAML stays identical to the JSON for control characters, numbers with _ and odd line breaks', function () {
  var weird = ['\u007f', 'a\u0085b', 'c\u009fd', 'e f', 'g h', '﻿i', 'j￾', '0.5_1', '1.5_0', '1_000.5', '+.5', '-1_0',
    '12:30:45', '2026-12-04', 'TRUE', 'Off', 'y', 'nil', '.inf', '1e5', '0x1F'];
  var obj = { labels: {}, list: weird };
  weird.forEach(function (w, i) { obj.labels['k' + i] = w; });
  assert.deepEqual(yamlParse(core.toYaml(obj, ['app name with   line  breaks\u0085 and \u0007 bell'])), [obj]);
  var p = build();
  p.app = 'inv oice';
  p.labels = [['app', '0.5_1'], ['generated-by', 'hypershield-adm']];
  var body = core.toRestBody(p);
  assert.deepEqual(yamlParse(core.toYaml(body, core.headerComments(p, 'policy')))[0], body);
});

test('review 10: hosts with the same NetBox name form one proposed NOG, like the map', function () {
  var ips = ['10.60.0.1', '10.60.0.2', '10.60.0.3'], rows = [];
  ips.forEach(function (a) {
    ips.forEach(function (b) {
      if (a !== b) rows.push({ vrf_name: 'prod', client: a, client_app: 'shop-db', client_name: 'shop-db', client_kind: 'netbox',
        server: b, server_app: 'shop-db', server_name: 'shop-db', server_kind: 'netbox', server_port: '5432', proto: 'TCP' });
    });
    rows.push({ vrf_name: 'prod', client: '10.60.1.9', client_app: 'shop-app', client_kind: 'nog', server: a, server_app: 'shop-db',
      server_name: 'shop-db', server_kind: 'netbox', server_port: '5432', proto: 'TCP' });
  });
  var d = core.deriveRules(rows.map(function (o) { return core.normalizeRow(o, {}); }), { app: 'shop', appMap: {} });
  assert.deepEqual(d.nogs.map(function (g) { return g.name + ':' + g.hosts.map(function (h) { return h.ip; }).join(','); }), ['shop-db:10.60.0.1,10.60.0.2,10.60.0.3']);
  assert.deepEqual(summary(d.rules), ['shop-app > shop-db : TCP/5432', 'shop-db > shop-db : TCP/5432']);
});

test('review nits: port-less dependencies, unknown roles sort with shared services', function () {
  var rows = [
    { vrf_name: 'prod', client: '10.20.2.21', client_app: 'invoice-app', client_kind: 'nog', server: '10.0.5.5', server_app: 'corp-ldap', server_kind: 'nog', server_port: '389', proto: 'TCP' },
    { vrf_name: 'prod', client: '10.10.4.21', client_app: 'campus-users', client_kind: 'nog', server: '10.20.1.10', server_app: 'invoice-app-lb', server_kind: 'nog', server_port: '443', proto: 'TCP' },
    { vrf_name: 'prod', client: '10.20.2.21', client_app: 'invoice-app', client_kind: 'nog', server: '10.20.4.31', server_app: 'invoice-db', server_kind: 'nog', server_port: '', proto: 'TCP' }
  ].map(function (o) { return core.normalizeRow(o, {}); });
  var p = core.buildPolicy(rows, { app: 'invoice', appMap: {} });
  assert.deepEqual(summary(p.rules), ['campus-users > invoice-app-lb : TCP/443', 'invoice-app > corp-ldap : TCP/389']);
  var v = core.validate(p, { nogIndex: core.buildNogIndex([]) });
  var codes2 = v.issues.map(function (i) { return i.code; });
  assert.ok(codes2.indexOf('noportdep') >= 0 && codes2.indexOf('dropped') < 0, codes2.join(','));
  assert.match(v.issues.filter(function (i) { return i.code === 'noportdep'; })[0].text, /invoice-app to invoice-db/);
});

test('review 6: with the NOG lookup unavailable, reference checks are off and say so', function () {
  var p = build();
  var v = core.validate(p, { nogIndex: null });
  assert.equal(v.counts.error, 0, JSON.stringify(v.issues.filter(function (i) { return i.level === 'error'; })));
  assert.ok(v.issues.some(function (i) { return i.code === 'nolookup'; }));
});

test('proposed NOGs created in Hypershield since the draft are recognised', function () {
  var p = build();
  var idx = core.buildNogIndex(fx.nogResults.concat([
    { nog: 'invoice-clients', members: ['prod|10.30.1.77/32', 'prod|10.30.1.78/32'], namespaces: 'hypershield' },
    { nog: 'invoice-internet', members: 'prod|151.101.9.9/32', namespaces: 'hypershield' }
  ]));
  assert.equal(core.nogStatus(p.nogs[0], idx), 'created');
  assert.equal(core.nogStatus(p.nogs[2], idx), 'clash');
  assert.equal(core.nogStatus(p.nogs[1], idx), 'new');
  var v = core.validate(p, { nogIndex: idx });
  assert.ok(v.issues.some(function (i) { return i.code === 'created' && /invoice-clients is now in the NOG lookup/.test(i.text); }));
  assert.ok(v.issues.some(function (i) { return i.level === 'error' && /A different NOG named "invoice-internet"/.test(i.text); }));
  assert.deepEqual(core.toNogBodies(p, idx).map(function (b) { return b.name; }), ['invoice-clients-2', 'invoice-internet']);
  assert.deepEqual(v.usedNogs.map(function (g) { return g.name; }), ['invoice-clients-2', 'invoice-internet']);
});

test('review 1: two proposed NOGs with one name (a damaged draft) can be told apart again', function () {
  var p = core.fromDraftDoc(core.toDraftDoc(build()));
  p.nogs[1].name = 'invoice-clients';           // backup01's group now shares the name
  p.nogs[1].id = p.nogs[0].id;                  // and even the id
  var q = core.fromDraftDoc(core.toDraftDoc(p));
  assert.notEqual(q.nogs[0].id, q.nogs[1].id, 'ids made unique on load');
  var v = core.validate(q, { nogIndex: IDX });
  assert.ok(v.issues.some(function (i) { return /Two proposed NOGs are named "invoice-clients"\. Rules that use the name refer to the first one listed\./.test(i.text); }));
  var before = JSON.stringify(q.rules);
  core.renameNog(q, 'invoice-clients', 'backup-hosts', q.nogs[1].id);    // the second one: rules stay
  assert.deepEqual(q.nogs.map(function (g) { return g.name; }), ['invoice-clients', 'backup-hosts', 'invoice-internet']);
  assert.equal(JSON.stringify(q.rules), before, 'rules unchanged');
  assert.equal(core.validate(q, { nogIndex: IDX }).issues.filter(function (i) { return i.code === 'nogname'; }).length, 0);
  // Renaming the first one moves the references with it.
  var r = core.fromDraftDoc(core.toDraftDoc(build()));
  core.renameNog(r, 'invoice-clients', 'campus-unmapped', r.nogs[0].id);
  assert.ok(r.rules.some(function (x) { return x.sources.indexOf('campus-unmapped') >= 0; }));
  assert.ok(!r.rules.some(function (x) { return x.sources.indexOf('invoice-clients') >= 0; }));
});

test('lookups passed as plain objects ignore Object.prototype members', function () {
  var p = core.newPolicy({ app: 'x' });
  p.rules = [rule('r1', 'allow', ['constructor'], ['toString'], 'TCP 80')];
  var v = core.validate(p, { nogIndex: {} });
  assert.equal(v.issues.filter(function (i) { return i.code === 'ref'; }).length, 2);
  assert.equal(core.roleOf('constructor', {}), '');
  assert.equal(core.appOf('hasOwnProperty', 'nog', {}), 'hasOwnProperty');
  assert.equal(core.renameError(core.newPolicy({ app: 'x' }), {}, 'a', 'constructor'), '');
});
