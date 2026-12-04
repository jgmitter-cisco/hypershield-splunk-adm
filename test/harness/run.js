'use strict';
/*
 * Opens a Splunk dashboard script in headless Chromium on top of splunk_mock.js.
 *
 *   const { openDashboard } = require('<repo>/test/harness/run.js');
 *   const h = await openDashboard({ staticDir, script, css, fixtures });
 *   ... h.page ... await h.screenshot('name') ... await h.close();
 *
 *   node test/harness/run.js smoke    # original map + smoke_fixture.js
 *
 * A static HTTP server rooted at the repository root serves the app files, the harness page and the
 * fixtures (127.0.0.1, free port, no caching). Screenshots and downloads go to test/out.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const WORK_ROOT = path.resolve(__dirname, '..', '..');   // repository root
const OUT_DIR = path.join(WORK_ROOT, 'test', 'out');
const HARNESS_DIR = __dirname;
const BOOTSTRAP_TIMEOUT_MS = 15000;

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};
const NO_CACHE = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
  Pragma: 'no-cache',
  Expires: '0',
};

// Maps a URL path to a file under root, or null if it would leave root.
function resolveInRoot(root, urlPath) {
  let p;
  try { p = decodeURIComponent(String(urlPath).split('?')[0]); } catch (e) { return null; }
  if (p.includes('\0')) return null;
  const file = path.resolve(root, '.' + path.posix.normalize('/' + p));
  return file === root || file.startsWith(root + path.sep) ? file : null;
}

function regularFileInRoot(root, file) {
  try {
    const realRoot = fs.realpathSync(root);
    const real = fs.realpathSync(file);
    return real.startsWith(realRoot + path.sep) && fs.statSync(real).isFile() ? real : null;
  } catch (e) {
    return null;
  }
}

// Splunk Web URL of an app static file: /<locale>/static/@<build>[-<app build>]/app/<app>/<file>.
const SPLUNK_STATIC_RE = /^\/(?:[a-z]{2}-[A-Z]{2}\/)?static\/@[^/]+\/app\/[^/]+\/(.+)$/;

function startServer(root, staticDir) {
  // With opts.splunkStatic, such URLs are served from staticDir, the way Splunk Web serves appserver/static.
  const splunkFile = (p) => {
    const m = staticDir && SPLUNK_STATIC_RE.exec(p);
    if (!m) return null;
    let rel;
    try { rel = decodeURIComponent(m[1]); } catch (e) { return null; }
    const f = path.resolve(staticDir, rel);
    return f.startsWith(staticDir + path.sep) ? f : null;
  };
  const server = http.createServer((req, res) => {
    const send = (status, type, body, extra) => {
      res.writeHead(status, Object.assign({ 'Content-Type': type }, NO_CACHE, extra));
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      send(405, 'text/plain; charset=utf-8', 'Method not allowed', { Allow: 'GET, HEAD' });
      return;
    }
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch (e) {
      send(400, 'text/plain; charset=utf-8', 'Bad request');
      return;
    }
    // Existence check used by dashboard.html so a missing stylesheet never produces a 404.
    if (url.pathname === '/__harness__/exists') {
      const asked = url.searchParams.get('path') || '';
      const f = splunkFile(asked) || resolveInRoot(root, asked);
      send(200, CONTENT_TYPES['.json'], JSON.stringify({ exists: !!(f && regularFileInRoot(root, f)) }));
      return;
    }
    const candidate = splunkFile(url.pathname) || resolveInRoot(root, url.pathname);
    const file = candidate && regularFileInRoot(root, candidate);
    if (!file) {
      send(candidate ? 404 : 403, 'text/plain; charset=utf-8', (candidate ? 'Not found: ' : 'Forbidden: ') + url.pathname);
      return;
    }
    fs.readFile(file, (err, buf) => {
      if (err) { send(500, 'text/plain; charset=utf-8', 'Read error'); return; }
      const type = CONTENT_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
      send(200, type, buf, { 'Content-Length': buf.length });
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function checkUnderRoot(p, label, kind) {
  if (!p || !path.isAbsolute(p)) throw new Error(`openDashboard: ${label} must be an absolute path, got ${p}`);
  const abs = path.resolve(p);
  if (!abs.startsWith(WORK_ROOT + path.sep)) throw new Error(`openDashboard: ${label} must be under ${WORK_ROOT}: ${abs}`);
  let st;
  try { st = fs.statSync(abs); } catch (e) { throw new Error(`openDashboard: ${label} does not exist: ${abs}`); }
  if (kind === 'dir' ? !st.isDirectory() : !st.isFile()) throw new Error(`openDashboard: ${label} is not a ${kind === 'dir' ? 'directory' : 'file'}: ${abs}`);
  return abs;
}

function urlPathOf(abs) {
  return '/' + path.relative(WORK_ROOT, abs).split(path.sep).map(encodeURIComponent).join('/');
}

function queryValue(v) {
  return encodeURIComponent(v).replace(/%2F/gi, '/').replace(/%2C/gi, ',');
}

// The server port changes on every run, so localStorage saved from an earlier run would belong to
// another origin. Rebind every 127.0.0.1/localhost origin to this run's baseUrl.
function remapStorageState(state, baseUrl) {
  const src = typeof state === 'string' ? JSON.parse(fs.readFileSync(state, 'utf8')) : state;
  const copy = JSON.parse(JSON.stringify(src || {}));
  const merged = new Map();
  for (const o of copy.origins || []) {
    const origin = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(o.origin) ? baseUrl : o.origin;
    const items = new Map((merged.get(origin) || []).map((i) => [i.name, i]));
    for (const i of o.localStorage || []) items.set(i.name, i);
    merged.set(origin, [...items.values()]);
  }
  return {
    cookies: copy.cookies || [],
    origins: [...merged].map(([origin, localStorage]) => ({ origin, localStorage })),
  };
}

function formatLogs(logs) {
  const lines = [];
  lines.push(`console (${logs.console.length}):`);
  for (const m of logs.console) lines.push(`  [${m.type}] ${m.text}`);
  lines.push(`page errors (${logs.pageErrors.length}):`);
  for (const e of logs.pageErrors) lines.push('  ' + (e.stack || e.message).split('\n').join('\n    '));
  lines.push(`failed requests (${logs.failedRequests.length}):`);
  for (const r of logs.failedRequests) lines.push(`  ${r.method} ${r.url} ${r.status || r.failure}`);
  return lines.join('\n');
}

async function waitForBootstrap(page, logs) {
  try {
    await page.waitForFunction(() => window.__HS_HARNESS__ && window.__HS_HARNESS__.done === true, null,
      { timeout: BOOTSTRAP_TIMEOUT_MS });
  } catch (e) {
    throw new Error(`dashboard.html did not finish loading its scripts within ${BOOTSTRAP_TIMEOUT_MS / 1000} s\n${formatLogs(logs)}`);
  }
}

/**
 * Opens dashboard.html with an app's dashboard script.
 * @param {object} opts
 *   staticDir  absolute path of an appserver/static dir under the repository (required)
 *   script     dashboard script file name in staticDir (default hs_adm_map.js)
 *   css        array of css file names in staticDir (default [<script name>.css]); missing ones are skipped
 *   splunkStatic  true (or a build string): stylesheets load from Splunk Web style URLs,
 *              /en-US/static/@<build>/app/<app>/<file>, served from staticDir
 *   fixtures   absolute path of a fixture JS under the repository that sets window.__HS_FIXTURES__
 *   viewport   { width, height } (default 1600x1000)
 *   storageState  Playwright storage state (object or file path), e.g. from h.context.storageState()
 *   mount      id of the root div (default hs-adm)
 *   deviceScaleFactor  context device scale factor (default 1)
 */
async function openDashboard(opts = {}) {
  const staticDir = checkUnderRoot(opts.staticDir, 'opts.staticDir', 'dir');
  const script = opts.script || 'hs_adm_map.js';
  checkUnderRoot(path.join(staticDir, script), `script ${script}`, 'file');
  const css = opts.css === undefined ? [script.replace(/\.js$/i, '') + '.css'] : [].concat(opts.css || []);
  const fixtures = opts.fixtures ? checkUnderRoot(opts.fixtures, 'opts.fixtures', 'file') : null;
  const viewport = opts.viewport || { width: 1600, height: 1000 };
  const dpr = opts.deviceScaleFactor || 1;

  const server = await startServer(WORK_ROOT, opts.splunkStatic ? staticDir : null);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const stopServer = () => new Promise((resolve) => {
    if (server.closeAllConnections) server.closeAllConnections();
    server.close(() => resolve());
  });
  let browser;
  try {
    browser = await chromium.launch();
    const contextOptions = { viewport, deviceScaleFactor: dpr, acceptDownloads: true };
    if (opts.storageState) contextOptions.storageState = remapStorageState(opts.storageState, baseUrl);
    const context = await browser.newContext(contextOptions);
    const page = await context.newPage();

    const logs = { console: [], pageErrors: [], failedRequests: [] };
    const seenFailures = new Set();
    page.on('console', (msg) => {
      const loc = msg.location() || {};
      logs.console.push({ type: msg.type(), text: msg.text(), location: loc.url ? `${loc.url}:${loc.lineNumber}` : '' });
    });
    // Plain records (JSON friendly) that still read well through String(entry).
    const pageError = (name, message, stack) => Object.defineProperty({ name, message, stack },
      'toString', { value: () => `${name}: ${message}`, enumerable: false });
    page.on('pageerror', (err) => logs.pageErrors.push(pageError(err.name || 'Error', err.message, err.stack || String(err))));
    page.on('crash', () => logs.pageErrors.push(pageError('Crash', 'page crashed', 'page crashed')));
    page.on('response', (resp) => {
      if (resp.status() < 400) return;
      const method = resp.request().method();
      seenFailures.add(`${method} ${resp.url()}`);
      logs.failedRequests.push({ method, url: resp.url(), status: resp.status() });
    });
    page.on('requestfailed', (req) => {
      if (/^(blob|data):/.test(req.url()) || seenFailures.has(`${req.method()} ${req.url()}`)) return;
      logs.failedRequests.push({ method: req.method(), url: req.url(), failure: (req.failure() || {}).errorText });
    });

    const query = [
      ['static', urlPathOf(staticDir)], ['script', script], ['css', css.join(',')], ['mount', opts.mount || 'hs-adm'],
    ];
    if (opts.splunkStatic) query.push(['splunkstatic', opts.splunkStatic === true ? 'harness-1' : String(opts.splunkStatic)]);
    if (fixtures) query.push(['fixtures', urlPathOf(fixtures)]);
    const url = `${baseUrl}${urlPathOf(path.join(HARNESS_DIR, 'dashboard.html'))}?` +
      query.map(([k, v]) => `${k}=${queryValue(v)}`).join('&');
    await page.goto(url, { waitUntil: 'load' });
    await waitForBootstrap(page, logs);

    return {
      page, context, browser, baseUrl, url, logs,

      /** Full-page PNG at test/out/<name>.png. { deviceScaleFactor } other than the context's is
       * rendered from the live page through CDP, so page state (selection, tokens) is kept. */
      async screenshot(name, sopts = {}) {
        const { deviceScaleFactor, ...rest } = sopts;
        const file = path.resolve(OUT_DIR, String(name).replace(/\.png$/i, '') + '.png');
        if (!file.startsWith(OUT_DIR + path.sep)) throw new Error(`screenshot: name escapes ${OUT_DIR}: ${name}`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        if (!deviceScaleFactor || deviceScaleFactor === dpr) {
          await page.screenshot({ fullPage: true, ...rest, path: file });
          return file;
        }
        const cdp = await context.newCDPSession(page);
        try {
          const metrics = await cdp.send('Page.getLayoutMetrics');
          const size = metrics.cssContentSize || metrics.contentSize;
          const shot = await cdp.send('Page.captureScreenshot', {
            format: 'png', captureBeyondViewport: true, fromSurface: true,
            clip: { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: deviceScaleFactor / dpr },
          });
          fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
        } finally {
          await cdp.detach().catch(() => {});
        }
        return file;
      },

      /** Reloads the page in the same context, so localStorage (the mock KV store) is kept. */
      async reload() {
        await page.reload({ waitUntil: 'load' });
        await waitForBootstrap(page, logs);
      },

      /** Runs triggerFn, waits for the download it starts, saves it to test/out/downloads/. */
      async download(triggerFn, dopts = {}) {
        const [dl] = await Promise.all([
          page.waitForEvent('download', { timeout: dopts.timeout || 15000 }),
          Promise.resolve().then(() => triggerFn()),
        ]);
        const failure = await dl.failure();
        if (failure) throw new Error(`download of ${dl.suggestedFilename()} failed: ${failure}`);
        const filename = dl.suggestedFilename();
        const dest = path.join(OUT_DIR, 'downloads', path.basename(filename) || 'download');
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        await dl.saveAs(dest);
        return { filename, path: dest, text: fs.readFileSync(dest, 'utf8') };
      },

      /** Waits until every search step, REST callback and require() the mock scheduled has run. */
      async settle(timeout = 10000) {
        await page.waitForFunction(() => {
          const m = window.__HS_MOCK__;
          return !!m && typeof m.isIdle === 'function' && m.isIdle();
        }, null, { timeout, polling: 25 });
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
      },

      formatLogs: () => formatLogs(logs),

      async close() {
        try { await browser.close(); } finally { await stopServer(); }
      },
    };
  } catch (e) {
    if (browser) await browser.close().catch(() => {});
    await stopServer();
    throw e;
  }
}

async function smoke() {
  const h = await openDashboard({
    staticDir: path.join(WORK_ROOT, 'orig', 'hypershield_adm', 'appserver', 'static'),
    script: 'hs_adm_map.js',
    css: ['hs_adm_map.css'],
    fixtures: path.join(HARNESS_DIR, 'smoke_fixture.js'),
  });
  let info = null;
  try {
    try {
      await h.page.waitForSelector('#hs-adm svg.hsadm-svg g.node', { timeout: 15000 });
      await h.settle();
      info = await h.page.evaluate(() => ({
        nodes: document.querySelectorAll('#hs-adm svg.hsadm-svg g.node').length,
        edges: document.querySelectorAll('#hs-adm svg.hsadm-svg g.edge').length,
        status: (document.querySelector('#hs-adm .hsadm-status') || {}).textContent || '',
        app: (document.querySelector('#hs-adm .hsadm-app') || {}).value || '',
      }));
    } catch (e) {
      console.error('The map SVG did not render: ' + e.message.split('\n')[0]);
    }
    const shot = await h.screenshot('smoke-map');
    console.log(formatLogs(h.logs));
    const rendered = !!info && info.nodes > 0 && info.edges > 0;
    if (info) console.log(`map: ${info.nodes} nodes, ${info.edges} edges, application "${info.app}", status "${info.status}"`);
    console.log(`screenshot: ${shot}`);
    const okRun = rendered && h.logs.pageErrors.length === 0;
    console.log(okRun ? 'SMOKE OK' : `SMOKE FAILED (${!rendered ? 'map not rendered' : 'page errors'})`);
    return okRun ? 0 : 1;
  } finally {
    await h.close();
  }
}

module.exports = { openDashboard, startServer, formatLogs, WORK_ROOT, OUT_DIR };

if (require.main === module) {
  const cmd = process.argv[2];
  if (cmd !== 'smoke') {
    console.error('usage: node run.js smoke');
    process.exit(2);
  }
  smoke().then((code) => process.exit(code), (e) => { console.error(e.stack || e); process.exit(1); });
}
