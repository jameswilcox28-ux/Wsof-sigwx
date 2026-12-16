#!/usr/bin/env node
// sigwx-relay.mjs - Ultimate WSOF SIGWX relay (draft, t115 groundwork).  Node 18+, no dependencies, NO keys, no secrets.
//
// Pulls the newest AWC "autosigwx" GeoJSON run (the data behind aviationweather.gov/sigwx, WAFS SIGWX, FL100+ only) and the Jeddah FIR (OEJD)
// SIGMETs, clips them to a box round OEKF and its 10 alternates, tests every feature against
//   - a 100 NM circle round OEKF, and
//   - a +/-50 NM corridor along each OEKF -> alternate leg,
// and writes ONE small CORS-friendly file (sigwx.json, ~20 KB) that the phone page fetches from a public static host.
//
//   node sigwx-relay.mjs [--out out/sigwx.json] [--cache cache] [--now 2026-12-09T06:30Z] [--day 2026-12-09]
//                        [--heartbeat-min 170] [--sigmet-file saved.json (test replay)] [--corridor 50] [--area 100] [--text out/sigwx.txt] [--quiet]
// Exit 0 = file written. Exit 2 = nothing usable (the old file is left untouched). Not for briefing: situational awareness only.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i < 0 ? d : (process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true); };
const NOW = arg('now', null) ? new Date(arg('now')) : new Date();
const CORR_NM = +arg('corridor', 50), AREA_NM = +arg('area', 100);
const OUT = path.resolve(HERE, arg('out', 'out/sigwx.json'));
const TXT = arg('text', null) ? path.resolve(HERE, arg('text')) : null;
const CACHE = path.resolve(HERE, arg('cache', 'cache'));
const QUIET = !!arg('quiet', false);
const LOCAL_H = 3;                       // Asia/Riyadh, UTC+3, no DST
const DAY_FROM_L = 6, DAY_TO_L = 18;     // the flying day 0600-1800L
fs.mkdirSync(CACHE, { recursive: true }); fs.mkdirSync(path.dirname(OUT), { recursive: true });

const BASE = 'https://aviationweather.gov/data/products/autosigwx/';
const SIGMET_URL = 'https://aviationweather.gov/api/data/isigmet?format=json';
const UA = { 'User-Agent': 'WSOF-sigwx-relay/1.0 (weather-only; KFAA training WSOF)' };
const LAYERS = ['CB', 'TURB', 'ICING', 'JET', 'VOLC', 'TC', 'RAD'];   // TROP is not needed for training levels

// ---- places: ARPs as in ultimate-wsof.html (NOTAM_OEKF_POS / NOTAM_ARP, GACA eAIP) ----
const dms = s => { const m = s.match(/(\d{2})(\d{2})(\d{2})N\s*(\d{3})(\d{2})(\d{2})E/); return { lat: +m[1] + m[2] / 60 + m[3] / 3600, lon: +m[4] + m[5] / 60 + m[6] / 3600 }; };
const OEKF = dms('260507N 0451148E');
const ALT = Object.fromEntries(Object.entries({
  OEGS: '261810N 0434627E', OESD: '275403N 0453141E', OERK: '245746N 0464229E', OEDM: '242659N 0440716E',
  OEPS: '240413N 0473344E', OEHL: '272623N 0414111E', OEAH: '251710N 0492910E', OEDR: '261551N 0500909E', OEPA: '282011N 0460737E',
  OESN: '242806N 0463901E'
}).map(([k, v]) => [k, dms(v)]));
const ALL = { OEKF, ...ALT };
// drawing box = every place +/- ~1 deg (covers the 50 NM corridors and the 100 NM circle), rounded to 0.5 deg
const rnd = (v, f) => Math[f](v * 2) / 2;
const BOX = {
  latMin: rnd(Math.min(...Object.values(ALL).map(p => p.lat)) - 1, 'floor'), latMax: rnd(Math.max(...Object.values(ALL).map(p => p.lat)) + 1, 'ceil'),
  lonMin: rnd(Math.min(...Object.values(ALL).map(p => p.lon)) - 1.1, 'floor'), lonMax: rnd(Math.max(...Object.values(ALL).map(p => p.lon)) + 1.1, 'ceil')
};

// ---- geometry: local equirectangular km round OEKF (fine below 600 km) ----
const KM_NM = 1.852, R = 6371.0088, lat0 = OEKF.lat * Math.PI / 180;
const prj = (lon, lat) => [(lon - OEKF.lon) * Math.PI / 180 * R * Math.cos(lat0), (lat - OEKF.lat) * Math.PI / 180 * R];
const prjC = c => prj(c[0], c[1]);
function segDist(p, a, b) { const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy; let t = L ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L : 0; t = Math.max(0, Math.min(1, t)); return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy)); }
function segX(a, b, c, d) { const o = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]); return o(a, b, c) * o(a, b, d) < 0 && o(c, d, a) * o(c, d, b) < 0; }
function inRing(p, ring) { let ins = false; for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) { const [xi, yi] = ring[i], [xj, yj] = ring[j]; if ((yi > p[1]) !== (yj > p[1]) && p[0] < (xj - xi) * (p[1] - yi) / (yj - yi) + xi) ins = !ins; } return ins; }
// distance (km) polyline s -> ring/line g ; 0 = touch, cross or inside (closed)
function dist(s, g, closed) {
  let best = Infinity;
  for (let i = 0; i < s.length - 1; i++) {
    for (let j = 0; j < g.length - 1; j++) {
      if (segX(s[i], s[i + 1], g[j], g[j + 1])) return 0;
      best = Math.min(best, segDist(s[i], g[j], g[j + 1]), segDist(s[i + 1], g[j], g[j + 1]), segDist(g[j], s[i], s[i + 1]), segDist(g[j + 1], s[i], s[i + 1]));
    }
    if (closed && (inRing(s[i], g) || inRing(s[i + 1], g))) return 0;
  }
  return best;
}
function distToArea(g, closed, centre, rKm) { // feature -> circle round centre
  if (closed && inRing(centre, g)) return 0;
  let best = Infinity;
  if (g.length === 1) best = Math.hypot(g[0][0] - centre[0], g[0][1] - centre[1]);
  for (let j = 0; j < g.length - 1; j++) best = Math.min(best, segDist(centre, g[j], g[j + 1]));
  return Math.max(0, best - rKm);
}
// Sutherland-Hodgman clip of a ring to the drawing box (lon/lat). Fine for drawing, concave shapes may keep thin edges on the box border.
function clipRing(ring) {
  const edges = [[0, BOX.lonMin, 1], [0, BOX.lonMax, -1], [1, BOX.latMin, 1], [1, BOX.latMax, -1]]; // [axis, limit, inside sign]
  let pts = ring.slice(0, ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1] ? -1 : undefined);
  for (const [ax, lim, sg] of edges) {
    const inp = pts; pts = [];
    for (let i = 0; i < inp.length; i++) {
      const a = inp[i], b = inp[(i + 1) % inp.length], ia = sg * (a[ax] - lim) >= 0, ib = sg * (b[ax] - lim) >= 0;
      const cut = () => { const t = (lim - a[ax]) / (b[ax] - a[ax]); return ax === 0 ? [lim, a[1] + t * (b[1] - a[1])] : [a[0] + t * (b[0] - a[0]), lim]; };
      if (ia && ib) pts.push(b); else if (ia && !ib) pts.push(cut()); else if (!ia && ib) { pts.push(cut()); pts.push(b); }
    }
    if (!pts.length) return [];
  }
  return pts;
}
function clipLine(line) { // Liang-Barsky per segment, returns array of polylines
  const out = []; let cur = null;
  for (let i = 0; i < line.length - 1; i++) {
    let [x0, y0] = line[i], [x1, y1] = line[i + 1], t0 = 0, t1 = 1; const dx = x1 - x0, dy = y1 - y0;
    const P = [-dx, dx, -dy, dy], Q = [x0 - BOX.lonMin, BOX.lonMax - x0, y0 - BOX.latMin, BOX.latMax - y0]; let ok = true;
    for (let k = 0; k < 4; k++) { if (P[k] === 0) { if (Q[k] < 0) ok = false; } else { const t = Q[k] / P[k]; if (P[k] < 0) { if (t > t1) ok = false; else if (t > t0) t0 = t; } else { if (t < t0) ok = false; else if (t < t1) t1 = t; } } }
    if (!ok) { cur = null; continue; }
    const a = [x0 + t0 * dx, y0 + t0 * dy], b = [x0 + t1 * dx, y0 + t1 * dy];
    if (!cur || t0 > 0) { cur = [a]; out.push(cur); }
    cur.push(b); if (t1 < 1) cur = null;
  }
  return out;
}
function simplify(pts, tolKm) { // Douglas-Peucker on lon/lat points, tolerance measured in km
  if (pts.length < 4) return pts;
  const P = pts.map(prjC), keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const st = [[0, pts.length - 1]];
  while (st.length) { const [i, j] = st.pop(); let md = -1, mi = -1; for (let k = i + 1; k < j; k++) { const d = segDist(P[k], P[i], P[j]); if (d > md) { md = d; mi = k; } } if (md > tolKm && mi > 0) { keep[mi] = 1; st.push([i, mi], [mi, j]); } }
  return pts.filter((_, k) => keep[k]);
}
const r2 = c => [Math.round(c[0] * 100) / 100, Math.round(c[1] * 100) / 100];
const dedupe = pts => pts.filter((p, i) => !i || p[0] !== pts[i - 1][0] || p[1] !== pts[i - 1][1]);
function gcBearing(a, b) { const f1 = a.lat * Math.PI / 180, f2 = b.lat * Math.PI / 180, dl = (b.lon - a.lon) * Math.PI / 180; return (Math.atan2(Math.sin(dl) * Math.cos(f2), Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl)) * 180 / Math.PI + 360) % 360; }
function gcNm(a, b) { const f1 = a.lat * Math.PI / 180, f2 = b.lat * Math.PI / 180, dl = (b.lon - a.lon) * Math.PI / 180; return 2 * R * Math.asin(Math.sqrt(Math.sin((f2 - f1) / 2) ** 2 + Math.cos(f1) * Math.cos(f2) * Math.sin(dl / 2) ** 2)) / KM_NM; }

// ---- time helpers ----
const pad = n => String(n).padStart(2, '0');
const ymd = d => d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate());
const iso = d => new Date(d).toISOString().replace(/:\d\d\.\d{3}Z$/, 'Z');
const lt = d => { const l = new Date(new Date(d).getTime() + LOCAL_H * 3600e3); return pad(l.getUTCHours()) + pad(l.getUTCMinutes()) + 'L'; };
const zt = d => { d = new Date(d); return pad(d.getUTCDate()) + '/' + pad(d.getUTCMonth() + 1) + ' ' + pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + 'Z'; };
const log = (...a) => { if (!QUIET) console.error(...a); };

// ---- fetch (retry 5xx, never retry 404 = "not published yet"); run files are immutable so a cached file never expires ----
async function get(url, name, maxAgeMs = Infinity) {
  const f = path.join(CACHE, name);
  if (fs.existsSync(f) && fs.statSync(f).size > 2 && Date.now() - fs.statSync(f).mtimeMs < maxAgeMs) return fs.readFileSync(f, 'utf8');
  let r;
  for (let k = 0; k < 3; k++) {
    try { r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30000) }); } catch (e) { if (k === 2) throw e; await new Promise(z => setTimeout(z, 1500 * (k + 1))); continue; }
    if (r.status < 500) break;
    await new Promise(z => setTimeout(z, 1500 * (k + 1)));
  }
  if (!r.ok) { const e = new Error(url.replace(/\?.*/, '') + ' -> HTTP ' + r.status); e.status = r.status; throw e; }
  const t = await r.text(); fs.writeFileSync(f + '.tmp', t); fs.renameSync(f + '.tmp', f); return t;
}
const gjUrl = (run, F, L) => `${BASE}${ymd(run)}/${ymd(run)}_${pad(run.getUTCHours())}_F${pad(F)}_sigwx_hi_${L}.geojson`;
const gjName = (run, F, L) => `${ymd(run)}_${pad(run.getUTCHours())}_F${pad(F)}_${L}.geojson`;
async function loadLayer(run, F, L) {
  const j = JSON.parse(await get(gjUrl(run, F, L), gjName(run, F, L)));
  if (!j || j.type !== 'FeatureCollection' || !Array.isArray(j.features)) throw new Error(L + ': not a FeatureCollection (AWC feed changed?)');
  return j.features;
}
async function latestRun() {
  const t = new Date(NOW); t.setUTCMinutes(0, 0, 0); t.setUTCHours(Math.floor(t.getUTCHours() / 6) * 6);
  for (let k = 0; k < 6; k++) {
    const run = new Date(t.getTime() - k * 6 * 3600e3);
    try { await get(gjUrl(run, 6, 'CB'), gjName(run, 6, 'CB')); return run; } catch (e) { if (e.status !== 404) throw e; }
  }
  throw new Error('no SIGWX run found in the last 36 h');
}

// ---- which flying day? 0600-1800L today; after 1800L the next day ----
const localNow = new Date(NOW.getTime() + LOCAL_H * 3600e3);
let dayStr = arg('day', null);
if (!dayStr || dayStr === true) { const d = new Date(localNow); if (d.getUTCHours() >= DAY_TO_L) d.setUTCDate(d.getUTCDate() + 1); dayStr = d.toISOString().slice(0, 10); }
const [Y, M, D] = dayStr.split('-').map(Number);
const dayFrom = new Date(Date.UTC(Y, M - 1, D, DAY_FROM_L - LOCAL_H)), dayTo = new Date(Date.UTC(Y, M - 1, D, DAY_TO_L - LOCAL_H));   // 03Z..15Z
// WAFS steps are 3-hourly on the hour: 03,06,09,12,15Z
const targets = []; for (let v = dayFrom.getTime(); v <= dayTo.getTime(); v += 3 * 3600e3) targets.push(new Date(v));

// ---- feature description ----
const num = v => (v == null || v === 'XXX' || v === '' || isNaN(+v)) ? null : +v;
const flTxt = (lo, hi) => (lo == null ? 'XXX' : 'FL' + lo) + '\u2013' + (hi == null ? 'XXX' : 'FL' + hi);
// Training levels (<= FL100): WAFS never shows below FL100, so only an open base (XXX) or a base at/below FL100 can reach them.
function describe(L, p) {
  p = p || {};
  const lo = num(p.base), hi = num(p.top), sev = p.severity === 'severe';
  switch (L) {
    case 'TURB': return { t: 'TURB', s: sev ? 'SEV' : 'MOD', lo, hi, low: lo == null || lo <= 100, al: sev && (lo == null || lo <= 100), txt: `${sev ? 'SEV' : 'MOD'} TURB ${flTxt(lo, hi)}` };
    case 'ICING': return { t: 'ICE', s: sev ? 'SEV' : 'MOD', lo, hi, low: lo == null || lo <= 100, al: sev && (lo == null || lo <= 100), txt: `${sev ? 'SEV' : 'MOD'} ICE ${flTxt(lo, hi)}` };
    case 'CB': return { t: 'CB', s: p.extent || '', lo, hi, low: lo == null || lo <= 100, al: true, txt: `${p.extent || ''} CB ${lo == null ? '' : 'base FL' + lo + ' '}tops ${hi == null ? 'XXX' : 'FL' + hi}`.replace(/\s+/g, ' ').trim() };
    case 'VOLC': return { t: 'VOLC', s: '', low: true, al: true, txt: 'volcano ' + (p.name || '') };
    case 'TC': return { t: 'TC', s: '', low: true, al: true, txt: 'tropical cyclone ' + (p.name || '') };
    case 'RAD': return { t: 'RAD', s: '', low: true, al: true, txt: 'radioactive material release' };
    case 'JET': { const f = Array.isArray(p.fleche) ? p.fleche : []; const hs = f.map(x => x.height).filter(x => x != null), sp = f.map(x => x.speed).filter(x => x != null);
      return { t: 'JET', s: '', lo: hs.length ? Math.min(...hs) : null, hi: hs.length ? Math.max(...hs) : null, spd: sp.length ? Math.max(...sp) : null, low: false, al: false, info: true,
        txt: `JET ${sp.length ? Math.max(...sp) + ' kt max' : ''}${hs.length ? ', FL' + Math.min(...hs) + (Math.min(...hs) === Math.max(...hs) ? '' : '\u2013FL' + Math.max(...hs)) : ''}` }; }
    default: return null;
  }
}
function geomOf(g) { // -> { pts (lon/lat), closed, kind }
  if (!g || !g.coordinates) return null;
  if (g.type === 'Polygon') return { pts: g.coordinates[0], closed: true };
  if (g.type === 'LineString') { const c = g.coordinates; return { pts: c, closed: c.length > 3 && c[0][0] === c[c.length - 1][0] && c[0][1] === c[c.length - 1][1] }; }
  if (g.type === 'Point') return { pts: [g.coordinates], closed: false, point: true };
  return null;
}
const bboxHit = pts => { let lo = 1e9, hi = -1e9, la = 1e9, LA = -1e9; for (const c of pts) { lo = Math.min(lo, c[0]); hi = Math.max(hi, c[0]); la = Math.min(la, c[1]); LA = Math.max(LA, c[1]); } return !(hi < BOX.lonMin || lo > BOX.lonMax || LA < BOX.latMin || la > BOX.latMax); };

const corrKm = CORR_NM * KM_NM, areaKm = AREA_NM * KM_NM, centre = prj(OEKF.lon, OEKF.lat);
const legs = Object.entries(ALT).map(([id, p]) => ({ id, a: [prj(OEKF.lon, OEKF.lat), prj(p.lon, p.lat)], nm: gcNm(OEKF, p), brg: gcBearing(OEKF, p) }));
// test one geometry against area + legs -> { a:bool, l:[ids], d:{id:nm} }
function touch(gm) {
  const g = gm.pts.map(prjC), r = { a: false, l: [], d: {} };
  r.a = distToArea(g, gm.closed, centre, areaKm) === 0;
  const ptOnly = g.length === 1;
  for (const lg of legs) {
    let dd; if (ptOnly) dd = segDist(g[0], lg.a[0], lg.a[1]); else dd = dist(lg.a, g, gm.closed);
    if (dd <= corrKm) { r.l.push(lg.id); r.d[lg.id] = Math.round(dd / KM_NM); }
  }
  return r;
}
function drawGeom(gm, tolKm) {
  if (gm.point) return { pt: r2(gm.pts[0]) };
  if (gm.closed) { const c = dedupe(simplify(clipRing(gm.pts), tolKm).map(r2)); return c.length >= 3 ? { poly: c } : null; }
  const parts = clipLine(gm.pts).map(l => dedupe(simplify(l, tolKm).map(r2))).filter(l => l.length >= 2);
  return parts.length ? { line: parts } : null;
}

// ---- main ----
const problems = [];
const run0 = await latestRun();
const runs = [run0, new Date(run0.getTime() - 6 * 3600e3), new Date(run0.getTime() - 12 * 3600e3)];
const steps = [];
for (const v of targets) {
  // newest run that has this valid time at T+6 .. T+48
  const run = runs.find(r => { const F = (v - r) / 3600e3; return F >= 6 && F <= 48; });
  if (!run) { problems.push(`no WAFS step for ${zt(v)}`); continue; }
  const F = (v - run) / 3600e3, st = { valid: iso(v), local: lt(v), run: iso(run), F, feats: [] };
  let okLayers = 0;
  for (const L of LAYERS) {
    let feats;
    try { feats = await loadLayer(run, F, L); okLayers++; } catch (e) { if (e.status === 404 && run !== run0) { /* older run file already removed */ } (st.err = st.err || []).push(L); problems.push(`${zt(v)} ${L}: ${e.message}`); continue; }
    for (const f of feats) {
      const gm = geomOf(f.geometry); if (!gm || !bboxHit(gm.pts)) continue;
      const d = describe(L, f.properties); if (!d) continue;
      const tc = touch(gm);
      const dr = drawGeom(gm, 3); if (!dr) continue;
      const o = { ...d, ...dr, area: tc.a, legs: tc.l };
      if (tc.l.length) o.d = tc.d;
      if (!d.info) o.near = tc.a || tc.l.length > 0;    // map decoration only (e.g. a CB 150 NM away still gets drawn, no alert)
      if (!(tc.a || tc.l.length)) { o.al = false; }       // an alert needs the feature to touch the area or a leg
      st.feats.push(o);
    }
  }
  if (!okLayers) st.err = ['ALL'];
  steps.push(st);
}
if (!steps.length || steps.every(s => s.err && s.err[0] === 'ALL')) { console.error('FAIL: no usable SIGWX steps\n' + problems.join('\n')); process.exit(2); }

// ---- SIGMETs: Jeddah FIR (OEJD) only ----
const fetchedAt = arg('now', null) ? NOW : new Date(); const nowS = fetchedAt.getTime() / 1000;
let sigmets = [], sigmetErr = null, sigmetStale = false;
try {
  const sf = arg('sigmet-file', null);   // test replay only
  const all = JSON.parse(sf ? fs.readFileSync(path.resolve(HERE, sf), 'utf8') : await get(SIGMET_URL, 'isigmet.json', 2 * 60e3));
  if (!Array.isArray(all)) throw new Error('isigmet: not an array');
  for (const s of all) {
    if (s.firId !== 'OEJD' && s.icaoId !== 'OEJD') continue;
    if (s.validTimeTo < nowS - 3600) continue;                      // ended more than 1 h ago
    if (s.validTimeFrom > dayTo.getTime() / 1000 + 6 * 3600) continue;
    const hz = String(s.hazard || '').toUpperCase(), q = String(s.qualifier || '').toUpperCase();
    const sevAlert = ['TS', 'VA', 'TC', 'DS', 'SS', 'RDOACT', 'RA'].includes(hz) || (['TURB', 'ICE', 'MTW'].includes(hz) && q === 'SEV');
    const pts = (s.coords || []).map(c => [c.lon, c.lat]);
    const item = { fir: s.firId || s.icaoId, series: s.seriesId, hazard: hz, qual: q, lo: s.base == null ? null : Math.round(s.base / 100), hi: s.top == null ? null : Math.round(s.top / 100),
      from: iso(s.validTimeFrom * 1000), to: iso(s.validTimeTo * 1000), sev: sevAlert, area: false, legs: [], low: s.base == null || s.base <= 10000, al: false };
    if (pts.length >= 3) {
      const gm = { pts, closed: true }, tc = touch(gm);
      item.area = tc.a; item.legs = tc.l; if (tc.l.length) item.d = tc.d;
      const dr = drawGeom(gm, 3); if (dr) Object.assign(item, dr);
    } else { item.nogeom = true; item.area = true; item.legs = legs.map(l => l.id); }   // no polygon in the feed: treat as the whole FIR
    item.al = item.sev && (item.area || item.legs.length > 0);
    item.txt = String(s.rawSigmet || '').replace(/\s+/g, ' ').trim().slice(0, 320);
    sigmets.push(item);
  }
} catch (e) {
  sigmetErr = e.message; problems.push('SIGMET: ' + e.message);
  try { const prev = JSON.parse(fs.readFileSync(OUT, 'utf8')); if (Array.isArray(prev.sigmets)) { sigmets = prev.sigmets.filter(x => Date.parse(x.to) > Date.now() - 3600e3); sigmetStale = true; } } catch (e2) { /* no previous file */ }
}

// ---- alert summary (text lines the page can show as-is) ----
const alerts = [];
for (const st of steps) {
  for (const f of st.feats) if (f.al) alerts.push({ k: 'sigwx', at: st.valid, text: `${f.txt}${f.area ? ' over OEKF area' : ''}${f.legs.length ? (f.area ? '; ' : ' ') + 'legs ' + f.legs.join(',') : ''}${f.low ? ' (reaches training levels)' : ''}` });
}
for (const s of sigmets) if (s.al) alerts.push({ k: 'sigmet', at: s.from, to: s.to, text: `OEJD SIGMET ${s.series} ${s.hazard}${s.qual ? ' ' + s.qual : ''} ${s.lo == null ? 'SFC' : 'FL' + s.lo}\u2013${s.hi == null ? 'XXX' : 'FL' + s.hi}${s.area ? ' over OEKF area' : ''}${s.legs.length && !s.nogeom ? '; legs ' + s.legs.join(',') : ''}` });

const out = {
  v: 1,
  source: 'aviationweather.gov autosigwx (WAFS SIGWX GeoJSON) + isigmet OEJD',
  note: 'WAFS SIGWX is FL100 and above only and is NOT for briefing. Situational awareness; TAF/METAR/SIGMET remain the low-level product.',
  fetched: iso(fetchedAt), run: iso(run0), day: dayStr, flyingDay: { from: iso(dayFrom), to: iso(dayTo) },
  corridorNm: CORR_NM, areaNm: AREA_NM, box: [BOX.lonMin, BOX.latMin, BOX.lonMax, BOX.latMax],
  places: Object.fromEntries(Object.entries(ALL).map(([k, p]) => [k, [Math.round(p.lon * 1000) / 1000, Math.round(p.lat * 1000) / 1000]])),
  legs: Object.fromEntries(legs.map(l => [l.id, [Math.round(l.brg), Math.round(l.nm)]])),
  steps, sigmets, alerts,
  sigmetFetched: sigmetErr ? null : iso(fetchedAt), sigmetStale: sigmetStale || undefined, sigmetError: sigmetErr || undefined,
  problems: problems.length ? problems.slice(0, 12) : undefined
};
const js = JSON.stringify(out);
// --heartbeat-min N: when nothing but the fetch timestamps changed and the existing file is younger than N minutes, leave it alone.
// (Keeps the git history small when a scheduler runs every hour; the file still gets rewritten at least every N minutes as a heartbeat.)
let unchanged = false;
const HB = +arg('heartbeat-min', 0);
if (HB > 0) {
  try {
    const prev = JSON.parse(fs.readFileSync(OUT, 'utf8')), strip = o => JSON.stringify({ ...o, fetched: 0, sigmetFetched: 0 });
    if (strip(prev) === strip(out) && Date.now() - Date.parse(prev.fetched) < HB * 60e3) unchanged = true;
  } catch (e) { /* no previous file */ }
}
if (!unchanged) { fs.writeFileSync(OUT + '.tmp', js); fs.renameSync(OUT + '.tmp', OUT); }
else log('unchanged within the heartbeat window; file left as is');

// ---- housekeeping: forget cached run files older than 3 days ----
for (const f of fs.readdirSync(CACHE)) { const p = path.join(CACHE, f); if (Date.now() - fs.statSync(p).mtimeMs > 3 * 86400e3) fs.unlinkSync(p); }

// ---- human summary ----
const L = [];
L.push(`SIGWX relay ${zt(fetchedAt)} (${lt(fetchedAt)}) | run ${zt(run0)} | flying day ${dayStr} 0600-1800L | corridor +/-${CORR_NM} NM, area ${AREA_NM} NM | ${js.length} bytes`);
for (const st of steps) {
  const fs_ = st.feats.filter(f => !f.info && (f.area || f.legs.length));
  L.push(`\n${zt(st.valid)} (${st.local}) T+${st.F} run ${zt(st.run)}${st.err ? '  MISSING LAYERS: ' + st.err.join(',') : ''}`);
  const uniq = (arr) => [...new Set(arr)];
  const area = uniq(st.feats.filter(f => f.area && !f.info).map(f => (f.al ? '! ' : f.low ? '\u26A0 ' : '') + f.txt));
  L.push('  OEKF area: ' + (area.length ? area.join('; ') : 'nil forecast'));
  for (const lg of legs) {
    const a = st.feats.filter(f => !f.info && f.legs.includes(lg.id)).map(f => (f.al ? '! ' : f.low ? '\u26A0 ' : '') + f.txt + (f.d[lg.id] ? ` (${f.d[lg.id]} NM off)` : ''));
    L.push(`  ${lg.id} ${Math.round(lg.brg)}\u00B0/${Math.round(lg.nm)}NM: ` + (a.length ? uniq(a).join('; ') : 'nil'));
  }
  void fs_;
}
L.push('\nOEJD SIGMETs: ' + (sigmets.length ? '' : 'none'));
for (const s of sigmets) L.push(`  ${s.series} ${s.hazard} ${s.qual} ${s.lo == null ? 'SFC' : 'FL' + s.lo}-${s.hi == null ? 'XXX' : 'FL' + s.hi} ${zt(s.from)}-${zt(s.to)}${s.al ? '  ALERT' : ''}${s.nogeom ? ' (no polygon)' : ''}`);
L.push('\nAlerts: ' + (alerts.length ? '' : 'none')); for (const a of alerts) L.push('  ! ' + a.text);
if (problems.length) L.push('\nProblems:\n  ' + problems.join('\n  '));
const txt = L.join('\n'); if (TXT) fs.writeFileSync(TXT, txt + '\n'); console.log(txt);
