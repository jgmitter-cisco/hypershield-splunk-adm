# Splunk dashboard harness

Runs a Simple XML dashboard script in headless Chromium without Splunk. `splunk_mock.js` provides the AMD loader (`require`, `define`, ids like `../app/<app>/<file>` map to `<static>/<file>.js`), `splunkjs/mvc`, `splunkjs/mvc/searchmanager`, `splunkjs/mvc/simplexml/ready!` and a REST service with a KV store. `dashboard.html` is the dark-theme page, and `run.js` serves the repository root and drives Playwright. `node test/harness/run.js smoke` renders the original map with `smoke_fixture.js` and writes `test/out/smoke-map.png`.

```js
const { openDashboard } = require('./test/harness/run.js');
const h = await openDashboard({ staticDir: path.resolve('hypershield_adm/appserver/static'), script: 'hs_adm_map.js',
  css: ['hs_adm_map.css'], fixtures: path.resolve('test/fixtures/invoice.js') });  // also viewport, storageState, mount
await h.page.waitForSelector('svg.hsadm-svg'); await h.settle();       // settle: every search/REST callback delivered
await h.screenshot('map', { deviceScaleFactor: 2 });                    // test/out/map.png, full page, page state kept
const { filename, path, text } = await h.download(() => h.page.click('#export'));  // saved to test/out/downloads/
await h.reload();                                                       // same context, so the KV store is kept
h.logs.console; h.logs.pageErrors; h.logs.failedRequests; await h.close();
```

The fixture file sets `window.__HS_FIXTURES__ = { tokens, user, earliestIso, latestIso, kvSeed: { <collection>: [records] }, searches, oneshot }`.
- `searches` and `oneshot`: the first entry whose `match` regex finds the resolved query wins. An entry is `{ match, fields, rows }` (json_rows; a multi-value cell can be an array, a string or null), `{ match, results: [objects] }` or `{ match, error: 'msg' }`. A search entry with `error` fires `search:error`. A query that matches nothing gets 0 rows (`nodata`) and a console warning. Values reach the app as strings, as in Splunk.
- Optional: `realname`, `roles` (current-context), `kvFail`, `delayMs` and `failed: 'msg'` on a search entry, and `rest: [{ method, match: <regex on the normalized path>, status, data | data(req) | error }]` for other endpoints. Without one, an unknown path returns `200 { entry: [] }` plus a warning.
- `amdStrict: true` resolves module ids exactly as stock require.js does. There, `'../app/hypershield_adm/y'` listed inside module `'../app/hypershield_adm/x'` becomes `'../app/app/hypershield_adm/y'`, so use `'./y'`. By default the harness resolves such ids from the app root and logs a warning.

`window.__HS_MOCK__`:
- `setToken(name, value)`, `getToken(name)`, `tokens()`: the `default` and `submitted` token models share their values.
- `calls`: every service call, as method, normalized path, query, parsed body and status.
- `searches`: every dispatched search, with the resolved SPL, the times and the fixture index.
- `kvDump(collection?)`, `kvReset(seed?)`.
- `kvFail = true`: every KV call fails with 503 `KV Store is disabled`.
- `rerunSearches(id?)`, `isIdle()`, `modules()`.

The KV store lives in localStorage `__hs_mock_kv__`. It is seeded from `kvSeed` only when that key is empty, and it supports `query`, `sort`, `skip`, `limit` and `fields`.
