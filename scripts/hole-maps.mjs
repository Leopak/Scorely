#!/usr/bin/env node
// Scorely replay: mappe satellitari per buca, orientate tee in basso / green in alto.
//
// Uso:
//   node scripts/hole-maps.mjs --course korean                 # tutto: geo + render + contact sheet
//   node scripts/hole-maps.mjs --course korean --holes 2       # solo la buca 2
//   node scripts/hole-maps.mjs --course korean --holes 1-9 --provider esri
//   node scripts/hole-maps.mjs --course korean --steps geo     # solo coordinate
//   node scripts/hole-maps.mjs --course korean --debug         # salva anche le immagini di controllo
//
// Dati di partenza: courses/<course>.json (buche, tee/green segnati a mano, relazione OSM).
// Uscite: data/<course>/holes-geo.json, buca{n}.jpg, holes.json, contact-sheet.html

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { getProvider } from './lib/providers.mjs';
import { detectGreens } from './lib/greens.mjs';

// Dietro un proxy HTTPS il fetch di Node lo usa solo con NODE_USE_ENV_PROXY=1: rilancio con quella variabile.
if ((process.env.HTTPS_PROXY || process.env.https_proxy) && !process.env.NODE_USE_ENV_PROXY) {
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit', env: { ...process.env, NODE_USE_ENV_PROXY: '1' } });
  process.exit(r.status ?? 1);
}

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------- parametri ----------
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
  return acc;
}, []));
const COURSE = args.course || 'korean';
const STEPS = String(args.steps || 'geo,render,sheet').split(',');
const DEBUG = !!args.debug;
const OUT_W = 720;                       // larghezza JPEG finale
const VIEW = { width: 504, height: 778 }; // viewport CSS (telefono verticale)
const DSF = 2;                            // deviceScaleFactor
const JPEG_Q = 75;
const FRAME = { yTee: 0.86, yGreen: 0.12 }; // tee nel quarto basso, green nel quinto alto
const PITCH = { default: 45, par3: 35 };
const OVERPASS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass-api.de/api/interpreter',
];

const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'courses', `${COURSE}.json`), 'utf8'));
const PROVIDER = getProvider(args.provider || cfg.provider || 'esri');
const OUT = path.join(ROOT, 'data', COURSE);
const CACHE = path.join(ROOT, '.cache');
fs.mkdirSync(OUT, { recursive: true });

function parseHoles(spec) {
  if (!spec || spec === true) return cfg.holes.map((h) => h.n);
  return String(spec).split(',').flatMap((p) => {
    const [a, b] = p.split('-').map(Number);
    return b ? Array.from({ length: b - a + 1 }, (_, i) => a + i) : [a];
  });
}
const HOLES = parseHoles(args.holes);

// ---------- geometria ----------
const R = 6371008.8;
const toRad = (d) => (d * Math.PI) / 180;
function distM(a, b) { // punti [lat,lng]
  const dLat = toRad(b[0] - a[0]), dLng = toRad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function bearingDeg(a, b) { // [lat,lng]
  const f1 = toRad(a[0]), f2 = toRad(b[0]), dl = toRad(b[1] - a[1]);
  const y = Math.sin(dl) * Math.cos(f2);
  const x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}
const mean = (pts) => [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];
const round6 = (p) => p.map((v) => Math.round(v * 1e6) / 1e6);
// Punto a distanza d (m) con rilevamento brg (gradi) da p [lat,lng]
function destPoint(p, brg, d) {
  const f1 = toRad(p[0]), l1 = toRad(p[1]), t = toRad(brg), dr = d / R;
  const f2 = Math.asin(Math.sin(f1) * Math.cos(dr) + Math.cos(f1) * Math.sin(dr) * Math.cos(t));
  const l2 = l1 + Math.atan2(Math.sin(t) * Math.sin(dr) * Math.cos(f1), Math.cos(dr) - Math.sin(f1) * Math.sin(f2));
  return [(f2 * 180) / Math.PI, (l2 * 180) / Math.PI];
}
// "Spazio buca" in yard: a = lungo la linea tee->green, l = laterale (+ a destra guardando il green)
function holeToLatLng(tee, brg, a, l) {
  return destPoint(destPoint(tee, brg, a * 0.9144), brg + 90, l * 0.9144);
}
// Omografia 3x3 (h33 = 1) da 4 coppie di punti: terreno piano -> immagine
function homography(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  for (let c = 0; c < 8; c++) { // eliminazione di Gauss con pivot
    let piv = c; for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
    [A[c], A[piv]] = [A[piv], A[c]]; [b[c], b[piv]] = [b[piv], b[c]];
    for (let r = 0; r < 8; r++) if (r !== c) { const f = A[r][c] / A[c][c]; for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k]; b[r] -= f * b[c]; }
  }
  const h = b.map((v, i) => v / A[i][i]);
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1].map((v) => +v.toPrecision(10));
}
// Punta del poligono: media dei vertici entro r metri dal vertice estremo
const tip = (poly, extreme, r = 20) => mean(poly.filter((p) => distM(p, extreme) <= r));

// ---------- 1. OSM ----------
async function overpass(query) {
  for (const url of OVERPASS) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: query }),
          headers: { 'User-Agent': 'scorely-prototype/0.1' } });
        const txt = await res.text();
        if (res.ok && txt.trim().startsWith('{')) return JSON.parse(txt);
        console.warn(`  overpass ${new URL(url).host}: HTTP ${res.status}, riprovo`);
      } catch (e) { console.warn(`  overpass ${new URL(url).host}: ${e.cause?.code || e.message}`); }
      await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
    }
  }
  throw new Error('Overpass non raggiungibile');
}

async function loadOsm() {
  const file = path.join(OUT, 'osm.json');
  if (fs.existsSync(file) && !args['refresh-osm']) return JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!cfg.osm?.relation) return { elements: [] };
  console.log('OSM: scarico gli elementi golf del campo…');
  const q = `[out:json][timeout:90];rel(${cfg.osm.relation});map_to_area->.a;(nwr["golf"](area.a););out geom tags;`;
  const data = await overpass(q);
  fs.writeFileSync(file, JSON.stringify(data, null, 1));
  return data;
}

function geomOf(el) { // -> [[lat,lng],...]
  if (el.geometry) return el.geometry.map((p) => [p.lat, p.lon]);
  if (el.members) return el.members.flatMap((m) => (m.geometry || []).map((p) => [p.lat, p.lon]));
  return [];
}

// Costruisce tee/green per ogni buca. Priorità: punto manuale > golf=hole > poligono fairway.
function buildGeo(osm) {
  const holesLines = {}, fairways = {}, greens = [];
  const nameRe = new RegExp(cfg.osm?.fairwayName || 'fairway\\s*(\\d+)', 'i');
  for (const el of osm.elements) {
    const t = el.tags || {};
    if (t.golf === 'hole' && t.ref) holesLines[+t.ref] = geomOf(el);
    if (t.golf === 'green') greens.push(mean(geomOf(el)));
    if (t.golf === 'fairway') {
      const m = (t.name || t.ref || '').match(nameRe) || (t.ref && [null, t.ref]);
      if (m) fairways[+m[1]] = geomOf(el);
    }
  }
  const manual = cfg.manual || {};
  const res = {};
  // primo passaggio: quello che si sa con certezza
  for (const h of cfg.holes) {
    const n = h.n, r = { n, notes: [] };
    const mt = manual.tees?.[n], mg = manual.greens?.[n];
    if (holesLines[n]) {
      const g = holesLines[n];
      r.tee = g[0]; r.green = g[g.length - 1]; r.src = { tee: 'osm-hole', green: 'osm-hole' };
      const near = greens.filter((c) => distM(c, r.green) < 40).sort((a, b) => distM(a, r.green) - distM(b, r.green));
      if (near[0]) { r.green = near[0]; r.src.green = 'osm-green'; }
      if (near.length > 1 && distM(near[0], near[1]) < 60) r.notes.push('due green vicini');
    }
    if (fairways[n]) r.poly = fairways[n];
    if (mt) { r.tee = mt; (r.src ||= {}).tee = 'manuale'; }
    if (mg) { r.green = mg; (r.src ||= {}).green = 'manuale'; }
    if (r.poly && r.tee && !r.green) {
      const far = r.poly.reduce((best, p) => (distM(p, r.tee) > distM(best, r.tee) ? p : best));
      r.green = tip(r.poly, far); r.src.green = 'stima-fairway';
    }
    res[n] = r;
  }
  // secondo passaggio: buche senza tee -> estremi del fairway, verso scelto dalla sequenza
  const ends = (poly) => {
    let best = [0, null, null];
    for (const a of poly) for (const b of poly) { const d = distM(a, b); if (d > best[0]) best = [d, a, b]; }
    return [tip(poly, best[1]), tip(poly, best[2])];
  };
  for (let pass = 0; pass < 3; pass++) {
    for (const h of cfg.holes) {
      const r = res[h.n];
      if (r.tee || !r.poly) continue;
      const [a, b] = ends(r.poly);
      const prev = res[h.n - 1]?.green, next = res[h.n + 1]?.tee;
      const score = (tee, green) => (prev ? distM(prev, tee) : 0) + (next ? distM(green, next) : 0);
      if (!prev && !next && pass < 2) continue;
      const [tee, green] = score(a, b) <= score(b, a) ? [a, b] : [b, a];
      r.tee = tee; r.green = green;
      r.src = { tee: 'stima-fairway', green: 'stima-fairway' };
      r.notes.push('tee e verso stimati dal fairway OSM: da verificare');
    }
  }
  const out = [];
  for (const h of cfg.holes) {
    const r = res[h.n];
    if (!r.tee || !r.green) { out.push({ n: h.n, tee: r.tee || null, green: r.green || null, src: r.src, notes: [...r.notes, 'dati mancanti'] }); continue; }
    const yd = h.yards?.[cfg.teeColor];
    const dYd = distM(r.tee, r.green) / 0.9144;
    if (yd && (dYd < yd * 0.8 || dYd > yd * 1.12)) r.notes.push(`distanza tee-green ${Math.round(dYd)} yd contro ${yd} yd in carta`);
    out.push({ n: h.n, tee: round6(r.tee), green: round6(r.green), src: r.src, dist_yd: Math.round(dYd), notes: r.notes, ...(r.poly ? { fairway: r.poly.map(round6) } : {}) });
  }
  return out;
}

// ---------- 2-4. render ----------
async function render(geo) {
  const { chromium } = require('playwright');
  const browser = await chromium.launch({ args: ['--ignore-gpu-blocklist', '--enable-unsafe-swiftshader'] });
  const ctx = await browser.newContext({ viewport: VIEW, deviceScaleFactor: DSF });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (/error/i.test(m.text())) console.warn('  [page]', m.text()); });
  // Le tile passano da qui: cache su disco + header CORS per MapLibre.
  const tileHosts = PROVIDER.tiles.map((t) => new URL(t.replace(/[{}]/g, '')).host);
  await page.route((u) => tileHosts.includes(u.host), async (route) => {
    const u = new URL(route.request().url());
    const key = path.join(CACHE, 'tiles', PROVIDER.name, (u.pathname + u.search).replace(/[^\w.=-]+/g, '_'));
    let body, type = 'image/jpeg';
    if (fs.existsSync(key)) body = fs.readFileSync(key);
    else {
      // fetch di Node (passa dal proxy di sistema), non route.fetch
      let resp;
      for (let i = 0; i < 3 && !resp; i++) {
        try { resp = await fetch(u.href, { headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36' } }); }
        catch { await new Promise((r) => setTimeout(r, 1000)); }
      }
      if (!resp || !resp.ok) return route.fulfill({ status: resp ? resp.status : 502, headers: { 'access-control-allow-origin': '*' } });
      body = Buffer.from(await resp.arrayBuffer()); type = resp.headers.get('content-type') || type;
      fs.mkdirSync(path.dirname(key), { recursive: true }); fs.writeFileSync(key, body);
    }
    route.fulfill({ status: 200, body, headers: { 'content-type': type, 'access-control-allow-origin': '*', 'cache-control': 'max-age=86400' } });
  });
  await page.goto(pathToFileURL(path.join(ROOT, 'scripts', 'lib', 'render.html')).href);
  await page.evaluate((p) => window.initMap(p), { tiles: PROVIDER.tiles, tileSize: PROVIDER.tileSize, maxzoom: PROVIDER.maxzoom, attribution: PROVIDER.attribution });

  const holesFile = path.join(OUT, 'holes.json');
  const existing = fs.existsSync(holesFile) ? JSON.parse(fs.readFileSync(holesFile, 'utf8')) : [];
  const byN = Object.fromEntries(existing.map((h) => [h.n, h]));
  const scale = OUT_W / VIEW.width;
  const report = [];

  for (const n of HOLES) {
    const g = geo.find((x) => x.n === n), h = cfg.holes.find((x) => x.n === n);
    if (!g?.tee || !g?.green) { console.warn(`buca ${n}: tee/green mancanti, salto`); continue; }
    const pitch = h.par === 3 ? PITCH.par3 : PITCH.default;
    const ll = (p) => [p[1], p[0]];
    const cam = await page.evaluate((o) => window.solveCamera(o), { tee: ll(g.tee), green: ll(g.green), pitch, ...FRAME });
    await page.evaluate(() => window.waitIdle());
    await page.waitForTimeout(300);
    const [teePx, greenPx] = await page.evaluate((pts) => window.projectAll(pts), [ll(g.tee), ll(g.green)]);
    // controllo: il fairway sta dentro l'inquadratura?
    const issues = [...(g.notes || [])];
    if (g.fairway) {
      const px = await page.evaluate((pts) => window.projectAll(pts), g.fairway.map(ll));
      const out = px.filter(([x, y]) => x < 0 || x > VIEW.width || y < 0 || y > VIEW.height).length;
      if (out) issues.push(`${out}/${px.length} punti del fairway fuori inquadratura`);
    }
    const shot = await page.screenshot({ type: 'png' });
    const img = `buca${n}.jpg`;
    const { info } = await sharp(shot).resize({ width: OUT_W }).jpeg({ quality: JPEG_Q, mozjpeg: true })
      .toFile(path.join(OUT, img)).then((info) => ({ info }));
    const P = (p) => [Math.round(p[0] * scale), Math.round(p[1] * scale)];
    // Omografia spazio-buca (yard) -> pixel dell'immagine finale, per animare i colpi
    const lenYd = distM(g.tee, g.green) / 0.9144, brgTG = bearingDeg(g.tee, g.green);
    const srcPts = [[0, -40], [0, 40], [lenYd, -40], [lenYd, 40]];
    const dstPts = (await page.evaluate((pts) => window.projectAll(pts), srcPts.map(([a, l]) => ll(holeToLatLng(g.tee, brgTG, a, l)))))
      .map(([x, y]) => [x * scale, y * scale]);
    const H = homography(srcPts, dstPts);
    byN[n] = { n, par: h.par, yd: h.yards?.[cfg.teeColor] ?? null, hs: h.hs, img, w: info.width, h: info.height,
      tee: P(teePx), flag: P(greenPx), heading: Math.round(cam.bearing * 10) / 10, tilt: pitch,
      len_yd: Math.round(lenYd), H, ...(g.green_r_m ? { green_r_yd: Math.round(g.green_r_m / 0.9144) } : {}) };
    console.log(`buca ${n}: heading ${byN[n].heading}°, tilt ${pitch}°, zoom ${cam.zoom.toFixed(2)}, centro al ${(cam.f * 100).toFixed(0)}%  tee ${byN[n].tee}  flag ${byN[n].flag}${issues.length ? '  ⚠ ' + issues.join('; ') : ''}`);
    report.push({ n, issues });

    if (DEBUG) { // immagine di controllo con fairway OSM e punti
      const fc = { type: 'FeatureCollection', features: [
        ...(g.fairway ? [{ type: 'Feature', geometry: { type: 'LineString', coordinates: g.fairway.map(ll) } }] : []),
        { type: 'Feature', properties: { color: '#ffffff' }, geometry: { type: 'Point', coordinates: ll(g.tee) } },
        { type: 'Feature', properties: { color: '#ff3b30' }, geometry: { type: 'Point', coordinates: ll(g.green) } },
      ] };
      await page.evaluate((f) => window.setDebug(f), fc);
      await page.evaluate(() => window.waitIdle());
      const dbg = path.join(CACHE, 'check'); fs.mkdirSync(dbg, { recursive: true });
      await sharp(await page.screenshot()).resize({ width: OUT_W }).jpeg({ quality: 80 }).toFile(path.join(dbg, `buca${n}-check.jpg`));
      await page.evaluate(() => window.clearDebug());
    }
  }
  await browser.close();
  const list = Object.values(byN).sort((a, b) => a.n - b.n);
  fs.writeFileSync(holesFile, '[\n' + list.map((x) => ' ' + JSON.stringify(x)).join(',\n') + '\n]\n');
  return report;
}

// ---------- 5. contact sheet ----------
function contactSheet(geo) {
  const holes = JSON.parse(fs.readFileSync(path.join(OUT, 'holes.json'), 'utf8'));
  const notes = Object.fromEntries(geo.map((g) => [g.n, g.notes || []]));
  const cards = holes.map((h) => `
  <figure class="card">
    <div class="pic">
      <img src="${h.img}" alt="Buca ${h.n}" loading="lazy">
      <svg viewBox="0 0 ${h.w} ${h.h}" preserveAspectRatio="none">
        <rect x="${h.tee[0] - 9}" y="${h.tee[1] - 9}" width="18" height="18" fill="#fff" stroke="#000" stroke-width="2"/>
        <line x1="${h.flag[0]}" y1="${h.flag[1]}" x2="${h.flag[0]}" y2="${h.flag[1] - 46}" stroke="#fff" stroke-width="4"/>
        <path d="M${h.flag[0]} ${h.flag[1] - 46} l30 10 l-30 10z" fill="#ff3b30"/>
        <circle cx="${h.flag[0]}" cy="${h.flag[1]}" r="5" fill="#fff"/>
      </svg>
    </div>
    <figcaption><b>Buca ${h.n}</b> · par ${h.par} · ${h.yd} yd · HS ${h.hs}<br><small>${h.heading}° · tilt ${h.tilt}°</small>
    ${(notes[h.n] || []).length ? `<div class="warn">⚠ ${notes[h.n].join('<br>⚠ ')}</div>` : ''}</figcaption>
  </figure>`).join('');
  const html = `<!DOCTYPE html>
<html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${cfg.name}: controllo buche</title>
<style>
 body{margin:0;font:14px/1.35 system-ui,sans-serif;background:#111;color:#eee}
 h1{font-size:17px;margin:12px}
 .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px;padding:0 10px 20px}
 .card{margin:0;background:#1c1c1e;border-radius:10px;overflow:hidden}
 .pic{position:relative}
 .pic img{display:block;width:100%;height:auto}
 .pic svg{position:absolute;inset:0;width:100%;height:100%}
 figcaption{padding:6px 8px}
 small{color:#aaa}.warn{color:#ffcc00;font-size:12px;margin-top:4px}
</style></head><body>
<h1>${cfg.name}: ${holes.length} buche</h1>
<div class="grid">${cards}</div>
</body></html>`;
  fs.writeFileSync(path.join(OUT, 'contact-sheet.html'), html);
}

// ---------- main ----------
// Sposta il green stimato sul centro del green visibile nell'immagine (se non segnato a mano).
// Fra i candidati sceglie quello con distanza dal tee più vicina alle yard in carta,
// davanti al tee e non troppo lontano dalla stima.
async function refineGreens(geo) {
  const prov = getProvider(cfg.greenDetectProvider || 'esri');
  fs.mkdirSync(path.join(CACHE, 'greens'), { recursive: true });
  for (const g of geo) {
    if (!g.tee || !g.green || g.src?.green === 'manuale') continue;
    const h = cfg.holes.find((x) => x.n === g.n), yd = h.yards?.[cfg.teeColor];
    const cands = await detectGreens({ provider: prov, cacheDir: CACHE, center: g.green, radiusM: 80,
      debugFile: DEBUG ? path.join(CACHE, 'greens', `g${g.n}.jpg`) : undefined });
    const brg0 = bearingDeg(g.tee, g.green);
    let best = null;
    for (const c of cands) {
      const p = [c.lat, c.lng], dYd = distM(g.tee, p) / 0.9144;
      const dAng = Math.abs(((bearingDeg(g.tee, p) - brg0 + 540) % 360) - 180);
      if (dAng > 30 || dYd < 40) continue;
      // lontano dalla stima: accettato solo se torna con le yard in carta
      if (distM(p, g.green) > 45 && !(yd && Math.abs(dYd - yd) < 25)) continue;
      // tee segnato a mano: conta la distanza in carta; tee stimato: conta la vicinanza alla fine del fairway
      const teeOk = g.src?.tee === 'manuale' || g.src?.tee === 'osm-hole';
      const cost = (teeOk ? 1 : 0.3) * Math.abs(dYd - (yd || dYd)) + (teeOk ? 0.6 : 2) * distM(p, g.green) + 1.5 * dAng;
      if (!best || cost < best.cost) best = { ...c, cost, dYd };
    }
    if (best) {
      g.green = round6([best.lat, best.lng]); g.src.green = 'immagine'; g.green_r_m = best.rM;
      g.dist_yd = Math.round(best.dYd);
      g.notes = (g.notes || []).filter((x) => !/^distanza tee-green/.test(x));
      if (yd && (best.dYd < yd * 0.85 || best.dYd > yd * 1.12)) g.notes.push(`distanza tee-green ${Math.round(best.dYd)} yd contro ${yd} yd in carta`);
      if (cands.filter((c) => distM([c.lat, c.lng], g.green) < 70).length > 1) g.notes.push('altro green vicino: controllare');
    } else {
      // ripiego: punta del fairway arretrata di un raggio di green verso il tee
      g.green = round6(destPoint(g.green, bearingDeg(g.green, g.tee), 12)); g.src.green = 'stima-fairway-12m';
      g.dist_yd = Math.round(distM(g.tee, g.green) / 0.9144);
      g.notes = (g.notes || []).filter((x) => !/^distanza tee-green/.test(x));
      if (yd && (g.dist_yd < yd * 0.85 || g.dist_yd > yd * 1.12)) g.notes.push(`distanza tee-green ${g.dist_yd} yd contro ${yd} yd in carta`);
      g.notes.push('green non riconosciuto nell\'immagine: stima dalla fine del fairway');
    }
  }
  return geo;
}

const geoFile = path.join(OUT, 'holes-geo.json');
let geo;
if (STEPS.includes('geo') || !fs.existsSync(geoFile)) {
  geo = await refineGreens(buildGeo(await loadOsm()));
  // holes-geo.json: formato richiesto + campi diagnostici (src, notes, dist_yd)
  fs.writeFileSync(geoFile, '[\n' + geo.map(({ fairway, ...g }) => ' ' + JSON.stringify(g)).join(',\n') + '\n]\n');
  for (const g of geo) console.log(`geo buca ${String(g.n).padStart(2)}: tee ${g.tee} (${g.src?.tee}) → green ${g.green} (${g.src?.green}) ${g.dist_yd ?? '?'} yd${g.notes?.length ? '  ⚠ ' + g.notes.join('; ') : ''}`);
} else {
  geo = JSON.parse(fs.readFileSync(geoFile, 'utf8'));
  const osm = await loadOsm(); // per i controlli di inquadratura servono i poligoni
  const full = buildGeo(osm);
  geo = geo.map((g) => ({ ...g, fairway: full.find((x) => x.n === g.n)?.fairway }));
}
if (STEPS.includes('render')) await render(geo);
if (STEPS.includes('sheet') && fs.existsSync(path.join(OUT, 'holes.json'))) contactSheet(geo);
