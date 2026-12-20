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


def read_dxf(path):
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
        elif is_cad_layer(L):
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
    polys, texts, zones = read_dxf(path)
    name = os.path.basename(path.replace("\\", "/"))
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



def main():
    import os, glob
    ap = argparse.ArgumentParser(description="평면도 DXF -> 편입필지 JSON (여러 파일 가능)")
    ap.add_argument("dxf", nargs="+", help="DXF 파일들 (폴더를 주면 안의 *.dxf 전부)")
    ap.add_argument("--river", default="!!!하천구역(25.07.10)-상류와맞춤", help="신규 하천구역 레이어 이름")
    ap.add_argument("--out", default="data")
    ap.add_argument("--list-layers", action="store_true", help="하천구역 후보 레이어만 보여주고 끝냄")
    a = ap.parse_args()
    files = []
    for p in a.dxf:
        files += sorted(glob.glob(os.path.join(p, "*.dxf")) + glob.glob(os.path.join(p, "*.DXF"))) if os.path.isdir(p) else [p]
    os.makedirs(a.out, exist_ok=True)
    if a.list_layers:
        for f in files:
            _, _, zones = read_dxf(f)
            print(f"\n[{os.path.basename(f)}] 하천구역 후보 레이어 (닫힌 도형 수, 면적 km2)")
            for L, n, ar in zone_summary(zones):
                print(f"  {L}  ({n}개, {ar})")
        return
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
    print(f"\n완료: {len(done)}/{len(files)}개 도면. 목록 파일 {mpath} 갱신")


if __name__ == "__main__":
    main()
