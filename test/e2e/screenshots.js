// Harness screenshots at 2x, in test/out/screenshots. (The README uses the screenshots from a live Splunk in docs/screenshots.)
'use strict';
var path = require('path');
var harness = require('../harness/run.js');
var W = path.resolve(__dirname, '..', '..');   // repository root
var SHOTS = path.join(W, 'test/out/screenshots');
require('fs').mkdirSync(SHOTS, { recursive: true });
(async function () {
  var d = await harness.openDashboard({ staticDir: path.join(W, 'hypershield_adm/appserver/static'), css: ['hs_adm_map.css', 'hs_adm_policy.css'],
    fixtures: path.join(W, 'test/fixtures/invoice.js'), viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  var p = d.page;
  await p.waitForSelector('svg.hsadm-svg');
  await d.settle();
  await p.screenshot({ path: path.join(SHOTS, '1-adm-map.png'), fullPage: false });
  await p.click('.hsadm-tab[data-view="policy"]');
  await p.waitForSelector('.hsp-rules tbody tr[data-rule]');
  await d.settle();
  await p.screenshot({ path: path.join(SHOTS, '2-policy-tab.png'), fullPage: true });
  await p.click('tr[data-rule="r5"] [data-act="edit"]');
  await p.waitForSelector('.hsp-modal');
  await p.screenshot({ path: path.join(SHOTS, '3-rule-editor.png'), fullPage: false });
  await p.keyboard.press('Escape');
  await p.click('[data-act="yaml"]');
  var sec = await p.$('.hsp-sec:last-of-type');
  await sec.screenshot({ path: path.join(SHOTS, '4-export-yaml.png') });
  console.log('page errors:', d.logs.pageErrors.length);
  await d.close();
})();
