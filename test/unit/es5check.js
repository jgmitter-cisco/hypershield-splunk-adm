// Parses the dashboard scripts with acorn at ecmaVersion 5. Splunk Web serves them as they are, with no build step,
// so they are kept to ES5. Uses the acorn copy inside Node, so it needs --expose-internals:
//   node --expose-internals test/unit/es5check.js            the four scripts in hypershield_adm/appserver/static
//   node --expose-internals test/unit/es5check.js <file>...
'use strict';
var acorn = require('internal/deps/acorn/acorn/dist/acorn');
var fs = require('fs');
var path = require('path');
var files = process.argv.slice(2);
if (!files.length) {
  var dir = path.resolve(__dirname, '..', '..', 'hypershield_adm', 'appserver', 'static');
  files = fs.readdirSync(dir).filter(function (f) { return /\.js$/.test(f); }).sort().map(function (f) { return path.join(dir, f); });
}
var failed = 0;
files.forEach(function (f) {
  try {
    acorn.parse(fs.readFileSync(f, 'utf8'), { ecmaVersion: 5, sourceType: 'script' });
    console.log('ES5 OK    ' + path.basename(f));
  } catch (e) {
    failed++;
    console.log('ES5 FAIL  ' + path.basename(f) + ': ' + e.message);
  }
});
process.exit(failed ? 1 : 0);
