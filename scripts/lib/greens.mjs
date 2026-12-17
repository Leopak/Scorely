// Riconoscimento automatico dei green dall'immagine satellitare (vista dall'alto).
// Un green irrigato è un'area verde chiara, liscia e compatta: più chiara degli alberi,
// più verde del fairway secco, senza la texture delle chiome.
// Ritorna i candidati (centro, area, raggio) intorno a un punto stimato.

import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const Z = 18;
const TILE = 256;
const lon2x = (lon, z) => ((lon + 180) / 360) * 2 ** z * TILE;
const lat2y = (lat, z) => { const r = (lat * Math.PI) / 180; return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z * TILE; };
const x2lon = (x, z) => (x / (2 ** z * TILE)) * 360 - 180;
const y2lat = (y, z) => { const n = Math.PI - (2 * Math.PI * y) / (2 ** z * TILE); return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))); };

async function getTile(provider, cacheDir, x, y, z) {
  const url = provider.tiles[(x + y) % provider.tiles.length].replace('{x}', x).replace('{y}', y).replace('{z}', z);
  const u = new URL(url);
  const key = path.join(cacheDir, 'tiles', provider.name, (u.pathname + u.search).replace(/[^\w.=-]+/g, '_'));
  if (fs.existsSync(key)) return fs.readFileSync(key);
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 scorely-prototype' } });
      if (r.ok) { const b = Buffer.from(await r.arrayBuffer()); fs.mkdirSync(path.dirname(key), { recursive: true }); fs.writeFileSync(key, b); return b; }
    } catch { /* riprova */ }
    await new Promise((res) => setTimeout(res, 800));
  }
  return null;
}

// Mosaico RGB di raggio radiusM intorno a [lat,lng]
async function mosaic(provider, cacheDir, center, radiusM) {
  const z = Math.min(Z, provider.maxzoom);
  const mpp = (156543.03392 * Math.cos((center[0] * Math.PI) / 180)) / 2 ** z;
  const cx = lon2x(center[1], z), cy = lat2y(center[0], z), rp = Math.ceil(radiusM / mpp);
  const x0 = Math.floor(cx - rp), y0 = Math.floor(cy - rp), W = 2 * rp, H = 2 * rp;
  const comps = [];
  for (let tx = Math.floor(x0 / TILE); tx <= Math.floor((x0 + W) / TILE); tx++)
    for (let ty = Math.floor(y0 / TILE); ty <= Math.floor((y0 + H) / TILE); ty++) {
      const b = await getTile(provider, cacheDir, tx, ty, z);
      if (b) comps.push({ input: await sharp(b).resize(TILE, TILE).toBuffer(), left: tx * TILE - Math.floor(x0 / TILE) * TILE, top: ty * TILE - Math.floor(y0 / TILE) * TILE });
    }
  const bx = Math.floor(x0 / TILE) * TILE, by = Math.floor(y0 / TILE) * TILE;
  const bigW = (Math.floor((x0 + W) / TILE) - Math.floor(x0 / TILE) + 1) * TILE, bigH = (Math.floor((y0 + H) / TILE) - Math.floor(y0 / TILE) + 1) * TILE;
  const big = await sharp({ create: { width: bigW, height: bigH, channels: 3, background: '#000' } }).composite(comps).png().toBuffer();
  const { data } = await sharp(big).extract({ left: x0 - bx, top: y0 - by, width: W, height: H }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, W, H, x0, y0, z, mpp };
}

export async function detectGreens({ provider, cacheDir, center, radiusM = 70, debugFile }) {
  const { data, W, H, x0, y0, z, mpp } = await mosaic(provider, cacheDir, center, radiusM);
  const N = W * H;
  const R = new Float32Array(N), G = new Float32Array(N), B = new Float32Array(N), L = new Float32Array(N);
  for (let i = 0; i < N; i++) { R[i] = data[3 * i]; G[i] = data[3 * i + 1]; B[i] = data[3 * i + 2]; L[i] = (R[i] + G[i] + B[i]) / 3; }
  // texture: deviazione standard locale della luminosità (finestra 5x5)
  const tex = new Float32Array(N), k = 2;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let s = 0, s2 = 0, n = 0;
    for (let dy = -k; dy <= k; dy++) for (let dx = -k; dx <= k; dx++) {
      const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
      const v = L[yy * W + xx]; s += v; s2 += v * v; n++;
    }
    tex[y * W + x] = Math.sqrt(Math.max(0, s2 / n - (s / n) ** 2));
  }
  // luminosità degli alberi/acqua come riferimento: i green sono più chiari della vegetazione scura
  const exg = (i) => 2 * G[i] - R[i] - B[i];
  const mask = new Uint8Array(N);
  for (let i = 0; i < N; i++) mask[i] = exg(i) > 22 && G[i] > R[i] && L[i] > 85 && tex[i] < 9 ? 1 : 0;
  // pulizia: apertura morfologica 1 px
  const er = new Uint8Array(N);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) { const i = y * W + x; er[i] = mask[i] && mask[i - 1] && mask[i + 1] && mask[i - W] && mask[i + W] ? 1 : 0; }
  const op = new Uint8Array(N);
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) { const i = y * W + x; op[i] = er[i] || er[i - 1] || er[i + 1] || er[i - W] || er[i + W] ? 1 : 0; }
  // componenti connesse
  const lab = new Int32Array(N); let nl = 0; const comps = [];
  for (let i = 0; i < N; i++) {
    if (!op[i] || lab[i]) continue;
    nl++; const st = [i]; lab[i] = nl; let n = 0, sx = 0, sy = 0, minx = 1e9, maxx = -1, miny = 1e9, maxy = -1;
    while (st.length) {
      const j = st.pop(), x = j % W, y = (j / W) | 0; n++; sx += x; sy += y;
      minx = Math.min(minx, x); maxx = Math.max(maxx, x); miny = Math.min(miny, y); maxy = Math.max(maxy, y);
      for (const q of [j - 1, j + 1, j - W, j + W]) if (q >= 0 && q < N && op[q] && !lab[q] && Math.abs((q % W) - x) <= 1) { lab[q] = nl; st.push(q); }
    }
    const area = n * mpp * mpp;
    const bw = (maxx - minx + 1) * mpp, bh = (maxy - miny + 1) * mpp;
    const fill = n / ((maxx - minx + 1) * (maxy - miny + 1));
    if (area < 120 || area > 2500) continue; // green tipico 300-1000 m²
    if (Math.max(bw, bh) / Math.min(bw, bh) > 2.6 || fill < 0.45) continue; // compatto
    const cx = sx / n, cy = sy / n;
    comps.push({ id: nl, lat: y2lat(y0 + cy, z), lng: x2lon(x0 + cx, z), areaM2: Math.round(area), rM: Math.round(Math.sqrt(area / Math.PI) * 10) / 10, fill: Math.round(fill * 100) / 100, px: [cx, cy] });
  }
  if (debugFile) {
    const out = Buffer.from(data);
    for (let i = 0; i < N; i++) if (op[i]) { out[3 * i] = Math.min(255, out[3 * i] * 0.4 + 150); out[3 * i + 1] = out[3 * i + 1] * 0.5; out[3 * i + 2] = Math.min(255, out[3 * i + 2] * 0.4 + 150); }
    const svg = `<svg width="${W}" height="${H}">${comps.map((c) => `<circle cx="${c.px[0]}" cy="${c.px[1]}" r="4" fill="yellow"/><text x="${c.px[0] + 6}" y="${c.px[1]}" fill="yellow" font-size="12">${c.areaM2}</text>`).join('')}<circle cx="${W / 2}" cy="${H / 2}" r="5" fill="none" stroke="red" stroke-width="2"/></svg>`;
    await sharp(out, { raw: { width: W, height: H, channels: 3 } }).composite([{ input: Buffer.from(svg) }]).jpeg({ quality: 80 }).toFile(debugFile);
  }
  return comps;
}
