'use strict';
const $ = id => document.getElementById(id);
const S = { R: null, names: [], off: null, userView: false, view: { scale: 1, ox: 0, oy: 0 }, site: null, detail: null, mode: 'site', res: null, drag: null, space: false };
const canvas = $('map'), ctx = canvas.getContext('2d');
const RAMP = [[0, [33, 102, 172]], [0.18, [67, 162, 202]], [0.36, [120, 198, 121]], [0.55, [237, 224, 128]], [0.75, [196, 138, 76]], [0.9, [150, 98, 74]], [1, [245, 240, 232]]];
function ramp(t) {
  t = Math.min(1, Math.max(0, t));
  for (let i = 1; i < RAMP.length; i++) if (t <= RAMP[i][0]) {
    const [a, ca] = RAMP[i - 1], [b, cb] = RAMP[i], f = (t - a) / (b - a);
    return [ca[0] + (cb[0] - ca[0]) * f, ca[1] + (cb[1] - ca[1]) * f, ca[2] + (cb[2] - ca[2]) * f];
  }
  return RAMP[RAMP.length - 1][1];
}
const fmtE = v => v.toLocaleString('en', { maximumFractionDigits: 2 }).replace(/,/g, ' ');
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');

// ---------- loading ----------
async function loadFiles(list) {
  const files = [...list].filter(f => /\.tiff?$/i.test(f.name));
  if (!files.length) { setStatus('bad', 'Please choose .tif / .tiff GeoTIFF files.'); return; }
  $('fileinfo').textContent = 'Reading ' + files.map(f => f.name).join(', ') + ' …';
  try {
    const rs = [];
    for (const f of files) { const r = await parseTiff(await f.arrayBuffer()); r.name = f.name; rs.push(r); }
    const R = mosaicRasters(rs);
    let lo = Infinity, hi = -Infinity; const sample = [];
    const st = Math.max(1, Math.floor(R.data.length / 400000));
    for (let k = 0; k < R.data.length; k += st) { const v = R.data[k]; if (v === v) sample.push(v); }
    for (let k = 0; k < R.data.length; k++) { const v = R.data[k]; if (v === v) { if (v < lo) lo = v; if (v > hi) hi = v; } }
    if (!sample.length) throw new Error('The raster contains only nodata.');
    sample.sort((a, b) => a - b);
    R.zmin = lo; R.zmax = hi; R.p1 = sample[Math.floor(sample.length * 0.01)]; R.p99 = sample[Math.floor(sample.length * 0.99)];
    if (R.p99 - R.p1 < 0.5) { R.p1 = lo; R.p99 = Math.max(hi, lo + 0.5); }
    S.R = R; S.names = rs.map(r => r.name);
    const unit = R.unit === 9001 ? 'm' : `unit code ${R.unit} (not metres!)`;
    $('fileinfo').textContent =
      `${rs.length} file${rs.length > 1 ? 's (merged)' : ''} · ${R.W} × ${R.H} cells @ ${R.sx} ${unit}\n` +
      `${R.epsg ? 'EPSG:' + R.epsg : 'CRS unknown'}${R.crsName ? ' · ' + R.crsName : ''}\n` +
      `E ${fmtE(R.x0)} – ${fmtE(R.x0 + R.W * R.sx)}\nN ${fmtE(R.yTop - R.H * R.sy)} – ${fmtE(R.yTop)}\n` +
      `Height ${R.zmin.toFixed(2)} – ${R.zmax.toFixed(2)} m`;
    $('viewopts').hidden = false; $('drop').style.display = 'none';
    ['help', 'hud', 'legend'].forEach(id => $(id).hidden = false);
    renderRaster(); fitView();
    // default: 100 × 100 m around the centre → exactly 10,000 points at 1 m
    const ce = Math.round(R.x0 + R.W * R.sx / 2), cn = Math.round(R.yTop - R.H * R.sy / 2);
    const half = Math.min(50, Math.floor(R.W * R.sx / 2), Math.floor(R.H * R.sy / 2));
    S.site = clampRect({ e0: ce - half, e1: ce + half, n0: cn - half, n1: cn + half });
    S.detail = null; $('useDetail').checked = false; $('detailBox').hidden = true; $('modeBtns').hidden = true; S.mode = 'site';
    $('ce').value = ce; $('cn').value = cn;
    syncInputs(); recompute();
  } catch (err) {
    console.error(err);
    $('fileinfo').textContent = '';
    setStatus('bad', 'Could not read the file: ' + esc(err.message));
  }
}

function renderRaster() {
  const R = S.R, ds = Math.max(1, Math.ceil(Math.max(R.W, R.H) / 4096));
  const w = Math.ceil(R.W / ds), h = Math.ceil(R.H / ds);
  const off = document.createElement('canvas'); off.width = w; off.height = h;
  const octx = off.getContext('2d'), img = octx.createImageData(w, h), px = img.data;
  const exag = +$('exag').value, shadeOn = $('shade').checked;
  const az = 315 * Math.PI / 180, alt = 45 * Math.PI / 180;
  const Le = Math.sin(az) * Math.cos(alt), Ln = Math.cos(az) * Math.cos(alt), Lz = Math.sin(alt);
  const D = R.data, W = R.W, H = R.H, span = R.p99 - R.p1;
  const at = (c, r) => D[Math.min(H - 1, Math.max(0, r)) * W + Math.min(W - 1, Math.max(0, c))];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const c = x * ds, r = y * ds, z = D[r * W + c], p = (y * w + x) * 4;
    if (z !== z) { px[p + 3] = 0; continue; }
    let shade = 0.75;
    if (shadeOn) {
      let zl = at(c - ds, r), zr = at(c + ds, r), zu = at(c, r - ds), zd = at(c, r + ds);
      if (zl !== zl) zl = z; if (zr !== zr) zr = z; if (zu !== zu) zu = z; if (zd !== zd) zd = z;
      const ge = (zr - zl) / (2 * ds * R.sx) * exag, gn = (zu - zd) / (2 * ds * R.sy) * exag;
      shade = Math.max(0, (-ge * Le - gn * Ln + Lz) / Math.hypot(ge, gn, 1));
    }
    const col = ramp((z - R.p1) / span), k = shadeOn ? 0.35 + 0.85 * shade : 1;
    px[p] = Math.min(255, col[0] * k); px[p + 1] = Math.min(255, col[1] * k); px[p + 2] = Math.min(255, col[2] * k); px[p + 3] = 255;
  }
  octx.putImageData(img, 0, 0);
  S.off = off;
  const stops = RAMP.map(([t, c]) => `rgb(${c.join(',')}) ${t * 100}%`).join(',');
  $('legend').innerHTML = `Height (m)<div class="bar" style="background:linear-gradient(90deg,${stops})"></div><div class="lbl"><span>${R.p1.toFixed(1)}</span><span>${((R.p1 + R.p99) / 2).toFixed(1)}</span><span>${R.p99.toFixed(1)}</span></div>`;
  draw();
}

// ---------- view transforms ----------
const w2s = (e, n) => { const R = S.R, v = S.view; return [v.ox + (e - R.x0) / R.sx * v.scale, v.oy + (R.yTop - n) / R.sy * v.scale]; };
const s2w = (x, y) => { const R = S.R, v = S.view; return [R.x0 + (x - v.ox) / v.scale * R.sx, R.yTop - (y - v.oy) / v.scale * R.sy]; };
function fitView() {
  const R = S.R; if (!R) return;
  const cw = canvas.clientWidth, chh = canvas.clientHeight, pad = 30;
  const sc = Math.min((cw - 2 * pad) / R.W, (chh - 2 * pad) / R.H);
  S.view = { scale: sc, ox: (cw - R.W * sc) / 2, oy: (chh - R.H * sc) / 2 };
  S.userView = false;
  draw();
}
function clampRect(r) {
  const R = S.R; if (!R || !r) return r;
  const ex0 = R.x0, ex1 = R.x0 + R.W * R.sx, ny0 = R.yTop - R.H * R.sy, ny1 = R.yTop;
  let { e0, e1, n0, n1 } = r;
  if (e0 > e1) [e0, e1] = [e1, e0]; if (n0 > n1) [n0, n1] = [n1, n0];
  return { e0: Math.max(ex0, e0), e1: Math.min(ex1, e1), n0: Math.max(ny0, n0), n1: Math.min(ny1, n1) };
}

// ---------- drawing ----------
let rafPending = false;
function draw() { if (!rafPending) { rafPending = true; requestAnimationFrame(() => { rafPending = false; drawNow(); }); } }
function drawNow() {
  const dpr = window.devicePixelRatio || 1, cw = canvas.clientWidth, chh = canvas.clientHeight;
  if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(chh * dpr)) { canvas.width = Math.round(cw * dpr); canvas.height = Math.round(chh * dpr); }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cw, chh);
  const R = S.R; if (!R || !S.off) return;
  const v = S.view;
  ctx.imageSmoothingEnabled = v.scale < 1.5;
  ctx.drawImage(S.off, v.ox, v.oy, R.W * v.scale, R.H * v.scale);
  if (!S.site) return;
  const [ax, ay] = w2s(S.site.e0, S.site.n1), [bx, by] = w2s(S.site.e1, S.site.n0);
  ctx.save(); ctx.beginPath(); ctx.rect(0, 0, cw, chh); ctx.rect(ax, ay, bx - ax, by - ay); ctx.fillStyle = 'rgba(8,10,12,.5)'; ctx.fill('evenodd'); ctx.restore();
  const res = S.res;
  if (res && !res.tooMany) {
    const drawDots = (G, color, skip) => {
      if (G.nx < 2 || G.nx * G.ny > 250000) return;
      const sp = (G.es[1] - G.es[0]) / R.sx * v.scale;
      if (sp < 5) return;
      ctx.fillStyle = color; const r = sp > 14 ? 1.8 : 1.1;
      for (let j = 0; j < G.ny; j++) { const n = G.ns[j]; for (let i = 0; i < G.nx; i++) {
        const e = G.es[i], z = G.z[j * G.nx + i]; if (z !== z) continue;
        if (skip && e >= skip.e0 && e <= skip.e1 && n >= skip.n0 && n <= skip.n1) continue;
        const [x, y] = w2s(e, n); if (x < -2 || y < -2 || x > cw + 2 || y > chh + 2) continue;
        ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
      } }
    };
    if (res.grid) drawDots(res.grid, 'rgba(255,255,255,.75)');
    if (res.dp) {
      const m = res.step * 0.5, d = res.dp.d, hasFine = res.dp.fine.nx > 0;
      drawDots(res.dp.coarse, 'rgba(255,255,255,.75)', hasFine ? { e0: d.e0 - m, e1: d.e1 + m, n0: d.n0 - m, n1: d.n1 + m } : null);
      if (hasFine) drawDots(res.dp.fine, 'rgba(255,214,120,.9)');
    }
    if (res.tiles && res.tiles.tiles.length > 1) {
      ctx.save(); ctx.strokeStyle = 'rgba(255,255,255,.7)'; ctx.setLineDash([5, 4]); ctx.lineWidth = 1;
      const G = res.grid;
      for (const t of res.tiles.tiles) { const [x0, y0] = w2s(G.es[t.i0], G.ns[t.j1]), [x1, y1] = w2s(G.es[t.i1], G.ns[t.j0]); ctx.strokeRect(x0, y0, x1 - x0, y1 - y0); }
      ctx.restore();
    }
  }
  const box = (r, col, label, active) => {
    const [x0, y0] = w2s(r.e0, r.n1), [x1, y1] = w2s(r.e1, r.n0);
    ctx.save(); ctx.lineWidth = active ? 2.5 : 1.5; ctx.strokeStyle = col; ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    if (active) { ctx.fillStyle = col; for (const [hx, hy] of [[x0, y0], [x1, y0], [x0, y1], [x1, y1]]) ctx.fillRect(hx - 4, hy - 4, 8, 8); }
    ctx.font = '600 12px system-ui,sans-serif'; const tw = ctx.measureText(label).width;
    ctx.fillStyle = 'rgba(10,12,14,.8)'; ctx.fillRect(x0, y0 - 20, tw + 12, 18); ctx.fillStyle = col; ctx.fillText(label, x0 + 6, y0 - 7);
    ctx.restore();
  };
  box(S.site, '#38bdf8', `Site ${Math.round(S.site.e1 - S.site.e0)} × ${Math.round(S.site.n1 - S.site.n0)} m`, S.mode === 'site');
  if ($('useDetail').checked && S.detail) box(S.detail, '#f59e0b', `Detail ${Math.round(S.detail.e1 - S.detail.e0)} × ${Math.round(S.detail.n1 - S.detail.n0)} m`, S.mode === 'detail');
  const o = getOrigin();
  if (o) {
    const [x, y] = w2s(o.e, o.n);
    ctx.save(); ctx.strokeStyle = '#f43f5e'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(x - 9, y); ctx.lineTo(x + 9, y); ctx.moveTo(x, y - 9); ctx.lineTo(x, y + 9); ctx.stroke();
    ctx.beginPath(); ctx.arc(x, y, 4, 0, 7); ctx.stroke();
    ctx.font = '600 11px system-ui,sans-serif'; ctx.fillStyle = '#fecdd3'; ctx.fillText('Revit 0,0', x + 8, y + 15);
    ctx.restore();
  }
}

// ---------- interaction ----------
function activeRect() { return S.mode === 'detail' ? S.detail : S.site; }
function setActiveRect(r) { if (S.mode === 'detail') S.detail = r; else S.site = r; }
function hitTest(x, y) {
  const r = activeRect(); if (!r) return null;
  const [x0, y0] = w2s(r.e0, r.n1), [x1, y1] = w2s(r.e1, r.n0), tol = 7;
  if (!(x > x0 - tol && x < x1 + tol && y > y0 - tol && y < y1 + tol)) return null;
  const h = { l: Math.abs(x - x0) < tol, r: Math.abs(x - x1) < tol, t: Math.abs(y - y0) < tol, b: Math.abs(y - y1) < tol };
  if (h.l || h.r || h.t || h.b) return { edges: h };
  return { move: true };
}
function cursorFor(h) {
  if (!h) return 'crosshair'; if (h.move) return 'move';
  const { l, r, t, b } = h.edges;
  if ((l && t) || (r && b)) return 'nwse-resize'; if ((r && t) || (l && b)) return 'nesw-resize';
  return (l || r) ? 'ew-resize' : 'ns-resize';
}
canvas.addEventListener('contextmenu', e => e.preventDefault());
canvas.addEventListener('pointerdown', e => {
  if (!S.R) return;
  canvas.setPointerCapture(e.pointerId);
  const x = e.offsetX, y = e.offsetY;
  if (e.button === 1 || e.button === 2 || S.space) { S.drag = { type: 'pan', x, y, ox: S.view.ox, oy: S.view.oy }; return; }
  if (S.mode === 'detail' && !$('useDetail').checked) return;
  const [we, wn] = s2w(x, y), h = hitTest(x, y), r = activeRect();
  if (h && h.move) S.drag = { type: 'move', we, wn, r0: { ...r } };
  else if (h) S.drag = { type: 'edge', edges: h.edges, r0: { ...r } };
  else S.drag = { type: 'new', we: Math.round(we), wn: Math.round(wn), prev: r ? { ...r } : null };
});
canvas.addEventListener('pointermove', e => {
  if (!S.R) return;
  const x = e.offsetX, y = e.offsetY, [we, wn] = s2w(x, y), d = S.drag;
  const z = sampleZ(S.R, we, wn);
  $('hud').textContent = `E ${we.toFixed(1)}   N ${wn.toFixed(1)}   Z ${z === z ? z.toFixed(2) + ' m' : '—'}`;
  if (!d) { canvas.style.cursor = S.space ? 'grab' : cursorFor(hitTest(x, y)); return; }
  if (d.type === 'pan') { S.userView = true; S.view.ox = d.ox + x - d.x; S.view.oy = d.oy + y - d.y; draw(); return; }
  let r;
  if (d.type === 'move') {
    const R = S.R, de = Math.round(we - d.we), dn = Math.round(wn - d.wn);
    const w = d.r0.e1 - d.r0.e0, h = d.r0.n1 - d.r0.n0;
    const e0 = Math.min(Math.max(d.r0.e0 + de, R.x0), R.x0 + R.W * R.sx - w), n0 = Math.min(Math.max(d.r0.n0 + dn, R.yTop - R.H * R.sy), R.yTop - h);
    r = { e0, e1: e0 + w, n0, n1: n0 + h };
  } else if (d.type === 'edge') {
    r = { ...d.r0 }; const E = d.edges;
    if (E.l) r.e0 = Math.round(we); if (E.r) r.e1 = Math.round(we); if (E.t) r.n1 = Math.round(wn); if (E.b) r.n0 = Math.round(wn);
    r = clampRect(r);
  } else r = clampRect({ e0: d.we, e1: Math.round(we), n0: d.wn, n1: Math.round(wn) });
  setActiveRect(r); syncInputs(); scheduleRecompute(); draw();
});
canvas.addEventListener('pointerup', () => {
  const d = S.drag; S.drag = null;
  if (!d || d.type === 'pan') return;
  const r = activeRect();
  if (d.type === 'new' && (!r || r.e1 - r.e0 < 2 || r.n1 - r.n0 < 2)) { setActiveRect(d.prev); syncInputs(); }
  recompute();
});
canvas.addEventListener('wheel', e => {
  if (!S.R) return; e.preventDefault();
  const f = Math.pow(1.0015, -e.deltaY), v = S.view, x = e.offsetX, y = e.offsetY;
  const ns = Math.min(80, Math.max(0.05, v.scale * f)), k = ns / v.scale;
  v.ox = x - (x - v.ox) * k; v.oy = y - (y - v.oy) * k; v.scale = ns; S.userView = true; draw();
}, { passive: false });
window.addEventListener('keydown', e => {
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
  if (e.code === 'Space') { S.space = true; e.preventDefault(); }
  if (e.key === 'f' || e.key === 'F') fitView();
});
window.addEventListener('keyup', e => { if (e.code === 'Space') S.space = false; });
new ResizeObserver(() => { if (S.R && !S.userView) fitView(); else draw(); }).observe(canvas);

const wrap = $('mapwrap');
['dragenter', 'dragover'].forEach(t => wrap.addEventListener(t, e => { e.preventDefault(); wrap.classList.add('dragover'); $('drop').style.display = 'flex'; }));
['dragleave', 'drop'].forEach(t => wrap.addEventListener(t, e => { e.preventDefault(); wrap.classList.remove('dragover'); if (S.R) $('drop').style.display = 'none'; }));
wrap.addEventListener('drop', e => loadFiles(e.dataTransfer.files));
$('fileIn').addEventListener('change', e => loadFiles(e.target.files));
$('shade').addEventListener('change', () => S.R && renderRaster());
$('exag').addEventListener('input', () => S.R && renderRaster());

// ---------- inputs ----------
function syncInputs() {
  const s = S.site;
  if (s) { $('e0').value = s.e0; $('e1').value = s.e1; $('n0').value = s.n0; $('n1').value = s.n1; $('sizeInfo').textContent = `${fmtE(s.e1 - s.e0)} × ${fmtE(s.n1 - s.n0)} m  ·  ${fmtE((s.e1 - s.e0) * (s.n1 - s.n0))} m²`; }
  const d = S.detail;
  if (d) { $('de0').value = d.e0; $('de1').value = d.e1; $('dn0').value = d.n0; $('dn1').value = d.n1; }
  if ($('autoOrigin').checked && s) { const o = autoOrigin(s); $('oe').value = o.e; $('on').value = o.n; }
  $('mSite').classList.toggle('on', S.mode === 'site'); $('mDetail').classList.toggle('on', S.mode === 'detail');
}
['e0', 'e1', 'n0', 'n1'].forEach(id => $(id).addEventListener('change', () => {
  if (!S.R) return; S.site = clampRect({ e0: +$('e0').value, e1: +$('e1').value, n0: +$('n0').value, n1: +$('n1').value }); syncInputs(); recompute();
}));
['de0', 'de1', 'dn0', 'dn1'].forEach(id => $(id).addEventListener('change', () => {
  if (!S.R) return; S.detail = clampRect({ e0: +$('de0').value, e1: +$('de1').value, n0: +$('dn0').value, n1: +$('dn1').value }); syncInputs(); recompute();
}));
$('applyCentre').addEventListener('click', () => {
  if (!S.R) return;
  const ce = +$('ce').value, cn = +$('cn').value, w = Math.abs(+$('cw').value), h = Math.abs(+$('chh').value);
  if (!ce || !cn || !w || !h) return;
  S.site = clampRect({ e0: Math.round(ce - w / 2), e1: Math.round(ce + w / 2), n0: Math.round(cn - h / 2), n1: Math.round(cn + h / 2) });
  S.mode = 'site'; syncInputs(); recompute();
});
$('fullExt').addEventListener('click', () => { if (!S.R) return; const R = S.R; S.site = { e0: R.x0, e1: R.x0 + R.W * R.sx, n0: R.yTop - R.H * R.sy, n1: R.yTop }; S.mode = 'site'; syncInputs(); recompute(); });
['step', 'maxPts', 'align', 'dstep', 'oz', 'dec', 'split'].forEach(id => $(id).addEventListener('change', recompute));
['oe', 'on'].forEach(id => $(id).addEventListener('change', () => { $('autoOrigin').checked = false; recompute(); }));
$('autoOrigin').addEventListener('change', () => { syncInputs(); recompute(); });
$('useDetail').addEventListener('change', () => {
  const on = $('useDetail').checked;
  $('detailBox').hidden = !on; $('modeBtns').hidden = !on;
  if (on) {
    if (!S.detail && S.site) {
      const s = S.site, cx = Math.round((s.e0 + s.e1) / 2), cy = Math.round((s.n0 + s.n1) / 2);
      const w = Math.max(5, Math.round((s.e1 - s.e0) / 6)), h = Math.max(5, Math.round((s.n1 - s.n0) / 6));
      S.detail = clampRect({ e0: cx - w, e1: cx + w, n0: cy - h, n1: cy + h });
    }
    if (+$('step').value <= +$('dstep').value) $('step').value = 5;
    S.mode = 'detail';
  } else S.mode = 'site';
  syncInputs(); recompute();
});
$('mSite').addEventListener('click', () => { S.mode = 'site'; syncInputs(); draw(); });
$('mDetail').addEventListener('click', () => { S.mode = 'detail'; syncInputs(); draw(); });

function getOrigin() {
  if (!S.site) return null;
  const e = parseFloat($('oe').value), n = parseFloat($('on').value), z = parseFloat($('oz').value) || 0;
  const a = autoOrigin(S.site);
  return { e: isFinite(e) ? e : a.e, n: isFinite(n) ? n : a.n, z };
}

// ---------- compute ----------
let rcTimer = null;
function scheduleRecompute() { clearTimeout(rcTimer); rcTimer = setTimeout(recompute, 60); }
function recompute() {
  clearTimeout(rcTimer);
  const R = S.R; if (!R || !S.site) return;
  const step = +$('step').value, maxPts = Math.max(100, +$('maxPts').value || 10000), align = $('align').checked;
  if (!(step > 0)) { setStatus('bad', 'Point spacing must be greater than 0.'); return; }
  const useDetail = $('useDetail').checked && S.detail, dstep = +$('dstep').value;
  const ph = gridPhase(R, align);
  const est = gridAxis(S.site.e0, S.site.e1, step, ph.e).length * gridAxis(S.site.n0, S.site.n1, step, ph.n).length;
  let res;
  if (est > 3e6) res = { tooMany: true, est };
  else if (useDetail) {
    if (!(dstep > 0)) { setStatus('bad', 'Detail spacing must be greater than 0.'); return; }
    const dp = buildDetailPoints(R, S.site, step, S.detail, dstep, align);
    res = { dp, count: dp.count, zmin: dp.zmin, zmax: dp.zmax };
  } else {
    const G = buildGrid(R, S.site, step, align);
    res = { grid: G, count: G.count, zmin: G.zmin, zmax: G.zmax, nx: G.nx, ny: G.ny };
    if ($('split').checked && G.count > maxPts) res.tiles = planTiles(G.nx, G.ny, maxPts);
  }
  res.step = step; res.maxPts = maxPts; res.useDetail = !!useDetail;
  S.res = res;
  updateSummary(); updateSteps(); draw();
}

function suggestStep() {
  const R = S.R, maxPts = Math.max(100, +$('maxPts').value || 10000), ph = gridPhase(R, $('align').checked);
  for (let s = Math.max(0.5, Math.ceil(+$('step').value * 2) / 2); s < 500; s += 0.5) {
    if (gridAxis(S.site.e0, S.site.e1, s, ph.e).length * gridAxis(S.site.n0, S.site.n1, s, ph.n).length <= maxPts) return s;
  }
  return null;
}

function setStatus(kind, html) { const el = $('status'); el.className = 'status ' + kind; el.innerHTML = html; }
function updateSummary() {
  const r = S.res, s = S.site, o = getOrigin(), btn = $('exportBtn');
  if (r.tooMany) {
    setStatus('bad', `About ${r.est.toLocaleString('en')} points – far too many. Use a smaller area or a larger point spacing.`);
    $('summary').innerHTML = ''; btn.disabled = true; btn.textContent = 'Download'; return;
  }
  const nFiles = r.tiles ? r.tiles.tiles.length : 1;
  const perFile = r.tiles ? Math.max(...r.tiles.tiles.map(t => (t.i1 - t.i0 + 1) * (t.j1 - t.j0 + 1))) : r.count;
  const kb = r.count * 26 / 1024;
  const rows = [
    ['Grid', r.useDetail ? `${r.step} m + ${$('dstep').value} m detail` : `${r.nx} × ${r.ny} @ ${r.step} m`],
    ['Points', r.count.toLocaleString('en')],
    ['Files', nFiles > 1 ? `${nFiles} tiles (${r.tiles.tx}×${r.tiles.ty}), ≤ ${perFile.toLocaleString('en')} pts` : '1 CSV'],
    ['Height', r.count ? `${r.zmin.toFixed(2)} – ${r.zmax.toFixed(2)} m` : '—'],
    ['Local X', `${fmtE(s.e0 - o.e)} … ${fmtE(s.e1 - o.e)} m`],
    ['Local Y', `${fmtE(s.n0 - o.n)} … ${fmtE(s.n1 - o.n)} m`],
    ['Size', kb > 1024 ? (kb / 1024).toFixed(1) + ' MB' : Math.ceil(kb) + ' kB']
  ];
  $('summary').innerHTML = rows.map(([a, b]) => `<dt>${a}</dt><dd>${b}</dd>`).join('');
  const farLocal = Math.max(Math.abs(s.e0 - o.e), Math.abs(s.e1 - o.e), Math.abs(s.n0 - o.n), Math.abs(s.n1 - o.n));
  btn.disabled = !r.count;
  btn.textContent = nFiles > 1 ? `Download ZIP (${nFiles} CSV tiles + notes)` : 'Download CSV';
  if (!r.count) { setStatus('bad', 'No valid heights inside the area (all nodata).'); return; }
  if (farLocal > 32000) { setStatus('bad', `Points end up ${(farLocal / 1000).toFixed(0)} km from Revit’s origin – Revit can’t handle that. Keep the origin shift near the area (tick “Auto origin”).`); return; }
  if (r.count > r.maxPts && !r.tiles) {
    const sug = r.useDetail ? null : suggestStep();
    setStatus('warn', `${r.count.toLocaleString('en')} points in one file. Revit thins a points file above 10,000 points down to 10,000 on its own, losing detail unpredictably.` +
      (r.useDetail ? ' Increase the site or detail spacing, or shrink the detail area.' : '') +
      `<div class="row">${sug ? `<button id="fixStep">Use ${sug} m spacing</button>` : ''}${r.useDetail ? '' : '<button id="fixSplit">Split into tiles</button>'}</div>`);
    if (sug) $('fixStep').onclick = () => { $('step').value = sug; recompute(); };
    if (!r.useDetail) $('fixSplit').onclick = () => { $('split').checked = true; recompute(); };
    return;
  }
  if (r.tiles) {
    const sug = suggestStep();
    setStatus('ok', `Ready. ${r.count.toLocaleString('en')} points at ${r.step} m → ${nFiles} toposolid tiles, each within Revit’s 10,000-point limit.` +
      (sug ? `<div class="row"><button id="fixStep">One file instead: ${sug} m spacing</button></div>` : ''));
    if (sug) $('fixStep').onclick = () => { $('step').value = sug; recompute(); };
    return;
  }
  setStatus('ok', `Ready. ${r.count.toLocaleString('en')} points in one file, within Revit’s 10,000-point limit.`);
}

function baseName() {
  const s = S.site, r = S.res;
  const pre = (S.names[0] || 'dgm').split(/[_.]/)[0];
  return `${pre}_E${Math.round(s.e0)}_N${Math.round(s.n0)}_${Math.round(s.e1 - s.e0)}x${Math.round(s.n1 - s.n0)}m_${r.useDetail ? `${r.step}m+${$('dstep').value}m` : r.step + 'm'}`;
}
function plannedFiles() {
  const r = S.res, b = baseName();
  if (r.tiles && r.tiles.tiles.length > 1) return r.tiles.tiles.map(t => `${b}_tile_r${t.row + 1}c${t.col + 1}.csv`);
  return [b + '.csv'];
}
function updateSteps() {
  const r = S.res; if (!r || r.tooMany) return;
  const files = plannedFiles(), items = revitStepsText(getOrigin(), files, files.length > 1);
  $('steps').innerHTML = items.map(t => `<li>${esc(t).replace(/(North\/South|East\/West|Elevation) = (\S+)/g, '$1 = <code>$2</code>').replace(/(&quot;|")([^"]+\.csv)"/, '<code>$2</code>')}</li>`).join('');
  $('copySteps').disabled = false;
}
$('copySteps').addEventListener('click', async () => {
  const files = plannedFiles(), t = revitStepsText(getOrigin(), files, files.length > 1).map((s, i) => `${i + 1}. ${s}`).join('\n');
  try { await navigator.clipboard.writeText(t); $('copySteps').textContent = 'Copied ✓'; setTimeout(() => $('copySteps').textContent = 'Copy steps', 1500); } catch { }
});

function download(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
function notesText(o, files) {
  const s = S.site, r = S.res, R = S.R;
  return [
    'Terrain points for Revit Toposolid',
    '==================================',
    `Source:  ${S.names.join(', ')}  (${R.epsg ? 'EPSG:' + R.epsg : 'CRS unknown'}${R.crsName ? ', ' + R.crsName : ''})`,
    `Area:    E ${s.e0} - ${s.e1}, N ${s.n0} - ${s.n1}  (${s.e1 - s.e0} x ${s.n1 - s.n0} m)`,
    `Spacing: ${r.useDetail ? `${r.step} m, ${$('dstep').value} m in detail area E ${S.detail.e0}-${S.detail.e1}, N ${S.detail.n0}-${S.detail.n1}` : r.step + ' m'}`,
    `Points:  ${r.count}${files.length > 1 ? ` in ${files.length} tiles` : ''}`,
    '',
    'Coordinates in the CSV are LOCAL:',
    `  X = Easting  - ${o.e}`,
    `  Y = Northing - ${o.n}`,
    `  Z = Height   - ${o.z || 0}`,
    'Format: X,Y,Z per line, comma separated, decimal point, no header, metres.',
    '',
    'In Revit:',
    ...revitStepsText(o, files, files.length > 1).map((t, i) => `${i + 1}. ${t}`),
    ''
  ].join('\r\n');
}
$('exportBtn').addEventListener('click', () => {
  const r = S.res; if (!r || r.tooMany || !r.count) return;
  const o = { ...getOrigin(), dec: +$('dec').value }, files = plannedFiles();
  if (r.tiles && r.tiles.tiles.length > 1) {
    const zf = r.tiles.tiles.map((t, k) => ({ name: files[k], data: pointsToCSV(gridPoints(r.grid, t.i0, t.i1, t.j0, t.j1), o) }));
    zf.push({ name: 'README_Revit.txt', data: notesText(o, files) });
    download(makeZip(zf), baseName() + '_tiles.zip');
  } else {
    download(new Blob([pointsToCSV(r.grid ? gridPoints(r.grid) : r.dp.pts, o)], { type: 'text/csv' }), files[0]);
  }
});

// ---------- CSV checker ----------
$('csvIn').addEventListener('change', async e => {
  const f = e.target.files[0]; if (!f) return;
  const text = await f.text(), a = analyzePointsCSV(text);
  const peek = esc(text.replace(/^﻿/, '').split(/\r\n|\n|\r/).slice(0, 4).join('\n'));
  let html = `<p class="muted" style="margin:10px 0 0"><b>${esc(f.name)}</b> · ${a.rows.length.toLocaleString('en')} point rows${a.delim ? ' · separator ' + esc(a.delim) : ''}</p><pre class="peek">${peek}</pre><ul class="issues">${a.issues.map(([k, m]) => `<li class="${k}">${esc(m)}</li>`).join('')}</ul>`;
  if (a.rows.length && a.numCols.length >= 3) {
    const opts = sel => a.numCols.map(c => `<option value="${c}" ${c === sel ? 'selected' : ''}>column ${c + 1}</option>`).join('');
    let mx = Infinity, my = Infinity, big = false;
    for (const r of a.rows) { const x = r[a.guess[0]], y = r[a.guess[1]]; if (x < mx) mx = x; if (y < my) my = y; if (Math.abs(x) > 32000 || Math.abs(y) > 32000) big = true; }
    const oe = big ? Math.floor(mx / 100) * 100 : 0, on = big ? Math.floor(my / 100) * 100 : 0;
    html += `<div class="grid2" style="grid-template-columns:1fr 1fr 1fr">
      <label class="f">X (Easting)<select id="fx">${opts(a.guess[0])}</select></label>
      <label class="f">Y (Northing)<select id="fy">${opts(a.guess[1])}</select></label>
      <label class="f">Z (height)<select id="fz">${opts(a.guess[2])}</select></label>
      <label class="f">Subtract E<input type="number" id="fe" value="${oe}"></label>
      <label class="f">Subtract N<input type="number" id="fn" value="${on}"></label>
      <label class="f">Subtract Z<input type="number" id="fzz" value="0"></label></div>
      <div class="row" style="margin-top:8px"><button id="fixBtn">Download repaired CSV</button></div>
      <p class="muted" style="margin:4px 0 0">Nodata rows (≤ −9000) are dropped. If you subtract E/N, georeference in Revit with Specify Coordinates at Point using the same values.</p>`;
  }
  $('chkOut').innerHTML = html;
  const fb = $('fixBtn');
  if (fb) fb.onclick = () => {
    const cx = +$('fx').value, cy = +$('fy').value, cz = +$('fz').value, pts = [];
    for (const r of a.rows) { const x = r[cx], y = r[cy], z = r[cz]; if (x === x && y === y && z === z && z > -9000) pts.push(x, y, z); }
    const csv = pointsToCSV(Float64Array.from(pts), { e: +$('fe').value || 0, n: +$('fn').value || 0, z: +$('fzz').value || 0, dec: 3 });
    download(new Blob([csv], { type: 'text/csv' }), f.name.replace(/\.[^.]+$/, '') + '_revit.csv');
  };
  e.target.value = '';
});
