// Hypershield ADM PDF report: the map and the policy of one application in one PDF file, written in the browser.
// Splunk's Export PDF renders dashboards on the server without their JavaScript, so it cannot draw ADM Map.
// A small PDF 1.4 writer: US Letter landscape pages, the standard Helvetica, Helvetica-Bold and Courier fonts in
// WinAnsi encoding (characters outside it print as "?"), text, lines, rectangles and JPEG images.
// Pure functions only (no DOM), so the Node tests load the same file the dashboard runs.
(function (root, factory) {
  if (typeof define === 'function' && define.amd) {
    define([], factory);
  } else if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HsAdmPdf = factory();
  }
}(this, function () {
  'use strict';

  var PAGE_W = 792, PAGE_H = 612, MARGIN = 36;   // US Letter landscape, half-inch margins, in points
  var INK = '#1f2328', MUTED = '#59636e', LINE = '#d0d7de', HEAD_BG = '#eef1f4', ZEBRA = '#f6f8fa';
  var LEVEL = { error: '#cf222e', warning: '#9a6700', info: '#0969da', ok: '#1a7f37' };

  // Glyph widths in 1/1000 em for character codes 32 to 126, from the Adobe core font metrics.
  var HELV = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
    1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
    667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
    333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
    556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
  var HELV_BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
    975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
    667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
    333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
    611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];
  // WinAnsi codes above 126 that the report uses: [Helvetica, Helvetica-Bold]. Other Latin-1 letters use 556 and 611.
  var EXTRA = { 128: [556, 556], 133: [1000, 1000], 145: [222, 278], 146: [222, 278], 147: [333, 500], 148: [333, 500],
    149: [350, 350], 150: [556, 556], 151: [1000, 1000], 153: [1000, 1000], 160: [278, 278], 176: [400, 400],
    183: [278, 278], 215: [584, 584] };
  // Unicode characters that WinAnsi holds at codes 128 to 159.
  var UNI = { 0x20AC: 128, 0x201A: 130, 0x0192: 131, 0x201E: 132, 0x2026: 133, 0x2020: 134, 0x2021: 135, 0x02C6: 136,
    0x2030: 137, 0x0160: 138, 0x2039: 139, 0x0152: 140, 0x017D: 142, 0x2018: 145, 0x2019: 146, 0x201C: 147,
    0x201D: 148, 0x2022: 149, 0x2013: 150, 0x2014: 151, 0x02DC: 152, 0x2122: 153, 0x0161: 154, 0x203A: 155,
    0x0153: 156, 0x017E: 158, 0x0178: 159 };

  // ---------- text ----------

  // One character per WinAnsi code: control characters become spaces, anything WinAnsi cannot hold becomes "?",
  // and a surrogate pair (an emoji) becomes one "?".
  function clean(s) {
    return String(s == null ? '' : s)
      .replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '?')
      .replace(/[\u0000-\u001F\u007F]/g, ' ')
      .replace(/[^\u0020-\u007E\u00A0-\u00FF]/g, function (c) { return UNI[c.charCodeAt(0)] ? c : '?'; });
  }
  function code(c) {
    var n = c.charCodeAt(0);
    return n < 256 ? n : (UNI[n] || 63);
  }
  function glyphWidth(n, font) {
    if (font === 'mono') return 600;
    var bold = font === 'bold';
    if (n >= 32 && n <= 126) return (bold ? HELV_BOLD : HELV)[n - 32];
    var e = EXTRA[n];
    if (e) return e[bold ? 1 : 0];
    return bold ? 611 : 556;
  }
  // Width in points of a cleaned string.
  function measure(s, font, size) {
    var w = 0;
    for (var i = 0; i < s.length; i++) w += glyphWidth(code(s.charAt(i)), font);
    return w * size / 1000;
  }
  // How many characters of s fit in max points, at least one.
  function fitCount(s, font, size, max) {
    var w = 0, i = 0;
    while (i < s.length) {
      var g = glyphWidth(code(s.charAt(i)), font) * size / 1000;
      if (w + g > max) break;
      w += g;
      i++;
    }
    return Math.max(1, i);
  }
  // Lines of text no wider than max points. Breaks at spaces; a word that is too long breaks after - . / : , or _
  // when one is near the end of what fits, otherwise anywhere. Newlines start new lines. A comma, semicolon or full
  // stop at the end of a line may hang into the margin, so that it never starts the next line.
  function wrap(text, font, size, max) {
    var out = [];
    function fits(s) { return measure(s.replace(/[,;.]$/, ''), font, size) <= max; }
    String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n').forEach(function (raw) {
      var line = '';
      clean(raw).split(/ +/).forEach(function (word) {
        if (!word) return;
        var cand = line ? line + ' ' + word : word;
        if (fits(cand)) { line = cand; return; }
        if (line) out.push(line);
        line = '';
        while (!fits(word)) {
          var n = fitCount(word, font, size, max), cut = n;
          for (var i = n - 1; i > n / 2; i--) {
            if ('-./:,_'.indexOf(word.charAt(i - 1)) >= 0) { cut = i; break; }
          }
          out.push(word.slice(0, cut));
          word = word.slice(cut);
        }
        line = word;
      });
      out.push(line);
    });
    return out;
  }

  // ---------- PDF objects ----------

  function num(n) {
    var s = (Math.round(n * 100) / 100).toFixed(2);
    return s.replace(/\.?0+$/, '') || '0';
  }
  function rgb(hex) {
    var m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || '#000000');
    return [1, 2, 3].map(function (i) { return num(parseInt(m[i], 16) / 255); }).join(' ');
  }
  // A PDF literal string of a cleaned string, in WinAnsi, with every byte above 126 as an octal escape.
  function pdfString(s) {
    var out = '';
    for (var i = 0; i < s.length; i++) {
      var n = code(s.charAt(i));
      if (n === 40 || n === 41 || n === 92) out += '\\' + String.fromCharCode(n);
      else if (n < 32 || n > 126) out += '\\' + ('00' + n.toString(8)).slice(-3);
      else out += String.fromCharCode(n);
    }
    return out;
  }
  // A string for the Info dictionary, which uses PDFDocEncoding: the same as WinAnsi for ASCII and Latin-1.
  function infoString(s) { return pdfString(clean(s).replace(/[^\u0020-\u007E\u00A0-\u00FF]/g, '?')); }

  function Doc(opts) {
    opts = opts || {};
    this.width = opts.width || PAGE_W;
    this.height = opts.height || PAGE_H;
    this.title = opts.title || '';
    this.producer = opts.producer || '';
    this.date = opts.date || new Date();
    this.pages = [];
    this.images = [];
    this.page = null;
  }
  Doc.prototype.addPage = function () {
    this.page = { ops: [] };
    this.pages.push(this.page);
    return this.pages.length - 1;
  };
  Doc.prototype.setPage = function (i) { this.page = this.pages[i]; };
  // x and y are from the top left of the page; y is the text baseline.
  Doc.prototype.text = function (x, y, s, o) {
    o = o || {};
    var f = o.font === 'bold' ? 'F2' : o.font === 'mono' ? 'F3' : 'F1';
    this.page.ops.push('BT /' + f + ' ' + num(o.size || 9) + ' Tf ' + rgb(o.color || INK) + ' rg ' + num(x) + ' ' +
      num(this.height - y) + ' Td (' + pdfString(clean(s)) + ') Tj ET');
  };
  // y is the top edge.
  Doc.prototype.rect = function (x, y, w, h, o) {
    o = o || {};
    var box = num(x) + ' ' + num(this.height - y - h) + ' ' + num(w) + ' ' + num(h) + ' re';
    if (o.fill) this.page.ops.push(rgb(o.fill) + ' rg ' + box + ' f');
    if (o.stroke) this.page.ops.push(num(o.width || 0.5) + ' w ' + rgb(o.stroke) + ' RG ' + box + ' S');
  };
  Doc.prototype.line = function (x1, y1, x2, y2, o) {
    o = o || {};
    this.page.ops.push(num(o.width || 0.5) + ' w ' + rgb(o.color || INK) + ' RG ' +
      (o.dash ? '[' + o.dash.map(num).join(' ') + '] 0 d ' : '') +
      num(x1) + ' ' + num(this.height - y1) + ' m ' + num(x2) + ' ' + num(this.height - y2) + ' l S' + (o.dash ? ' [] 0 d' : ''));
  };
  // img: { jpeg: bytes of a baseline RGB JPEG, w, h } in pixels; drawn into the box at x, y (top left), w by h points.
  Doc.prototype.image = function (img, x, y, w, h) {
    var k = this.images.indexOf(img);
    if (k < 0) { this.images.push(img); k = this.images.length - 1; }
    this.page.ops.push('q ' + num(w) + ' 0 0 ' + num(h) + ' ' + num(x) + ' ' + num(this.height - y - h) + ' cm /Im' + (k + 1) + ' Do Q');
  };
  // The finished file as bytes.
  Doc.prototype.output = function () {
    var chunks = [], size = 0, offsets = [];
    function put(part) { chunks.push(part); size += part.length; }
    function obj(n, body) { offsets[n] = size; put(n + ' 0 obj\n' + body + '\nendobj\n'); }
    function stream(n, dict, data) {
      offsets[n] = size;
      put(n + ' 0 obj\n<< ' + dict + ' /Length ' + data.length + ' >>\nstream\n');
      put(data);
      put('\nendstream\nendobj\n');
    }
    var d = this.date;
    function two(x) { return (x < 10 ? '0' : '') + x; }
    var stamp = 'D:' + d.getUTCFullYear() + two(d.getUTCMonth() + 1) + two(d.getUTCDate()) + two(d.getUTCHours()) +
      two(d.getUTCMinutes()) + two(d.getUTCSeconds()) + 'Z';

    var nImg = this.images.length, firstImg = 7, firstPage = firstImg + nImg, self = this;
    var kids = this.pages.map(function (p, i) { return (firstPage + 2 * i) + ' 0 R'; });
    var xobjects = this.images.map(function (img, i) { return '/Im' + (i + 1) + ' ' + (firstImg + i) + ' 0 R'; }).join(' ');
    var resources = '<< /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >>' + (nImg ? ' /XObject << ' + xobjects + ' >>' : '') + ' >>';

    put('%PDF-1.4\n%\u00E2\u00E3\u00CF\u00D3\n');
    obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
    obj(2, '<< /Type /Pages /Kids [' + kids.join(' ') + '] /Count ' + this.pages.length + ' >>');
    obj(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    obj(4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    obj(5, '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>');
    obj(6, '<< /Title (' + infoString(this.title) + ') /Producer (' + infoString(this.producer) + ') /CreationDate (' + stamp + ') >>');
    this.images.forEach(function (img, i) {
      stream(firstImg + i, '/Type /XObject /Subtype /Image /Width ' + img.w + ' /Height ' + img.h +
        ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode', img.jpeg);
    });
    this.pages.forEach(function (p, i) {
      var n = firstPage + 2 * i;
      obj(n, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + self.width + ' ' + self.height + '] /Resources ' + resources +
        ' /Contents ' + (n + 1) + ' 0 R >>');
      stream(n + 1, '', p.ops.join('\n'));
    });
    var count = firstPage + 2 * this.pages.length;
    var xref = size, lines = ['xref', '0 ' + count, '0000000000 65535 f '];
    for (var n = 1; n < count; n++) lines.push(('000000000' + offsets[n]).slice(-10) + ' 00000 n ');
    put(lines.join('\n') + '\ntrailer\n<< /Size ' + count + ' /Root 1 0 R /Info 6 0 R >>\nstartxref\n' + xref + '\n%%EOF\n');

    var bytes = new Uint8Array(size), at = 0;
    chunks.forEach(function (part) {
      if (typeof part === 'string') {
        for (var i = 0; i < part.length; i++) bytes[at++] = part.charCodeAt(i) & 255;
      } else {
        bytes.set(part, at);
        at += part.length;
      }
    });
    return bytes;
  };

  // ---------- the report ----------

  // m: { title, subtitle, footer, producer, date,
  //      map: { jpeg, w, h } or null, mapNote,
  //      policy: null, or { name, info: [text], notes: [text], checks: [{ level, label, rule, text }],
  //        rules: [{ n, on, action, consumers: [text], providers: [text], ports, evidence: [text], check: { text, level } }],
  //        nogs: { rows: [{ name, namespace, vrf, hosts: [text], usedBy }], notes: [text] }, yaml },
  //      policyNote }
  function report(m) {
    var doc = new Doc({ title: m.title, producer: m.producer, date: m.date });
    var L = MARGIN, R = PAGE_W - MARGIN, W = R - L, TOP = MARGIN, BOTTOM = PAGE_H - MARGIN - 12;
    var y = TOP, contents = [];

    function newPage() { doc.addPage(); y = TOP; }
    function baseline(top, lh, size) { return top + (lh + size * 0.7) / 2; }
    // Wrapped text at the current position; o: font, size, color, x, w, lh.
    function para(text, o) {
      o = o || {};
      var size = o.size || 8.5, lh = o.lh || size * 1.35, x = o.x || L, w = o.w || (R - x);
      wrap(text, o.font || 'regular', size, w).forEach(function (line) {
        if (y + lh > BOTTOM) newPage();
        doc.text(x, baseline(y, lh, size), line, { font: o.font, size: size, color: o.color });
        y += lh;
      });
    }
    function heading(text, gapBefore) {
      if (y > TOP) y += gapBefore == null ? 12 : gapBefore;
      if (y + 40 > BOTTOM) newPage();
      contents.push({ title: text, page: doc.pages.length, level: 2 });
      doc.text(L, baseline(y, 16, 11), text, { font: 'bold', size: 11 });
      y += 16;
      doc.line(L, y, R, y, { color: LINE, width: 0.6 });
      y += 5;
    }

    // A table that continues on the next page with its header row repeated. cols: [{ title, w }].
    // rows: [{ cells: [{ lines: [text], font, color, span }], fill, color }].
    function table(cols, rows) {
      var size = 7.5, lh = 9.4, pad = 3;
      function head() {
        var h = lh + 2 * pad;
        doc.rect(L, y, W, h, { fill: HEAD_BG });
        var x = L;
        cols.forEach(function (c) {
          doc.text(x + pad, baseline(y + pad, lh, size), c.title, { font: 'bold', size: size, color: INK });
          x += c.w;
        });
        y += h;
      }
      function layout(row) {
        var k = 0, cells = [];
        row.cells.forEach(function (c) {
          var span = c.span || 1, w = 0;
          for (var j = 0; j < span; j++) w += cols[k + j].w;
          var lines = [];
          (c.lines || ['']).forEach(function (t) { lines = lines.concat(wrap(t, c.font || 'regular', size, w - 2 * pad)); });
          cells.push({ x: L + cols.slice(0, k).reduce(function (a, cc) { return a + cc.w; }, 0), lines: lines, font: c.font,
            color: c.color || row.color });
          k += span;
        });
        return cells;
      }
      function paint(cells, from, count, fill) {
        var h = count * lh + 2 * pad;
        if (fill) doc.rect(L, y, W, h, { fill: fill });
        cells.forEach(function (c) {
          c.lines.slice(from, from + count).forEach(function (line, i) {
            doc.text(c.x + pad, baseline(y + pad + i * lh, lh, size), line, { font: c.font, size: size, color: c.color });
          });
        });
        doc.line(L, y + h, R, y + h, { color: LINE, width: 0.4 });
        y += h;
      }
      if (y + 3 * (lh + 2 * pad) > BOTTOM) newPage();
      head();
      var perPage = Math.floor((BOTTOM - TOP - (lh + 2 * pad) - 2 * pad) / lh);
      rows.forEach(function (row, r) {
        var cells = layout(row), n = Math.max.apply(null, cells.map(function (c) { return c.lines.length; }).concat([1]));
        var fill = row.fill || (r % 2 ? ZEBRA : null);
        if (y + n * lh + 2 * pad > BOTTOM && n <= perPage) { newPage(); head(); }
        // A row taller than a page continues on the next one.
        for (var from = 0; from < n;) {
          var fits = Math.floor((BOTTOM - y - 2 * pad) / lh);
          if (fits < 1) { newPage(); head(); continue; }
          var count = Math.min(fits, n - from);
          paint(cells, from, count, fill);
          from += count;
          if (from < n) { newPage(); head(); }
        }
      });
    }

    function legend(top) {
      var x = L, size = 7.5;
      [['box', '#1b4f72', '#3a9bd9', 'NOG'], ['box', '#2d3b48', '#8fa3b5', 'NetBox name'], ['box', '#5a3a12', '#f0a33a', 'Unmapped IP'],
        ['line', '#3fb950', null, 'Permit'], ['line', '#3fb950', [3, 2], 'Policy log only'], ['line', '#f05a5a', null, 'Deny or dropped'],
        ['line', '#7d8792', [2.5, 2], 'No policy log']].forEach(function (e) {
        if (e[0] === 'box') doc.rect(x, top + 2, 12, 8, { fill: e[1], stroke: e[2], width: 0.8 });
        else doc.line(x, top + 6, x + 16, top + 6, { color: e[1], width: 1.8, dash: e[2] });
        doc.text(x + 19, top + 8.5, e[3], { size: size, color: MUTED });
        x += 19 + measure(clean(e[3]), 'regular', size) + 14;
      });
    }

    // Page 1: the map.
    newPage();
    doc.text(L, baseline(y, 20, 15), m.title, { font: 'bold', size: 15 });
    y += 22;
    para(m.subtitle, { size: 8.5, color: MUTED });
    y += 6;
    var legendH = 14;
    if (m.map && m.map.jpeg) {
      var maxH = BOTTOM - y - legendH - 8, s = Math.min(W / m.map.w, maxH / m.map.h);
      var iw = m.map.w * s, ih = m.map.h * s;
      doc.image(m.map, L + (W - iw) / 2, y, iw, ih);
      y += ih + 8;
    } else {
      para(m.mapNote || 'The map has no dependencies in this time range.', { color: MUTED });
      y += 8;
    }
    legend(y);
    y += legendH;
    if (m.policyNote) {
      y += 6;
      para(m.policyNote, { color: MUTED });
    }
    var contentsY = y + 14;

    // The policy: summary, checks, rules, proposed NOGs, and the request body as an appendix.
    var p = m.policy;
    if (p) {
      newPage();
      contents.push({ title: 'Policy ' + p.name, page: doc.pages.length, level: 1 });
      doc.text(L, baseline(y, 18, 13), 'Policy ' + p.name, { font: 'bold', size: 13 });
      y += 20;
      (p.info || []).forEach(function (t) { para(t, { color: MUTED }); });
      (p.notes || []).forEach(function (t) { y += 2; para(t, { color: LEVEL.error }); });

      heading('Checks');
      if (!p.checks.length) para('No findings.');
      p.checks.forEach(function (c) {
        var size = 8, lh = 10.8, lw = 46;
        var lines = wrap((c.rule ? c.rule + ': ' : '') + c.text, 'regular', size, W - lw);
        if (y + Math.min(lines.length, 3) * lh > BOTTOM) newPage();
        doc.text(L, baseline(y, lh, size), c.label, { font: 'bold', size: size, color: LEVEL[c.level] || INK });
        lines.forEach(function (line) {
          if (y + lh > BOTTOM) newPage();
          doc.text(L + lw, baseline(y, lh, size), line, { size: size });
          y += lh;
        });
        y += 1.5;
      });

      heading('Rules');
      para('Hypershield evaluates the rules in this order. Off rules stay in the draft but are not in the file. ' +
        'The last row is the Hypershield default, which is not written to the file.', { color: MUTED, size: 8 });
      y += 4;
      var ruleRows = p.rules.map(function (r) {
        var color = r.on ? INK : '#8c959f';
        return {
          color: color, cells: [
            { lines: [String(r.n)] },
            { lines: [r.on ? 'On' : 'Off'] },
            { lines: [r.action], font: 'bold', color: r.on ? (r.action === 'Deny' ? LEVEL.error : LEVEL.ok) : color },
            { lines: r.consumers },
            { lines: r.providers },
            { lines: [r.ports] },
            { lines: r.evidence },
            { lines: [r.check.text], color: r.on ? (LEVEL[r.check.level] || INK) : color }
          ]
        };
      });
      ruleRows.push({ color: MUTED, fill: '#eaeef2', cells: [
        { lines: [''] }, { lines: [''] }, { lines: ['Deny'], font: 'bold', color: LEVEL.error }, { lines: ['Any'] }, { lines: ['Any'] },
        { lines: ['All traffic'] },
        { lines: ['Catch-all: the Hypershield default. Traffic that matches no rule is denied. Not written to the file.'], span: 2 }
      ] });
      table([{ title: '#', w: 24 }, { title: 'On', w: 24 }, { title: 'Action', w: 40 }, { title: 'Consumer', w: 128 },
        { title: 'Provider', w: 128 }, { title: 'Protocols and ports', w: 158 }, { title: 'Evidence', w: 136 }, { title: 'Checks', w: 82 }], ruleRows);

      heading('Proposed network object groups');
      var nogs = p.nogs || { rows: [], notes: [] };
      if (nogs.rows.length) {
        para('These hosts are in no NOG, so the rules reference new groups. Create them in Hypershield before the policy: ' +
          'the API needs a referenced NOG to exist in the policy\'s namespace first.', { color: MUTED, size: 8 });
        y += 4;
        table([{ title: 'Name', w: 170 }, { title: 'Namespace', w: 90 }, { title: 'VRF', w: 80 }, { title: 'Hosts', w: 300 },
          { title: 'Used by rules', w: 80 }], nogs.rows.map(function (g) {
          return { cells: [{ lines: [g.name], font: 'bold' }, { lines: [g.namespace] }, { lines: [g.vrf] }, { lines: g.hosts }, { lines: [g.usedBy] }] };
        }));
      } else {
        para('None. Every rule references an existing NOG.');
      }
      (nogs.notes || []).forEach(function (t) { y += 3; para(t, { color: MUTED, size: 8 }); });

      if (p.yaml) {
        newPage();
        heading('Appendix: request body for POST /api/hs/v1/policies');
        para('The API takes JSON; this YAML holds the same content, as the Policy tab downloads it.', { color: MUTED, size: 8 });
        y += 4;
        // Courier is 0.6 em wide, so a line holds a fixed number of characters. Longer lines continue indented.
        var perLine = Math.floor(W / (0.6 * 7));
        p.yaml.replace(/\n$/, '').split('\n').forEach(function (raw) {
          var line = clean(raw), indent = /^ */.exec(line)[0].slice(0, perLine / 2), first = true;
          while (first || line.length) {
            var room = first ? perLine : perLine - indent.length - 2;
            if (y + 8.6 > BOTTOM) newPage();
            doc.text(L, baseline(y, 8.6, 7), (first ? '' : indent + '  ') + line.slice(0, room), { font: 'mono', size: 7, color: INK });
            line = line.slice(room);
            first = false;
            y += 8.6;
          }
        });
      }
    }

    // Contents on page 1, now that the page numbers are known, if there is room under the map.
    if (contents.length && contentsY + 16 + contents.length * 11 <= BOTTOM) {
      doc.setPage(0);
      doc.text(L, baseline(contentsY, 14, 9.5), 'In this report', { font: 'bold', size: 9.5 });
      var cy = contentsY + 16;
      contents.forEach(function (c) {
        var label = 'page ' + c.page;
        doc.text(L + (c.level === 2 ? 14 : 0), baseline(cy, 11, 8.5), c.title, { size: 8.5, font: c.level === 1 ? 'bold' : null });
        doc.text(L + 330 - measure(label, 'regular', 8.5), baseline(cy, 11, 8.5), label, { size: 8.5, color: MUTED });
        cy += 11;
      });
    }

    // Footers, now that the page count is known.
    var total = doc.pages.length;
    doc.pages.forEach(function (pg, i) {
      doc.setPage(i);
      var fy = PAGE_H - MARGIN + 4;
      doc.line(L, fy, R, fy, { color: LINE, width: 0.4 });
      doc.text(L, fy + 10, m.footer || '', { size: 7, color: MUTED });
      var label = 'Page ' + (i + 1) + ' of ' + total;
      doc.text(R - measure(label, 'regular', 7), fy + 10, label, { size: 7, color: MUTED });
    });
    return doc.output();
  }

  return {
    PAGE_W: PAGE_W,
    PAGE_H: PAGE_H,
    Doc: Doc,
    report: report,
    clean: clean,
    measure: measure,
    wrap: wrap,
    pdfString: pdfString
  };
}));
