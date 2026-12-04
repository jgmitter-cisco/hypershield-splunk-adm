// Hypershield ADM policy core.
// Builds allow rules from the ADM map rows, checks them, and writes the Hypershield 10.0 REST body
// for POST /api/hs/v1/policies as YAML, JSON and CSV, plus bodies for proposed network object groups.
// Pure functions only (no DOM, no Splunk calls), so the Node tests load the same file the dashboard runs.
(function (root, factory) {
  if (typeof define === 'function' && define.amd) {
    define([], factory);
  } else if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HsAdmPolicyCore = factory();
  }
}(this, function () {
  'use strict';

  var VERSION = '1.1.0';
  var ROW_LIMIT = 5000;            // the map search ends with | head 5000
  var MAX_RULES_WARN = 1000;       // guide p.167: "Single policy exceeds 1K/4K limit"
  var MAX_RULES = 4096;
  var MAX_BYTES = 1.5 * 1024 * 1024; // guide p.177: keep each object below 1.5 MB
  var EPHEMERAL_MIN = 32768;
  var MANY_PORTS = 64;
  var RANGE_MAX = 64;

  // Maps keyed by names from outside data (NOG, NetBox and policy names) have no prototype, so "constructor" is just a name.
  function dict() { return Object.create(null); }
  // Own-property read, so a map passed in as a plain object never answers with Object.prototype members.
  function own(o, k) { return o != null && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined; }

  // ---------- application and tier names (the same rules the map uses) ----------

  // NOG name = <application>-<role>. A name without a known role suffix is its own application.
  var ROLE_RE = /^(.*?)-(app-lb|app-servers|app-subnet|db-lb|db-servers|db-subnet|web|api|lb|app|db|clients|users|admins|world|internet|common-services|shared|dns|ntp|quarantine|vms|vrf-any|partner-[a-z0-9-]+)$/;
  var SINK_ROLE = /^(world|internet|common-services|shared|dns|ntp)$/;

  // Overrides from the hs_app_map lookup (Setup page) win over the name convention.
  function roleOf(group, appMap) {
    var o = own(appMap, group);
    if (o && o.tier) return o.tier;
    var m = ROLE_RE.exec(group || '');
    return m ? m[2] : '';
  }
  function tierHint(role) {
    if (/^(users|clients|admins|quarantine)$|^partner-/.test(role)) return 0;
    if (/^(app-lb|lb|web)$/.test(role)) return 1;
    if (/^(app|app-servers|app-subnet|api)$/.test(role)) return 2;
    if (role === 'db-lb') return 3;
    if (/^db/.test(role)) return 4;
    return 0;
  }
  function appOf(group, kind, appMap) {
    if (kind === 'ip') return null;
    var o = own(appMap, group);
    if (o && o.app) return o.app;
    var m = ROLE_RE.exec(group);
    return m ? m[1] : group;
  }
  function isSinkRole(role) { return SINK_ROLE.test(role || ''); }
  // Sort position of a group: the five tiers, then shared services (and groups with no known role), then the Internet.
  function tierOrder(group, appMap) {
    var role = roleOf(group, appMap);
    if (role === 'world' || role === 'internet') return 6;
    if (!role || SINK_ROLE.test(role)) return 5;
    return tierHint(role);
  }

  // One json_rows record of the map search, in the shape the map and the policy use.
  function normalizeRow(o, appMap) {
    o.flows = +o.flows || 0;
    o.bytes = +o.bytes || 0;
    o.deny = o.deny === true || String(o.deny) === '1';
    o.decision = [].concat(o.decision || []);
    o.policy = [].concat(o.policy || []);
    o.client_appname = appOf(o.client_app, o.client_kind, appMap);
    o.server_appname = appOf(o.server_app, o.server_kind, appMap);
    return o;
  }

  // ---------- IP addresses and CIDRs ----------

  function parseIp(s) {
    s = String(s == null ? '' : s).trim();
    var pct = s.indexOf('%');
    if (pct >= 0) s = s.slice(0, pct);
    var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
    if (m) {
      var b = [+m[1], +m[2], +m[3], +m[4]];
      for (var i = 0; i < 4; i++) if (b[i] > 255) return null;
      return { family: 4, bytes: b };
    }
    if (s.indexOf(':') < 0) return null;
    var v4 = /^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s);
    if (v4) {
      var p4 = parseIp(v4[2]);
      if (!p4) return null;
      s = v4[1] + ((p4.bytes[0] << 8) | p4.bytes[1]).toString(16) + ':' + ((p4.bytes[2] << 8) | p4.bytes[3]).toString(16);
    }
    var parts = s.split('::');
    if (parts.length > 2) return null;
    var head = parts[0] ? parts[0].split(':') : [];
    var groups = head;
    if (parts.length === 2) {
      var rest = parts[1] ? parts[1].split(':') : [];
      var fill = 8 - head.length - rest.length;
      if (fill < 1) return null;
      var zeros = [];
      for (var z = 0; z < fill; z++) zeros.push('0');
      groups = head.concat(zeros, rest);
    }
    if (groups.length !== 8) return null;
    var bytes = [];
    for (var j = 0; j < 8; j++) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(groups[j])) return null;
      var n = parseInt(groups[j], 16);
      bytes.push(n >> 8, n & 255);
    }
    return { family: 6, bytes: bytes };
  }

  function maskBytes(b, prefix) {
    var out = b.slice();
    for (var i = 0; i < out.length; i++) {
      var bits = Math.max(0, Math.min(8, prefix - i * 8));
      out[i] = bits === 0 ? 0 : out[i] & ((0xff << (8 - bits)) & 0xff);
    }
    return out;
  }

  function formatIp(family, b) {
    if (family === 4) return b.join('.');
    var g = [];
    for (var i = 0; i < 16; i += 2) g.push((b[i] << 8) | b[i + 1]);
    // RFC 5952: compress the longest run of two or more zero groups (the first one on a tie).
    var bestStart = -1, bestLen = 0, curStart = -1, curLen = 0;
    for (var j = 0; j < 8; j++) {
      if (g[j] === 0) {
        if (curStart < 0) { curStart = j; curLen = 1; } else { curLen++; }
        if (curLen > bestLen) { bestLen = curLen; bestStart = curStart; }
      } else {
        curStart = -1; curLen = 0;
      }
    }
    var hex = g.map(function (x) { return x.toString(16); });
    if (bestLen < 2) return hex.join(':');
    return hex.slice(0, bestStart).join(':') + '::' + hex.slice(bestStart + bestLen).join(':');
  }

  // "10.1.0.0/16", "2001:db8::/32" or a bare address (host prefix). Host bits are cleared.
  function parseCidr(s) {
    s = String(s == null ? '' : s).trim();
    var slash = s.indexOf('/');
    var ip = parseIp(slash >= 0 ? s.slice(0, slash) : s);
    if (!ip) return null;
    var max = ip.family === 4 ? 32 : 128, prefix = max;
    if (slash >= 0) {
      var p = s.slice(slash + 1);
      if (!/^\d{1,3}$/.test(p)) return null;
      prefix = +p;
      if (prefix > max) return null;
    }
    var bytes = maskBytes(ip.bytes, prefix);
    return { family: ip.family, bytes: bytes, prefix: prefix, text: formatIp(ip.family, bytes) + '/' + prefix };
  }

  function cidrContains(a, b) {
    if (!a || !b || a.family !== b.family || a.prefix > b.prefix) return false;
    var mb = maskBytes(b.bytes, a.prefix);
    for (var i = 0; i < mb.length; i++) if (mb[i] !== a.bytes[i]) return false;
    return true;
  }

  function hostCidr(ip) {
    var c = parseCidr(ip);
    return c ? c.text : null;
  }

  function compareIp(a, b) {
    var x = parseIp(a), y = parseIp(b);
    if (!x || !y) return String(a).localeCompare(String(b));
    if (x.family !== y.family) return x.family - y.family;
    for (var i = 0; i < x.bytes.length; i++) if (x.bytes[i] !== y.bytes[i]) return x.bytes[i] - y.bytes[i];
    return 0;
  }

  // Private, shared, documentation and other special ranges are not "the Internet".
  var SPECIAL = [
    '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24',
    '192.0.2.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
    '::/128', '::1/128', '::ffff:0:0/96', '64:ff9b::/96', '100::/64', '2001:db8::/32', 'fc00::/7', 'fe80::/10', 'ff00::/8'
  ].map(parseCidr);
  function isPublicIp(ip) {
    var c = parseCidr(ip);
    if (!c) return false;
    for (var i = 0; i < SPECIAL.length; i++) if (cidrContains(SPECIAL[i], c)) return false;
    return true;
  }

  // ---------- protocols and ports ----------

  var PROTO_NUMBERS = { '1': 'ICMP', '6': 'TCP', '17': 'UDP', '58': 'ICMPV6' };
  var PROTO_ORDER = { TCP: 0, UDP: 1, ICMP: 2 };

  // protoPorts takes TCP, UDP or ICMP (guide p.192). ICMPv6 is written as ICMP.
  function normProto(p) {
    var s = String(p == null ? '' : p).trim().toUpperCase();
    if (PROTO_NUMBERS[s]) s = PROTO_NUMBERS[s];
    if (s === 'ICMPV6' || s === 'IPV6-ICMP' || s === 'ICMP6') return { protocol: 'ICMP', icmpv6: true };
    if (s === 'TCP' || s === 'UDP' || s === 'ICMP') return { protocol: s };
    return { protocol: null, raw: s || 'unknown' };
  }

  function portKey(e) { return e.protocol + (e.port != null ? '/' + e.port : ''); }

  function sortPorts(list) {
    return list.slice().sort(function (a, b) {
      return (PROTO_ORDER[a.protocol] - PROTO_ORDER[b.protocol]) || ((a.port || 0) - (b.port || 0));
    });
  }

  function uniqPorts(list) {
    var seen = {}, out = [];
    (list || []).forEach(function (e) {
      var k = portKey(e);
      if (seen[k]) return;
      seen[k] = 1;
      out.push(e.port != null ? { protocol: e.protocol, port: e.port } : { protocol: e.protocol });
    });
    return sortPorts(out);
  }

  var SERVICES = {
    'TCP/20': 'FTP data', 'TCP/21': 'FTP', 'TCP/22': 'SSH', 'TCP/23': 'Telnet', 'TCP/25': 'SMTP', 'TCP/53': 'DNS',
    'UDP/53': 'DNS', 'UDP/67': 'DHCP', 'UDP/68': 'DHCP', 'UDP/69': 'TFTP', 'TCP/80': 'HTTP', 'TCP/88': 'Kerberos',
    'UDP/88': 'Kerberos', 'TCP/110': 'POP3', 'UDP/123': 'NTP', 'TCP/135': 'MS RPC', 'UDP/137': 'NetBIOS',
    'UDP/138': 'NetBIOS', 'TCP/139': 'NetBIOS', 'TCP/143': 'IMAP', 'UDP/161': 'SNMP', 'UDP/162': 'SNMP trap',
    'TCP/179': 'BGP', 'TCP/389': 'LDAP', 'UDP/389': 'LDAP', 'TCP/443': 'HTTPS', 'UDP/443': 'QUIC', 'TCP/445': 'SMB',
    'TCP/464': 'Kerberos password', 'UDP/464': 'Kerberos password', 'TCP/465': 'SMTPS', 'TCP/514': 'Syslog',
    'UDP/514': 'Syslog', 'TCP/587': 'SMTP submission', 'TCP/636': 'LDAPS', 'TCP/873': 'rsync', 'TCP/993': 'IMAPS',
    'TCP/995': 'POP3S', 'TCP/1433': 'SQL Server', 'TCP/1521': 'Oracle', 'TCP/2049': 'NFS', 'UDP/2049': 'NFS',
    'TCP/2379': 'etcd', 'TCP/2380': 'etcd', 'TCP/3268': 'Global Catalog', 'TCP/3269': 'Global Catalog TLS',
    'TCP/3306': 'MySQL', 'TCP/3389': 'RDP', 'UDP/4739': 'IPFIX', 'TCP/5432': 'PostgreSQL', 'TCP/5671': 'AMQPS',
    'TCP/5672': 'AMQP', 'TCP/5985': 'WinRM', 'TCP/5986': 'WinRM HTTPS', 'TCP/6379': 'Redis', 'TCP/6443': 'Kubernetes API',
    'TCP/8080': 'HTTP alt', 'TCP/8089': 'Splunk management', 'TCP/8443': 'HTTPS alt', 'TCP/9092': 'Kafka',
    'TCP/9200': 'Elasticsearch', 'TCP/9997': 'Splunk forwarding', 'TCP/27017': 'MongoDB'
  };
  function serviceName(e) { return SERVICES[portKey(e)] || ''; }
  // "TCP : 80 (HTTP)", the style of the policy table in the screenshots.
  function portLabel(e) {
    if (e.port == null) return e.protocol;
    var s = serviceName(e);
    return e.protocol + ' : ' + e.port + (s ? ' (' + s + ')' : '');
  }

  // "TCP 80, 443; UDP 53; ICMP" for the edit box.
  function formatPortsText(entries) {
    var by = { TCP: [], UDP: [], ICMP: false };
    uniqPorts(entries).forEach(function (e) {
      if (e.protocol === 'ICMP') by.ICMP = true;
      else by[e.protocol].push(e.port);
    });
    var parts = [];
    if (by.TCP.length) parts.push('TCP ' + by.TCP.join(', '));
    if (by.UDP.length) parts.push('UDP ' + by.UDP.join(', '));
    if (by.ICMP) parts.push('ICMP');
    return parts.join('; ');
  }

  // Accepts "TCP 80, 443; UDP 53; ICMP", "tcp:80", "443/tcp" and short ranges such as "TCP 8000-8010".
  function parsePortsText(text) {
    var entries = [], errors = [];
    var s = String(text || '')
      .replace(/\([^)]*\)/g, ' ')
      .replace(/(\d+(?:\s*-\s*\d+)?)\s*\/\s*(tcp|udp)\b/gi, ' $2 $1 ;')
      .replace(/(\d)\s*-\s*(\d)/g, '$1-$2');
    var tokens = s.split(/[\s,;:]+/).filter(Boolean);
    var cur = null;
    tokens.forEach(function (t) {
      var u = t.toUpperCase();
      if (u === 'TCP' || u === 'UDP') { cur = u; return; }
      if (u === 'ICMP' || u === 'ICMPV6' || u === 'ICMP6') { entries.push({ protocol: 'ICMP' }); cur = 'ICMP'; return; }
      var m = /^(\d+)(?:-(\d+))?$/.exec(t);
      if (m) {
        if (!cur) { errors.push('Port ' + t + ' has no protocol. Write it as TCP ' + t + ' or UDP ' + t + '.'); return; }
        if (cur === 'ICMP') { errors.push('ICMP takes no port number (' + t + ').'); return; }
        var a = +m[1], b = m[2] != null ? +m[2] : a;
        if (a < 1 || a > 65535 || b < 1 || b > 65535) { errors.push('Port ' + t + ' is outside 1-65535.'); return; }
        if (b < a) { errors.push('Range ' + t + ' runs backwards.'); return; }
        if (b - a + 1 > RANGE_MAX) {
          errors.push('Range ' + t + ' covers ' + (b - a + 1) + ' ports. The guide\'s REST examples show only single ports, so each port ' +
            'becomes its own entry, and ranges here stop at ' + RANGE_MAX + ' ports.');
          return;
        }
        for (var p = a; p <= b; p++) entries.push({ protocol: cur, port: p });
        return;
      }
      if (u === 'ANY' || u === 'ALL') { errors.push('To match every protocol and port, tick All traffic instead.'); return; }
      errors.push('Unknown protocol "' + t + '". Use TCP, UDP or ICMP.');
    });
    return { entries: uniqPorts(entries), errors: errors };
  }

  // ---------- names and labels ----------

  var LABEL_PART = /^[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?$/;
  function isDns1123Label(s) { return typeof s === 'string' && s.length <= 63 && /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(s); }
  function isDns1123Subdomain(s) {
    return typeof s === 'string' && s.length > 0 && s.length <= 253 &&
      /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/.test(s);
  }
  // Lowercase, letters, digits and hyphens, at most 63 characters.
  function toK8sName(text, fallback) {
    var s = String(text || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
    s = s.slice(0, 63).replace(/-+$/g, '');
    return s || fallback || 'policy';
  }
  function toLabelValue(text) {
    var s = String(text || '').replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
    s = s.slice(0, 63).replace(/[^A-Za-z0-9]+$/g, '');
    return s;
  }
  function labelError(k, v) {
    if (!k) return 'A label needs a key before "=".';
    var slash = k.lastIndexOf('/');
    var prefix = slash >= 0 ? k.slice(0, slash) : '', name = slash >= 0 ? k.slice(slash + 1) : k;
    if (slash >= 0 && !isDns1123Subdomain(prefix)) return 'Label key "' + k + '" has an invalid prefix.';
    if (name.length > 63 || !LABEL_PART.test(name)) return 'Label key "' + k + '" is not valid: up to 63 letters, digits, "-", "_" or ".", starting and ending with a letter or digit.';
    if (v.length > 63 || (v && !LABEL_PART.test(v))) return 'Label value "' + v + '" is not valid: up to 63 letters, digits, "-", "_" or ".", starting and ending with a letter or digit.';
    return '';
  }
  function parseLabelsText(text) {
    var labels = [], errors = [], seen = {};
    String(text || '').split(/[\n,]+/).forEach(function (part) {
      part = part.trim();
      if (!part) return;
      var i = part.indexOf('=');
      var k = (i >= 0 ? part.slice(0, i) : part).trim(), v = i >= 0 ? part.slice(i + 1).trim() : '';
      var e = labelError(k, v);
      if (e) errors.push(e);
      if (seen[k]) errors.push('Label key "' + k + '" appears twice.');
      seen[k] = 1;
      labels.push([k, v]);
    });
    return { labels: labels, errors: errors };
  }
  function formatLabelsText(labels) {
    return (labels || []).map(function (l) { return l[0] + '=' + l[1]; }).join(', ');
  }

  // ---------- building rules from the map rows ----------

  function shortList(list, max) {
    max = max || 3;
    return list.length > max ? list.slice(0, max).join(', ') + ' and ' + (list.length - max) + ' more' : list.join(', ');
  }
  function autoDescription(sources, destinations) {
    var s = shortList(sources) + ' to ' + shortList(destinations);
    return s.length > 200 ? s.slice(0, 197) + '...' : s;
  }

  // KV store key of the draft for one application and VRF. Every character other than letters, digits and "-"
  // is written as _XXXX (hex), so the key is reversible and two different pairs never share one.
  function keyPart(s) {
    return String(s).replace(/[^A-Za-z0-9-]/g, function (c) { return '_' + ('000' + c.charCodeAt(0).toString(16)).slice(-4); });
  }
  function draftKey(app, vrf) { return 'p.' + keyPart(app || '') + '.' + keyPart(vrf || '*'); }

  var CATEGORIES = {
    client: { suffix: 'clients', tier: 'users', order: 0, verb: 'call' },
    member: { suffix: 'hosts', tier: 'app', order: 1, verb: 'are part of' },
    hosts: { suffix: 'hosts', tier: 'app', order: 2, verb: 'talk to' },
    shared: { suffix: 'shared', tier: 'shared', order: 3, verb: 'serve' },
    internet: { suffix: 'internet', tier: 'internet', order: 4, verb: 'serve' }
  };

  function newEvidence() { return { flows: 0, bytes: 0, pairs: {}, seen: {}, policies: {}, denied: false, unsupported: {} }; }
  function addEvidence(ev, d) {
    ev.flows += d.flows;
    ev.bytes += d.bytes;
    Object.keys(d.pairs).forEach(function (k) { ev.pairs[k] = 1; });
    Object.keys(d.seen).forEach(function (k) { ev.seen[k] = 1; });
    Object.keys(d.policies).forEach(function (k) { ev.policies[k] = d.policies[k]; });
    Object.keys(d.unsupported).forEach(function (k) { ev.unsupported[k] = (ev.unsupported[k] || 0) + d.unsupported[k]; });
    if (d.denied) ev.denied = true;
  }
  function finishEvidence(ev) {
    return {
      flows: ev.flows,
      bytes: ev.bytes,
      pairs: Object.keys(ev.pairs).length,
      seen: Object.keys(ev.seen).sort(),
      policies: Object.keys(ev.policies).sort().map(function (k) { return { name: k, verdict: ev.policies[k] }; }),
      denied: ev.denied,
      unsupported: Object.keys(ev.unsupported).sort()
    };
  }

  // rows: normalized map rows. opts: { app, appMap, includeDenied, knownNames: { nogName: 1 }, mergeTiers }
  // Returns { rules, nogs (proposed), stats, appMap (with proposed NOGs mapped to the application) }.
  function deriveRules(rows, opts) {
    opts = opts || {};
    var app = opts.app, appMap = opts.appMap || {};
    var stats = { rows: 0, denied: 0, noPort: 0, icmpv6: 0, unsupported: {}, dropped: [], noPortDeps: [] };
    var deps = dict(), depOrder = [];
    // Hosts outside any NOG. Hosts with the same NetBox name are one unit, as the map draws them as one group.
    var units = dict();

    function endpoint(r, side) {
      var kind = r[side + '_kind'], inApp = r[side + '_appname'] === app;
      if (kind === 'nog') return { key: 'nog:' + r[side + '_app'], nog: r[side + '_app'], inApp: inApp };
      var vrf = r.vrf_name || '', ip = String(r[side] == null ? '' : r[side]), name = r[side + '_name'] || '';
      var fam = (parseIp(ip) || { family: 4 }).family;
      var key = kind === 'netbox' && name ? 'nb:' + vrf + '|' + fam + '|' + name : 'ip:' + vrf + '|' + ip;
      var u = units[key];
      if (!u) u = units[key] = { key: key, name: name, vrf: vrf, family: fam, ips: dict(), inApp: inApp };
      u.ips[ip] = 1;
      return { key: key, unit: u, inApp: inApp };
    }
    function label(ep) {
      if (ep.nog) return ep.nog;
      return ep.unit.name || Object.keys(ep.unit.ips)[0];
    }

    (rows || []).forEach(function (r) {
      if (r.client_appname !== app && r.server_appname !== app) return;
      stats.rows++;
      if (r.deny && !opts.includeDenied) { stats.denied++; return; }
      var c = endpoint(r, 'client'), s = endpoint(r, 'server');
      var k = c.key + '>' + s.key, d = deps[k];
      if (!d) {
        d = deps[k] = { c: c, s: s, ports: dict(), flows: 0, bytes: 0, pairs: {}, seen: {}, policies: {}, denied: false, unsupported: {}, noPort: false };
        depOrder.push(k);
      }
      d.flows += r.flows || 0;
      d.bytes += r.bytes || 0;
      d.pairs[r.client + '>' + r.server] = 1;
      d.seen[r.seen === 'ipfix' ? 'IPFIX' : 'DPU policy log'] = 1;
      (r.policy || []).forEach(function (p) { if (p) d.policies[p] = r.deny ? 'deny' : 'permit'; });
      if (r.deny) d.denied = true;
      var pr = normProto(r.proto);
      if (!pr.protocol) {
        d.unsupported[pr.raw] = (d.unsupported[pr.raw] || 0) + 1;
        stats.unsupported[pr.raw] = (stats.unsupported[pr.raw] || 0) + 1;
        return;
      }
      if (pr.protocol === 'ICMP') {
        if (pr.icmpv6) stats.icmpv6++;
        d.ports.ICMP = { protocol: 'ICMP' };
        return;
      }
      var n = parseInt(r.server_port, 10);
      if (!(n >= 1 && n <= 65535)) { stats.noPort++; d.noPort = true; return; }
      var e = { protocol: pr.protocol, port: n };
      d.ports[portKey(e)] = e;
    });

    // Units with exactly the same dependencies share one proposed NOG.
    var recs = dict(), recOrder = [];
    depOrder.forEach(function (k) {
      var d = deps[k], pk = Object.keys(d.ports).sort().join(',');
      if (!pk) return;
      [[d.c, 'out', d.s], [d.s, 'in', d.c]].forEach(function (x) {
        var h = x[0];
        if (!h.unit) return;
        var rec = recs[h.key];
        if (!rec) { rec = recs[h.key] = { unit: h.unit, sig: dict(), dirs: dict() }; recOrder.push(h.key); }
        rec.sig[x[1] + '|' + x[2].key + '|' + pk] = 1;
        rec.dirs[x[1]] = 1;
      });
    });

    function category(rec) {
      var u = rec.unit;
      if (u.inApp) return 'member';
      if (rec.dirs.out && !rec.dirs['in']) return 'client';
      if (rec.dirs['in'] && !rec.dirs.out) return Object.keys(u.ips).every(isPublicIp) ? 'internet' : 'shared';
      return 'hosts';
    }

    var groups = dict(), groupList = [];
    recOrder.forEach(function (hk) {
      var rec = recs[hk], u = rec.unit, cat = category(rec);
      var gk = u.vrf + '|' + u.family + '|' + cat + '|' + Object.keys(rec.sig).sort().join(';');
      var g = groups[gk];
      if (!g) {
        g = groups[gk] = { vrf: u.vrf, family: u.family, category: cat, hosts: [], keys: [] };
        groupList.push(g);
      }
      Object.keys(u.ips).forEach(function (ip) { g.hosts.push({ ip: ip, name: u.name }); });
      g.keys.push(hk);
      if (cat === 'member') {
        var role = roleOf(u.name, appMap);
        if (role && !g.role) g.role = role;
      }
    });
    groupList.forEach(function (g) { g.hosts.sort(function (a, b) { return compareIp(a.ip, b.ip); }); });
    groupList.sort(function (a, b) {
      return CATEGORIES[a.category].order - CATEGORIES[b.category].order || a.family - b.family ||
        b.hosts.length - a.hosts.length || compareIp(a.hosts[0].ip, b.hosts[0].ip);
    });

    var taken = dict();
    Object.keys(opts.knownNames || {}).forEach(function (n) { taken[n] = 1; });
    (rows || []).forEach(function (r) {
      if (r.client_kind === 'nog') taken[r.client_app] = 1;
      if (r.server_kind === 'nog') taken[r.server_app] = 1;
    });
    var vrfsSeen = dict();
    groupList.forEach(function (g) { vrfsSeen[g.vrf] = 1; });
    var manyVrfs = Object.keys(vrfsSeen).length > 1;
    var hostNog = dict(), appMapX = dict();
    Object.keys(appMap).forEach(function (k) { appMapX[k] = appMap[k]; });

    var proposed = groupList.map(function (g, i) {
      var cat = CATEGORIES[g.category];
      var suffix = g.category === 'member' && g.role ? g.role : cat.suffix;
      var base = toK8sName(app + '-' + suffix, 'adm-hosts');
      if (g.family === 6) base = toK8sName(base + '-v6');
      if (manyVrfs) base = toK8sName(base + '-' + (g.vrf || 'novrf'));
      var name = base, n = 2;
      while (taken[name]) name = toK8sName(base.slice(0, 58) + '-' + (n++));
      taken[name] = 1;
      g.keys.forEach(function (hk) { hostNog[hk] = name; });
      var tier = g.category === 'member' ? (g.role || cat.tier) : cat.tier;
      appMapX[name] = { app: app, tier: tier };
      var names = uniqueStrings(g.hosts.map(function (h) { return h.name || h.ip; }));
      return {
        id: 'n' + (i + 1),
        name: name,
        vrf: g.vrf,
        family: g.family,
        category: g.category,
        tier: tier,
        hosts: g.hosts,
        description: 'Hosts outside any NOG that ' + cat.verb + ' ' + app + (g.vrf ? ' in VRF ' + g.vrf : '') + ': ' +
          shortList(names, 4) + '. Proposed by Hypershield ADM.'
      };
    });

    // Group-level rules: one per consumer -> provider pair, with every port seen between them.
    var pairs = dict(), pairOrder = [], pending = [];
    depOrder.forEach(function (k) {
      var d = deps[k];
      var plist = Object.keys(d.ports).map(function (x) { return d.ports[x]; });
      var cn = d.c.nog || hostNog[d.c.key], sn = d.s.nog || hostNog[d.s.key];
      var pk = (cn || d.c.key) + '>' + (sn || d.s.key);
      if (!plist.length) { pending.push({ pk: pk, d: d }); return; }
      var p = pairs[pk];
      if (!p) {
        p = pairs[pk] = { sources: [cn], destinations: [sn], ports: dict(), ev: newEvidence(), cIn: d.c.inApp, self: cn === sn };
        pairOrder.push(pk);
      }
      plist.forEach(function (e) { p.ports[portKey(e)] = e; });
      addEvidence(p.ev, d);
    });
    pending.forEach(function (x) {
      if (pairs[x.pk]) { addEvidence(pairs[x.pk].ev, x.d); return; }
      var item = { from: label(x.d.c), to: label(x.d.s) };
      var prot = Object.keys(x.d.unsupported).sort();
      if (prot.length) { item.protocols = prot; stats.dropped.push(item); } else stats.noPortDeps.push(item);
    });

    var list = pairOrder.map(function (k) { return pairs[k]; });
    // Tiers of the application that call the same provider on the same ports share one rule. Same access, fewer rules.
    if (opts.mergeTiers !== false) {
      var buckets = dict(), merged = [];
      list.forEach(function (p) {
        if (p.cIn && !p.self) {
          var bk = p.destinations[0] + '|' + Object.keys(p.ports).sort().join(',');
          var into = buckets[bk];
          if (into) {
            into.sources.push(p.sources[0]);
            addEvidence(into.ev, { flows: p.ev.flows, bytes: p.ev.bytes, pairs: p.ev.pairs, seen: p.ev.seen,
              policies: p.ev.policies, denied: p.ev.denied, unsupported: p.ev.unsupported });
            return;
          }
          buckets[bk] = p;
        }
        merged.push(p);
      });
      list = merged;
    }

    function minTier(names) {
      return Math.min.apply(null, names.map(function (n) { return tierOrder(n, appMapX); }));
    }
    function byTier(a, b) { return tierOrder(a, appMapX) - tierOrder(b, appMapX) || a.localeCompare(b); }
    list.forEach(function (p) { p.sources.sort(byTier); });
    list.sort(function (a, b) {
      return minTier(a.destinations) - minTier(b.destinations) || minTier(a.sources) - minTier(b.sources) ||
        (a.self ? 1 : 0) - (b.self ? 1 : 0) || a.destinations.join(',').localeCompare(b.destinations.join(',')) ||
        a.sources.join(',').localeCompare(b.sources.join(','));
    });

    var rules = list.map(function (p, i) {
      return {
        id: 'r' + (i + 1),
        enabled: true,
        action: 'allow',
        sources: p.sources.slice(),
        destinations: p.destinations.slice(),
        ports: uniqPorts(Object.keys(p.ports).map(function (k) { return p.ports[k]; })),
        allTraffic: false,
        description: autoDescription(p.sources, p.destinations),
        autoDescription: true,
        origin: 'observed',
        evidence: finishEvidence(p.ev)
      };
    });
    // Only proposed groups that a rule uses.
    var used = dict();
    rules.forEach(function (r) { r.sources.concat(r.destinations).forEach(function (n) { used[n] = 1; }); });
    proposed = proposed.filter(function (g) { return used[g.name]; });
    return { rules: rules, nogs: proposed, stats: stats, appMap: appMapX };
  }

  function newPolicy(o) {
    o = o || {};
    var app = o.app || '';
    return {
      version: 1,
      app: app,
      vrf: o.vrf || '*',
      name: toK8sName(app + '-allow'),
      namespace: o.namespace || 'hypershield',
      labels: [['app', toLabelValue(app) || 'adm'], ['generated-by', 'hypershield-adm']],
      includeDenied: !!o.includeDenied,
      rules: [],
      nogs: [],
      ignored: [],
      source: {
        earliest: o.earliest || '', latest: o.latest || '', from: o.from || '', to: o.to || '',
        builtAt: o.now || new Date().toISOString(), truncated: !!o.truncated, stats: null
      }
    };
  }

  // A new policy built from the current map rows.
  function buildPolicy(rows, o) {
    var p = newPolicy(o);
    var d = deriveRules(rows, { app: o.app, appMap: o.appMap, includeDenied: p.includeDenied, knownNames: o.knownNames });
    p.rules = d.rules;
    p.nogs = d.nogs;
    p.source.stats = d.stats;
    return p;
  }

  function nextId(list, prefix) {
    var max = 0;
    list.forEach(function (x) {
      var m = new RegExp('^' + prefix + '(\\d+)$').exec(x.id || '');
      if (m) max = Math.max(max, +m[1]);
    });
    return prefix + (max + 1);
  }

  // ---------- checks ----------

  // results of: | inputlookup hs_nog_members | eval m=vrf."|".cidr | stats values(m) AS members values(namespace) AS namespaces BY nog
  function buildNogIndex(results) {
    var idx = dict();
    (results || []).forEach(function (r) {
      var name = r && r.nog;
      if (!name || typeof name !== 'string') return;
      var e = idx[name] || (idx[name] = { members: [], namespaces: [] });
      [].concat(r.members || []).forEach(function (m) {
        m = String(m);
        var i = m.indexOf('|');
        var c = parseCidr(i >= 0 ? m.slice(i + 1) : m);
        if (c) e.members.push({ vrf: (i >= 0 ? m.slice(0, i) : '') || '*', cidr: c });
      });
      [].concat(r.namespaces || []).forEach(function (n) { if (n && e.namespaces.indexOf(n) < 0) e.namespaces.push(n); });
    });
    return idx;
  }

  function proposedMembers(g) {
    return (g.hosts || []).map(function (h) { return { vrf: g.vrf || '*', cidr: parseCidr(h.ip) }; })
      .filter(function (m) { return m.cidr; });
  }

  // Resolves a NOG name to its addresses: a proposed NOG from nogList, a NOG from the lookup, or unknown.
  // scope tells apart two sets of proposed NOGs (the draft's and a new build's) that can reuse the same names.
  function makeResolver(nogList, idx, scope) {
    var prop = dict();
    (nogList || []).forEach(function (g) { if (g && g.name && !prop[g.name]) prop[g.name] = g; });
    return function (name) {
      if (prop[name]) return { name: name, kind: 'proposed', scope: scope, members: proposedMembers(prop[name]), namespaces: [] };
      var e = own(idx, name);
      if (e) return { name: name, kind: 'known', scope: scope, members: e.members || [], namespaces: e.namespaces || [] };
      return { name: name, kind: 'unknown', scope: scope, members: null, namespaces: [] };
    };
  }
  // The same name is the same group, except for proposed NOGs from different builds: those compare by hosts.
  function sameRef(a, b) {
    return a.name === b.name && ((a.kind !== 'proposed' && b.kind !== 'proposed') || a.scope === b.scope);
  }

  function memberCovered(a, b) { return (a.vrf === '*' || a.vrf === b.vrf) && cidrContains(a.cidr, b.cidr); }
  function memberMeets(a, b) {
    return (a.vrf === '*' || b.vrf === '*' || a.vrf === b.vrf) && (cidrContains(a.cidr, b.cidr) || cidrContains(b.cidr, a.cidr));
  }
  // Does group set A hold every address of group set B?
  function setCovers(A, B) {
    return B.every(function (b) {
      if (A.some(function (a) { return sameRef(a, b); })) return true;
      if (!b.members || !b.members.length) return false;
      return b.members.every(function (bm) {
        return A.some(function (a) { return a.members && a.members.some(function (am) { return memberCovered(am, bm); }); });
      });
    });
  }
  function setMeets(A, B) {
    return A.some(function (a) {
      return B.some(function (b) {
        if (sameRef(a, b)) return true;
        if (!a.members || !b.members) return false;
        return a.members.some(function (am) { return b.members.some(function (bm) { return memberMeets(am, bm); }); });
      });
    });
  }
  function portSet(r) {
    var keys = dict();
    (r.ports || []).forEach(function (e) { keys[portKey(e)] = 1; });
    return { all: !!r.allTraffic, keys: keys };
  }
  function portsMeet(a, b) {
    if (a.all || b.all) return true;
    return Object.keys(b.keys).some(function (k) { return a.keys[k]; });
  }
  function portsCover(a, b) {
    if (a.all) return true;
    if (b.all) return false;
    return Object.keys(b.keys).every(function (k) { return a.keys[k]; });
  }
  function prepRule(r, resolve) {
    return { r: r, src: r.sources.map(resolve), dst: r.destinations.map(resolve), ports: portSet(r) };
  }
  // Address families in a group set, or null when the set is empty or a group's addresses are unknown.
  function families(set) {
    if (!set.length) return null;
    var f = {};
    for (var i = 0; i < set.length; i++) {
      if (!set[i].members || !set[i].members.length) return null;
      set[i].members.forEach(function (m) { f[m.cidr.family] = 1; });
    }
    return f;
  }

  function utf8Length(s) {
    var n = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i++; }
      else n += 3;
    }
    return n;
  }

  function cidrList(members) {
    return uniqueStrings(members.map(function (m) { return m.cidr.text; })).sort().join(',');
  }
  // new: not in the lookup. created: in the lookup with the same addresses. clash: in the lookup with others.
  function nogStatus(g, idx) {
    var e = own(idx, g.name);
    if (!e) return 'new';
    return cidrList(proposedMembers(g)) === cidrList(e.members || []) ? 'created' : 'clash';
  }

  // ctx: { nogIndex (null when the lookup could not be read), truncated }.
  // Returns { issues, byRule, counts, usedNogs (proposed NOGs to create), createdNogs, bytes }.
  function validate(policy, ctx) {
    ctx = ctx || {};
    var refChecks = ctx.nogIndex !== null;
    var idx = ctx.nogIndex || dict(), issues = [], byRule = dict();
    var counts = { error: 0, warning: 0, info: 0 };
    function add(level, text, ruleId, code) {
      var it = { level: level, text: text, rule: ruleId || null, code: code || '' };
      issues.push(it);
      counts[level]++;
      if (ruleId) (byRule[ruleId] = byRule[ruleId] || []).push(it);
    }
    var number = dict();
    policy.rules.forEach(function (r, i) { number[r.id] = i + 1; });

    if (!policy.name) add('error', 'The policy needs a name.', null, 'name');
    else if (!isDns1123Subdomain(policy.name)) {
      add('error', 'Policy name "' + policy.name + '" is not a valid Kubernetes name. Use lowercase letters, digits and ' +
        'hyphens, and start and end with a letter or digit.', null, 'name');
    } else if (policy.name.length > 63) add('warning', 'The policy name is over 63 characters. Some Kubernetes names stop at 63.', null, 'name');
    if (!isDns1123Label(policy.namespace || '')) {
      add('error', 'Namespace "' + (policy.namespace || '') + '" is not valid. Use up to 63 lowercase letters, digits and hyphens.', null, 'namespace');
    }
    var lseen = dict();
    (policy.labels || []).forEach(function (l) {
      var e = labelError(l[0], l[1]);
      if (e) add('error', e, null, 'labels');
      if (lseen[l[0]]) add('error', 'Label key "' + l[0] + '" appears twice.', null, 'labels');
      lseen[l[0]] = 1;
    });

    var enabled = policy.rules.filter(function (r) { return r.enabled; });
    if (!enabled.length) add('error', 'No rules are enabled, so the file would allow nothing.', null, 'empty');
    if (enabled.length > MAX_RULES) {
      add('error', enabled.length + ' rules. The guide puts the per-policy limit at "1K/4K" (p.167), and this is over 4,096. Split the policy.', null, 'count');
    } else if (enabled.length > MAX_RULES_WARN) {
      add('warning', enabled.length + ' rules. The guide puts the per-policy limit at "1K/4K" without saying which applies (p.167).', null, 'count');
    }
    if (ctx.truncated) {
      add('warning', 'The map search stopped at its ' + ROW_LIMIT.toLocaleString('en-US') + '-row limit, so some dependencies may be missing. ' +
        'Pick a VRF or a shorter time range.', null, 'truncated');
    }
    if (!refChecks) {
      add('warning', 'The NOG lookup could not be read, so references, namespaces and IPv4/IPv6 pairs are not checked, ' +
        'and proposed NOG names may clash with existing NOGs.', null, 'nolookup');
    }
    var st = policy.source && policy.source.stats;
    if (st) {
      var dropped = (st.dropped || []).filter(function (d) { return d.protocols && d.protocols.length; });
      if (dropped.length) {
        add('warning', dropped.length + ' dependenc' + (dropped.length === 1 ? 'y uses' : 'ies use') + ' only protocols that protoPorts ' +
          'cannot express (' + shortList(uniqueStrings([].concat.apply([], dropped.map(function (d) { return d.protocols; })))) +
          '), so ' + (dropped.length === 1 ? 'it is' : 'they are') + ' not in the policy: ' +
          shortList(dropped.map(function (d) { return d.from + ' to ' + d.to; })) + '.', null, 'dropped');
      }
      var portless = st.noPortDeps || [];
      if (portless.length) {
        add('info', portless.length + ' dependenc' + (portless.length === 1 ? 'y has' : 'ies have') + ' only TCP or UDP records without ' +
          'a destination port, so ' + (portless.length === 1 ? 'it is' : 'they are') + ' not in the policy: ' +
          shortList(portless.map(function (d) { return d.from + ' to ' + d.to; })) + '.', null, 'noportdep');
      } else if (st.noPort) {
        add('info', st.noPort + ' TCP or UDP record' + (st.noPort === 1 ? ' has' : 's have') + ' no destination port and ' +
          (st.noPort === 1 ? 'was' : 'were') + ' skipped.', null, 'noport');
      }
      if (st.icmpv6) add('info', 'ICMPv6 traffic is written as protocol ICMP; the guide lists only TCP, UDP and ICMP (p.192).', null, 'icmpv6');
      if (st.denied && !policy.includeDenied) add('info', st.denied + ' denied flow record' + (st.denied === 1 ? ' is' : 's are') + ' left out. Tick Include denied flows to add them.', null, 'denied');
    }

    var resolve = makeResolver(policy.nogs, refChecks ? idx : null, 'p');
    var proposedByName = dict(), usedProposed = dict();
    (policy.nogs || []).forEach(function (g) { proposedByName[g.name] = g; });

    enabled.forEach(function (r) {
      var id = r.id;
      if (!r.sources.length) add('error', 'No consumer.', id, 'source');
      if (!r.destinations.length) add('error', 'No provider.', id, 'destination');
      if (!r.allTraffic && !r.ports.length) add('error', 'No protocols or ports. Add ports, or tick All traffic to match everything.', id, 'ports');
      if (r.action !== 'allow' && r.action !== 'deny') add('error', 'Action must be allow or deny.', id, 'action');
      if (r.allTraffic) add('warning', 'Matches every protocol and port between these groups (a rule without protoPorts, guide p.192).', id, 'all');
      var refSeen = dict();
      r.sources.concat(r.destinations).forEach(function (n) {
        if (refSeen[n]) return;
        refSeen[n] = 1;
        if (proposedByName[n]) { usedProposed[n] = 1; return; }
        if (!refChecks) return;
        var e = own(idx, n);
        if (!e) {
          add('error', 'No network object group named "' + n + '" in the NOG lookup. Check the name, or run the context refresh on the Setup page.', id, 'ref');
        } else if (e.namespaces && e.namespaces.length && e.namespaces.indexOf(policy.namespace) < 0) {
          add('warning', '"' + n + '" is in namespace ' + e.namespaces.join(', ') + ', not ' + policy.namespace +
            '. The guide only shows a policy referencing NOGs in its own namespace.', id, 'namespace');
        }
      });
      var eph = r.allTraffic ? [] : r.ports.filter(function (p) { return p.port >= EPHEMERAL_MIN; }).map(function (p) { return p.protocol + ' ' + p.port; });
      if (eph.length) {
        add('warning', shortList(eph, 4) + (eph.length === 1 ? ' is' : ' are') + ' in the ephemeral range (32768 and up). ' +
          'This can be return traffic logged as a new flow. Remove ' + (eph.length === 1 ? 'it' : 'them') + ' if so.', id, 'ephemeral');
      }
      if (!r.allTraffic && r.ports.length > MANY_PORTS) {
        add('warning', r.ports.length + ' ports, each written as its own entry. The guide recommends port ranges to save capacity (p.168) ' +
          'but shows no range syntax for the REST body.', id, 'many');
      }
      var fs = families(r.sources.map(resolve)), fd = families(r.destinations.map(resolve));
      if (fs && fd && !Object.keys(fs).some(function (f) { return fd[f]; })) {
        add('error', 'The consumer is IPv' + Object.keys(fs).join('/') + ' only and the provider is IPv' + Object.keys(fd).join('/') +
          ' only. Hypershield leaves a rule that pairs IPv4 with IPv6 Pending (p.178).', id, 'family');
      }
      if (r.evidence && r.evidence.denied) add('info', 'Some of this traffic was denied in the time range.', id, 'denied');
      if (r.evidence && r.evidence.unsupported && r.evidence.unsupported.length) {
        add('warning', 'Also seen: ' + r.evidence.unsupported.join(', ') + '. protoPorts only takes TCP, UDP and ICMP, so that traffic is not in this rule.', id, 'unsupported');
      }
    });

    var usedAll = (policy.nogs || []).filter(function (g) { return usedProposed[g.name]; });
    var nameCount = dict(), toCreate = [], created = [];
    usedAll.forEach(function (g) { nameCount[g.name] = (nameCount[g.name] || 0) + 1; });
    usedAll.forEach(function (g) {
      var n = g.name;
      if (nameCount[n] > 1) {
        add('error', 'Two proposed NOGs are named "' + n + '". Rules that use the name refer to the first one listed. Rename the other one.', null, 'nogname');
        nameCount[n] = 0;
      }
      if (!isDns1123Subdomain(n)) add('error', 'Proposed NOG name "' + n + '" is not a valid Kubernetes name.', null, 'nogname');
      var status = refChecks ? nogStatus(g, idx) : 'new';
      if (status === 'clash') add('error', 'A different NOG named "' + n + '" already exists. Rename the proposed group.', null, 'nogname');
      if (status === 'created') { created.push(n); return; }
      toCreate.push(g);
      if (!g.vrf) add('warning', 'Proposed NOG "' + n + '": the VRF is unknown, so the file has no VRF scope for it. Add one before you create it.', null, 'nogvrf');
    });
    if (toCreate.length) {
      add('info', 'Create ' + (toCreate.length === 1 ? 'this network object group' : 'these ' + toCreate.length + ' network object groups') +
        ' before the policy: ' + shortList(toCreate.map(function (g) { return g.name; }), 6) + '.', null, 'create');
    }
    if (created.length) {
      add('info', shortList(created, 6) + (created.length === 1 ? ' is' : ' are') + ' now in the NOG lookup with the same hosts, so ' +
        (created.length === 1 ? 'it is' : 'they are') + ' no longer in the NOG download.', null, 'created');
    }

    // Rules are checked in order (guide p.18 and p.192). A rule that an earlier rule fully covers is never reached.
    var prep = enabled.map(function (r) { return prepRule(r, resolve); });
    for (var i = 1; i < prep.length; i++) {
      var b = prep[i];
      for (var j = 0; j < i; j++) {
        var a = prep[j];
        if (!portsMeet(a.ports, b.ports)) continue;
        if (portsCover(a.ports, b.ports) && setCovers(a.src, b.src) && setCovers(a.dst, b.dst)) {
          var verb = a.r.action === 'deny' ? 'denies' : 'allows';
          if (a.r.action !== b.r.action) add('error', 'Never reached: rule ' + number[a.r.id] + ' matches all of this traffic first and ' + verb + ' it.', b.r.id, 'shadow');
          else add('warning', 'Adds nothing: rule ' + number[a.r.id] + ' already ' + verb + ' all of this traffic.', b.r.id, 'redundant');
          break;
        }
        if (a.r.action !== b.r.action && setMeets(a.src, b.src) && setMeets(a.dst, b.dst)) {
          add('warning', 'Rule ' + number[a.r.id] + ' ' + (a.r.action === 'deny' ? 'denies' : 'allows') + ' part of this traffic first.', b.r.id, 'overlap');
        }
      }
    }

    var size = utf8Length(toJson(toRestBody(policy)));
    if (size > MAX_BYTES) add('error', 'The policy is ' + (size / 1048576).toFixed(2) + ' MB. The guide says to keep each object below 1.5 MB (p.177).', null, 'size');
    return { issues: issues, byRule: byRule, counts: counts, usedNogs: toCreate, createdNogs: created, bytes: size };
  }

  function uniqueStrings(list) {
    var seen = dict(), out = [];
    list.forEach(function (x) { if (!seen[x]) { seen[x] = 1; out.push(x); } });
    return out;
  }

  // Key of one observed dependency and port, used to remember the ones the user chose to ignore.
  // A proposed NOG is keyed by its hosts, since a later build can give the same name to other hosts.
  function sideKey(names, resolve) {
    return names.map(function (n) {
      var r = resolve ? resolve(n) : { kind: 'unknown' };
      if (r.kind !== 'proposed') return 'n:' + n;
      return 'h:' + uniqueStrings(r.members.map(function (m) { return m.vrf + '|' + m.cidr.text; })).sort().join(',');
    }).sort().join('+');
  }
  function depKey(r, e, resolve) {
    return sideKey(r.sources, resolve) + '>' + sideKey(r.destinations, resolve) + '|' + portKey(e);
  }
  // rules and nogs come from a fresh build (deriveRules); ctx.nogIndex is the NOG lookup.
  function ignoreRules(policy, rules, nogs, ctx) {
    var resolve = makeResolver(nogs, ctx && ctx.nogIndex, 'n');
    var have = dict();
    policy.ignored = policy.ignored || [];
    policy.ignored.forEach(function (k) { have[k] = 1; });
    rules.forEach(function (r) {
      r.ports.forEach(function (e) {
        var k = depKey(r, e, resolve);
        if (!have[k]) { have[k] = 1; policy.ignored.push(k); }
      });
    });
  }

  // Observed dependencies (from a fresh build) that the policy does not allow, with only the ports still missing.
  // The draft's proposed NOGs and the new build's are compared by hosts, never by name.
  // Dependencies listed in policy.ignored are left out.
  function uncovered(policy, derived, ctx) {
    var idx = ctx && ctx.nogIndex;
    var rp = makeResolver(policy.nogs, idx, 'p'), rn = makeResolver(derived.nogs, idx, 'n');
    var rules = policy.rules.filter(function (r) { return r.enabled; }).map(function (r) { return prepRule(r, rp); });
    function allowed(d, pk) {
      for (var i = 0; i < rules.length; i++) {
        var a = rules[i];
        if (!a.ports.all && !a.ports.keys[pk]) continue;
        if (setCovers(a.src, d.src) && setCovers(a.dst, d.dst)) return a.r.action === 'allow';
        if (a.r.action === 'deny' && setMeets(a.src, d.src) && setMeets(a.dst, d.dst)) return false;
      }
      return false;
    }
    var out = [], ignored = dict();
    (policy.ignored || []).forEach(function (k) { ignored[k] = 1; });
    derived.rules.forEach(function (r) {
      var d = prepRule(r, rn);
      var rest = r.ports.filter(function (p) { return !ignored[depKey(r, p, rn)] && !allowed(d, portKey(p)); });
      if (rest.length) {
        var copy = JSON.parse(JSON.stringify(r));
        copy.ports = rest;
        out.push(copy);
      }
    });
    return out;
  }

  function sameHosts(a, b) {
    var ha = (a.hosts || []).map(function (h) { return h.ip; }).sort().join(',');
    var hb = (b.hosts || []).map(function (h) { return h.ip; }).sort().join(',');
    return (a.vrf || '') === (b.vrf || '') && ha === hb;
  }

  // Appends rules from a fresh build (uncovered) to the policy, with the proposed NOGs they need.
  // A new NOG with the same hosts as one in the draft reuses the draft's name, so a rename in the draft holds.
  // A new NOG whose name the draft already uses for other hosts gets a new name, so no access moves to other hosts.
  function addRules(policy, rules, nogs, ctx) {
    var idx = (ctx && ctx.nogIndex) || dict();
    var fresh = dict(), map = dict(), taken = dict();
    (nogs || []).forEach(function (g) { fresh[g.name] = g; });
    policy.nogs.forEach(function (g) { taken[g.name] = 1; });
    Object.keys(idx).forEach(function (n) { taken[n] = 1; });
    policy.rules.forEach(function (r) { r.sources.concat(r.destinations).forEach(function (n) { taken[n] = 1; }); });
    rules.forEach(function (r) {
      r.sources.concat(r.destinations).forEach(function (n) {
        if (map[n] || !fresh[n]) return;
        var g = fresh[n];
        var same = policy.nogs.filter(function (x) { return sameHosts(x, g); })[0];
        if (same) { map[n] = same.name; return; }
        var name = n, k = 2, base = n.replace(/-\d+$/, '');
        while (taken[name]) name = toK8sName(base.slice(0, 58) + '-' + (k++));
        taken[name] = 1;
        var copy = JSON.parse(JSON.stringify(g));
        copy.name = name;
        copy.id = nextId(policy.nogs, 'n');
        policy.nogs.push(copy);
        map[n] = name;
      });
    });
    rules.forEach(function (r) {
      var copy = JSON.parse(JSON.stringify(r));
      copy.id = nextId(policy.rules, 'r');
      copy.sources = copy.sources.map(function (n) { return map[n] || n; });
      copy.destinations = copy.destinations.map(function (n) { return map[n] || n; });
      if (copy.autoDescription) copy.description = autoDescription(copy.sources, copy.destinations);
      policy.rules.push(copy);
    });
  }

  // Why a proposed NOG cannot take newName, or '' when it can.
  function renameError(policy, idx, oldName, newName) {
    if (!newName) return 'A proposed NOG needs a name.';
    if (newName === oldName) return '';
    if (!isDns1123Subdomain(newName)) return '"' + newName + '" is not a valid Kubernetes name. Use lowercase letters, digits and hyphens.';
    if (own(idx, newName)) return '"' + newName + '" is an existing NOG. Choose another name.';
    if (policy.nogs.some(function (g) { return g.name === newName; })) return '"' + newName + '" is the name of another proposed NOG.';
    for (var i = 0; i < policy.rules.length; i++) {
      var r = policy.rules[i];
      if (r.sources.indexOf(newName) >= 0 || r.destinations.indexOf(newName) >= 0) return '"' + newName + '" is already used in rule ' + (i + 1) + '.';
    }
    return '';
  }

  // Renames one proposed NOG (the one with this id, or the first with oldName) and every reference to it.
  // Check renameError first, so that names stay unique. If a damaged draft has two proposed NOGs with one name,
  // the rules refer to the first (as in makeResolver), so the references move only when that one is renamed.
  function renameNog(policy, oldName, newName, id) {
    var same = policy.nogs.filter(function (g) { return g.name === oldName; });
    var target = id == null ? same[0] : same.filter(function (g) { return g.id === id; })[0];
    if (!target) return;
    target.name = newName;
    if (target !== same[0]) return;
    policy.rules.forEach(function (r) {
      var changed = false;
      ['sources', 'destinations'].forEach(function (side) {
        r[side] = r[side].map(function (n) { if (n === oldName) { changed = true; return newName; } return n; });
      });
      if (changed && r.autoDescription) r.description = autoDescription(r.sources, r.destinations);
    });
  }

  // ---------- output ----------

  function labelsObject(labels) {
    var o = dict(), out = {};
    (labels || []).forEach(function (l) { if (l[0] && !(l[0] in o)) o[l[0]] = l[1]; });
    Object.keys(o).forEach(function (k) { Object.defineProperty(out, k, { value: o[k], enumerable: true, writable: true, configurable: true }); });
    return out;
  }

  // Request body for POST /api/hs/v1/policies, in the order of the guide's example:
  // namespace, name, labels, spec.rules[] { description, action, source, destination { networkRefs, protoPorts } }.
  function toRestBody(policy) {
    var body = { namespace: policy.namespace, name: policy.name };
    var labels = labelsObject(policy.labels);
    if (Object.keys(labels).length) body.labels = labels;
    body.spec = {
      rules: policy.rules.filter(function (r) { return r.enabled; }).map(function (r) {
        var rule = {};
        if (r.description) rule.description = r.description;
        rule.action = r.action;
        rule.source = { networkRefs: r.sources.map(function (n) { return { name: n }; }) };
        rule.destination = { networkRefs: r.destinations.map(function (n) { return { name: n }; }) };
        if (!r.allTraffic) {
          rule.destination.protoPorts = uniqPorts(r.ports).map(function (e) {
            return e.port != null ? { protocol: e.protocol, port: e.port } : { protocol: e.protocol };
          });
        }
        return rule;
      })
    };
    return body;
  }

  // Bodies for POST /api/hs/v1/network-object-groups, one per proposed NOG that an enabled rule uses.
  // With the NOG lookup (idx), a proposed NOG that now exists with the same hosts is left out.
  // spec.virtualNetwork.vrfs is the field the context refresh reads from the NOG API; the guide does not show it.
  function toNogBodies(policy, idx) {
    var used = dict();
    policy.rules.forEach(function (r) {
      if (r.enabled) r.sources.concat(r.destinations).forEach(function (n) { used[n] = 1; });
    });
    return (policy.nogs || []).filter(function (g) { return used[g.name] && nogStatus(g, idx) !== 'created'; }).map(function (g) {
      var body = { namespace: policy.namespace, name: g.name };
      var labels = labelsObject(policy.labels);
      if (Object.keys(labels).length) body.labels = labels;
      body.spec = { description: g.description, cidrs: g.hosts.map(function (h) { return hostCidr(h.ip); }).filter(Boolean) };
      if (g.vrf) body.spec.virtualNetwork = { vrfs: [g.vrf] };
      return body;
    });
  }

  function toJson(obj) { return JSON.stringify(obj, null, 2) + '\n'; }

  // YAML: block style, keys in insertion order. A string is written plain only when it starts with a letter and
  // holds nothing but letters, digits and . _ / -, and is not a YAML 1.1 boolean or null word. Anything else is
  // double-quoted with JSON escapes, plus \uXXXX for characters YAML does not allow raw or reads as line breaks.
  var YAML_RESERVED = /^(y|yes|n|no|true|false|on|off|null|nil)$/i;
  function yamlQuote(s) {
    return JSON.stringify(s).replace(/[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/g, function (c) {
      return '\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4);
    });
  }
  function yamlScalar(v) {
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'number') return isFinite(v) ? String(v) : yamlQuote(String(v));
    if (typeof v === 'boolean') return v ? 'true' : 'false';
    var s = String(v);
    if (/^[A-Za-z][A-Za-z0-9._\/-]*$/.test(s) && !YAML_RESERVED.test(s)) return s;
    return yamlQuote(s);
  }
  function isScalar(v) { return v === null || typeof v !== 'object'; }
  function pad(n) { return new Array(n + 1).join(' '); }
  function definedKeys(o) { return Object.keys(o).filter(function (k) { return o[k] !== undefined; }); }
  function emitMap(obj, ind, out, firstPrefix) {
    definedKeys(obj).forEach(function (k, i) {
      var pre = i === 0 && firstPrefix != null ? firstPrefix : pad(ind);
      var val = obj[k], key = yamlScalar(k);
      if (isScalar(val)) out.push(pre + key + ': ' + yamlScalar(val));
      else if (Array.isArray(val)) {
        if (!val.length) out.push(pre + key + ': []');
        else { out.push(pre + key + ':'); emitSeq(val, ind + 2, out); }
      } else if (!definedKeys(val).length) out.push(pre + key + ': {}');
      else { out.push(pre + key + ':'); emitMap(val, ind + 2, out); }
    });
  }
  function emitSeq(arr, ind, out) {
    arr.forEach(function (item) {
      if (isScalar(item)) out.push(pad(ind) + '- ' + yamlScalar(item));
      else if (Array.isArray(item)) {
        if (!item.length) out.push(pad(ind) + '- []');
        else { out.push(pad(ind) + '-'); emitSeq(item, ind + 2, out); }
      } else if (!definedKeys(item).length) out.push(pad(ind) + '- {}');
      else emitMap(item, ind + 2, out, pad(ind) + '- ');
    });
  }
  function toYaml(value, comments) {
    var out = [];
    (comments || []).forEach(function (c) {
      out.push('# ' + String(c).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]+/g, ' '));
    });
    if (Array.isArray(value)) emitSeq(value, 0, out);
    else emitMap(value, 0, out);
    return out.join('\n') + '\n';
  }
  function toYamlDocs(values, comments) {
    return values.map(function (v, i) { return toYaml(v, i === 0 ? comments : null); }).join('---\n');
  }

  // "2026-11-27T14:00:00.000+00:00" -> "2026-11-27 14:00"; the offset is returned separately.
  var ISO_RE = /^(\d{4}-\d\d-\d\d)T(\d\d:\d\d)(?::\d\d(?:\.\d+)?)?(Z|[+-]\d\d:?\d\d)?$/;
  function shortTime(iso) {
    var m = ISO_RE.exec(String(iso || ''));
    return m ? { text: m[1] + ' ' + m[2], zone: m[3] === 'Z' ? '+00:00' : (m[3] || '') } : { text: String(iso || ''), zone: '' };
  }
  function rangeText(src) {
    if (src && src.from && src.to) {
      var a = shortTime(src.from), b = shortTime(src.to);
      var zone = a.zone && a.zone === b.zone ? ' UTC' + a.zone : '';
      return a.text + ' to ' + b.text + zone;
    }
    if (src && (src.earliest || src.latest)) return (src.earliest || 'all time') + ' to ' + (src.latest || 'now');
    return 'the selected time range';
  }

  function headerComments(policy, kind, idx) {
    var src = policy.source || {};
    var what = kind === 'nogs'
      ? 'Hypershield network object groups: request bodies for POST /api/hs/v1/network-object-groups, one per document.'
      : 'Hypershield security policy: request body for POST /api/hs/v1/policies.';
    var lines = [
      what,
      'Built by Hypershield ADM ' + VERSION + ' for application ' + policy.app + ', VRF ' +
        (policy.vrf && policy.vrf !== '*' ? policy.vrf : 'all') + ', from flows seen ' + rangeText(src) + '.'
    ];
    if (kind === 'nogs') {
      lines.push('Create these groups before the policy that references them. Check spec.virtualNetwork against a NOG from your Timescape API.');
    } else {
      var nogs = toNogBodies(policy, idx);
      if (nogs.length) lines.push('Create these network object groups first: ' + shortList(nogs.map(function (g) { return g.name; }), 6) + '.');
      lines.push('Rules are checked in order. Traffic that matches no rule is denied by the Hypershield default.');
    }
    return lines;
  }

  function csvCell(v, text) {
    var s = v == null ? '' : String(v);
    // A text cell that starts like a formula is prefixed so spreadsheets do not run it.
    if (text && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function toCsv(policy, checks) {
    var head = ['Order', 'Enabled', 'Action', 'Consumer', 'Provider', 'Protocols and ports', 'Description',
      'Flows', 'Bytes', 'Host pairs', 'Seen in', 'Matched policies', 'Checks'];
    var lines = [head.map(function (h) { return csvCell(h, true); }).join(',')];
    policy.rules.forEach(function (r, i) {
      var ev = r.evidence || {};
      var msgs = ((checks && checks.byRule[r.id]) || []).map(function (x) { return x.level + ': ' + x.text; });
      lines.push([
        csvCell(i + 1), csvCell(r.enabled ? 'yes' : 'no', true), csvCell(r.action, true),
        csvCell(r.sources.join('; '), true), csvCell(r.destinations.join('; '), true),
        csvCell(r.allTraffic ? 'All traffic' : r.ports.map(portLabel).join('; '), true), csvCell(r.description, true),
        csvCell(ev.flows != null ? ev.flows : ''), csvCell(ev.bytes != null ? ev.bytes : ''), csvCell(ev.pairs != null ? ev.pairs : ''),
        csvCell((ev.seen || []).join('; '), true),
        csvCell((ev.policies || []).map(function (p) { return p.name + ' (' + p.verdict + ')'; }).join('; '), true),
        csvCell(msgs.join(' | '), true)
      ].join(','));
    });
    return lines.join('\r\n') + '\r\n';
  }

  // Setup page override lines (nog,app,tier) so the map keeps the proposed groups that enabled rules use with the
  // application, before and after they are created in Hypershield.
  function overrideLines(policy) {
    var used = dict(), seen = dict();
    policy.rules.forEach(function (r) {
      if (r.enabled) r.sources.concat(r.destinations).forEach(function (n) { used[n] = 1; });
    });
    return (policy.nogs || []).filter(function (g) {
      if (!used[g.name] || seen[g.name]) return false;
      seen[g.name] = 1;
      return true;
    }).map(function (g) { return g.name + ',' + policy.app + ',' + (g.tier || 'app'); });
  }

  // ---------- drafts ----------

  function toDraftDoc(policy) { return JSON.parse(JSON.stringify(policy)); }

  function str(v) { return typeof v === 'string' ? v : (v == null ? '' : String(v)); }
  function strList(v) { return Array.isArray(v) ? v.filter(function (x) { return typeof x === 'string' && x; }) : []; }
  function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
  function validPort(e) {
    return isObj(e) && (e.protocol === 'ICMP' ||
      ((e.protocol === 'TCP' || e.protocol === 'UDP') && typeof e.port === 'number' && e.port % 1 === 0 && e.port >= 1 && e.port <= 65535));
  }
  function depList(v) {
    return Array.isArray(v) ? v.filter(isObj).map(function (d) {
      var o = { from: str(d.from), to: str(d.to) };
      if (d.protocols) o.protocols = strList(d.protocols);
      return o;
    }) : [];
  }

  // Reads a saved draft. Every field is checked and given its expected type, so a damaged record cannot break the tab.
  function fromDraftDoc(doc) {
    var p = typeof doc === 'string' ? JSON.parse(doc) : JSON.parse(JSON.stringify(doc));
    if (!isObj(p) || p.version !== 1 || !Array.isArray(p.rules)) throw new Error('The saved draft has an unknown format.');
    var out = {
      version: 1,
      app: str(p.app),
      vrf: str(p.vrf) || '*',
      name: str(p.name),
      namespace: str(p.namespace),
      labels: Array.isArray(p.labels) ? p.labels.filter(function (l) { return Array.isArray(l) && l.length; })
        .map(function (l) { return [str(l[0]), str(l[1])]; }) : [],
      includeDenied: !!p.includeDenied,
      rules: [],
      nogs: [],
      ignored: strList(p.ignored),
      source: {}
    };
    var src = isObj(p.source) ? p.source : {};
    ['earliest', 'latest', 'from', 'to', 'builtAt'].forEach(function (k) { out.source[k] = str(src[k]); });
    out.source.truncated = !!src.truncated;
    var st = isObj(src.stats) ? src.stats : null;
    out.source.stats = st ? {
      rows: +st.rows || 0, denied: +st.denied || 0, noPort: +st.noPort || 0, icmpv6: +st.icmpv6 || 0,
      unsupported: isObj(st.unsupported) ? st.unsupported : {}, dropped: depList(st.dropped), noPortDeps: depList(st.noPortDeps)
    } : null;
    out.nogs = (Array.isArray(p.nogs) ? p.nogs : []).filter(isObj).map(function (g, i) {
      return {
        id: str(g.id) || 'n' + (i + 1), name: str(g.name), vrf: str(g.vrf), family: g.family === 6 ? 6 : 4,
        category: CATEGORIES[g.category] ? g.category : 'hosts', tier: str(g.tier) || 'app',
        hosts: (Array.isArray(g.hosts) ? g.hosts : []).filter(function (h) { return isObj(h) && typeof h.ip === 'string' && parseIp(h.ip); })
          .map(function (h) { return { ip: h.ip, name: str(h.name) }; }),
        description: str(g.description)
      };
    }).filter(function (g) { return g.name; });
    var nogIds = dict();
    out.nogs.forEach(function (g) {
      if (nogIds[g.id]) g.id = nextId(out.nogs, 'n');
      nogIds[g.id] = 1;
    });
    var ids = dict();
    out.rules = p.rules.filter(isObj).map(function (r, i) {
      var e = isObj(r.evidence) ? r.evidence : null;
      var id = str(r.id) || 'r' + (i + 1);
      return {
        id: id, enabled: r.enabled !== false, action: r.action === 'deny' ? 'deny' : 'allow',
        sources: strList(r.sources), destinations: strList(r.destinations),
        ports: uniqPorts((Array.isArray(r.ports) ? r.ports : []).filter(validPort)), allTraffic: !!r.allTraffic,
        description: str(r.description), autoDescription: !!r.autoDescription, origin: r.origin === 'manual' ? 'manual' : 'observed',
        evidence: e ? {
          flows: +e.flows || 0, bytes: +e.bytes || 0, pairs: +e.pairs || 0, seen: strList(e.seen),
          policies: (Array.isArray(e.policies) ? e.policies : []).filter(function (x) { return isObj(x) && typeof x.name === 'string'; })
            .map(function (x) { return { name: x.name, verdict: x.verdict === 'deny' ? 'deny' : 'permit' }; }),
          denied: !!e.denied, unsupported: strList(e.unsupported)
        } : null
      };
    });
    out.rules.forEach(function (r) {
      if (ids[r.id]) r.id = nextId(out.rules, 'r');
      ids[r.id] = 1;
    });
    return out;
  }

  return {
    VERSION: VERSION,
    ROW_LIMIT: ROW_LIMIT,
    EPHEMERAL_MIN: EPHEMERAL_MIN,
    ROLE_RE: ROLE_RE,
    SINK_ROLE: SINK_ROLE,
    roleOf: roleOf,
    tierHint: tierHint,
    appOf: appOf,
    isSinkRole: isSinkRole,
    tierOrder: tierOrder,
    normalizeRow: normalizeRow,
    parseIp: parseIp,
    parseCidr: parseCidr,
    cidrContains: cidrContains,
    hostCidr: hostCidr,
    compareIp: compareIp,
    isPublicIp: isPublicIp,
    normProto: normProto,
    portKey: portKey,
    uniqPorts: uniqPorts,
    serviceName: serviceName,
    portLabel: portLabel,
    formatPortsText: formatPortsText,
    parsePortsText: parsePortsText,
    isDns1123Label: isDns1123Label,
    isDns1123Subdomain: isDns1123Subdomain,
    toK8sName: toK8sName,
    toLabelValue: toLabelValue,
    parseLabelsText: parseLabelsText,
    formatLabelsText: formatLabelsText,
    autoDescription: autoDescription,
    draftKey: draftKey,
    deriveRules: deriveRules,
    newPolicy: newPolicy,
    buildPolicy: buildPolicy,
    nextId: nextId,
    buildNogIndex: buildNogIndex,
    validate: validate,
    uncovered: uncovered,
    ignoreRules: ignoreRules,
    depKey: depKey,
    addRules: addRules,
    renameNog: renameNog,
    renameError: renameError,
    nogStatus: nogStatus,
    makeResolver: makeResolver,
    toRestBody: toRestBody,
    toNogBodies: toNogBodies,
    toJson: toJson,
    toYaml: toYaml,
    toYamlDocs: toYamlDocs,
    headerComments: headerComments,
    toCsv: toCsv,
    overrideLines: overrideLines,
    rangeText: rangeText,
    shortTime: shortTime,
    toDraftDoc: toDraftDoc,
    fromDraftDoc: fromDraftDoc,
    shortList: shortList
  };
}));
