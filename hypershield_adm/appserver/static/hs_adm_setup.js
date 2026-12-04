// Hypershield ADM setup: writes hs_adm.conf [settings], the policy log macro and the secrets in storage/passwords.
require([
  'splunkjs/mvc',
  'splunkjs/mvc/simplexml/ready!'
], function (mvc) {
  'use strict';

  var APP = 'hypershield_adm', REALM = 'hypershield_adm';
  var service = mvc.createService({ owner: 'nobody', app: APP });
  var SECRETS = ['netbox_token', 'hs_client_secret', 'hs_password'];

  var root = document.getElementById('hs-setup');
  root.innerHTML = [
    '<fieldset><legend>DPU policy logs</legend>',
    row('syslog_index', 'Syslog index', 'text', 'hypershield'),
    '<div class="hint">Index where the Smart Switch DPU syslog lands. Used to show the matched policy and hops seen only in policy logs.</div>',
    '</fieldset>',

    '<fieldset><legend>Hypershield network object groups</legend>',
    '<div class="row"><label for="nog_source">Source</label><select id="nog_source">',
    '<option value="none">None (map shows NetBox names and IPs)</option>',
    '<option value="api">Hypershield public REST API</option>',
    '<option value="csv">CSV export on this Splunk server</option></select></div>',
    '<div class="src" data-src="api">',
    row('hs_api_url', 'REST API base URL', 'text', 'https://hypershield.example.com'),
    '<div class="hint">The public API host; the app calls /api/hs/v1/network-object-groups.</div>',
    row('hs_namespaces', 'Namespaces', 'text', 'blank = all, or hypershield,team-a'),
    row('hs_token_url', 'OIDC token URL', 'text', 'https://idp.example.com/realms/hypershield/protocol/openid-connect/token'),
    '<div class="row"><label for="hs_grant_type">Grant type</label><select id="hs_grant_type">',
    '<option value="client_credentials">Client credentials (service account)</option>',
    '<option value="password">Password (read only user)</option></select></div>',
    row('hs_client_id', 'Client ID', 'text', ''),
    row('hs_client_secret', 'Client secret', 'password', ''),
    row('hs_scope', 'Scope', 'text', 'openid'),
    row('hs_username', 'Username (password grant)', 'text', ''),
    row('hs_password', 'Password (password grant)', 'password', ''),
    '<div class="hint">The identity needs read access to network object groups in Hypershield RBAC.</div>',
    '</div>',
    '<div class="src" data-src="csv">',
    row('nog_csv_path', 'CSV path', 'text', '/opt/hypershield_adm/nogs.csv'),
    '<div class="hint">Columns nog,vrf,cidr. hs-goflow2/export_nogs.sh writes this file from the follower cluster with kubectl.</div>',
    '</div>',
    '</fieldset>',

    '<fieldset><legend>NetBox</legend>',
    row('netbox_url', 'NetBox URL', 'text', 'https://netbox.example.com (blank to skip)'),
    row('netbox_token', 'API token (read only)', 'password', ''),
    '</fieldset>',

    '<fieldset><legend>Refresh and overrides</legend>',
    row('refresh_interval_minutes', 'Refresh every (minutes)', 'text', '60'),
    '<div class="row"><label for="verify_tls">Verify TLS certificates</label><select id="verify_tls">',
    '<option value="1">Yes</option><option value="0">No (lab only)</option></select></div>',
    '<div class="row"><label for="app_map">Application and tier overrides</label>',
    '<textarea id="app_map" placeholder="Example: billing-api,billing,app (one nog,app,tier per line)"></textarea></div>',
    '<div class="hint">Optional. Without it the app reads NOG names as &lt;app&gt;-&lt;tier&gt;. Tiers: users, lb, app, db-lb, db, shared, internet.</div>',
    '</fieldset>',

    '<div class="actions"><button class="primary" id="save">Save</button>',
    '<button id="refresh">Save and refresh now</button><span class="msg" id="msg"></span></div>'
  ].join('');

  function row(id, label, type, ph) {
    return '<div class="row"><label for="' + id + '">' + label + '</label><input type="' + type + '" id="' + id +
      '" placeholder="' + ph + '" autocomplete="off"></div>';
  }
  function $(id) { return document.getElementById(id); }
  function msg(text, ok) { var m = $('msg'); m.textContent = text; m.className = 'msg ' + (ok ? 'ok' : 'err'); }
  function showSource() {
    Array.prototype.forEach.call(root.querySelectorAll('.src'), function (d) {
      d.classList.toggle('on', d.getAttribute('data-src') === $('nog_source').value);
    });
  }
  $('nog_source').addEventListener('change', showSource);

  var FIELDS = ['nog_source', 'hs_api_url', 'hs_namespaces', 'hs_token_url', 'hs_grant_type', 'hs_client_id', 'hs_scope',
    'hs_username', 'nog_csv_path', 'netbox_url', 'refresh_interval_minutes', 'verify_tls', 'app_map'];

  function get(path, params, cb) {
    params.output_mode = 'json';
    service.get(path, params, function (err, resp) { cb(err, resp && resp.data); });
  }
  function post(path, params, cb) {
    params.output_mode = 'json';
    service.post(path, params, function (err, resp) { cb(err, resp && resp.data); });
  }
  function errText(err) {
    var d = err && err.data, m = d && d.messages && d.messages[0];
    return m ? m.text : (err && err.status ? 'HTTP ' + err.status : String(err));
  }

  // Load current values.
  get('configs/conf-hs_adm/settings', {}, function (err, data) {
    if (err) { msg('Could not read settings: ' + errText(err), false); return; }
    var c = data.entry[0].content;
    FIELDS.forEach(function (f) {
      var v = c[f] == null ? '' : String(c[f]);
      $(f).value = f === 'app_map' ? v.split(';').join('\n') : v;
    });
    showSource();
  });
  get('configs/conf-macros/hs_adm_policy_logs', {}, function (err, data) {
    if (err) return;
    var m = /index=(\S+)/.exec(data.entry[0].content.definition || '');
    $('syslog_index').value = m ? m[1].replace(/"/g, '') : '';
  });
  get('storage/passwords', { search: 'realm=' + REALM, count: 0 }, function (err, data) {
    if (err || !data) return;
    data.entry.forEach(function (e) {
      if (e.content.realm === REALM && SECRETS.indexOf(e.content.username) >= 0) {
        $(e.content.username).placeholder = 'stored (leave blank to keep)';
      }
    });
  });

  function saveSecret(name, value, cb) {
    if (!value) return cb();
    var path = 'storage/passwords/' + encodeURIComponent(REALM + ':' + name + ':');
    post(path, { password: value }, function (err) {
      if (!err) return cb();
      post('storage/passwords', { name: name, password: value, realm: REALM }, function (err2) {
        cb(err2 ? name + ': ' + errText(err2) : null);
      });
    });
  }

  function save(refresh) {
    msg('Saving...', true);
    var params = {};
    FIELDS.forEach(function (f) {
      params[f] = f === 'app_map' ? $(f).value.split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean).join(';') : $(f).value.trim();
    });
    if (refresh) params.refresh_requested = String(Math.floor(Date.now() / 1000));
    post('configs/conf-hs_adm/settings', params, function (err) {
      if (err) { msg('Save failed: ' + errText(err), false); return; }
      var idx = $('syslog_index').value.trim() || 'hypershield';
      post('configs/conf-macros/hs_adm_policy_logs', { definition: 'index=' + idx + ' "[FWPOLICY]"' }, function (err2) {
        if (err2) { msg('Saved settings, but the policy log macro failed: ' + errText(err2), false); return; }
        var pending = SECRETS.slice(), failed = [];
        (function next() {
          if (!pending.length) {
            if (failed.length) { msg('Saved, but secrets failed: ' + failed.join('; '), false); return; }
            // Mark the app configured so Splunk stops sending users to the setup notice. POST apps/local/<app>
            // writes local/app.conf and updates Splunk's app list at once. It rejects output_mode, so no post() here.
            service.post('apps/local/' + APP, { configured: '1' }, function (errC) {
              if (errC) { msg('Saved, but could not mark the app configured: ' + errText(errC), false); return; }
              SECRETS.forEach(function (s) { if ($(s).value) { $(s).value = ''; $(s).placeholder = 'stored (leave blank to keep)'; } });
              if (refresh) { msg('Saved. Waiting for the refresh to run (up to a minute)...', true); waitForRefresh(params.refresh_requested, 0); }
              else msg('Saved.', true);
            });
            return;
          }
          var n = pending.shift();
          saveSecret(n, $(n).value, function (e) { if (e) failed.push(e); next(); });
        })();
      });
    });
  }
  // Poll the refresh log until the run triggered by this save shows up, then report it next to the buttons.
  function waitForRefresh(since, tries) {
    if (tries > 18) { msg('No refresh result after 3 minutes. Check that the hs_adm_refresh.py input is enabled.', false); return; }
    var q = 'search index=hypershield_adm sourcetype=hs:adm:refresh earliest=' + since + ' | head 1 | table status stage message nogs netbox_names';
    service.oneshotSearch(q, { output_mode: 'json' }, function (err, res) {
      var r = !err && res && res.results && res.results[0];
      if (!r) { setTimeout(function () { waitForRefresh(since, tries + 1); }, 10000); return; }
      if (r.status === 'ok') {
        msg('Refresh OK: ' + (r.nogs || 0) + ' NOGs, ' + (r.netbox_names || 0) + ' NetBox names. Open ADM Map.', true);
      } else {
        msg('Refresh failed at ' + (r.stage || '?') + ': ' + (r.message || 'see the refresh log below'), false);
      }
    });
  }
  $('save').addEventListener('click', function () { save(false); });
  $('refresh').addEventListener('click', function () { save(true); });
});
