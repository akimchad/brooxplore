// Cuts Brooklyn out of an OpenStreetMap .osm.pbf extract and writes one JSON file per game tile,
// shaped like the game's own Overpass answer (same filters, same element layout), so parseOSM reads it unchanged.
// usage: node pbf2tiles.mjs <file.osm.pbf> <tiles.json> <outDir>
import fs from 'node:fs';
import zlib from 'node:zlib';

const [PBF, TILES, OUT] = process.argv.slice(2);
const LAT0 = 40.65, LON0 = -73.95, M_LAT = 110574, M_LON = 111320 * Math.cos(LAT0 * Math.PI / 180), TILE = 700;
const tiles = JSON.parse(fs.readFileSync(TILES, 'utf8'));
const tileSet = new Set(tiles.map(t => t[0] + ',' + t[1]));
let tx0 = 1e9, tx1 = -1e9, tz0 = 1e9, tz1 = -1e9;
for (const [x, z] of tiles) { tx0 = Math.min(tx0, x); tx1 = Math.max(tx1, x); tz0 = Math.min(tz0, z); tz1 = Math.max(tz1, z); }
// lat/lon window that holds nodes we keep on the first pass: the tile area plus ~6 km
const MARGIN = 6000;
const latMax = LAT0 - (tz0 * TILE - MARGIN) / M_LAT, latMin = LAT0 - ((tz1 + 1) * TILE + MARGIN) / M_LAT;
const lonMin = LON0 + (tx0 * TILE - MARGIN) / M_LON, lonMax = LON0 + ((tx1 + 1) * TILE + MARGIN) / M_LON;
const E7 = v => Math.round(v * 1e7);
const W = { latMin: E7(latMin), latMax: E7(latMax), lonMin: E7(lonMin), lonMax: E7(lonMax) };

/* ───────── minimal protobuf / PBF reader ───────── */
class R {
  constructor(buf, pos = 0, end = buf.length) { this.b = buf; this.p = pos; this.e = end; }
  varint() { const b = this.b; let x = 0, s = 1, c; do { c = b[this.p++]; x += (c & 0x7f) * s; s *= 128; } while (c & 0x80); return x; }
  svarint() { const n = this.varint(); return n % 2 ? -(n + 1) / 2 : n / 2; }
  bytes() { const l = this.varint(), s = this.p; this.p += l; return [s, this.p]; }
  skip(wt) { if (wt === 0) this.varint(); else if (wt === 2) { const l = this.varint(); this.p += l; } else if (wt === 1) this.p += 8; else if (wt === 5) this.p += 4; else throw new Error('wire ' + wt); }
}
function packed(buf, [s, e], signed, delta) {
  const r = new R(buf, s, e), out = []; let acc = 0;
  while (r.p < r.e) { const v = signed ? r.svarint() : r.varint(); if (delta) { acc += v; out.push(acc); } else out.push(v); }
  return out;
}
function* blocks(file) {
  const fd = fs.openSync(file, 'r'), hdr = Buffer.alloc(4); let pos = 0;
  const size = fs.fstatSync(fd).size;
  while (pos < size) {
    fs.readSync(fd, hdr, 0, 4, pos); const hl = hdr.readUInt32BE(0); pos += 4;
    const hb = Buffer.alloc(hl); fs.readSync(fd, hb, 0, hl, pos); pos += hl;
    let type = '', ds = 0; const r = new R(hb);
    while (r.p < r.e) { const k = r.varint(), f = k >> 3, wt = k & 7; if (f === 1) { const [s, e] = r.bytes(); type = hb.toString('utf8', s, e); } else if (f === 3) ds = r.varint(); else r.skip(wt); }
    const bb = Buffer.alloc(ds); fs.readSync(fd, bb, 0, ds, pos); pos += ds;
    if (type !== 'OSMData') continue;
    const br = new R(bb); let data = null;
    while (br.p < br.e) { const k = br.varint(), f = k >> 3, wt = k & 7; if (f === 1) { const [s, e] = br.bytes(); data = bb.subarray(s, e); } else if (f === 3) { const [s, e] = br.bytes(); data = zlib.inflateSync(bb.subarray(s, e)); } else if (f >= 4 && f <= 7 && wt === 2) throw new Error('unsupported compression ' + f); else br.skip(wt); }
    yield data;
  }
  fs.closeSync(fd);
}
// walks one PrimitiveBlock, calling the handlers that are given
function readBlock(buf, h) {
  const r = new R(buf), groups = []; let strs = [], gran = 100, latOff = 0, lonOff = 0;
  while (r.p < r.e) {
    const k = r.varint(), f = k >> 3, wt = k & 7;
    if (f === 1) { const [s, e] = r.bytes(), sr = new R(buf, s, e); while (sr.p < sr.e) { const kk = sr.varint(); if (kk >> 3 === 1) { const [a, b] = sr.bytes(); strs.push(buf.toString('utf8', a, b)); } else sr.skip(kk & 7); } }
    else if (f === 2) groups.push(r.bytes());
    else if (f === 17) gran = r.varint(); else if (f === 19) latOff = r.varint(); else if (f === 20) lonOff = r.varint();
    else r.skip(wt);
  }
  const toE7 = (off, v) => Math.round((off + gran * v) / 100);
  const tagsOf = (keys, vals) => { if (!keys.length) return null; const t = {}; for (let i = 0; i < keys.length; i++) t[strs[keys[i]]] = strs[vals[i]]; return t; };
  for (const [gs, ge] of groups) {
    const g = new R(buf, gs, ge);
    while (g.p < g.e) {
      const k = g.varint(), f = k >> 3, wt = k & 7;
      if (f === 2 && h.node) {               // dense nodes
        const [s, e] = g.bytes(), d = new R(buf, s, e); let ids, lats, lons, kv = null;
        while (d.p < d.e) { const kk = d.varint(), ff = kk >> 3; if (ff === 1) ids = packed(buf, d.bytes(), true, true); else if (ff === 8) lats = packed(buf, d.bytes(), true, true); else if (ff === 9) lons = packed(buf, d.bytes(), true, true); else if (ff === 10) kv = packed(buf, d.bytes(), false, false); else d.skip(kk & 7); }
        let j = 0;
        for (let i = 0; i < ids.length; i++) {
          let tags = null;
          if (kv) { while (j < kv.length && kv[j] !== 0) { (tags || (tags = {}))[strs[kv[j]]] = strs[kv[j + 1]]; j += 2; } j++; }
          h.node(ids[i], toE7(latOff, lats[i]), toE7(lonOff, lons[i]), tags);
        }
      } else if (f === 1 && h.node) {        // plain nodes
        const [s, e] = g.bytes(), d = new R(buf, s, e); let id = 0, la = 0, lo = 0, keys = [], vals = [];
        while (d.p < d.e) { const kk = d.varint(), ff = kk >> 3; if (ff === 1) id = d.svarint(); else if (ff === 2) keys = packed(buf, d.bytes()); else if (ff === 3) vals = packed(buf, d.bytes()); else if (ff === 8) la = d.svarint(); else if (ff === 9) lo = d.svarint(); else d.skip(kk & 7); }
        h.node(id, toE7(latOff, la), toE7(lonOff, lo), tagsOf(keys, vals));
      } else if (f === 3 && h.way) {
        const [s, e] = g.bytes(), d = new R(buf, s, e); let id = 0, keys = [], vals = [], refs = [];
        while (d.p < d.e) { const kk = d.varint(), ff = kk >> 3; if (ff === 1) id = d.varint(); else if (ff === 2) keys = packed(buf, d.bytes()); else if (ff === 3) vals = packed(buf, d.bytes()); else if (ff === 8) refs = packed(buf, d.bytes(), true, true); else d.skip(kk & 7); }
        h.way(id, tagsOf(keys, vals), refs);
      } else if (f === 4 && h.rel) {
        const [s, e] = g.bytes(), d = new R(buf, s, e); let id = 0, keys = [], vals = [], roles = [], mem = [], types = [];
        while (d.p < d.e) { const kk = d.varint(), ff = kk >> 3; if (ff === 1) id = d.varint(); else if (ff === 2) keys = packed(buf, d.bytes()); else if (ff === 3) vals = packed(buf, d.bytes()); else if (ff === 8) roles = packed(buf, d.bytes()); else if (ff === 9) mem = packed(buf, d.bytes(), true, true); else if (ff === 10) types = packed(buf, d.bytes()); else d.skip(kk & 7); }
        h.rel(id, tagsOf(keys, vals), mem.map((ref, i) => ({ type: ['node', 'way', 'relation'][types[i]], ref, role: strs[roles[i]] })));
      } else g.skip(wt);
    }
  }
}
function pass(name, h) {
  const t0 = Date.now(); let n = 0;
  for (const b of blocks(PBF)) { readBlock(b, h); if (++n % 2000 === 0) process.stdout.write('.'); }
  console.log(`\n${name}: ${n} blocks, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
}

/* ───────── the game's Overpass filters ───────── */
const HW_NO = /^(proposed|construction|platform|elevator|corridor|bus_stop|rest_area|services|razed|abandoned)$/;
const re = s => new RegExp('^(' + s + ')$');
const RAIL = re('subway|rail|light_rail|platform'), LEIS_W = re('park|garden|pitch|playground|dog_park|golf_course|nature_reserve|track'), LEIS_R = re('park|garden|nature_reserve|golf_course');
const LAND_W = re('grass|cemetery|recreation_ground|meadow|forest|village_green'), LAND_R = re('cemetery|grass|forest|recreation_ground');
const NAT_W = re('water|wood|scrub|beach|sand|coastline|grassland'), NAT_R = re('water|wood|beach');
const AMEN = re('restaurant|cafe|fast_food|bar|pub|ice_cream|school|kindergarten|college|university|library|hospital|place_of_worship|cinema|theatre|police|fire_station|post_office|pharmacy|bank|community_centre');
const TOUR = re('museum|attraction|hotel|gallery|zoo|theme_park|aquarium'), LEIS_P = re('stadium|sports_centre|park|playground|garden');
const has = (t, k, rx) => t[k] !== undefined && rx.test(t[k]);
function geomWay(t) {
  if (!t) return false;
  if (t.building !== undefined) return true;
  if (t.highway !== undefined && !HW_NO.test(t.highway) && !/^(sidewalk|crossing)$/.test(t.footway || '') && t.area !== 'yes') return true;
  return has(t, 'railway', RAIL) || has(t, 'leisure', LEIS_W) || has(t, 'landuse', LAND_W) || has(t, 'natural', NAT_W) || t.man_made === 'pier';
}
function geomRel(t) { return !!t && ((t.building !== undefined && t.type === 'multipolygon') || has(t, 'leisure', LEIS_R) || has(t, 'landuse', LAND_R) || has(t, 'natural', NAT_R)); }
function geomNode(t) { return !!t && (t.natural === 'tree' || has(t, 'highway', /^(bus_stop|traffic_signals)$/) || has(t, 'railway', /^(station|subway_entrance)$/)); }
function poi(t) { return !!t && t.name !== undefined && (has(t, 'amenity', AMEN) || t.shop !== undefined || has(t, 'tourism', TOUR) || has(t, 'leisure', LEIS_P)); }
function route(t) { return !!t && has(t, 'route', /^(bus|subway)$/); }

/* ───────── pass 1: nodes near Brooklyn, and every relation that might matter ───────── */
let cap = 1 << 22, nn = 0, nId = new Float64Array(cap), nLa = new Int32Array(cap), nLo = new Int32Array(cap), sorted = true;
const tagged = [];                      // nodes with tags we output
const rels = new Map();
pass('pass 1 (nodes, relations)', {
  node(id, la, lo, tags) {
    if (la < W.latMin || la > W.latMax || lo < W.lonMin || lo > W.lonMax) return;
    if (nn === cap) { cap *= 2; const a = new Float64Array(cap), b = new Int32Array(cap), c = new Int32Array(cap); a.set(nId); b.set(nLa); c.set(nLo); nId = a; nLa = b; nLo = c; }
    if (nn && id < nId[nn - 1]) sorted = false;
    nId[nn] = id; nLa[nn] = la; nLo[nn] = lo; nn++;
    if (tags && (geomNode(tags) || poi(tags))) tagged.push({ id, la, lo, tags });
  },
  rel(id, tags, members) { if (geomRel(tags) || poi(tags) || route(tags)) rels.set(id, { id, tags, members }); },
});
if (!sorted) throw new Error('node ids are not sorted; this script expects a sorted extract');
console.log('nodes kept', nn, 'tagged', tagged.length, 'relations', rels.size);
function nodeIdx(id) { let lo = 0, hi = nn - 1; while (lo <= hi) { const m = (lo + hi) >> 1, v = nId[m]; if (v === id) return m; if (v < id) lo = m + 1; else hi = m - 1; } return -1; }

/* ───────── pass 2: ways touching the window, plus every member way of those relations ───────── */
const memberWays = new Set(); for (const r of rels.values()) for (const m of r.members) if (m.type === 'way') memberWays.add(m.ref);
const ways = new Map();
pass('pass 2 (ways)', {
  way(id, tags, refs) {
    const isMember = memberWays.has(id);
    if (!isMember && !(geomWay(tags) || poi(tags))) return;
    let near = false; for (const r of refs) if (nodeIdx(r) >= 0) { near = true; break; }
    if (near || isMember) ways.set(id, { id, tags, refs, near });
  },
});
// a relation matters if any member is near; then all its members are needed in full
const extra = new Set(), relevant = [];
for (const r of rels.values()) {
  let near = false;
  for (const m of r.members) { if (m.type === 'way' ? ways.get(m.ref)?.near : m.type === 'node' && nodeIdx(m.ref) >= 0) { near = true; break; } }
  if (!near) continue; relevant.push(r);
}
const need = new Set();
for (const w of ways.values()) if (w.near) w.out = true;
for (const r of relevant) for (const m of r.members) if (m.type === 'way' && ways.has(m.ref)) ways.get(m.ref).out = true;
for (const w of ways.values()) if (w.out) for (const id of w.refs) if (nodeIdx(id) < 0) need.add(id);
for (const r of relevant) for (const m of r.members) if (m.type === 'node' && nodeIdx(m.ref) < 0) need.add(m.ref);
console.log('ways', ways.size, 'relations near', relevant.length, 'far nodes needed', need.size);

/* ───────── pass 3: coordinates of far nodes that long ways and relations still need ───────── */
const far = new Map();
if (need.size) pass('pass 3 (far nodes)', { node(id, la, lo) { if (need.has(id)) far.set(id, [la, lo]); } });
const coord = id => { const i = nodeIdx(id); return i >= 0 ? [nLa[i], nLo[i]] : far.get(id); };

/* ───────── assign to tiles ───────── */
const X = lo => (lo / 1e7 - LON0) * M_LON, Z = la => (LAT0 - la / 1e7) * M_LAT;
const out = new Map(); for (const k of tileSet) out.set(k, { p1n: [], p1w: [], p1r: [], p2: [], p3: [] });
const rect = k => { const [a, b] = k.split(',').map(Number); return [a * TILE, b * TILE, (a + 1) * TILE, (b + 1) * TILE]; };
function segHits(ax, az, bx, bz, [x0, z0, x1, z1]) {      // Liang–Barsky
  let t0 = 0, t1 = 1; const dx = bx - ax, dz = bz - az;
  for (const [p, q] of [[-dx, ax - x0], [dx, x1 - ax], [-dz, az - z0], [dz, z1 - az]]) {
    if (p === 0) { if (q < 0) return false; } else { const t = q / p; if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t; } else { if (t < t0) return false; if (t < t1) t1 = t; } }
  }
  return true;
}
function tilesOfLine(pts) {             // pts: [[x,z],...] game metres
  const hit = new Set(); if (!pts.length) return hit;
  let mnx = 1e9, mxx = -1e9, mnz = 1e9, mxz = -1e9; for (const [x, z] of pts) { mnx = Math.min(mnx, x); mxx = Math.max(mxx, x); mnz = Math.min(mnz, z); mxz = Math.max(mxz, z); }
  for (let a = Math.floor(mnx / TILE); a <= Math.floor(mxx / TILE); a++) for (let b = Math.floor(mnz / TILE); b <= Math.floor(mxz / TILE); b++) {
    const k = a + ',' + b; if (!tileSet.has(k)) continue; const rc = rect(k);
    if (pts.length === 1) { hit.add(k); continue; }
    for (let i = 0; i < pts.length - 1; i++) if (segHits(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], rc)) { hit.add(k); break; }
  }
  return hit;
}
const r6 = v => Math.round(v / 10) / 1e6;     // 1e-7 int → degrees, 6 decimals
const geomOf = refs => { const g = []; for (const id of refs) { const c = coord(id); if (c) g.push({ lat: r6(c[0]), lon: r6(c[1]) }); } return g; };
const ptsOf = refs => { const p = []; for (const id of refs) { const c = coord(id); if (c) p.push([X(c[1]), Z(c[0])]); } return p; };
const centerOf = cs => { let a = 1e12, b = -1e12, c = 1e12, d = -1e12; for (const [la, lo] of cs) { a = Math.min(a, la); b = Math.max(b, la); c = Math.min(c, lo); d = Math.max(d, lo); } return { lat: r6((a + b) / 2), lon: r6((c + d) / 2) }; };

for (const n of tagged) {
  const k = Math.floor(X(n.lo) / TILE) + ',' + Math.floor(Z(n.la) / TILE), o = out.get(k); if (!o) continue;
  const el = { type: 'node', id: n.id, lat: r6(n.la), lon: r6(n.lo), tags: n.tags };
  if (geomNode(n.tags)) o.p1n.push(el);
  if (poi(n.tags)) o.p2.push(el);
}
const wayTiles = new Map();
const tilesOfWay = w => { let s = wayTiles.get(w.id); if (!s) { s = tilesOfLine(ptsOf(w.refs)); wayTiles.set(w.id, s); } return s; };
for (const w of ways.values()) {
  if (!w.near) continue;
  const g = geomWay(w.tags), p = poi(w.tags); if (!g && !p) continue;
  const ts = tilesOfWay(w); if (!ts.size) continue;
  const geometry = g ? geomOf(w.refs) : null, center = p ? centerOf(w.refs.map(coord).filter(Boolean)) : null;
  for (const k of ts) { const o = out.get(k); if (g) o.p1w.push({ type: 'way', id: w.id, geometry, tags: w.tags }); if (p) o.p2.push({ type: 'way', id: w.id, center, tags: w.tags }); }
}
for (const r of relevant) {
  const ts = new Set(), byTile = new Map();
  for (const m of r.members) {
    let mt;
    if (m.type === 'way') { const w = ways.get(m.ref); if (!w) continue; mt = tilesOfWay(w); }
    else if (m.type === 'node') { const c = coord(m.ref); if (!c) continue; const k = Math.floor(X(c[1]) / TILE) + ',' + Math.floor(Z(c[0]) / TILE); mt = tileSet.has(k) ? new Set([k]) : new Set(); }
    else continue;
    for (const k of mt) { ts.add(k); if (m.type === 'way') (byTile.get(k) || byTile.set(k, new Set()).get(k)).add(m.ref); }
  }
  if (!ts.size) continue;
  if (geomRel(r.tags)) {
    const members = r.members.filter(m => m.type === 'way' && ways.has(m.ref)).map(m => ({ type: 'way', ref: m.ref, role: m.role, geometry: geomOf(ways.get(m.ref).refs) }));
    for (const k of ts) out.get(k).p1r.push({ type: 'relation', id: r.id, members, tags: r.tags });
  }
  if (poi(r.tags)) {
    const cs = []; for (const m of r.members) { if (m.type === 'way' && ways.has(m.ref)) for (const id of ways.get(m.ref).refs) { const c = coord(id); if (c) cs.push(c); } else if (m.type === 'node') { const c = coord(m.ref); if (c) cs.push(c); } }
    if (cs.length) { const center = centerOf(cs); for (const k of ts) out.get(k).p2.push({ type: 'relation', id: r.id, center, tags: r.tags }); }
  }
  if (route(r.tags)) for (const k of ts) { const ids = [...(byTile.get(k) || [])].sort((a, b) => a - b); out.get(k).p3.push({ type: 'relation', id: r.id, tags: r.tags }, ...ids.map(id => ({ type: 'way', id }))); }
}

/* ───────── write ───────── */
fs.mkdirSync(OUT, { recursive: true });
let bytes = 0, biggest = 0; const have = [];
const byId = (a, b) => a.id - b.id;
const date = fs.statSync(PBF).mtime.toISOString().slice(0, 10);
for (const [k, o] of out) {
  // the route block goes last: parseOSM reads a geometry-less way as a member of the route relation just before it
  const elements = [...o.p1n.sort(byId), ...o.p1w.sort(byId), ...o.p1r.sort(byId), ...o.p2, ...o.p3];
  const s = JSON.stringify({ version: 0.6, generator: 'brooxplore pbf2tiles', osm3s: { timestamp_osm_base: date, copyright: 'The data included in this document is from www.openstreetmap.org. The data is made available under ODbL.' }, elements });
  fs.writeFileSync(OUT + '/' + k.replace(',', '_') + '.json', s); bytes += s.length; biggest = Math.max(biggest, s.length); have.push(k);
}
fs.writeFileSync(OUT + '/index.json', JSON.stringify({ tile: TILE, date, source: 'OpenStreetMap contributors (ODbL), via Geofabrik', tiles: have }));
console.log('wrote', have.length, 'tiles,', (bytes / 1e6).toFixed(1), 'MB total, biggest', (biggest / 1e6).toFixed(2), 'MB');
