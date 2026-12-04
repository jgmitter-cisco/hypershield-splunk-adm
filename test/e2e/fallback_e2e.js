// If the Policy tab's files fail to load, the map must still work and the tab must say what failed.
'use strict';
var fs = require('fs');
var path = require('path');
var harness = require('../harness/run.js');
var W = path.resolve(__dirname, '..', '..');   // repository root
var SRC = path.join(W, 'hypershield_adm/appserver/static');
var BROKEN = path.join(W, 'test/out/static-without-core');
fs.rmSync(BROKEN, { recursive: true, force: true });
fs.mkdirSync(BROKEN, { recursive: true });
fs.readdirSync(SRC).forEach(function (f) { if (f !== 'hs_adm_policy_core.js') fs.copyFileSync(path.join(SRC, f), path.join(BROKEN, f)); });

(async function () {
  var d = await harness.openDashboard({ staticDir: BROKEN, css: ['hs_adm_map.css', 'hs_adm_policy.css'], fixtures: path.join(W, 'test/fixtures/invoice.js'), splunkStatic: 'harness-7' });
  var out = {};
  try {
    await d.page.waitForSelector('svg.hsadm-svg', { timeout: 15000 });
    out.mapStatus = await d.page.$eval('.hsadm-status', function (e) { return e.textContent; });
    await d.page.click('.hsadm-tab[data-view="policy"]');
    await d.page.waitForFunction(function () { return /could not load/.test(document.querySelector('.hsadm-policy').textContent); }, null, { timeout: 10000 });
    out.policyMessage = await d.page.$eval('.hsadm-policy', function (e) { return e.textContent.trim(); });
    out.pageErrors = d.logs.pageErrors.map(function (e) { return e.message; });
    out.ok = /dependencies/.test(out.mapStatus) && out.pageErrors.length === 0;
  } catch (e) { out.ok = false; out.error = e.message; }
  await d.close();
  fs.rmSync(BROKEN, { recursive: true, force: true });
  console.log(JSON.stringify(out, null, 1));
  fs.writeFileSync(path.join(W, 'test/out/fallback-results.json'), JSON.stringify(out, null, 2));
  process.exit(out.ok ? 0 : 1);
})();
