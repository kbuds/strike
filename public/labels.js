'use strict';
/*
 * Strike label renderer.
 * One layout, two back ends: <canvas> (screen preview + PNG) and jsPDF (vector PDF).
 * All layout math is in inches.
 */
(function (global) {
  const YELLOW = '#FFD400';

  // ---------- settings ----------
  const PRESETS = [
    { id: '2x1', label: '2 × 1 in', w: 2, h: 1 },
    { id: '2.25x1.25', label: '2.25 × 1.25 in (Zebra)', w: 2.25, h: 1.25 },
    { id: '3x1', label: '3 × 1 in', w: 3, h: 1 },
    { id: '3x2', label: '3 × 2 in', w: 3, h: 2 },
    { id: '4x2', label: '4 × 2 in', w: 4, h: 2 },
    { id: '4x3', label: '4 × 3 in', w: 4, h: 3 },
    { id: '4x6', label: '4 × 6 in (shipping)', w: 4, h: 6 },
    { id: '1x1', label: '1 × 1 in', w: 1, h: 1 },
    { id: '1.5x1.5', label: '1.5 × 1.5 in', w: 1.5, h: 1.5 },
    { id: '2x2', label: '2 × 2 in', w: 2, h: 2 },
  ];
  const DEFAULTS = {
    w: 2, h: 1, unit: 'in', color: true,
    dpi: 300, pdfMode: 'roll', paper: 'letter', margin: 0.4, gap: 0.125, cut: true,
  };
  const PAPER = { letter: [8.5, 11], a4: [8.27, 11.69] };
  const MIN = 0.5, MAX = 11;
  const clampSize = (v) => Math.min(MAX, Math.max(MIN, Number(v) || MIN));

  // ---------- QR ----------
  const ALNUM = /^[0-9A-Z $%*+\-./:]*$/;
  function qrMatrix(text) {
    // Uppercase URLs fit QR "alphanumeric" mode: fewer, bigger modules = easier scans on small labels.
    // Domains and our /t/ route are case-insensitive, so this is safe.
    const up = text.toUpperCase();
    const q = qrcode(0, 'M');
    if (ALNUM.test(up)) q.addData(up, 'Alphanumeric'); else q.addData(text, 'Byte');
    q.make();
    const n = q.getModuleCount();
    return { n, dark: (r, c) => q.isDark(r, c) };
  }
  /** outer = white space already around the box; we pad inside it so the quiet zone is >= 4 modules. */
  function drawQR(r, text, x, y, size, outer = 0) {
    const { n, dark } = qrMatrix(text);
    let mod = size / n;
    const pad = Math.max(0, 4 - outer / mod);
    if (pad > 0) { mod = size / (n + 2 * pad); const inset = (size - mod * n) / 2; x += inset; y += inset; size = mod * n; }
    if (r.dpi) { // snap modules to whole device pixels so thermal printers get crisp edges
      const px = Math.max(1, Math.floor((size * r.dpi) / n));
      mod = px / r.dpi;
      x += (size - mod * n) / 2; y += (size - mod * n) / 2;
    }
    for (let row = 0; row < n; row++) {
      let run = -1;
      for (let col = 0; col <= n; col++) {
        const d = col < n && dark(row, col);
        if (d && run < 0) run = col;
        if (!d && run >= 0) { r.rect(x + run * mod, y + row * mod, (col - run) * mod, mod, '#000'); run = -1; }
      }
    }
  }

  // ---------- text helpers ----------
  function fit(r, str, size, maxW) {
    const w = r.measure(str, size);
    return w > maxW ? size * (maxW / w) : size;
  }
  function ellipsize(r, str, size, maxW) {
    if (r.measure(str, size) <= maxW) return str;
    let s = str;
    while (s.length > 1 && r.measure(s + '…', size) > maxW) s = s.slice(0, -1);
    return s.trimEnd() + '…';
  }
  function wrap(r, str, size, maxW, maxLines) {
    const words = str.split(/\s+/).filter(Boolean), lines = [];
    let cur = '';
    for (let i = 0; i < words.length; i++) {
      const next = cur ? cur + ' ' + words[i] : words[i];
      if (r.measure(next, size) <= maxW || !cur) { cur = next; continue; }
      lines.push(cur); cur = words[i];
      if (lines.length === maxLines - 1) { cur = words.slice(i).join(' '); break; }
    }
    if (cur) lines.push(cur);
    return lines.slice(0, maxLines).map((l, i, a) => (i === a.length - 1 ? ellipsize(r, l, size, maxW) : l));
  }

  /** Greedy word wrap at one size. Returns null if a word or the line count won't fit. */
  function wrapExact(r, words, size, maxW, maxLines) {
    const lines = []; let cur = '';
    for (const w of words) {
      if (r.measure(w, size) > maxW) return null;
      const next = cur ? cur + ' ' + w : w;
      if (r.measure(next, size) <= maxW) { cur = next; continue; }
      lines.push(cur); cur = w;
      if (lines.length >= maxLines) return null;
    }
    if (cur) lines.push(cur);
    return lines.length <= maxLines ? lines : null;
  }
  /**
   * Shrink-to-fit text. Tries each pass in order ({ lines, from, to } sizes), stepping the size down,
   * and returns the first layout where every word fits. Only at the very smallest size does it ellipsize.
   * maxH (optional) caps lines × line height.
   */
  function fitText(r, str, passes, maxW, maxH = Infinity, lh = 1.12) {
    const words = String(str).split(/\s+/).filter(Boolean);
    if (!words.length) return { size: passes[0].from, lines: [] };
    for (const p of passes) {
      for (let size = p.from; size >= p.to - 1e-9; size *= 0.95) {
        if (p.lines * size * lh > maxH && p.lines > 1) continue;
        const lines = wrapExact(r, words, size, maxW, p.lines);
        if (lines && lines.length * size * lh <= maxH + 1e-9) return { size, lines };
      }
    }
    const last = passes[passes.length - 1];
    let size = last.to, n = last.lines;
    while (n > 1 && n * size * lh > maxH) n--;
    return { size, lines: wrap(r, str, size, maxW, n) };
  }

  // ---------- the label ----------
  /**
   * @param r     renderer: { rect, text, measure, stroke?, dpi? } in inches
   * @param item  { name, tag_id }
   * @param o     { w, h, color, baseUrl, team, cut }
   */
  function drawLabel(r, item, o) {
    const { w, h } = o;
    const tag = item.tag_id || 'XXXXXX';
    const name = String(item.name || 'Item name').toUpperCase();
    const team = String(o.team || '').toUpperCase();
    const url = `${o.baseUrl}/t/${tag}`;
    const accent = o.color ? YELLOW : '#000', onAccent = o.color ? '#000' : '#fff';
    const s = Math.min(w, h), m = Math.max(0.05, s * 0.07);

    r.rect(0, 0, w, h, '#fff');

    if (w / h >= 1.3) {
      // Horizontal: QR left, text right, footer bar under the text
      const q = h - 2 * m;
      drawQR(r, url, m, m, q, m);
      const x0 = m + q + m * 0.6, x1 = w - m, tw = x1 - x0;
      const fb = h * 0.15, barX = x0 - m * 0.3;
      r.rect(barX, h - fb, w - barX, fb, accent);
      const footer = 'SCAN TO CHECK IN';
      r.text(footer, x0, h - fb * 0.33, fit(r, footer, fb * 0.42, tw), onAccent);
      if (o.color) r.rect(0, 0, Math.min(m * 0.5, h * 0.035), h, YELLOW);

      let y = m * 0.9;
      if (team) {
        const ts = fit(r, team, h * 0.075, tw);
        y += ts; r.text(ellipsize(r, team, ts, tw), x0, y, ts, '#666');
        y += h * 0.035;
      }
      const is = fit(r, tag, h * 0.21, tw);
      const idBase = h - fb - h * 0.07;
      // the name gets whatever room is left between the team line and the tag ID
      const room = idBase - is * 0.95 - h * 0.03 - y;
      const base = h * 0.12;
      const nf = fitText(r, name, [{ lines: 1, from: base, to: base * 0.7 }, { lines: 2, from: base, to: base * 0.5 },
        { lines: 3, from: base * 0.75, to: Math.max(h * 0.04, 0.04) }], tw, room);
      for (const line of nf.lines) { y += nf.size; r.text(line, x0, y, nf.size, '#000'); y += nf.size * 0.12; }
      r.text(tag, x0, idBase, is, '#000');
    } else {
      // Square / tall: QR on top, name + tag ID, footer bar with team name
      const fb = s * 0.13;
      r.rect(0, h - fb, w, fb, accent);
      const ft = team || 'SCAN TO CHECK IN';
      const fs = fit(r, ft, fb * 0.45, w - 2 * m);
      r.text(ellipsize(r, ft, fs, w - 2 * m), w / 2, h - fb * 0.33, fs, onAccent, 'center');
      const is = fit(r, tag, s * 0.14, w - 2 * m);
      const idBase = h - fb - s * 0.05;
      r.text(tag, w / 2, idBase, is, '#000', 'center');
      // name: one line if it fits at a readable size, otherwise two lines, shrinking as needed.
      // Capped so the QR always keeps at least ~55% of the label.
      const base = s * 0.085, tw = w - 2 * m;
      const nf = fitText(r, name, [{ lines: 1, from: base, to: base * 0.72 }, { lines: 2, from: base * 0.9, to: base * 0.62 },
        { lines: 3, from: base * 0.75, to: Math.max(s * 0.04, 0.04) }], tw, Math.max(base * 1.12, (h - fb - is) - m - s * 0.52));
      const nameBase = idBase - is * 0.95 - s * 0.02;
      nf.lines.forEach((line, i) => r.text(line, w / 2, nameBase - (nf.lines.length - 1 - i) * nf.size * 1.1, nf.size, '#000', 'center'));
      const qrBottom = nameBase - nf.size * (1 + (nf.lines.length - 1) * 1.1) - s * 0.04;
      const q = Math.max(0.2, Math.min(w - 2 * m, qrBottom - m));
      const qy = m + Math.max(0, (qrBottom - m - q) / 2); // center in the free space on tall labels
      drawQR(r, url, (w - q) / 2, qy, q, m);
    }
    if (o.cut && r.stroke) r.stroke(0, 0, w, h);
  }

  // ---------- canvas back end ----------
  const FONT = 'Helvetica, Arial, sans-serif';
  function canvasRenderer(ctx, dpi) {
    return {
      dpi,
      rect(x, y, w, h, c) { ctx.fillStyle = c; ctx.fillRect(x * dpi, y * dpi, w * dpi, h * dpi); },
      text(str, x, y, size, c, align = 'left') {
        ctx.fillStyle = c; ctx.font = `bold ${size * dpi}px ${FONT}`; ctx.textAlign = align; ctx.textBaseline = 'alphabetic';
        ctx.fillText(str, x * dpi, y * dpi);
      },
      measure(str, size) { ctx.font = `bold ${size * dpi}px ${FONT}`; return ctx.measureText(str).width / dpi; },
      stroke(x, y, w, h) { ctx.strokeStyle = '#bbb'; ctx.lineWidth = Math.max(1, dpi / 150); ctx.strokeRect(x * dpi, y * dpi, w * dpi, h * dpi); },
    };
  }
  /** Draw onto an existing <canvas>. cssWidth = on-screen width in CSS px. */
  function paintCanvas(canvas, item, o, cssWidth) {
    const ratio = global.devicePixelRatio || 1;
    const dpi = (cssWidth / o.w) * ratio;
    canvas.width = Math.round(o.w * dpi); canvas.height = Math.round(o.h * dpi);
    canvas.style.width = cssWidth + 'px'; canvas.style.height = (cssWidth * o.h) / o.w + 'px';
    const ctx = canvas.getContext('2d');
    drawLabel(canvasRenderer(ctx, dpi), item, { ...o, cut: false });
  }
  function renderPNG(item, o, dpi) {
    const c = document.createElement('canvas');
    c.width = Math.round(o.w * dpi); c.height = Math.round(o.h * dpi);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    drawLabel(canvasRenderer(ctx, dpi), item, { ...o, cut: false });
    return new Promise((res) => c.toBlob(async (b) => res(withPhys(new Uint8Array(await b.arrayBuffer()), dpi)), 'image/png'));
  }
  // Add a pHYs chunk so printers/apps know the true physical size.
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  function withPhys(png, dpi) {
    if (new TextDecoder('latin1').decode(png.subarray(0, Math.min(png.length, 4096))).includes('pHYs')) return png;
    const ppm = Math.round(dpi / 0.0254);
    const chunk = new Uint8Array(21), dv = new DataView(chunk.buffer);
    dv.setUint32(0, 9); chunk.set([0x70, 0x48, 0x59, 0x73], 4); // "pHYs"
    dv.setUint32(8, ppm); dv.setUint32(12, ppm); chunk[16] = 1;
    dv.setUint32(17, crc32(chunk.subarray(4, 17)));
    const at = 8 + 25; // after signature + IHDR
    const out = new Uint8Array(png.length + 21);
    out.set(png.subarray(0, at)); out.set(chunk, at); out.set(png.subarray(at), at + 21);
    return out;
  }

  // ---------- PDF back end ----------
  function pdfRenderer(doc, ox = 0, oy = 0) {
    const set = (size) => { doc.setFont('helvetica', 'bold'); doc.setFontSize(size * 72); };
    return {
      rect(x, y, w, h, c) { doc.setFillColor(c); doc.rect(ox + x, oy + y, w, h, 'F'); },
      text(str, x, y, size, c, align = 'left') { set(size); doc.setTextColor(c); doc.text(str, ox + x, oy + y, { align, baseline: 'alphabetic' }); },
      measure(str, size) { set(size); return doc.getTextWidth(str); },
      stroke(x, y, w, h) { doc.setDrawColor('#bbbbbb'); doc.setLineWidth(0.005); doc.rect(ox + x, oy + y, w, h, 'S'); },
    };
  }
  function sheetGrid(o) {
    const [pw, ph] = PAPER[o.paper] || PAPER.letter;
    const cols = Math.floor((pw - 2 * o.margin + o.gap) / (o.w + o.gap));
    const rows = Math.floor((ph - 2 * o.margin + o.gap) / (o.h + o.gap));
    return { pw, ph, cols, rows, perPage: Math.max(0, cols * rows) };
  }
  function renderPDF(items, o) {
    const { jsPDF } = global.jspdf;
    if (o.pdfMode === 'sheet') {
      const g = sheetGrid(o);
      if (!g.perPage) throw new Error("Labels don't fit on the page — reduce the size or margins");
      const doc = new jsPDF({ unit: 'in', format: o.paper, orientation: 'portrait', compress: true });
      const gridW = g.cols * o.w + (g.cols - 1) * o.gap, gridH = g.rows * o.h + (g.rows - 1) * o.gap;
      const x0 = (g.pw - gridW) / 2, y0 = Math.max(o.margin, (g.ph - gridH) / 2);
      items.forEach((it, i) => {
        const k = i % g.perPage;
        if (i && !k) doc.addPage(o.paper, 'portrait');
        const x = x0 + (k % g.cols) * (o.w + o.gap), y = y0 + Math.floor(k / g.cols) * (o.h + o.gap);
        drawLabel(pdfRenderer(doc, x, y), it, o);
      });
      return doc.output('blob');
    }
    // Roll: one label per page, page = label size (Zebra / thermal)
    const orientation = o.w > o.h ? 'landscape' : 'portrait';
    const doc = new jsPDF({ unit: 'in', format: [o.w, o.h], orientation, compress: true });
    items.forEach((it, i) => {
      if (i) doc.addPage([o.w, o.h], orientation);
      drawLabel(pdfRenderer(doc), it, { ...o, cut: false });
    });
    return doc.output('blob');
  }

  global.RCLabel = { PRESETS, DEFAULTS, PAPER, clampSize, drawLabel, paintCanvas, renderPNG, renderPDF, sheetGrid };
})(window);
