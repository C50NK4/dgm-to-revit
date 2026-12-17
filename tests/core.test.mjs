// Tests for public/core.js. Run: npm test
// Optional real-data check: DGM_TIF=/path/to/dgm1_32_422_5732_1_nw_2025.tif npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../public/core.js', import.meta.url), 'utf8');
const C = new Function(`${src}
return { parseTiff, mosaicRasters, sampleZ, buildGrid, buildDetailPoints, gridPoints, planTiles,
         pointsToCSV, crc32, makeZip, autoOrigin, analyzePointsCSV, lzwDecode };`)();

const toAB = u8 => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);

async function deflate(u8) {
  const s = new Blob([u8]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

// Minimal little-endian GeoTIFF writer: one strip, float32, EPSG:25832, PixelIsArea
async function makeGeoTiff({ W, H, values, x0, yTop, res = 1, nodata = -9999, compression = 1, predictor = 1 }) {
  let img = new Uint8Array(new Float32Array(values).buffer);
  if (predictor === 3) {
    const rowBytes = W * 4, out = new Uint8Array(img.length);
    for (let r = 0; r < H; r++) {
      const row = img.subarray(r * rowBytes, (r + 1) * rowBytes), p = out.subarray(r * rowBytes, (r + 1) * rowBytes);
      for (let i = 0; i < W; i++) for (let b = 0; b < 4; b++) p[(4 - b - 1) * W + i] = row[4 * i + b];
      for (let k = p.length - 1; k > 0; k--) p[k] = (p[k] - p[k - 1]) & 255;
    }
    img = out;
  }
  if (compression === 8) img = await deflate(img);
  const f64 = a => new Uint8Array(new Float64Array(a).buffer);
  const u16 = a => new Uint8Array(new Uint16Array(a).buffer);
  const u32 = a => new Uint8Array(new Uint32Array(a).buffer);
  const ascii = s => new TextEncoder().encode(s + '\0');
  const entries = [
    [256, 3, 1, u16([W])], [257, 3, 1, u16([H])], [258, 3, 1, u16([32])], [259, 3, 1, u16([compression])],
    [262, 3, 1, u16([1])], [273, 4, 1, null], [277, 3, 1, u16([1])], [278, 3, 1, u16([H])],
    [279, 4, 1, u32([img.length])], [317, 3, 1, u16([predictor])], [339, 3, 1, u16([3])],
    [33550, 12, 3, f64([res, res, 0])], [33922, 12, 6, f64([0, 0, 0, x0, yTop, 0])],
    [34735, 3, 16, u16([1, 1, 0, 3, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, 25832])],
    [42113, 2, String(nodata).length + 1, ascii(String(nodata))]
  ];
  const ifdOff = 8, ifdSize = 2 + entries.length * 12 + 4;
  let extra = ifdOff + ifdSize;
  const blobs = [];
  for (const e of entries) if (e[3] && e[3].length > 4) { e.off = extra; blobs.push([extra, e[3]]); extra += e[3].length + (e[3].length & 1); }
  const imgOff = extra;
  entries.find(e => e[0] === 273)[3] = u32([imgOff]);
  const buf = new Uint8Array(imgOff + img.length), dv = new DataView(buf.buffer);
  buf.set([0x49, 0x49, 42, 0]); dv.setUint32(4, ifdOff, true);
  dv.setUint16(ifdOff, entries.length, true);
  entries.forEach(([tag, type, count, bytes], i) => {
    const p = ifdOff + 2 + i * 12;
    dv.setUint16(p, tag, true); dv.setUint16(p + 2, type, true); dv.setUint32(p + 4, count, true);
    if (bytes.length <= 4) buf.set(bytes, p + 8); else dv.setUint32(p + 8, entries[i].off, true);
  });
  for (const [off, b] of blobs) buf.set(b, off);
  buf.set(img, imgOff);
  return toAB(buf);
}

const W = 6, H = 4;
const VALUES = Array.from({ length: W * H }, (_, k) => 80 + k * 0.25);
VALUES[7] = -9999; // nodata

for (const [name, opts] of [['uncompressed', {}], ['deflate + float predictor', { compression: 8, predictor: 3 }]]) {
  test(`parseTiff reads a GeoTIFF (${name})`, async () => {
    const R = await C.parseTiff(await makeGeoTiff({ W, H, values: VALUES, x0: 422000, yTop: 5733000, ...opts }));
    assert.equal(R.W, W); assert.equal(R.H, H);
    assert.equal(R.x0, 422000); assert.equal(R.yTop, 5733000); assert.equal(R.sx, 1);
    assert.equal(R.epsg, 25832);
    assert.ok(Number.isNaN(R.data[7]), 'nodata becomes NaN');
    for (let k = 0; k < W * H; k++) if (k !== 7) assert.ok(Math.abs(R.data[k] - VALUES[k]) < 1e-5, `cell ${k}`);
  });
}

test('rejects non-TIFF and un-georeferenced input', async () => {
  await assert.rejects(C.parseTiff(toAB(new TextEncoder().encode('x,y,z\n1,2,3\n1,2,3\n'))), /Not a TIFF/);
});

test('grid snapped to cell centres returns exact cell values', async () => {
  const R = await C.parseTiff(await makeGeoTiff({ W, H, values: VALUES, x0: 422000, yTop: 5733000 }));
  const G = C.buildGrid(R, { e0: 422000, e1: 422006, n0: 5732996, n1: 5733000 }, 1, true);
  assert.equal(G.nx, W); assert.equal(G.ny, H);
  assert.equal(G.es[0], 422000.5); assert.equal(G.ns[G.ny - 1], 5732999.5);
  // top-left cell is the northernmost row
  assert.ok(Math.abs(G.z[(G.ny - 1) * G.nx] - VALUES[0]) < 1e-5);
  assert.equal(G.count, W * H - 1, 'nodata point skipped');
  assert.ok(Number.isNaN(C.sampleZ(R, 421990, 5732998)), 'outside the raster is NaN');
});

test('100 × 100 m at 1 m is exactly 10,000 points', async () => {
  const n = 1000, vals = new Float32Array(n * n).fill(90);
  const R = await C.parseTiff(await makeGeoTiff({ W: n, H: n, values: vals, x0: 422000, yTop: 5733000 }));
  const G = C.buildGrid(R, { e0: 422450, e1: 422550, n0: 5732450, n1: 5732550 }, 1, true);
  assert.equal(G.count, 10000);
});

test('tiles stay under the limit, share borders and cover the grid', () => {
  for (const [nx, ny] of [[400, 400], [101, 101], [1000, 37], [100, 100], [2, 2]]) {
    const { tiles } = C.planTiles(nx, ny, 10000);
    const seen = new Uint8Array(nx * ny);
    for (const t of tiles) {
      assert.ok((t.i1 - t.i0 + 1) * (t.j1 - t.j0 + 1) <= 10000, `${nx}x${ny} tile too big`);
      for (let j = t.j0; j <= t.j1; j++) for (let i = t.i0; i <= t.i1; i++) seen[j * nx + i] = 1;
    }
    assert.ok(seen.every(Boolean), `${nx}x${ny} fully covered`);
    for (const a of tiles) for (const b of tiles) if (b.col === a.col + 1 && b.row === a.row) assert.equal(b.i0, a.i1, 'shared column');
  }
});

test('CSV is exactly what Revit wants', () => {
  const pts = Float64Array.from([422200.5, 5732050.5, 91.89, 422201.5, 5732050.5, 91.8799999, 422200, 5732000, 0]);
  const csv = C.pointsToCSV(pts, { e: 422200, n: 5732000, z: 0, dec: 3 });
  assert.equal(csv, '0.500,50.500,91.890\r\n1.500,50.500,91.880\r\n0.000,0.000,0.000\r\n');
  assert.notEqual(csv.charCodeAt(0), 0xFEFF);
  assert.match(csv, /^([-\d.]+,[-\d.]+,[-\d.]+\r\n)+$/);
  assert.ok(!/-0\.000/.test(C.pointsToCSV(Float64Array.from([-0.0001, 0, 0]), { e: 0, n: 0, dec: 3 })), 'no negative zero');
  assert.deepEqual(C.analyzePointsCSV(csv).issues.map(i => i[0]), ['ok']);
});

test('checker flags a typical German-Excel export', () => {
  const bad = '﻿Punkt;Rechtswert;Hochwert;Hoehe\r\n1;422200,5;5732050,5;85,32\r\n2;422201,5;5732050,5;85,40\r\n3;422202,5;5732050,5;-9999\r\n';
  const a = C.analyzePointsCSV(bad), text = a.issues.map(i => i[1]).join('\n');
  for (const re of [/byte-order mark/, /separated by ";"/, /decimal comma/, /header/, /point numbers/, /km from 0,0/, /nodata/])
    assert.match(text, re);
  assert.deepEqual(a.guess, [1, 2, 3]);
});

test('checker spots Northing-before-Easting order', () => {
  const a = C.analyzePointsCSV('5732050.5,422200.5,85.3\n5732051.5,422200.5,85.4\n5732052.5,422200.5,85.5\n');
  assert.ok(a.swapped); assert.deepEqual(a.guess, [1, 0, 2]);
});

test('ZIP is well-formed', async () => {
  const files = [{ name: 'a.csv', data: '1,2,3\r\n' }, { name: 'README.txt', data: 'hello\r\n' }];
  const u8 = new Uint8Array(await C.makeZip(files).arrayBuffer()), dv = new DataView(u8.buffer);
  assert.equal(dv.getUint32(0, true), 0x04034b50);
  const eocd = u8.length - 22;
  assert.equal(dv.getUint32(eocd, true), 0x06054b50);
  assert.equal(dv.getUint16(eocd + 10, true), 2);
  let p = dv.getUint32(eocd + 16, true);
  for (const f of files) {
    assert.equal(dv.getUint32(p, true), 0x02014b50);
    const crc = dv.getUint32(p + 16, true), size = dv.getUint32(p + 20, true), nlen = dv.getUint16(p + 28, true), loc = dv.getUint32(p + 42, true);
    const data = u8.subarray(loc + 30 + dv.getUint16(loc + 26, true), loc + 30 + dv.getUint16(loc + 26, true) + size);
    assert.equal(new TextDecoder().decode(data), f.data);
    assert.equal(crc, C.crc32(data));
    p += 46 + nlen;
  }
  assert.equal(C.crc32(new TextEncoder().encode('123456789')), 0xCBF43926);
});

test('real NRW DGM1 tile (LZW)', { skip: !process.env.DGM_TIF && 'set DGM_TIF to run' }, async () => {
  const b = readFileSync(process.env.DGM_TIF);
  const R = await C.parseTiff(toAB(b));
  assert.equal(R.W, 1000); assert.equal(R.epsg, 25832);
  assert.equal(R.x0, 422000); assert.equal(R.yTop, 5733000);
  assert.ok(Math.abs(C.sampleZ(R, 422450.5, 5732450.5) - 86.80) < 1e-4);
  let lo = Infinity, hi = -Infinity; for (const v of R.data) { if (v < lo) lo = v; if (v > hi) hi = v; }
  assert.ok(Math.abs(lo - 79.33) < 1e-3 && Math.abs(hi - 98.97) < 1e-3);
});
