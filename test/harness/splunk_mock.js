/*
 * splunk_mock.js - imitates the Splunk Simple XML dashboard JavaScript environment so a
 * dashboard script can run in a plain browser page (see dashboard.html and run.js).
 *
 * Provides: a small AMD loader (global require/define), splunkjs/mvc (token models,
 * Components registry, tokenSafe, createService), splunkjs/mvc/searchmanager with results
 * models, splunkjs/mvc/simplexml/ready!, and a REST service with an in-browser KV store.
 *
 * Configuration comes from window.__HS_FIXTURES__ (see README.md). It is read lazily, at the
 * first moment a value is needed, so this file can load before the fixture file.
 * window.__HS_HARNESS__.static (set by dashboard.html) is the URL path of the app's
 * appserver/static directory; '../app/<app>/<name>' module ids map to '<static>/<name>.js'.
 *
 * Test helpers live on window.__HS_MOCK__. No dependencies; ES5.
 */
(function (global) {
  'use strict';

  var LOG = '[splunk_mock]';
  var doc = global.document;
  var hasOwn = Object.prototype.hasOwnProperty;
  var slice = Array.prototype.slice;
  var DEFAULT_EARLIEST_ISO = '2026-11-27T14:00:00.000+00:00';
  var DEFAULT_LATEST_ISO = '2026-12-04T14:00:00.000+00:00';
  var KV_STORAGE_KEY = '__hs_mock_kv__';
  var REQUIRE_WATCHDOG_MS = 5000;

  // ------------------------------------------------------------------ utilities

  function isArray(a) { return Object.prototype.toString.call(a) === '[object Array]'; }
  function isFn(f) { return typeof f === 'function'; }
  function isPlainObject(o) { return !!o && typeof o === 'object' && !isArray(o); }
  function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  function assign(target) {
    for (var i = 1; i < arguments.length; i++) {
      var src = arguments[i];
      if (src) for (var k in src) if (hasOwn.call(src, k)) target[k] = src[k];
    }
    return target;
  }
  function sameValue(a, b) {
    if (a === b) return true;
    if (a && b && typeof a === 'object' && typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
    return false;
  }
  function unique(list) {
    var seen = {}, out = [];
    list.forEach(function (x) { if (!hasOwn.call(seen, x)) { seen[x] = 1; out.push(x); } });
    return out;
  }
  function warn(msg) { console.warn(LOG + ' ' + msg); }
  function logError(msg) { console.error(LOG + ' ' + msg); }
  // Rethrow outside the current call stack: the error becomes an uncaught page error with its
  // own stack, and the mock carries on with whatever it was doing.
  function rethrowLater(e) { setTimeout(function () { throw e; }, 0); }

  function cfg() { return global.__HS_FIXTURES__ || {}; }
  function harness() { return global.__HS_HARNESS__ || {}; }

  // Timers for mock work (search dispatch steps, REST callbacks, require callbacks). Counting
  // them lets tests wait until everything the mock scheduled has been delivered.
  var liveTimers = {};
  function track(fn, ms) {
    var id = setTimeout(function () { delete liveTimers[id]; fn(); }, ms || 0);
    liveTimers[id] = 1;
    return id;
  }
  function untrack(id) {
    if (id != null && liveTimers[id]) { clearTimeout(id); delete liveTimers[id]; }
  }

  // ------------------------------------------------------------------ events (Backbone style)

  var Events = {
    on: function (name, cb, ctx) {
      if (isPlainObject(name)) {
        for (var k in name) if (hasOwn.call(name, k)) this.on(k, name[k], cb);
        return this;
      }
      if (!isFn(cb)) return this;
      var h = this._events || (this._events = {});
      String(name).split(/\s+/).forEach(function (n) {
        if (n) (h[n] || (h[n] = [])).push({ cb: cb, ctx: ctx });
      });
      return this;
    },
    once: function (name, cb, ctx) {
      var self = this, fired = false;
      var wrapper = function () {
        if (fired) return undefined;
        fired = true;
        self.off(name, wrapper);
        return cb.apply(this, arguments);
      };
      wrapper._orig = cb;
      return this.on(name, wrapper, ctx);
    },
    off: function (name, cb, ctx) {
      var h = this._events;
      if (!h) return this;
      if (!name && !cb && !ctx) { this._events = {}; return this; }
      var names = name ? String(name).split(/\s+/) : Object.keys(h);
      names.forEach(function (n) {
        if (!h[n]) return;
        h[n] = h[n].filter(function (x) {
          return (cb && x.cb !== cb && x.cb._orig !== cb) || (ctx && x.ctx !== ctx);
        });
      });
      return this;
    },
    trigger: function (name) {
      var args = slice.call(arguments, 1), self = this, h = this._events || {};
      String(name).split(/\s+/).forEach(function (n) {
        if (!n) return;
        (h[n] || []).slice().forEach(function (x) {
          try { x.cb.apply(x.ctx || self, args); } catch (e) { rethrowLater(e); }
        });
        (h.all || []).slice().forEach(function (x) {
          try { x.cb.apply(x.ctx || self, [n].concat(args)); } catch (e) { rethrowLater(e); }
        });
      });
      return this;
    }
  };
  function mixin(obj) { for (var k in Events) obj[k] = Events[k]; return obj; }

  // ------------------------------------------------------------------ models

  // A Backbone-like model. Models created with the same `peers` array share `attributes`, and a
  // change fires change:<name> and change on every peer (used for default/submitted tokens).
  function Model(attributes, peers) {
    this.attributes = attributes || {};
    this._peers = peers || [];
    this._peers.push(this);
  }
  mixin(Model.prototype);
  Model.prototype.get = function (k) { return this.attributes[k]; };
  Model.prototype.has = function (k) { return this.attributes[k] != null; };
  Model.prototype.toJSON = function () { return assign({}, this.attributes); };
  Model.prototype.set = function (key, val, options) {
    var attrs = {};
    if (key == null) return this;
    if (typeof key === 'object') { attrs = key; options = val; } else { attrs[key] = val; }
    options = options || {};
    var values = this.attributes, changed = [];
    for (var k in attrs) {
      if (!hasOwn.call(attrs, k)) continue;
      var v = options.unset ? undefined : attrs[k];
      if (sameValue(values[k], v) && (v !== undefined || !hasOwn.call(values, k))) continue;
      if (v === undefined) delete values[k]; else values[k] = v;
      changed.push(k);
    }
    if (changed.length && !options.silent) {
      this._peers.forEach(function (m) {
        changed.forEach(function (k) { m.trigger('change:' + k, m, values[k], options); });
        m.trigger('change', m, options);
      });
    }
    return this;
  };
  Model.prototype.unset = function (key, options) {
    return this.set(key, undefined, assign({}, options, { unset: true }));
  };

  // ------------------------------------------------------------------ Components and tokens

  var registry = {};
  var tokenState = null;

  function initTokens() {
    if (tokenState) return tokenState;
    var values = assign({}, cfg().tokens), peers = [];
    tokenState = {
      values: values,
      defaultModel: new Model(values, peers),
      submittedModel: new Model(values, peers)
    };
    tokenState.defaultModel.id = 'default';
    tokenState.submittedModel.id = 'submitted';
    registry['default'] = tokenState.defaultModel;
    registry.submitted = tokenState.submittedModel;
    return tokenState;
  }

  var Components = mixin({
    getInstance: function (id) { initTokens(); return hasOwn.call(registry, id) ? registry[id] : undefined; },
    has: function (id) { initTokens(); return hasOwn.call(registry, id); },
    getInstances: function () { initTokens(); return Object.keys(registry).map(function (k) { return registry[k]; }); },
    getInstanceNames: function () { initTokens(); return Object.keys(registry); },
    registerInstance: function (id, component, options) {
      initTokens();
      if (hasOwn.call(registry, id) && !(options && options.replace)) {
        throw new Error('Already have instance with id: ' + id);
      }
      registry[id] = component;
      this.trigger('change:' + id, this, component);
      return component;
    },
    revokeInstance: function (id) {
      if (!hasOwn.call(registry, id)) return;
      delete registry[id];
      this.trigger('change:' + id, this, undefined);
    }
  });
  Components.get = Components.getInstance;

  // Strings passed through mvc.tokenSafe(). Splunk replaces $tokens$ only in those strings or
  // when the manager is created with { tokens: true }.
  var tokenSafeStrings = {};

  // $name$ with optional filters ($name|s$, |h, |u, |n). $$ is a literal $.
  var TOKEN_RE = /\$\$|\$([\w.:\-]+)((?:\|[a-zA-Z]+)*)\$/g;
  var HAS_TOKEN_RE = /\$[\w.:\-]+(?:\|[a-zA-Z]+)*\$/;

  function resolveTemplate(str, lookup) {
    var missing = [];
    var value = String(str).replace(TOKEN_RE, function (m, name, filters) {
      if (m === '$$') return '$';
      var v = lookup(name);
      if (v == null) { missing.push(name); return m; }
      v = isArray(v) ? v.join(' ') : String(v);
      (filters || '').split('|').forEach(function (f) {
        if (f === 's') v = '"' + v.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
        else if (f === 'h') v = v.replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
        else if (f === 'u') v = encodeURIComponent(v);
      });
      return v;
    });
    return { value: value, missing: missing };
  }

  // ------------------------------------------------------------------ fixtures

  function findFixture(list, text, kind) {
    if (!isArray(list)) return null;
    for (var i = 0; i < list.length; i++) {
      var e = list[i], re;
      if (!e) continue;
      try {
        re = e.match instanceof RegExp ? e.match : new RegExp(e.match == null ? '' : String(e.match));
      } catch (err) {
        logError('invalid regex in ' + kind + ' fixture #' + i + ': ' + err.message);
        continue;
      }
      re.lastIndex = 0;
      if (re.test(text)) return { entry: e, index: i };
    }
    return null;
  }

  function fieldNames(fields) {
    return (fields || []).map(function (f) { return f && typeof f === 'object' ? f.name : String(f); });
  }

  // Splunk returns every value as a string; multi-value fields are arrays of strings.
  function splunkValue(v) {
    if (v == null) return null;
    if (isArray(v)) return v.map(function (x) { return x == null ? x : (typeof x === 'object' ? x : String(x)); });
    if (typeof v === 'object') return v;
    return String(v);
  }

  // Normalizes a fixture entry ({ fields, rows } or { results: [objects] }) to { fields, rows }.
  function tableFrom(entry, label) {
    var fields, rows;
    if (isArray(entry.rows)) {
      fields = fieldNames(entry.fields);
      rows = entry.rows.map(function (r, i) {
        if (!isArray(r)) { warn(label + ': row ' + i + ' is not an array'); return []; }
        if (r.length !== fields.length) warn(label + ': row ' + i + ' has ' + r.length + ' values for ' + fields.length + ' fields');
        return r;
      });
    } else if (isArray(entry.results)) {
      if (entry.fields) fields = fieldNames(entry.fields);
      else {
        fields = [];
        entry.results.forEach(function (o) { Object.keys(o || {}).forEach(function (k) { if (fields.indexOf(k) < 0) fields.push(k); }); });
      }
      rows = entry.results.map(function (o) {
        return fields.map(function (f) { return o && o[f] !== undefined ? o[f] : null; });
      });
    } else {
      fields = fieldNames(entry.fields);
      rows = [];
    }
    return { fields: fields, rows: rows.map(function (r) { return r.map(splunkValue); }) };
  }

  // Shapes a { fields, rows } table like the Splunk REST output for the given output_mode.
  function formatTable(table, attrs, defaultCount) {
    attrs = attrs || {};
    var count = attrs.count == null ? defaultCount : (+attrs.count || 0);
    var offset = +attrs.offset || 0;
    var rows = clone(table.rows.slice(offset, count > 0 ? offset + count : undefined));
    var fields = table.fields.slice();
    var mode = attrs.output_mode || 'json_rows';
    var base = { init_offset: offset, messages: [], preview: false };
    if (mode === 'json_cols') {
      return assign(base, { fields: fields, columns: fields.map(function (f, i) { return rows.map(function (r) { return r[i]; }); }) });
    }
    if (mode === 'json') {
      return assign(base, {
        fields: fields.map(function (n) { return { name: n }; }),
        results: rows.map(function (r) {
          var o = {};
          fields.forEach(function (f, i) { if (r[i] != null) o[f] = r[i]; });
          return o;
        }),
        highlighted: {}
      });
    }
    if (mode !== 'json_rows') warn('output_mode "' + mode + '" is not imitated; returning json_rows');
    return assign(base, { fields: fields, rows: rows });
  }

  // ------------------------------------------------------------------ SearchManager

  var searchSeq = 0;
  var sidSeq = 0;
  var managers = [];

  function SearchManager(attrs, options) {
    if (!(this instanceof SearchManager)) return new SearchManager(attrs, options);
    attrs = assign({}, attrs);
    options = options || {};
    var self = this;
    initTokens();
    this.id = this.name = attrs.id || ('search' + (++searchSeq));
    delete attrs.id;
    this.options = options;
    this.settings = this.query = new Model(attrs);
    this._results = [];
    this._gen = 0;
    this._timer = null;
    this._steps = [];
    this._lastKey = null;
    this._lastTable = null;
    this._done = false;
    Components.registerInstance(this.id, this);
    managers.push(this);
    this._onTokenChange = function () { if (self._autostart()) self._schedule(false); };
    tokenState.defaultModel.on('change', this._onTokenChange);
    this.settings.on('change:search change:earliest_time change:latest_time', function () {
      if (self._autostart()) self._schedule(false);
    });
    if (this._autostart()) this._schedule(false);
  }
  mixin(SearchManager.prototype);

  SearchManager.prototype._autostart = function () {
    var a = this.settings.get('autostart');
    return a !== false && a !== 'false';
  };
  SearchManager.prototype.get = function (k) { return this.settings.get(k); };
  SearchManager.prototype.set = function (k, v, o) { this.settings.set(k, v, o); return this; };
  SearchManager.prototype.startSearch = function () { this._schedule(true); return this; };
  SearchManager.prototype.cancel = function () { this._abort(); this.trigger('search:cancelled'); return this; };
  SearchManager.prototype.pause = SearchManager.prototype.unpause = SearchManager.prototype.finalize =
    function () { return this; };
  SearchManager.prototype.remove = SearchManager.prototype.dispose = function () {
    this._abort();
    untrack(this._timer);
    this._timer = null;
    tokenState.defaultModel.off('change', this._onTokenChange);
    Components.revokeInstance(this.id);
    var i = managers.indexOf(this);
    if (i >= 0) managers.splice(i, 1);
    return this;
  };
  SearchManager.prototype.data = function (source, attrs) {
    var model = new ResultsModel(this, source || 'results', attrs);
    this._results.push(model);
    // A results model made after the search finished gets the finished results, as in Splunk.
    if (this._done && this._lastTable) {
      var table = this._lastTable;
      model._timer = track(function () { model._deliver(table); });
    }
    return model;
  };

  SearchManager.prototype._abort = function () {
    this._gen++;
    this._steps.forEach(untrack);
    this._steps = [];
  };

  // Coalesces token and settings changes made in the same tick into one dispatch.
  SearchManager.prototype._schedule = function (force) {
    var self = this;
    if (force) this._force = true;
    if (this._timer) return;
    this._timer = track(function () {
      self._timer = null;
      var f = self._force;
      self._force = false;
      self._dispatch(f);
    });
  };

  SearchManager.prototype._resolve = function () {
    var self = this, missing = [];
    function lookup(name) { return tokenState.values[name]; }
    function r(key) {
      var v = self.settings.get(key);
      if (v == null) return v;
      v = String(v);
      if (!self.options.tokens && !hasOwn.call(tokenSafeStrings, v)) {
        if (HAS_TOKEN_RE.test(v) && !self._warnedLiteral) {
          warn('search "' + self.id + '" has $tokens$ in ' + key + ' but was created without { tokens: true } ' +
            'or mvc.tokenSafe(); Splunk sends them literally, and so does the mock');
          self._warnedLiteral = true;
        }
        return v;
      }
      var x = resolveTemplate(v, lookup);
      missing = missing.concat(x.missing);
      return x.value;
    }
    var out = { search: r('search'), earliest_time: r('earliest_time'), latest_time: r('latest_time') };
    out.missing = unique(missing);
    return out;
  };

  SearchManager.prototype._dispatch = function (force) {
    var r = this._resolve();
    if (r.missing.length) {
      var key = r.missing.join(',');
      if (this._warnedMissing !== key) {
        warn('search "' + this.id + '" is waiting for undefined token(s) ' +
          r.missing.map(function (n) { return '$' + n + '$'; }).join(', ') +
          '; Splunk does not dispatch until every token is set');
        this._warnedMissing = key;
      }
      return;
    }
    this._warnedMissing = null;
    var runKey = JSON.stringify([r.search, r.earliest_time, r.latest_time]);
    if (!force && runKey === this._lastKey) return;
    this._lastKey = runKey;
    this._run(r);
  };

  SearchManager.prototype._run = function (r) {
    var self = this, c = cfg();
    this._abort();
    var gen = this._gen;
    var sid = 'mock_' + this.id + '_' + (++sidSeq);
    var query = r.search == null ? '' : r.search;
    var fx = findFixture(c.searches, query, 'search');
    var entry = fx ? fx.entry : {};
    var mode = entry.error ? 'error' : (entry.failed ? 'failed' : 'done');
    var table = mode === 'done' ? tableFrom(entry, 'search fixture #' + (fx ? fx.index : '-')) : { fields: [], rows: [] };
    if (!fx) warn('no search fixture matches search "' + this.id + '", returning 0 rows. Query: ' + query);
    var n = table.rows.length;
    var earliestIso = entry.earliestIso || c.earliestIso || DEFAULT_EARLIEST_ISO;
    var latestIso = entry.latestIso || c.latestIso || DEFAULT_LATEST_ISO;
    var record = {
      id: this.id, sid: sid, search: query, earliest_time: r.earliest_time, latest_time: r.latest_time,
      fixture: fx ? fx.index : -1, rows: n, status: 'running'
    };
    MOCK.searches.push(record);
    this._done = false;

    function props(state, extra) {
      return {
        sid: sid, name: sid,
        content: assign({
          sid: sid, dispatchState: state, isDone: state === 'DONE', isFailed: state === 'FAILED',
          doneProgress: 0, resultCount: 0, eventCount: 0,
          earliestTime: earliestIso, latestTime: latestIso, search: query
        }, extra)
      };
    }
    var steps = [
      function () { self.trigger('search:start', props('RUNNING', {})); },
      function () { self.trigger('search:progress', props('RUNNING', { doneProgress: 0.5, resultCount: n, eventCount: n })); },
      function () {
        if (mode === 'error' || mode === 'failed') {
          var text = String(entry.error || entry.failed);
          var err = { message: text, status: entry.status || 400, data: { messages: [{ type: entry.type || 'ERROR', text: text }] } };
          record.status = mode;
          if (mode === 'error') self.trigger('search:error', text, err);
          else self.trigger('search:failed', props('FAILED', { doneProgress: 1, messages: err.data.messages }));
          self._results.forEach(function (m) { m.trigger('error', text, err); });
          return;
        }
        record.status = 'done';
        self._done = true;
        self._lastTable = table;
        self.trigger('search:done', props('DONE', { doneProgress: 1, resultCount: n, eventCount: n }));
        self._results.forEach(function (m) {
          self._steps.push(track(function () { if (gen === self._gen) m._deliver(table); }));
        });
      }
    ];
    var delay = +entry.delayMs || 0;
    (function next(i) {
      if (i >= steps.length) return;
      self._steps.push(track(function () {
        if (gen !== self._gen) return;
        steps[i]();
        next(i + 1);
      }, i === 2 ? delay : 0));
    })(0);
  };

  function ResultsModel(manager, source, attrs) {
    this.manager = manager;
    this.source = source;
    this.attributes = assign({ count: 100, offset: 0, output_mode: 'json_rows' }, attrs);
    this._data = null;
    this._table = null;
  }
  mixin(ResultsModel.prototype);
  ResultsModel.prototype.data = function () { return this._data; };
  ResultsModel.prototype.hasData = function () {
    return !!this._table && this._table.rows.length > 0;
  };
  ResultsModel.prototype.get = function (k) { return this.attributes[k]; };
  ResultsModel.prototype.set = function (key, val) {
    var attrs = {};
    if (typeof key === 'object') attrs = key; else attrs[key] = val;
    assign(this.attributes, attrs);
    // Paging or a new output mode re-reads the finished results, as Splunk refetches.
    var self = this;
    if (this._table) { untrack(this._timer); this._timer = track(function () { self._deliver(self._table); }); }
    return this;
  };
  ResultsModel.prototype.destroy = function () {
    var list = this.manager._results, i = list.indexOf(this);
    if (i >= 0) list.splice(i, 1);
    this.off();
  };
  ResultsModel.prototype._deliver = function (table) {
    this._table = table;
    this._data = formatTable(table, this.attributes, 100);
    // Splunk fires nodata, not data, when a search returns no rows.
    if (table.rows.length) this.trigger('data', this, this._data);
    else this.trigger('nodata', this);
  };

  // ------------------------------------------------------------------ KV store

  function newKey() {
    var hex = Math.floor(Date.now() / 1000).toString(16);
    while (hex.length < 24) hex += Math.floor(Math.random() * 16).toString(16);
    return hex.slice(0, 24);
  }

  function seedStore(seed) {
    var store = {};
    Object.keys(seed || {}).forEach(function (coll) {
      store[coll] = (isArray(seed[coll]) ? seed[coll] : []).map(function (rec) {
        var r = assign({}, clone(rec));
        r._key = r._key != null ? String(r._key) : newKey();
        if (r._user == null) r._user = 'nobody';
        return r;
      });
    });
    return store;
  }

  var kvFallback = null;
  function kvRead() {
    var raw = null;
    try { raw = global.localStorage.getItem(KV_STORAGE_KEY); } catch (e) {
      if (!kvFallback) kvFallback = seedStore(cfg().kvSeed);
      return kvFallback;
    }
    if (raw != null) {
      try {
        var parsed = JSON.parse(raw);
        if (isPlainObject(parsed)) return parsed;
      } catch (e) { /* fall through */ }
      warn('ignoring unreadable KV data in localStorage["' + KV_STORAGE_KEY + '"]; re-seeding');
    }
    var store = seedStore(cfg().kvSeed);
    kvWrite(store);
    return store;
  }
  function kvWrite(store) {
    try { global.localStorage.setItem(KV_STORAGE_KEY, JSON.stringify(store)); } catch (e) { kvFallback = store; }
  }
  function kvFailing() { return MOCK.kvFail != null ? !!MOCK.kvFail : !!cfg().kvFail; }

  function kvEq(a, b) {
    if (isArray(a) && !isArray(b)) return a.some(function (x) { return sameValue(x, b); });
    return sameValue(a, b);
  }
  // A subset of the KV store query language: equality, $and, $or and the common comparisons.
  function kvMatch(rec, q) {
    if (!isPlainObject(q)) return true;
    return Object.keys(q).every(function (k) {
      var cond = q[k];
      if (k === '$and') return (cond || []).every(function (c) { return kvMatch(rec, c); });
      if (k === '$or') return (cond || []).some(function (c) { return kvMatch(rec, c); });
      var v = rec[k];
      if (isPlainObject(cond) && Object.keys(cond).some(function (op) { return op.charAt(0) === '$'; })) {
        return Object.keys(cond).every(function (op) {
          var x = cond[op];
          switch (op) {
            case '$ne': return !kvEq(v, x);
            case '$gt': return v > x;
            case '$gte': return v >= x;
            case '$lt': return v < x;
            case '$lte': return v <= x;
            case '$in': return (x || []).some(function (y) { return kvEq(v, y); });
            case '$nin': return !(x || []).some(function (y) { return kvEq(v, y); });
            case '$regex': return new RegExp(x).test(String(v));
            default:
              warn('KV query operator ' + op + ' is not imitated; treating it as no match');
              return false;
          }
        });
      }
      return kvEq(v, cond);
    });
  }
  function kvSelect(list, query) {
    var q = query.query, out = list.slice();
    if (q != null && q !== '') {
      if (typeof q === 'string') {
        try { q = JSON.parse(q); } catch (e) { return { bad: 'Invalid query: ' + e.message }; }
      }
      out = out.filter(function (r) { return kvMatch(r, q); });
    }
    if (query.sort) {
      var keys = String(query.sort).split(',').map(function (s) {
        var p = s.split(':');
        return { f: p[0].trim(), dir: p[1] && +p[1] < 0 ? -1 : 1 };
      });
      out.sort(function (a, b) {
        for (var i = 0; i < keys.length; i++) {
          var x = a[keys[i].f], y = b[keys[i].f];
          if (x === y) continue;
          if (x == null) return -keys[i].dir;
          if (y == null) return keys[i].dir;
          return (x < y ? -1 : 1) * keys[i].dir;
        }
        return 0;
      });
    }
    var skip = +query.skip || 0, limit = +query.limit || 0;
    out = out.slice(skip, limit > 0 ? skip + limit : undefined);
    if (query.fields) {
      var inc = [], exc = [];
      String(query.fields).split(',').forEach(function (s) {
        var p = s.split(':'), f = p[0].trim();
        if (!f) return;
        if (p[1] != null && +p[1] === 0) exc.push(f); else inc.push(f);
      });
      out = out.map(function (r) {
        var o = {};
        if (inc.length) {
          inc.concat(exc.indexOf('_key') < 0 ? ['_key'] : []).forEach(function (f) { if (hasOwn.call(r, f)) o[f] = r[f]; });
        } else {
          o = assign({}, r);
          exc.forEach(function (f) { delete o[f]; });
        }
        return o;
      });
    }
    return { list: out };
  }

  function kvRoute(method, segs, query, body, hasBody, headers) {
    if (kvFailing()) return fail(503, 'KV Store is disabled');
    if (segs[2] !== 'data' || !segs[3]) return null; // collection config etc.: generic handling
    var coll = segs[3], key = segs.slice(4).join('/');
    var store = kvRead();
    var list = store[coll] || [];
    function needJson(kind) {
      if (!hasBody) {
        warn('KV ' + method + ' storage/collections/data/' + coll + (key ? '/' + key : '') + ' has no JSON body. ' +
          'Send it with service.request(path, "POST", null, null, JSON.stringify(record), ' +
          '{ "Content-Type": "application/json" }, cb); splunkd rejects form-encoded KV writes');
        return fail(400, 'JSON in the request is invalid.');
      }
      if (body === INVALID_JSON) return fail(400, 'JSON in the request is invalid.');
      if (kind === 'array' ? !isArray(body) : !isPlainObject(body)) {
        return fail(400, kind === 'array' ? 'Batch save requires a JSON array of documents.' : 'The document must be a JSON object.');
      }
      var ct = '';
      Object.keys(headers || {}).forEach(function (h) { if (h.toLowerCase() === 'content-type') ct = String(headers[h]); });
      if (!/application\/json/i.test(ct)) warn('KV ' + method + ' to ' + coll + ' without "Content-Type: application/json"');
      return null;
    }
    function save() { store[coll] = list; kvWrite(store); }
    function indexOfKey(k) {
      for (var i = 0; i < list.length; i++) if (String(list[i]._key) === k) return i;
      return -1;
    }
    function prepare(rec, k) { return assign({}, clone(rec), { _key: k, _user: 'nobody' }); }

    if (key === 'batch_save') {
      if (method !== 'POST') return fail(405, 'Method not allowed. Use POST for batch_save.');
      var bad = needJson('array');
      if (bad) return bad;
      var keys = body.map(function (rec) {
        if (!isPlainObject(rec)) return null;
        var k = rec._key != null ? String(rec._key) : newKey();
        var i = indexOfKey(k);
        if (i >= 0) list[i] = prepare(rec, k); else list.push(prepare(rec, k));
        return k;
      });
      save();
      return ok(keys.filter(function (k) { return k != null; }));
    }
    if (!key) {
      if (method === 'GET') {
        var sel = kvSelect(list, query);
        return sel.bad ? fail(400, sel.bad) : ok(sel.list);
      }
      if (method === 'POST') {
        var badPost = needJson('object');
        if (badPost) return badPost;
        var nk = body._key != null ? String(body._key) : newKey();
        if (indexOfKey(nk) >= 0) return fail(409, 'A document with the same key and user already exists.');
        list.push(prepare(body, nk));
        save();
        return ok({ _key: nk }, 201);
      }
      if (method === 'DELETE') {
        var gone = kvSelect(list, { query: query.query });
        if (gone.bad) return fail(400, gone.bad);
        list = list.filter(function (r) { return gone.list.indexOf(r) < 0; });
        save();
        return ok(null);
      }
      return fail(405, 'Method not allowed.');
    }
    var idx = indexOfKey(key);
    if (method === 'GET') return idx < 0 ? fail(404, 'Could not find object.') : ok(list[idx]);
    if (method === 'POST') {
      if (idx < 0) return fail(404, 'Could not find object.');
      var badPut = needJson('object');
      if (badPut) return badPut;
      list[idx] = prepare(body, key);
      save();
      return ok({ _key: key });
    }
    if (method === 'DELETE') {
      if (idx < 0) return fail(404, 'Could not find object.');
      list.splice(idx, 1);
      save();
      return ok(null);
    }
    return fail(405, 'Method not allowed.');
  }

  // ------------------------------------------------------------------ REST service

  var INVALID_JSON = {};

  function ok(data, status) { return { status: status || 200, data: data }; }
  function fail(status, text, type) { return { status: status, error: String(text), type: type || 'ERROR' }; }

  function parseQueryString(qs, into) {
    qs.split('&').forEach(function (part) {
      if (!part) return;
      var i = part.indexOf('='), k = i < 0 ? part : part.slice(0, i), v = i < 0 ? '' : part.slice(i + 1);
      try { into[decodeURIComponent(k.replace(/\+/g, ' '))] = decodeURIComponent(v.replace(/\+/g, ' ')); } catch (e) { into[k] = v; }
    });
    return into;
  }

  // 'servicesNS/nobody/app/storage/collections/data/x?a=1' -> segs [storage, collections, data, x].
  function normalizePath(p) {
    p = String(p == null ? '' : p);
    var query = {}, q = p.indexOf('?');
    if (q >= 0) { parseQueryString(p.slice(q + 1), query); p = p.slice(0, q); }
    p = p.replace(/^\/+/, '').replace(/^servicesNS\/[^\/]+\/[^\/]+\//, '').replace(/^services\//, '').replace(/\/+$/, '');
    var segs = p ? p.split('/').map(function (s) { try { return decodeURIComponent(s); } catch (e) { return s; } }) : [];
    return { path: segs.join('/'), segs: segs, query: query };
  }

  function respond(cb, res, dataOnly) {
    var payload = res.error != null
      ? { status: res.status, data: { messages: [{ type: res.type || 'ERROR', text: res.error }] }, response: { statusCode: res.status, headers: {} } }
      : { status: res.status, data: clone(res.data), response: { statusCode: res.status, headers: {} } };
    var timer = track(function () {
      if (!isFn(cb)) return;
      if (res.error != null) cb(payload);
      else cb(null, dataOnly ? payload.data : payload);
    });
    return { abort: function () { untrack(timer); } };
  }

  function Service(opts) {
    opts = opts || {};
    this.owner = opts.owner || 'nobody';
    this.app = opts.app || appName();
    this.sharing = opts.sharing;
  }
  Service.prototype.get = function (path, params, cb) {
    if (isFn(params)) { cb = params; params = null; }
    return this.request(path, 'GET', params, null, null, null, cb);
  };
  Service.prototype.post = function (path, params, cb) {
    if (isFn(params)) { cb = params; params = null; }
    return this.request(path, 'POST', null, params, null, { 'Content-Type': 'application/x-www-form-urlencoded' }, cb);
  };
  Service.prototype.del = function (path, params, cb) {
    if (isFn(params)) { cb = params; params = null; }
    return this.request(path, 'DELETE', params, null, null, null, cb);
  };
  Service.prototype.request = function (path, method, query, post, body, headers, cb) {
    method = String(method || 'GET').toUpperCase();
    var np = normalizePath(path);
    var q = assign({}, np.query, query);
    var hasBody = body != null && body !== '';
    var parsed = null;
    if (hasBody) {
      if (typeof body === 'string') {
        try { parsed = JSON.parse(body); } catch (e) { parsed = INVALID_JSON; }
      } else {
        warn(method + ' ' + np.path + ': body is not a string; splunkjs sends it as given, so pass JSON.stringify(...)');
        parsed = body;
      }
    }
    var hasPost = isPlainObject(post) && Object.keys(post).length > 0;
    var call = {
      method: method, path: np.path, query: q,
      body: hasBody ? (parsed === INVALID_JSON ? body : clone(parsed)) : (hasPost ? clone(post) : null),
      headers: assign({}, headers), time: Date.now()
    };
    MOCK.calls.push(call);
    var res = route(method, np, q, post, parsed, hasBody, headers || {});
    call.status = res.status;
    return respond(cb, res, false);
  };
  Service.prototype.oneshotSearch = function (query, params, cb) {
    if (isFn(params)) { cb = params; params = null; }
    params = assign({}, params);
    var q = String(query == null ? '' : query);
    var call = {
      method: 'POST', path: 'search/jobs', query: {}, oneshot: true,
      body: assign({}, params, { search: q, exec_mode: 'oneshot' }), headers: {}, time: Date.now()
    };
    MOCK.calls.push(call);
    if (!/^\s*(search\b|\||`)/.test(q)) {
      warn('oneshotSearch query does not start with "search" or "|"; splunkd rejects such a query ' +
        '(Unknown search command). Query: ' + q);
    }
    var fx = findFixture(cfg().oneshot, q, 'oneshot');
    var res;
    if (!fx) {
      warn('no oneshot fixture matches, returning 0 results. Query: ' + q);
      res = ok(formatTable({ fields: [], rows: [] }, assign({ output_mode: 'json' }, params), 100));
    } else if (fx.entry.error) {
      res = fail(fx.entry.status || 400, fx.entry.error, fx.entry.type);
    } else {
      res = ok(formatTable(tableFrom(fx.entry, 'oneshot fixture #' + fx.index), assign({ output_mode: 'json' }, params), 100));
    }
    call.status = res.status;
    return respond(cb, res, true);
  };

  function route(method, np, query, post, body, hasBody, headers) {
    var req = { method: method, path: np.path, query: query, post: post, body: body === INVALID_JSON ? null : body };
    var rest = cfg().rest;
    if (isArray(rest)) {
      for (var i = 0; i < rest.length; i++) {
        var e = rest[i];
        if (!e || (e.method && String(e.method).toUpperCase() !== method)) continue;
        var hit = findFixture([e], np.path, 'rest');
        if (!hit) continue;
        if (e.error != null) return fail(e.status || 500, e.error, e.type);
        return ok(isFn(e.data) ? e.data(clone(req)) : e.data, e.status || 200);
      }
    }
    if (np.segs[0] === 'storage' && np.segs[1] === 'collections') {
      var kv = kvRoute(method, np.segs, query, body, hasBody, headers);
      if (kv) return kv;
    }
    if (np.path === 'authentication/current-context' && method === 'GET') {
      var c = cfg();
      return ok({
        entry: [{
          name: 'context',
          content: { username: c.user || 'alice', realname: c.realname || 'Alice Admin', roles: c.roles || ['admin'] }
        }]
      });
    }
    warn('unhandled ' + method + ' ' + np.path + ' (returning 200 { entry: [] })');
    return ok({ entry: [] });
  }

  // ------------------------------------------------------------------ splunkjs/mvc

  function appName() {
    var m = /\/([^\/]+)\/appserver\/static\/?$/.exec(String(harness().static || ''));
    return cfg().app || (m ? m[1] : 'hypershield_adm');
  }

  var mvcModule = null;
  function buildMvc() {
    if (mvcModule) return mvcModule;
    initTokens();
    mvcModule = {
      Components: Components,
      tokenSafe: function (s) { if (typeof s === 'string') tokenSafeStrings[s] = true; return s; },
      tokenEscape: function (s) { return String(s).replace(/\$/g, '$$$$'); },
      createService: function (opts) { return new Service(opts); }
    };
    return mvcModule;
  }

  // ------------------------------------------------------------------ AMD loader

  var BUILTINS = {
    'splunkjs/mvc': buildMvc,
    'splunkjs/mvc/searchmanager': function () { return SearchManager; }
  };
  var READY_PLUGINS = { 'splunkjs/mvc/simplexml/ready!': 1, 'splunkjs/ready!': 1 };
  var URL_ID_RE = /^\/|:|\?|\.js$/;                 // require.js: such ids are plain URLs
  var APP_ID_RE = /^\.\.\/app\/([^\/]+)\/(.+)$/;     // ../app/<app>/<path>
  var STATIC_URL_RE = /^(?:\/[a-z]{2}-[A-Z]{2})?\/static\/(?:@[^\/]+\/)?app\/([^\/]+)\/(.+)$/;

  var mods = {};
  var anonQueue = [];
  var openJobs = 0;
  var notedAppIds = {};

  function getMod(id) {
    return mods[id] || (mods[id] = { id: id, state: 'new', waiters: [], requiredBy: [], waitingOn: {} });
  }

  function staticBaseFor(app) {
    var base = String(harness().static || cfg().staticBase || '').replace(/\/+$/, '');
    if (!base) return '/static/app/' + app;
    var m = /^(.*\/)([^\/]+)(\/appserver\/static)$/.exec(base);
    return m && m[2] !== app ? m[1] + app + m[3] : base;
  }

  // require.config({ paths }): module id prefix -> absolute path. Relative path values (which require.js
  // resolves against baseUrl) are not imitated and are reported.
  var pathsCfg = {};
  function configure(c) {
    var paths = c && c.paths;
    if (!paths || typeof paths !== 'object') return;
    Object.keys(paths).forEach(function (k) {
      var v = String(paths[k]);
      if (!/^\/|^[\w+.-]+:/.test(v)) { warn('require.config paths["' + k + '"] = "' + v + '" is relative to baseUrl, which the mock does not imitate'); return; }
      pathsCfg[k] = v.replace(/\/+$/, '');
    });
  }
  function pathFor(id) {
    var best = null;
    Object.keys(pathsCfg).forEach(function (k) {
      if ((id === k || id.indexOf(k + '/') === 0) && (!best || k.length > best.length)) best = k;
    });
    return best ? pathsCfg[best] + id.slice(best.length) : null;
  }

  // Maps a module id (or URL id) to the URL the harness serves it from. ext defaults to '.js'.
  function urlFor(id, ext) {
    var m;
    if (URL_ID_RE.test(id)) {
      m = STATIC_URL_RE.exec(id);
      return m ? staticBaseFor(m[1]) + '/' + m[2] : id;
    }
    var mapped = pathFor(id);
    if (mapped) {
      mapped += ext == null ? '.js' : ext;
      m = STATIC_URL_RE.exec(mapped);
      return m ? staticBaseFor(m[1]) + '/' + m[2] : mapped;
    }
    m = APP_ID_RE.exec(id);
    if (m) return staticBaseFor(m[1]) + '/' + m[2] + (ext == null ? '.js' : ext);
    return null;
  }

  // Port of require.js 2.3 trimDots.
  function trimDots(ary) {
    for (var i = 0; i < ary.length; i++) {
      var part = ary[i];
      if (part === '.') { ary.splice(i, 1); i -= 1; }
      else if (part === '..') {
        if (i === 0 || (i === 1 && ary[2] === '..') || ary[i - 1] === '..') continue;
        if (i > 0) { ary.splice(i - 1, 2); i -= 2; }
      }
    }
    return ary;
  }
  function relativeTo(parent, name) {
    var base = parent.split('/');
    base.pop();
    return trimDots(base.concat(name.split('/'))).join('/');
  }

  function normalize(name, parent) {
    name = String(name);
    if (URL_ID_RE.test(name) || name.charAt(0) !== '.') return name;
    if (!parent || URL_ID_RE.test(parent)) return trimDots(name.split('/')).join('/');
    if (APP_ID_RE.test(name) && !cfg().amdStrict) {
      // The harness resolves '../app/<app>/x' from the app root wherever it appears. Stock
      // require.js resolves a leading '../' against the requiring module instead.
      var strict = relativeTo(parent, name);
      if (strict !== name && !notedAppIds[name]) {
        notedAppIds[name] = 1;
        warn('"' + name + '" (a dependency of "' + parent + '") was resolved from the app root. ' +
          'Stock require.js resolves a leading "../" against the requiring module, giving "' + strict +
          '", which is not a file in the app. A module-relative id such as "./' + name.split('/').pop() +
          '" works in both. Set amdStrict: true in the fixtures to resolve ids exactly as require.js does.');
      }
      return trimDots(name.split('/')).join('/');
    }
    return relativeTo(parent, name);
  }

  function amdError(type, msg, ids, cause) {
    var e = new Error(LOG + ' ' + msg);
    e.requireType = type;
    e.requireModules = ids;
    if (cause) e.originalError = cause;
    return e;
  }

  function finishMod(m, value) {
    if (m.state === 'ready' || m.state === 'failed') return;
    m.state = 'ready';
    m.value = value;
    var w = m.waiters;
    m.waiters = [];
    w.forEach(function (cb) { cb(null, value); });
  }
  function failMod(m, err) {
    if (m.state === 'ready' || m.state === 'failed') return;
    m.state = 'failed';
    m.error = err;
    var w = m.waiters;
    m.waiters = [];
    w.forEach(function (cb) { cb(err); });
  }

  function need(id, requester, cb) {
    var m = getMod(id);
    if (requester && m.requiredBy.indexOf(requester) < 0) m.requiredBy.push(requester);
    if (m.state === 'ready') return cb(null, m.value);
    if (m.state === 'failed') return cb(m.error);
    m.waiters.push(cb);
    if (m.state === 'new') startLoad(m);
    return undefined;
  }

  function onDomReady(fn) {
    if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', function () { fn(); });
    else track(fn);
  }

  function startLoad(m) {
    var id = m.id;
    if (m.defined) { runDefine(m); return; }            // named define() seen before anyone required it
    if (hasOwn.call(BUILTINS, id)) {
      try { finishMod(m, BUILTINS[id]()); } catch (e) { logError('built-in "' + id + '" failed: ' + e.stack); failMod(m, e); }
      return;
    }
    if (hasOwn.call(READY_PLUGINS, id)) {
      m.state = 'loading';
      m.url = '(DOM ready)';
      onDomReady(function () { finishMod(m, undefined); });
      return;
    }
    var url = id.indexOf('!') >= 0 ? null : urlFor(id);
    if (!url) {
      var why = id.indexOf('!') >= 0
        ? 'loader plugin "' + id.split('!')[0] + '!" is not imitated by the mock'
        : 'unknown module "' + id + '". The mock provides ' + Object.keys(BUILTINS).concat(Object.keys(READY_PLUGINS)).join(', ') +
          ', and app files as "../app/<app>/<file>"';
      var e = amdError('notfound', why + ' (required by ' + m.requiredBy.join(', ') + ')', [id]);
      e.logged = true;
      logError(why + ' (required by ' + m.requiredBy.join(', ') + ')');
      failMod(m, e);
      return;
    }
    m.url = url;
    m.state = 'loading';
    var s = doc.createElement('script');
    s.src = url;
    s.async = true;
    s.charset = 'utf-8';
    s.setAttribute('data-amd-id', id);
    s.onload = function () { scriptLoaded(m); };
    s.onerror = function () {
      var msg = 'module "' + id + '" could not be loaded from ' + url +
        ' (missing file, HTTP error or network failure). Required by: ' + m.requiredBy.join(', ');
      logError(msg);
      var err = amdError('scripterror', msg, [id]);
      err.logged = true;
      failMod(m, err);
    };
    (doc.head || doc.documentElement).appendChild(s);
  }

  function scriptLoaded(m) {
    if (m.state === 'loading' && anonQueue.length) {
      var d = anonQueue.shift();
      registerDefine(m.id, d.deps, d.factory);
    }
    if (m.state === 'loading') {
      warn('script ' + m.url + ' loaded but did not call define() for "' + m.id + '"; its value is undefined');
      finishMod(m, undefined);
    }
  }

  function cjsModule(m) {
    if (!m.cjs) m.cjs = { id: m.id, uri: m.url, exports: {}, config: function () { return {}; } };
    return m.cjs;
  }

  // Is `target` reachable from `from` through modules that are still waiting on dependencies?
  function reaches(from, target, seen) {
    if (from === target) return true;
    seen = seen || {};
    if (seen[from]) return false;
    seen[from] = 1;
    var m = mods[from];
    if (!m || m.state !== 'defining') return false;
    return Object.keys(m.waitingOn).some(function (d) { return reaches(d, target, seen); });
  }

  function registerDefine(id, deps, factory) {
    var m = getMod(id);
    if (m.defined) { warn('define() called again for "' + id + '"; the second definition is ignored'); return; }
    m.defined = true;
    m.deps = deps || [];
    m.factory = factory;
    if (m.state !== 'new') runDefine(m);               // required already: resolve now
  }

  function runDefine(m) {
    var deps = m.deps, values = new Array(deps.length), left = deps.length, dead = false;
    m.state = 'defining';
    if (!left) { execFactory(m, values); return; }
    function done() { if (--left === 0 && !dead) execFactory(m, values); }
    deps.forEach(function (d, i) {
      if (d === 'require') { values[i] = makeRequire(m.id); done(); return; }
      if (d === 'exports') { values[i] = cjsModule(m).exports; done(); return; }
      if (d === 'module') { values[i] = cjsModule(m); done(); return; }
      var depId = normalize(d, m.id);
      if (reaches(depId, m.id)) {
        logError('circular dependency between "' + m.id + '" and "' + depId + '"; "' + m.id +
          '" receives undefined for it, as with require.js');
        var dm = mods[depId];
        values[i] = dm && dm.cjs ? dm.cjs.exports : undefined;
        done();
        return;
      }
      m.waitingOn[depId] = 1;
      need(depId, m.id, function (err, val) {
        if (dead) return;
        if (err) {
          dead = true;
          var chained = amdError(err.requireType || 'dependency', 'module "' + m.id + '" failed because its dependency "' +
            depId + '" failed: ' + String(err.message).replace(LOG + ' ', ''), [m.id].concat(err.requireModules || []), err);
          chained.logged = !!err.logged;               // the root cause was already reported
          failMod(m, chained);
          return;
        }
        delete m.waitingOn[depId];
        values[i] = val;
        done();
      });
    });
  }

  function execFactory(m, values) {
    var v;
    if (isFn(m.factory)) {
      try {
        v = m.factory.apply(global, values);
      } catch (e) {
        logError('module "' + m.id + '" threw while being defined (' + (m.url || 'inline define') + '): ' + (e && e.stack || e));
        var err = amdError('define', 'module "' + m.id + '" threw: ' + (e && e.message), [m.id], e);
        err.logged = true;
        failMod(m, err);
        rethrowLater(e);
        return;
      }
      if (v === undefined && m.cjs) v = m.cjs.exports;
    } else {
      v = m.factory;
    }
    finishMod(m, v);
  }

  function describePending(ids, seen) {
    var lines = [];
    seen = seen || {};
    ids.forEach(function (id) {
      var m = mods[id];
      if (!m || m.state === 'ready' || m.state === 'failed' || seen[id]) return;
      seen[id] = 1;
      if (m.state === 'loading') lines.push('"' + id + '" is loading ' + m.url);
      else if (m.state === 'defining') {
        var w = Object.keys(m.waitingOn);
        lines.push('"' + id + '" waits for ' + w.map(function (x) { return '"' + x + '"'; }).join(', '));
        lines = lines.concat(describePending(w, seen).map(function (l) { return '  ' + l; }));
      } else lines.push('"' + id + '" is ' + m.state);
    });
    return lines;
  }

  function requireImpl(parent, deps, callback, errback) {
    if (typeof deps === 'string') {
      var id = normalize(deps, parent);
      if (id === 'require') return makeRequire(parent);
      var m = mods[id];
      if (hasOwn.call(BUILTINS, id) && (!m || m.state === 'new')) { m = getMod(id); startLoad(m); }
      if (m && m.state === 'ready') return m.value;
      throw new Error('Module name "' + id + '" has not been loaded yet for context: _. Use require([])');
    }
    if (!isArray(deps)) {
      if (isPlainObject(deps)) return isArray(callback) ? requireImpl(parent, callback, errback, arguments[4]) : undefined;
      throw new Error(LOG + ' require() expects an array of module ids');
    }
    var label = parent ? 'require() in "' + parent + '"' : 'require([' + deps.join(', ') + '])';
    var values = new Array(deps.length), left = deps.length, done = false;
    var ids = [];
    openJobs++;
    function finish() {
      done = true;
      openJobs--;
      if (isFn(callback)) track(function () { callback.apply(global, values); });
    }
    function failed(err) {
      done = true;
      openJobs--;
      if (isFn(errback)) { track(function () { errback(err); }); return; }
      if (!err.logged) console.error(err.message);
      rethrowLater(err);                                // require.js's default onError throws
    }
    track(function () {
      if (!left) { finish(); return; }
      deps.forEach(function (d, i) {
        if (done) return;
        if (d === 'require') { values[i] = makeRequire(parent); if (--left === 0) finish(); return; }
        var depId = normalize(d, parent);
        ids.push(depId);
        need(depId, label, function (err, v) {
          if (done) return;
          if (err) { failed(err); return; }
          values[i] = v;
          if (--left === 0) finish();
        });
      });
    });
    setTimeout(function () {
      if (done) return;
      logError(label + ' is still waiting after ' + (REQUIRE_WATCHDOG_MS / 1000) + ' s:\n  ' + describePending(ids).join('\n  '));
    }, REQUIRE_WATCHDOG_MS);
    return makeRequire(parent);
  }

  function toUrl(nameWithExt, parent) {
    var segs = String(nameWithExt).split('/'), last = segs[segs.length - 1], ext = '';
    var dot = last.lastIndexOf('.');
    if (dot > 0 && last !== '..') { ext = last.slice(dot); segs[segs.length - 1] = last.slice(0, dot); }
    var id = normalize(segs.join('/'), parent);
    if (URL_ID_RE.test(id)) return urlFor(id + ext);
    return urlFor(id, ext) || ('/static/js/' + id + ext);
  }

  function makeRequire(parent) {
    var r = function (deps, cb, eb) { return requireImpl(parent || null, deps, cb, eb); };
    r.config = function (c) { configure(c); return r; };
    r.toUrl = function (s) { return toUrl(s, parent || null); };
    r.specified = function (id) { var m = mods[normalize(id, parent)]; return !!m && m.state !== 'new'; };
    r.defined = function (id) { var m = mods[normalize(id, parent)]; return !!m && m.state === 'ready'; };
    r.undef = function () {};
    return r;
  }

  function define(id, deps, factory) {
    if (typeof id !== 'string') { factory = deps; deps = id; id = null; }
    if (!isArray(deps)) { factory = deps; deps = null; }
    if (!deps && isFn(factory)) {
      deps = [];
      if (factory.length) {                               // CommonJS sugar: scan for require('...')
        factory.toString()
          .replace(/\/\*[\s\S]*?\*\/|([^:"'=]|^)\/\/.*$/mg, function (m, p) { return p || ''; })
          .replace(/[^.]\s*require\s*\(\s*["']([^'"\s]+)["']\s*\)/g, function (m, dep) { deps.push(dep); return m; });
        deps = (factory.length === 1 ? ['require'] : ['require', 'exports', 'module']).concat(deps);
      }
    }
    if (id) { registerDefine(id, deps, factory); return; }
    var cs = doc.currentScript;
    var target = cs && cs.getAttribute && cs.getAttribute('data-amd-id');
    if (target) { registerDefine(target, deps, factory); return; }
    if (cs) {
      logError('anonymous define() in ' + (cs.src || 'an inline script') + ', which was not loaded by require(). ' +
        'Load AMD modules with require([...]), not a <script> tag; this define() is ignored (require.js: Mismatched anonymous define()).');
      return;
    }
    anonQueue.push({ deps: deps, factory: factory });   // no currentScript: bound at the next script load
  }
  define.amd = { jQuery: true };

  var globalRequire = makeRequire(null);
  global.require = global.requirejs = globalRequire;
  global.define = define;

  // ------------------------------------------------------------------ test helpers

  var MOCK = global.__HS_MOCK__ = assign(global.__HS_MOCK__ || {}, {
    calls: [],
    searches: [],
    setToken: function (name, value) { initTokens().defaultModel.set(name, value); return value; },
    getToken: function (name) { return initTokens().values[name]; },
    tokens: function () { return assign({}, initTokens().values); },
    kvDump: function (collection) {
      var store = clone(kvRead());
      return collection == null ? store : (store[collection] || []);
    },
    kvReset: function (seed) {
      var store = seedStore(seed !== undefined ? seed : cfg().kvSeed);
      kvFallback = null;
      kvWrite(store);
      return clone(store);
    },
    rerunSearches: function (id) {
      managers.forEach(function (m) { if (id == null || m.id === id) m.startSearch(); });
    },
    pending: function () { return Object.keys(liveTimers).length + openJobs; },
    isIdle: function () { return MOCK.pending() === 0; },
    modules: function () {
      var out = {};
      Object.keys(mods).forEach(function (k) { out[k] = { state: mods[k].state, url: mods[k].url }; });
      return out;
    }
  });
  if (!('kvFail' in MOCK)) MOCK.kvFail = undefined;
})(window);
