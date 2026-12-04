// Failure paths of the Policy tab, each in a fresh page: a failed map search, a missing KV collection, an unreadable
// NOG lookup, NOG names that are also JavaScript property names, a KV record for another application, and a proposed
// NOG that was created in Hypershield after the draft was saved.
// Run: node test/e2e/edge_e2e.js   Writes test/out/edge-results.json.
'use strict';
var path = require('path');
var fs = require('fs');
var harness = require('../harness/run.js');

var W = path.resolve(__dirname, '..', '..');   // repository root
var STATIC = path.join(W, 'hypershield_adm/appserver/static');
var FIX = path.join(W, 'test/fixtures/invoice.js');
var OUT = path.join(W, 'test/out');
fs.mkdirSync(OUT, { recursive: true });
var results = [];

var cp = require('child_process');
var core = require(path.join(STATIC, 'hs_adm_policy_core.js'));
var fx = require(FIX);

// A KV record for the Invoice App draft as the tab saves it, built from the fixture rows.
function savedDraft() {
  var appMap = {};
  var rows = fx.rows.map(function (r) {
    var o = {};
    fx.fields.forEach(function (k, i) { o[k] = r[i]; });
    return core.normalizeRow(o, appMap);
  });
  var known = {};
  Object.keys(core.buildNogIndex(fx.nogResults)).forEach(function (k) { known[k] = 1; });
  var p = core.buildPolicy(rows, { app: 'invoice', vrf: 'prod', appMap: appMap, knownNames: known,
    from: '2026-11-27T14:00:00.000+00:00', to: '2026-12-04T14:00:00.000+00:00' });
  return { _key: core.draftKey('invoice', 'prod'), app: 'invoice', vrf: 'prod', name: p.name, namespace: p.namespace,
    created_by: 'bob', created_at: 1796000000, updated_by: 'bob', updated_at: 1796000000, earliest: '-7d@h', latest: 'now',
    doc: JSON.stringify(core.toDraftDoc(p)) };
}

function ok(cond, msg) { if (!cond) throw new Error(msg); }
function eq(a, b, msg) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(msg + ': got ' + JSON.stringify(a) + ', want ' + JSON.stringify(b)); }
async function text(page, sel) { return page.$eval(sel, function (e) { return e.textContent.replace(/\s+/g, ' ').trim(); }); }
async function waitText(page, sel, re, timeout) {
  await page.waitForFunction(function (a) {
    var e = document.querySelector(a[0]);
    return e && new RegExp(a[1]).test(e.textContent);
  }, [sel, re.source], { timeout: timeout || 8000 });
}

// Opens the map with the Invoice fixtures plus patch, a script that changes window.__HS_FIXTURES__ before the
// page starts (the tab loads the NOG lookup and the draft as soon as the map has data), then opens the tab.
var seq = 0;
async function scenario(name, patch, fn) {
  var fx = FIX;
  if (patch) {
    fx = path.join(OUT, 'edge-fixture-' + (++seq) + '.js');
    fs.writeFileSync(fx, fs.readFileSync(FIX, 'utf8') + '\n;(function (f) {\n' + patch + '\n}(window.__HS_FIXTURES__));\n');
  }
  var dash = await harness.openDashboard({
    staticDir: STATIC, script: 'hs_adm_map.js', css: ['hs_adm_map.css', 'hs_adm_policy.css'], fixtures: fx,
    viewport: { width: 1600, height: 1000 }
  });
  var page = dash.page;
  page.on('dialog', function (d) { d.accept(); });
  try {
    await page.waitForSelector('svg.hsadm-svg', { timeout: 15000 });
    await page.click('.hsadm-tab[data-view="policy"]');
    var detail = await fn(page, dash);
    var errs = dash.logs.pageErrors.map(function (e) { return e.message || String(e); })
      .concat(dash.logs.console.filter(function (m) { return m.type === 'error'; }).map(function (m) { return m.text; }));
    eq(errs, [], 'page and console errors');
    results.push({ name: name, ok: true, detail: detail || '' });
    console.log('PASS ' + name + (detail ? ' :: ' + detail : ''));
  } catch (e) {
    results.push({ name: name, ok: false, detail: e.message });
    console.log('FAIL ' + name + ' :: ' + e.message);
  }
  await dash.close();
}

async function main() {
  await scenario('a failed map search shows a notice, not the rules of the last search', null, async function (page, dash) {
    await page.waitForSelector('.hsp-rules tbody tr[data-rule]', { timeout: 10000 });
    await page.evaluate(function () { window.__HS_MOCK__.setToken('vrf', 'blue'); });
    await waitText(page, '.hsp-notice', /The map search failed \(Error in 'hs_adm_pairs' macro: test failure\)/);
    eq(await page.$$eval('.hsp-rules', function (t) { return t.length; }), 0, 'no rules table');
    // The map still shows the prod rows, so a download is named and titled for prod, not for the VRF that failed.
    await page.click('.hsadm-tab[data-view="map"]');
    var svg = await dash.download(function () { return page.click('.hsadm-btn[data-dl="svg"]'); });
    ok(/^adm-map-invoice-prod-\d{8}-\d{4}\.svg$/.test(svg.filename), 'SVG name after the failed search: ' + svg.filename);
    ok(/<title>ADM Map · Application invoice · VRF prod · /.test(svg.text), 'SVG title names VRF prod');
    // A PDF report needs a search that succeeded, since it holds the policy too: it says why instead.
    await page.click('.hsadm-btn[data-dl="pdf"]');
    await waitText(page, '.hsadm-status', /The map search failed, so there is no map for the report\./);
    await page.click('.hsadm-tab[data-view="policy"]');
    await page.evaluate(function () { window.__HS_MOCK__.setToken('vrf', 'prod'); });
    await page.waitForSelector('.hsp-rules tbody tr[data-rule]', { timeout: 10000 });
    return await page.$$eval('.hsp-rules tbody tr[data-rule]', function (r) { return r.length + ' rules after the next good search'; });
  });

  await scenario('a missing drafts collection is reported, and Save says why it failed',
    "f.rest = [{ method: 'GET', match: '^storage/collections/config/hs_adm_policy_drafts$', status: 404, error: 'Could not find object id=hs_adm_policy_drafts' }," +
    " { match: '^storage/collections/data/hs_adm_policy_drafts', status: 404, error: 'An object with name=hs_adm_policy_drafts does not exist' }];",
  async function (page) {
    await waitText(page, '.hsp-banner.err', /The KV store collection hs_adm_policy_drafts does not exist/);
    await page.click('[data-act="save"]');
    await waitText(page, '.hsp-msg', /Could not save: An object with name=hs_adm_policy_drafts does not exist\. The hs_adm_policy_drafts collection was not found\. Restart Splunk if the app was just installed or upgraded\./);
    return await text(page, '.hsp-msg');
  });

  await scenario('an unreadable NOG lookup turns reference checks off instead of failing every rule',
    "f.oneshot = [{ match: 'inputlookup hs_nog_members', error: 'The lookup table \\'hs_nog_members\\' does not exist or is not available.' }];",
  async function (page) {
    await waitText(page, '.hsp-banner.err', /The NOG lookup hs_nog_members could not be read \(The lookup table 'hs_nog_members' does not exist/);
    var sum = await text(page, '.hsp-sum');
    eq(await text(page, '.lv-count.error'), '0 errors', 'errors');
    ok(/references, namespaces and IPv4\/IPv6 pairs are not checked/.test(await text(page, '.hsp-issues')), 'the checks say what is off');
    return sum;
  });

  await scenario('NOG names such as constructor and __proto__ work like any other name',
    "f.oneshot = [{ match: 'inputlookup hs_nog_members', results: f.oneshot[0].results.concat([" +
    "{ nog: 'constructor', members: 'prod|10.9.0.0/24', namespaces: 'hypershield' }, { nog: '__proto__', members: 'prod|10.9.1.0/24', namespaces: 'hypershield' }]) }];",
  async function (page) {
    await page.waitForSelector('.hsp-rules tbody tr[data-rule]', { timeout: 10000 });
    await page.click('[data-act="add"]');
    await page.fill('.hsp-chips[data-side="sources"] input', 'constructor');
    await page.press('.hsp-chips[data-side="sources"] input', 'Enter');
    await page.fill('.hsp-chips[data-side="destinations"] input', '__proto__');
    await page.press('.hsp-chips[data-side="destinations"] input', 'Enter');
    await page.fill('#hsp-e-ports', 'TCP 8080');
    await page.click('[data-m="save"]');
    await page.waitForSelector('.hsp-modal', { state: 'detached' });
    var chips = await page.$$eval('tr[data-rule="r15"] .hsp-chip', function (c) { return c.map(function (x) { return x.className + ' ' + x.textContent.trim(); }); });
    eq(chips, ['hsp-chip known constructor', 'hsp-chip known __proto__'], 'chips of the new rule');
    eq(await text(page, '.lv-count.error'), '0 errors', 'no reference errors');
  });

  await scenario('a KV record for another application under the same key is not opened',
    'f.kvSeed = { hs_adm_policy_drafts: [' + JSON.stringify({ _key: 'p.invoice.prod', app: 'billing', vrf: 'prod', name: 'billing-policy',
      namespace: 'hypershield', updated_by: 'bob', updated_at: 1796000000, doc: JSON.stringify({ version: 1, name: 'billing-policy', rules: [] }) }) + '] };',
  async function (page) {
    await waitText(page, '.hsp-banner.err', /The saved record under this draft key is for application billing, VRF prod, so it was not opened\./);
    await page.waitForSelector('.hsp-rules tbody tr[data-rule]');
    eq(await page.$eval('input[data-f="name"]', function (i) { return i.value; }) !== 'billing-policy', true, 'the other record was not loaded');
  });

  // The saved draft proposes invoice-clients for 10.30.1.77-78; the NOG lookup now has a NOG of that name with those hosts.
  await scenario('a proposed NOG created in Hypershield after the draft was saved leaves the NOG download',
    'f.kvSeed = { hs_adm_policy_drafts: [' + JSON.stringify(savedDraft()) + '] };' +
    "f.oneshot = [{ match: 'inputlookup hs_nog_members', results: f.oneshot[0].results.concat([" +
    "{ nog: 'invoice-clients', members: ['prod|10.30.1.77/32', 'prod|10.30.1.78/32'], namespaces: 'hypershield' }]) }];",
  async function (page, dash) {
    await waitText(page, '.hsp-state', /Saved draft\./, 10000);
    var chip = await page.$eval('tr[data-rule="r2"] td.c-ref .hsp-chip', function (c) { return c.className + ' ' + c.textContent.trim() + ' | ' + c.title; });
    eq(chip, 'hsp-chip known invoice-clients | invoice-clients: Proposed NOG, now in the NOG lookup with the same hosts', 'chip');
    ok(/invoice-clients is now in the NOG lookup with the same hosts, so it is not in the NOG download\./.test(await text(page, '.hsp-sec')), 'section note');
    var nj = await dash.download(function () { return page.click('[data-act="dl-nogs-json"]'); });
    eq(JSON.parse(nj.text).map(function (g) { return g.name; }), ['invoice-clients-2', 'invoice-internet'], 'NOG download');
    var lines = await page.$eval('.hsp-ovl textarea', function (t) { return t.value; });
    ok(/^invoice-clients,invoice,users$/m.test(lines), 'override line kept for the created NOG');
    eq(await page.$$eval('.hsp-banner.info', function (b) { return b.length; }), 0, 'no dependency reported as not allowed');
  });

  // backup01 gets a NetBox name with an emoji where the node label is cut, and a control character.
  await scenario('names with an emoji at the cut and a control character still download as SVG and PNG',
    "var hostile = 'abcdefghijklmnopqrstuvwxyz\\uD83D\\uDE00-ho\\u0001st';" +
    "f.searches.forEach(function (s) { if (/hs_adm_pairs/.test(s.match) && s.rows) s.rows.forEach(function (r) {" +
    " if (r[2] === 'backup01') { r[2] = hostile; r[3] = hostile; } if (r[6] === 'backup01') { r[6] = hostile; r[7] = hostile; } }); });",
  async function (page, dash) {
    await page.click('.hsadm-tab[data-view="map"]');
    var label = await page.$$eval('.hsadm-svg .node-label', function (t) {
      return t.map(function (x) { return x.textContent; }).filter(function (x) { return /^abc/.test(x); })[0];
    });
    eq(label, 'abcdefghijklmnopqrstuvwxyz…', 'label cut before the emoji, not inside it');
    var svg = await dash.download(function () { return page.click('.hsadm-btn[data-dl="svg"]'); });
    var x = cp.spawnSync('python3', ['-I', '-c', 'import sys, xml.etree.ElementTree as E; E.parse(sys.argv[1]); print("ok")', svg.path], { encoding: 'utf8' });
    eq(x.stdout.trim(), 'ok', 'SVG is well-formed XML: ' + x.stderr.trim().split('\n').pop());
    ok(svg.text.indexOf('ho\uFFFDst') > 0, 'the control character became U+FFFD');
    var png = await dash.download(function () { return page.click('.hsadm-btn[data-dl="png"]'); });
    eq(fs.readFileSync(png.path).slice(1, 4).toString('latin1'), 'PNG', 'PNG saved');
    return svg.filename + ', ' + png.filename;
  });

  fs.writeFileSync(path.join(OUT, 'edge-results.json'), JSON.stringify({ when: new Date().toISOString(), results: results }, null, 2));
  var failed = results.filter(function (r) { return !r.ok; }).length;
  console.log('\n' + (results.length - failed) + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}

main().catch(function (e) { console.error(e); process.exit(2); });
