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
  "https://cdn.jsdelivr.net/npm/fflate@0.8.2/umd/index.js"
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
    if (e.data.cmd === "parse") await parse(e.data.file);
    else if (e.data.cmd === "compute") compute(e.data.river);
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

async function parse(file) {
  const { bytes, name } = await getBytes(file);
  const total = bytes ? bytes.length : file.size;
  // 버전 확인 → 2007 이전 DXF는 EUC-KR(ANSI_949), 이후는 UTF-8
  const headBytes = bytes ? bytes.subarray(0, 65536) : new Uint8Array(await file.slice(0, 65536).arrayBuffer());
  const head = new TextDecoder("latin1").decode(headBytes);
  const ver = (head.match(/\$ACADVER\s*\r?\n\s*1\s*\r?\n\s*(AC\d+)/) || [])[1] || "AC1032";
  const enc = ver < "AC1021" ? "euc-kr" : "utf-8";
  const dec = new TextDecoder(enc);

  const P = new Parser();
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
  S = expand(P, name);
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
