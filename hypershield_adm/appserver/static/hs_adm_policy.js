// Hypershield ADM policy builder: the Policy tab on ADM Map.
// Turns the map's dependencies for one application into ordered allow rules that reference network object
// groups (NOGs) by name, lets you edit them, keeps drafts in the KV store (collection hs_adm_policy_drafts),
// and downloads the Hypershield 10.0 REST body for POST /api/hs/v1/policies as YAML or JSON, the proposed
// NOGs for hosts outside any NOG, the rules as CSV, and a PDF report with the map and the policy.
// The dependency id is relative to this module, as require.js resolves ids inside define(), so it loads from
// the same folder as this file: the versioned one or the plain one (see policyModuleId in hs_adm_map.js).
define(['./hs_adm_policy_core', './hs_adm_pdf'], function (core, pdf) {
  'use strict';

  var COLLECTION = 'hs_adm_policy_drafts';
  var NOG_QUERY = '| inputlookup hs_nog_members | eval m=vrf."|".cidr ' +
    '| stats values(m) AS members values(namespace) AS namespaces BY nog';
  var ALL = '__all__';
  var CHECKS_SHOWN = 6;
  var NBSP = String.fromCharCode(160);   // keeps "TCP : 443 (HTTPS)" on one line in the PDF

  var I = {
    up: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 10l4-4 4 4"/></svg>',
    down: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>',
    edit: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M11.2 2.6l2.2 2.2-7.6 7.6-3 .8.8-3z"/></svg>',
    copy: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.4"/><path d="M3 10.5V4.2C3 3.5 3.5 3 4.2 3h6.3"/></svg>',
    del: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5h10M6.4 4.5V3h3.2v1.5M4.6 4.5l.7 8.5h5.4l.7-8.5"/></svg>',
    nog: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.8l5.4 3v6.4L8 14.2l-5.4-3V4.8zM2.6 4.8L8 7.8l5.4-3M8 7.8v6.4"/></svg>'
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function num(n) { return (+n || 0).toLocaleString('en-US'); }
  function fmtBytes(b) {
    var u = ['B', 'KB', 'MB', 'GB', 'TB'], i = 0;
    b = +b || 0;
    while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
    return (i ? b.toFixed(1) : b) + ' ' + u[i];
  }
  function fmtEpoch(sec) {
    if (!sec) return '';
    var d = new Date(sec * 1000);
    function p(x) { return (x < 10 ? '0' : '') + x; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function errText(err) {
    var d = err && err.data, m = d && d.messages && d.messages[0];
    if (m && m.text) return m.text;
    if (err && err.status) return 'HTTP ' + err.status;
    return String(err && err.message || err);
  }
  function clone(x) { return JSON.parse(JSON.stringify(x)); }
  // Maps keyed by names from the data (NOG names, rule ids): no prototype, so "constructor" is an ordinary key.
  function dict() { return Object.create(null); }

  function create(opts) {
    var mvc = opts.mvc, root = opts.container, getContext = opts.getContext;
    var service = mvc.createService({ owner: 'nobody', app: opts.app || 'hypershield_adm' });
    var st = {
      visible: false, stale: true,
      cur: null,          // { key, app, vrf, policy, record, dirty, loaded, loading, kvError }
      cache: dict(),      // draft key -> cur, so switching application keeps unsaved edits
      nog: { state: 'idle', index: dict(), names: [], error: '' },
      collection: 'unknown', // ok | missing | unknown: whether the drafts collection exists
      user: '', userAsked: false,
      view: 'grouped', sel: dict(), selKey: null, expanded: dict(), showYaml: false, showAllChecks: false,
      ctx: null, derived: null, checks: null, uncov: [],
      msg: null, msgTimer: null, edit: null, modal: null, inerted: [], opener: null, flashId: null, saving: false
    };

    root.classList.add('hsp');
    root.addEventListener('click', onClick);
    root.addEventListener('change', onChange);
    // A field commits on change, which fires as the pointer goes down on a button. Re-rendering then would
    // replace that button before its click lands, so the render waits until the click is done.
    root.addEventListener('mousedown', function () { st.pointerDown = true; }, true);
    document.addEventListener('mouseup', function () {
      if (!st.pointerDown) return;
      st.pointerDown = false;
      setTimeout(function () { if (st.pendingRender) render(); }, 0);
    }, true);
    window.addEventListener('beforeunload', function (ev) {
      if (hasUnsaved()) { ev.preventDefault(); ev.returnValue = ''; }
    });

    // ---------- data ----------

    function loadUser() {
      st.userAsked = true;
      service.get('/services/authentication/current-context', { output_mode: 'json' }, function (err, resp) {
        var e = !err && resp && resp.data && resp.data.entry && resp.data.entry[0];
        st.user = (e && e.content && e.content.username) || '';
      });
    }

    function loadNogs() {
      st.nog.state = 'loading';
      service.oneshotSearch(NOG_QUERY, { output_mode: 'json', count: 0 }, function (err, res) {
        if (err) {
          st.nog.state = 'error';
          st.nog.error = errText(err);
          st.nog.index = dict();
        } else {
          st.nog.state = 'ok';
          st.nog.index = core.buildNogIndex((res && res.results) || []);
        }
        st.nog.names = Object.keys(st.nog.index).sort();
        // Hidden, carry on loading the draft, so that Policy YAML on the map can make the file at once.
        if (st.visible) refresh(); else current(false);
      });
    }

    // The NOG lookup for the checks: null when it could not be read, so checks that need it are skipped.
    function refIndex() { return st.nog.state === 'error' ? null : st.nog.index; }

    // A missing collection answers a draft read with 404, the same as "no draft yet", so ask once directly.
    function checkCollection() {
      st.collection = 'checking';
      service.get('storage/collections/config/' + COLLECTION, { output_mode: 'json' }, function (err) {
        st.collection = err && err.status === 404 ? 'missing' : 'ok';
        if (st.collection === 'missing' && st.visible && st.cur) render();
      });
    }

    function kv(method, key, body, cb) {
      var path = 'storage/collections/data/' + COLLECTION + (key ? '/' + encodeURIComponent(key) : '');
      service.request(path, method, {}, {}, body == null ? undefined : JSON.stringify(body),
        { 'Content-Type': 'application/json' }, function (err, resp) { cb(err, resp && resp.data); });
    }
    // The record with this key, or null. A query rather than a read by key: a missing key is then an empty answer,
    // not an HTTP 404 that Splunk Web logs as a console error.
    function kvFind(key, cb) {
      service.request('storage/collections/data/' + COLLECTION, 'GET', { query: JSON.stringify({ _key: key }), limit: 1, output_mode: 'json' },
        {}, undefined, {}, function (err, resp) {
          var list = resp && resp.data;
          cb(err, err ? null : (Array.isArray(list) && list.length ? list[0] : null));
        });
    }

    function loadDraft(cur) {
      cur.loading = true;
      kvFind(cur.key, function (err, data) {
        cur.loading = false;
        cur.loaded = true;
        if ((err && err.status === 404) || (!err && !data)) {
          cur.record = null;
        } else if (err) {
          cur.record = null;
          cur.kvError = 'Drafts are unavailable (' + errText(err) + '). Check that the KV store is running.';
        } else if (data.app !== cur.app || String(data.vrf || '*') !== String(cur.vrf || '*')) {
          cur.record = null;
          cur.kvError = 'The saved record under this draft key is for application ' + (data && data.app) + ', VRF ' +
            (data && data.vrf) + ', so it was not opened. Saving asks before it replaces that record.';
        } else {
          cur.record = data;
          try {
            cur.policy = core.fromDraftDoc(data.doc);
          } catch (e) {
            cur.policy = null;
            cur.kvError = 'The saved draft could not be read (' + e.message + '). Saving replaces it.';
          }
        }
        if (st.visible && st.cur === cur) refresh();
      });
    }

    function derive(includeDenied) {
      var ctx = st.ctx;
      return core.deriveRules(ctx.rows, { app: ctx.app, appMap: ctx.appMap, includeDenied: includeDenied, knownNames: st.nog.index });
    }

    // A policy built from the current map data. Keeps the name, namespace, labels and denied setting of prev.
    function fresh(prev) {
      var ctx = st.ctx;
      var p = core.newPolicy({
        app: ctx.app, vrf: ctx.vrf, earliest: ctx.earliest, latest: ctx.latest, from: ctx.from, to: ctx.to,
        truncated: ctx.truncated, includeDenied: prev ? prev.includeDenied : false
      });
      if (prev) { p.name = prev.name; p.namespace = prev.namespace; p.labels = clone(prev.labels); }
      var d = st.derived && st.derived.includeDenied === p.includeDenied ? st.derived : derive(p.includeDenied);
      p.rules = clone(d.rules);
      p.nogs = clone(d.nogs);
      p.source.stats = d.stats;
      return p;
    }

    // The draft of the map's current application and VRF. Returns { cur, ready } once its rules are built, or
    // { text } with the reason it cannot be yet: final when only another search or application helps, keep when
    // the tab keeps its current draft meanwhile. Loads the NOG lookup and the draft in the background, so it also
    // runs while the tab is hidden; build: false skips building the rules.
    function current(build) {
      var ctx = st.ctx = getContext();
      if (!st.userAsked) loadUser();
      if (st.nog.state === 'idle') loadNogs();
      if (st.collection === 'unknown') checkCollection();
      if (ctx.loading) return { text: 'Waiting for the map search to finish...' };
      if (ctx.failed) {
        return { final: true, text: 'The map search failed' + (ctx.error ? ' (' + ctx.error + ')' : '') + '. Rules are built from the map data, ' +
          'so this tab waits for a search that succeeds. Change the time range or the inputs to run it again.' };
      }
      if (!ctx.app || ctx.app === ALL) {
        return { final: true, text: 'Choose one application in the Application list. A policy covers one application at a time.' };
      }
      if (st.nog.state === 'loading') return { keep: true, text: 'Loading network object groups...' };
      var key = core.draftKey(ctx.app, ctx.vrf);
      var cur = st.cache[key];
      if (!cur) cur = st.cache[key] = { key: key, app: ctx.app, vrf: ctx.vrf, policy: null, record: null, dirty: false, loaded: false, loading: false, kvError: '' };
      // A draft that could not be read is read again when you come back to it, in case the KV store is back. Not
      // while the tab is hidden, where every map update would read it again.
      if (st.visible && st.cur !== cur) retryFailed(cur);
      if (!cur.loaded) {
        if (!cur.loading) loadDraft(cur);
        return { cur: cur, text: 'Loading the saved draft...' };
      }
      if (!build) return { cur: cur };
      var inc = cur.policy ? cur.policy.includeDenied : false;
      st.derived = derive(inc);
      st.derived.includeDenied = inc;
      // Nothing saved and nothing edited: the rules follow the map data.
      var rebuilt = !cur.policy || (!cur.record && !cur.dirty);
      if (rebuilt) cur.policy = fresh(cur.policy);
      return { cur: cur, ready: true, rebuilt: rebuilt };
    }

    function retryFailed(cur) {
      if (cur.loaded && cur.kvError && !cur.dirty && !cur.loading) { cur.loaded = false; cur.kvError = ''; }
    }

    function refresh() {
      st.stale = false;
      var r = current(true);
      if (r.final) st.pendingExport = null;
      if (r.cur) {
        st.cur = r.cur;
        // Rule ids repeat across applications and rebuilds, so a selection only lasts while the draft stays the same.
        if (st.selKey !== r.cur.key) { st.sel = dict(); st.expanded = dict(); st.selKey = r.cur.key; }
      } else if (!r.keep) {
        st.cur = null;
      }
      if (!r.ready) return notice(r.text);
      if (r.rebuilt) st.sel = dict();
      render();
    }

    // Policy YAML on the map. The file is made inside the click when the draft is loaded, because browsers can block
    // a download that starts later. Otherwise the tab points to its Download YAML button once the rules are shown.
    function downloadYaml() {
      var r = current(true);
      // A draft that could not be read is not replaced by fresh rules without a word: the tab shows why first.
      if (r.ready && !r.cur.kvError) {
        st.cur = r.cur;
        var p = r.cur.policy;
        st.checks = core.validate(p, { nogIndex: refIndex(), truncated: !!(p.source && p.source.truncated) });
        exportPolicy('yaml');
      } else if (!r.final) {
        st.pendingExport = 'yaml';
      }
    }

    function hasUnsaved() {
      return Object.keys(st.cache).some(function (k) { return st.cache[k].dirty; });
    }
    function markDirty() { if (st.cur) st.cur.dirty = true; }

    function flash(text, kind, later) {
      st.msg = { text: text, kind: kind || 'ok' };
      clearTimeout(st.msgTimer);
      st.msgTimer = setTimeout(function () {
        st.msg = null;
        var m = root.querySelector('.hsp-msg');
        if (m) { m.textContent = ''; m.className = 'hsp-msg'; }
      }, 8000);
      if (later) scheduleRender(); else render();
    }

    // ---------- drafts ----------

    function save() {
      var cur = st.cur;
      if (!cur || st.saving) return;
      st.saving = true;
      render();
      kvFind(cur.key, function (err, existing) {
        if (err && err.status !== 404) { st.saving = false; flash('Could not save: ' + errText(err) + '.', 'err'); return; }
        if (err) existing = null;
        if (existing && (!cur.record || existing.updated_at !== cur.record.updated_at)) {
          var who = existing.updated_by || 'Someone';
          if (!window.confirm(who + ' saved this draft at ' + fmtEpoch(existing.updated_at) + ', after you opened it. Replace that version with yours?')) {
            st.saving = false;
            render();
            return;
          }
        }
        var now = Math.floor(Date.now() / 1000), p = cur.policy;
        var rec = {
          _key: cur.key, app: cur.app, vrf: cur.vrf || '*', name: p.name, namespace: p.namespace,
          created_by: existing ? existing.created_by : st.user, created_at: existing ? existing.created_at : now,
          updated_by: st.user, updated_at: now,
          earliest: p.source.earliest || '', latest: p.source.latest || '',
          doc: JSON.stringify(core.toDraftDoc(p))
        };
        kv('POST', 'batch_save', [rec], function (err2) {
          st.saving = false;
          if (err2) {
            var why = err2.status === 404 ? ' The ' + COLLECTION + ' collection was not found. Restart Splunk if the app was just installed or upgraded.' :
              err2.status === 403 ? ' Saving needs write access to the ' + COLLECTION + ' collection (roles admin, power or sc_admin).' : '';
            flash('Could not save: ' + errText(err2) + '.' + why, 'err');
            return;
          }
          cur.record = rec;
          cur.dirty = false;
          cur.kvError = '';
          flash('Draft saved.', 'ok');
        });
      });
    }

    function discard() {
      var cur = st.cur;
      if (!cur.record) {
        if (cur.dirty && !window.confirm('Drop your changes and rebuild the rules from the map?')) return;
        cur.dirty = false;
        cur.policy = fresh(cur.policy);
        st.sel = dict();
        flash('Changes dropped. The rules follow the map again.', 'ok');
        return;
      }
      if (!window.confirm('Delete the saved draft for ' + cur.app + ' and rebuild the rules from the map? It is deleted for every user.')) return;
      kv('DELETE', cur.key, null, function (err) {
        if (err && err.status !== 404) { flash('Could not delete the draft: ' + errText(err) + '.', 'err'); return; }
        cur.record = null;
        cur.dirty = false;
        cur.policy = fresh(cur.policy);
        st.sel = dict();
        flash('Draft deleted. The rules follow the map again.', 'ok');
      });
    }

    function rebuild() {
      var cur = st.cur;
      if ((cur.dirty || cur.record) && !window.confirm('Replace every rule with a fresh build from the map? Rule edits are lost.')) return;
      cur.policy = fresh(cur.policy);
      cur.dirty = !!cur.record;
      st.sel = dict();
      flash('Rules rebuilt from the map.' + (cur.record ? ' Save to keep this version.' : ''), 'ok');
    }

    // ---------- events ----------

    function rule(id) {
      var list = st.cur.policy.rules;
      for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
      return null;
    }
    function ruleIndex(id) {
      var list = st.cur.policy.rules;
      for (var i = 0; i < list.length; i++) if (list[i].id === id) return i;
      return -1;
    }

    function onClick(ev) {
      var t = ev.target.closest('[data-act]');
      if (!t || !root.contains(t) || !st.cur || !st.cur.policy) return;
      var act = t.getAttribute('data-act'), id = t.getAttribute('data-id');
      var p = st.cur.policy, i = id ? ruleIndex(id) : -1;
      switch (act) {
        case 'save': save(); return;
        case 'discard': discard(); return;
        case 'rebuild': rebuild(); return;
        case 'view': st.view = t.getAttribute('data-v'); break;
        case 'add': openEditor(null); return;
        case 'edit': openEditor(id); return;
        case 'up':
        case 'down':
          var j = act === 'up' ? i - 1 : i + 1;
          if (i < 0 || j < 0 || j >= p.rules.length) return;
          var tmp = p.rules[i]; p.rules[i] = p.rules[j]; p.rules[j] = tmp;
          st.flashId = id;
          markDirty();
          break;
        case 'copy':
          if (i < 0) return;
          var c = clone(p.rules[i]);
          c.id = core.nextId(p.rules, 'r');
          c.origin = 'manual';
          c.evidence = null;
          p.rules.splice(i + 1, 0, c);
          st.flashId = c.id;
          markDirty();
          break;
        case 'del':
          if (i < 0) return;
          p.rules.splice(i, 1);
          delete st.sel[id];
          markDirty();
          break;
        case 'delport':
          var r = rule(id), k = t.getAttribute('data-port');
          if (!r) return;
          r.ports = r.ports.filter(function (e) { return core.portKey(e) !== k; });
          if (!r.ports.length && !r.allTraffic) p.rules.splice(ruleIndex(id), 1);
          markDirty();
          break;
        case 'delsel':
          var ids = Object.keys(st.sel).filter(function (x) { return st.sel[x]; });
          if (!ids.length || !window.confirm('Delete ' + ids.length + ' selected rule' + (ids.length === 1 ? '' : 's') + '?')) return;
          p.rules = p.rules.filter(function (x) { return !st.sel[x.id]; });
          st.sel = dict();
          markDirty();
          break;
        case 'more': st.expanded[id] = !st.expanded[id]; break;
        case 'adduncov':
          core.addRules(p, st.uncov, st.derived.nogs, { nogIndex: refIndex() });
          markDirty();
          flash(st.uncov.length + ' rule' + (st.uncov.length === 1 ? '' : 's') + ' added at the end. Check their order.', 'ok');
          return;
        case 'ignoreuncov':
          core.ignoreRules(p, st.uncov, st.derived.nogs, { nogIndex: refIndex() });
          markDirty();
          flash('Ignored. This draft will not suggest ' + (st.uncov.length === 1 ? 'it' : 'them') + ' again.', 'ok');
          return;
        case 'unignore':
          p.ignored = [];
          markDirty();
          break;
        case 'goto':
          st.flashId = id;
          render();
          var row = root.querySelector('tr[data-rule="' + id + '"]');
          if (row) row.scrollIntoView({ block: 'center', behavior: 'smooth' });
          return;
        case 'allchecks': st.showAllChecks = !st.showAllChecks; break;
        case 'yaml': st.showYaml = !st.showYaml; break;
        case 'dl-yaml': exportPolicy('yaml'); return;
        case 'pdf': downloadReport(); return;
        case 'dl-json': exportPolicy('json'); return;
        case 'copy-yaml': exportPolicy('copy'); return;
        case 'dl-nogs-yaml': exportNogs('yaml'); return;
        case 'dl-nogs-json': exportNogs('json'); return;
        case 'dl-csv': download(fileBase() + '-rules.csv', core.toCsv(p, st.checks), 'text/csv;charset=utf-8'); return;
        case 'copy-overrides': copyText(core.overrideLines(p).join('\n'), 'Override lines copied. Paste them on the Setup page.'); return;
        default: return;
      }
      render();
    }

    function onChange(ev) {
      var t = ev.target;
      if (!st.cur || !st.cur.policy) return;
      var p = st.cur.policy, f = t.getAttribute('data-f');
      if (f === 'name') { p.name = t.value.trim(); markDirty(); }
      else if (f === 'namespace') { p.namespace = t.value.trim(); markDirty(); }
      else if (f === 'labels') { p.labels = core.parseLabelsText(t.value).labels; markDirty(); }
      else if (f === 'denied') {
        p.includeDenied = t.checked;
        st.derived = derive(p.includeDenied);
        st.derived.includeDenied = p.includeDenied;
        if (!st.cur.record && !st.cur.dirty) st.cur.policy = fresh(p);
        else markDirty();
      } else if (f === 'enabled') {
        var r = rule(t.getAttribute('data-id'));
        if (!r) return;
        r.enabled = t.checked;
        markDirty();
      } else if (f === 'sel') {
        st.sel[t.getAttribute('data-id')] = t.checked;
        updateSelButton();
        return;
      } else if (f === 'selall') {
        p.rules.forEach(function (r) { st.sel[r.id] = t.checked; });
        Array.prototype.forEach.call(root.querySelectorAll('input[data-f="sel"]'), function (c) { c.checked = t.checked; });
        updateSelButton();
        return;
      } else if (f === 'nogname') {
        var old = t.getAttribute('data-name'), nn = t.value.trim();
        if (nn === old) { t.value = old; return; }
        var why = core.renameError(p, refIndex(), old, nn);
        if (why) {
          t.value = old;
          flash('Not renamed. ' + why, 'err', true);
          return;
        }
        core.renameNog(p, old, nn, t.getAttribute('data-id'));
        markDirty();
      } else {
        return;
      }
      scheduleRender();
    }

    // Renders after the browser has moved focus (Tab) or finished a click, so neither is lost.
    function scheduleRender() {
      if (st.pointerDown) { st.pendingRender = true; return; }
      if (st.renderTimer) return;
      st.renderTimer = setTimeout(function () { st.renderTimer = null; render(); }, 0);
    }

    function focusKey() {
      var a = document.activeElement;
      if (!a || a === root || !root.contains(a)) return null;
      var sel = '';
      ['data-f', 'data-act', 'data-where', 'data-id', 'data-v', 'data-name', 'data-port'].forEach(function (k) {
        var v = a.getAttribute(k);
        if (v != null) sel += '[' + k + '="' + String(v).replace(/["\\]/g, '\\$&') + '"]';
      });
      return sel || null;
    }

    function updateSelButton() {
      var n = Object.keys(st.sel).filter(function (x) { return st.sel[x]; }).length;
      var b = root.querySelector('[data-act="delsel"]');
      if (b) { b.disabled = !n; b.textContent = n ? 'Delete selected (' + n + ')' : 'Delete selected'; }
    }

    // ---------- export ----------

    function fileBase() { return core.toK8sName(st.cur.policy.name, 'policy'); }

    function download(name, text, type) {
      var blob = new Blob([text], { type: type });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(url); a.parentNode.removeChild(a); }, 2000);
    }

    function copyText(text, okText) {
      function fallback() {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '-1000px';
        document.body.appendChild(ta);
        ta.select();
        var ok = false;
        try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
        document.body.removeChild(ta);
        flash(ok ? okText : 'Copy is blocked in this browser. Use Download instead.', ok ? 'ok' : 'err');
      }
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text).then(function () { flash(okText, 'ok'); }, fallback);
      } else {
        fallback();
      }
    }

    function confirmErrors(what) {
      var errs = st.checks.issues.filter(function (x) { return x.level === 'error'; });
      if (!errs.length) return true;
      var lines = errs.slice(0, 5).map(function (x) { return '- ' + (x.rule ? 'Rule ' + (ruleIndex(x.rule) + 1) + ': ' : '') + x.text; });
      if (errs.length > 5) lines.push('- and ' + (errs.length - 5) + ' more');
      return window.confirm('The ' + what + ' has ' + errs.length + ' error' + (errs.length === 1 ? '' : 's') +
        ' that Hypershield may reject:\n\n' + lines.join('\n') + '\n\nExport anyway?');
    }

    function exportPolicy(kind) {
      var p = st.cur.policy;
      st.pendingExport = null;
      if (!confirmErrors('policy')) return;
      var body = core.toRestBody(p);
      if (kind === 'json') { download(fileBase() + '.json', core.toJson(body), 'application/json;charset=utf-8'); return; }
      var yaml = core.toYaml(body, core.headerComments(p, 'policy', refIndex()));
      if (kind === 'copy') copyText(yaml, 'YAML copied.');
      else download(fileBase() + '.yaml', yaml, 'application/yaml;charset=utf-8');
    }

    function exportNogs(kind) {
      var p = st.cur.policy, bodies = core.toNogBodies(p, refIndex());
      if (!bodies.length) { flash('No proposed NOGs need creating.', 'ok'); return; }
      var nogErrs = st.checks.issues.filter(function (x) { return x.level === 'error' && /^nog/.test(x.code); });
      if (nogErrs.length && !window.confirm(nogErrs.map(function (x) { return '- ' + x.text; }).join('\n') + '\n\nExport anyway?')) return;
      if (kind === 'json') download(fileBase() + '-nogs.json', core.toJson(bodies), 'application/json;charset=utf-8');
      else download(fileBase() + '-nogs.yaml', core.toYamlDocs(bodies, core.headerComments(p, 'nogs', refIndex())), 'application/yaml;charset=utf-8');
    }

    // ---------- PDF report ----------

    function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }
    function localStamp(d) {
      function p2(x) { return (x < 10 ? '0' : '') + x; }
      var off = -d.getTimezoneOffset(), sign = off < 0 ? '-' : '+';
      off = Math.abs(off);
      return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) +
        ' UTC' + sign + p2(Math.floor(off / 60)) + ':' + p2(off % 60);
    }

    // The policy as plain text for the PDF: what the tab shows, and the request body the YAML download holds.
    function reportModel(cur) {
      var p = cur.policy, idx = refIndex();
      var checks = core.validate(p, { nogIndex: idx, truncated: !!(p.source && p.source.truncated) });
      var order = { error: 0, warning: 1, info: 2 }, c = checks.counts;
      var issues = checks.issues.slice().sort(function (a, b) {
        return order[a.level] - order[b.level] || (a.rule ? ruleIndex(a.rule) : -1) - (b.rule ? ruleIndex(b.rule) : -1);
      });
      var enabled = p.rules.filter(function (r) { return r.enabled; }).length;
      var labels = core.formatLabelsText(p.labels);

      var notes = [];
      if (cur.kvError) notes.push(cur.kvError + ' The rules below are built from the map data.');
      if (st.collection === 'missing') notes.push('The KV store collection ' + COLLECTION + ' does not exist, so drafts cannot be saved.');
      if (st.nog.state === 'error') {
        notes.push('The NOG lookup hs_nog_members could not be read (' + st.nog.error + '), so references, namespaces and IPv4/IPv6 pairs are not checked.');
      } else if (!st.nog.names.length) {
        notes.push('The NOG lookup is empty, so every reference is reported as missing.');
      }
      var uncov = (cur.record || cur.dirty) && st.derived ? core.uncovered(p, st.derived, { nogIndex: idx }) : [];
      if (uncov.length) {
        notes.push(uncov.length + ' dependenc' + (uncov.length === 1 ? 'y' : 'ies') + ' in the current map data ' + (uncov.length === 1 ? 'is' : 'are') +
          ' not allowed by this draft: ' + core.shortList(uncov.map(function (r) { return r.sources.join(', ') + ' to ' + r.destinations.join(', '); }), 3) + '.');
      }

      function ref(name) {
        var r = refInfo(name);
        return name + (r.status === 'new' ? ' (new)' : r.status === 'clash' ? ' (name in use)' : r.kind === 'unknown' ? ' (not in the NOG lookup)' : '');
      }
      var rules = p.rules.map(function (r, i) {
        var ev = r.evidence, evidence = ['Added by hand'];
        if (ev) {
          evidence = [(ev.flows ? num(ev.flows) + ' flow' + (ev.flows === 1 ? '' : 's') : 'Policy log only') + ' \u00b7 ' + plural(ev.pairs, 'host pair'),
            ev.policies.length ? 'Matched: ' + ev.policies.map(function (x) { return x.name + (x.verdict === 'deny' ? ' (deny)' : ''); }).join(', ') : 'No policy log'];
        }
        var n = { error: 0, warning: 0, info: 0 }, parts = [];
        (checks.byRule[r.id] || []).forEach(function (x) { n[x.level]++; });
        if (n.error) parts.push(plural(n.error, 'error'));
        if (n.warning) parts.push(plural(n.warning, 'warning'));
        if (n.info) parts.push(plural(n.info, 'note'));
        return {
          n: i + 1, on: r.enabled, action: r.action === 'deny' ? 'Deny' : 'Allow',
          consumers: r.sources.map(ref), providers: r.destinations.map(ref),
          ports: r.allTraffic ? 'All traffic' : r.ports.length ?
            r.ports.map(function (e) { return core.portLabel(e).replace(/ /g, NBSP); }).join(', ') : 'None',
          evidence: evidence,
          check: { text: parts.length ? parts.join(', ') : (r.enabled ? 'OK' : ''),
            level: n.error ? 'error' : n.warning ? 'warning' : n.info ? 'info' : 'ok' }
        };
      });

      var usedBy = dict();
      p.rules.forEach(function (r, i) {
        if (!r.enabled) return;
        r.sources.concat(r.destinations).forEach(function (x) { (usedBy[x] = usedBy[x] || []).push(i + 1); });
      });
      var nogRows = checks.usedNogs.map(function (g) {
        return { name: g.name, namespace: p.namespace, vrf: g.vrf || 'unknown', usedBy: (usedBy[g.name] || []).join(', '),
          hosts: g.hosts.map(function (h) { return h.ip + (h.name ? ' (' + h.name + ')' : ''); }) };
      });
      var nogNotes = [], created = checks.createdNogs || [], lines = core.overrideLines(p);
      if (created.length) {
        nogNotes.push(core.shortList(created, 6) + (created.length === 1 ? ' is' : ' are') + ' now in the NOG lookup with the same hosts, so ' +
          (created.length === 1 ? 'it is' : 'they are') + ' not in the NOG download.');
      }
      if (nogRows.length) {
        nogNotes.push('The VRF scope is written as spec.virtualNetwork.vrfs, the field the context refresh reads from the NOG API. ' +
          'The Hypershield guide does not show this field, so compare it with one of your NOGs before you upload.');
      }
      if (lines.length) {
        nogNotes.push('To keep these groups with ' + p.app + ' on the map once they exist, add these lines to Setup, Application and tier overrides: ' +
          lines.join('; ') + '.');
      }
      return {
        name: p.name,
        info: ['Namespace ' + p.namespace + ' \u00b7 Labels ' + (labels || 'none'),
          plural(enabled, 'rule') + ' to export \u00b7 ' + plural(c.error, 'error') + ' \u00b7 ' + plural(c.warning, 'warning') + ' \u00b7 ' + plural(c.info, 'note'),
          draftState(cur),
          'Rules built from flows seen ' + core.rangeText(p.source) + '.'],
        notes: notes,
        checks: issues.map(function (x) {
          return { level: x.level, label: x.level === 'info' ? 'Note' : x.level === 'error' ? 'Error' : 'Warning',
            rule: x.rule ? 'Rule ' + (ruleIndex(x.rule) + 1) : '', text: x.text };
        }),
        rules: rules,
        nogs: { rows: nogRows, notes: nogNotes },
        yaml: core.toYaml(core.toRestBody(p), core.headerComments(p, 'policy', idx))
      };
    }

    // A message where the person is looking: the tab's own line while it is open, the map's status line otherwise.
    function say(text, kind) {
      if (st.visible) flash(text, kind || 'err');
      else if (opts.notify) opts.notify(text);
    }

    // The PDF report: the map on page 1, then this application's policy. With All applications, the map only.
    // The map image comes from the map (opts.mapReport); the file is made in the browser.
    function downloadReport() {
      var ctx = getContext();
      if (!opts.mapReport) return;
      if (ctx.loading) { say('Wait for the map search to finish, then press PDF report.'); return; }
      if (ctx.failed) { say('The map search failed, so there is no map for the report. Change the time range or the inputs to run it again.'); return; }
      var model = null, note = '';
      if (!ctx.app || ctx.app === ALL) {
        note = 'The report has no policy, since the map shows all applications. Choose one application in the Application list to add its policy.';
      } else {
        var r = current(true);
        if (!r.ready) { say('The policy is still loading. Press PDF report again in a moment.'); return; }
        st.cur = r.cur;
        model = reportModel(r.cur);
      }
      opts.mapReport(function (err, map) {
        if (err) { say('The PDF report could not be made: ' + (err.message || err) + '.'); return; }
        var title = 'ADM report \u00b7 ' + map.app + ' \u00b7 ' + map.vrf;
        var bytes = pdf.report({
          title: title,
          subtitle: 'Map data from ' + map.range + ' \u00b7 generated ' + localStamp(new Date()) + (st.user ? ' by ' + st.user : '') +
            ' with Hypershield ADM ' + core.VERSION + '. The map is the 15 minute IPFIX summary plus DPU policy logs.',
          footer: 'Hypershield ADM \u00b7 ' + map.app + ' \u00b7 ' + map.vrf,
          producer: 'Hypershield ADM ' + core.VERSION,
          date: new Date(),
          map: map.image,
          mapNote: map.image ? '' : 'The map has no dependencies in this time range.',
          policy: model,
          policyNote: note
        });
        download(map.fileBase + '.pdf', bytes, 'application/pdf');
      });
    }

    // Export > Print: draws the policy into the tab even while it is closed, so that one printout holds the map and
    // the policy. Returns false when there is no policy to print (All applications, a search running or failed,
    // or a draft still loading).
    function preparePrint() {
      var ctx = getContext();
      if (ctx.loading || ctx.failed || !ctx.app || ctx.app === ALL) return false;
      var r = current(true);
      if (!r.ready) return false;
      st.cur = r.cur;
      try { draw(r.cur); } catch (e) { return false; }
      return true;
    }

    // ---------- rendering ----------

    function notice(text) {
      root.innerHTML = '<div class="hsp-notice">' + esc(text) + '</div>';
    }

    // kind: proposed (to create), known (in the NOG lookup, or a proposed NOG created since), unknown.
    // status, for a proposed NOG: new, created (in the lookup with the same hosts) or clash (in it with others).
    function refInfo(name) {
      var p = st.cur.policy, idx = refIndex();
      for (var i = 0; i < p.nogs.length; i++) {
        if (p.nogs[i].name !== name) continue;
        var status = core.nogStatus(p.nogs[i], idx);
        return { kind: status === 'created' ? 'known' : status === 'clash' ? 'unknown' : 'proposed', status: status, entry: null };
      }
      var e = st.nog.index[name] || null;
      return { kind: e ? 'known' : 'unknown', status: '', entry: e };
    }
    function refKind(name) { return refInfo(name).kind; }
    function chip(name) {
      var r = refInfo(name), e = r.entry, title;
      if (r.status === 'new') title = 'Proposed NOG: create it before the policy';
      else if (r.status === 'created') title = 'Proposed NOG, now in the NOG lookup with the same hosts';
      else if (r.status === 'clash') title = 'Proposed NOG, but a different NOG with this name exists. Rename it under Proposed network object groups.';
      else if (!e) title = st.nog.state === 'error' ? 'The NOG lookup could not be read' : 'Not in the NOG lookup';
      else title = e.members.length + ' prefix' + (e.members.length === 1 ? '' : 'es') + (e.namespaces.length ? ' · namespace ' + e.namespaces.join(', ') : '');
      return '<span class="hsp-chip ' + r.kind + '" title="' + esc(name + ': ' + title) + '">' + I.nog + '<span>' + esc(name) + '</span>' +
        (r.status === 'new' ? '<em>new</em>' : '') + '</span>';
    }

    function portsCell(r) {
      if (r.allTraffic) return '<span class="hsp-port all">All traffic</span>';
      if (!r.ports.length) return '<span class="hsp-port none">None</span>';
      var labels = r.ports.map(core.portLabel);
      if (st.expanded[r.id] || labels.length <= 1) {
        return labels.map(function (l) { return '<span class="hsp-port">' + esc(l) + '</span>'; }).join('') +
          (labels.length > 1 ? '<button class="hsp-link" data-act="more" data-id="' + esc(r.id) + '">Less</button>' : '');
      }
      // Print shows every port, since the button that opens the rest is not printed.
      return '<span class="hsp-port">' + esc(labels[0]) + '</span><button class="hsp-link" data-act="more" data-id="' + esc(r.id) +
        '" title="' + esc(labels.join(', ')) + '">...' + (labels.length - 1) + ' more</button>' +
        '<span class="hsp-printonly">' + labels.slice(1).map(function (l) { return '<span class="hsp-port">' + esc(l) + '</span>'; }).join('') + '</span>';
    }

    function evidenceCell(r) {
      var ev = r.evidence;
      if (!ev) return '<span class="muted">Added by hand</span>';
      var top = ev.flows ? num(ev.flows) + ' flow' + (ev.flows === 1 ? '' : 's') : 'Policy log only';
      top += ' · ' + ev.pairs + ' host pair' + (ev.pairs === 1 ? '' : 's');
      var pol = ev.policies.length ? 'Matched: ' + ev.policies.map(function (x) { return x.name + (x.verdict === 'deny' ? ' (deny)' : ''); }).join(', ') : 'No policy log';
      return '<div>' + esc(top) + '</div><div class="muted" title="' + esc('Seen in ' + ev.seen.join(' and ') + ', ' + fmtBytes(ev.bytes)) + '">' + esc(pol) + '</div>';
    }

    function checksCell(r) {
      var list = (st.checks.byRule[r.id] || []);
      if (!list.length) return r.enabled ? '<span class="hsp-ok" title="No findings">✓</span>' : '';
      var n = { error: 0, warning: 0, info: 0 };
      list.forEach(function (x) { n[x.level]++; });
      var title = list.map(function (x) { return x.level + ': ' + x.text; }).join('\n');
      return '<span class="hsp-badges" title="' + esc(title) + '">' +
        (n.error ? '<b class="lv error">' + n.error + '</b>' : '') +
        (n.warning ? '<b class="lv warning">' + n.warning + '</b>' : '') +
        (n.info ? '<b class="lv info">' + n.info + '</b>' : '') + '</span>';
    }

    function ruleClass(r) {
      var list = st.checks.byRule[r.id] || [];
      var lv = list.some(function (x) { return x.level === 'error'; }) ? ' lv-error' :
        list.some(function (x) { return x.level === 'warning'; }) ? ' lv-warning' : '';
      return (r.enabled ? '' : ' off') + lv + (st.flashId === r.id ? ' flash' : '');
    }

    function actionPill(r) {
      return '<span class="hsp-pill ' + (r.action === 'deny' ? 'deny' : 'allow') + '">' + (r.action === 'deny' ? 'Deny' : 'Allow') + '</span>';
    }

    function rowsGrouped(p) {
      var n = p.rules.length;
      return p.rules.map(function (r, i) {
        var id = esc(r.id);
        return '<tr data-rule="' + id + '" class="' + ruleClass(r) + '">' +
          '<td class="c-sel"><input type="checkbox" data-f="sel" data-id="' + id + '"' + (st.sel[r.id] ? ' checked' : '') + ' aria-label="Select rule ' + (i + 1) + '"></td>' +
          '<td class="c-num">' + (i + 1) + '</td>' +
          '<td class="c-on"><input type="checkbox" data-f="enabled" data-id="' + id + '"' + (r.enabled ? ' checked' : '') + ' title="Include this rule in the export" aria-label="Rule ' + (i + 1) + ' enabled"></td>' +
          '<td>' + actionPill(r) + '</td>' +
          '<td class="c-ref">' + r.sources.map(chip).join('') + '</td>' +
          '<td class="c-ref">' + r.destinations.map(chip).join('') + '</td>' +
          '<td class="c-ports">' + portsCell(r) + '</td>' +
          '<td class="c-ev">' + evidenceCell(r) + '</td>' +
          '<td class="c-chk">' + checksCell(r) + '</td>' +
          '<td class="c-act">' +
          '<button class="hsp-icon" data-act="up" data-id="' + id + '" title="Move up"' + (i === 0 ? ' disabled' : '') + '>' + I.up + '</button>' +
          '<button class="hsp-icon" data-act="down" data-id="' + id + '" title="Move down"' + (i === n - 1 ? ' disabled' : '') + '>' + I.down + '</button>' +
          '<button class="hsp-icon" data-act="edit" data-id="' + id + '" title="Edit rule">' + I.edit + '</button>' +
          '<button class="hsp-icon" data-act="copy" data-id="' + id + '" title="Copy rule">' + I.copy + '</button>' +
          '<button class="hsp-icon danger" data-act="del" data-id="' + id + '" title="Delete rule">' + I.del + '</button>' +
          '</td></tr>';
      }).join('');
    }

    function rowsUngrouped(p) {
      var out = [];
      p.rules.forEach(function (r, i) {
        var id = esc(r.id);
        var ports = r.allTraffic ? [null] : (r.ports.length ? r.ports : [undefined]);
        ports.forEach(function (e, k) {
          var label = e === null ? '<span class="hsp-port all">All traffic</span>' :
            e === undefined ? '<span class="hsp-port none">None</span>' : '<span class="hsp-port">' + esc(core.portLabel(e)) + '</span>';
          out.push('<tr data-rule="' + id + '" class="' + ruleClass(r) + '">' +
            '<td class="c-sel"></td>' +
            '<td class="c-num">' + (i + 1) + (ports.length > 1 ? '.' + (k + 1) : '') + '</td>' +
            '<td class="c-on">' + (r.enabled ? '' : '<span class="muted">Off</span>') + '</td>' +
            '<td>' + actionPill(r) + '</td>' +
            '<td class="c-ref">' + r.sources.map(chip).join('') + '</td>' +
            '<td class="c-ref">' + r.destinations.map(chip).join('') + '</td>' +
            '<td class="c-ports">' + label + '</td>' +
            '<td class="c-ev">' + (k === 0 ? evidenceCell(r) : '') + '</td>' +
            '<td class="c-chk">' + (k === 0 ? checksCell(r) : '') + '</td>' +
            '<td class="c-act">' +
            '<button class="hsp-icon" data-act="edit" data-id="' + id + '" title="Edit rule">' + I.edit + '</button>' +
            (e ? '<button class="hsp-icon danger" data-act="delport" data-id="' + id + '" data-port="' + esc(core.portKey(e)) + '" title="Remove this port from the rule">' + I.del + '</button>' : '') +
            '</td></tr>');
        });
      });
      return out.join('');
    }

    function checksBlock() {
      var c = st.checks, order = { error: 0, warning: 1, info: 2 };
      var list = c.issues.slice().sort(function (a, b) {
        return order[a.level] - order[b.level] || (a.rule ? ruleIndex(a.rule) : -1) - (b.rule ? ruleIndex(b.rule) : -1);
      });
      var enabled = st.cur.policy.rules.filter(function (r) { return r.enabled; }).length;
      var head = '<div class="hsp-sum"><b>' + enabled + ' rule' + (enabled === 1 ? '' : 's') + ' to export</b>' +
        '<span class="lv-count error">' + c.counts.error + ' error' + (c.counts.error === 1 ? '' : 's') + '</span>' +
        '<span class="lv-count warning">' + c.counts.warning + ' warning' + (c.counts.warning === 1 ? '' : 's') + '</span>' +
        '<span class="lv-count info">' + c.counts.info + ' note' + (c.counts.info === 1 ? '' : 's') + '</span></div>';
      if (!list.length) return head;
      // Checks beyond the first CHECKS_SHOWN are rendered for print only, until Show all is pressed.
      var shown = st.showAllChecks ? list.length : CHECKS_SHOWN;
      return head + '<ul class="hsp-issues">' + list.map(function (x, i) {
        var where = x.rule ? '<button class="hsp-link goto" data-act="goto" data-id="' + esc(x.rule) + '">Rule ' + (ruleIndex(x.rule) + 1) + '</button> ' : '';
        return '<li class="' + x.level + (i >= shown ? ' hsp-printonly' : '') + '"><b class="lv ' + x.level + '">' +
          (x.level === 'info' ? 'Note' : x.level === 'error' ? 'Error' : 'Warning') + '</b>' + where + esc(x.text) + '</li>';
      }).join('') + '</ul>' + (list.length > CHECKS_SHOWN ? '<button class="hsp-link" data-act="allchecks">' +
        (st.showAllChecks ? 'Show fewer' : 'Show all ' + list.length) + '</button>' : '');
    }

    function nogBlock(p) {
      var used = st.checks.usedNogs, created = st.checks.createdNogs || [];
      if (!used.length && !created.length) return '';
      var usedBy = dict();
      p.rules.forEach(function (r, i) {
        if (!r.enabled) return;
        r.sources.concat(r.destinations).forEach(function (n) { (usedBy[n] = usedBy[n] || []).push(i + 1); });
      });
      var rows = used.map(function (g) {
        var hosts = g.hosts.map(function (h) { return esc(h.ip) + (h.name ? ' <span class="muted">' + esc(h.name) + '</span>' : ''); });
        return '<tr><td><input class="hsp-in" data-f="nogname" data-id="' + esc(g.id) + '" data-name="' + esc(g.name) + '" value="' + esc(g.name) +
          '" spellcheck="false" aria-label="Name of proposed NOG ' + esc(g.name) + '"></td>' +
          '<td>' + esc(g.vrf || 'unknown') + '</td><td class="c-hosts">' + hosts.join('<br>') + '</td>' +
          '<td>' + esc((usedBy[g.name] || []).join(', ')) + '</td></tr>';
      }).join('');
      var lines = core.overrideLines(p);
      var createdNote = created.length ? '<p class="muted">' + esc(core.shortList(created, 6)) + (created.length === 1 ? ' is' : ' are') +
        ' now in the NOG lookup with the same hosts, so ' + (created.length === 1 ? 'it is' : 'they are') + ' not in the NOG download.</p>' : '';
      var toCreate = used.length ?
        '<p class="muted">These hosts are in no NOG, so the rules reference new groups. Create the groups in Hypershield before the policy; ' +
        'the API needs a referenced NOG to exist in the policy\'s namespace first. You can rename a group here.</p>' +
        '<table class="hsp-table hsp-nogtable"><thead><tr><th>Name</th><th>VRF</th><th>Hosts</th><th>Used by rules</th></tr></thead><tbody>' + rows + '</tbody></table>' +
        '<div class="hsp-btns"><button class="hsp-btn" data-act="dl-nogs-yaml">Download NOGs as YAML</button>' +
        '<button class="hsp-btn" data-act="dl-nogs-json">Download NOGs as JSON</button></div>' +
        '<p class="muted">The VRF scope is written as <code>spec.virtualNetwork.vrfs</code>, the field the context refresh reads from the NOG API. ' +
        'The Hypershield guide does not show this field, so compare it with one of your NOGs before you upload.</p>' : '';
      return '<section class="hsp-sec"><h3>Proposed network object groups</h3>' + toCreate + createdNote +
        (lines.length ? '<label class="hsp-ovl">To keep these groups with ' + esc(p.app) + ' on the map once they exist, add these lines to Setup, Application and tier overrides:' +
        '<textarea readonly rows="' + Math.min(6, lines.length) + '">' + esc(lines.join('\n')) + '</textarea></label>' +
        '<button class="hsp-btn" data-act="copy-overrides">Copy override lines</button>' : '') + '</section>';
    }

    function exportBlock(p) {
      var body = core.toRestBody(p);
      var yaml = st.showYaml ? core.toYaml(body, core.headerComments(p, 'policy', refIndex())) : '';
      return '<section class="hsp-sec"><h3>Export</h3>' +
        '<p class="muted">The file is the request body for <code>POST /api/hs/v1/policies</code> on your Timescape URL, in the layout of the ' +
        'Hypershield 10.0 guide. The API takes JSON; the YAML holds the same content. Create proposed NOGs first. The guide says to change ' +
        'policies only through Timescape or its REST API, not kubectl.</p>' +
        '<div class="hsp-btns">' +
        '<button class="hsp-btn primary" data-act="dl-yaml" data-where="export">Download YAML</button>' +
        '<button class="hsp-btn" data-act="dl-json">Download JSON</button>' +
        '<button class="hsp-btn" data-act="copy-yaml">Copy YAML</button>' +
        '<button class="hsp-btn" data-act="dl-csv">Download rules as CSV</button>' +
        '<button class="hsp-btn" data-act="yaml" aria-expanded="' + st.showYaml + '">' + (st.showYaml ? 'Hide YAML' : 'Show YAML') + '</button>' +
        '<span class="muted">' + (st.checks.bytes / 1024).toFixed(1) + ' KB as JSON</span></div>' +
        (st.showYaml ? '<pre class="hsp-yaml">' + esc(yaml) + '</pre>' : '') + '</section>';
    }

    function draftState(cur) {
      var parts = [];
      if (cur.record) {
        parts.push((cur.dirty ? 'Unsaved changes. ' : 'Saved draft. ') + 'Last saved ' + fmtEpoch(cur.record.updated_at) +
          (cur.record.updated_by ? ' by ' + cur.record.updated_by : '') + '.');
      } else {
        parts.push(cur.dirty ? 'Unsaved changes, not saved yet.' : 'Not saved. The rules follow the map data until you edit or save them.');
      }
      var others = Object.keys(st.cache).filter(function (k) { return st.cache[k] !== cur && st.cache[k].dirty; })
        .map(function (k) { return st.cache[k].app + (st.cache[k].vrf && st.cache[k].vrf !== '*' ? ' (' + st.cache[k].vrf + ')' : ''); });
      if (others.length) parts.push('Also unsaved: ' + others.join(', ') + '.');
      return parts.join(' ');
    }

    function render() {
      st.pendingRender = false;
      clearTimeout(st.renderTimer);
      st.renderTimer = null;
      var cur = st.cur;
      if (!st.visible || !cur || !cur.policy) return;
      try {
        draw(cur);
      } catch (e) {
        // A bad draft or an unexpected value must not leave the tab blank or throw on every redraw.
        if (window.console && console.error) console.error('Hypershield ADM Policy tab:', e);
        root.innerHTML = '<div class="hsp-notice err">The Policy tab could not show this draft (' + esc(e && e.message || e) + '). ' +
          'Rebuild the rules from the map to continue. <button class="hsp-btn small" data-act="rebuild">Rebuild from map</button></div>';
      }
    }

    function draw(cur) {
      var p = cur.policy, ctx = st.ctx;
      st.checks = core.validate(p, { nogIndex: refIndex(), truncated: !!(p.source && p.source.truncated) });
      st.uncov = (cur.record || cur.dirty) && st.derived ? core.uncovered(p, st.derived, { nogIndex: refIndex() }) : [];
      var fk = focusKey();

      var banners = '';
      if (cur.kvError) banners += '<div class="hsp-banner err">' + esc(cur.kvError) + '</div>';
      if (st.collection === 'missing') {
        banners += '<div class="hsp-banner err">The KV store collection ' + COLLECTION + ' does not exist, so drafts cannot be opened or saved. ' +
          'Restart Splunk if the app was just installed or upgraded.</div>';
      }
      if (st.nog.state === 'error') {
        banners += '<div class="hsp-banner err">The NOG lookup hs_nog_members could not be read (' + esc(st.nog.error) + '). See the checks below.</div>';
      } else if (!st.nog.names.length) {
        banners += '<div class="hsp-banner warn">The NOG lookup is empty. Set a NOG source on the Setup page and run the context refresh, ' +
          'or every reference is reported as missing.</div>';
      }
      if (st.uncov.length) {
        banners += '<div class="hsp-banner info">' + st.uncov.length + ' dependenc' + (st.uncov.length === 1 ? 'y' : 'ies') +
          ' in the current map data ' + (st.uncov.length === 1 ? 'is' : 'are') + ' not allowed by this draft: ' +
          esc(core.shortList(st.uncov.map(function (r) { return r.sources.join(', ') + ' to ' + r.destinations.join(', '); }), 3)) +
          '. <button class="hsp-btn small" data-act="adduncov">Add ' + (st.uncov.length === 1 ? 'it' : 'them') + '</button>' +
          ' <button class="hsp-btn small" data-act="ignoreuncov">Ignore ' + (st.uncov.length === 1 ? 'it' : 'them') + '</button></div>';
      }
      var nIgnored = (p.ignored || []).length;
      var ignoredNote = nIgnored ? '<span class="muted">' + nIgnored + ' ignored dependenc' + (nIgnored === 1 ? 'y' : 'ies') +
        '.</span><button class="hsp-link" data-act="unignore">Show them again</button>' : '';
      var range = core.rangeText(p.source);
      var mapRange = core.rangeText({ from: ctx.from, to: ctx.to, earliest: ctx.earliest, latest: ctx.latest });

      var nsel = Object.keys(st.sel).filter(function (x) { return st.sel[x]; }).length;
      var head =
        '<div class="hsp-head">' +
        '<div class="hsp-fields">' +
        '<label>Policy name<input class="hsp-in" data-f="name" value="' + esc(p.name) + '" spellcheck="false"></label>' +
        '<label>Namespace<input class="hsp-in" data-f="namespace" value="' + esc(p.namespace) + '" spellcheck="false"></label>' +
        '<label class="wide">Labels<input class="hsp-in" data-f="labels" value="' + esc(core.formatLabelsText(p.labels)) + '" placeholder="key=value, key=value" spellcheck="false"></label>' +
        '</div>' +
        '<div class="hsp-bar">' +
        '<span class="hsp-seg" role="group" aria-label="Rule view">' +
        '<button class="' + (st.view === 'grouped' ? 'on' : '') + '" data-act="view" data-v="grouped" aria-pressed="' + (st.view === 'grouped') + '">Grouped</button>' +
        '<button class="' + (st.view === 'ungrouped' ? 'on' : '') + '" data-act="view" data-v="ungrouped" aria-pressed="' + (st.view === 'ungrouped') + '">Ungrouped</button></span>' +
        '<label class="hsp-chk"><input type="checkbox" data-f="denied"' + (p.includeDenied ? ' checked' : '') + '> Include denied flows</label>' +
        '<span class="hsp-grow"></span>' +
        '<button class="hsp-btn primary" data-act="save"' + (st.saving ? ' disabled' : '') + '>' + (st.saving ? 'Saving...' : 'Save draft') + '</button>' +
        '<button class="hsp-btn" data-act="dl-yaml" data-where="bar" title="Download the policy as YAML (more formats under Export)">Download YAML</button>' +
        '<button class="hsp-btn" data-act="pdf" title="Download one PDF with the map and this policy">PDF report</button>' +
        '<button class="hsp-btn" data-act="rebuild">Rebuild from map</button>' +
        '<button class="hsp-btn" data-act="discard"' + (!cur.record && !cur.dirty ? ' disabled' : '') + '>' +
        (cur.record ? 'Delete draft' : 'Discard changes') + '</button>' +
        '</div>' +
        '<div class="hsp-state"><span>' + esc(draftState(cur)) + '</span> <span class="muted">Rules built from flows seen ' + esc(range) + '.' +
        (range !== mapRange ? ' The map now shows ' + esc(mapRange) + '.' : '') + '</span>' + ignoredNote +
        '<span class="hsp-msg ' + (st.msg ? esc(st.msg.kind) : '') + '" role="status">' + (st.msg ? esc(st.msg.text) : '') + '</span></div>' +
        '</div>';

      var table =
        '<div class="hsp-tablewrap"><table class="hsp-table hsp-rules"><thead><tr>' +
        '<th class="c-sel">' + (st.view === 'grouped' ? '<input type="checkbox" data-f="selall" aria-label="Select all rules">' : '') + '</th>' +
        '<th class="c-num">#</th><th class="c-on">On</th><th>Action</th><th>Consumer</th><th>Provider</th><th>Protocols and ports</th>' +
        '<th>Evidence</th><th>Checks</th><th class="c-act">Actions</th></tr></thead><tbody>' +
        (p.rules.length ? (st.view === 'grouped' ? rowsGrouped(p) : rowsUngrouped(p)) :
          '<tr><td colspan="10" class="hsp-empty">No rules. The map has no dependencies for this application in the time range, or they were all removed.</td></tr>') +
        '</tbody><tfoot><tr class="hsp-catchall" title="Hypershield denies traffic that matches no rule. This default rule cannot be removed, so the file has no catch-all rule (guide p.187).">' +
        '<td class="c-sel"></td><td class="c-num"></td><td class="c-on"></td><td><span class="hsp-pill deny">Deny</span></td>' +
        '<td class="c-ref"><span class="muted">Any</span></td><td class="c-ref"><span class="muted">Any</span></td>' +
        '<td class="c-ports"><span class="hsp-port all">All traffic</span></td>' +
        '<td colspan="2" class="muted">Catch-all: the Hypershield default. Traffic that matches no rule is denied. Not written to the file.</td>' +
        '<td class="c-act"></td></tr></tfoot></table></div>' +
        '<div class="hsp-btns"><button class="hsp-btn" data-act="add">Add rule</button>' +
        (st.view === 'grouped' ? '<button class="hsp-btn" data-act="delsel"' + (nsel ? '' : ' disabled') + '>' + (nsel ? 'Delete selected (' + nsel + ')' : 'Delete selected') + '</button>' : '') +
        '<span class="muted">Order matters. The guide calls a rule shadowed when an earlier, broader rule matches all of its traffic, ' +
        'so it is never evaluated (p.192). Keep specific rules above broad ones.</span></div>';

      root.innerHTML = head + banners + '<div class="hsp-checks">' + checksBlock() + '</div>' + table + nogBlock(p) + exportBlock(p);
      if (st.pendingExport) {
        st.pendingExport = null;
        setTimeout(function () {
          if (st.cur !== cur || !st.visible) return;
          flash('The rules are ready. Press Download YAML to save the file.', 'ok');
          var b = root.querySelector('.hsp-bar [data-act="dl-yaml"]');
          if (b) b.focus();
        }, 0);
      }
      if (fk) {
        var f = root.querySelector(fk);
        if (f && !f.disabled) {
          f.focus();
          if (f.tagName === 'INPUT' && f.type === 'text') f.select();
        }
      }
      st.flashId = null;
    }

    // ---------- rule editor ----------

    function appGroups() {
      var ctx = st.ctx, seen = dict(), out = [];
      (ctx.rows || []).forEach(function (r) {
        [['client', r.client_app, r.client_kind, r.client_appname], ['server', r.server_app, r.server_kind, r.server_appname]].forEach(function (x) {
          if (x[2] === 'nog' && x[3] === ctx.app && !seen[x[1]]) { seen[x[1]] = 1; out.push(x[1]); }
        });
      });
      st.cur.policy.nogs.forEach(function (g) {
        if (g.category === 'member' && !seen[g.name]) { seen[g.name] = 1; out.push(g.name); }
      });
      return out.sort(function (a, b) { return core.tierOrder(a, ctx.appMap) - core.tierOrder(b, ctx.appMap) || a.localeCompare(b); });
    }

    function knownNames() {
      var seen = dict(), out = [];
      st.nog.names.concat(st.cur.policy.nogs.map(function (g) { return g.name; })).forEach(function (n) {
        if (!seen[n]) { seen[n] = 1; out.push(n); }
      });
      return out.sort();
    }

    function openEditor(id) {
      if (st.modal) {
        var first = st.modal.querySelector('#hsp-e-action');
        if (first) first.focus();
        return;
      }
      var r = id ? rule(id) : null;
      if (id && !r) return;
      st.opener = document.activeElement;
      st.edit = {
        id: id, isNew: !r,
        sources: r ? r.sources.slice() : [], destinations: r ? r.destinations.slice() : [],
        auto: r ? !!r.autoDescription : true, descTouched: false
      };
      var number = r ? ruleIndex(id) + 1 : st.cur.policy.rules.length + 1;
      var bg = document.createElement('div');
      bg.className = 'hsp-modal-bg';
      bg.innerHTML =
        '<div class="hsp-modal" role="dialog" aria-modal="true" aria-labelledby="hsp-mt">' +
        '<h3 id="hsp-mt">' + (r ? 'Edit rule ' + number : 'Add rule ' + number) + '</h3>' +
        '<div class="hsp-mrow"><label for="hsp-e-action">Action</label><select id="hsp-e-action" class="hsp-in">' +
        '<option value="allow">Allow</option><option value="deny">Deny</option></select>' +
        '<label class="hsp-chk"><input type="checkbox" id="hsp-e-enabled"> Include in the export</label></div>' +
        '<div class="hsp-mrow"><label>Consumer</label><div class="hsp-chips" data-side="sources"></div>' +
        '<button class="hsp-btn small" data-m="whole" data-side="sources" title="Add every NOG of ' + esc(st.ctx.app) + '">Whole application</button></div>' +
        '<div class="hsp-mrow"><label>Provider</label><div class="hsp-chips" data-side="destinations"></div>' +
        '<button class="hsp-btn small" data-m="whole" data-side="destinations" title="Add every NOG of ' + esc(st.ctx.app) + '">Whole application</button></div>' +
        '<div class="hsp-mrow"><label for="hsp-e-ports">Protocols and ports</label><input id="hsp-e-ports" class="hsp-in grow" placeholder="TCP 80, 443; UDP 53; ICMP" spellcheck="false">' +
        '<label class="hsp-chk"><input type="checkbox" id="hsp-e-all"> All traffic</label></div>' +
        '<div class="hsp-hint">Each port becomes its own protoPorts entry. A short range such as TCP 8000-8010 is expanded, up to 64 ports.</div>' +
        '<div class="hsp-mrow"><label for="hsp-e-desc">Description</label><input id="hsp-e-desc" class="hsp-in grow" spellcheck="false"></div>' +
        '<div class="hsp-merr" role="alert"></div>' +
        '<div class="hsp-btns end"><button class="hsp-btn" data-m="cancel">Cancel</button><button class="hsp-btn primary" data-m="save">' +
        (r ? 'Save rule' : 'Add rule') + '</button></div>' +
        '<datalist id="hsp-nog-list">' + knownNames().map(function (n) { return '<option value="' + esc(n) + '">'; }).join('') + '</datalist>' +
        '</div>';
      document.body.appendChild(bg);
      st.modal = bg;
      // Everything behind the dialog is inert, so neither the mouse nor Tab reaches it.
      st.inerted = [];
      Array.prototype.forEach.call(document.body.children, function (el) {
        if (el !== bg && !el.inert) { el.inert = true; st.inerted.push(el); }
      });
      var q = function (s) { return bg.querySelector(s); };
      q('#hsp-e-action').value = r ? r.action : 'allow';
      q('#hsp-e-enabled').checked = r ? r.enabled : true;
      q('#hsp-e-ports').value = r ? core.formatPortsText(r.ports) : '';
      q('#hsp-e-all').checked = r ? !!r.allTraffic : false;
      q('#hsp-e-desc').value = r ? r.description : '';
      q('#hsp-e-desc').addEventListener('input', function () { st.edit.descTouched = true; });
      renderChips('sources');
      renderChips('destinations');
      bg.addEventListener('click', function (ev) {
        var b = ev.target.closest('[data-m]');
        if (!b) return;
        var m = b.getAttribute('data-m');
        if (m === 'cancel') closeEditor();
        else if (m === 'save') saveEditor();
        else if (m === 'whole') {
          var side = b.getAttribute('data-side');
          appGroups().forEach(function (n) { if (st.edit[side].indexOf(n) < 0) st.edit[side].push(n); });
          renderChips(side);
        } else if (m === 'rmchip') {
          var s2 = b.getAttribute('data-side');
          st.edit[s2].splice(+b.getAttribute('data-i'), 1);
          renderChips(s2, true);
        }
      });
      bg.addEventListener('keydown', function (ev) {
        if (ev.key === 'Escape') { ev.preventDefault(); closeEditor(); return; }
        if (ev.key !== 'Tab') return;
        var items = Array.prototype.filter.call(bg.querySelectorAll('button, input, select, textarea'), function (x) {
          return !x.disabled && x.offsetParent !== null;
        });
        if (!items.length) return;
        var a = items[0], z = items[items.length - 1];
        if (ev.shiftKey && document.activeElement === a) { ev.preventDefault(); z.focus(); }
        else if (!ev.shiftKey && document.activeElement === z) { ev.preventDefault(); a.focus(); }
      });
      q('#hsp-e-action').focus();
    }

    function renderChips(side, focus) {
      var box = st.modal.querySelector('.hsp-chips[data-side="' + side + '"]');
      var list = st.edit[side];
      box.innerHTML = list.map(function (n, i) {
        return '<span class="hsp-chip ' + refKind(n) + '">' + I.nog + '<span>' + esc(n) + '</span>' +
          '<button type="button" data-m="rmchip" data-side="' + side + '" data-i="' + i + '" aria-label="Remove ' + esc(n) + '">×</button></span>';
      }).join('') + '<input class="hsp-chipin" list="hsp-nog-list" placeholder="' + (list.length ? 'Add another NOG' : 'Type a NOG name') +
        '" spellcheck="false" aria-label="Add a NOG to the ' + (side === 'sources' ? 'consumer' : 'provider') + '">';
      var inp = box.querySelector('input');
      // Re-rendering removes the focused input, and the browser can fire events on it while that happens.
      function add(v) {
        if (!inp.isConnected) return;
        v = String(v || '').trim().replace(/,$/, '').trim();
        inp.value = '';
        if (v && list.indexOf(v) < 0) list.push(v);
        renderChips(side, true);
      }
      inp.addEventListener('keydown', function (ev) {
        if ((ev.key === 'Enter' || ev.key === ',') && inp.value.trim()) { ev.preventDefault(); add(inp.value); }
        else if (ev.key === 'Backspace' && !inp.value && list.length) { ev.preventDefault(); list.pop(); renderChips(side, true); }
      });
      // A pick from the suggestion list arrives as one replacement, not as typing.
      inp.addEventListener('input', function (ev) {
        if (ev.inputType === 'insertReplacementText' && knownNames().indexOf(inp.value.trim()) >= 0) add(inp.value);
      });
      if (focus) inp.focus();
    }

    function saveEditor() {
      var e = st.edit, bg = st.modal, p = st.cur.policy;
      var q = function (s) { return bg.querySelector(s); };
      Array.prototype.forEach.call(bg.querySelectorAll('.hsp-chips'), function (box) {
        var v = box.querySelector('input').value.trim();
        var side = box.getAttribute('data-side');
        if (v && e[side].indexOf(v) < 0) e[side].push(v);
      });
      var all = q('#hsp-e-all').checked;
      var parsed = core.parsePortsText(q('#hsp-e-ports').value);
      var errs = [];
      if (!e.sources.length) errs.push('Add at least one consumer NOG.');
      if (!e.destinations.length) errs.push('Add at least one provider NOG.');
      if (!all) {
        errs = errs.concat(parsed.errors);
        if (!parsed.entries.length && !parsed.errors.length) errs.push('Add protocols and ports, or tick All traffic.');
      }
      var known = knownNames();
      var unknown = e.sources.concat(e.destinations).filter(function (n) { return known.indexOf(n) < 0; });
      if (errs.length) {
        q('.hsp-merr').innerHTML = errs.map(function (x) { return '<div>' + esc(x) + '</div>'; }).join('');
        return;
      }
      var r = e.isNew ? { id: core.nextId(p.rules, 'r'), origin: 'manual', evidence: null } : rule(e.id);
      r.action = q('#hsp-e-action').value === 'deny' ? 'deny' : 'allow';
      r.enabled = q('#hsp-e-enabled').checked;
      r.sources = e.sources.slice();
      r.destinations = e.destinations.slice();
      r.allTraffic = all;
      r.ports = parsed.entries;
      var desc = q('#hsp-e-desc').value.trim(), autoText = core.autoDescription(r.sources, r.destinations);
      if (!e.descTouched && (e.auto || !desc)) { r.description = autoText; r.autoDescription = true; }
      else { r.description = desc; r.autoDescription = desc === autoText; }
      if (e.isNew) p.rules.push(r);
      st.flashId = r.id;
      markDirty();
      closeEditor();
      if (unknown.length) flash('Saved. Not in the NOG lookup: ' + unknown.join(', ') + '. Check the names before you export.', 'err');
      else render();
    }

    function closeEditor() {
      if (st.modal && st.modal.parentNode) st.modal.parentNode.removeChild(st.modal);
      st.inerted.forEach(function (el) { el.inert = false; });
      st.inerted = [];
      st.modal = null;
      st.edit = null;
      var o = st.opener;
      st.opener = null;
      if (o && o.isConnected && typeof o.focus === 'function') o.focus();
    }

    return {
      // While the tab is hidden, the NOG lookup and the draft still load, so Policy YAML on the map works at once.
      update: function () { st.stale = true; if (st.visible) refresh(); else current(false); },
      downloadYaml: downloadYaml,
      downloadReport: downloadReport,
      preparePrint: preparePrint,
      // Opening the tab tries again what failed while it was closed: the NOG lookup and the draft.
      show: function () {
        st.visible = true;
        root.style.display = '';
        if (st.nog.state === 'error') st.nog.state = 'idle';
        if (st.cur) retryFailed(st.cur);
        refresh();
      },
      hide: function () { st.visible = false; st.pendingExport = null; root.style.display = 'none'; closeEditor(); },
      hasUnsaved: hasUnsaved
    };
  }

  return { create: create };
});
