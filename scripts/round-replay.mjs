#!/usr/bin/env node
// Scorely replay: ricostruisce una gara colpo per colpo sopra le mappe delle buche.
//
// Uso:
//   node scripts/round-replay.mjs --course korean --round 2026-12-04
//   node scripts/round-replay.mjs --course korean --round 2026-12-04 --standalone   # immagini incluse nel file
//
// Ingressi:  data/<course>/holes.json            (mappe + omografia H spazio-buca -> pixel)
//            data/<course>/rounds/<round>.json   (colpi raccontati, export da Supabase)
//            data/<course>/rounds/<round>.overrides.json  (facoltativo: correzioni a mano per colpo)
// Uscite:    data/<course>/rounds/<round>.replay.json  (posizioni ricostruite)
//            data/<course>/replay-<round>.html
//
// Nota: non c'è GPS. Le posizioni sono ricostruite dal testo dei colpi (distanze dette o dedotte,
// "a destra", "in acqua", "bordo green"...) e dalla distanza media del giocatore per bastone.
// Spazio buca: a = yard lungo la linea tee->bandiera (0 = tee, L = buca), l = yard laterali (+ = destra).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
  return acc;
}, []));
const COURSE = args.course || 'korean';
const ROUND = args.round;
if (!ROUND) { console.error('Manca --round (es. 2026-12-04)'); process.exit(1); }

const DIR = path.join(ROOT, 'data', COURSE);
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'courses', `${COURSE}.json`), 'utf8'));
const maps = JSON.parse(fs.readFileSync(path.join(DIR, 'holes.json'), 'utf8'));
const round = JSON.parse(fs.readFileSync(path.join(DIR, 'rounds', `${ROUND}.json`), 'utf8'));
const ovFile = path.join(DIR, 'rounds', `${ROUND}.overrides.json`);
const overrides = fs.existsSync(ovFile) ? JSON.parse(fs.readFileSync(ovFile, 'utf8')) : {};

// ---------- motore di ricostruzione ----------
const num = (re, t) => { const m = t.match(re); return m ? +m[1] : null; };
const has = (re, t) => re.test(t);

function sideOf(t) {
  if (/\bdestra\b/.test(t)) return 1;
  if (/\bsinistra\b/.test(t)) return -1;
  return 0;
}

// Posizione della bandiera sul green, da dettato o da correzione a mano.
// Default: centro del green. Esempi: "bandiera corta a sinistra", "bandiera in fondo a destra",
// "bandiera quasi a bordo nel lato basso", "pin davanti". ("altezza bandiera" riguarda la palla, non conta.)
function pinOf(h, greenR, ovPin) {
  const texts = ovPin ? ['bandiera ' + ovPin] : h.shots.map((s) => (s.text || '').toLowerCase()).concat((h.note || '').toLowerCase());
  for (const t of texts) {
    const m = t.match(/(?<!altezza )(?:bandiera|pin|asta)\b([^.;()]*)/);
    if (!m) continue;
    const d = m[1].replace(/bordo green/g, '');
    let fa = 0, fl = 0;
    if (/cort|davanti|avanti|bass|inferior|in basso|front/.test(d)) fa = -1;
    if (/lung|in fondo|dietro|alt[ao]\b|superior|in alto|back/.test(d)) fa = 1;
    if (/sinistr/.test(d)) fl = -1;
    if (/destr/.test(d)) fl = 1;
    if (!fa && !fl) continue;
    const k = /bordo|limite|estrem/.test(d) ? 0.8 : 0.5;
    return { pos: [fa * k * greenR, fl * k * greenR], desc: m[0].trim() };
  }
  return { pos: [0, 0], desc: 'centro del green' };
}

// Ritorna la lista di movimenti della palla per una buca
function rebuildHole(h, clubAvg, ov = {}, pin = [0, 0]) {
  const L = h.yd + pin[0], P1 = pin[1], hole = [L, P1];
  let pos = [0, 0];
  let lastHazard = null; // punto dove la palla è finita in acqua / fuori
  const moves = [];
  let expected = 1;
  const dist = (p, q) => Math.hypot(q[0] - p[0], q[1] - p[1]);

  h.shots.forEach((s, idx) => {
    const t = (s.text || '').toLowerCase();
    const club = s.club || null;
    const next = h.shots[idx + 1];
    const nextIsPutt = next && ((next.club || '') === 'Putter' || /\bputt\b/.test((next.text || '').toLowerCase()));
    const o = ov[s.n] || {};

    if (s.n > expected) { // colpi non raccontati prima di questo
      moves.push({ kind: 'gap', from: pos, to: pos, label: s.n - expected === 1 ? `colpo ${expected} non raccontato` : `colpi ${expected}-${s.n - 1} non raccontati` });
    }
    expected = s.n + 1;

    // posizione di partenza detta ("da 125 yard")
    if (s.start_yd != null && o.from == null) {
      const d = dist(pos, hole);
      pos = d > 1 ? [L - (L - pos[0]) * s.start_yd / d, pos[1] * s.start_yd / d] : [L - s.start_yd, 0];
    }
    if (o.from) pos = o.from;
    const from = pos;

    // --- penalità / drop ---
    if (/penalit/.test(t)) {
      const base = lastHazard || pos;
      const drop = o.to || [Math.max(0, base[0] - 6), base[1] * 0.35];
      moves.push({ kind: 'penalty', n: s.n, club, text: s.text, from: base, to: drop });
      pos = drop; lastHazard = null;
      return;
    }

    // --- putt ---
    if (club === 'Putter' || /\bputt\b/.test(t)) {
      let to;
      if (/in buca/.test(t)) to = hole;
      else {
        let left = 2;
        if (/due centimetri|centimetr/.test(t)) left = 0.15;
        else if (/quasi in buca|vicino|a una yard/.test(t)) left = 1;
        else if (/putt lungo/.test(t)) left = 2.5;
        const s0 = Math.sign(pos[1]) || 1;
        to = [L + left * 0.7, P1 - s0 * left * 0.5];
      }
      if (o.to) to = o.to;
      moves.push({ kind: 'putt', n: s.n, club, text: s.text, from, to });
      pos = to;
      return;
    }

    // --- colpo pieno / approccio ---
    const rem0 = dist(pos, hole);
    let to = null, water = false, long = /\blung[oa]\b/.test(t) && !/putt lungo/.test(t);
    const side = sideOf(t);
    const strong = /troppo a (destra|sinistra)|sotto gli alberi|sotto un albero|fuori|bosco|alberi|fairway della buca|(?<!quasi )in acqua/.test(t);
    const onGreen = /in green|sul green/.test(t), fringe = /bordo green/.test(t);

    if (/in buca/.test(t)) to = hole;
    if (!to && /(?<!quasi )in acqua/.test(t)) water = true;

    // distanza dalla buca dopo il colpo (R), con segno: + corto, - lungo
    let R = null, latMag;
    if (s.end_yd != null) R = s.end_yd;
    else if (num(/\ba (\d+)(?:-\d+)? yard dalla buca/, t) != null) R = num(/\ba (\d+)(?:-\d+)? yard dalla buca/, t);
    else if (onGreen) R = /lontano/.test(t) ? 14 : num(/\ba (\d+) yard/, t) ?? (/decina di yard/.test(t) ? 10 : 7);
    else if (/lato opposto/.test(t)) { R = 12; long = true; }
    else if (fringe) R = 12;
    else if (/altezza bandiera/.test(t)) R = 0;
    else if (/approcc/.test(t)) R = /toppat/.test(t) ? 6 : /lung/.test(t) ? 4 : /morbid/.test(t) ? 2 : 3;
    else if (s.shot_yd != null) { R = rem0 - s.shot_yd; if (R < 0) { long = true; R = -R; } }
    else {
      let d = club && clubAvg[club] ? clubAvg[club] : null;
      if (d == null) d = water && h.par === 3 ? L * 0.85 : /toppettin/.test(t) ? 90 : /bosco/.test(t) ? 120 : Math.min(rem0 * 0.6, 160);
      if (/toppettin/.test(t)) d = Math.min(d, 90);
      else if (/(?<!non )toppat/.test(t)) d *= 0.55;
      if (/shank/.test(t)) d *= 0.45;
      if (/banana|slice|hook/.test(t)) d *= 0.85;
      if (!club && long) { R = 12; d = null; }
      if (R != null) { /* già deciso */ }
      else if (nextIsPutt && !water) { R = long ? 8 : 6; }
      else { R = rem0 - d; if (R < 0) { long = true; R = -R; } }
    }
    if (/\bcort[oa]\b/.test(t)) long = false;

    // laterale
    if (/centro fairway|\bdritt/.test(t) && !/fuori/.test(t)) latMag = 0;
    else if (/lato opposto/.test(t)) latMag = null;
    else if (R != null && R <= 20 && !strong) latMag = fringe ? 9 : onGreen ? 4 : /altezza bandiera/.test(t) ? 14 : 6;
    else if (strong) latMag = 32;
    else if (/shank/.test(t)) latMag = 25;
    else if (/bunker/.test(t)) latMag = 16;
    else latMag = /un po'/.test(t) ? 10 : 20;

    if (!to) {
      let l;
      if (latMag === null) { l = -Math.sign(pos[1] || 1) * 8; long = !long ? true : long; }
      else l = (side || (/shank/.test(t) ? 1 : strong ? 1 : 0)) * latMag;
      if (/altezza bandiera/.test(t) && R <= 15) to = [L, P1 + (l || 14 * (side || 1))];
      else {
        const along = Math.abs(l) < R ? Math.sqrt(R * R - l * l) : R * 0.5;
        to = [long ? L + along : L - along, P1 + l];
      }
      if (water && h.par === 3 && !side) to = [L * 0.85, 0];
    }
    if (o.to) to = o.to;
    const mv = { kind: rem0 < 40 ? 'chip' : 'full', n: s.n, club, text: s.text, from, to };
    if (water) { mv.water = true; lastHazard = to; }
    else if (/fuori/.test(t)) { mv.out = true; lastHazard = to; }
    moves.push(mv);
    pos = to;
  });

  // la palla deve finire in buca: colpi mancanti
  if (dist(pos, hole) > 0.01) {
    const missing = h.score - (expected - 1);
    moves.push({ kind: 'gap', from: pos, to: hole, label: missing > 0 ? `${missing} colp${missing === 1 ? 'o' : 'i'} non raccontat${missing === 1 ? 'o' : 'i'}` : 'fino in buca' });
  }
  return moves;
}

const r1 = (p) => p.map((v) => Math.round(v * 10) / 10);
const replay = {
  date: round.date, course: cfg.name, tee: round.tee_color, handicap: round.handicap,
  total_score: round.total_score, total_stableford: round.total_stableford,
  verified: cfg.review?.ok || [],
  holes: round.holes.map((h) => {
    const m = maps.find((x) => x.n === h.n);
    const ovH = overrides[h.n] || {};
    const pin = pinOf(h, m.green_r_yd || 13, ovH.pin);
    const moves = rebuildHole(h, round.club_avg_yd || {}, ovH, pin.pos)
      .map((mv) => ({ ...mv, from: r1(mv.from), to: r1(mv.to) }));
    return { n: h.n, par: h.par, yd: h.yd, hs: m?.hs, score: h.score, pts: h.pts, putts: h.putts,
      img: m.img, w: m.w, h: m.h, H: m.H, len_yd: m.len_yd, tilt: m.tilt,
      pin: r1([h.yd + pin.pos[0], pin.pos[1]]), pin_desc: pin.desc, moves };
  }),
};
fs.writeFileSync(path.join(DIR, 'rounds', `${ROUND}.replay.json`), JSON.stringify(replay, null, 1));

// ---------- pagina HTML ----------
const tpl = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'replay.html'), 'utf8');
let data = replay;
if (args.standalone) {
  data = { ...replay, holes: replay.holes.map((h) => ({ ...h,
    img: 'data:image/jpeg;base64,' + fs.readFileSync(path.join(DIR, h.img)).toString('base64') })) };
}
const html = tpl.replace('/*__DATA__*/null', JSON.stringify(data));
const outName = `replay-${ROUND}${args.standalone ? '-standalone' : ''}.html`;
fs.writeFileSync(path.join(DIR, outName), html);
console.log(`Scritto data/${COURSE}/${outName}`);
for (const h of replay.holes) {
  console.log(`buca ${String(h.n).padStart(2)} (${h.score}): ` + h.moves.map((m) => m.kind === 'gap' ? `[${m.label}]`
    : `${m.n}${m.kind[0]}→(${m.to[0]},${m.to[1]})${m.water ? '💧' : ''}`).join(' '));
}
