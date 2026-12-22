"""DXF 평면도 -> 웹앱용 편입필지 데이터(JSON) 변환.

사용법:
  python tools/preprocess.py 평면도1.dxf 평면도2.dxf ... --river "!!!하천구역(25.07.10)-상류와맞춤" --out data
  python tools/preprocess.py 도면폴더 --out data            (폴더 안의 DXF 전부)
  python tools/preprocess.py 평면도.dxf --list-layers        (하천구역 후보 레이어 보기)

- 지적 레이어: 레이어 이름이 '...리' 로 끝나거나 '지적'/'지번'을 포함하는 레이어
  (블록(INSERT)으로 들어온 연속지적도도 분해해서 읽음)
- 지번 문자: 같은 레이어의 TEXT ("123-4답", "산13-3 임")
- 신규 하천구역: --river 로 지정한 레이어의 닫힌 폴리라인
"""
import argparse, json, re, collections, sys, time, logging
logging.getLogger("fontTools").setLevel(logging.ERROR)  # 글꼴 검사 경고 숨김
import ezdxf
from shapely.geometry import Polygon, Point, box, mapping
from shapely.ops import unary_union
from shapely import STRtree
import shapely

CAD_RE = re.compile(r"(리$|지적|지번)")
SKIP_PREFIX = ("!", "@", "#", "$", "0-", "하천")
ZONE_RE = re.compile(r"(구역|하천)")
TXT_RE = re.compile(r"^\s*(산)?\s*(\d+(?:-\d+)?)\s*([가-힣]?)\s*$")


def is_cad_layer(name):
    return CAD_RE.search(name) and not name.startswith(SKIP_PREFIX) or name.startswith("@@")


def ri_name(layer):
    # "개진면 구곡리 지번(MLTM_...)" -> 구곡리 / "@@고령군 다산면 곽촌리 지적" -> 곽촌리 / "금포리" -> 금포리
    m = re.findall(r"([가-힣]+리)", layer)
    return m[-1] if m else layer


def text_point(e):
    """문자의 가운데 점(대략). 왼쪽 아래 삽입점을 쓰면 옆 필지로 넘어가는 경우가 많음."""
    import math
    t = e.dxf.text or ""
    h = e.dxf.get("height", 1.0) or 1.0
    w = sum((1.0 if ord(c) > 0x3000 else 0.6) for c in t) * h * e.dxf.get("width", 1.0)
    rot = math.radians(e.dxf.get("rotation", 0.0))
    halign, valign = e.dxf.get("halign", 0), e.dxf.get("valign", 0)
    if (halign or valign) and e.dxf.hasattr("align_point"):
        p = e.dxf.align_point
        # 정렬점 기준 보정: 가운데(1)/오른쪽(2), 중간(2)/위(3)
        fx = {0: 0.5, 1: 0.0, 2: -0.5, 4: 0.0}.get(halign, 0.0)
        fy = {0: 0.5, 1: 0.5, 2: 0.0, 3: -0.5}.get(valign, 0.0)
    else:
        p = e.dxf.insert
        fx, fy = 0.5, 0.5
    dx, dy = fx * w, fy * h
    return (p.x + dx * math.cos(rot) - dy * math.sin(rot), p.y + dx * math.sin(rot) + dy * math.cos(rot))


def read_dxf(path, zones_only=False):
    doc = ezdxf.readfile(path)
    msp = doc.modelspace()
    polys = collections.defaultdict(dict)   # layer -> key -> coords
    texts = collections.defaultdict(dict)   # layer -> key -> (txt,x,y,h)
    zones = collections.defaultdict(list)    # '구역'/'하천' 레이어의 닫힌 폴리라인 (하천구역 후보)

    def add_poly(L, e):
        pts = [(round(x, 3), round(y, 3)) for x, y, *_ in e.get_points()]
        if len(pts) < 3:
            return
        key = (len(pts), pts[0], pts[len(pts) // 2])
        polys[L][key] = pts

    def add_text(L, e):
        x, y = text_point(e)
        t = e.dxf.text
        key = (t, round(x, 2), round(y, 2))
        texts[L][key] = (t, x, y, e.dxf.get("height", 0))

    def walk(entity, L, depth=0):
        ty = entity.dxftype()
        if ty == "LWPOLYLINE":
            add_poly(L, entity)
        elif ty == "TEXT":
            add_text(L, entity)
        elif ty == "INSERT" and depth < 3:
            for v in entity.virtual_entities():
                walk(v, L, depth + 1)

    for e in msp:
        L = e.dxf.layer
        if ZONE_RE.search(L) and e.dxftype() == "LWPOLYLINE":
            pts = [(x, y) for x, y, *_ in e.get_points()]
            closed = e.closed or (len(pts) > 3 and pts[0] == pts[-1])
            if len(pts) >= 3 and closed:
                zones[L].append(Polygon(pts).buffer(0))
        elif not zones_only and is_cad_layer(L):
            walk(e, L)
    # '@@... 지적'(경계) + '@@... 지번'(문자)처럼 나뉜 레이어를 하나로 묶음
    for L in list(texts):
        if L not in polys and "지번" in L:
            mate = L.replace("지번", "지적")
            if mate in polys:
                texts[mate].update(texts.pop(L))
    return polys, texts, zones


def parse_label(t):
    t = t.replace(" ", "")
    m = TXT_RE.match(t)
    if not m:
        return None
    san, num, jimok = m.groups()
    return {"san": bool(san), "jibun": ("산" if san else "") + num, "jimok": jimok or ""}


def r2(coords):
    return [[round(x, 2), round(y, 2)] for x, y in coords]


def geom_rings(g):
    """Polygon/MultiPolygon -> list of polygons, each a list of rings (TM 좌표)."""
    out = []
    gs = [g] if g.geom_type == "Polygon" else [x for x in getattr(g, "geoms", []) if x.geom_type == "Polygon"]
    for p in gs:
        if p.is_empty:
            continue
        out.append([r2(p.exterior.coords)] + [r2(i.coords) for i in p.interiors])
    return out


def zone_summary(zones):
    return sorted(((L, len(g), round(sum(p.area for p in g) / 1e6, 3)) for L, g in zones.items()), key=lambda x: -x[2])


def process_one(path, river_layer, out_dir):
    import os
    t0 = time.time()
    name = os.path.basename(path.replace("\\", "/"))
    print(f"\n[{name}] 읽는 중… (200MB 도면은 1분 안팎)", flush=True)
    polys, texts, zones = read_dxf(path)
    print(f"\n[{name}] 읽기 {time.time()-t0:.0f}초, 지적 레이어 {len(polys)}개")
    if river_layer not in zones:
        print("  ! 하천구역 레이어를 찾지 못했습니다:", river_layer)
        print("  이 도면의 후보 레이어 (닫힌 도형 수, 면적 km2):")
        for L, n, a in zone_summary(zones):
            print(f"    {L}  ({n}개, {a})")
        return None
    R = unary_union(zones[river_layer])
    if not polys:
        print("  ! 지적 레이어를 찾지 못했습니다")
        return None
    xs, ys = [], []
    for L in polys:
        for p in polys[L].values():
            xs += [p[0][0]]; ys += [p[0][1]]
    clip = box(min(xs) - 500, min(ys) - 500, max(xs) + 500, max(ys) + 500)
    Rc = R.intersection(clip)
    Rprep = shapely.prepared.prep(Rc) if hasattr(shapely, "prepared") else Rc

    features = []
    stats = collections.Counter()
    fid = 0
    for L in sorted(polys):
        geoms = []
        for pts in polys[L].values():
            g = Polygon(pts)
            if not g.is_valid:
                g = g.buffer(0)
            if g.is_empty or g.area <= 0:
                continue
            geoms.append(g)
        # 안쪽에 다른 필지를 품은 바깥 폴리라인은 그 부분을 구멍으로 처리 (연속지적도 도넛형 필지)
        t0tree = STRtree(geoms)
        fixed = []
        for k, g in enumerate(geoms):
            inner = [geoms[j] for j in t0tree.query(g, predicate="contains_properly") if j != k]
            if inner:
                g2 = g.difference(unary_union(inner))
                if not g2.is_empty and g2.area > 0:
                    g = g2
                stats["holes_fixed"] += 1
            fixed.append(g)
        geoms = fixed
        tlist = list(texts[L].values())
        tpts = [Point(x, y) for _, x, y, _ in tlist]
        ttree = STRtree(tpts) if tpts else None
        gtree = STRtree(geoms)
        hit_idx = gtree.query(Rc, predicate="intersects")
        stats["parcels_total"] += len(geoms)
        for i in hit_idx:
            g = geoms[i]
            inter = g.intersection(Rc)
            ia = inter.area
            if ia <= 0:
                continue
            # 지번 문자 매칭
            label, flag = None, ""
            if ttree is not None:
                cand = [j for j in ttree.query(g, predicate="intersects")]
                parsed = [(j, parse_label(tlist[j][0])) for j in cand]
                parsed = [(j, p) for j, p in parsed if p]
                uniq = {p["jibun"] + p["jimok"]: (j, p) for j, p in parsed}
                if len(uniq) == 1:
                    label = list(uniq.values())[0][1]
                elif len(uniq) > 1:
                    c = g.representative_point()
                    j, label = min(uniq.values(), key=lambda jp: tpts[jp[0]].distance(c))
                    flag = "지번문자여러개"
                else:
                    near = ttree.query_nearest(g.representative_point(), max_distance=5, return_distance=False)
                    for j in near:
                        p = parse_label(tlist[j][0])
                        if p:
                            label, flag = p, "지번추정(필지밖문자)"
                            break
            if label is None:
                label, flag = {"san": False, "jibun": "", "jimok": ""}, "지번없음"
            stats["flag_" + (flag or "ok")] += 1
            fid += 1
            features.append({
                "id": fid,
                "layer": L,
                "ri": ri_name(L),
                "jibun": label["jibun"],
                "jimok": label["jimok"],
                "area_dwg": round(g.area, 2),
                "area_in": round(ia, 2),
                "ratio": round(ia / g.area, 4),
                "flag": flag,
                "geom": geom_rings(g),
                "part": geom_rings(inter),
            })
    print("  ", dict(stats))
    stem = re.sub(r"[^0-9A-Za-z.-]+", "_", os.path.splitext(name)[0]).strip("_.") or "drawing"

    layers = sorted({f["layer"] for f in features})
    admin = {L: {"sido": "", "sgg": "", "emd": "", "ri": ri_name(L)} for L in layers}
    river_out = geom_rings(Rc.simplify(0.05))
    json.dump({"source": name, "river_layer": river_layer, "zones": [z[0] for z in zone_summary(zones)], "crs_default": "EPSG:5176",
               "features": features, "river": river_out, "admin_default": admin},
              open(os.path.join(out_dir, stem + ".json"), "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
    print(f"  저장: {stem}.json ({len(features)}개 조각, {time.time()-t0:.0f}초)")
    return stem + ".json"


# ---------------------------------------------------------------- SHP 지적
# 좌표계: 도면(DXF)은 기본 Bessel 동부원점(EPSG:5176). 앱(js/app.js)과 같은 정의를 써서 PC/브라우저 결과가 같도록 함
BESSEL_TOWGS84 = "+towgs84=-115.80,474.99,674.11,1.16,-2.31,-1.63,6.43"
CRS_DEFS = {
    "EPSG:5176": "+proj=tmerc +lat_0=38 +lon_0=129.002890277778 +k=1 +x_0=200000 +y_0=500000 +ellps=bessel +units=m +no_defs " + BESSEL_TOWGS84,
    "EPSG:5183": "+proj=tmerc +lat_0=38 +lon_0=129 +k=1 +x_0=200000 +y_0=500000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs",
    "EPSG:5186": "+proj=tmerc +lat_0=38 +lon_0=127 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs",
    "EPSG:5187": "+proj=tmerc +lat_0=38 +lon_0=129 +k=1 +x_0=200000 +y_0=600000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs",
    "EPSG:5174": "+proj=tmerc +lat_0=38 +lon_0=127.002890277778 +k=1 +x_0=200000 +y_0=500000 +ellps=bessel +units=m +no_defs " + BESSEL_TOWGS84,
    "EPSG:5179": "+proj=tmerc +lat_0=38 +lon_0=127.5 +k=0.9996 +x_0=1000000 +y_0=2000000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs",
}


def prj_to_proj4(wkt):
    """.prj(WKT)의 투영 변수를 읽어 proj4 문자열로. Bessel이면 한국 표준 7변수(towgs84)를 붙임."""
    def par(n, d=None):
        m = re.search(r'PARAMETER\[\s*"%s"\s*,\s*([-\d.eE+]+)' % n, wkt, re.I)
        return float(m.group(1)) if m else d
    bessel = bool(re.search(r"bessel", wkt, re.I))
    if not re.search(r"PROJCS|PROJCRS", wkt, re.I):
        return "+proj=longlat +datum=WGS84 +no_defs"
    s = (f"+proj=tmerc +lat_0={par('latitude_of_origin', 38)} +lon_0={par('central_meridian', 127)} "
         f"+k={par('scale_factor', 1)} +x_0={par('false_easting', 200000)} +y_0={par('false_northing', 500000)} "
         f"+ellps={'bessel' if bessel else 'GRS80'} +units=m +no_defs")
    return s + (" " + BESSEL_TOWGS84 if bessel else " +towgs84=0,0,0,0,0,0,0")


_BJD = None
def bjd_lookup(code):
    """법정동코드 10자리 -> [시도, 시군구, 읍면동, 리]"""
    global _BJD
    if _BJD is None:
        import os
        p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "bjd.json")
        try:
            _BJD = json.load(open(p, encoding="utf-8"))
        except Exception:
            print("  ! data/bjd.json(법정동코드)을 찾지 못해 행정구역을 비워 둡니다")
            _BJD = {}
    v = _BJD.get(code)
    return (v[:4] if v else ["", "", "", ""])


def pnu_label(pnu, jibun_txt=""):
    """PNU 19자리 = 법정동코드10 + 대장구분1(1 토지, 2 임야=산) + 본번4 + 부번4"""
    pnu = re.sub(r"\D", "", str(pnu or ""))
    if len(pnu) != 19:
        return None
    bon, bu = int(pnu[11:15]), int(pnu[15:19])
    jb = ("산" if pnu[10] == "2" else "") + str(bon) + (f"-{bu}" if bu else "")
    jm = re.findall(r"[가-힣]", str(jibun_txt or "").replace("산", "", 1) if str(jibun_txt or "").startswith("산") else str(jibun_txt or ""))
    return {"code": pnu[:10], "jibun": jb, "jimok": jm[-1] if jm else ""}


def shp_rings_to_polys(shape):
    """SHP 다각형(바깥 고리 시계방향, 구멍 반시계방향) -> shapely (Multi)Polygon"""
    from shapely.geometry import MultiPolygon
    pts, parts = shape.points, list(shape.parts) + [len(shape.points)]
    rings = [pts[parts[i]:parts[i + 1]] for i in range(len(parts) - 1)]
    outers, holes = [], []
    for r in rings:
        if len(r) < 4:
            continue
        a = sum((r[i - 1][0] * r[i][1] - r[i][0] * r[i - 1][1]) for i in range(len(r)))
        (outers if a < 0 else holes).append(r)
    if not outers:  # 방향이 뒤집힌 자료
        outers, holes = holes, []
    polys = [[Polygon(o), []] for o in outers]
    for h in holes:
        hp = Polygon(h)
        for p in polys:
            if p[0].contains(hp.representative_point()):
                p[1].append(h); break
    out = [Polygon(p[0].exterior.coords, p[1]) for p in polys]
    g = out[0] if len(out) == 1 else MultiPolygon(out)
    return g if g.is_valid else g.buffer(0)


def reproject(tf, g):
    import numpy as np
    return shapely.transform(g, lambda c: np.column_stack(tf.transform(c[:, 0], c[:, 1])))


def shp_encoding(path):
    import os
    cpg = os.path.splitext(path)[0] + ".cpg"
    if os.path.exists(cpg):
        t = open(cpg, encoding="ascii", errors="ignore").read().strip().lower()
        if "utf" in t:
            return "utf-8"
        if "949" in t or "euc" in t or "ks" in t:
            return "cp949"
    return "cp949"   # 국내 연속지적도 기본


def sidecar(path, ext):
    """같은 이름의 .dbf/.prj/.shx/.cpg 찾기. 없으면 밑줄·공백만 다른 이름도 허용"""
    import os, glob
    base = os.path.splitext(path)[0]
    for e in (ext, ext.upper()):
        if os.path.exists(base + e):
            return base + e
    norm = lambda n: re.sub(r"[\s_\-()\[\]]+", "", os.path.splitext(os.path.basename(n))[0]).lower()
    d = os.path.dirname(path) or "."
    cands = sorted(set(glob.glob(os.path.join(d, "*" + ext)) + glob.glob(os.path.join(d, "*" + ext.upper()))))
    for c in cands:
        if norm(c) == norm(path):
            return c
    shps = glob.glob(os.path.join(d, "*.[sS][hH][pP]"))
    if len(cands) == 1 and (len(shps) == 1 or ext == ".prj"):   # 폴더에 하나뿐이면 그것을 씀 (.prj는 여러 SHP가 같이 씀)
        return cands[0]
    return None


def open_shp(path):
    import shapefile
    dbf, shx = sidecar(path, ".dbf"), sidecar(path, ".shx")
    if not dbf:
        raise SystemExit(f"! {path} 와 같은 이름의 .dbf 파일이 없습니다")
    r = shapefile.Reader(shp=open(path, "rb"), dbf=open(dbf, "rb"), shx=open(shx, "rb") if shx else None,
                         encoding=shp_encoding(dbf), encodingErrors="replace")
    prj = sidecar(path, ".prj")
    wkt = open(prj, encoding="utf-8", errors="ignore").read() if prj else ""
    names = [f[0] for f in r.fields[1:]]
    pnu_f = next((n for n in names if n.upper() == "PNU"), None)
    if not pnu_f and len(r):
        rec = r.record(0)
        pnu_f = next((n for n in names if re.fullmatch(r"\d{19}", str(rec[n]))), None)
    jb_f = next((n for n in names if "JIBUN" in n.upper()), None)
    return r, wkt, pnu_f, jb_f


def shp_zone_polys(path, to_crs):
    """PNU가 없는 SHP는 구역선(하천구역 등)으로 봄"""
    from pyproj import Transformer
    r, wkt, _, _ = open_shp(path)
    tf = Transformer.from_crs(prj_to_proj4(wkt) if wkt else to_crs, to_crs, always_xy=True)
    return [reproject(tf, shp_rings_to_polys(s)) for s in r.shapes() if s.points]


def process_shp(path, zones, river_layer, out_dir, zone_crs, zone_src_name):
    import os
    from pyproj import Transformer
    t0 = time.time()
    name = os.path.basename(path)
    print(f"\n[{name}] SHP 지적 읽는 중…", flush=True)
    r, wkt, pnu_f, jb_f = open_shp(path)
    if not pnu_f:
        print("  ! PNU 속성을 찾지 못했습니다. 지적 SHP가 맞는지 확인하세요"); return None
    src = prj_to_proj4(wkt) if wkt else zone_crs
    if not wkt:
        print("  ! .prj 파일이 없어 구역선과 같은 좌표계로 가정합니다")
    fwd = Transformer.from_crs(src, zone_crs, always_xy=True)
    inv = Transformer.from_crs(zone_crs, src, always_xy=True)
    R = unary_union(zones[river_layer])
    # 하천구역 범위(+500m)를 SHP 좌표로 바꿔 먼저 걸러냄
    x0, y0, x1, y1 = R.bounds
    cx, cy = inv.transform([x0 - 500, x1 + 500, x0 - 500, x1 + 500], [y0 - 500, y0 - 500, y1 + 500, y1 + 500])
    bb = (min(cx), min(cy), max(cx), max(cy))
    feats, stats, fid = [], collections.Counter(), 0
    admin = {}
    for i, sr in enumerate(r.iterShapeRecords()):
        s = sr.shape
        if not s.points:
            continue
        b = s.bbox
        if b[2] < bb[0] or b[0] > bb[2] or b[3] < bb[1] or b[1] > bb[3]:
            continue
        stats["near"] += 1
        g = reproject(fwd, shp_rings_to_polys(s))
        if g.is_empty or g.area <= 0 or not g.intersects(R):
            continue
        inter = g.intersection(R)
        ia = inter.area
        if ia <= 0:
            continue
        rec = sr.record
        lab = pnu_label(rec[pnu_f], rec[jb_f] if jb_f else "")
        flag = ""
        if not lab:
            lab, flag = {"code": "", "jibun": "", "jimok": ""}, "PNU없음"
        sido, sgg, emd, ri = bjd_lookup(lab["code"])
        if lab["code"] and not sido:
            flag = "법정동코드없음"
        L = " ".join(x for x in (sgg, emd, ri) if x) or lab["code"] or "미상"
        admin[L] = {"sido": sido, "sgg": sgg, "emd": emd, "ri": ri or emd}
        stats["flag_" + (flag or "ok")] += 1
        fid += 1
        feats.append({"id": fid, "layer": L, "ri": ri or emd, "jibun": lab["jibun"], "jimok": lab["jimok"],
                      "pnu": re.sub(r"\D", "", str(rec[pnu_f] or "")), "area_dwg": round(g.area, 2), "area_in": round(ia, 2),
                      "ratio": round(ia / g.area, 4), "flag": flag, "geom": geom_rings(g), "part": geom_rings(inter)})
    print("  ", dict(stats))
    if not feats:
        print("  ! 하천구역과 겹치는 지적이 없습니다 (좌표계나 구역 레이어 확인)"); return None
    gb = unary_union([box(*Polygon(f["geom"][0][0]).bounds) for f in feats]).bounds
    Rc = R.intersection(box(gb[0] - 500, gb[1] - 500, gb[2] + 500, gb[3] + 500))
    asc = re.sub(r"[^0-9A-Za-z.-]+", "_", os.path.splitext(name)[0]).strip("_.")
    parent = re.sub(r"[^0-9A-Za-z.-]+", "_", os.path.basename(os.path.dirname(os.path.abspath(path)))).strip("_.")
    if os.path.exists(os.path.join(out_dir, "shp_" + "_".join(x for x in (collections.Counter(f["pnu"][:5] for f in feats if f.get("pnu")).most_common(1)[0][0], asc) if x) + ".json")) and parent:
        asc = (asc + "_" + parent).strip("_")   # 다른 폴더에 같은 이름 세트가 있으면 덮어쓰지 않도록
    sggc = collections.Counter(f["pnu"][:5] for f in feats if f.get("pnu")).most_common(1)
    stem = "shp_" + "_".join(x for x in (sggc[0][0] if sggc else "", asc) if x)
    crs_name = next((k for k, v in CRS_DEFS.items() if v == zone_crs), "EPSG:5176")
    json.dump({"source": name, "source_type": "shp", "zone_source": zone_src_name, "river_layer": river_layer, "crs_default": crs_name,
               "features": feats, "river": geom_rings(Rc.simplify(0.05)), "admin_default": admin},
              open(os.path.join(out_dir, stem + ".json"), "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
    print(f"  저장: {stem}.json ({len(feats)}개 조각, {time.time()-t0:.0f}초)")
    return stem + ".json"


def main():
    import os, glob
    ap = argparse.ArgumentParser(description="평면도 DXF 또는 지적 SHP -> 편입필지 JSON (여러 파일 가능)")
    ap.add_argument("dxf", nargs="+", help="DXF/SHP 파일들 (폴더를 주면 안의 *.dxf, *.shp 전부). SHP 지적을 줄 때는 구역선 DXF(또는 SHP)를 같이 줌")
    ap.add_argument("--dxf-crs", default="EPSG:5176", choices=sorted(CRS_DEFS), help="구역선 DXF의 좌표계 (기본 Bessel 동부원점)")
    ap.add_argument("--river", default="!!!하천구역(25.07.10)-상류와맞춤", help="신규 하천구역 레이어 이름")
    ap.add_argument("--out", default="data")
    ap.add_argument("--list-layers", action="store_true", help="하천구역 후보 레이어만 보여주고 끝냄")
    a = ap.parse_args()
    files = []
    for p in a.dxf:
        files += sorted(glob.glob(os.path.join(p, "**", "*.[dD][xX][fF]"), recursive=True) + glob.glob(os.path.join(p, "**", "*.[sS][hH][pP]"), recursive=True)) if os.path.isdir(p) else [p]
    os.makedirs(a.out, exist_ok=True)
    shps = [f for f in files if f.lower().endswith(".shp")]
    dxfs = [f for f in files if f.lower().endswith(".dxf")]
    if a.list_layers:
        for f in files:
            _, _, zones = read_dxf(f)
            print(f"\n[{os.path.basename(f)}] 하천구역 후보 레이어 (닫힌 도형 수, 면적 km2)")
            for L, n, ar in zone_summary(zones):
                print(f"  {L}  ({n}개, {ar})")
        return
    if shps:
        # SHP 모드: PNU가 있는 SHP = 지적, 나머지 SHP와 DXF = 구역선
        zone_crs = CRS_DEFS[a.dxf_crs]
        cad, zones, zsrc = [], collections.defaultdict(list), []
        for f in shps:
            _, _, pnu_f, _ = open_shp(f)
            if pnu_f:
                cad.append(f)
            else:
                zones[os.path.splitext(os.path.basename(f))[0]] += shp_zone_polys(f, zone_crs); zsrc.append(os.path.basename(f))
        for f in dxfs:
            print(f"\n[{os.path.basename(f)}] 구역선 읽는 중…", flush=True)
            for L, g in read_dxf(f, zones_only=True)[2].items():
                zones[L] += g
            zsrc.append(os.path.basename(f))
        if not zones:
            # 구역선을 같이 주지 않으면 저장소의 data/zone.json (앱의 '구역선 설정'에서 받은 파일) 사용
            zp = next((p for p in (os.path.join(a.out, "zone.json"), os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "zone.json")) if os.path.exists(p)), None)
            if zp:
                zj = json.load(open(zp, encoding="utf-8"))
                zones[zj["name"]] = [Polygon(r).buffer(0) for r in zj["rings"] if len(r) >= 3]
                zone_crs = CRS_DEFS.get(zj.get("crs", "EPSG:5176"), zone_crs)
                a.river = zj["name"]; zsrc.append("zone.json (" + zj.get("source", "") + ")")
                print(f"\n구역선: data/zone.json → {zj['name']} ({zj.get('crs')})")
        river = a.river if a.river in zones else (next(iter(zones)) if len(zones) == 1 else None)
        if not cad or not river:
            print("\n! SHP 처리에는 PNU가 있는 지적 SHP와 구역선이 필요합니다. 구역선 DXF를 같이 끌어다 놓거나, 앱의 '구역선 설정'에서 받은 zone.json을 data 폴더에 넣으세요.")
            if zones:
                print("  구역 후보 (닫힌 도형 수, 면적 km2):")
                for L, n, ar in zone_summary(zones):
                    print(f"    {L}  ({n}개, {ar})")
            return
        done = [x for x in (process_shp(f, zones, river, a.out, zone_crs, ", ".join(zsrc)) for f in cad) if x]
        files = cad
    else:
        done = [x for x in (process_one(f, a.river, a.out) for f in files) if x]
    mpath = os.path.join(a.out, "manifest.json")
    try:
        man = json.load(open(mpath, encoding="utf-8"))
    except Exception:
        man = []
    for d in done:
        if d not in man:
            man.append(d)
    json.dump(man, open(mpath, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(f"\n완료: {len(done)}/{len(files)}개. 목록 파일 {mpath} 갱신")


if __name__ == "__main__":
    main()
