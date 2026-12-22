/* 브라우저에서 DXF 평면도를 읽어 편입필지 데이터를 만드는 Web Worker (시험용 A 방식).
   tools/preprocess.py 와 같은 규칙을 JavaScript로 옮긴 것.
   메시지:
     main -> worker  {cmd:"parse", file}            DXF(.dxf / .zip) 읽기
     worker -> main  {type:"progress", stage, pct}
     worker -> main  {type:"zones", zones:[{layer,count,area}] , cadLayers}
     main -> worker  {cmd:"compute", river}         하천구역 레이어 선택 후 계산
     worker -> main  {type:"done", data}            preprocess.py 출력과 같은 구조
     worker -> main  {type:"error", message}
*/
importScripts(
  "https://cdn.jsdelivr.net/npm/polygon-clipping@0.15.7/dist/polygon-clipping.umd.min.js",
  "https://cdn.jsdelivr.net/npm/fflate@0.8.2/umd/index.js",
  "https://cdnjs.cloudflare.com/ajax/libs/proj4js/2.11.0/proj4.js"
);
const PC = self.polygonClipping;

const CAD_RE = /(리$|지적|지번)/, ZONE_RE = /(구역|하천)/;
const SKIP = ["!", "@", "#", "$", "0-", "하천"];
const TXT_RE = /^\s*(산)?\s*(\d+(?:-\d+)?)\s*([가-힣]?)\s*$/;
const isCad = L => (CAD_RE.test(L) && !SKIP.some(p => L.startsWith(p))) || L.startsWith("@@");
const isZone = L => ZONE_RE.test(L);
const riName = L => { const m = L.match(/[가-힣]+리/g); return m ? m[m.length - 1] : L; };
const post = (o) => self.postMessage(o);
const progress = (stage, pct) => post({ type: "progress", stage, pct });

let S = null; // 읽은 결과

self.onmessage = async (e) => {
  try {
    if (e.data.cmd === "parse") await parse(e.data.file, false, e.data.zone);
    else if (e.data.cmd === "compute") compute(e.data.river);
    else if (e.data.cmd === "parseShp") await parseShp(e.data.files, e.data.zone, e.data.paths);
    else if (e.data.cmd === "parseZones") await parseZones(e.data.files);
    else if (e.data.cmd === "getZone") getZone(e.data.layer, e.data.zoneCrs);
    else if (e.data.cmd === "computeShp") await computeShp(e.data.river, e.data.zoneCrs);
  } catch (err) {
    post({ type: "error", message: String(err && err.message || err) });
  }
};

/* ---------------- DXF 읽기 ---------------- */
async function getBytes(file) {
  if (/\.zip$/i.test(file.name)) {
    progress("압축 푸는 중", 0);
    const buf = new Uint8Array(await file.arrayBuffer());
    const files = fflate.unzipSync(buf, { filter: f => /\.dxf$/i.test(f.name) });
    const names = Object.keys(files);
    if (!names.length) throw new Error("zip 안에 DXF 파일이 없습니다");
    // zip 안 파일 이름이 CP949로 저장된 경우 한글 복원
    let nm = names[0].split("/").pop();
    if (/[\u0080-\u00ff]/.test(nm)) { try { const b = Uint8Array.from(nm, c => c.charCodeAt(0) & 255); const k = new TextDecoder("euc-kr").decode(b); if (!k.includes("\ufffd")) nm = k; } catch (e) { } }
    return { bytes: files[names[0]], name: nm };
  }
  return { bytes: null, name: file.name };
}

async function parse(file, zonesOnly, storedZone) {
  const { bytes, name } = await getBytes(file);
  const total = bytes ? bytes.length : file.size;
  // 버전 확인 → 2007 이전 DXF는 EUC-KR(ANSI_949), 이후는 UTF-8
  const headBytes = bytes ? bytes.subarray(0, 65536) : new Uint8Array(await file.slice(0, 65536).arrayBuffer());
  const head = new TextDecoder("latin1").decode(headBytes);
  const ver = (head.match(/\$ACADVER\s*\r?\n\s*1\s*\r?\n\s*(AC\d+)/) || [])[1] || "AC1032";
  const enc = ver < "AC1021" ? "euc-kr" : "utf-8";
  const dec = new TextDecoder(enc);

  const P = new Parser(); P.zonesOnly = !!zonesOnly;
  let read = 0, rest = "";
  const feed = (chunk, last) => {
    const txt = rest + dec.decode(chunk, { stream: !last });
    const lines = txt.split(/\r?\n/);
    rest = last ? "" : lines.pop();
    P.lines(lines);
  };
  if (bytes) {
    const CH = 8 << 20;
    for (let i = 0; i < bytes.length; i += CH) {
      feed(bytes.subarray(i, Math.min(bytes.length, i + CH)), i + CH >= bytes.length);
      progress("DXF 읽는 중", Math.round(Math.min(1, (i + CH) / total) * 100));
    }
  } else {
    const reader = file.stream().getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { feed(new Uint8Array(0), true); break; }
      read += value.length; feed(value, false);
      progress("DXF 읽는 중", Math.round(read / total * 100));
    }
  }
  P.finish();
  if (zonesOnly) return expand(P, name).zones;
  S = expand(P, name);
  if (storedZone && storedZone.rings) S.zones["[저장된 구역선] " + storedZone.name] = storedZone.rings;
  const zones = Object.entries(S.zones).map(([layer, rings]) => ({ layer, count: rings.length, area: rings.reduce((s, r) => s + Math.abs(ringArea(r)), 0) / 1e6 }))
    .sort((a, b) => b.area - a.area);
  post({ type: "zones", zones, cadLayers: Object.keys(S.polys).length, name, version: ver });
}

// 그룹코드/값 쌍을 줄 단위로 받아 필요한 엔티티만 모음
class Parser {
  constructor() {
    this.code = null; this.section = null; this.expectSection = false;
    this.blocks = {}; this.curBlock = null;
    this.ents = []; this.cur = null;
  }
  lines(arr) {
    for (let i = 0; i < arr.length; i++) {
      if (this.code === null) { this.code = parseInt(arr[i], 10); continue; }
      this.pair(this.code, arr[i]); this.code = null;
    }
  }
  pair(c, v) {
    if (c === 0) {
      this.endEntity();
      v = v.trim();
      if (v === "SECTION") { this.expectSection = true; return; }
      if (v === "ENDSEC") { this.section = null; return; }
      if (this.section === "BLOCKS") {
        if (v === "BLOCK") { this.curBlock = { name: "", bx: 0, by: 0, ents: [], hdr: true }; return; }
        if (v === "ENDBLK") { if (this.curBlock) this.blocks[this.curBlock.name] = this.curBlock; this.curBlock = null; return; }
        if (this.curBlock) this.curBlock.hdr = false;
      }
      if ((this.section === "ENTITIES" || (this.section === "BLOCKS" && this.curBlock)) && (v === "LWPOLYLINE" || v === "TEXT" || v === "INSERT")) {
        this.cur = { t: v, layer: "", pts: [], flags: 0, x: 0, y: 0, ax: null, ay: null, h: 1, w: 1, rot: 0, ha: 0, va: 0, txt: "", name: "", sx: 1, sy: 1 };
      }
      return;
    }
    if (this.expectSection && c === 2) { this.section = v.trim(); this.expectSection = false; return; }
    if (this.curBlock && this.curBlock.hdr) {
      if (c === 2) this.curBlock.name = v.trim();
      else if (c === 10) this.curBlock.bx = +v;
      else if (c === 20) this.curBlock.by = +v;
      return;
    }
    const e = this.cur; if (!e) return;
    switch (c) {
      case 8: e.layer = v.trim(); break;
      case 10: if (e.t === "LWPOLYLINE") e.pts.push([+v, 0]); else e.x = +v; break;
      case 20: if (e.t === "LWPOLYLINE") { if (e.pts.length) e.pts[e.pts.length - 1][1] = +v; } else e.y = +v; break;
      case 11: e.ax = +v; break;
      case 21: e.ay = +v; break;
      case 40: e.h = +v; break;
      case 41: if (e.t === "INSERT") e.sx = +v; else e.w = +v; break;
      case 42: if (e.t === "INSERT") e.sy = +v; break;
      case 50: e.rot = +v; break;
      case 70: e.flags = +v; break;
      case 72: e.ha = +v; break;
      case 73: e.va = +v; break;
      case 1: if (e.t === "TEXT") e.txt = v; break;
      case 2: if (e.t === "INSERT") e.name = v.trim(); break;
    }
  }
  endEntity() {
    const e = this.cur; if (!e) return; this.cur = null;
    if (this.section === "BLOCKS" && this.curBlock) { this.curBlock.ents.push(e); return; }
    const L = e.layer;
    if (this.zonesOnly) { if (e.t === "LWPOLYLINE" && isZone(L)) this.ents.push(e); return; }
    if (e.t === "LWPOLYLINE" && (isZone(L) || isCad(L))) this.ents.push(e);
    else if (e.t === "TEXT" && isCad(L)) this.ents.push(e);
    else if (e.t === "INSERT" && isCad(L)) this.ents.push(e);
  }
  finish() { this.endEntity(); }
}

function textCenter(e) {
  const t = e.txt || "", h = e.h || 1;
  let w = 0; for (const ch of t) w += ch.charCodeAt(0) > 0x3000 ? 1 : 0.6;
  w *= h * (e.w || 1);
  const r = e.rot * Math.PI / 180;
  let px = e.x, py = e.y, fx = 0.5, fy = 0.5;
  if ((e.ha || e.va) && e.ax !== null) {
    px = e.ax; py = e.ay;
    fx = { 0: 0.5, 1: 0, 2: -0.5, 4: 0 }[e.ha] ?? 0;
    fy = { 0: 0.5, 1: 0.5, 2: 0, 3: -0.5 }[e.va] ?? 0;
  }
  const dx = fx * w, dy = fy * h;
  return [px + dx * Math.cos(r) - dy * Math.sin(r), py + dx * Math.sin(r) + dy * Math.cos(r)];
}

// INSERT 분해 + 레이어별 정리 (같은 도형/문자 중복 제거)
function expand(P, name) {
  const polys = {}, texts = {}, zones = {};
  const addPoly = (L, pts) => {
    if (pts.length < 3) return;
    const r = pts.map(([x, y]) => [Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000]);
    const k = r.length + "|" + r[0] + "|" + r[r.length >> 1];
    (polys[L] ||= new Map()).set(k, r);
  };
  const addText = (L, t, x, y) => {
    const k = t + "|" + x.toFixed(2) + "|" + y.toFixed(2);
    (texts[L] ||= new Map()).set(k, [t, x, y]);
  };
  const walk = (ent, L, tf, depth) => {
    if (ent.t === "LWPOLYLINE") addPoly(L, ent.pts.map(p => tf(p[0], p[1])));
    else if (ent.t === "TEXT") { const [cx, cy] = textCenter(ent); const [x, y] = tf(cx, cy); addText(L, ent.txt, x, y); }
    else if (ent.t === "INSERT" && depth < 3) {
      const b = P.blocks[ent.name]; if (!b) return;
      const [ix, iy] = tf(ent.x, ent.y);
      const r = ent.rot * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
      // 바깥 변환과 합성: 블록좌표 → 삽입 좌표계 → 상위 변환
      const inner = (x, y) => { const ux = (x - b.bx) * ent.sx, uy = (y - b.by) * ent.sy; return tf(ent.x + ux * c - uy * s, ent.y + ux * s + uy * c); };
      for (const be of b.ents) walk(be, L, inner, depth + 1);
    }
  };
  const id = (x, y) => [x, y];
  for (const e of P.ents) {
    const L = e.layer;
    if (e.t === "LWPOLYLINE" && isZone(L)) {
      const pts = e.pts, closed = (e.flags & 1) || (pts.length > 3 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1]);
      if (pts.length >= 3 && closed) (zones[L] ||= []).push(pts);
      continue;
    }
    walk(e, L, id, 0);
  }
  // '@@… 지번'(문자) → '@@… 지적'(경계) 레이어로 합침
  for (const L of Object.keys(texts)) {
    if (!polys[L] && L.includes("지번")) { const m = L.replace("지번", "지적"); if (polys[m]) { for (const [k, v] of texts[L]) (texts[m] ||= new Map()).set(k, v); delete texts[L]; } }
  }
  const P2 = {}, T2 = {};
  for (const L in polys) P2[L] = [...polys[L].values()];
  for (const L in texts) T2[L] = [...texts[L].values()];
  P.blocks = null; P.ents = null;
  return { name, polys: P2, texts: T2, zones };
}

/* ---------------- 도형 계산 ---------------- */
function ringArea(r) { let a = 0; for (let i = 0, n = r.length, j = n - 1; i < n; j = i++) a += (r[j][0] + r[i][0]) * (r[j][1] - r[i][1]); return a / 2; }
function polyArea(p) { let a = Math.abs(ringArea(p[0])); for (let i = 1; i < p.length; i++) a -= Math.abs(ringArea(p[i])); return a; }
function mpArea(mp) { return mp.reduce((s, p) => s + polyArea(p), 0); }
function bboxOf(r) { let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity; for (const [x, y] of r) { if (x < a) a = x; if (y < b) b = y; if (x > c) c = x; if (y > d) d = y; } return [a, b, c, d]; }
function pipRing(x, y, r) { let ins = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const [xi, yi] = r[i], [xj, yj] = r[j]; if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) ins = !ins; } return ins; }
function pipPoly(x, y, p) { if (!pipRing(x, y, p[0])) return false; for (let i = 1; i < p.length; i++) if (pipRing(x, y, p[i])) return false; return true; }
function repPoint(p) {
  const r = p[0]; let cx = 0, cy = 0, a = 0;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) { const f = r[j][0] * r[i][1] - r[i][0] * r[j][1]; cx += (r[j][0] + r[i][0]) * f; cy += (r[j][1] + r[i][1]) * f; a += f; }
  if (a) { cx /= 3 * a; cy /= 3 * a; if (pipPoly(cx, cy, p)) return [cx, cy]; }
  const bb = bboxOf(r), y = (bb[1] + bb[3]) / 2, xs = [];
  for (const ring of p) for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) { const [xi, yi] = ring[i], [xj, yj] = ring[j]; if ((yi > y) !== (yj > y)) xs.push((xj - xi) * (y - yi) / (yj - yi) + xi); }
  xs.sort((m, n) => m - n);
  let best = null, bw = -1; for (let i = 0; i + 1 < xs.length; i += 2) if (xs[i + 1] - xs[i] > bw) { bw = xs[i + 1] - xs[i]; best = [(xs[i] + xs[i + 1]) / 2, y]; }
  return best || r[0];
}
// 사각형으로 고리 자르기 (Sutherland–Hodgman)
function clipRing(r, [x0, y0, x1, y1]) {
  let out = r;
  const edges = [[p => p[0] >= x0, (a, b) => { const t = (x0 - a[0]) / (b[0] - a[0]); return [x0, a[1] + t * (b[1] - a[1])]; }],
                 [p => p[0] <= x1, (a, b) => { const t = (x1 - a[0]) / (b[0] - a[0]); return [x1, a[1] + t * (b[1] - a[1])]; }],
                 [p => p[1] >= y0, (a, b) => { const t = (y0 - a[1]) / (b[1] - a[1]); return [a[0] + t * (b[0] - a[0]), y0]; }],
                 [p => p[1] <= y1, (a, b) => { const t = (y1 - a[1]) / (b[1] - a[1]); return [a[0] + t * (b[0] - a[0]), y1]; }]];
  for (const [inside, cut] of edges) {
    const inp = out; out = []; if (!inp.length) break;
    for (let i = 0; i < inp.length; i++) {
      const cur = inp[i], prev = inp[(i + inp.length - 1) % inp.length];
      const ci = inside(cur), pi = inside(prev);
      if (ci) { if (!pi) out.push(cut(prev, cur)); out.push(cur); } else if (pi) out.push(cut(prev, cur));
    }
  }
  return out.length >= 3 ? out : null;
}
// 하천구역 경계선 격자 색인 (경계를 지나는 필지 찾기 + 점 포함 판정)
class EdgeIndex {
  constructor(mp, cell) {
    this.cell = cell; this.edges = []; this.grid = new Map(); this.bands = new Map();
    for (const poly of mp) for (const r of poly) for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const a = r[j], b = r[i], k = this.edges.length; this.edges.push([a[0], a[1], b[0], b[1]]);
      const gx0 = Math.floor(Math.min(a[0], b[0]) / cell), gx1 = Math.floor(Math.max(a[0], b[0]) / cell);
      const gy0 = Math.floor(Math.min(a[1], b[1]) / cell), gy1 = Math.floor(Math.max(a[1], b[1]) / cell);
      for (let gx = gx0; gx <= gx1; gx++) for (let gy = gy0; gy <= gy1; gy++) { const key = gx + "," + gy; (this.grid.get(key) || this.grid.set(key, []).get(key)).push(k); }
      for (let gy = gy0; gy <= gy1; gy++) (this.bands.get(gy) || this.bands.set(gy, []).get(gy)).push(k);
    }
  }
  crosses([x0, y0, x1, y1]) {
    const c = this.cell;
    for (let gx = Math.floor(x0 / c); gx <= Math.floor(x1 / c); gx++) for (let gy = Math.floor(y0 / c); gy <= Math.floor(y1 / c); gy++) {
      const l = this.grid.get(gx + "," + gy); if (!l) continue;
      for (const k of l) { const e = this.edges[k]; if (Math.max(e[0], e[2]) >= x0 && Math.min(e[0], e[2]) <= x1 && Math.max(e[1], e[3]) >= y0 && Math.min(e[1], e[3]) <= y1) return true; }
    }
    return false;
  }
  inside(x, y) {
    const l = this.bands.get(Math.floor(y / this.cell)); if (!l) return false;
    let ins = false; for (const k of l) { const [xa, ya, xb, yb] = this.edges[k]; if ((ya > y) !== (yb > y) && x < (xb - xa) * (y - ya) / (yb - ya) + xa) ins = !ins; }
    return ins;
  }
}
class BoxIndex {
  constructor(items, cell) { this.cell = cell; this.g = new Map(); this.items = items; items.forEach((it, k) => { const [a, b, c, d] = it.bb; for (let gx = Math.floor(a / cell); gx <= Math.floor(c / cell); gx++) for (let gy = Math.floor(b / cell); gy <= Math.floor(d / cell); gy++) { const key = gx + "," + gy; (this.g.get(key) || this.g.set(key, []).get(key)).push(k); } }); }
  query([a, b, c, d]) { const s = new Set(), cl = this.cell; for (let gx = Math.floor(a / cl); gx <= Math.floor(c / cl); gx++) for (let gy = Math.floor(b / cl); gy <= Math.floor(d / cl); gy++) { const l = this.g.get(gx + "," + gy); if (l) for (const k of l) { const bb = this.items[k].bb; if (bb[2] >= a && bb[0] <= c && bb[3] >= b && bb[1] <= d) s.add(k); } } return s; }
}
const parseLabel = t => { const m = t.replace(/ /g, "").match(TXT_RE); if (!m) return null; return { san: !!m[1], jibun: (m[1] ? "산" : "") + m[2], jimok: m[3] || "" }; };
const r2 = r => r.map(([x, y]) => [Math.round(x * 100) / 100, Math.round(y * 100) / 100]);
const closeRing = r => { const a = r[0], b = r[r.length - 1]; return a[0] === b[0] && a[1] === b[1] ? r : [...r, a]; };

function compute(riverLayer) {
  const rings = S.zones[riverLayer];
  if (!rings) throw new Error("하천구역 레이어를 찾지 못했습니다: " + riverLayer);
  progress("하천구역 정리 중", 0);
  let R = rings.length === 1 ? [[rings[0]]] : PC.union(...rings.map(r => [r]));
  // 지적 범위 + 500m 로 하천구역 자르기
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
  for (const L in S.polys) for (const r of S.polys[L]) { const [x, y] = r[0]; if (x < bx0) bx0 = x; if (y < by0) by0 = y; if (x > bx1) bx1 = x; if (y > by1) by1 = y; }
  const CLIP = [bx0 - 500, by0 - 500, bx1 + 500, by1 + 500];
  const Rc = [];
  for (const poly of R) { const ex = clipRing(poly[0], CLIP); if (!ex) continue; Rc.push([ex, ...poly.slice(1).map(h => clipRing(h, CLIP)).filter(Boolean)]); }
  const Rcn = Rc.length ? PC.union(...Rc.map(p => p)) : [];
  const EI = new EdgeIndex(Rcn, 100);
  const features = [], stats = { parcels_total: 0, holes_fixed: 0 };
  let fid = 0, done = 0;
  const layers = Object.keys(S.polys).sort();
  const totalPolys = layers.reduce((s, L) => s + S.polys[L].length, 0);
  for (const L of layers) {
    const items = S.polys[L].map(r => ({ r, bb: bboxOf(r) }));
    stats.parcels_total += items.length;
    const BI = new BoxIndex(items, 50);
    const tl = (S.texts[L] || []).map(([t, x, y]) => ({ t, x, y, bb: [x, y, x, y], lab: parseLabel(t) }));
    const TI = new BoxIndex(tl, 20);
    for (let k = 0; k < items.length; k++) {
      if (++done % 2000 === 0) progress("편입면적 계산 중", Math.round(done / totalPolys * 100));
      const it = items[k], bb = it.bb;
      if (bb[2] < CLIP[0] || bb[0] > CLIP[2] || bb[3] < CLIP[1] || bb[1] > CLIP[3]) continue;
      const cross = EI.crosses(bb);
      if (!cross && !EI.inside(it.r[0][0], it.r[0][1])) continue;
      // 안쪽에 들어있는 다른 필지는 구멍으로
      let poly = [it.r];
      const inner = [];
      for (const j of BI.query(bb)) {
        if (j === k) continue; const o = items[j];
        if (o.bb[0] > bb[0] && o.bb[1] > bb[1] && o.bb[2] < bb[2] && o.bb[3] < bb[3] && o.r.every(([x, y]) => pipRing(x, y, it.r))) inner.push(o.r);
      }
      let geom = [poly];
      if (inner.length) { stats.holes_fixed++; try { const d = PC.difference([it.r], ...inner.map(r => [r])); if (d.length && mpArea(d) > 0) geom = d; } catch (err) { } }
      else { try { geom = PC.union([it.r]); } catch (err) { } }
      const adwg = mpArea(geom);
      if (adwg <= 0) continue;
      let part, ain;
      if (!cross) { part = geom; ain = adwg; }
      else {
        const win = [bb[0] - 1, bb[1] - 1, bb[2] + 1, bb[3] + 1];
        const sub = [];
        for (const p of Rcn) { const ex = clipRing(p[0], win); if (!ex) continue; sub.push([ex, ...p.slice(1).map(h => clipRing(h, win)).filter(Boolean)]); }
        try { part = sub.length ? PC.intersection(geom, ...[sub]) : []; } catch (err) { try { part = PC.intersection(geom, Rcn); } catch (e2) { part = []; } }
        ain = mpArea(part);
      }
      if (!(ain > 0)) continue;
      // 지번 문자 매칭
      let label = null, flag = "";
      const cand = [...TI.query(bb)].map(j => tl[j]).filter(t => t.lab && geom.some(p => pipPoly(t.x, t.y, p)));
      const uniq = new Map(); for (const t of cand) uniq.set(t.lab.jibun + t.lab.jimok, t);
      const rp = repPoint(geom[0]);
      if (uniq.size === 1) label = [...uniq.values()][0].lab;
      else if (uniq.size > 1) { let best = null, bd = Infinity; for (const t of uniq.values()) { const d = Math.hypot(t.x - rp[0], t.y - rp[1]); if (d < bd) { bd = d; best = t; } } label = best.lab; flag = "지번문자여러개"; }
      else {
        let best = null, bd = 5; for (const j of TI.query([rp[0] - 5, rp[1] - 5, rp[0] + 5, rp[1] + 5])) { const t = tl[j]; if (!t.lab) continue; const d = Math.hypot(t.x - rp[0], t.y - rp[1]); if (d <= bd) { bd = d; best = t; } }
        if (best) { label = best.lab; flag = "지번추정(필지밖문자)"; }
      }
      if (!label) { label = { jibun: "", jimok: "" }; flag = "지번없음"; }
      stats["flag_" + (flag || "ok")] = (stats["flag_" + (flag || "ok")] || 0) + 1;
      features.push({ id: ++fid, layer: L, ri: riName(L), jibun: label.jibun, jimok: label.jimok,
        area_dwg: Math.round(adwg * 100) / 100, area_in: Math.round(ain * 100) / 100, ratio: Math.round(ain / adwg * 10000) / 10000,
        flag, geom: geom.map(p => p.map(r => r2(closeRing(r)))), part: part.map(p => p.map(r => r2(closeRing(r)))) });
    }
  }
  const admin = {}; for (const L of new Set(features.map(f => f.layer))) admin[L] = { sido: "", sgg: "", emd: "", ri: riName(L) };
  progress("완료", 100);
  post({ type: "done", stats, data: { source: S.name, river_layer: riverLayer, zones: Object.keys(S.zones), crs_default: "EPSG:5176", engine: "browser",
    features, river: Rcn.map(p => p.map(r => r2(closeRing(r)))), admin_default: admin } });
}


/* ================= SHP 지적 (PNU) ================= */
// PC 도구(tools/preprocess.py)와 같은 좌표 정의
const BESSEL_TOWGS84 = "+towgs84=-115.80,474.99,674.11,1.16,-2.31,-1.63,6.43";
const CRS_DEFS = {
  "EPSG:5176": "+proj=tmerc +lat_0=38 +lon_0=129.002890277778 +k=1 +x_0=200000 +y_0=500000 +ellps=bessel +units=m +no_defs " + BESSEL_TOWGS84,
  "EPSG:5183": "+proj=tmerc +lat_0=38 +lon_0=129 +k=1 +x_0=200000 +y_0=500000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs",
  "EPSG:5186": "+proj=tmerc +lat_0=38 +lon_0=127 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs",
  "EPSG:5187": "+proj=tmerc +lat_0=38 +lon_0=129 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs",
};
function prjToProj4(wkt) {
  if (!wkt) return null;   // .prj 없음 → 구역선 좌표계와 같다고 봄
  const par = (n, d) => { const m = wkt.match(new RegExp('PARAMETER\\[\\s*"' + n + '"\\s*,\\s*([-\\d.eE+]+)', "i")); return m ? +m[1] : d; };
  if (!/PROJCS|PROJCRS/i.test(wkt)) return "+proj=longlat +datum=WGS84 +no_defs";
  const bessel = /bessel/i.test(wkt);
  return `+proj=tmerc +lat_0=${par("latitude_of_origin", 38)} +lon_0=${par("central_meridian", 127)} +k=${par("scale_factor", 1)} +x_0=${par("false_easting", 200000)} +y_0=${par("false_northing", 500000)} +ellps=${bessel ? "bessel" : "GRS80"} +units=m +no_defs` + (bessel ? " " + BESSEL_TOWGS84 : " +towgs84=0,0,0,0,0,0,0");
}
let BJD = null;
async function bjd() { if (!BJD) { try { BJD = await (await fetch(new URL("../data/bjd.json", self.location.href))).json(); } catch (e) { BJD = {}; } } return BJD; }
function pnuLabel(pnu, jb) {
  pnu = String(pnu || "").replace(/\D/g, ""); if (pnu.length !== 19) return null;
  const bon = +pnu.slice(11, 15), bu = +pnu.slice(15, 19);
  const t = String(jb || ""), hs = (t.startsWith("산") ? t.slice(1) : t).match(/[가-힣]/g);
  return { code: pnu.slice(0, 10), jibun: (pnu[10] === "2" ? "산" : "") + bon + (bu ? "-" + bu : ""), jimok: hs ? hs[hs.length - 1] : "" };
}
function signedArea(r) { let a = 0; for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += r[j][0] * r[i][1] - r[i][0] * r[j][1]; return a / 2; }

// 파일 묶기: 이름(확장자 뺀)별 .shp/.dbf/.prj/.cpg, zip 안 파일도 풀어서
async function collectFiles(files, paths) {
  // 세트 = 같은 폴더 + 같은 이름(확장자 제외). 하위 폴더에 같은 이름이 있어도 섞이지 않음
  const sets = {}, dxfs = [];
  const put = (path, data) => {
    const parts = path.replace(/\\/g, "/").split("/"), file = parts.pop(), dir = parts.join("/");
    const m = file.match(/^(.*)\.(shp|dbf|prj|cpg|shx|dxf)$/i); if (!m) return;
    const ext = m[2].toLowerCase();
    if (ext === "dxf") { dxfs.push({ name: file, blob: data instanceof Blob ? data : new Blob([data]) }); return; }
    const key = dir + "/" + m[1];
    (sets[key] ||= { name: m[1], dir, label: (dir ? dir.split("/").pop() + "/" : "") + m[1] })[ext] = data;
  };
  for (let i = 0; i < files.length; i++) {
    const f = files[i], p = (paths && paths[i]) || f.name;
    if (/\.zip$/i.test(f.name)) {
      const zdir = p.replace(/\.zip$/i, "");
      const z = fflate.unzipSync(new Uint8Array(await f.arrayBuffer()));
      for (const [n, d] of Object.entries(z)) {
        let nm = n; if (/[\u0080-\u00ff]/.test(nm)) { try { const k = new TextDecoder("euc-kr").decode(Uint8Array.from(nm, c => c.charCodeAt(0) & 255)); if (!k.includes("\ufffd")) nm = k; } catch (e) { } }
        put(zdir + "/" + nm, d);
      }
    } else put(p, f);
  }
  for (const s of Object.values(sets)) for (const k of ["shp", "dbf", "prj", "cpg"]) if (s[k] instanceof Blob) s[k] = new Uint8Array(await s[k].arrayBuffer());
  // 짝이 없는 .dbf/.prj/.cpg 맞추기: ① 같은 폴더에서 밑줄·공백·괄호만 다른 이름 ② 같은 폴더에 .shp가 하나뿐이면 그 폴더의 남은 파일
  // ③ .prj는 같은 폴더에 하나뿐이면 그 폴더의 모든 SHP에 같이 씀(좌표계는 보통 같음)
  const norm = n => n.replace(/[\s_\-()（）\[\]]+/g, "").toLowerCase();
  const all = Object.values(sets), main = all.filter(s => s.shp), orphan = all.filter(s => !s.shp);
  for (const m of main) for (const k of ["dbf", "prj", "cpg"]) if (!m[k]) {
    const same = orphan.filter(s => s[k] && s.dir === m.dir);
    const shpsHere = main.filter(s => s.dir === m.dir);
    const o = same.find(s => norm(s.name) === norm(m.name)) || (shpsHere.length === 1 && same.length === 1 ? same[0] : null)
      || (k === "prj" && same.length === 1 ? same[0] : null)
      || (k === "prj" && !same.length && all.filter(s => s.prj && s.dir === m.dir).length === 1 ? all.find(s => s.prj && s.dir === m.dir) : null);
    if (o) m[k] = o[k];
  }
  // 이름이 같은 세트가 여러 폴더에 있으면 표시 이름에 폴더를 붙임
  const cnt = {}; for (const m of main) cnt[m.name] = (cnt[m.name] || 0) + 1;
  for (const m of main) m.show = cnt[m.name] > 1 ? m.label : m.name;
  const missing = main.filter(s => !s.dbf).map(s => s.show);
  if (missing.length && main.length === missing.length) throw new Error(`.shp와 같은 이름의 .dbf 파일이 없습니다: ${missing.join(", ")}. SHP가 든 폴더를 고르거나, .shp .dbf .shx .prj를 모두 고르세요.`);
  SKIPPED = missing;
  return { sets: main.filter(s => s.dbf), dxfs };
}
let SKIPPED = [];
function readDbf(u8, enc) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const n = dv.getUint32(4, true), hl = dv.getUint16(8, true), rl = dv.getUint16(10, true);
  const fields = []; let off = 1;
  for (let p = 32; p < hl - 1 && u8[p] !== 0x0d; p += 32) {
    let nm = ""; for (let i = 0; i < 11 && u8[p + i]; i++) nm += String.fromCharCode(u8[p + i]);
    const len = u8[p + 16]; fields.push({ name: nm.trim(), off, len }); off += len;
  }
  const dec = new TextDecoder(enc);
  return { n, fields, get(i, f) { const s = hl + i * rl + f.off; return dec.decode(u8.subarray(s, s + f.len)).replace(/\0/g, "").trim(); } };
}
function* shpRecords(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let p = 100, idx = 0;
  while (p + 8 <= u8.length) {
    const clen = dv.getInt32(p + 4, false) * 2, c = p + 8, type = dv.getInt32(c, true);
    if (type === 5 || type === 15 || type === 25) {
      const bb = [dv.getFloat64(c + 4, true), dv.getFloat64(c + 12, true), dv.getFloat64(c + 20, true), dv.getFloat64(c + 28, true)];
      const np = dv.getInt32(c + 36, true), npt = dv.getInt32(c + 40, true);
      const parts = []; for (let i = 0; i < np; i++) parts.push(dv.getInt32(c + 44 + 4 * i, true));
      const pb = c + 44 + 4 * np;
      yield { idx, bb, ring: k => { const a = parts[k], b = k + 1 < np ? parts[k + 1] : npt, r = []; for (let i = a; i < b; i++) r.push([dv.getFloat64(pb + 16 * i, true), dv.getFloat64(pb + 16 * i + 8, true)]); return r; }, np };
    }
    p = c + clen; idx++;
  }
}
function shpPolys(rec, tf) {
  const outers = [], holes = [];
  for (let k = 0; k < rec.np; k++) { let r = rec.ring(k); if (r.length < 4) continue; if (tf) r = r.map(tf); (signedArea(r) < 0 ? outers : holes).push(r); }
  const polys = (outers.length ? outers : holes.splice(0)).map(o => [o]);
  for (const h of holes) { const [x, y] = h[0]; const p = polys.find(q => pipRing(x, y, q[0])); if (p) p.push(h); }
  return polys;
}
function setInfo(s) {
  const enc = s.cpg && /utf/i.test(new TextDecoder().decode(s.cpg)) ? "utf-8" : "euc-kr";
  const dbf = readDbf(s.dbf, enc); s.dbf_fields = dbf.fields.map(f => f.name).join(",");
  let pnuF = dbf.fields.find(f => f.name.toUpperCase() === "PNU");
  if (!pnuF && dbf.n) pnuF = dbf.fields.find(f => /^\d{19}$/.test(dbf.get(0, f)));
  return { dbf, pnuF, jbF: dbf.fields.find(f => /JIBUN/i.test(f.name)), proj: prjToProj4(s.prj ? new TextDecoder().decode(s.prj) : "") };
}
let SH = null;
async function parseShp(files, storedZone, paths) {
  progress("파일 확인 중", 0);
  const { sets, dxfs } = await collectFiles(files, paths);
  const cad = [], zoneSets = [];
  for (const s of sets) { const info = setInfo(s); (info.pnuF ? cad : zoneSets).push(Object.assign(s, info)); }
  if (!cad.length) throw new Error(sets.length ? `PNU 속성이 있는 지적 SHP를 찾지 못했습니다. 읽은 SHP: ${sets.map(s => s.name + " [" + s.dbf_fields + "]").join(", ")}` : "지적 SHP를 찾지 못했습니다. .shp .dbf .prj 파일을 모두 골라 주세요");
  const zones = {};
  for (const d of dxfs) { progress("구역선 DXF 읽는 중", 0); const z = await parse(d.blob instanceof File ? d.blob : new File([d.blob], d.name), true); for (const L in z) (zones[L] ||= []).push(...z[L]); }
  if (storedZone && storedZone.rings) zones["[저장된 구역선] " + storedZone.name] = storedZone.rings;
  SH = { cad, zoneSets, zonesRaw: zones, dxfNames: dxfs.map(d => d.name) };
  const list = Object.entries(zones).map(([layer, rings]) => ({ layer, count: rings.length, area: rings.reduce((s, r) => s + Math.abs(ringArea(r)), 0) / 1e6 }));
  for (const z of zoneSets) list.push({ layer: "[SHP] " + z.name, count: z.dbf.n, area: 0 });
  list.sort((a, b) => b.area - a.area);
  if (!list.length) throw new Error("구역선이 없습니다. 먼저 '구역선 설정'에서 하천구역이 든 DXF를 지정하세요");
  post({ type: "zones", zones: list, cadLayers: cad.length, name: cad.map(c => c.show || c.name).join(", "), version: "SHP", shp: true, skipped: SKIPPED, noPrj: cad.filter(c => !c.prj).map(c => c.show || c.name) });
}
async function computeShp(riverLayer, zoneCrs) {
  const ZC = CRS_DEFS[zoneCrs] || CRS_DEFS["EPSG:5176"];
  let rings;
  if (riverLayer.startsWith("[SHP] ")) {
    const z = SH.zoneSets.find(s => "[SHP] " + s.name === riverLayer), tf = proj4(z.proj || ZC, ZC).forward;
    rings = []; for (const rec of shpRecords(z.shp)) for (const p of shpPolys(rec, tf)) rings.push(p[0]);
  } else rings = SH.zonesRaw[riverLayer];
  if (!rings || !rings.length) throw new Error("구역 도형이 없습니다: " + riverLayer);
  progress("하천구역 정리 중", 0);
  const R = rings.length === 1 ? [[rings[0]]] : PC.union(...rings.map(r => [r]));
  const B = await bjd(), datas = [];
  for (const set of SH.cad) {
    const P2 = proj4(set.proj || ZC, ZC), fwd = P2.forward, inv = P2.inverse;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of R) for (const [x, y] of p[0]) { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
    const cs = [[x0 - 500, y0 - 500], [x1 + 500, y0 - 500], [x0 - 500, y1 + 500], [x1 + 500, y1 + 500]].map(inv);
    const sb = [Math.min(...cs.map(c => c[0])), Math.min(...cs.map(c => c[1])), Math.max(...cs.map(c => c[0])), Math.max(...cs.map(c => c[1]))];
    const CLIP = [x0 - 500, y0 - 500, x1 + 500, y1 + 500];
    const EI = new EdgeIndex(R, 100);
    const feats = [], stats = { near: 0 }, admin = {};
    let fid = 0, k = 0;
    for (const rec of shpRecords(set.shp)) {
      if (++k % 5000 === 0) progress(`편입면적 계산 중 (${set.show || set.name})`, Math.round(k / set.dbf.n * 100));
      const b = rec.bb; if (b[2] < sb[0] || b[0] > sb[2] || b[3] < sb[1] || b[1] > sb[3]) continue;
      stats.near++;
      const raw = shpPolys(rec, fwd); if (!raw.length) continue;
      const bb = bboxOf(raw.flatMap(p => p[0]));
      const cross = EI.crosses(bb);
      if (!cross && !EI.inside(raw[0][0][0][0], raw[0][0][0][1])) { stats.outside = (stats.outside || 0) + 1; continue; }
      let geom; try { geom = PC.union(...raw); } catch (e) { geom = raw; stats.unionErr = (stats.unionErr || 0) + 1; }
      const adwg = mpArea(geom); if (!(adwg > 0)) { stats.zeroArea = (stats.zeroArea || 0) + 1; continue; }
      let part, ain;
      if (!cross) { part = geom; ain = adwg; }
      else {
        const win = [bb[0] - 1, bb[1] - 1, bb[2] + 1, bb[3] + 1], sub = [];
        for (const p of R) { const ex = clipRing(p[0], win); if (!ex) continue; sub.push([ex, ...p.slice(1).map(h => clipRing(h, win)).filter(Boolean)]); }
        try { part = sub.length ? PC.intersection(geom, sub) : []; } catch (e) { try { part = PC.intersection(geom, R); } catch (e2) { part = []; } }
        ain = mpArea(part);
      }
      if (!(ain > 0)) { stats.noIntersect = (stats.noIntersect || 0) + 1; continue; }
      const pnu = set.dbf.get(rec.idx, set.pnuF), lab = pnuLabel(pnu, set.jbF ? set.dbf.get(rec.idx, set.jbF) : "") || { code: "", jibun: "", jimok: "" };
      let flag = lab.code ? "" : "PNU없음";
      const [sido, sgg, emd, ri] = (B[lab.code] || ["", "", "", ""]);
      if (lab.code && !sido) flag = "법정동코드없음";
      const L = [sgg, emd, ri].filter(Boolean).join(" ") || lab.code || "미상";
      admin[L] = { sido, sgg, emd, ri: ri || emd };
      stats["flag_" + (flag || "ok")] = (stats["flag_" + (flag || "ok")] || 0) + 1;
      feats.push({ id: ++fid, layer: L, ri: ri || emd, jibun: lab.jibun, jimok: lab.jimok, pnu: pnu.replace(/\D/g, ""),
        area_dwg: Math.round(adwg * 100) / 100, area_in: Math.round(ain * 100) / 100, ratio: Math.round(ain / adwg * 10000) / 10000, flag,
        geom: geom.map(p => p.map(r => r2(closeRing(r)))), part: part.map(p => p.map(r => r2(closeRing(r)))) });
    }
    if (!feats.length) continue;
    const fb = bboxOf(feats.flatMap(f => f.geom[0][0])), win = [fb[0] - 500, fb[1] - 500, fb[2] + 500, fb[3] + 500];
    const Rc = []; for (const p of R) { const ex = clipRing(p[0], win); if (ex) Rc.push([ex]); }
    datas.push({ source: (set.show || set.name) + ".shp", source_type: "shp", no_prj: !set.prj, zone_source: riverLayer, river_layer: riverLayer.replace(/^\[SHP\] /, ""), crs_default: zoneCrs, engine: "browser",
      features: feats, river: Rc.map(p => p.map(r => r2(closeRing(r)))), admin_default: admin, stats });
  }
  progress("완료", 100);
  post({ type: "done", datas });
}

/* ================= 구역선만 따로 읽기 (구역선 설정) ================= */
let ZS = null;
async function parseZones(files) {
  progress("구역선 파일 읽는 중", 0);
  const { sets, dxfs } = await collectFiles(files);
  const zones = {};
  for (const d of dxfs) { const z = await parse(d.blob instanceof File ? d.blob : new File([d.blob], d.name), true); for (const L in z) (zones[L] ||= []).push(...z[L]); }
  const zsets = sets.map(s => Object.assign(s, setInfo(s))).filter(s => !s.pnuF);
  ZS = { zones, zsets, src: [...dxfs.map(d => d.name), ...zsets.map(s => s.name + ".shp")].join(", ") };
  const list = Object.entries(zones).map(([layer, rings]) => ({ layer, count: rings.length, area: rings.reduce((s, r) => s + Math.abs(ringArea(r)), 0) / 1e6 }));
  for (const z of zsets) list.push({ layer: "[SHP] " + z.name, count: z.dbf.n, area: 0 });
  list.sort((a, b) => b.area - a.area);
  if (!list.length) throw new Error("구역선 후보가 없습니다. '구역'이나 '하천'이 들어간 레이어의 닫힌 도형이 있는 DXF(또는 구역 SHP)를 고르세요");
  post({ type: "zones", zones: list, name: ZS.src, version: "구역선", zoneOnly: true });
}
function getZone(layer, zoneCrs) {
  const ZC = CRS_DEFS[zoneCrs] || CRS_DEFS["EPSG:5176"];
  let rings;
  if (layer.startsWith("[SHP] ")) { const z = ZS.zsets.find(s => "[SHP] " + s.name === layer), tf = proj4(z.proj || ZC, ZC).forward; rings = []; for (const rec of shpRecords(z.shp)) for (const p of shpPolys(rec, tf)) rings.push(p[0]); }
  else rings = ZS.zones[layer];
  const r3 = r => r.map(([x, y]) => [Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000]);
  post({ type: "zone", zone: { name: layer.replace(/^\[SHP\] /, ""), source: ZS.src, crs: zoneCrs, rings: rings.map(r3), area: rings.reduce((s, r) => s + Math.abs(ringArea(r)), 0) / 1e6 } });
}
