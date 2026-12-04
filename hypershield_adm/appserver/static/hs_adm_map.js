// Hypershield ADM map: tiered dependency graph per VRF, drawn as plain SVG.
// Group and host views, per application filter, details on click, and the Policy tab (hs_adm_policy.js).
// Data: `hs_adm_pairs` macro (IPFIX edge summary plus DPU FWPOLICY syslog, enriched with NOG/NetBox names).
require([
  'splunkjs/mvc',
  'splunkjs/mvc/searchmanager',
  'splunkjs/mvc/simplexml/ready!'
], function (mvc, SearchManager) {
  'use strict';

  var SVGNS = 'http://www.w3.org/2000/svg';
  var NODE_W = 210, NODE_H = 48, COL_W = 330, ROW_H = 72, LANE_PAD = 46, TOP = 10;
  var ARC_BASE = 18, ARC_STEP = 14, SINK_GAP = 110;
  var SINK_ROLE = /^(world|internet|common-services|shared|dns|ntp)$/;
  var ALL = '__all__';
  var ROW_LIMIT = 5000; // the search below ends with | head 5000

  // hs_adm_policy_core.js holds the same naming rules for the Policy tab; test/unit/core.test.js keeps them identical.
  // NOG name = <application>-<role>. A name without a known role suffix is its own application.
  var ROLE_RE = /^(.*?)-(app-lb|app-servers|app-subnet|db-lb|db-servers|db-subnet|web|api|lb|app|db|clients|users|admins|world|internet|common-services|shared|dns|ntp|quarantine|vms|vrf-any|partner-[a-z0-9-]+)$/;
  // Overrides from the hs_app_map lookup (Setup page) win over the name convention.
  var appMap = {};
  function roleOf(group) {
    if (appMap[group] && appMap[group].tier) return appMap[group].tier;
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
  function isSink(n) { return SINK_ROLE.test(roleOf(n.group)); }
  function appOf(group, kind) {
    if (kind === 'ip') return null;
    if (appMap[group] && appMap[group].app) return appMap[group].app;
    var m = ROLE_RE.exec(group);
    return m ? m[1] : group;
  }

  var SPL = '`hs_adm_pairs("$vrf$")` ' +
    '| table vrf_name client client_app client_name client_kind server server_app server_name server_kind ' +
    'server_port proto port pair flows bytes deny seen decision policy ' +
    'client_map_app client_map_tier server_map_app server_map_tier | head 5000';

  var search = new SearchManager({
    id: 'hs_adm_map_search',
    search: mvc.tokenSafe(SPL),
    earliest_time: mvc.tokenSafe('$tr.earliest$'),
    latest_time: mvc.tokenSafe('$tr.latest$'),
    preview: false
  }, { tokens: true });

  var root = document.getElementById('hs-adm');
  var state = {
    rows: [], mode: 'group', app: null, showDenied: false, selected: null,
    view: 'map', loaded: false, range: { from: '', to: '' }
  };

  root.innerHTML =
    '<div class="hsadm-bar">' +
    '  <span class="hsadm-tabs" role="tablist" aria-label="View">' +
    '    <button role="tab" data-view="map" class="hsadm-tab active" aria-selected="true">Map</button>' +
    '    <button role="tab" data-view="policy" class="hsadm-tab" aria-selected="false">Policy</button>' +
    '  </span>' +
    '  <label class="hsadm-lbl">Application <select class="hsadm-app"></select></label>' +
    '  <button data-mode="group" class="hsadm-btn hsadm-maponly active">Group view</button>' +
    '  <button data-mode="host" class="hsadm-btn hsadm-maponly">Host view</button>' +
    '  <label class="hsadm-lbl hsadm-maponly"><input type="checkbox" class="hsadm-denied"> Show denied</label>' +
    '  <button type="button" class="hsadm-btn hsadm-maponly hsadm-sidebtn" aria-controls="hsadm-details" aria-expanded="true">Hide details</button>' +
    '  <span class="hsadm-dl hsadm-maponly" role="group" aria-label="Download">Download' +
    '    <button type="button" class="hsadm-btn" data-dl="svg" title="Download the map as an SVG image">SVG</button>' +
    '    <button type="button" class="hsadm-btn" data-dl="png" title="Download the map as a PNG image">PNG</button>' +
    '    <button type="button" class="hsadm-btn" data-dl="policy" title="Open the Policy tab and download this application\'s policy as YAML">Policy YAML</button>' +
    '    <button type="button" class="hsadm-btn" data-dl="pdf" title="Download one PDF with the map and this application\'s policy">PDF report</button>' +
    '  </span>' +
    '  <span class="hsadm-legend hsadm-maponly">' +
    '    <i class="lg nog"></i>NOG <i class="lg netbox"></i>NetBox name <i class="lg ip"></i>Unmapped IP' +
    '    <i class="le permit"></i>Permit <i class="le logonly"></i>Policy log only <i class="le deny"></i>Deny or dropped <i class="le none"></i>No policy log' +
    '  </span>' +
    '  <span class="hsadm-status hsadm-maponly"></span>' +
    '</div>' +
    '<div class="hsadm-printhead"></div>' +
    '<div class="hsadm-main"><div class="hsadm-canvas"></div><div class="hsadm-side" id="hsadm-details"></div></div>' +
    '<div class="hsadm-policy" style="display:none"></div>';

  var canvas = root.querySelector('.hsadm-canvas');
  var side = root.querySelector('.hsadm-side');
  var printHead = root.querySelector('.hsadm-printhead');
  var status = root.querySelector('.hsadm-status');
  var appSel = root.querySelector('.hsadm-app');

  // What the Policy tab builds from: the same rows, application, VRF and time range as the map.
  function policyContext() {
    var t = mvc.Components.getInstance('submitted') || mvc.Components.getInstance('default');
    function tok(k) { var v = t && t.get ? t.get(k) : null; return v == null ? '' : String(v); }
    return {
      rows: state.rows, app: state.app, appMap: appMap, vrf: tok('vrf') || '*',
      earliest: tok('tr.earliest'), latest: tok('tr.latest'), from: state.range.from, to: state.range.to,
      truncated: state.rows.length >= ROW_LIMIT, loading: !state.loaded, failed: !!state.failed, error: state.error || ''
    };
  }
  // The Policy tab loads on its own, so the map keeps working even if the tab's files fail to load.
  // Splunk serves app files with a one-year cache, and only the view's own files carry the app build number in
  // their URL. So the tab's files load from the versioned folder of the view's stylesheet, and an upgrade reaches
  // every browser. Without that stylesheet link they load by module id, from the unversioned folder.
  function policyModuleId() {
    var links = document.querySelectorAll('link[rel="stylesheet"]');
    for (var i = 0; i < links.length; i++) {
      var m = /^(.*\/app\/hypershield_adm)\/hs_adm_map\.css(?:[?#].*)?$/.exec(links[i].getAttribute('href') || '');
      if (!m) continue;
      try {
        require.config({ paths: { hypershield_adm_static: m[1] } });
        return 'hypershield_adm_static/hs_adm_policy';
      } catch (e) { break; }
    }
    return '../app/hypershield_adm/hs_adm_policy';
  }
  var policyEl = root.querySelector('.hsadm-policy');
  // Until the tab's files arrive, a Policy YAML or PDF report click is remembered and run once they do.
  var yamlAsked = false, pdfAsked = false;
  var policy = { update: function () {}, show: function () {}, hide: function () {}, downloadYaml: function () { yamlAsked = true; },
    downloadReport: function () { pdfAsked = true; status.textContent = 'Loading the report files...'; }, preparePrint: function () { return false; } };
  require([policyModuleId()], function (policyTab) {
    policy = policyTab.create({ mvc: mvc, app: 'hypershield_adm', container: policyEl, getContext: policyContext,
      mapReport: mapReport, notify: function (text) { status.textContent = text; } });
    if (yamlAsked) policy.downloadYaml();
    if (pdfAsked) policy.downloadReport();
    if (state.view === 'policy') policy.show();
    else policy.update();   // map data may have arrived first: start loading the NOG lookup and the draft
  }, function (err) {
    policyEl.innerHTML = '<div class="hsadm-empty">The Policy tab could not load: ' + esc(err && err.message) +
      '. Check the browser console, and that hs_adm_policy.js and hs_adm_policy_core.js are in the app\'s appserver/static folder.</div>';
  });

  function setView(v) {
    state.view = v;
    root.classList.toggle('hsadm-viewpolicy', v === 'policy');
    policyEl.style.display = v === 'policy' ? '' : 'none';
    Array.prototype.forEach.call(root.querySelectorAll('.hsadm-tab'), function (t) {
      var on = t.getAttribute('data-view') === v;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    if (v === 'policy') policy.show(); else policy.hide();
    try {
      history.replaceState(history.state, '', location.pathname + location.search + (v === 'policy' ? '#policy' : ''));
    } catch (e) { /* the view still switches */ }
  }
  Array.prototype.forEach.call(root.querySelectorAll('.hsadm-tab'), function (t) {
    t.addEventListener('click', function () { setView(t.getAttribute('data-view')); });
  });

  Array.prototype.forEach.call(root.querySelectorAll('.hsadm-btn[data-mode]'), function (b) {
    b.addEventListener('click', function () {
      state.mode = b.getAttribute('data-mode');
      state.selected = null;
      Array.prototype.forEach.call(root.querySelectorAll('.hsadm-btn[data-mode]'), function (x) {
        x.classList.toggle('active', x === b);
      });
      render();
    });
  });

  // The Details panel can be hidden so the map uses the full width. The choice is kept in this browser, and the
  // panel comes back when you click a node or a dependency.
  var SIDE_KEY = 'hypershield_adm.map.details';
  var sideBtn = root.querySelector('.hsadm-sidebtn');
  function sideShown() { return !root.classList.contains('hsadm-noside'); }
  function setSide(show, remember) {
    root.classList.toggle('hsadm-noside', !show);
    sideBtn.textContent = show ? 'Hide details' : 'Show details';
    sideBtn.setAttribute('aria-expanded', show ? 'true' : 'false');
    if (remember !== false) {
      try { window.localStorage.setItem(SIDE_KEY, show ? 'shown' : 'hidden'); } catch (e) { /* kept for this page only */ }
    }
  }
  try { if (window.localStorage.getItem(SIDE_KEY) === 'hidden') setSide(false, false); } catch (e) { /* shown */ }
  sideBtn.addEventListener('click', function () { setSide(!sideShown()); });
  side.addEventListener('click', function (ev) {
    if (ev.target.closest && ev.target.closest('.hsadm-sideclose')) { setSide(false); sideBtn.focus(); }
  });

  // Downloads: the map as SVG or PNG, as drawn now, and the policy as YAML through the Policy tab.
  Array.prototype.forEach.call(root.querySelectorAll('.hsadm-btn[data-dl]'), function (b) {
    b.addEventListener('click', function () {
      var kind = b.getAttribute('data-dl');
      if (kind === 'svg') downloadSvg();
      else if (kind === 'png') downloadPng();
      else if (kind === 'pdf') policy.downloadReport();
      else { policy.downloadYaml(); setView('policy'); }
    });
  });
  appSel.addEventListener('change', function () { state.app = appSel.value; state.selected = null; render(); policy.update(); });
  root.querySelector('.hsadm-denied').addEventListener('change', function (ev) {
    state.showDenied = ev.target.checked; state.selected = null; render();
  });

  // The Policy tab waits while a search runs, and refuses to build from the rows of an earlier search that failed.
  search.on('search:start', function () {
    status.textContent = 'Searching...';
    state.searchVrf = vrfToken();
    state.loaded = false;
    state.failed = false;
    state.error = '';
    policy.update();
  });
  search.on('search:failed search:error', function (a, b) {
    var m = a && a.content && a.content.messages;
    state.error = m && m.length ? m.map(function (x) { return x.text; }).join(' ') : typeof a === 'string' ? a : (b && b.message) || '';
    status.textContent = 'Search failed';
    state.loaded = true;
    state.failed = true;
    policy.update();
  });
  search.on('search:done', function (p) {
    var c = (p && p.content) || {};
    state.range = { from: c.earliestTime || '', to: c.latestTime || '' };
    if (c.resultCount === 0) {
      state.rows = []; state.rowsVrf = rowsVrf(); state.loaded = true; state.failed = false; fillApps(); render(); policy.update();
    }
  });
  var results = search.data('results', { count: 0, output_mode: 'json_rows' });
  results.on('data', function () {
    var d = results.data();
    appMap = {};
    state.rows = d.rows.map(function (r) {
      var o = {};
      d.fields.forEach(function (k, i) { o[k] = r[i]; });
      if (o.client_map_app || o.client_map_tier) appMap[o.client_app] = { app: o.client_map_app, tier: o.client_map_tier };
      if (o.server_map_app || o.server_map_tier) appMap[o.server_app] = { app: o.server_map_app, tier: o.server_map_tier };
      return o;
    }).map(function (o) {
      o.flows = +o.flows || 0;
      o.bytes = +o.bytes || 0;
      o.deny = String(o.deny) === '1';
      o.decision = [].concat(o.decision || []);
      o.policy = [].concat(o.policy || []);
      o.client_appname = appOf(o.client_app, o.client_kind);
      o.server_appname = appOf(o.server_app, o.server_kind);
      return o;
    });
    state.rowsVrf = rowsVrf();
    state.selected = null;
    state.loaded = true;
    state.failed = false;
    fillApps();
    render();
    policy.update();
  });
  function rowsVrf() { return state.searchVrf == null ? vrfToken() : state.searchVrf; }
  // Export > Print, or the browser's own print: the map on the first page and the policy after it, when one
  // application is shown and its policy is ready. Otherwise only the view on screen prints.
  window.addEventListener('beforeprint', function () {
    var both = !!(state.app && state.app !== ALL && state.loaded && !state.failed && policy.preparePrint());
    root.classList.toggle('hsadm-printboth', both);
  });
  window.addEventListener('afterprint', function () { root.classList.remove('hsadm-printboth'); });
  setView(/^#policy$/.test(location.hash) ? 'policy' : 'map');

  // Applications ranked by how many groups they have; the busiest one is shown first.
  function fillApps() {
    var count = {};
    state.rows.forEach(function (r) {
      [[r.client_appname, r.client_app], [r.server_appname, r.server_app]].forEach(function (p) {
        if (p[0]) (count[p[0]] = count[p[0]] || {})[p[1]] = 1;
      });
    });
    var apps = Object.keys(count).sort(function (a, b) {
      return Object.keys(count[b]).length - Object.keys(count[a]).length || a.localeCompare(b);
    });
    if (state.app !== ALL && apps.indexOf(state.app) < 0) state.app = apps[0] || ALL;
    appSel.innerHTML = apps.map(function (a) {
      return '<option value="' + esc(a) + '">' + esc(a) + ' (' + Object.keys(count[a]).length + ' groups)</option>';
    }).join('') + '<option value="' + ALL + '">All applications</option>';
    appSel.value = state.app;
  }

  function el(tag, attrs, parent) {
    var e = document.createElementNS(SVGNS, tag);
    Object.keys(attrs || {}).forEach(function (k) { e.setAttribute(k, attrs[k]); });
    if (parent) parent.appendChild(e);
    return e;
  }

  function fmtBytes(b) {
    var u = ['B', 'KB', 'MB', 'GB', 'TB'], i = 0;
    while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
    return (i ? b.toFixed(1) : b) + ' ' + u[i];
  }

  function edgeClass(e) {
    if (e.deny) return 'deny';
    if (e.permit) return e.ipfix ? 'permit' : 'logonly';
    return 'none';
  }

  // Collapse IP level rows into nodes and edges for the current mode and application.
  function buildGraph() {
    var nodes = {}, edges = {};
    function node(vrf, ip, group, name, kind, appname) {
      // Host view expands the application tiers only; shared services and the Internet stay one node each.
      var asGroup = state.mode === 'group' || SINK_ROLE.test(roleOf(group));
      var key = asGroup ? vrf + '|' + group : vrf + '|' + ip;
      var n = nodes[key];
      if (!n) {
        n = nodes[key] = {
          key: key, vrf: vrf, group: group, appname: appname, kind: kind, members: {}, collapsed: asGroup,
          label: asGroup ? group : (name || ip),
          sub: asGroup ? '' : (group !== (name || ip) ? group : ip)
        };
      }
      n.members[ip] = name || '';
      return n;
    }
    state.rows.forEach(function (r) {
      if (r.deny && !state.showDenied) return;
      if (state.app !== ALL && r.client_appname !== state.app && r.server_appname !== state.app) return;
      var c = node(r.vrf_name, r.client, r.client_app, r.client_name, r.client_kind, r.client_appname);
      var s = node(r.vrf_name, r.server, r.server_app, r.server_name, r.server_kind, r.server_appname);
      // Traffic between hosts of one group (for example database replication) is drawn as a loop on the group.
      if (c === s && !c.collapsed) return;
      var k = c.key + '>' + s.key + (r.deny ? '#deny' : '');
      var e = edges[k] || (edges[k] = {
        key: k, from: c, to: s, ports: {}, policies: {}, flows: 0, bytes: 0, pairs: {}, deny: r.deny
      });
      e.ports[r.port] = (e.ports[r.port] || 0) + r.flows;
      e.flows += r.flows;
      e.bytes += r.bytes;
      e.pairs[r.client + '>' + r.server] = 1;
      if (r.seen === 'ipfix') e.ipfix = true;
      r.policy.forEach(function (p) { if (p) e.policies[p] = r.deny ? 'deny' : 'permit'; });
      if (r.decision.indexOf('permit') >= 0) e.permit = true;
    });
    return { nodes: nodes, edges: Object.keys(edges).map(function (k) { return edges[k]; }) };
  }

  // Longest path layering, capped so cycles cannot loop forever, then one barycenter pass.
  function layoutLane(nodes, edges) {
    var n = nodes.length;
    // The role in the NOG name gives a minimum tier, so a tier with no observed upstream still sits in order.
    nodes.forEach(function (x) { x.rank = tierHint(roleOf(x.group)); });
    for (var it = 0; it < n; it++) {
      var changed = false;
      edges.forEach(function (e) {
        if (e.to.rank < e.from.rank + 1 && e.from.rank + 1 < n + 5) {
          e.to.rank = e.from.rank + 1;
          changed = true;
        }
      });
      if (!changed) break;
    }
    var cols = [];
    nodes.forEach(function (x) { (cols[x.rank] = cols[x.rank] || []).push(x); });
    cols = cols.filter(Boolean);
    cols.forEach(function (col, ci) {
      col.forEach(function (x) {
        var preds = edges.filter(function (e) { return e.to === x && e.from.col !== undefined; });
        x.bary = preds.length ? preds.reduce(function (a, e) { return a + e.from.row; }, 0) / preds.length : 0;
      });
      col.sort(function (a, b) { return a.bary - b.bary || a.label.localeCompare(b.label); });
      col.forEach(function (x, ri) { x.col = ci; x.row = ri; });
    });
    return { cols: cols.length, rows: Math.max.apply(null, cols.map(function (c) { return c.length; })) };
  }

  function render() {
    canvas.innerHTML = '';
    printHead.textContent = headText();
    var pb = root.querySelector('.hsadm-btn[data-dl="policy"]');
    pb.disabled = !state.app || state.app === ALL;
    pb.title = pb.disabled ? 'Choose one application first: a policy covers one application'
      : 'Open the Policy tab and download this application\'s policy as YAML';
    var g = buildGraph();
    var all = Object.keys(g.nodes).map(function (k) { return g.nodes[k]; });
    status.textContent = all.length + ' nodes, ' + g.edges.length + ' dependencies';
    if (!all.length) {
      canvas.innerHTML = '<div class="hsadm-empty">No flows in this time range.</div>';
      showSide(null);
      return;
    }

    var lanes = {};
    all.forEach(function (x) { (lanes[x.vrf] = lanes[x.vrf] || []).push(x); });
    var laneNames = Object.keys(lanes).sort();
    var y = TOP, maxW = 0, laneBoxes = [];
    laneNames.forEach(function (v) {
      var ln = lanes[v];
      ln.forEach(function (x) { delete x.col; delete x.row; });
      // Shared services and the Internet sit in their own row under the tiers, since every tier talks to them.
      var main = ln.filter(function (x) { return !isSink(x); });
      var sinks = ln.filter(isSink).sort(function (p, q) { return p.label.localeCompare(q.label); });
      var le = g.edges.filter(function (e) { return e.from.vrf === v && !e.deny && e.from !== e.to && !isSink(e.to) && !isSink(e.from); });
      var dim = main.length ? layoutLane(main, le) : { cols: 0, rows: 0 };
      // Edges that skip a tier or go backwards arc over the row, so the lane needs headroom for the widest arc.
      var span = 0;
      g.edges.forEach(function (e) {
        // A loop on a group needs no arc room: it fits in the lane padding above the group.
        if (e.from.vrf === v && e.from !== e.to && !isSink(e.to) && !isSink(e.from) && e.to.col - e.from.col !== 1) {
          span = Math.max(span, Math.abs(e.to.col - e.from.col) || 1);
        }
      });
      var arcRoom = span ? ARC_BASE + ARC_STEP * span : 0;
      var top = y + LANE_PAD + arcRoom;
      main.forEach(function (x) {
        x.x = 30 + x.col * COL_W;
        x.y = top + x.row * ROW_H;
      });
      var cols = Math.max(dim.cols, sinks.length);
      var sinkY = top + dim.rows * ROW_H + (dim.rows ? SINK_GAP : 0);
      var sx0 = 30 + Math.max(0, (dim.cols - sinks.length)) * COL_W / 2;
      sinks.forEach(function (x, i) { x.x = sx0 + i * COL_W; x.y = sinkY; x.col = -1; });
      var h = LANE_PAD + arcRoom + dim.rows * ROW_H + (sinks.length ? (dim.rows ? SINK_GAP : 0) + ROW_H : 0) + 10;
      var w = 60 + (Math.max(cols, 1) - 1) * COL_W + NODE_W;
      maxW = Math.max(maxW, w);
      laneBoxes.push({ vrf: v, y: y, h: h, w: w, n: ln.length });
      y += h + 18;
    });

    var svgW = Math.max(maxW + 20, 600);
    // The viewBox lets the map scale to the page when printed; on screen width and height fix its size.
    var svg = el('svg', { width: svgW, height: y, viewBox: '0 0 ' + svgW + ' ' + y, class: 'hsadm-svg' }, canvas);
    var defs = el('defs', {}, svg);
    ['permit', 'logonly', 'deny', 'none'].forEach(function (c) {
      var m = el('marker', {
        id: 'hsadm-arrow-' + c, viewBox: '0 0 10 10', refX: 9, refY: 5,
        markerWidth: 9, markerHeight: 9, markerUnits: 'userSpaceOnUse', orient: 'auto-start-reverse'
      }, defs);
      el('path', { d: 'M0,0 L10,5 L0,10 z', class: 'arrow ' + c }, m);
    });

    laneBoxes.forEach(function (b) {
      el('rect', { x: 8, y: b.y, width: Math.max(b.w, 400), height: b.h, rx: 10, class: 'lane' }, svg);
      var t = el('text', { x: 22, y: b.y + 24, class: 'lane-title' }, svg);
      t.textContent = 'VRF ' + b.vrf + '  ·  ' + b.n + (state.mode === 'group' ? ' groups' : ' nodes');
    });

    var edgeEls = [], nodeEls = [];
    // Line width scales with host pairs between groups. Loops are left out of the scale, so a busy loop
    // does not thin every other edge, and are capped at the widest edge.
    var maxPairs = Math.max.apply(null, g.edges.filter(function (e) { return e.from !== e.to; })
      .map(function (e) { return Object.keys(e.pairs).length; }).concat([1]));

    g.edges.forEach(function (e) {
      var a = e.from, b = e.to, d;
      // A denied edge between the same two nodes as a permitted one runs a little lower.
      var off = e.deny && g.edges.some(function (o) { return o !== e && o.from === a && o.to === b; }) ? 14 : 0;
      var x1 = a.x + NODE_W, y1 = a.y + NODE_H / 2 + off, x2 = b.x, y2 = b.y + NODE_H / 2 + off;
      var lx, ly, label = true;
      if (a === b) {
        // A loop on the top right corner of the group.
        var qx = a.x + NODE_W - 34, qy = a.y + off;
        d = 'M' + qx + ',' + qy + ' C' + qx + ',' + (qy - 30) + ' ' + (a.x + NODE_W + 30) + ',' + (a.y + 4 + off) + ' ' +
          (a.x + NODE_W) + ',' + (a.y + 16 + off);
        lx = a.x + NODE_W + 12;
        ly = a.y - 16 + off;
      } else if (isSink(b) && !isSink(a)) {
        // Down into the shared or Internet row. No label; ports are in the details panel.
        var sx = a.x + NODE_W / 2 + off, sy = a.y + NODE_H, tx = b.x + NODE_W / 2 + off, ty = b.y;
        d = 'M' + sx + ',' + sy + ' C' + sx + ',' + (sy + (ty - sy) * 0.55) + ' ' + tx + ',' + (ty - (ty - sy) * 0.55) + ' ' + tx + ',' + ty;
        label = false;
      } else if (b.col === a.col + 1 || isSink(a)) {
        var mx = (x1 + x2) / 2;
        d = 'M' + x1 + ',' + y1 + ' C' + mx + ',' + y1 + ' ' + mx + ',' + y2 + ' ' + x2 + ',' + y2;
        lx = mx;
        ly = (y1 + y2) / 2 + (off ? 16 : -7);
      } else {
        // Skips a tier or goes backwards: arc over the row from top edge to top edge.
        var ax = a.x + NODE_W * 0.65, bx = b.x + NODE_W * 0.35;
        var cy = Math.min(a.y, b.y) - ARC_BASE - ARC_STEP * Math.max(Math.abs(b.col - a.col), 1) + off;
        d = 'M' + ax + ',' + a.y + ' C' + ax + ',' + cy + ' ' + bx + ',' + cy + ' ' + bx + ',' + b.y;
        lx = (ax + bx) / 2;
        ly = a.y + 0.75 * (cy - a.y) - 4;
      }
      var cls = edgeClass(e);
      var pairs = Object.keys(e.pairs).length;
      var gEl = el('g', { class: 'edge ' + cls }, svg);
      el('path', { d: d, class: 'edge-hit' }, gEl);
      el('path', {
        d: d, class: 'edge-line', 'stroke-width': state.mode === 'group' ? 1.5 + 2.5 * Math.min(pairs / maxPairs, 1) : 1.4,
        'marker-end': 'url(#hsadm-arrow-' + cls + ')'
      }, gEl);
      var ports = Object.keys(e.ports).sort(function (p, q) { return e.ports[q] - e.ports[p]; });
      var text = ports.slice(0, 3).join(', ') + (ports.length > 3 ? ' +' + (ports.length - 3) : '');
      // Edges into the shared row have no label (ports are in the details panel), so they get no text element.
      if (label) {
        var lt = el('text', { x: lx, y: ly, class: 'edge-label', 'text-anchor': 'middle' }, gEl);
        lt.textContent = text;
      }
      gEl.addEventListener('click', function (ev) { ev.stopPropagation(); select({ edge: e }); });
      edgeEls.push({ el: gEl, e: e });
    });

    all.forEach(function (x) {
      var gEl = el('g', { class: 'node ' + x.kind, transform: 'translate(' + x.x + ',' + x.y + ')' }, svg);
      el('rect', { width: NODE_W, height: NODE_H, rx: 8, class: 'node-box' }, gEl);
      var t = el('text', { x: 12, y: 20, class: 'node-label' }, gEl);
      t.textContent = x.label.length > 28 ? cut(x.label, 27) + '…' : x.label;
      var count = Object.keys(x.members).length;
      var s = el('text', { x: 12, y: 37, class: 'node-sub' }, gEl);
      s.textContent = x.collapsed
        ? count + (count === 1 ? ' host' : ' hosts') + (x.kind === 'ip' ? ' · not in a NOG' : '')
        : (x.sub.length > 32 ? cut(x.sub, 31) + '…' : x.sub);
      var title = el('title', {}, gEl);
      title.textContent = x.label;
      gEl.addEventListener('click', function (ev) { ev.stopPropagation(); select({ node: x }); });
      gEl.addEventListener('mouseenter', function () { highlight(x); });
      gEl.addEventListener('mouseleave', function () { highlight(state.selected && state.selected.node); });
      nodeEls.push({ el: gEl, n: x });
    });

    svg.addEventListener('click', function () { select(null); });

    function highlight(n) {
      var near = {};
      if (n) {
        near[n.key] = 1;
        g.edges.forEach(function (e) {
          if (e.from === n) near[e.to.key] = 1;
          if (e.to === n) near[e.from.key] = 1;
        });
      }
      nodeEls.forEach(function (o) { o.el.classList.toggle('dim', !!n && !near[o.n.key]); });
      edgeEls.forEach(function (o) {
        var on = n && (o.e.from === n || o.e.to === n);
        o.el.classList.toggle('dim', !!n && !on);
      });
    }

    function select(sel) {
      state.selected = sel;
      // Opens the panel for this page only: the remembered choice is the one made with the button or the x.
      if (sel && !sideShown()) setSide(true, false);
      highlight(sel && sel.node);
      edgeEls.forEach(function (o) { o.el.classList.toggle('sel', !!(sel && sel.edge === o.e)); });
      nodeEls.forEach(function (o) { o.el.classList.toggle('sel', !!(sel && sel.node === o.n)); });
      showSide(sel, g);
    }
    showSide(null, g);
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  // The first n UTF-16 units of s, without splitting a surrogate pair: half an emoji breaks the downloads.
  function cut(s, n) {
    var c = s.charCodeAt(n - 1);
    return s.slice(0, c >= 0xD800 && c <= 0xDBFF ? n - 1 : n);
  }
  // Characters XML 1.0 does not allow (control characters, unpaired surrogates) become U+FFFD, so that a name
  // such as one with \u0001 from NetBox cannot make the SVG unreadable.
  function xmlSafe(s) {
    return s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '\uFFFD')
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, '\uFFFD')
      .replace(/(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '$1\uFFFD');
  }

  // ---------- print header and downloads ----------

  function vrfToken() {
    var t = mvc.Components.getInstance('submitted') || mvc.Components.getInstance('default');
    var v = t && t.get ? t.get('vrf') : null;
    return v == null || v === '' ? '*' : String(v);
  }
  // "2026-11-27T14:00:00.000+00:00" -> "2026-11-27 14:00"
  function shortIso(s) {
    var m = /^(\d{4}-\d\d-\d\d)T(\d\d:\d\d)/.exec(String(s || ''));
    return m ? m[1] + ' ' + m[2] : String(s || '');
  }
  // The time range of the map on screen with its time zone, as the Policy tab writes it:
  // "2026-11-27 14:00 to 2026-12-04 14:00 UTC+00:00".
  function rangeText() {
    var a = state.range.from, b = state.range.to;
    if (!a || !b) return '';
    function zone(x) { var m = /(Z|[+-]\d\d:\d\d)$/.exec(String(x)); return m ? (m[1] === 'Z' ? ' UTC' : ' UTC' + m[1]) : ''; }
    return shortIso(a) + ' to ' + shortIso(b) + (zone(a) === zone(b) ? zone(b) : '');
  }
  // The VRF of the rows on screen, which is the VRF input's value when their search started: after a failed or
  // running search, the input already shows the next VRF.
  function drawnVrf() { return state.rowsVrf == null ? vrfToken() : state.rowsVrf; }
  function headText() {
    var app = !state.app || state.app === ALL ? 'All applications' : 'Application ' + state.app;
    var v = drawnVrf();
    var vrf = v === '*' ? 'all VRFs' : 'VRF ' + v;
    var range = rangeText();
    return 'ADM Map · ' + app + ' · ' + vrf + (range ? ' · ' + range : '');
  }
  function slug(s) { return String(s || '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'all'; }
  function fileBase(prefix) {
    var d = new Date();
    function p(x) { return (x < 10 ? '0' : '') + x; }
    var stamp = d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
    var vrf = drawnVrf();
    return (prefix || 'adm-map-') + slug(state.app === ALL ? 'all' : state.app) + (vrf !== '*' ? '-' + slug(vrf) : '') + '-' + stamp;
  }
  function saveBlob(blob, name) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); if (a.parentNode) a.parentNode.removeChild(a); }, 2000);
  }

  // A standalone copy of the map: computed styles are written onto each element, because the copy carries none
  // of the page's stylesheets. Click targets are dropped and a background is added. The fading of nodes and lines
  // around a hovered or selected node is left out, like in print: it is a screen state, and a fade still running
  // would be caught half way.
  var STYLE_PROPS = ['fill', 'fill-opacity', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-dasharray',
    'stroke-linecap', 'stroke-linejoin', 'opacity', 'font-family', 'font-size', 'font-weight', 'text-anchor', 'paint-order'];
  function mapSvg() {
    var live = canvas.querySelector('svg.hsadm-svg');
    if (!live) return null;
    var copy = live.cloneNode(true);
    var a = live.querySelectorAll('*'), b = copy.querySelectorAll('*');
    for (var i = 0; i < a.length; i++) {
      var cs = window.getComputedStyle(a[i]), st = [];
      var faded = a[i].classList && (a[i].classList.contains('node') || a[i].classList.contains('edge'));
      STYLE_PROPS.forEach(function (k) {
        if (faded && k === 'opacity') return;
        var v = cs.getPropertyValue(k);
        if (v) st.push(k + ':' + v);
      });
      b[i].setAttribute('style', st.join(';'));
      if (faded) b[i].classList.remove('dim');
    }
    Array.prototype.forEach.call(copy.querySelectorAll('.edge-hit'), function (x) { x.parentNode.removeChild(x); });
    var w = live.getAttribute('width'), h = live.getAttribute('height');
    copy.setAttribute('xmlns', SVGNS);
    var bg = el('rect', { width: w, height: h, fill: '#11171d' });
    copy.insertBefore(bg, copy.firstChild);
    var title = el('title', {});
    title.textContent = headText();
    copy.insertBefore(title, copy.firstChild);
    return { text: '<?xml version="1.0" encoding="UTF-8"?>\n' + xmlSafe(new XMLSerializer().serializeToString(copy)), w: +w, h: +h };
  }
  function downloadSvg() {
    var m = mapSvg();
    if (!m) { status.textContent = 'Nothing to download: the map is empty.'; return; }
    saveBlob(new Blob([m.text], { type: 'image/svg+xml;charset=utf-8' }), fileBase() + '.svg');
  }
  // The map drawn on a canvas at scale, from the same standalone SVG as the downloads. done(err, canvas): canvas is
  // null for an empty map.
  function mapCanvas(scale, done) {
    var m = mapSvg();
    if (!m) { done(null, null); return; }
    // Twice the screen size for sharp text, capped so that very large maps stay within canvas limits.
    var k = Math.min(scale, 8000 / m.w, 8000 / m.h);
    var img = new Image();
    img.onload = function () {
      var c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(m.w * k));
      c.height = Math.max(1, Math.round(m.h * k));
      var ctx = c.getContext('2d');
      ctx.scale(k, k);
      ctx.drawImage(img, 0, 0, m.w, m.h);
      done(null, c);
    };
    img.onerror = function () { done(new Error('the browser could not draw the map as an image')); };
    try {
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(m.text);
    } catch (e) {
      done(e);
    }
  }
  function downloadPng() {
    mapCanvas(2, function (err, c) {
      if (err) { status.textContent = 'PNG download failed. Use SVG.'; return; }
      if (!c) { status.textContent = 'Nothing to download: the map is empty.'; return; }
      try {
        c.toBlob(function (blob) {
          if (blob) saveBlob(blob, fileBase() + '.png');
          else status.textContent = 'PNG download failed. Use SVG.';
        }, 'image/png');
      } catch (e) {
        status.textContent = 'This browser blocks PNG export. Use SVG.';
      }
    });
  }
  // For the PDF report (hs_adm_pdf.js, through the Policy tab): the map as a JPEG at twice the screen size, and the
  // application, VRF, time range and file name of the map on screen. image is null for an empty map.
  function mapReport(done) {
    mapCanvas(2, function (err, c) {
      if (err) { done(err); return; }
      var meta = { app: !state.app || state.app === ALL ? 'All applications' : 'Application ' + state.app,
        vrf: drawnVrf() === '*' ? 'all VRFs' : 'VRF ' + drawnVrf(),
        range: rangeText() || 'the selected time range',
        fileBase: fileBase('adm-report-'), image: null };
      if (!c) { done(null, meta); return; }
      try {
        var bin = atob(c.toDataURL('image/jpeg', 0.92).split(',')[1]), bytes = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        meta.image = { jpeg: bytes, w: c.width, h: c.height };
        done(null, meta);
      } catch (e) {
        done(e);
      }
    });
  }

  var CLOSE = '<button type="button" class="hsadm-sideclose" title="Hide details" aria-label="Hide details">×</button>';
  function showSide(sel, g) {
    if (!sel) {
      side.innerHTML = CLOSE + '<h3>Details</h3><p class="muted">Click a node or a dependency. ' +
        'Hover a node to trace what it talks to.</p>' +
        '<p class="muted">A loop on a group is traffic between hosts of that group. ' +
        'The Policy tab turns this application\'s dependencies into allow rules.</p>' +
        '<p class="muted">Width of a line = number of distinct host pairs. ' +
        'Data is the 15 minute IPFIX summary plus DPU policy logs, so the newest quarter hour of IPFIX appears after the next scheduled run.</p>';
      return;
    }
    var h = '';
    if (sel.node) {
      var n = sel.node;
      var ins = g.edges.filter(function (e) { return e.to === n; });
      var outs = g.edges.filter(function (e) { return e.from === n; });
      h += '<h3>' + esc(n.label) + '</h3><div class="muted">VRF ' + esc(n.vrf) +
        (n.appname ? ' · application ' + esc(n.appname) : '') +
        (state.mode === 'host' ? ' · group ' + esc(n.group) : '') + '</div>';
      h += '<h4>Members</h4><table>';
      Object.keys(n.members).sort().forEach(function (ip) {
        h += '<tr><td>' + esc(ip) + '</td><td class="muted">' + esc(n.members[ip]) + '</td></tr>';
      });
      h += '</table>';
      h += '<h4>Consumes (' + outs.length + ')</h4>' + depList(outs, 'to');
      h += '<h4>Provides to (' + ins.length + ')</h4>' + depList(ins, 'from');
    } else {
      var e = sel.edge;
      h += '<h3>' + esc(e.from.label) + ' → ' + esc(e.to.label) + '</h3><div class="muted">VRF ' + esc(e.from.vrf) +
        (e.deny ? ' · <span class="bad">denied</span>' : '') + '</div>';
      h += '<table><tr><td>Flows</td><td>' + e.flows + '</td></tr><tr><td>Bytes</td><td>' + fmtBytes(e.bytes) +
        '</td></tr><tr><td>Host pairs</td><td>' + Object.keys(e.pairs).length + '</td></tr>' +
        '<tr><td>Seen in</td><td>' + (e.ipfix ? 'IPFIX' : 'DPU policy log only') + '</td></tr></table>';
      h += '<h4>Ports</h4><table>';
      Object.keys(e.ports).sort().forEach(function (p) {
        h += '<tr><td>' + esc(p) + '</td><td>' + (e.ipfix ? e.ports[p] + ' flows' : '') + '</td></tr>';
      });
      h += '</table><h4>Matched policy</h4>';
      var pol = Object.keys(e.policies);
      h += pol.length ? '<table>' + pol.map(function (p) {
        return '<tr><td>' + esc(p) + '</td><td class="' + (e.policies[p] === 'permit' ? 'ok' : 'bad') + '">' +
          esc(e.policies[p]) + '</td></tr>';
      }).join('') + '</table>' : '<p class="muted">No FWPOLICY log for this dependency in the time range.</p>';
      h += '<h4>Host pairs</h4><table>' + Object.keys(e.pairs).sort().map(function (p) {
        return '<tr><td>' + esc(p.replace('>', ' → ')) + '</td></tr>';
      }).join('') + '</table>';
    }
    side.innerHTML = CLOSE + h;
  }

  function depList(list, end) {
    if (!list.length) return '<p class="muted">None seen.</p>';
    return '<table>' + list.map(function (e) {
      return '<tr><td' + (e.deny ? ' class="bad"' : '') + '>' + esc(e[end].label) + '</td><td class="muted">' +
        esc(Object.keys(e.ports).join(', ')) + '</td></tr>';
    }).join('') + '</table>';
  }
});
