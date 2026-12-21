"""横瀬町 地形と産業マップ 用データ変換スクリプト

data/raw/ にある e-Stat「経済センサス－活動調査」4次メッシュ（500m）CSV と
国土数値情報 行政区域データ（N03・埼玉県）から、ウェブ地図用の
GeoJSON / GeoParquet を data/processed/ に書き出す。

使い方:
    pip install -r scripts/requirements.txt
    python scripts/build_data.py
"""

from __future__ import annotations

import csv
import io
import json
import math
import zipfile
from pathlib import Path

from shapely.geometry import box, mapping, shape
from shapely.ops import unary_union

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw"
OUT = ROOT / "data" / "processed"

YOKOZE = "11361"  # 埼玉県秩父郡横瀬町
CHICHIBU = "11207"  # 秩父市（横瀬川の下流側。背景として淡く表示）
CONTEXT_BUFFER_DEG = 0.02  # 周辺（背景）メッシュを含める範囲（約2km）

MESH_DLAT = 15 / 3600  # 4次メッシュ（2分の1地域メッシュ）の緯度幅
MESH_DLON = 22.5 / 3600


# ---------------------------------------------------------------- 読み込み

def read_estat(zip_name: str):
    """e-Stat の統計表（Shift_JIS の CSV 入り ZIP）を読む。

    1行目: 項目コード, 2行目: 項目名, 3行目以降: メッシュごとの値。
    返り値: (項目名リスト, {メッシュコード: 値リスト})
    """
    with zipfile.ZipFile(RAW / zip_name) as zf:
        name = next(n for n in zf.namelist() if n.lower().endswith(".txt"))
        text = zf.read(name).decode("cp932")
    rows = list(csv.reader(io.StringIO(text)))
    labels = [v.strip().replace("･", "・") for v in rows[1]]
    data = {}
    for r in rows[2:]:
        if not r or not r[0]:
            continue
        data[r[0]] = [int(v) if v.isdigit() else None for v in r[1:]]
    return labels[1:], data


def read_n03():
    with zipfile.ZipFile(RAW / "N03-20210101_11_GML.zip") as zf:
        name = next(n for n in zf.namelist() if n.lower().endswith(".geojson"))
        return json.loads(zf.read(name).decode("utf-8"))["features"]


class Table:
    """項目名で列を引けるようにした統計表。

    同じ項目名が「事業所数」「従業者数」と2回（中分類などは男女付きで）
    出てくるので、出現順 (nth) で区別する。
    """

    def __init__(self, zip_name: str):
        self.labels, self.data = read_estat(zip_name)

    @staticmethod
    def norm(label: str) -> str:
        # 同じ項目でも「事業所数」と「従業者数」で全角スペースの有無が違うことがあるので除いて比べる
        return label.replace("　", "").replace(" ", "")

    def idx(self, label: str, nth: int = 0) -> int:
        hits = [i for i, v in enumerate(self.labels) if self.norm(v) == self.norm(label)]
        if len(hits) <= nth:
            raise KeyError(f"{label} (#{nth}) が見つかりません")
        return hits[nth]

    def get(self, code: str, label: str, nth: int = 0) -> int:
        row = self.data.get(code)
        if row is None:
            return 0
        return row[self.idx(label, nth)] or 0


# ---------------------------------------------------------------- メッシュ

def mesh_box(code: str):
    p, u = int(code[0:2]), int(code[2:4])
    q, v = int(code[4]), int(code[5])
    r, w = int(code[6]), int(code[7])
    m = int(code[8])
    lat = p / 1.5 + q * 5 / 60 + r * 30 / 3600
    lon = u + 100 + v * 7.5 / 60 + w * 45 / 3600
    if m in (3, 4):
        lat += MESH_DLAT
    if m in (2, 4):
        lon += MESH_DLON
    return box(lon, lat, lon + MESH_DLON, lat + MESH_DLAT)


def mesh_code(lat: float, lon: float) -> str:
    """点を含む4次メッシュのコード。"""
    p = int(lat * 1.5)
    u = int(lon - 100)
    rem_lat = lat - p / 1.5
    rem_lon = lon - (u + 100)
    q = int(rem_lat / (5 / 60))
    v = int(rem_lon / (7.5 / 60))
    rem_lat -= q * 5 / 60
    rem_lon -= v * 7.5 / 60
    r = int(rem_lat / (30 / 3600))
    w = int(rem_lon / (45 / 3600))
    rem_lat -= r * 30 / 3600
    rem_lon -= w * 45 / 3600
    m = 1 + (1 if rem_lon >= MESH_DLON else 0) + (2 if rem_lat >= MESH_DLAT else 0)
    return f"{p:02d}{u:02d}{q}{v}{r}{w}{m}"


def round_geom(geom, nd=6):
    g = mapping(geom)

    def rr(c):
        if isinstance(c[0], (int, float)):
            return [round(c[0], nd), round(c[1], nd)]
        return [rr(x) for x in c]

    g["coordinates"] = rr(g["coordinates"])
    return g


# ---------------------------------------------------------------- 業種グループ
# 4つの業種グループ（中分類の組み合わせ）。
# 「農林・鉱業・窯業・食品」は 全産業 − 第2次 − 第3次 で求めた農林漁業（法人）も含む。
MORI_SUB = [
    "Ｅ09食料品製造業",
    "Ｅ10飲料・たばこ・飼料製造業",
    "Ｅ12木材・木製品製造業（家具を除く）",
    "Ｅ21窯業・土石製品製造業",
]
GROUPS = {
    "mori": {"name": "農林・鉱業・窯業・食品"},
    "tsukuru": {"name": "建設・製造・運輸"},
    "mukaeru": {"name": "宿泊・飲食・娯楽"},
    "kurashi": {"name": "小売・医療・サービス"},
}
KURASHI = [
    "Ｉ2小売業", "Ｊ金融業，保険業", "Ｋ不動産業，物品賃貸業",
    "Ｌ学術研究，専門・技術サービス業", "Ｎ78洗濯・理容・美容・浴場業",
    "Ｎ79その他の生活関連サービス業", "Ｏ教育，学習支援業", "Ｐ医療，福祉",
    "Ｑ複合サービス事業", "Ｒサービス業（他に分類されないもの）",
    "Ｓ公務（他に分類されるものを除く）",
]
MUKAERU = ["Ｍ75宿泊業", "Ｍ76飲食店", "Ｍ77持ち帰り・配達飲食サービス業", "Ｎ80娯楽業"]
TSUKURU = [
    "Ｄ建設業", "Ｅ製造業", "Ｆ電気・ガス・熱供給・水道業", "Ｇ情報通信業",
    "Ｈ運輸業，郵便業", "Ｉ1卸売業",
]


def group_values(t: Table, code: str, nth: int):
    g = lambda lab: t.get(code, lab, nth)  # noqa: E731
    ab = g("Ａ～Ｓ全産業") - g("Ｃ～Ｅ第２次産業") - g("Ｆ～Ｓ第３次産業")
    mori_sub = sum(g(x) for x in MORI_SUB)
    return {
        "mori": ab + g("Ｃ鉱業，採石業，砂利採取業") + mori_sub,
        "tsukuru": sum(g(x) for x in TSUKURU) - mori_sub,
        "mukaeru": sum(g(x) for x in MUKAERU),
        "kurashi": sum(g(x) for x in KURASHI),
    }


def group_of_middle(label: str) -> str | None:
    """中分類の行がどのグループに属するか（詳細カードの色付け用）。"""
    if label in MORI_SUB or label.startswith("Ｃ"):
        return "mori"
    if label.startswith(("Ｍ75", "Ｍ76", "Ｍ77", "Ｎ80")):
        return "mukaeru"
    if label.startswith(("Ｄ", "Ｅ", "Ｆ", "Ｇ", "Ｈ")):
        return "tsukuru"
    if label.startswith("Ｉ") and label[1:3].isdigit() and 50 <= int(label[1:3]) <= 55:
        return "tsukuru"  # 卸売業（Ｉ50～55）
    return "kurashi"


# ---------------------------------------------------------------- 表の定義

LARGE = [  # 大分類（2016年との比較に使う、公務を除く）
    "Ｃ鉱業，採石業，砂利採取業", "Ｄ建設業", "Ｅ製造業",
    "Ｆ電気・ガス・熱供給・水道業", "Ｇ情報通信業", "Ｈ運輸業，郵便業",
    "Ｉ卸売業，小売業", "Ｊ金融業，保険業", "Ｋ不動産業，物品賃貸業",
    "Ｌ学術研究，専門・技術サービス業", "Ｍ宿泊業，飲食サービス業",
    "Ｎ生活関連サービス業，娯楽業", "Ｏ教育，学習支援業", "Ｐ医療，福祉",
    "Ｑ複合サービス事業", "Ｒサービス業（他に分類されないもの）",
]
SIZES = ["1～4人", "5～9人", "10～19人", "20～29人", "30～49人", "50～99人", "100～299人", "300人以上"]
OPEN = [
    ("〜1984年", "Ａ～Ｒ全産業（Ｓ公務を除く）　昭和59（1984）年以前"),
    ("1985〜94年", "Ａ～Ｒ全産業（Ｓ公務を除く）　昭和60～平成６（1985～1994）年"),
    ("1995〜2004年", "Ａ～Ｒ全産業（Ｓ公務を除く）　平成７～16（1995～2004）年"),
    ("2005〜14年", "Ａ～Ｒ全産業（Ｓ公務を除く）　平成17～26（2005～2014）年"),
    ("2015〜19年", "Ａ～Ｒ全産業（Ｓ公務を除く）　平成27～31・令和元（2015～2019）年"),
    ("2020年〜", "Ａ～Ｒ全産業（Ｓ公務を除く）　令和２（2020）年以降"),
]
# 中分類のうち、大分類の見出し・第2次/第3次の集計行・卸売/小売の中間集計は除く
SKIP_MIDDLE_PREFIX = ("Ａ～Ｓ", "Ｃ～Ｅ", "Ｆ～Ｓ")


def is_middle(label: str) -> bool:
    if label.startswith(SKIP_MIDDLE_PREFIX) or label.startswith(("男-", "女-")):
        return False
    body = label[1:]
    # 中分類は「アルファベット＋2桁数字」。鉱業・公務は中分類がないので大分類のまま扱う
    if body[:2].isdigit():
        return True
    return label.startswith(("Ｃ鉱業", "Ｓ公務"))


def short(label: str) -> str:
    """'Ｅ21窯業・土石製品製造業' -> '窯業・土石製品製造業'"""
    s = label.replace("　", "")
    s = s[1:]
    while s and (s[0].isdigit() or s[0] in "ABCDEFGHJKLM"):
        s = s[1:]
    return s.strip("　 ")


# ---------------------------------------------------------------- 本体

def main():
    OUT.mkdir(parents=True, exist_ok=True)
    big = Table("tblT001162H11.zip")      # 2021 大分類
    mid = Table("tblT001163H11.zip")      # 2021 中分類
    small = Table("tblT001164H11.zip")    # 2021 小分類（施設系）
    form = Table("tblT001165H11.zip")     # 2021 規模・経営組織・開設時期
    y2016 = Table("tblT000918H11.zip")    # 2016 大分類

    feats = read_n03()

    def city(code):
        return unary_union([shape(f["geometry"]) for f in feats if f["properties"].get("N03_007") == code])

    names = {f["properties"]["N03_007"]: (f["properties"]["N03_004"] or "") for f in feats}
    yokoze = city(YOKOZE)
    context_area = yokoze.buffer(CONTEXT_BUFFER_DEG)

    # 周辺市町（メッシュの所属判定と境界線の表示用）
    nearby_codes = sorted({
        f["properties"]["N03_007"] for f in feats
        if f["properties"].get("N03_007") and shape(f["geometry"]).intersects(context_area.buffer(0.03))
    })
    cities = {c: city(c) for c in nearby_codes}

    # 境界線（横瀬町＋周辺）
    boundary = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {"code": c, "name": names[c], "is_yokoze": c == YOKOZE},
                "geometry": round_geom(g.simplify(0.00005), 6),
            }
            for c, g in cities.items()
        ],
    }
    (OUT / "boundary.geojson").write_text(json.dumps(boundary, ensure_ascii=False), encoding="utf-8")

    # 横瀬町にかかるメッシュの格子（事業所のない森・山のメッシュも含む）
    minx, miny, maxx, maxy = yokoze.bounds
    grid = []
    la = math.floor(miny / MESH_DLAT) * MESH_DLAT
    while la < maxy:
        lo = math.floor(minx / MESH_DLON) * MESH_DLON
        while lo < maxx:
            b = box(lo, la, lo + MESH_DLON, la + MESH_DLAT)
            frac = b.intersection(yokoze).area / b.area
            if frac >= 0.5:
                code = mesh_code(la + MESH_DLAT / 2, lo + MESH_DLON / 2)
                grid.append({
                    "type": "Feature",
                    "properties": {"code": code, "has_data": code in big.data or code in y2016.data},
                    "geometry": round_geom(mesh_box(code)),
                })
            lo += MESH_DLON
        la += MESH_DLAT
    (OUT / "yokoze_grid.geojson").write_text(
        json.dumps({"type": "FeatureCollection", "features": grid}, ensure_ascii=False), encoding="utf-8")

    # 事業所のあるメッシュ（2021 または 2016）
    codes = sorted(set(big.data) | set(y2016.data))
    def unique(labels):
        seen, out = set(), []
        for l in labels:
            if Table.norm(l) not in seen:
                seen.add(Table.norm(l))
                out.append(l)
        return out

    middle_labels = [l for l in unique(mid.labels) if is_middle(l)]
    small_labels = [l for l in unique(small.labels) if not l.startswith(("男-", "女-"))]

    features = []
    details = {}
    for code in codes:
        b = mesh_box(code)
        if not b.intersects(context_area):
            continue
        # どの市町に属するか（面積がいちばん大きい市町）
        shares = {c: b.intersection(g).area / b.area for c, g in cities.items()}
        town = max(shares, key=shares.get)
        if shares[town] == 0 or town not in (YOKOZE, CHICHIBU):
            continue
        is_yokoze = town == YOKOZE

        in21 = code in big.data
        in16 = code in y2016.data
        est = big.get(code, "Ａ～Ｓ全産業", 0)
        emp = big.get(code, "Ａ～Ｓ全産業", 1)
        est_ar = big.get(code, "Ａ～Ｒ全産業（Ｓ公務を除く）", 0)
        emp_ar = big.get(code, "Ａ～Ｒ全産業（Ｓ公務を除く）", 1)
        est16 = y2016.get(code, "Ａ～Ｒ全産業（Ｓ公務を除く）", 0)
        emp16 = y2016.get(code, "Ａ～Ｒ全産業（Ｓ公務を除く）", 1)

        g_emp = group_values(mid, code, 1) if in21 else {k: 0 for k in GROUPS}
        g_est = group_values(mid, code, 0) if in21 else {k: 0 for k in GROUPS}
        if in21:
            assert sum(g_emp.values()) == mid.get(code, "Ａ～Ｓ全産業", 1), code
        dom = max(g_emp, key=g_emp.get) if sum(g_emp.values()) > 0 else (
            max(g_est, key=g_est.get) if sum(g_est.values()) > 0 else "none")

        op = [form.get(code, lab) for _, lab in OPEN]
        op_total = sum(op)
        old_rate = op[0] / op_total if op_total else None
        new_cnt = op[4] + op[5]

        props = {
            "code": code,
            "town": names.get(town, ""),
            "is_yokoze": is_yokoze,
            "in2021": in21,
            "in2016": in16,
            "est": est, "emp": emp,
            "dom": dom,
            **{f"emp_{k}": v for k, v in g_emp.items()},
            "op_total": op_total,
            "old_rate": round(old_rate, 3) if old_rate is not None else None,
            "new_cnt": new_cnt,
            "est_ar": est_ar, "emp_ar": emp_ar,
            "est16": est16, "emp16": emp16,
            "d_est": est_ar - est16,
            "d_emp": emp_ar - emp16,
        }
        features.append({"type": "Feature", "properties": props, "geometry": round_geom(b)})

        # 詳細カード用の情報（地図の色付けには使わないもの）
        middles = []
        for lab in middle_labels:
            e = mid.get(code, lab, 0)
            if e:
                middles.append([short(lab), e, mid.get(code, lab, 1), group_of_middle(lab)])
        middles.sort(key=lambda x: (-x[2], -x[1]))
        smalls = [[short(lab), small.get(code, lab, 0)] for lab in small_labels if small.get(code, lab, 0)]
        # 「○○事業」の上位にある小分類（例：児童福祉事業 と 保育所）は両方出るので、そのまま残す
        large = []
        for lab in LARGE:
            a = y2016.get(code, lab, 0)
            c = big.get(code, lab, 0)
            if a or c:
                large.append([lab[1:], a, c, y2016.get(code, lab, 1), big.get(code, lab, 1)])
        details[code] = {
            "male": big.get(code, "男-Ａ～Ｓ全産業"),
            "female": big.get(code, "女-Ａ～Ｓ全産業"),
            "groups_est": g_est,
            "groups_emp": g_emp,
            "middle": middles,
            "small": smalls,
            "size": [form.get(code, f"Ａ～Ｓ全産業　{s}") for s in SIZES],
            "org": {
                "kojin": form.get(code, "Ａ～Ｓ全産業　民営　うち個人"),
                "kaisha": form.get(code, "Ａ～Ｓ全産業　民営　うち法人　会社"),
                "hojin": form.get(code, "Ａ～Ｓ全産業　民営　うち法人　会社以外の法人"),
                "public": form.get(code, "Ａ～Ｓ全産業　国、地方公共団体"),
            },
            "open": op,
            "large": large,
        }

    fc = {"type": "FeatureCollection", "features": features}
    (OUT / "mesh.geojson").write_text(json.dumps(fc, ensure_ascii=False), encoding="utf-8")
    (OUT / "mesh_details.json").write_text(json.dumps(details, ensure_ascii=False), encoding="utf-8")

    # 町全体の集計（シートの初期表示に使う）
    yk = [f["properties"] for f in features if f["properties"]["is_yokoze"]]
    yk_codes = [p["code"] for p in yk]
    summary = {
        "meshes2021": sum(p["in2021"] for p in yk),
        "grid_meshes": len(grid),
        "est": sum(p["est"] for p in yk),
        "emp": sum(p["emp"] for p in yk),
        "est_ar": sum(p["est_ar"] for p in yk),
        "emp_ar": sum(p["emp_ar"] for p in yk),
        "est16": sum(p["est16"] for p in yk),
        "emp16": sum(p["emp16"] for p in yk),
        "groups_emp": {k: sum(details[c]["groups_emp"][k] for c in yk_codes) for k in GROUPS},
        "groups_est": {k: sum(details[c]["groups_est"][k] for c in yk_codes) for k in GROUPS},
        "open": [sum(details[c]["open"][i] for c in yk_codes) for i in range(len(OPEN))],
        "open_labels": [o[0] for o in OPEN],
        "size": [sum(details[c]["size"][i] for c in yk_codes) for i in range(len(SIZES))],
        "size_labels": SIZES,
        "org": {k: sum(details[c]["org"][k] for c in yk_codes) for k in ("kojin", "kaisha", "hojin", "public")},
        "large": [],
    }
    for i, lab in enumerate(LARGE):
        row = [lab[1:], 0, 0, 0, 0]
        for c in yk_codes:
            for r in details[c]["large"]:
                if r[0] == lab[1:]:
                    for j in range(1, 5):
                        row[j] += r[j]
        if any(row[1:]):
            summary["large"].append(row)
    (OUT / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")

    write_geoparquet(features, details, OUT / "mesh.parquet")

    print(f"メッシュ {len(features)} 件（うち横瀬町 {len(yk)} 件）、格子 {len(grid)} 件")
    print(json.dumps({k: summary[k] for k in ("est", "emp", "est16", "emp16", "groups_emp")}, ensure_ascii=False))


def write_geoparquet(features, details, path: Path):
    """GeoParquet 1.0 形式で書き出す（分析用）。詳細は JSON 文字列の列に入れる。"""
    try:
        import pyarrow as pa
        import pyarrow.parquet as pq
        from shapely import to_wkb
    except ImportError:
        print("pyarrow がないため GeoParquet はスキップ")
        return
    cols = {}
    keys = list(features[0]["properties"].keys())
    for k in keys:
        cols[k] = [f["properties"][k] for f in features]
    cols["details_json"] = [json.dumps(details[f["properties"]["code"]], ensure_ascii=False) for f in features]
    geoms = [shape(f["geometry"]) for f in features]
    cols["geometry"] = [to_wkb(g) for g in geoms]
    table = pa.table(cols)
    minx = min(g.bounds[0] for g in geoms)
    miny = min(g.bounds[1] for g in geoms)
    maxx = max(g.bounds[2] for g in geoms)
    maxy = max(g.bounds[3] for g in geoms)
    geo = {
        "version": "1.0.0",
        "primary_column": "geometry",
        "columns": {"geometry": {
            "encoding": "WKB",
            "geometry_types": ["Polygon"],  # crs 省略 = OGC:CRS84（経度・緯度）
            "bbox": [minx, miny, maxx, maxy],
        }},
    }
    table = table.replace_schema_metadata({b"geo": json.dumps(geo).encode()})
    pq.write_table(table, path, compression="zstd")


if __name__ == "__main__":
    main()
