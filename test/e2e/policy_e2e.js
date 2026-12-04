// End-to-end test of ADM Map + Policy tab in the Splunk dashboard harness, with the Invoice App fixture.
// Run: node test/e2e/policy_e2e.js   Writes test/out/e2e-results.json and screenshots to test/out/.
'use strict';
var path = require('path');
var fs = require('fs');
var cp = require('child_process');
var harness = require('../harness/run.js');

var W = path.resolve(__dirname, '..', '..');   // repository root
var STATIC = path.join(W, 'hypershield_adm/appserver/static');
var FIX = path.join(W, 'test/fixtures/invoice.js');
var OUT = path.join(W, 'test/out');
fs.mkdirSync(OUT, { recursive: true });
var results = [];
var DASH = null, seenErrors = 0;
function newErrors() {
  if (!DASH) return [];
  var all = DASH.logs.pageErrors;
  var fresh = all.slice(seenErrors);
  seenErrors = all.length;
  return fresh.map(function (e) { return (e.message || String(e)) + ' @ ' + String(e.stack || '').split('\n').slice(1, 3).join(' | '); });
}

function py(script, args, input) {
  var r = cp.spawnSync('python3', ['-I', path.join(W, 'test/unit', script)].concat(args || []), { input: input, encoding: 'utf8' });
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}
function ok(cond, msg) { if (!cond) throw new Error(msg); }
function eq(a, b, msg) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(msg + ': got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b)); }

async function check(name, fn) {
  try {
    var detail = await fn();
    var pe = newErrors();
    if (pe.length) throw new Error('page errors during this step: ' + pe.join(' ;; '));
    results.push({ name: name, ok: true, detail: detail || '' });
    console.log('PASS ' + name + (detail ? ' :: ' + detail : ''));
  } catch (e) {
    newErrors();
    results.push({ name: name, ok: false, detail: e.message });
    console.log('FAIL ' + name + ' :: ' + e.message);
  }
}

// A downloaded PDF read back with poppler and qpdf: { pages, size, text(page), images }.
function readPdf(file) {
  function out(cmd, args) { return cp.spawnSync(cmd, args, { encoding: 'utf8' }).stdout || ''; }
  var q = cp.spawnSync('qpdf', ['--check', file], { encoding: 'utf8' });
  if (q.status !== 0) throw new Error('qpdf --check: ' + q.stdout + q.stderr);
  var info = out('pdfinfo', [file]);
  return {
    pages: +(/Pages:\s+(\d+)/.exec(info) || [])[1],
    size: (/Page size:\s+([\d.]+ x [\d.]+)/.exec(info) || [])[1],
    text: function (page) { return out('pdftotext', ['-layout'].concat(page ? ['-f', String(page), '-l', String(page)] : []).concat([file, '-'])); },
    images: out('pdfimages', ['-list', file]).split('\n').filter(function (l) { return /\bjpeg\b/.test(l); })
  };
}

async function rowCount(page) { return page.$$eval('.hsp-rules tbody tr[data-rule]', function (r) { return r.length; }); }
async function text(page, sel) { return page.$eval(sel, function (e) { return e.textContent.replace(/\s+/g, ' ').trim(); }); }
async function waitText(page, sel, re, timeout) {
  await page.waitForFunction(function (a) {
    var e = document.querySelector(a[0]);
    return e && new RegExp(a[1]).test(e.textContent);
  }, [sel, re.source], { timeout: timeout || 5000 });
}

async function main() {
  var dash = await harness.openDashboard({
    staticDir: STATIC, script: 'hs_adm_map.js', css: ['hs_adm_map.css', 'hs_adm_policy.css'], fixtures: FIX,
    viewport: { width: 1600, height: 1000 }, splunkStatic: 'harness-7'
  });
  var page = dash.page;
  DASH = dash;
  var dialogs = [];
  page.on('dialog', function (d) { dialogs.push(d.message()); d.accept(); });

  await check('map renders for the busiest application', async function () {
    await page.waitForSelector('svg.hsadm-svg', { timeout: 15000 });
    var app = await page.$eval('.hsadm-app', function (s) { return s.value; });
    eq(app, 'invoice', 'selected application');
    return await text(page, '.hsadm-status');
  });

  await check('traffic inside a group is drawn as a loop (db replication, lb VRRP)', async function () {
    var found = await page.evaluate(function () {
      var loops = [];
      Array.prototype.forEach.call(document.querySelectorAll('.hsadm-svg g.edge'), function (g) {
        g.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        var h = document.querySelector('.hsadm-side h3').textContent.split(' → ');
        if (h.length === 2 && h[0] === h[1]) loops.push(h.join(' → '));
      });
      document.querySelector('.hsadm-svg').dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return loops.sort();
    });
    eq(found, ['invoice-app-lb → invoice-app-lb', 'invoice-db → invoice-db'], 'loop edges');
  });
  await dash.screenshot('e2e-01-map');
  await dash.screenshot('e2e-01-map');

  await check('the Details panel hides, stays hidden after a reload, and reopens on a click', async function () {
    async function side() {
      return page.evaluate(function () {
        var s = document.querySelector('.hsadm-side'), b = document.querySelector('.hsadm-sidebtn');
        return { shown: getComputedStyle(s).display !== 'none', btn: b.textContent, expanded: b.getAttribute('aria-expanded'),
          canvas: Math.round(document.querySelector('.hsadm-canvas').getBoundingClientRect().width) };
      });
    }
    var before = await side();
    eq([before.shown, before.btn, before.expanded], [true, 'Hide details', 'true'], 'shown at first');
    await page.click('.hsadm-sideclose');
    var hidden = await side();
    eq([hidden.shown, hidden.btn, hidden.expanded], [false, 'Show details', 'false'], 'hidden by the close button');
    ok(hidden.canvas > before.canvas + 300, 'map wider: ' + before.canvas + ' -> ' + hidden.canvas);
    await dash.reload();
    await page.waitForSelector('svg.hsadm-svg', { timeout: 15000 });
    eq((await side()).shown, false, 'still hidden after a reload');
    await page.evaluate(function () { document.querySelector('.hsadm-svg g.node').dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    var back = await side();
    eq([back.shown, back.btn], [true, 'Hide details'], 'reopened by a click on a node');
    eq(await page.evaluate(function () { return localStorage.getItem('hypershield_adm.map.details'); }), 'hidden',
      'a click reopens the panel without changing the remembered choice');
    await page.click('.hsadm-sidebtn');
    eq((await side()).shown, false, 'hidden by the toolbar button');
    await page.click('.hsadm-sidebtn');
    eq((await side()).shown, true, 'shown by the toolbar button');
    await page.evaluate(function () { document.querySelector('.hsadm-svg').dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    return before.canvas + ' px wide with the panel, ' + hidden.canvas + ' px without';
  });

  await check('the map downloads as SVG and PNG, as drawn', async function () {
    // A selected node fades the others on screen. The file has neither the fading nor a fade caught half way.
    await page.evaluate(function () { document.querySelector('.hsadm-svg g.node').dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    var svg = await dash.download(function () { return page.click('.hsadm-btn[data-dl="svg"]'); });
    await page.evaluate(function () { document.querySelector('.hsadm-svg').dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    var faded = (svg.text.match(/<g [^>]*class="(?:node|edge)\b[^"]*"[^>]*>/g) || []).filter(function (t) { return /[;"]opacity:|\bdim\b/.test(t); });
    eq(faded, [], 'no faded nodes or lines in the file');
    ok(/^adm-map-invoice-prod-\d{8}-\d{4}\.svg$/.test(svg.filename), 'SVG name: ' + svg.filename);
    var x = cp.spawnSync('python3', ['-I', '-c', 'import sys, xml.etree.ElementTree as E; r = E.parse(sys.argv[1]).getroot(); ' +
      'ns = "{http://www.w3.org/2000/svg}"; print(r.tag, r.get("viewBox"), r.find(ns + "title").text, len(r.findall(".//" + ns + "text")))', svg.path], { encoding: 'utf8' });
    eq(x.status, 0, 'SVG parses: ' + x.stderr);
    ok(/^\{http:\/\/www\.w3\.org\/2000\/svg\}svg 0 0 \d+ \d+ ADM Map · Application invoice · VRF prod · 2026-11-27 14:00 to 2026-12-04 14:00 UTC\+00:00 \d+$/.test(x.stdout.trim()), 'SVG root, title and text: ' + x.stdout.trim());
    ok(svg.text.indexOf('edge-hit') < 0, 'no click targets');
    ok(/<rect[^>]*class="node-box"[^>]*style="[^"]*fill:\s*rgb\(27, 79, 114\)/.test(svg.text), 'NOG box colour written onto the element');
    ok(svg.text.indexOf('>invoice-app-lb<') > 0, 'node label present');
    var png = await dash.download(function () { return page.click('.hsadm-btn[data-dl="png"]'); });
    ok(/^adm-map-invoice-prod-\d{8}-\d{4}\.png$/.test(png.filename), 'PNG name: ' + png.filename);
    var buf = fs.readFileSync(png.path);
    eq(buf.slice(1, 4).toString('latin1'), 'PNG', 'PNG signature');
    var size = await page.$eval('svg.hsadm-svg', function (s) { return [+s.getAttribute('width'), +s.getAttribute('height')]; });
    eq([buf.readUInt32BE(16), buf.readUInt32BE(20)], [size[0] * 2, size[1] * 2], 'PNG at twice the map size');
    return (svg.text.length / 1024).toFixed(0) + ' KB SVG, ' + buf.readUInt32BE(16) + 'x' + buf.readUInt32BE(20) + ' PNG';
  });

  await check('Export > Print shows the map alone on page 1, scaled to the page', async function () {
    await page.emulateMedia({ media: 'print' });
    try {
    var st = await page.evaluate(function () {
      function shown(sel) { var e = document.querySelector(sel); return !!e && e.getClientRects().length > 0; }
      var svg = document.querySelector('svg.hsadm-svg');
      return { harnessChrome: shown('#hs-harness-title'), toolbar: shown('.hsadm-app'), legend: shown('.hsadm-legend'), side: shown('.hsadm-side'),
        head: shown('.hsadm-printhead') ? document.querySelector('.hsadm-printhead').textContent : null,
        svgFits: Math.round(svg.getBoundingClientRect().width) <= Math.round(document.querySelector('.hsadm-canvas').getBoundingClientRect().width) };
    });
    eq(st, { harnessChrome: false, toolbar: false, legend: true, side: false,
      head: 'ADM Map · Application invoice · VRF prod · 2026-11-27 14:00 to 2026-12-04 14:00 UTC+00:00', svgFits: true }, 'print layout');
    await page.pdf({ path: path.join(OUT, 'e2e-print-map.pdf'), printBackground: true, preferCSSPageSize: true });
    } finally {
      await page.emulateMedia({ media: 'screen' });
    }
    // Printing also prints the policy, after the map (see the next checks), so the map is the whole of page 1.
    var f = readPdf(path.join(OUT, 'e2e-print-map.pdf'));
    var m = /([\d.]+) x ([\d.]+)/.exec(f.size);
    ok(+m[1] > +m[2], 'landscape page: ' + f.size);
    ok(f.text(1).indexOf('ADM Map \u00b7 Application invoice \u00b7 VRF prod') >= 0 && f.text(1).indexOf('rules to export') < 0, 'page 1 is the map');
    return 'the map on landscape page 1 of ' + f.pages + ', ' + f.size + ' pt';
  });

  await check('Policy YAML on the map opens the Policy tab and downloads the policy', async function () {
    var dl = await dash.download(function () { return page.click('.hsadm-btn[data-dl="policy"]'); });
    eq(dl.filename, 'invoice-allow.yaml', 'file name');
    ok(/#policy$/.test(await page.evaluate(function () { return location.href; })), 'Policy tab shown');
    var y = py('yaml_check.py', [], dl.text);
    eq(y.code, 0, 'YAML parses: ' + y.err);
    var body = JSON.parse(y.out)[0];
    eq([body.name, body.spec.rules.length], ['invoice-allow', 14], 'policy in the file');
    await page.click('.hsadm-tab[data-view="map"]');
    await page.selectOption('.hsadm-app', '__all__');
    ok(await page.$eval('.hsadm-btn[data-dl="policy"]', function (b) { return b.disabled; }), 'disabled for All applications');
    await page.selectOption('.hsadm-app', 'invoice');
  });

  await check('PDF report on the map downloads the map and the policy in one file', async function () {
    var dl = await dash.download(function () { return page.click('.hsadm-btn[data-dl="pdf"]'); });
    ok(/^adm-report-invoice-prod-\d{8}-\d{4}\.pdf$/.test(dl.filename), 'file name: ' + dl.filename);
    var f = readPdf(dl.path);
    ok(f.pages >= 4 && f.size === '792 x 612', 'pages ' + f.pages + ', size ' + f.size);
    var size = await page.$eval('svg.hsadm-svg', function (s) { return [+s.getAttribute('width'), +s.getAttribute('height')]; });
    eq(f.images.length, 1, 'one image');
    ok(new RegExp('\\s' + size[0] * 2 + '\\s+' + size[1] * 2 + '\\s').test(f.images[0]), 'the map at twice its size: ' + f.images[0]);
    var p1 = f.text(1), all = f.text();
    ok(p1.indexOf('ADM report \u00b7 Application invoice \u00b7 VRF prod') >= 0 && /In this report/.test(p1), 'title and contents on page 1');
    ok(/Map data from 2026-11-27 14:00 to 2026-12-04 14:00 UTC\+00:00 \u00b7 generated \d{4}-\d\d-\d\d \d\d:\d\d UTC[+-]\d\d:\d\d by alice/.test(p1),
      'time range and generation time with their zones: ' + (/Map data from[^\n]*/.exec(p1) || [''])[0]);
    ['Policy invoice-allow', '14 rules to export', 'Checks', 'Rule 6: TCP 51544', 'Proposed network object groups', 'invoice-clients (new)',
      '10.40.9.15 (backup01)', 'Catch-all: the Hypershield default', 'Appendix: request body for POST /api/hs/v1/policies', 'name: invoice-allow'].forEach(function (t) {
      ok(all.indexOf(t) >= 0, 'the report has ' + t);
    });
    ok(all.replace(/\u00a0/g, ' ').indexOf('TCP : 8080 (HTTP alt)') >= 0, 'ports with their service names');
    return f.pages + ' pages';
  });

  await check('PDF report with All applications has the map and a note instead of a policy', async function () {
    await page.selectOption('.hsadm-app', '__all__');
    var dl = await dash.download(function () { return page.click('.hsadm-btn[data-dl="pdf"]'); });
    await page.selectOption('.hsadm-app', 'invoice');
    ok(/^adm-report-all-prod-\d{8}-\d{4}\.pdf$/.test(dl.filename), 'file name: ' + dl.filename);
    var f = readPdf(dl.path);
    eq(f.pages, 1, 'one page');
    ok(f.text().indexOf('The report has no policy, since the map shows all applications.') >= 0, 'the note');
  });

  await check('Policy tab builds 14 rules with the expected checks', async function () {
    await page.click('.hsadm-tab[data-view="policy"]');
    await page.waitForSelector('.hsp-rules tbody tr[data-rule]', { timeout: 10000 });
    // The tab's files come from the versioned folder of the view's stylesheet, as in Splunk Web.
    var ids = await page.$$eval('script[data-amd-id]', function (s) { return s.map(function (x) { return x.getAttribute('data-amd-id'); }).filter(function (x) { return /policy/.test(x); }); });
    eq(ids.sort(), ['hypershield_adm_static/hs_adm_policy', 'hypershield_adm_static/hs_adm_policy_core'], 'module ids');
    eq(await rowCount(page), 14, 'rule rows');
    var sum = await text(page, '.hsp-sum');
    ok(/14 rules to export/.test(sum) && /0 errors/.test(sum) && /3 warnings/.test(sum) && /2 notes/.test(sum), 'summary: ' + sum);
    ok(/#policy$/.test(await page.evaluate(function () { return location.href; })), 'URL ends with #policy');
    return sum;
  });

  await check('the catch-all is the last row of the table', async function () {
    var t = await page.$$eval('.hsp-rules tfoot tr.hsp-catchall td', function (c) {
      return c.map(function (x) { return x.textContent.trim(); }).filter(Boolean).join(' ');
    });
    ok(/^Deny Any Any All traffic Catch-all: the Hypershield default\. Traffic that matches no rule is denied\. Not written to the file\.$/.test(t), 'catch-all row: ' + t);
    return t;
  });

  await check('rule 1 shows consumer, provider and ports like the screenshot', async function () {
    var r = await page.$eval('tr[data-rule="r1"]', function (tr) {
      var c = tr.querySelectorAll('td.c-ref');
      return { src: c[0].textContent.trim(), dst: c[1].textContent.trim(), ports: tr.querySelector('td.c-ports').innerText.trim(),
        action: tr.querySelector('.hsp-pill').textContent.trim() };
    });
    eq(r, { src: 'campus-users', dst: 'invoice-app-lb', ports: 'TCP : 80 (HTTP)...1 more', action: 'Allow' }, 'rule 1');
  });

  await check('Export > Print on the Policy tab prints every port and check, and the catch-all once', async function () {
    await page.emulateMedia({ media: 'print' });
    var st;
    try {
      st = await page.evaluate(function () {
        function shown(e) { return !!e && e.getClientRects().length > 0; }
        var head = document.querySelectorAll('.hsp-rules thead th'), foot = document.querySelectorAll('.hsp-rules tfoot td');
        function cols(list) { return Array.prototype.reduce.call(list, function (n, c) { return n + (shown(c) ? c.colSpan : 0); }, 0); }
        var hidden = Array.prototype.filter.call(document.querySelectorAll('.hsp-issues li'), function (li) { return !shown(li); }).length;
        return {
          ports: document.querySelector('tr[data-rule="r1"] td.c-ports').innerText.replace(/\s+/g, ' ').trim(),
          ruleLinks: Array.prototype.filter.call(document.querySelectorAll('.hsp-link.goto'), shown).length > 0,
          hiddenChecks: hidden, tfoot: getComputedStyle(document.querySelector('.hsp-rules tfoot')).display,
          headCols: cols(head), footCols: cols(foot)
        };
      });
      await page.pdf({ path: path.join(OUT, 'e2e-print-policy.pdf'), printBackground: true, preferCSSPageSize: true });
    } finally {
      await page.emulateMedia({ media: 'screen' });
    }
    eq([st.ports, st.ruleLinks, st.hiddenChecks, st.tfoot, st.headCols === st.footCols], ['TCP : 80 (HTTP)TCP : 443 (HTTPS)', true, 0, 'table-row-group', true],
      'print: ' + JSON.stringify(st));
    var txt = cp.spawnSync('pdftotext', ['-layout', path.join(OUT, 'e2e-print-policy.pdf'), '-'], { encoding: 'utf8' }).stdout || '';
    var pages = (cp.spawnSync('pdfinfo', [path.join(OUT, 'e2e-print-policy.pdf')], { encoding: 'utf8' }).stdout.match(/Pages:\s+(\d+)/) || [])[1];
    eq((txt.match(/Catch-all: the Hypershield default/g) || []).length, 1, 'catch-all printed once in ' + pages + ' pages');
    return pages + ' pages, ' + st.headCols + ' columns';
  });

  await check('PDF report in the Policy tab gives the same report', async function () {
    var dl = await dash.download(function () { return page.click('.hsp-bar [data-act="pdf"]'); });
    var f = readPdf(dl.path);
    ok(f.pages >= 4 && f.images.length === 1 && f.text().indexOf('Policy invoice-allow') >= 0, 'pages ' + f.pages);
  });

  await check('Export > Print puts the map on page 1 and the policy after it', async function () {
    await page.evaluate(function () { window.dispatchEvent(new Event('beforeprint')); });
    await page.emulateMedia({ media: 'print' });
    var st, file = path.join(OUT, 'e2e-print-both.pdf');
    try {
      st = await page.evaluate(function () {
        function shown(e) { return !!e && e.getClientRects().length > 0; }
        return { both: document.getElementById('hs-adm').classList.contains('hsadm-printboth'), map: shown(document.querySelector('svg.hsadm-svg')),
          legend: shown(document.querySelector('.hsadm-legend')), rules: shown(document.querySelector('.hsp-rules')),
          policyBreak: getComputedStyle(document.querySelector('.hsadm-policy')).breakBefore };
      });
      await page.pdf({ path: file, printBackground: true, preferCSSPageSize: true });
    } finally {
      await page.emulateMedia({ media: 'screen' });
      await page.evaluate(function () { window.dispatchEvent(new Event('afterprint')); });
    }
    eq(st, { both: true, map: true, legend: true, rules: true, policyBreak: 'page' }, 'print layout');
    var f = readPdf(file);
    ok(f.text(1).indexOf('ADM Map \u00b7 Application invoice \u00b7 VRF prod') >= 0, 'page 1: the map under its heading');
    ok(f.text(1).indexOf('rules to export') < 0 && f.text(2).indexOf('14 rules to export') >= 0, 'page 2: the policy');
    ok(!(await page.$eval('#hs-adm', function (e) { return e.classList.contains('hsadm-printboth'); })), 'back to the screen layout');
    return f.pages + ' pages';
  });

  await check('hosts outside any NOG show as proposed groups', async function () {
    var proposed = await page.$$eval('.hsp-rules .hsp-chip.proposed', function (c) { return c.map(function (x) { return x.textContent.replace('new', '').trim(); }); });
    eq(proposed, ['invoice-clients', 'invoice-clients-2', 'invoice-internet'], 'proposed chips');
    var lines = await page.$eval('.hsp-ovl textarea', function (t) { return t.value; });
    eq(lines.split('\n'), ['invoice-clients,invoice,users', 'invoice-clients-2,invoice,users', 'invoice-internet,invoice,internet'], 'override lines');
  });
  await dash.screenshot('e2e-02-policy');

  await check('deleting the return-traffic rule clears its warning', async function () {
    await page.click('tr[data-rule="r6"] [data-act="del"]');
    eq(await rowCount(page), 13, 'rows after delete');
    ok(/2 warnings/.test(await text(page, '.hsp-sum')), 'warnings now 2');
  });

  await check('editing rule 1 ports', async function () {
    await page.click('tr[data-rule="r1"] [data-act="edit"]');
    await page.waitForSelector('.hsp-modal');
    eq(await page.$eval('#hsp-e-ports', function (i) { return i.value; }), 'TCP 80, 443', 'ports text in editor');
    await page.fill('#hsp-e-ports', 'TCP 443');
    await page.click('[data-m="save"]');
    await page.waitForSelector('.hsp-modal', { state: 'detached' });
    eq(await text(page, 'tr[data-rule="r1"] td.c-ports'), 'TCP : 443 (HTTPS)', 'rule 1 ports');
  });

  await check('a rule that an earlier rule covers is flagged', async function () {
    await page.click('[data-act="add"]');
    await page.waitForSelector('.hsp-modal');
    await page.fill('.hsp-chips[data-side="sources"] input', 'campus-users');
    await page.press('.hsp-chips[data-side="sources"] input', 'Enter');
    await page.fill('.hsp-chips[data-side="destinations"] input', 'invoice-app-lb');
    await page.press('.hsp-chips[data-side="destinations"] input', 'Enter');
    await page.fill('#hsp-e-ports', 'tcp:443');
    await dash.screenshot('e2e-03-editor');
    await page.click('[data-m="save"]');
    await page.waitForSelector('.hsp-modal', { state: 'detached' });
    eq(await rowCount(page), 14, 'rows after add');
    var issues = await text(page, '.hsp-issues');
    ok(/Adds nothing: rule 1 already allows all of this traffic\./.test(issues) || /Show all/.test(await text(page, '.hsp-checks')), 'redundant warning listed');
    var badge = await page.$eval('tr[data-rule="r15"] .hsp-badges', function (b) { return b.getAttribute('title'); });
    ok(/Adds nothing: rule 1/.test(badge), 'badge on the new rule: ' + badge);
  });

  await check('only one editor opens, and focus stays in it', async function () {
    await page.click('[data-act="add"]');
    await page.waitForSelector('.hsp-modal');
    for (var i = 0; i < 4; i++) await page.keyboard.press('Shift+Tab');
    var st = await page.evaluate(function () {
      document.querySelector('.hsp [data-act="add"]').click();
      var a = document.activeElement;
      return { modals: document.querySelectorAll('.hsp-modal-bg').length, inside: !!(a && a.closest('.hsp-modal')),
        inert: !!document.querySelector('.hsp').closest('[inert]') };
    });
    eq(st, { modals: 1, inside: true, inert: true }, 'editor state');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.hsp-modal', { state: 'detached' });
    var after = await page.evaluate(function () {
      var a = document.activeElement;
      return { act: a && a.getAttribute('data-act'), inert: !!document.querySelector('.hsp').closest('[inert]') };
    });
    eq(after, { act: 'add', inert: false }, 'focus back on Add rule, page usable');
  });

  await check('editor refuses a rule without ports', async function () {
    await page.click('[data-act="add"]');
    await page.fill('.hsp-chips[data-side="sources"] input', 'campus-users');
    await page.press('.hsp-chips[data-side="sources"] input', 'Enter');
    await page.fill('.hsp-chips[data-side="destinations"] input', 'invoice-db');
    await page.press('.hsp-chips[data-side="destinations"] input', 'Enter');
    await page.fill('#hsp-e-ports', '5432');
    await page.click('[data-m="save"]');
    var err = await text(page, '.hsp-merr');
    ok(/has no protocol/.test(err), 'error shown: ' + err);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.hsp-modal', { state: 'detached' });
    eq(await rowCount(page), 14, 'no rule added');
  });

  await check('the arrows move a rule, and copy puts a duplicate below it', async function () {
    async function order() { return page.$$eval('.hsp-rules tbody tr[data-rule]', function (r) { return r.map(function (x) { return x.getAttribute('data-rule'); }); }); }
    var before = await order();
    var second = before[1], third = before[2];
    await page.click('tr[data-rule="' + third + '"] [data-act="up"]');
    var moved = await order();
    eq([moved[1], moved[2]], [third, second], 'moved up');
    await page.click('tr[data-rule="' + third + '"] [data-act="down"]');
    eq(await order(), before, 'moved back down');
    await page.click('tr[data-rule="' + second + '"] [data-act="copy"]');
    var copied = await order();
    eq(copied.length, before.length + 1, 'one more rule');
    var dup = copied[2];
    function cells(id) {
      return page.$eval('tr[data-rule="' + id + '"]', function (tr) {
        return Array.prototype.map.call(tr.querySelectorAll('td.c-ref, td.c-ports'), function (c) { return c.innerText.trim(); });
      });
    }
    eq(await cells(dup), await cells(second), 'the copy has the same consumer, provider and ports');
    await page.click('tr[data-rule="' + dup + '"] [data-act="del"]');
    eq(await order(), before, 'copy deleted again');
  });

  await check('renaming a proposed NOG updates the rules', async function () {
    await page.fill('input[data-f="nogname"][data-name="invoice-clients"]', 'campus-unmapped');
    await page.press('input[data-f="nogname"][data-name="campus-unmapped"], input[data-f="nogname"][data-name="invoice-clients"]', 'Tab');
    await waitText(page, 'tr[data-rule="r2"] td.c-ref', /campus-unmapped/);
    var lines = await page.$eval('.hsp-ovl textarea', function (t) { return t.value; });
    ok(/^campus-unmapped,invoice,users$/m.test(lines), 'override line: ' + lines);
  });

  await check('a proposed NOG cannot take a name that is already in use', async function () {
    var sel = 'input[data-f="nogname"][data-name="invoice-clients-2"]';
    function refs() {
      return page.$$eval('.hsp-rules tbody td.c-ref', function (c) { return c.map(function (x) { return x.textContent.replace('new', '').trim(); }); });
    }
    var before = await refs();
    await page.fill(sel, 'campus-users');
    await page.press(sel, 'Tab');
    await waitText(page, '.hsp-msg', /Not renamed\. "campus-users" is an existing NOG\./);
    eq(await page.$eval(sel, function (i) { return i.value; }), 'invoice-clients-2', 'field restored');
    await page.fill(sel, 'campus-unmapped');
    await page.press(sel, 'Tab');
    await waitText(page, '.hsp-msg', /Not renamed\. "campus-unmapped" is the name of another proposed NOG\./);
    eq(await refs(), before, 'rule references unchanged');
    ok(before.indexOf('invoice-clients-2') >= 0, 'a rule uses invoice-clients-2');
  });

  var yamlDl, jsonDl;
  await check('editing the name and clicking Download at once keeps the click', async function () {
    await page.fill('input[data-f="name"]', 'invoice-zero-trust');
    yamlDl = await dash.download(function () { return page.click('[data-act="dl-yaml"]'); });
    eq(yamlDl.filename, 'invoice-zero-trust.yaml', 'file name');
    ok(/^# Hypershield security policy: request body for POST \/api\/hs\/v1\/policies\./.test(yamlDl.text), 'header comment');
    ok(/Create these network object groups first: campus-unmapped, invoice-clients-2, invoice-internet\./.test(yamlDl.text), 'NOG reminder');
  });

  await check('Download YAML in the Export section keeps focus and scroll after an edit', async function () {
    await page.fill('input[data-f="name"]', 'invoice-zt');
    var dl = await dash.download(function () { return page.click('[data-act="dl-yaml"][data-where="export"]'); });
    eq(dl.filename, 'invoice-zt.yaml', 'file name');
    await dash.settle();
    var after = await page.evaluate(function () {
      var b = document.querySelector('[data-act="dl-yaml"][data-where="export"]'), r = b.getBoundingClientRect();
      return { where: document.activeElement && document.activeElement.getAttribute('data-where'), inView: r.top >= 0 && r.bottom <= window.innerHeight, y: window.scrollY };
    });
    eq([after.where, after.inView], ['export', true], 'focus stays on the clicked button, which stays in view (scrollY ' + after.y + ')');
    await page.fill('input[data-f="name"]', 'invoice-zero-trust');
    await page.press('input[data-f="name"]', 'Tab');
  });

  await check('JSON download passes the documented-layout schema and equals the YAML', async function () {
    jsonDl = await dash.download(function () { return page.click('[data-act="dl-json"]'); });
    eq(jsonDl.filename, 'invoice-zero-trust.json', 'file name');
    var s = py('schema_check.py', ['policy'], jsonDl.text);
    eq(s.out, 'ok', 'schema ' + s.err);
    var y = py('yaml_check.py', [], yamlDl.text);
    eq(JSON.parse(y.out)[0], JSON.parse(jsonDl.text), 'YAML equals JSON');
    var body = JSON.parse(jsonDl.text);
    eq(body.spec.rules.length, 14, 'rules in the file');
    eq(body.spec.rules[0].destination.protoPorts, [{ protocol: 'TCP', port: 443 }], 'edited ports in the file');
    eq(body.spec.rules[1].source.networkRefs, [{ name: 'campus-unmapped' }], 'renamed NOG in the file');
    return (jsonDl.text.length / 1024).toFixed(1) + ' KB';
  });

  await check('NOG downloads pass the schema and match each other', async function () {
    var ny = await dash.download(function () { return page.click('[data-act="dl-nogs-yaml"]'); });
    var nj = await dash.download(function () { return page.click('[data-act="dl-nogs-json"]'); });
    eq([ny.filename, nj.filename], ['invoice-zero-trust-nogs.yaml', 'invoice-zero-trust-nogs.json'], 'file names');
    eq(py('schema_check.py', ['nogs'], nj.text).out, 'ok', 'schema');
    eq(JSON.parse(py('yaml_check.py', [], ny.text).out), JSON.parse(nj.text), 'YAML docs equal JSON');
    eq(JSON.parse(nj.text).map(function (g) { return g.name + ' ' + g.spec.cidrs.join(','); }),
      ['campus-unmapped 10.30.1.77/32,10.30.1.78/32', 'invoice-clients-2 10.40.9.15/32', 'invoice-internet 151.101.1.69/32'], 'NOG bodies');
  });

  await check('CSV download has one line per rule', async function () {
    var c = await dash.download(function () { return page.click('[data-act="dl-csv"]'); });
    eq(c.filename, 'invoice-zero-trust-rules.csv', 'file name');
    var lines = c.text.split('\r\n').filter(Boolean);
    eq(lines[0], 'Order,Enabled,Action,Consumer,Provider,Protocols and ports,Description,Flows,Bytes,Host pairs,Seen in,Matched policies,Checks', 'header');
    eq(lines.length, 15, 'header plus 14 rules');
  });

  await check('YAML preview and copy', async function () {
    await page.click('[data-act="yaml"]');
    var pre = await text(page, '.hsp-yaml');
    ok(/name: invoice-zero-trust/.test(pre), 'preview shows the name');
    await page.click('[data-act="copy-yaml"]');
    await waitText(page, '.hsp-msg', /copied|blocked/);
    return await text(page, '.hsp-msg');
  });
  await page.$eval('.hsp-sec:last-of-type', function (e) { e.scrollIntoView(); });
  await dash.screenshot('e2e-05-export');

  await check('Save draft writes one KV record', async function () {
    await page.click('[data-act="save"]');
    await waitText(page, '.hsp-msg', /Draft saved\./);
    var kv = await page.evaluate(function () { return window.__HS_MOCK__.kvDump(); });
    var recs = kv.hs_adm_policy_drafts || [];
    eq(recs.length, 1, 'records');
    var r = recs[0];
    eq([r._key, r.app, r.vrf, r.name, r.namespace, r.updated_by, r.created_by], ['p.invoice.prod', 'invoice', 'prod', 'invoice-zero-trust', 'hypershield', 'alice', 'alice'], 'record fields');
    eq(JSON.parse(r.doc).rules.length, 14, 'rules in the draft');
    ok(/Saved draft\. Last saved .* by alice\./.test(await text(page, '.hsp-state')), 'state line');
  });

  await check('reload reopens the saved draft and finds dependencies it does not allow', async function () {
    await dash.reload();
    await page.waitForSelector('.hsp-rules tbody tr[data-rule]', { timeout: 15000 });
    eq(await page.$eval('input[data-f="name"]', function (i) { return i.value; }), 'invoice-zero-trust', 'name');
    eq(await rowCount(page), 14, 'rows');
    eq(await text(page, 'tr[data-rule="r1"] td.c-ports'), 'TCP : 443 (HTTPS)', 'edited ports kept');
    var banner = await text(page, '.hsp-banner.info');
    ok(/^2 dependencies in the current map data are not allowed by this draft: campus-users to invoice-app-lb, invoice-db to invoice-app\./.test(banner), 'banner: ' + banner);
  });
  await dash.screenshot('e2e-04-draft-reopened');

  await check('Ignore hides the suggestions and Show them again restores them', async function () {
    await page.click('[data-act="ignoreuncov"]');
    eq(await page.$$eval('.hsp-banner.info', function (b) { return b.length; }), 0, 'banner gone');
    ok(/2 ignored dependencies\./.test(await text(page, '.hsp-state')), 'ignored count shown');
    await page.click('[data-act="unignore"]');
    ok(/^2 dependencies/.test(await text(page, '.hsp-banner.info')), 'banner back');
  });

  await check('Add them appends the missing rules', async function () {
    await page.click('[data-act="adduncov"]');
    eq(await rowCount(page), 16, 'rows');
    eq(await page.$$eval('.hsp-banner.info', function (b) { return b.length; }), 0, 'banner gone');
    ok(/Unsaved changes\./.test(await text(page, '.hsp-state')), 'marked unsaved');
    var last = await page.$eval('tr[data-rule="r17"] td.c-ports', function (e) { return e.textContent.trim(); });
    eq(last, 'TCP : 51544', 'only the missing port is added');
  });

  await check('Ungrouped view shows one row per port', async function () {
    var want = await page.evaluate(function () { return null; });
    jsonDl = await dash.download(function () { return page.click('[data-act="dl-json"]'); });
    var body = JSON.parse(jsonDl.text);
    want = body.spec.rules.reduce(function (n, r) { return n + Math.max(1, (r.destination.protoPorts || []).length); }, 0);
    await page.click('[data-act="view"][data-v="ungrouped"]');
    eq(await rowCount(page), want, 'ungrouped rows');
    await page.click('[data-act="view"][data-v="grouped"]');
    return want + ' rows';
  });

  await check('Delete draft removes the KV record and rebuilds from the map', async function () {
    var before = dialogs.length;
    await page.click('[data-act="discard"]');
    await waitText(page, '.hsp-msg', /Draft deleted/);
    ok(dialogs.length === before + 1 && /Delete the saved draft for invoice/.test(dialogs[dialogs.length - 1]), 'confirmation asked');
    var kv = await page.evaluate(function () { return window.__HS_MOCK__.kvDump(); });
    eq((kv.hs_adm_policy_drafts || []).length, 0, 'records left');
    eq(await rowCount(page), 14, 'rows after rebuild');
    eq(await page.$eval('input[data-f="name"]', function (i) { return i.value; }), 'invoice-zero-trust', 'name kept');
  });

  await check('Include denied flows adds the denied dependency', async function () {
    await page.check('input[data-f="denied"]');
    await page.waitForFunction(function () { return document.querySelectorAll('.hsp-rules tbody tr[data-rule]').length === 15; });
    var badges = await page.$$eval('.hsp-badges', function (b) { return b.map(function (x) { return x.getAttribute('title'); }).join('\n'); });
    ok(/Some of this traffic was denied/.test(badges), 'denied note on the rule');
    await page.uncheck('input[data-f="denied"]');
    await page.waitForFunction(function () { return document.querySelectorAll('.hsp-rules tbody tr[data-rule]').length === 14; });
  });

  await check('All applications asks for one application', async function () {
    await page.selectOption('.hsadm-app', '__all__');
    await waitText(page, '.hsp-notice', /Choose one application/);
    await page.selectOption('.hsadm-app', 'invoice');
    await page.waitForSelector('.hsp-rules tbody tr[data-rule]');
  });

  await check('KV store outage: drafts unavailable, rules still build, save reports the error', async function () {
    await page.evaluate(function () { window.__HS_MOCK__.kvFail = true; });
    await page.selectOption('.hsadm-app', 'billing');
    await waitText(page, '.hsp-banner.err', /Drafts are unavailable \(KV Store is disabled\)/);
    ok(await rowCount(page) >= 1, 'billing rules built');
    await page.click('[data-act="save"]');
    await waitText(page, '.hsp-msg', /Could not save: KV Store is disabled/);
    await page.evaluate(function () { window.__HS_MOCK__.kvFail = false; });
    await page.selectOption('.hsadm-app', 'invoice');
  });

  await check('a rule selection does not carry over to another application', async function () {
    await page.check('tr[data-rule="r1"] input[data-f="sel"]');
    await page.check('tr[data-rule="r2"] input[data-f="sel"]');
    ok(/Delete selected \(2\)/.test(await text(page, '[data-act="delsel"]')), 'two selected');
    await page.selectOption('.hsadm-app', 'billing');
    await page.waitForFunction(function () { var i = document.querySelector('input[data-f="name"]'); return i && /billing/.test(i.value); });
    eq(await page.$$eval('input[data-f="sel"]:checked', function (c) { return c.length; }), 0, 'nothing selected in billing');
    ok(await page.$eval('[data-act="delsel"]', function (b) { return b.disabled; }), 'Delete selected disabled');
    await page.selectOption('.hsadm-app', 'invoice');
    await page.waitForSelector('.hsp-rules tbody tr[data-rule]');
  });

  await check('Map tab still works after the Policy tab', async function () {
    await page.click('.hsadm-tab[data-view="map"]');
    await page.waitForSelector('svg.hsadm-svg');
    ok(await page.$eval('.hsadm-policy', function (e) { return e.style.display === 'none'; }), 'policy hidden');
  });

  await check('no page errors or console errors', async function () {
    var errs = dash.logs.pageErrors.map(function (e) { return e.message || String(e); }).concat(dash.logs.console.filter(function (m) { return m.type === 'error'; }).map(function (m) { return m.text; }));
    eq(errs, [], 'errors');
    return dash.logs.console.length + ' console messages, ' + dash.logs.failedRequests.length + ' failed requests';
  });

  await dash.close();
  fs.writeFileSync(path.join(OUT, 'e2e-results.json'), JSON.stringify({ when: new Date().toISOString(), results: results, dialogs: dialogs }, null, 2));
  var failed = results.filter(function (r) { return !r.ok; }).length;
  console.log('\n' + (results.length - failed) + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch(function (e) { console.error(e); process.exit(2); });
