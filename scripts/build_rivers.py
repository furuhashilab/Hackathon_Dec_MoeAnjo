"""横瀬川の川データと地名ラベルを作るスクリプト

1) fetch : 地理院「最適化ベクトルタイル」(optimal_bvmap-v1, z14) から
           河川中心線 (RvrCL) と注記 (Anno) を取り出し、data/raw/ に GeoJSON で保存する。
2) build : 河川中心線をつなげてネットワークにし、荒川との合流点から上流へたどって
           本流（横瀬川）・支流・沢（ストラーラー次数で区分）に分ける。
           結果を data/processed/rivers.geojson に書き出す。

使い方:
    pip install -r scripts/requirements.txt mapbox-vector-tile
    python scripts/build_rivers.py fetch   # ネットワークが必要（初回のみ）
    python scripts/build_rivers.py build

出典: 国土地理院 ベクトルタイル（最適化ベクトルタイル）を加工して作成
"""

from __future__ import annotations

import heapq
import json
import math
import sys
import time
import urllib.request
from collections import defaultdict, deque
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw"
OUT = ROOT / "data" / "processed"

Z = 14
BBOX = (139.03, 35.90, 139.21, 36.07)  # 横瀬川の流域と荒川との合流点を含む範囲
TILE_URL = "https://cyberjapandata.gsi.go.jp/xyz/optimal_bvmap-v1/{z}/{x}/{y}.pbf"

RAW_RIVERS = RAW / "gsi_rivers_rvrcl.geojson"
RAW_ANNO = RAW / "gsi_annotations.geojson"
RAW_WATER = RAW / "gsi_water_area.geojson"

# 注記の位置（地理院の注記）を手がかりにする地点
YOKOZE_UPSTREAM_LABEL = (139.1626, 35.9666)   # 横瀬川（上流側の注記）
YOKOZE_DOWNSTREAM_LABEL = (139.1113, 36.0260)  # 横瀬川（下流側の注記）
ARAKAWA_A = (139.0425, 35.9655)                # 荒川（上流側の注記）
ARAKAWA_B = (139.0928, 36.0389)                # 荒川（下流側の注記）

# 地図に出す地名（地理院の注記から名前で選ぶ）
PLACE_NAMES = {
    "312": ["武甲山", "二子山", "丸山", "大持山", "小持山"],          # 山
    "332": ["正丸峠", "刈場坂峠", "大野峠", "妻坂峠", "山伏峠"],     # 峠
    "422": ["横瀬駅", "芦ヶ久保駅", "西武秩父駅", "大野原駅"],         # 駅
}
RIVER_LABELS = ["横瀬川", "生川", "小島沢川", "曽沢", "荒川"]


# ---------------------------------------------------------------- fetch

def tile_range():
    def xy(lon, lat):
        n = 2 ** Z
        x = int((lon + 180) / 360 * n)
        y = int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)
        return x, y

    x0, y1 = xy(BBOX[0], BBOX[1])
    x1, y0 = xy(BBOX[2], BBOX[3])
    return range(x0, x1 + 1), range(y0, y1 + 1)


def to_lonlat(x, y, px, py, extent):
    n = 2 ** Z
    lon = (x + px / extent) / n * 360 - 180
    lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (y + py / extent) / n))))
    return [round(lon, 7), round(lat, 7)]


def fetch():
    import mapbox_vector_tile as mvt

    xs, ys = tile_range()
    rivers, annos, waters = [], [], []
    for x in xs:
        for y in ys:
            url = TILE_URL.format(z=Z, x=x, y=y)
            try:
                with urllib.request.urlopen(url, timeout=30) as r:
                    data = r.read()
            except Exception as e:  # 海や範囲外はタイルがない
                print("skip", url, e)
                continue
            t = mvt.decode(data, default_options={"y_coord_down": True})
            for name, out in (("RvrCL", rivers), ("Anno", annos), ("WA", waters)):
                layer = t.get(name)
                if not layer:
                    continue
                ext = layer.get("extent", 4096)
                for f in layer["features"]:
                    g = f["geometry"]
                    conv = lambda c: to_lonlat(x, y, c[0], c[1], ext)  # noqa: E731
                    if g["type"] == "LineString":
                        geom = {"type": "LineString", "coordinates": [conv(c) for c in g["coordinates"]]}
                    elif g["type"] == "MultiLineString":
                        geom = {"type": "MultiLineString", "coordinates": [[conv(c) for c in l] for l in g["coordinates"]]}
                    elif g["type"] == "Polygon":
                        geom = {"type": "Polygon", "coordinates": [[conv(c) for c in r] for r in g["coordinates"]]}
                    elif g["type"] == "MultiPolygon":
                        geom = {"type": "MultiPolygon", "coordinates": [[[conv(c) for c in r] for r in pg] for pg in g["coordinates"]]}
                    elif g["type"] == "Point":
                        geom = {"type": "Point", "coordinates": conv(g["coordinates"])}
                    else:
                        continue
                    props = {k: v for k, v in f["properties"].items() if k.startswith("vt_")}
                    out.append({"type": "Feature", "properties": props, "geometry": geom})
            time.sleep(0.05)
    for path, feats in ((RAW_RIVERS, rivers), (RAW_ANNO, annos), (RAW_WATER, waters)):
        path.write_text(json.dumps({"type": "FeatureCollection", "features": feats}, ensure_ascii=False), encoding="utf-8")
        print(path.name, len(feats))


# ---------------------------------------------------------------- build

SNAP = 0.00002  # 約2m：タイルの境目で切れた線をつなぐための丸め


def key(c):
    return (round(c[0] / SNAP), round(c[1] / SNAP))


def dist(a, b):
    dx = (a[0] - b[0]) * math.cos(math.radians(36)) * 111320
    dy = (a[1] - b[1]) * 110940
    return math.hypot(dx, dy)


def round_coords(g, nd=6):
    def rr(c):
        if isinstance(c[0], (int, float)):
            return [round(c[0], nd), round(c[1], nd)]
        return [rr(x) for x in c]

    return {"type": g["type"], "coordinates": rr(g["coordinates"])}


def build():
    import shapely
    from shapely.geometry import MultiLineString, Point, box, mapping, shape
    from shapely.ops import linemerge, unary_union

    rv = json.loads(RAW_RIVERS.read_text(encoding="utf-8"))["features"]
    wa = json.loads(RAW_WATER.read_text(encoding="utf-8"))["features"]

    coord = {}
    adj = defaultdict(set)
    medial = set()  # 水面ポリゴンの中心線から作った辺

    def add_line(line, is_medial=False):
        ks = [key(c) for c in line]
        for k, c in zip(ks, line):
            coord.setdefault(k, (c[0], c[1]))
        for a, b in zip(ks, ks[1:]):
            if a != b:
                adj[a].add(b)
                adj[b].add(a)
                if is_medial:
                    medial.add((a, b))
                    medial.add((b, a))

    for f in rv:
        g = f["geometry"]
        for line in ([g["coordinates"]] if g["type"] == "LineString" else g["coordinates"]):
            add_line(line)

    # 川幅のある区間は「水面」ポリゴンで表されているので、その中心線（ボロノイ図による近似）を足す
    water = unary_union([shape(f["geometry"]).buffer(0) for f in wa])
    water_parts = [g for g in (water.geoms if hasattr(water, "geoms") else [water]) if g.area > 2e-8]
    ara_poly = min(water_parts, key=lambda g: g.distance(Point(ARAKAWA_B)))
    for poly in water_parts:
        dens = shapely.segmentize(poly.boundary, 0.00008)  # 約8m間隔
        pts = shapely.get_coordinates(dens)
        edges = shapely.get_parts(shapely.voronoi_polygons(shapely.multipoints(pts), only_edges=True))
        shapely.prepare(poly)
        for e in edges[shapely.contains(poly, edges)]:
            add_line(shapely.get_coordinates(e).tolist(), True)

    # 途切れた線どうしを近いところ（40m 以内）でつなぐ
    comp = {}
    for s0 in coord:
        if s0 in comp:
            continue
        comp[s0] = s0
        dq = deque([s0])
        while dq:
            u = dq.popleft()
            for v in adj[u]:
                if v not in comp:
                    comp[v] = s0
                    dq.append(v)
    cell = 0.0005
    buckets = defaultdict(list)
    for k, c in coord.items():
        buckets[(int(c[0] / cell), int(c[1] / cell))].append(k)
    for k in [k for k in coord if len(adj[k]) == 1]:
        c = coord[k]
        cx, cy = int(c[0] / cell), int(c[1] / cell)
        best, bd = None, 40.0
        for i in (-1, 0, 1):
            for j in (-1, 0, 1):
                for o in buckets[(cx + i, cy + j)]:
                    if comp[o] == comp[k]:
                        continue
                    d = dist(c, coord[o])
                    if d < bd:
                        best, bd = o, d
        if best is not None:
            adj[k].add(best)
            adj[best].add(k)

    def nearest(pt, pool=None):
        return min(pool if pool is not None else coord, key=lambda k: dist(coord[k], pt))

    def shortest(a, b, allowed=None):
        d = {a: 0.0}
        prev = {}
        pq = [(0.0, a)]
        while pq:
            du, u = heapq.heappop(pq)
            if u == b:
                break
            if du > d.get(u, 1e18):
                continue
            for v in adj[u]:
                if allowed is not None and v not in allowed:
                    continue
                nd = du + dist(coord[u], coord[v])
                if nd < d.get(v, 1e18):
                    d[v] = nd
                    prev[v] = u
                    heapq.heappush(pq, (nd, v))
        if b not in d:
            raise RuntimeError("川がつながっていません")
        path = [b]
        while path[-1] != a:
            path.append(prev[path[-1]])
        return path[::-1]

    # 荒川（水面ポリゴンの中の節点）と、横瀬川の合流点
    ara_buf = ara_poly.buffer(0.00001)
    shapely.prepare(ara_buf)
    ara_set = {k for k, c in coord.items() if ara_buf.contains(Point(c))}
    ara = shortest(nearest(ARAKAWA_A, ara_set), nearest(ARAKAWA_B, ara_set), ara_set)
    up = nearest(YOKOZE_UPSTREAM_LABEL)
    print("上流の注記から最寄りの川まで", round(dist(coord[up], YOKOZE_UPSTREAM_LABEL)), "m")
    to_ara = shortest(up, nearest(ARAKAWA_B, ara_set))
    i = next(i for i, k in enumerate(to_ara) if k in ara_set)
    confluence = to_ara[i - 1]
    print("合流点", coord[confluence])

    # 合流点を根にした木（荒川の区間は除く）
    parent = {confluence: None}
    order = [confluence]
    dq = deque([confluence])
    while dq:
        u = dq.popleft()
        for v in adj[u]:
            if v in parent or v in ara_set:
                continue
            parent[v] = u
            order.append(v)
            dq.append(v)
    children = defaultdict(list)
    for v, p in parent.items():
        if p is not None:
            children[p].append(v)

    # ストラーラー次数と、上流までの最長距離。
    # 水面の中心線から出る短い枝（ボロノイのひげ）は「実在の川を含まない枝」として数えない
    real = {}
    for u in reversed(order):
        real[u] = any(real[c] or (u, c) not in medial for c in children[u])
    strahler, longest = {}, {}
    for u in reversed(order):
        ch = [c for c in children[u] if real[c] or (u, c) not in medial]
        if not ch:
            strahler[u], longest[u] = 1, 0.0
            continue
        os_ = sorted((strahler[c] for c in ch), reverse=True)
        strahler[u] = os_[0] + 1 if len(os_) > 1 and os_[0] == os_[1] else os_[0]
        longest[u] = max(longest[c] + dist(coord[u], coord[c]) for c in ch)

    # 本流：合流点 → 上流側の注記 → そこから最も長い上流へ
    main = []
    node = up
    while node is not None:
        main.append(node)
        node = parent[node]
    main = main[::-1]  # 合流点 → up
    node = up
    while True:
        ch = [c for c in children[node] if real[c] or (node, c) not in medial]
        if not ch:
            break
        node = max(ch, key=lambda c: longest[c] + dist(coord[node], coord[c]))
        main.append(node)
    main_edges = set(zip(main, main[1:])) | set(zip(main[1:], main))

    segs = {"main": [], "trib": [], "minor": []}
    for v, p in parent.items():
        if p is None:
            continue
        if (v, p) in main_edges:
            rank = "main"
        elif (p, v) in medial and not real[v]:
            continue  # ひげ
        elif strahler[v] >= 3:
            rank = "trib"
        else:
            rank = "minor"
        segs[rank].append([coord[p], coord[v]])
    segs["arakawa"] = [[coord[a], coord[b]] for a, b in zip(ara, ara[1:])]

    feats = []
    view = box(139.03, 35.91, 139.21, 36.06)
    for poly in water_parts:
        if poly.intersects(view):
            g = mapping(poly.intersection(view).simplify(0.00001))
            feats.append({"type": "Feature", "properties": {"rank": "water"}, "geometry": round_coords(g)})
    for rank, lines in segs.items():
        merged = linemerge(MultiLineString(lines)).simplify(0.00003)
        parts = list(merged.geoms) if hasattr(merged, "geoms") else [merged]
        for part in parts:
            if rank == "minor" and part.length < 0.0015:  # 150m 未満の短い沢は省く
                continue
            g = mapping(part)
            g["coordinates"] = [[round(x, 6), round(y, 6)] for x, y in g["coordinates"]]
            feats.append({"type": "Feature", "properties": {"rank": rank}, "geometry": g})

    # 地名ラベル（地理院の注記の位置）
    anno = json.loads(RAW_ANNO.read_text(encoding="utf-8"))["features"]
    places, seen = [], set()
    for code, names in PLACE_NAMES.items():
        for f in anno:
            p = f["properties"]
            if str(p.get("vt_code")) == code and p.get("vt_text") in names and f["geometry"]["type"] == "Point":
                n = p["vt_text"]
                if n in seen:
                    continue
                seen.add(n)
                cls = {"312": "peak", "332": "pass", "422": "station"}[code]
                places.append({"name": n, "lngLat": f["geometry"]["coordinates"], "cls": cls})
    river_labels = []
    for f in anno:
        p = f["properties"]
        n = p.get("vt_text")
        if n in RIVER_LABELS and f["geometry"]["type"] in ("LineString", "MultiLineString"):
            cs = f["geometry"]["coordinates"]
            line = cs if f["geometry"]["type"] == "LineString" else cs[0]
            mid = line[len(line) // 2]
            if 35.93 < mid[1] < 36.035 and 139.04 < mid[0] < 139.19:
                river_labels.append({"name": n, "lngLat": mid})
    # 同じ川名が近くに重なるもの、駅名と重なるものは除く
    stations = [p["lngLat"] for p in places if p["cls"] == "station"]
    dedup = []
    for r in river_labels:
        if any(dist(r["lngLat"], s) < 1000 for s in stations):
            continue
        if all(not (r["name"] == d["name"] and dist(r["lngLat"], d["lngLat"]) < 1500) for d in dedup):
            dedup.append(r)

    out = {"type": "FeatureCollection", "features": feats, "labels": dedup, "places": places}
    (OUT / "rivers.geojson").write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
    print({k: len(v) for k, v in segs.items()}, "features", len(feats), "labels", [d["name"] for d in dedup], "places", [p["name"] for p in places])


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "build"
    if cmd == "fetch":
        fetch()
    else:
        build()
