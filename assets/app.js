/* 横瀬町 地形と産業マップ
 * MapLibre GL JS + 地理院タイル（標高）+ 経済センサス 500m メッシュ
 */
(() => {
  "use strict";

  // ------------------------------------------------------------ 設定
  const GROUPS = {
    mori: { name: "農林・鉱業・窯業・食品", color: "#3a9e6e", desc: "A農林漁業（法人）・C鉱業・E09食料品・E10飲料飼料・E12木材・E21窯業土石" },
    tsukuru: { name: "建設・製造・運輸", color: "#d99a2b", desc: "D建設・E製造（上記以外）・F電気ガス水道・G情報通信・H運輸郵便・I卸売" },
    mukaeru: { name: "宿泊・飲食・娯楽", color: "#d9668e", desc: "M75宿泊・M76飲食店・M77持ち帰り配達・N80娯楽" },
    kurashi: { name: "小売・医療・サービス", color: "#6f7fd6", desc: "I小売・J金融保険・K不動産・L学術専門・N78-79生活関連・O教育・P医療福祉・Q複合・R他サービス・S公務" },
  };
  const GROUP_KEYS = Object.keys(GROUPS);
  const OLD_RAMP = ["#efe3cf", "#dcc19c", "#c49b6c", "#9c7047", "#6c4a2c"]; // 1984年以前の割合 0–100%
  const DIV = { down2: "#b8613f", down1: "#e2b49e", zero: "#fbf8f0", up1: "#a5d3c6", up2: "#2e8b7a" };
  const CONTEXT_FILL = "#c9c4b9";
  const NO_DATA = "#c8c3b8";

  const GSI_DEM = "https://cyberjapandata.gsi.go.jp/xyz/dem_png/{z}/{x}/{y}.png";
  const GSI_ATTR = '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank" rel="noopener">地理院タイル</a>';

  // 地名の位置は地理院の注記（data/processed/rivers.geojson の places）を使う
  const EXTRA_PLACES = [
    { name: "秩 父 市", lngLat: [139.0700, 36.0010], cls: "town" },
    { name: "横 瀬 町", lngLat: [139.1250, 35.9600], cls: "town" },
  ];
  const GSI_VT = "https://cyberjapandata.gsi.go.jp/xyz/optimal_bvmap-v1/{z}/{x}/{y}.pbf";

  const HOME = [[139.083, 35.927], [139.18, 36.012]]; // 横瀬町の範囲
  function homePadding() {
    if (window.matchMedia("(max-width: 720px)").matches) return { top: 80, bottom: 90, left: 12, right: 12 };
    return { top: 70, bottom: 30, left: 320, right: 70 };
  }

  const state = {
    mode: "groups",
    group: null, // 業種別 で選んだグループ（null = すべて）
    changeMetric: "est", // 5年増減 の指標
    selected: null,
    is3d: false,
  };

  const fmt = (n) => (n == null ? "–" : n.toLocaleString("ja-JP"));
  const signed = (n) => (n > 0 ? `+${fmt(n)}` : n < 0 ? `−${fmt(-n)}` : "±0");
  const pct = (r) => (r == null ? "–" : `${Math.round(r * 100)}%`);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const isMobile = () => window.matchMedia("(max-width: 720px)").matches;

  // ------------------------------------------------------------ 地理院の標高タイルを MapLibre で使える形に変換
  // 地理院の標高PNG（x = R·2^16 + G·2^8 + B、単位0.01m）を Terrarium 形式に変換して返す。
  // 同じ処理で「標高に応じた緑の着色」の背景タイルも作る。
  const canvasPool = [];
  function getCanvas() {
    const c = canvasPool.pop() || document.createElement("canvas");
    c.width = 256; c.height = 256;
    return c;
  }
  function decodeGsi(r, g, b) {
    const x = r * 65536 + g * 256 + b;
    if (x === 8388608) return null; // 無効値（海など）
    return (x < 8388608 ? x : x - 16777216) * 0.01;
  }
  const TINT = [
    [180, [244, 241, 232, 0]],
    [260, [236, 236, 222, 150]],
    [340, [222, 230, 207, 190]],
    [480, [203, 221, 190, 215]],
    [700, [180, 207, 170, 230]],
    [1000, [160, 195, 152, 240]],
    [1400, [146, 186, 140, 245]],
  ];
  function tintColor(h) {
    if (h == null || h <= TINT[0][0]) return TINT[0][1];
    for (let i = 1; i < TINT.length; i++) {
      if (h <= TINT[i][0]) {
        const [h0, c0] = TINT[i - 1];
        const [h1, c1] = TINT[i];
        const t = (h - h0) / (h1 - h0);
        return c0.map((v, k) => v + (c1[k] - v) * t);
      }
    }
    return TINT[TINT.length - 1][1];
  }
  // 読めなかったタイルの代わり：標高は 0m（Terrarium の rgb(128,0,0)）、森の色は透明
  const makeBlank = (fill) => {
    const c = document.createElement("canvas");
    c.width = 256; c.height = 256;
    if (fill) { const ctx = c.getContext("2d"); ctx.fillStyle = fill; ctx.fillRect(0, 0, 256, 256); }
    return new Promise((res) => c.toBlob((b) => b.arrayBuffer().then(res), "image/png"));
  };
  const blank = { dem: makeBlank("rgb(128,0,0)"), tint: makeBlank(null) };

  function demProtocol(kind) {
    return async (params, abort) => {
      const url = params.url.replace(/^gsi(dem|tint):\/\//, "https://");
      let res;
      try {
        res = await fetch(url, { signal: abort.signal });
      } catch (e) {
        if (abort.signal.aborted) throw e;
        return { data: await blank[kind] };
      }
      if (!res.ok) return { data: await blank[kind] };
      const bmp = await createImageBitmap(await res.blob());
      const c = getCanvas();
      const ctx = c.getContext("2d", { willReadFrequently: true });
      ctx.clearRect(0, 0, 256, 256);
      ctx.drawImage(bmp, 0, 0);
      const img = ctx.getImageData(0, 0, 256, 256);
      const d = img.data;
      for (let i = 0; i < d.length; i += 4) {
        const h = decodeGsi(d[i], d[i + 1], d[i + 2]);
        if (kind === "dem") {
          const v = (h == null ? 0 : h) + 32768;
          d[i] = Math.floor(v / 256);
          d[i + 1] = Math.floor(v) % 256;
          d[i + 2] = Math.floor((v - Math.floor(v)) * 256);
          d[i + 3] = 255;
        } else {
          const col = tintColor(h);
          d[i] = col[0]; d[i + 1] = col[1]; d[i + 2] = col[2]; d[i + 3] = col[3];
        }
      }
      ctx.putImageData(img, 0, 0);
      const blob = await new Promise((r) => c.toBlob(r, "image/png"));
      canvasPool.push(c);
      return { data: await blob.arrayBuffer() };
    };
  }
  maplibregl.addProtocol("gsidem", demProtocol("dem"));
  maplibregl.addProtocol("gsitint", demProtocol("tint"));

  // ------------------------------------------------------------ 地図
  const map = new maplibregl.Map({
    container: "map",
    style: {
      version: 8,
      sources: {
        tint: {
          type: "raster",
          tiles: [GSI_DEM.replace("https://", "gsitint://")],
          tileSize: 256, maxzoom: 14, attribution: GSI_ATTR,
        },
        "hillshade-dem": {
          type: "raster-dem",
          tiles: [GSI_DEM.replace("https://", "gsidem://")],
          tileSize: 256, maxzoom: 14, encoding: "terrarium",
        },
        contour: {
          type: "vector", tiles: [GSI_VT], minzoom: 4, maxzoom: 16, attribution: GSI_ATTR,
        },
        "terrain-dem": {
          type: "raster-dem",
          tiles: [GSI_DEM.replace("https://", "gsidem://")],
          tileSize: 256, maxzoom: 14, encoding: "terrarium",
        },
      },
      layers: [
        { id: "bg", type: "background", paint: { "background-color": "#f4f1e8" } },
        { id: "tint", type: "raster", source: "tint", paint: { "raster-opacity": 1, "raster-resampling": "linear" } },
        {
          id: "hillshade", type: "hillshade", source: "hillshade-dem",
          paint: {
            "hillshade-exaggeration": 0.45,
            "hillshade-shadow-color": "#5d5a4a",
            "hillshade-highlight-color": "#ffffff",
            "hillshade-accent-color": "#6f6a58",
          },
        },
        {
          id: "contour", type: "line", source: "contour", "source-layer": "Cntr", minzoom: 12,
          paint: {
            "line-color": "#7d7155",
            "line-opacity": ["case", ["==", ["%", ["to-number", ["get", "vt_alti"], 0], 50], 0], 0.32, 0.14],
            "line-width": ["case", ["==", ["%", ["to-number", ["get", "vt_alti"], 0], 50], 0], 0.8, 0.45],
          },
        },
      ],
    },
    bounds: HOME,
    fitBoundsOptions: { padding: homePadding() },
    minZoom: 10.5,
    maxZoom: 16.5,
    maxPitch: 75,
    maxBounds: [[138.85, 35.78], [139.42, 36.16]],
    attributionControl: false,
    hash: false,
  });
  window.yokozeMap = map; // デバッグ・確認用
  map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), "top-right");
  map.addControl(new maplibregl.ScaleControl({ unit: "metric" }), "bottom-right");
  map.addControl(new maplibregl.AttributionControl({
    compact: true,
    customAttribution: [
      "令和3年・平成28年経済センサス‐活動調査 地域メッシュ統計（総務省・経済産業省, e-Stat）を加工して作成",
      "国土数値情報（行政区域データ）（国土交通省）を加工して作成",
      "地理院タイル（標高タイル・最適化ベクトルタイル）を加工して作成",
    ],
  }), "bottom-right");

  // ------------------------------------------------------------ データ読み込み
  let summary, details, meshFc;
  const byCode = new Map();

  async function getJson(path) {
    const r = await fetch(path);
    if (!r.ok) throw new Error(`${path}: ${r.status}`);
    return r.json();
  }
  async function getJsonOptional(path) {
    try { return await getJson(path); } catch (e) { return null; }
  }

  const dataReady = Promise.all([
    getJson("data/processed/mesh.geojson"),
    getJson("data/processed/mesh_details.json"),
    getJson("data/processed/summary.json"),
    getJson("data/processed/boundary.geojson"),
    getJson("data/processed/yokoze_grid.geojson"),
    getJsonOptional("data/processed/rivers.geojson"),
  ]);

  map.on("load", async () => {
    let boundary, grid, rivers;
    [meshFc, details, summary, boundary, grid, rivers] = await dataReady;
    meshFc.features.forEach((f) => byCode.set(f.properties.code, f.properties));

    // メッシュ中心（🌱マーク用）
    const centers = {
      type: "FeatureCollection",
      features: meshFc.features
        .filter((f) => f.properties.is_yokoze && f.properties.new_cnt > 0)
        .map((f) => {
          const ring = f.geometry.coordinates[0];
          return {
            type: "Feature",
            properties: { code: f.properties.code, new_cnt: f.properties.new_cnt },
            geometry: { type: "Point", coordinates: [(ring[0][0] + ring[2][0]) / 2, (ring[0][1] + ring[2][1]) / 2] },
          };
        }),
    };

    map.addSource("mesh", { type: "geojson", data: meshFc, promoteId: "code" });
    map.addSource("grid", { type: "geojson", data: grid });
    map.addSource("boundary", { type: "geojson", data: boundary });
    map.addSource("sprouts", { type: "geojson", data: centers });
    map.addImage("sprout", makeSproutIcon(), { pixelRatio: 2 });

    // 横瀬町の 500m 格子（事業所のないメッシュも薄く表示）
    map.addLayer({
      id: "grid-line", type: "line", source: "grid",
      paint: { "line-color": "#5f7a5a", "line-opacity": 0.22, "line-width": 0.6 },
    });
    // 秩父市側（背景）
    map.addLayer({
      id: "context-fill", type: "fill", source: "mesh",
      filter: ["!", ["get", "is_yokoze"]],
      paint: { "fill-color": CONTEXT_FILL, "fill-opacity": 0.42 },
    });
    map.addLayer({
      id: "context-line", type: "line", source: "mesh",
      filter: ["!", ["get", "is_yokoze"]],
      paint: { "line-color": "#ffffff", "line-opacity": 0.6, "line-width": 0.6 },
    });
    // 横瀬町のメッシュ（モードで塗り分け）
    map.addLayer({ id: "mesh-fill", type: "fill", source: "mesh", filter: ["get", "is_yokoze"], paint: {} });
    map.addLayer({
      id: "mesh-line", type: "line", source: "mesh", filter: ["get", "is_yokoze"],
      paint: { "line-color": "#ffffff", "line-width": 1, "line-opacity": 0.85 },
    });
    // 片方の年にしかないメッシュ（5年増減）
    map.addLayer({
      id: "mesh-dash", type: "line", source: "mesh",
      filter: ["all", ["get", "is_yokoze"], ["!=", ["get", "in2016"], ["get", "in2021"]]],
      layout: { visibility: "none" },
      paint: { "line-color": "#4a453c", "line-width": 1.6, "line-dasharray": [2, 1.5] },
    });

    // 川（メッシュの上に描く）：水面 → 沢 → 支流 → 荒川 → 横瀬川（本流）
    if (rivers) {
      map.addSource("rivers", { type: "geojson", data: { type: "FeatureCollection", features: rivers.features }, attribution: GSI_ATTR });
      const W = (z11, z15) => ["interpolate", ["linear"], ["zoom"], 11, z11, 15, z15];
      map.addLayer({
        id: "water-area", type: "fill", source: "rivers",
        filter: ["==", ["get", "rank"], "water"],
        paint: { "fill-color": "#8fc3e3", "fill-opacity": 0.9 },
      });
      map.addLayer({
        id: "river-minor", type: "line", source: "rivers", minzoom: 11.5,
        filter: ["==", ["get", "rank"], "minor"],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": "#5aa3d0", "line-opacity": ["interpolate", ["linear"], ["zoom"], 11.5, 0, 12.5, 0.55], "line-width": W(0.5, 1.3) },
      });
      map.addLayer({
        id: "river-casing", type: "line", source: "rivers",
        filter: ["match", ["get", "rank"], ["main", "arakawa"], true, false],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": "#ffffff", "line-opacity": 0.9, "line-width": W(5, 11) },
      });
      map.addLayer({
        id: "river-trib", type: "line", source: "rivers",
        filter: ["==", ["get", "rank"], "trib"],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": "#3f8fc4", "line-opacity": 0.9, "line-width": W(1.2, 2.8) },
      });
      map.addLayer({
        id: "river-main", type: "line", source: "rivers",
        filter: ["match", ["get", "rank"], ["main", "arakawa"], true, false],
        layout: { "line-cap": "round", "line-join": "round" },
        paint: { "line-color": "#2f80bd", "line-width": W(2.8, 6.5) },
      });
    }

    // 境界
    map.addLayer({
      id: "boundary-other", type: "line", source: "boundary",
      filter: ["!", ["get", "is_yokoze"]],
      paint: { "line-color": "#8c867a", "line-width": 0.8, "line-dasharray": [3, 2], "line-opacity": 0.7 },
    });
    map.addLayer({
      id: "boundary-yokoze", type: "line", source: "boundary",
      filter: ["get", "is_yokoze"],
      paint: { "line-color": "#4d483f", "line-width": 1.8, "line-opacity": 0.85 },
    });

    // 🌱マーク（2015年以降に開設あり）
    map.addLayer({
      id: "sprouts", type: "symbol", source: "sprouts",
      layout: { "icon-image": "sprout", "icon-size": ["interpolate", ["linear"], ["zoom"], 11, 0.62, 13, 0.85, 15, 1.1], "icon-allow-overlap": true, visibility: "none" },
    });

    // 選択中のメッシュ
    map.addLayer({
      id: "mesh-selected", type: "line", source: "mesh",
      filter: ["==", ["get", "code"], ""],
      paint: { "line-color": "#1f1c18", "line-width": 3 },
    });

    addPlaces(rivers);
    // 出典表示は最初は折りたたむ（ⓘで開ける）
    const attrib = document.querySelector(".maplibregl-ctrl-attrib");
    if (attrib) attrib.classList.remove("maplibregl-compact-show");
    bindUi();
    applyMode();
    document.getElementById("loading").classList.add("done");
  });

  // 地名（HTML マーカーなのでフォント読み込み不要）
  function addPlaces(rivers) {
    const list = [...EXTRA_PLACES];
    if (rivers) {
      list.push(...(rivers.places || []));
      list.push(...(rivers.labels || []).map((l) => ({ ...l, cls: "river" })));
    }
    list.forEach((p) => {
      const el = document.createElement("div");
      el.className = `place ${p.cls}`;
      el.textContent = p.name;
      new maplibregl.Marker({ element: el, anchor: p.cls === "station" ? "left" : "center", offset: p.cls === "station" ? [-6, 0] : [0, 0] }).setLngLat(p.lngLat).addTo(map);
      placeEls.push(el);
    });
    hidePlacesUnderUi();
  }

  // 画面上部のパネル（タイトル・モード切替・3D・ズーム）と重なる地名・画面端で切れる地名は隠す（見切れ防止）
  const placeEls = [];
  const UI_SELECTORS = [".title-card", ".mode-switch", ".view-tools", ".maplibregl-ctrl-top-right"];
  let placeRaf = 0;
  function hidePlacesUnderUi() {
    if (placeRaf) return;
    placeRaf = requestAnimationFrame(() => {
      placeRaf = 0;
      const boxes = UI_SELECTORS.flatMap((s) => [...document.querySelectorAll(s)])
        .map((e) => e.getBoundingClientRect()).filter((r) => r.width && r.height);
      const m = 4;
      const view = map.getContainer().getBoundingClientRect();
      placeEls.forEach((el) => {
        const r = el.getBoundingClientRect();
        const hit = boxes.some((b) => r.left < b.right + m && r.right > b.left - m && r.top < b.bottom + m && r.bottom > b.top - m);
        // 画面の端で文字が途中で切れるラベルも隠す
        const cut = r.left < view.left || r.right > view.right || r.top < view.top || r.bottom > view.bottom;
        el.classList.toggle("under-ui", hit || cut);
      });
    });
  }
  map.on("move", hidePlacesUnderUi);
  map.on("resize", hidePlacesUnderUi);

  function makeSproutIcon() {
    const s = 44;
    const c = document.createElement("canvas");
    c.width = s; c.height = s;
    const x = c.getContext("2d");
    x.fillStyle = "#ffffff";
    x.strokeStyle = "#2e7d55";
    x.lineWidth = 2.5;
    x.beginPath(); x.arc(22, 22, 19, 0, Math.PI * 2); x.fill(); x.stroke();
    x.fillStyle = "#3a9e6e";
    x.strokeStyle = "#2e7d55";
    x.lineWidth = 3;
    x.beginPath(); x.moveTo(22, 34); x.lineTo(22, 21); x.stroke();
    x.beginPath(); x.ellipse(15, 18, 8, 4.5, -0.6, 0, Math.PI * 2); x.fill();
    x.beginPath(); x.ellipse(29, 15, 9, 5, 0.6, 0, Math.PI * 2); x.fill();
    return x.getImageData(0, 0, s, s);
  }

  // ------------------------------------------------------------ モードごとの塗り分け
  function paintFor(mode) {
    if (mode === "groups") {
      if (!state.group) {
        return {
          color: ["match", ["get", "dom"],
            "mori", GROUPS.mori.color, "tsukuru", GROUPS.tsukuru.color,
            "mukaeru", GROUPS.mukaeru.color, "kurashi", GROUPS.kurashi.color, NO_DATA],
          opacity: ["case", ["!", ["get", "in2021"]], 0.25,
            ["step", ["get", "emp"], 0.42, 10, 0.68, 50, 0.92]],
        };
      }
      const key = `emp_${state.group}`;
      return {
        color: ["case", ["==", ["get", key], 0], NO_DATA, GROUPS[state.group].color],
        opacity: ["step", ["get", key], 0.12, 1, 0.32, 5, 0.52, 20, 0.74, 50, 0.95],
      };
    }
    if (mode === "age") {
      return {
        color: ["case", ["==", ["get", "op_total"], 0], NO_DATA,
          ["step", ["get", "old_rate"], OLD_RAMP[0], 0.2, OLD_RAMP[1], 0.4, OLD_RAMP[2], 0.6, OLD_RAMP[3], 0.8, OLD_RAMP[4]]],
        opacity: ["case", ["==", ["get", "op_total"], 0], 0.2,
          ["step", ["get", "op_total"], 0.38, 3, 0.6, 5, 0.95]],
      };
    }
    // change
    const v = state.changeMetric === "est" ? "d_est" : "d_emp";
    const t = state.changeMetric === "est" ? [-1, 0, 1, 2] : [-9, 0, 1, 10];
    return {
      color: ["step", ["get", v],
        DIV.down2, t[0], DIV.down1, t[1], DIV.zero, t[2], DIV.up1, t[3], DIV.up2],
      opacity: 0.9,
    };
  }

  function applyMode() {
    const p = paintFor(state.mode);
    map.setPaintProperty("mesh-fill", "fill-color", p.color);
    map.setPaintProperty("mesh-fill", "fill-opacity", p.opacity);
    map.setLayoutProperty("sprouts", "visibility", state.mode === "age" ? "visible" : "none");
    // 開設時期モードでは、薄いメッシュが背景に埋もれないよう茶色の細い枠を付ける
    const age = state.mode === "age";
    map.setPaintProperty("mesh-line", "line-color", age ? "#8a6743" : "#ffffff");
    map.setPaintProperty("mesh-line", "line-opacity", age ? 0.75 : 0.85);
    map.setLayoutProperty("mesh-dash", "visibility", state.mode === "change" ? "visible" : "none");
    document.querySelectorAll(".mode-switch button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.mode === state.mode)));
    renderLegend();
    if (state.selected) renderSheet(state.selected, true);
  }

  // ------------------------------------------------------------ 凡例
  function renderLegend() {
    const el = document.getElementById("legend-body");
    const common = `
      <div class="sub">背景</div>
      <div class="row"><span class="sw" style="background:linear-gradient(90deg,#ecebdd,#a9c59f)"></span>緑が濃いほど標高が高い</div>
      <div class="row"><span class="sw line" style="background:#2f80bd;height:5px"></span>横瀬川・荒川</div>
      <div class="row"><span class="sw line" style="background:#5aa3d0;height:2px"></span>支流・沢　<span style="color:var(--ink-3)">細い茶線＝等高線</span></div>
      <div class="row"><span class="sw" style="background:${CONTEXT_FILL};opacity:.7"></span>秩父市（参考・グレー）</div>`;

    if (state.mode === "groups") {
      const g = summary.groups_emp;
      el.innerHTML = `
        <h2>業種別</h2>
        <p class="lead">色＝そのメッシュで従業者数が最も多い業種グループ。<br>タップでそのグループだけを表示。</p>
        <div class="chips">
          ${GROUP_KEYS.map((k) => `
            <button type="button" class="chip" data-group="${k}" aria-pressed="${state.group === k}">
              <span class="sw" style="background:${GROUPS[k].color}"></span>${GROUPS[k].name}<span class="num">${fmt(g[k])}人</span>
            </button>`).join("")}
          ${state.group ? '<button type="button" class="chip all" data-group="">すべてのグループに戻す</button>' : ""}
        </div>
        <div class="sub">濃さ＝${state.group ? `${GROUPS[state.group].name}の` : ""}従業者数</div>
        ${state.group
          ? `<div class="ramp">${[0.32, 0.52, 0.74, 0.95].map((o) => `<span style="background:${GROUPS[state.group].color};opacity:${o}"></span>`).join("")}</div>
             <div class="ramp-labels"><span>1–4人</span><span>5–19</span><span>20–49</span><span>50人〜</span></div>`
          : `<div class="ramp">${[0.42, 0.68, 0.92].map((o) => `<span style="background:#7d786d;opacity:${o}"></span>`).join("")}</div>
             <div class="ramp-labels"><span>1–9人</span><span>10–49人</span><span>50人以上</span></div>`}
        <p class="note">※経済センサス‐活動調査は個人経営の農林漁業を対象外としています。「農林・鉱業・窯業・食品」の農林業は法人経営のみです。</p>
        ${common}`;
      el.querySelectorAll(".chip").forEach((b) => b.addEventListener("click", () => {
        const g = b.dataset.group || null;
        state.group = state.group === g ? null : g;
        applyMode();
      }));
    } else if (state.mode === "age") {
      const o = summary.open;
      const tot = o.reduce((a, b) => a + b, 0);
      el.innerHTML = `
        <h2>開設時期</h2>
        <p class="lead">色＝1984年以前の割合（1984年以前に開設した事業所の割合）<br>町全体：1984年以前の開設 <b>${pct(o[0] / tot)}</b>、2015年以降の開設 <b>${pct((o[4] + o[5]) / tot)}</b></p>
        <div class="ramp">${OLD_RAMP.map((c) => `<span style="background:${c}"></span>`).join("")}</div>
        <div class="ramp-labels"><span>0%</span><span>20</span><span>40</span><span>60</span><span>80</span><span>100%</span></div>
        <div class="row" style="margin-top:8px"><img class="sprout-sw" src="${sproutDataUrl()}" alt="">2015年以降に開設あり</div>
        <div class="sub">薄いメッシュ＝事業所数が少ない（割合の値が不安定）</div>
        <div class="op-demo">
          <div><i style="opacity:.38;outline:1px solid #8a6743;outline-offset:-1px"></i>2か所以下</div>
          <div><i style="opacity:.6"></i>3〜4か所</div>
          <div><i style="opacity:.95"></i>5か所以上</div>
        </div>
        <p class="note">※開設時期は全産業（公務を除く）でのみ公表。開設時期「不詳」は割合の計算から除いています。</p>
        ${common}`;
    } else {
      const est = state.changeMetric === "est";
      const labels = est ? ["−2以下", "−1", "±0", "+1", "+2以上"] : ["−10人以下", "−1〜9", "±0", "+1〜9", "+10人以上"];
      const d = est ? summary.est_ar - summary.est16 : summary.emp_ar - summary.emp16;
      el.innerHTML = `
        <h2>5年増減（2016→2021）</h2>
        <div class="seg" role="group" aria-label="指標">
          <button type="button" data-metric="est" aria-pressed="${est}">事業所数</button>
          <button type="button" data-metric="emp" aria-pressed="${!est}">従業者数</button>
        </div>
        <p class="lead">町全体：${est ? `${fmt(summary.est16)} → ${fmt(summary.est_ar)} か所` : `${fmt(summary.emp16)} → ${fmt(summary.emp_ar)} 人`}（${signed(d)}）</p>
        ${[DIV.down2, DIV.down1, DIV.zero, DIV.up1, DIV.up2].map((c, i) => `<div class="row"><span class="sw" style="background:${c}${i === 2 ? ";box-shadow:inset 0 0 0 1px #b9b2a4" : ""}"></span>${labels[i]}</div>`).join("")}
        <div class="row"><span class="sw dash"></span>片方の年にしか事業所がないメッシュ</div>
        <p class="note">※両年とも民営事業所（公務を除く全産業）で比較。2016年は大分類まで公表。</p>
        ${common}`;
      el.querySelectorAll("[data-metric]").forEach((b) => b.addEventListener("click", () => {
        state.changeMetric = b.dataset.metric;
        applyMode();
      }));
    }
  }

  let sproutUrl;
  function sproutDataUrl() {
    if (sproutUrl) return sproutUrl;
    const img = makeSproutIcon();
    const c = document.createElement("canvas");
    c.width = img.width; c.height = img.height;
    c.getContext("2d").putImageData(img, 0, 0);
    sproutUrl = c.toDataURL();
    return sproutUrl;
  }

  // ------------------------------------------------------------ 詳細シート
  const sheet = document.getElementById("sheet");
  const sheetContent = document.getElementById("sheet-content");

  function setSheet(stateName) {
    sheet.dataset.state = stateName;
    sheet.setAttribute("aria-hidden", String(stateName === "hidden"));
    document.body.classList.toggle("sheet-open", stateName !== "hidden");
    if (stateName === "peek") sheetContent.scrollTop = 0;
  }

  function groupStack(g) {
    const total = GROUP_KEYS.reduce((a, k) => a + g[k], 0) || 1;
    return `
      <div class="stack">${GROUP_KEYS.filter((k) => g[k] > 0).map((k) => `<span style="flex:${g[k] / total};background:${GROUPS[k].color}" title="${GROUPS[k].name}"></span>`).join("")}</div>
      <div class="stack-legend">${GROUP_KEYS.map((k) => `<div><span class="dot" style="background:${GROUPS[k].color}"></span>${GROUPS[k].name}<b>${fmt(g[k])}人</b></div>`).join("")}</div>`;
  }

  function bars(labels, values, color) {
    const max = Math.max(...values, 1);
    return `<div class="bars">${labels.map((l, i) => `
      <div class="b"><span>${l}</span><i style="width:${(values[i] / max) * 100}%;${color ? `background:${typeof color === "function" ? color(i) : color}` : ""}"></i><em>${fmt(values[i])}</em></div>`).join("")}</div>`;
  }

  function sectionOpen(open, labels) {
    const tot = open.reduce((a, b) => a + b, 0);
    if (!tot) return "";
    return `
      <section>
        <h3>開設時期 <small>事業所数・公務を除く</small></h3>
        ${bars(labels, open, (i) => (i === 0 ? OLD_RAMP[3] : i >= 4 ? GROUPS.mori.color : "#c9bfae"))}
        <p class="hint">1984年以前の割合 ${pct(open[0] / tot)} ・ 2015年以降の開設 ${fmt(open[4] + open[5])}か所${tot < 5 ? "（事業所数が5未満のため割合は参考値）" : ""}</p>
      </section>`;
  }

  function sectionChange(large, totals) {
    if (!large.length) return "";
    return `
      <section>
        <h3>2016 → 2021 の増減 <small>民営・大分類</small></h3>
        <table class="tbl">
          <tr><th>業種</th><th>事業所</th><th>従業者</th></tr>
          ${totals ? `<tr><td><b>合計</b></td><td><b>${fmt(totals[0])}→${fmt(totals[1])}</b></td><td><b>${fmt(totals[2])}→${fmt(totals[3])}</b></td></tr>` : ""}
          ${large.map((r) => {
            const de = r[2] - r[1], dm = r[4] - r[3];
            return `<tr><td>${esc(r[0])}</td><td>${fmt(r[1])}→${fmt(r[2])} <span class="${de > 0 ? "up" : de < 0 ? "down" : ""}">${de ? signed(de) : ""}</span></td><td>${fmt(r[3])}→${fmt(r[4])} <span class="${dm > 0 ? "up" : dm < 0 ? "down" : ""}">${dm ? signed(dm) : ""}</span></td></tr>`;
          }).join("")}
        </table>
      </section>`;
  }

  function sectionSizeOrg(size, sizeLabels, org) {
    const orgL = ["個人", "会社", "会社以外の法人", "国・地方公共団体"];
    const orgV = [org.kojin, org.kaisha, org.hojin, org.public];
    const tot = orgV.reduce((a, b) => a + b, 0);
    return `
      <section>
        <h3>事業所の規模 <small>従業者数別の事業所数</small></h3>
        ${bars(sizeLabels, size)}
      </section>
      <section>
        <h3>経営組織 <small>個人経営の割合 ${tot ? pct(org.kojin / tot) : "–"}</small></h3>
        ${bars(orgL, orgV)}
      </section>`;
  }

  function renderSheet(code, keepState) {
    const p = byCode.get(code);
    const d = details[code];
    if (!p || !d) return;
    const sizeLabels = summary.size_labels;
    const head = `
      <h2>${p.is_yokoze ? "横瀬町" : esc(p.town) + "（参考）"}のメッシュ</h2>
      <p class="meta">500mメッシュ ${code}${p.is_yokoze ? "" : " ・ 横瀬町の外側"}</p>
      ${!p.in2021 ? '<p><span class="badge gray">2021年は事業所なし</span>2016年には事業所がありました。</p>' : ""}
      <div class="big-nums">
        <div>事業所<b>${fmt(p.est)}<small>か所</small></b></div>
        <div>従業者<b>${fmt(p.emp)}<small>人</small></b></div>
        <div>男 ${fmt(d.male)}・女 ${fmt(d.female)}</div>
      </div>
      ${p.in2021 ? groupStack(d.groups_emp) : ""}
      ${modeHighlight(p, d)}`;

    const top = d.middle;
    const shown = top.slice(0, 6);
    const middle = top.length ? `
      <section>
        <h3>主な業種 <small>中分類・従業者の多い順</small></h3>
        <table class="tbl">
          <tr><th>業種</th><th>事業所</th><th>従業者</th></tr>
          ${shown.map(rowMiddle).join("")}
          <tbody id="middle-more" hidden>${top.slice(6).map(rowMiddle).join("")}</tbody>
        </table>
        ${top.length > 6 ? `<button type="button" class="more-btn" id="middle-more-btn">ほか${top.length - 6}業種を見る</button>` : ""}
      </section>` : "";
    const fac = d.small.length ? `
      <section>
        <h3>主な施設 <small>小分類（一部の業種のみ公表）</small></h3>
        <div class="facility">${d.small.map((s) => `<span>${esc(s[0])} ${s[1]}</span>`).join("")}</div>
      </section>` : "";

    sheetContent.innerHTML = head + middle + fac +
      (p.in2021 ? sectionSizeOrg(d.size, sizeLabels, d.org) + sectionOpen(d.open, summary.open_labels) : "") +
      sectionChange(d.large, [p.est16, p.est_ar, p.emp16, p.emp_ar]) + sourceNote();
    bindMore();
    if (!keepState) setSheet("peek");
    fitPeek();
  }

  function modeHighlight(p, d) {
    if (state.mode === "age" && p.in2021) {
      return `<p class="hint"><span class="badge">開設時期</span>1984年以前の割合 <b>${pct(p.old_rate)}</b>${p.new_cnt ? ` ・ 🌱 2015年以降の開設 <b>${p.new_cnt}</b>か所` : ""}${p.op_total < 5 ? "（事業所数が5未満のため参考値）" : ""}</p>`;
    }
    if (state.mode === "change") {
      return `<p class="hint"><span class="badge">5年増減</span>事業所 ${fmt(p.est16)}→${fmt(p.est_ar)}（${signed(p.d_est)}）・従業者 ${fmt(p.emp16)}→${fmt(p.emp_ar)}（${signed(p.d_emp)}）</p>`;
    }
    return "";
  }

  function rowMiddle(r) {
    return `<tr><td><span class="nm"><span class="dot" style="background:${GROUPS[r[3]].color}"></span>${esc(r[0])}</span></td><td>${fmt(r[1])}</td><td>${fmt(r[2])}</td></tr>`;
  }

  function bindMore() {
    const btn = document.getElementById("middle-more-btn");
    if (btn) btn.addEventListener("click", () => {
      document.getElementById("middle-more").hidden = false;
      btn.remove();
    });
  }

  function sourceNote() {
    return `<section class="source">出典：総務省・経済産業省「令和3年経済センサス‐活動調査」「平成28年経済センサス‐活動調査」地域メッシュ統計（e-Stat）を加工して作成。行政界は国土交通省「国土数値情報（行政区域データ）」を加工して作成。河川・地名は国土地理院「地理院地図Vector（最適化ベクトルタイル）」を加工して作成。地形・等高線は地理院タイル（標高タイル・最適化ベクトルタイル）を使用。</section>`;
  }

  function renderTown() {
    const s = summary;
    const tot = s.open.reduce((a, b) => a + b, 0);
    sheetContent.innerHTML = `
      <h2>横瀬町全体</h2>
      <p class="meta">事業所のある500mメッシュ ${s.meshes2021} ／ 町内のメッシュ ${s.grid_meshes}（2021年）</p>
      <div class="big-nums">
        <div>事業所<b>${fmt(s.est)}<small>か所</small></b></div>
        <div>従業者<b>${fmt(s.emp)}<small>人</small></b></div>
      </div>
      ${groupStack(s.groups_emp)}
      <p class="hint">町内メッシュのうち約${Math.round((1 - s.meshes2021 / s.grid_meshes) * 100)}%は事業所がありません（2021年）。</p>
      ${sectionSizeOrg(s.size, s.size_labels, s.org)}
      ${sectionOpen(s.open, s.open_labels)}
      ${sectionChange(s.large, [s.est16, s.est_ar, s.emp16, s.emp_ar])}
      ${sourceNote()}`;
    void tot;
    selectMesh(null);
    setSheet("peek");
    fitPeek();
  }

  // スマホの「概要だけ見える」高さを、見出し部分に合わせる
  function fitPeek() {
    if (!isMobile()) return;
    requestAnimationFrame(() => {
      const first = sheetContent.querySelector("section");
      const contentTop = sheetContent.getBoundingClientRect().top;
      const sheetTop = sheet.getBoundingClientRect().top;
      let h = 210;
      if (first) h = first.getBoundingClientRect().top - contentTop + (contentTop - sheetTop) + 34;
      sheet.style.setProperty("--peek-h", `${Math.min(Math.max(h, 170), window.innerHeight * 0.45)}px`);
    });
  }

  function selectMesh(code) {
    state.selected = code;
    map.setFilter("mesh-selected", ["==", ["get", "code"], code || ""]);
  }

  // ------------------------------------------------------------ 操作
  function bindUi() {
    document.querySelectorAll(".mode-switch button").forEach((b) =>
      b.addEventListener("click", () => {
        state.mode = b.dataset.mode;
        applyMode();
      }));

    const clickable = ["mesh-fill", "context-fill"];
    map.on("click", (e) => {
      const f = map.queryRenderedFeatures(e.point, { layers: clickable })[0];
      if (!f) {
        if (state.selected) { selectMesh(null); setSheet("hidden"); }
        return;
      }
      selectMesh(f.properties.code);
      renderSheet(f.properties.code);
    });

    // ホバーの吹き出し（マウスのある PC だけ。スマホは下の詳細シートだけを出す）
    const canHover = window.matchMedia("(hover: hover) and (pointer: fine)").matches;
    const popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, className: "hover", offset: 12, maxWidth: "none" });
    if (canHover) clickable.forEach((id) => {
      map.on("mousemove", id, (e) => {
        map.getCanvas().style.cursor = "pointer";
        const p = byCode.get(e.features[0].properties.code);
        if (!p) return;
        let extra = "";
        if (state.mode === "age" && p.in2021) extra = `<br>1984年以前の割合 ${pct(p.old_rate)}${p.new_cnt ? `<br>🌱 2015年以降の開設 ${p.new_cnt}か所` : ""}`;
        if (state.mode === "change") extra = `<br>2016→2021 事業所 ${signed(p.d_est)}・従業者 ${signed(p.d_emp)}`;
        if (state.mode === "groups" && p.in2021 && GROUPS[p.dom]) extra = `<br><span class="dot" style="display:inline-block;background:${GROUPS[p.dom].color}"></span> 従業者最多：${GROUPS[p.dom].name}`;
        popup.setLngLat(e.lngLat).setHTML(`<b>${p.is_yokoze ? "横瀬町" : esc(p.town)}</b> 事業所 ${fmt(p.est)}・従業者 ${fmt(p.emp)}人${extra}`).addTo(map);
      });
      map.on("mouseleave", id, () => { map.getCanvas().style.cursor = ""; popup.remove(); });
    });

    document.getElementById("sheet-close").addEventListener("click", () => { selectMesh(null); setSheet("hidden"); });
    // 「横瀬町全体を見る」：町全体の範囲に地図を戻し、町全体の数字をシートに出す
    document.getElementById("town-btn").addEventListener("click", () => {
      popup.remove();
      renderTown();
      const pad = homePadding();
      if (!isMobile()) pad.right += 380; // PC は右に詳細パネルが出るぶん空ける
      else pad.bottom += 160;
      map.fitBounds(HOME, { padding: pad, pitch: state.is3d ? 58 : 0, bearing: state.is3d ? -25 : 0 });
    });

    const dimBtn = document.getElementById("dim-btn");
    dimBtn.addEventListener("click", () => {
      state.is3d = !state.is3d;
      dimBtn.setAttribute("aria-pressed", String(state.is3d));
      dimBtn.textContent = state.is3d ? "2D" : "3D";
      dimBtn.title = state.is3d ? "平面の地図に戻す" : "地形を立体で見る";
      if (state.is3d) {
        map.setTerrain({ source: "terrain-dem", exaggeration: 1.4 });
        map.easeTo({ pitch: 58, bearing: -25, duration: 900 });
      } else {
        map.easeTo({ pitch: 0, bearing: 0, duration: 700 });
        map.once("moveend", () => { if (!state.is3d) map.setTerrain(null); });
      }
    });

    const legend = document.getElementById("legend");
    const legendToggle = document.getElementById("legend-toggle");
    if (isMobile()) { legend.dataset.collapsed = "true"; legendToggle.setAttribute("aria-expanded", "false"); }
    legendToggle.addEventListener("click", () => {
      const c = legend.dataset.collapsed === "true";
      legend.dataset.collapsed = String(!c);
      legendToggle.setAttribute("aria-expanded", String(c));
    });

    bindSheetDrag();
  }

  // スマホ：ハンドルをタップ／ドラッグで 概要⇔詳細 を切り替え
  function bindSheetDrag() {
    const handle = document.getElementById("sheet-handle");
    let startY = null, startT = 0, moved = false;
    const toggle = () => setSheet(sheet.dataset.state === "full" ? "peek" : "full");
    handle.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } });
    handle.addEventListener("pointerdown", (e) => {
      if (!isMobile()) return;
      startY = e.clientY; startT = Date.now(); moved = false;
      sheet.classList.add("dragging");
      handle.setPointerCapture(e.pointerId);
    });
    handle.addEventListener("pointermove", (e) => {
      if (startY == null) return;
      const dy = e.clientY - startY;
      if (Math.abs(dy) > 4) moved = true;
      const base = sheet.dataset.state === "full" ? 0 : sheet.getBoundingClientRect().height - parseFloat(getComputedStyle(sheet).getPropertyValue("--peek-h") || 210);
      sheet.style.transform = `translateY(${Math.max(0, base + dy)}px)`;
    });
    const end = (e) => {
      if (startY == null) return;
      const dy = e.clientY - startY;
      sheet.classList.remove("dragging");
      sheet.style.transform = "";
      startY = null;
      if (!moved) return toggle();
      const fast = Math.abs(dy) / Math.max(Date.now() - startT, 1) > 0.5;
      if (dy < -40 || (fast && dy < 0)) setSheet("full");
      else if (dy > 40 || (fast && dy > 0)) {
        if (sheet.dataset.state === "full") setSheet("peek");
        else { selectMesh(null); setSheet("hidden"); }
      }
    };
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);

    // 概要表示中に中身を上へスワイプしたら詳細を開く
    let ty = null;
    sheetContent.addEventListener("touchstart", (e) => { ty = e.touches[0].clientY; }, { passive: true });
    sheetContent.addEventListener("touchmove", (e) => {
      if (ty == null || sheet.dataset.state !== "peek") return;
      if (ty - e.touches[0].clientY > 30) { setSheet("full"); ty = null; }
    }, { passive: true });
  }
})();
