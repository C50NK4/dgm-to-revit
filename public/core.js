// Core logic: GeoTIFF reader, resampling, tiling, Revit CSV writer, ZIP writer, CSV checker.
// Pure functions, no DOM. Loaded as a classic script (so the page also works from file://)
// and by tests/core.test.mjs.
'use strict';

const TIFF_TYPE_SIZE = {1:1,2:1,3:2,4:4,5:8,6:1,7:1,8:2,9:4,10:8,11:4,12:8,13:4,16:8,17:8,18:8};

function tiffReadVals(dv, le, type, n, at) {
  if (type === 2) { let s = ''; for (let i = 0; i < n; i++) { const c = dv.getUint8(at + i); if (!c) break; s += String.fromCharCode(c); } return s; }
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    switch (type) {
      case 1: case 7: out[i] = dv.getUint8(at + i); break;
      case 6: out[i] = dv.getInt8(at + i); break;
      case 3: out[i] = dv.getUint16(at + 2 * i, le); break;
      case 8: out[i] = dv.getInt16(at + 2 * i, le); break;
      case 4: case 13: out[i] = dv.getUint32(at + 4 * i, le); break;
      case 9: out[i] = dv.getInt32(at + 4 * i, le); break;
      case 5: out[i] = dv.getUint32(at + 8 * i, le) / dv.getUint32(at + 8 * i + 4, le); break;
      case 10: out[i] = dv.getInt32(at + 8 * i, le) / dv.getInt32(at + 8 * i + 4, le); break;
      case 11: out[i] = dv.getFloat32(at + 4 * i, le); break;
      case 12: out[i] = dv.getFloat64(at + 8 * i, le); break;
      case 16: case 18: out[i] = Number(dv.getBigUint64(at + 8 * i, le)); break;
      case 17: out[i] = Number(dv.getBigInt64(at + 8 * i, le)); break;
      default: out[i] = 0;
    }
  }
  return out;
}

function tiffReadIFD(dv, le, big, off) {
  const n = big ? Number(dv.getBigUint64(off, le)) : dv.getUint16(off, le);
  const es = big ? 20 : 12, inl = big ? 8 : 4;
  let p = off + (big ? 8 : 2);
  const tags = {};
  for (let i = 0; i < n; i++, p += es) {
    const tag = dv.getUint16(p, le), type = dv.getUint16(p + 2, le);
    const count = big ? Number(dv.getBigUint64(p + 4, le)) : dv.getUint32(p + 4, le);
    const vp = p + (big ? 12 : 8);
    const size = (TIFF_TYPE_SIZE[type] || 1) * count;
    const at = size <= inl ? vp : (big ? Number(dv.getBigUint64(vp, le)) : dv.getUint32(vp, le));
    tags[tag] = tiffReadVals(dv, le, type, count, at);
  }
  return tags;
}

// TIFF-flavoured LZW (MSB-first codes, "early change")
function lzwDecode(src, sizeHint) {
  let out = new Uint8Array(Math.max(sizeHint || 0, 4096)), op = 0;
  const prefix = new Int32Array(4096), suffix = new Uint8Array(4096), len = new Uint16Array(4096);
  for (let i = 0; i < 256; i++) { prefix[i] = -1; suffix[i] = i; len[i] = 1; }
  let bits = 9, next = 258, prev = -1, pos = 0;
  const total = src.length * 8;
  const ensure = n => { if (op + n > out.length) { const o = new Uint8Array(Math.max(out.length * 2, op + n)); o.set(out); out = o; } };
  const emit = code => { const L = len[code]; ensure(L); let k = op + L - 1, c = code; while (c !== -1) { out[k--] = suffix[c]; c = prefix[c]; } op += L; };
  while (pos + bits <= total) {
    const b = pos >> 3;
    const v = ((src[b] << 16) | ((src[b + 1] || 0) << 8) | (src[b + 2] || 0)) >>> 0;
    const code = (v >>> (24 - (pos & 7) - bits)) & ((1 << bits) - 1);
    pos += bits;
    if (code === 257) break;
    if (code === 256) { bits = 9; next = 258; prev = -1; continue; }
    if (prev === -1) { if (code > 255) break; emit(code); prev = code; continue; }
    const start = op;
    if (code < next) {
      emit(code);
      if (next < 4096) { prefix[next] = prev; suffix[next] = out[start]; len[next] = len[prev] + 1; next++; }
    } else if (code === next) {
      emit(prev); const f = out[start]; ensure(1); out[op++] = f;
      if (next < 4096) { prefix[next] = prev; suffix[next] = f; len[next] = len[prev] + 1; next++; }
    } else break; // corrupt stream
    if (next + 1 >= (1 << bits) && bits < 12) bits++;
    prev = code;
  }
  return out.subarray(0, op);
}

function packbitsDecode(src, size) {
  const out = new Uint8Array(size); let i = 0, o = 0;
  while (i < src.length && o < size) {
    const n = (src[i++] << 24) >> 24;
    if (n >= 0) { for (let k = 0; k <= n && o < size; k++) out[o++] = src[i++]; }
    else if (n !== -128) { const b = src[i++]; for (let k = 0; k < 1 - n && o < size; k++) out[o++] = b; }
  }
  return out;
}

async function inflateZlib(src) {
  const s = new Blob([src]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

function floatPredictorRow(row, stride, bps) {
  let count = row.length, index = 0;
  const wc = count / bps;
  while (count > stride) { for (let i = stride; i > 0; --i) { row[index + stride] = (row[index + stride] + row[index]) & 255; ++index; } count -= stride; }
  const copy = row.slice();
  for (let i = 0; i < wc; ++i) for (let b = 0; b < bps; ++b) row[bps * i + b] = copy[(bps - b - 1) * wc + i];
}

async function parseTiff(buf) {
  const dv = new DataView(buf), u8 = new Uint8Array(buf);
  if (buf.byteLength < 16) throw new Error('File is too small to be a TIFF.');
  const bo = dv.getUint16(0, false);
  if (bo !== 0x4949 && bo !== 0x4D4D) throw new Error('Not a TIFF file.');
  const le = bo === 0x4949, magic = dv.getUint16(2, le), big = magic === 43;
  if (!big && magic !== 42) throw new Error('Not a TIFF file.');
  const t = tiffReadIFD(dv, le, big, big ? Number(dv.getBigUint64(8, le)) : dv.getUint32(4, le));
  const g = (k, d) => (t[k] !== undefined ? t[k][0] : d);
  const W = g(256), H = g(257), bps = g(258, 1), spp = g(277, 1), fmt = g(339, 1);
  const comp = g(259, 1), pred = g(317, 1), planar = g(284, 1);
  const bytes = bps / 8;
  if (![1, 2, 4, 8].includes(bytes)) throw new Error(`Unsupported bit depth ${bps}.`);
  if (bytes === 8 && fmt !== 3) throw new Error('64-bit integer rasters are not supported.');
  const tiled = t[322] !== undefined;
  const cw = tiled ? g(322) : W, ch = tiled ? g(323) : Math.min(g(278, H), H);
  const offs = tiled ? t[324] : t[273], cnts = tiled ? t[325] : t[279];
  if (!offs || !cnts) throw new Error('TIFF has no image data offsets.');
  const across = Math.ceil(W / cw), down = Math.ceil(H / ch);
  const stride = planar === 1 ? spp : 1;
  const Typed = fmt === 3 ? (bytes === 4 ? Float32Array : Float64Array)
    : fmt === 2 ? ({1: Int8Array, 2: Int16Array, 4: Int32Array})[bytes]
    : ({1: Uint8Array, 2: Uint16Array, 4: Uint32Array})[bytes];
  const getter = fmt === 3 ? (bytes === 4 ? 'getFloat32' : 'getFloat64')
    : (fmt === 2 ? ({1: 'getInt8', 2: 'getInt16', 4: 'getInt32'}) : ({1: 'getUint8', 2: 'getUint16', 4: 'getUint32'}))[bytes];
  const data = new Float32Array(W * H).fill(NaN);
  for (let i = 0; i < across * down; i++) { // first band only
    const cx = i % across, cy = Math.floor(i / across);
    const rows = tiled ? ch : Math.min(ch, H - cy * ch);
    const expected = cw * rows * stride * bytes;
    const raw = u8.subarray(offs[i], offs[i] + cnts[i]);
    let dec;
    if (comp === 1) dec = raw;
    else if (comp === 5) dec = lzwDecode(raw, expected);
    else if (comp === 8 || comp === 32946) dec = await inflateZlib(raw);
    else if (comp === 32773) dec = packbitsDecode(raw, expected);
    else throw new Error(`Unsupported TIFF compression (code ${comp}). Re-save it uncompressed, LZW or Deflate (e.g. QGIS → Export → Save As).`);
    const chunk = new Uint8Array(expected); chunk.set(dec.subarray(0, expected));
    let cle = le;
    const rowBytes = cw * stride * bytes;
    if (pred === 3) { for (let r = 0; r < rows; r++) floatPredictorRow(chunk.subarray(r * rowBytes, (r + 1) * rowBytes), stride, bytes); cle = true; }
    const cdv = new DataView(chunk.buffer);
    const n = cw * rows * stride, S = new Typed(n);
    for (let k = 0; k < n; k++) S[k] = cdv[getter](k * bytes, cle);
    if (pred === 2) for (let r = 0; r < rows; r++) { const o = r * cw * stride; for (let k = stride; k < cw * stride; k++) S[o + k] += S[o + k - stride]; }
    for (let r = 0; r < rows; r++) {
      const Y = cy * ch + r; if (Y >= H) break;
      for (let c = 0; c < cw; c++) { const X = cx * cw + c; if (X >= W) break; data[Y * W + X] = S[(r * cw + c) * stride]; }
    }
  }
  // nodata
  const ndStr = t[42113];
  const nd = ndStr !== undefined && ndStr.trim() !== '' ? parseFloat(ndStr) : NaN;
  const ndF = Math.fround(nd);
  for (let k = 0; k < data.length; k++) { const v = data[k]; if (v === ndF || !isFinite(v) || v < -1e20 || v > 1e20) data[k] = NaN; }
  // georeferencing
  const sc = t[33550], tie = t[33922], mtx = t[34264];
  let sx, sy, x0, yTop;
  if (sc && tie) { sx = sc[0]; sy = sc[1]; x0 = tie[3] - tie[0] * sx; yTop = tie[4] + tie[1] * sy; }
  else if (mtx) { if (mtx[1] || mtx[4]) throw new Error('Rotated rasters are not supported.'); sx = mtx[0]; sy = -mtx[5]; x0 = mtx[3]; yTop = mtx[7]; }
  else throw new Error('This TIFF has no georeferencing (it is a plain image, not a GeoTIFF). Use the original DGM GeoTIFF.');
  const gk = {}, d = t[34735];
  if (d) for (let i = 4; i < 4 + d[3] * 4; i += 4) {
    const id = d[i], loc = d[i + 1], cnt = d[i + 2], off = d[i + 3];
    if (loc === 0) gk[id] = off;
    else if (loc === 34737 && t[34737]) gk[id] = t[34737].substr(off, cnt).replace(/\|$/, '');
    else if (loc === 34736 && t[34736]) gk[id] = t[34736][off];
  }
  if (gk[1024] === 2) throw new Error('This raster is in geographic (lat/lon) coordinates. Revit needs a projected grid in metres (e.g. UTM, EPSG:25832). Reproject it first.');
  if (gk[1025] === 2) { x0 -= sx / 2; yTop += sy / 2; } // PixelIsPoint → corner
  return { W, H, data, x0, yTop, sx, sy, epsg: gk[3072] || null, crsName: gk[1026] || '', nodata: nd, unit: gk[3076] || 9001 };
}

function mosaicRasters(list) {
  if (list.length === 1) return list[0];
  const a = list[0];
  for (const r of list) {
    if (Math.abs(r.sx - a.sx) > 1e-6 || Math.abs(r.sy - a.sy) > 1e-6) throw new Error('Tiles have different resolutions and cannot be merged.');
    if (r.epsg !== a.epsg) throw new Error('Tiles use different coordinate systems.');
  }
  const x0 = Math.min(...list.map(r => r.x0)), yTop = Math.max(...list.map(r => r.yTop));
  const x1 = Math.max(...list.map(r => r.x0 + r.W * r.sx)), yB = Math.min(...list.map(r => r.yTop - r.H * r.sy));
  const W = Math.round((x1 - x0) / a.sx), H = Math.round((yTop - yB) / a.sy);
  if (W * H > 80e6) throw new Error(`Merged area is ${W}×${H} cells – too large for the browser. Load fewer tiles.`);
  const data = new Float32Array(W * H).fill(NaN);
  for (const r of list) {
    const ox = Math.round((r.x0 - x0) / a.sx), oy = Math.round((yTop - r.yTop) / a.sy);
    for (let y = 0; y < r.H; y++) { const so = y * r.W, dO = (oy + y) * W + ox; for (let x = 0; x < r.W; x++) { const v = r.data[so + x]; if (v === v) data[dO + x] = v; } }
  }
  return { ...a, W, H, data, x0, yTop };
}

function sampleZ(R, e, n) {
  const fc = (e - R.x0) / R.sx - 0.5, fr = (R.yTop - n) / R.sy - 0.5;
  if (fc < -0.5 - 1e-9 || fr < -0.5 - 1e-9 || fc > R.W - 0.5 + 1e-9 || fr > R.H - 0.5 + 1e-9) return NaN;
  const c = Math.min(Math.max(fc, 0), R.W - 1), r = Math.min(Math.max(fr, 0), R.H - 1);
  const c0 = Math.floor(c), r0 = Math.floor(r), c1 = Math.min(c0 + 1, R.W - 1), r1 = Math.min(r0 + 1, R.H - 1);
  const tx = c - c0, ty = r - r0, D = R.data, W = R.W;
  let acc = 0, ws = 0, v, w;
  w = (1 - tx) * (1 - ty); if (w > 1e-12) { v = D[r0 * W + c0]; if (v === v) { acc += v * w; ws += w; } }
  w = tx * (1 - ty);       if (w > 1e-12) { v = D[r0 * W + c1]; if (v === v) { acc += v * w; ws += w; } }
  w = (1 - tx) * ty;       if (w > 1e-12) { v = D[r1 * W + c0]; if (v === v) { acc += v * w; ws += w; } }
  w = tx * ty;             if (w > 1e-12) { v = D[r1 * W + c1]; if (v === v) { acc += v * w; ws += w; } }
  return ws > 1e-9 ? acc / ws : NaN;
}

function gridAxis(lo, hi, step, phase) {
  const k0 = Math.ceil((lo - phase) / step - 1e-9), k1 = Math.floor((hi - phase) / step + 1e-9);
  const a = []; for (let k = k0; k <= k1; k++) a.push(Math.round((phase + k * step) * 1e6) / 1e6);
  return a;
}
function gridPhase(R, align) { return align ? { e: R.x0 + R.sx / 2, n: R.yTop - R.sy / 2 } : { e: 0, n: 0 }; }

function buildGrid(R, rect, step, align) {
  const ph = gridPhase(R, align);
  const es = gridAxis(rect.e0, rect.e1, step, ph.e), ns = gridAxis(rect.n0, rect.n1, step, ph.n);
  const nx = es.length, ny = ns.length, z = new Float32Array(nx * ny);
  let count = 0, zmin = Infinity, zmax = -Infinity;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const v = sampleZ(R, es[i], ns[j]); z[j * nx + i] = v;
    if (v === v) { count++; if (v < zmin) zmin = v; if (v > zmax) zmax = v; }
  }
  return { es, ns, nx, ny, z, count, zmin, zmax };
}

// Coarse grid outside the detail rect + fine grid inside it → one irregular point set
function buildDetailPoints(R, site, step, detail, dstep, align) {
  const d = { e0: Math.max(detail.e0, site.e0), e1: Math.min(detail.e1, site.e1), n0: Math.max(detail.n0, site.n0), n1: Math.min(detail.n1, site.n1) };
  const coarse = buildGrid(R, site, step, align);
  const fine = d.e1 > d.e0 && d.n1 > d.n0 ? buildGrid(R, d, dstep, align) : { nx: 0, ny: 0, es: [], ns: [], z: [] };
  const m = step * 0.5, pts = [];
  for (let j = 0; j < coarse.ny; j++) for (let i = 0; i < coarse.nx; i++) {
    const e = coarse.es[i], n = coarse.ns[j], v = coarse.z[j * coarse.nx + i];
    if (v !== v) continue;
    if (fine.nx && e >= d.e0 - m && e <= d.e1 + m && n >= d.n0 - m && n <= d.n1 + m) continue;
    pts.push(e, n, v);
  }
  for (let j = 0; j < fine.ny; j++) for (let i = 0; i < fine.nx; i++) { const v = fine.z[j * fine.nx + i]; if (v === v) pts.push(fine.es[i], fine.ns[j], v); }
  let zmin = Infinity, zmax = -Infinity; for (let k = 2; k < pts.length; k += 3) { if (pts[k] < zmin) zmin = pts[k]; if (pts[k] > zmax) zmax = pts[k]; }
  return { pts: Float64Array.from(pts), count: pts.length / 3, zmin, zmax, coarse, fine, d };
}

function gridPoints(G, i0 = 0, i1 = G.nx - 1, j0 = 0, j1 = G.ny - 1) {
  const pts = [];
  for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) { const v = G.z[j * G.nx + i]; if (v === v) pts.push(G.es[i], G.ns[j], v); }
  return Float64Array.from(pts);
}

// Tiles share their border row/column so neighbouring toposolids meet exactly
function planTiles(nx, ny, maxPts) {
  const side = Math.max(2, Math.floor(Math.sqrt(maxPts)));
  const tx = Math.max(1, Math.ceil((nx - 1) / (side - 1))), ty = Math.max(1, Math.ceil((ny - 1) / (side - 1)));
  const cut = (n, t) => { const b = []; for (let k = 0; k <= t; k++) b.push(Math.round(k * (n - 1) / t)); return b; };
  const bx = cut(nx, tx), by = cut(ny, ty), tiles = [];
  for (let b = 0; b < ty; b++) for (let a = 0; a < tx; a++) tiles.push({ col: a, row: b, i0: bx[a], i1: bx[a + 1], j0: by[b], j1: by[b + 1] });
  return { tx, ty, tiles };
}

function fmtNum(v, dec) { const s = v.toFixed(dec); return /^-0\.?0*$/.test(s) ? s.slice(1) : s; }

// THE format: "x,y,z" + CRLF, '.' decimals, ASCII, no header, no BOM
function pointsToCSV(pts, o) {
  const dec = o.dec ?? 3, n = pts.length / 3, lines = new Array(n);
  for (let k = 0; k < n; k++) lines[k] = fmtNum(pts[3 * k] - o.e, dec) + ',' + fmtNum(pts[3 * k + 1] - o.n, dec) + ',' + fmtNum(pts[3 * k + 2] - (o.z || 0), dec);
  return n ? lines.join('\r\n') + '\r\n' : '';
}

const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(u) { let c = 0xFFFFFFFF; for (let i = 0; i < u.length; i++) c = CRC_TABLE[(c ^ u[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

function makeZip(files) { // store-only ZIP
  const enc = new TextEncoder(), parts = [], central = [];
  const d = new Date();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name), data = typeof f.data === 'string' ? enc.encode(f.data) : f.data, crc = crc32(data);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(10, time, true); h.setUint16(12, date, true);
    h.setUint32(14, crc, true); h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, name.length, true);
    parts.push(new Uint8Array(h.buffer), name, data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(12, time, true); c.setUint16(14, date, true);
    c.setUint32(16, crc, true); c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, name.length, true); c.setUint32(42, offset, true);
    central.push(new Uint8Array(c.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const cdSize = central.reduce((s, a) => s + a.length, 0);
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, cdSize, true); e.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(e.buffer)], { type: 'application/zip' });
}

function autoOrigin(rect) { return { e: Math.floor(rect.e0 / 100) * 100, n: Math.floor(rect.n0 / 100) * 100 }; }

function revitStepsText(o, files, tiled) {
  const f = files.length === 1 ? `"${files[0]}"` : `each of the ${files.length} CSV files in turn (one toposolid each – they share their edges and line up exactly)`;
  return [
    `Revit 2024 or newer: Massing & Site tab → Model Site panel → Toposolid drop-down → Create from Import → Specify Points File. Pick ${f} (file type "Comma delimited text"). In the Format dialog choose Meters → OK, pick a toposolid type, then Finish.`,
    `Revit 2023 or older: Massing & Site → Toposurface → Create from Import → Specify Points File, same file, Meters.`,
    `Georeference once per project: make the Internal Origin visible (VG → Model Categories → Site → Internal Origin), then Manage → Coordinates → Specify Coordinates at Point, click the internal origin and enter  North/South = ${o.n}   East/West = ${o.e}   Elevation = ${o.z || 0}   Angle = 0.`,
    `Check: a Spot Coordinate on the terrain (relative to Survey Point) should show real UTM values, e.g. E ${o.e + 50} / N ${o.n + 50}; Spot Elevations show real heights (DHHN2016 for German DGMs).`,
    ...(tiled ? [`Why tiles: Revit thins any single points file above 10,000 points down to 10,000.`] : [])
  ];
}

function analyzePointsCSV(raw) {
  const issues = [];
  let text = raw;
  if (text.charCodeAt(0) === 0xFEFF) { text = text.slice(1); issues.push(['warn', 'Starts with a UTF-8 byte-order mark (Excel adds this). Revit can misread the first line.']); }
  const lines = text.split(/\r\n|\n|\r/).filter(l => l.trim() !== '');
  if (!lines.length) return { issues: [['bad', 'The file is empty.']], rows: [], numCols: [] };
  const probe = lines.slice(0, 300);
  let delim = null;
  for (const dch of [';', '\t', ',', '|']) {
    const good = probe.filter(l => l.split(dch).length - 1 >= 2).length;
    if (good >= probe.length * 0.6) { delim = dch; break; }
  }
  const ws = delim === null;
  const splitL = l => (ws ? l.trim().split(/\s+/) : l.split(delim)).map(s => s.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1').trim());
  const decComma = delim !== ',' && probe.some(l => /\d,\d/.test(l));
  const re = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
  const num = s => { const t = decComma ? s.replace(',', '.') : s; return re.test(t) ? parseFloat(t) : NaN; };
  const rows = []; let header = 0, unreadable = 0, leading = true;
  for (const l of lines) {
    const v = splitL(l).map(num), nn = v.filter(x => x === x).length;
    if (nn >= 3) { rows.push(v); leading = false; } else if (leading) header++; else unreadable++;
  }
  if (!rows.length) return { issues: [...issues, ['bad', 'No line contains three numbers – Revit reports "No points were found".']], rows, numCols: [] };
  const ncol = Math.max(...rows.slice(0, 500).map(r => r.length));
  const numCols = [];
  for (let c = 0; c < ncol; c++) { const ok = rows.filter(r => r[c] === r[c]).length; if (ok >= rows.length * 0.9) numCols.push(c); }
  const stats = c => { let mn = Infinity, mx = -Infinity; for (const r of rows) { const v = r[c]; if (v === v) { if (v < mn) mn = v; if (v > mx) mx = v; } } return { mn, mx }; };
  // guess X,Y,Z
  let guess = numCols.slice(0, 3), pointNo = false, swapped = false;
  if (numCols.length >= 4) {
    const c0 = rows.slice(0, 2000).map(r => r[numCols[0]]);
    if (c0.every(v => Number.isInteger(v)) && new Set(c0).size === c0.length) { pointNo = true; guess = numCols.slice(1, 4); }
  }
  if (guess.length === 3) {
    const sx = stats(guess[0]), sy = stats(guess[1]);
    if (sx.mn > 1e6 && sy.mx < 1e6 && sy.mn > 1e5) { swapped = true; guess = [guess[1], guess[0], guess[2]]; }
  }
  const delimName = ws ? 'spaces/tabs' : delim === '\t' ? 'tabs' : `"${delim}"`;
  if (ws || delim !== ',') issues.push(['bad', `Values are separated by ${delimName}. Revit only reads commas – the classic result of saving from Excel with German regional settings, which writes semicolons.`]);
  if (decComma) issues.push(['bad', 'Numbers use a decimal comma (e.g. "85,32"). Revit needs a decimal point.']);
  if (header) issues.push(['warn', `${header} text line(s) at the top (header). Revit expects numbers only – remove them.`]);
  if (unreadable) issues.push(['warn', `${unreadable} line(s) further down could not be read as X,Y,Z.`]);
  if (pointNo) issues.push(['bad', 'The first column looks like point numbers. Revit takes the first three numbers on each line as X,Y,Z, so the point number became X.']);
  if (swapped) issues.push(['bad', 'Column order looks like Northing before Easting (survey PNEZ style). Revit needs X = Easting first.']);
  if (guess.length === 3 && numCols.length > 3 + (pointNo ? 1 : 0)) issues.push(['warn', 'There are extra columns after X,Y,Z. Revit ignores them; the repaired file drops them.']);
  let far = 0;
  for (const c of numCols.slice(0, 2)) { const s = stats(c); far = Math.max(far, Math.abs(s.mn), Math.abs(s.mx)); }
  if (far > 32000) issues.push(['bad', `Coordinates reach ${(far / 1000).toFixed(0)} km from 0,0 (real-world UTM values). Revit only models accurately within about 32 km (20 miles) of its internal origin, so the import fails or the surface breaks. Shift to local coordinates and georeference with Specify Coordinates at Point.`]);
  if (guess.length === 3) {
    const nd = rows.filter(r => r[guess[2]] <= -9000).length;
    if (nd) issues.push(['bad', `${nd} point(s) have nodata heights (−9999 or lower). They pull deep spikes into the surface.`]);
  }
  if (rows.length > 10000) issues.push(['warn', `${rows.length.toLocaleString('en')} points. Toposolid import thins any file above 10,000 points down to 10,000 – crop, coarsen, or split into tiles.`]);
  if (!issues.some(i => i[0] === 'bad')) issues.push(['ok', 'Structure looks importable: comma separated, decimal points, X,Y,Z first, local coordinates.']);
  return { issues, rows, numCols, guess, delim: delimName, decComma, header, pointNo, swapped, far };
}
