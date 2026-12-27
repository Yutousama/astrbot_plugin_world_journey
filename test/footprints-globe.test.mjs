import test from "node:test";
import assert from "node:assert/strict";
import {
  GLOBE_MAX_SCALE, GLOBE_MIN_SCALE, GLOBE_PALETTE, LocalGlobe,
} from "../plugin/astrbot_plugin_world_journey/pages/config-center/footprints-globe.js";
import {
  greatCircleLine, pointAlongPath, shownLegProgress, unwrapLongitudes,
} from "../plugin/astrbot_plugin_world_journey/pages/config-center/footprints-core.js";

function feature(code) {
  return { type: "Feature", properties: { iso_a2: code }, geometry: { type: "Polygon", coordinates: [] } };
}

function adminFeature(code, country, name = code) {
  return {
    type: "Feature",
    properties: { iso_a2: country, iso_3166_2: code, name_zh: name },
    geometry: { type: "Polygon", coordinates: [] },
  };
}

function setup() {
  const features = [feature("CN"), feature("JP"), feature("US"), feature("FR")];
  const countries = { type: "FeatureCollection", features };
  const graticule = { type: "MultiLineString", coordinates: [] };
  const pathCounts = new Map();
  const pathCalls = [];
  const geoPath = () => (object) => {
    pathCounts.set(object, (pathCounts.get(object) || 0) + 1);
    pathCalls.push(object);
    return "";
  };
  const projection = Object.assign(() => [0, 0], {
    scale() { return this; }, translate() { return this; }, rotate() { return this; },
    clipAngle() { return this; }, precision() { return this; },
  });
  const geoLib = {
    geoOrthographic: () => projection,
    geoPath,
    geoGraticule10: () => graticule,
    topoFeature: () => countries,
    geoDistance: () => 0,
  };
  const context = {
    setTransform() {}, clearRect() {}, save() {}, restore() {}, beginPath() {}, arc() {},
    fill() {}, stroke() {}, clip() {}, setLineDash() {},
    createRadialGradient() { return { addColorStop() {} }; },
  };
  const canvas = {
    getContext: () => context,
    getBoundingClientRect: () => ({ width: 640, height: 520 }),
    addEventListener() {},
  };
  const rafQueue = [];
  const previous = {
    window: globalThis.window,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };
  globalThis.window = { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} };
  globalThis.requestAnimationFrame = (callback) => {
    rafQueue.push(callback);
    return rafQueue.length;
  };
  globalThis.cancelAnimationFrame = () => {};
  const globe = new LocalGlobe(canvas, geoLib, { objects: { countries: {} } }, { reducedMotion: true });
  const restore = () => {
    globe.destroy();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  };
  return { globe, context, countries, features, graticule, pathCounts, pathCalls, rafQueue, restore };
}

const VISITS = [
  { id: "a", name: "西安", country: "CN", admin1: "CN-SN", lon: 108.95, lat: 34.26 },
  { id: "b", name: "兰州", country: "CN", admin1: "CN-GS", lon: 103.83, lat: 36.06 },
  { id: "c", name: "东京", country: "JP", admin1: "JP-13", lon: 139.69, lat: 35.68 },
];

function visitData() {
  return {
    cities: VISITS.map((visit) => ({ ...visit })),
    visits: VISITS.map((visit) => ({ ...visit })),
    visited_countries: ["CN", "JP"],
    visited_admin1: ["CN-SN", "CN-GS", "JP-13"],
  };
}

function playbackFrame(status, cursor, progress) {
  return {
    status, cursor, progress, level: "cross_admin1",
    timeline: { outEnd: 0.2, drawStart: 0.2, drawEnd: 0.58, inEnd: 0.82 },
    leg: { from: VISITS[cursor], to: VISITS[cursor + 1] },
  };
}

test("每帧陆地和国界共用一次世界边界投影，只额外绘制点亮的国家", () => {
  const { globe, countries, features, graticule, pathCounts, restore } = setup();
  try {
    globe.setData({
      cities: [{ id: "xian", name: "西安", country: "CN", admin1: "CN-SN", lon: 108.95, lat: 34.26 }],
      visited_countries: ["CN"],
    });
    const beforeCountries = pathCounts.get(countries) || 0;
    const beforeChina = pathCounts.get(features[0]) || 0;
    const beforeUs = pathCounts.get(features[2]) || 0;
    const beforeGraticule = pathCounts.get(graticule) || 0;
    globe.render();
    assert.equal(pathCounts.get(countries) - beforeCountries, 1, "整份世界边界不应填一次、描边又一次");
    assert.equal(pathCounts.get(features[0]) - beforeChina, 1, "点亮国家一次成路径即可填色和描边");
    assert.equal((pathCounts.get(features[2]) || 0) - (beforeUs || 0), 0, "没去过的国家不应单独遍历绘制");
    assert.equal(pathCounts.get(graticule) - beforeGraticule, 1);
  } finally {
    restore();
  }
});

test("连续交互只合并到下一帧绘制一次", () => {
  const { globe, countries, pathCounts, rafQueue, restore } = setup();
  try {
    while (rafQueue.length) rafQueue.shift()(performance.now());
    globe.paintPending = false;
    globe.paintRaf = 0;
    if (globe.paintTimer) clearTimeout(globe.paintTimer);
    globe.paintTimer = 0;
    globe.lastPaintAt = -Infinity;
    const before = pathCounts.get(countries) || 0;
    for (let i = 0; i < 20; i += 1) globe.requestRender();
    assert.equal(rafQueue.length, 1, "20 次连续请求只应排一个动画帧");
    rafQueue.shift()(performance.now());
    assert.equal((pathCounts.get(countries) || 0) - before, 1);
  } finally {
    restore();
  }
});

test("自动自转按负经度方向推进，避免把地球转反", () => {
  const { globe, rafQueue, restore } = setup();
  try {
    globe.active = true;
    globe.autoRotate = true;
    globe.lastTime = 100;
    globe.rotation[0] = -15;
    globe.onFrameRequest(200);
    assert.ok(globe.rotation[0] < -15, "自转应沿负经度方向推进");
    assert.ok(rafQueue.length >= 1);
  } finally {
    restore();
  }
});

test("已到访省州按播放进度逐步揭示，暂停和完成始终与国家高亮同步", () => {
  const { globe, restore } = setup();
  try {
    globe.setData(visitData(), null);
    const full = globe.revealedCodes(null, VISITS);
    assert.deepEqual([...full.countries].sort(), ["CN", "JP"]);
    assert.deepEqual([...full.admin1].sort(), ["CN-GS", "CN-SN", "JP-13"], "空闲时应高亮全部已到访省州");

    const beforeDraw = globe.revealedCodes(playbackFrame("playing", 0, 0.1), VISITS);
    assert.deepEqual([...beforeDraw.countries], ["CN"]);
    assert.deepEqual([...beforeDraw.admin1], ["CN-SN"], "尚未开始画线时只点亮出发省份");

    const drawing = globe.revealedCodes(playbackFrame("playing", 0, 0.2), VISITS);
    assert.deepEqual([...drawing.countries].sort(), ["CN"]);
    assert.deepEqual([...drawing.admin1].sort(), ["CN-GS", "CN-SN"], "开始画当前段后目标省份跟随目标国家点亮");

    const paused = globe.revealedCodes(playbackFrame("paused", 0, 0.2), VISITS);
    assert.deepEqual([...paused.countries].sort(), [...drawing.countries].sort());
    assert.deepEqual([...paused.admin1].sort(), [...drawing.admin1].sort(), "暂停时省州高亮应冻结在与国家相同的帧");

    const crossing = globe.revealedCodes(playbackFrame("playing", 1, 0.2), VISITS);
    assert.deepEqual([...crossing.countries].sort(), ["CN", "JP"]);
    assert.deepEqual([...crossing.admin1].sort(), ["CN-GS", "CN-SN", "JP-13"]);

    const done = globe.revealedCodes({ status: "done" }, VISITS);
    assert.deepEqual([...done.admin1].sort(), ["CN-GS", "CN-SN", "JP-13"]);

    globe.options.getSelected = () => ({ type: "admin1", id: "cn-sn" });
    assert.equal(globe.revealedCodes(null, VISITS).selectedAdmin, "CN-SN", "选中省州时保留选中态编码");
  } finally {
    restore();
  }
});

test("省州索引保留同编码的多个面片，只给已到访国家生成静态省界", () => {
  const { globe, restore } = setup();
  try {
    const dublinDistrict = adminFeature("IE-D", "IE", "都柏林地区");
    const dublinFingal = adminFeature("IE-D", "IE", "芬戈郡");
    const shaanxi = adminFeature("CN-SN", "CN", "陕西省");
    const california = adminFeature("US-CA", "US", "加利福尼亚州");
    globe.setAdmin1({ type: "FeatureCollection", features: [dublinDistrict, dublinFingal, shaanxi, california] });
    assert.deepEqual(globe.admin1ByCode.get("IE-D"), [dublinDistrict, dublinFingal], "同一编码的所有面片都要保留");
    assert.equal(globe.admin1ByCountry.get("IE").length, 2);
    globe.setData({
      cities: [{ id: "xian", name: "西安", country: "CN", admin1: "CN-SN", lon: 108.95, lat: 34.26 }],
      visits: [{ id: "xian", name: "西安", country: "CN", admin1: "CN-SN", lon: 108.95, lat: 34.26 }],
      visited_countries: ["CN", "IE"],
      visited_admin1: ["CN-SN"],
    }, null);
    const staticFeatures = globe.staticAdmin1Features();
    assert.deepEqual(staticFeatures.map((item) => item.properties.iso_3166_2), ["CN-SN", "IE-D", "IE-D"], "静态省界只覆盖已到访国家");
    assert.ok(!staticFeatures.includes(california), "没去过的国家不画省界");

    globe.textureState = "light";
    globe.highlightReady = true;
    globe.highlightCountries.add("CN");
    globe.setAdmin1({ type: "FeatureCollection", features: [adminFeature("CN-SN", "CN", "陕西省")] });
    assert.equal(globe.textureState, "", "省州数据到达后要重建静态底纹");
    assert.equal(globe.highlightReady, false, "省州数据到达后要重建高亮层");
    assert.equal(globe.highlightCountries.size, 0);
  } finally {
    restore();
  }
});

test("Canvas 2D 回退也画已到访国家省界，并只高亮当前已揭示的省州", () => {
  const { globe, pathCalls, restore } = setup();
  try {
    const shaanxi = adminFeature("CN-SN", "CN", "陕西省");
    const gansu = adminFeature("CN-GS", "CN", "甘肃省");
    const tokyo = adminFeature("JP-13", "JP", "东京都");
    const california = adminFeature("US-CA", "US", "加利福尼亚州");
    globe.setAdmin1({ type: "FeatureCollection", features: [shaanxi, gansu, tokyo, california] });
    const data = visitData();
    globe.setData(data, playbackFrame("playing", 0, 0.1));
    pathCalls.length = 0;
    globe.render();
    const adminCollections = pathCalls.filter((object) => object?.type === "FeatureCollection"
      && Array.isArray(object.features) && object.features.some((item) => item.properties?.iso_3166_2));
    const staticBoundary = adminCollections.find((object) => object.features.includes(gansu));
    assert.ok(staticBoundary, "应把已到访国家的全部省界一次画进静态线层");
    assert.deepEqual(staticBoundary.features.map((item) => item.properties.iso_3166_2), ["CN-SN", "CN-GS", "JP-13"]);
    assert.ok(!staticBoundary.features.includes(california));
    const highlighted = adminCollections.filter((object) => object !== staticBoundary);
    assert.equal(highlighted.length, 1, "已到访省州高亮应合并成一次填色与描边");
    assert.deepEqual(highlighted[0].features.map((item) => item.properties.iso_3166_2), ["CN-SN"], "只高亮已揭示，不提前泄露目标省份");

    globe.setFrame({ status: "done" });
    pathCalls.length = 0;
    globe.render();
    const afterDone = pathCalls.filter((object) => object?.type === "FeatureCollection"
      && object.features?.length === 3 && object.features.every((item) => item.properties?.iso_3166_2));
    assert.equal(afterDone.length, 2, "播放完成后应一次性高亮全部已到访省州（并保留静态省界层）");
    for (const collection of afterDone) {
      assert.deepEqual(collection.features.map((item) => item.properties.iso_3166_2), ["CN-SN", "CN-GS", "JP-13"]);
    }
  } finally {
    restore();
  }
});

test("本地地球的滚轮上限提高到省级规格，复位仍回到全球视野", () => {
  const { globe, restore } = setup();
  try {
    assert.ok(GLOBE_MAX_SCALE >= 2.5 && GLOBE_MAX_SCALE <= 4, "应比原来 1.9 放大到省级规格，但不到市级街道细节");
    for (let index = 0; index < 40; index += 1) globe.zoomBy(1.1);
    assert.equal(globe.scaleFactor, GLOBE_MAX_SCALE, "连续放大应停在该上限");
    for (let index = 0; index < 60; index += 1) globe.zoomBy(0.9);
    assert.equal(globe.scaleFactor, GLOBE_MIN_SCALE, "连续缩小仍应保留下限");
    globe.zoomBy(0);
    globe.zoomBy(-1);
    assert.equal(globe.scaleFactor, GLOBE_MIN_SCALE, "无效倍率不应改变缩放");
    globe.resetView();
    assert.equal(globe.scaleFactor, 1, "复位视野应恢复全球大小");
  } finally {
    restore();
  }
});

test("播放时自动放大到最大，并在画线阶段让球心始终跟随大圆弧线头", () => {
  const { globe, restore } = setup();
  try {
    globe.setData(visitData(), playbackFrame("playing", 0, 0.05));
    globe.scaleFactor = 1;
    globe.rotation = [-15, -24, 0];
    globe.lastFrameAt = 0;
    globe.setFrame(playbackFrame("playing", 0, 0.05));
    assert.equal(globe.scaleFactor, 1, "首帧没有时间差时不应瞬间跳变");
    globe.lastFrameAt = performance.now() - 200;
    globe.setFrame(playbackFrame("playing", 0, 0.05));
    assert.ok(globe.scaleFactor > 1 && globe.scaleFactor <= GLOBE_MAX_SCALE, "播放帧应平滑放大");
    for (let index = 0; index < 30; index += 1) {
      globe.lastFrameAt = performance.now() - 200;
      globe.setFrame(playbackFrame("playing", 0, 0.05));
    }
    assert.ok(Math.abs(globe.scaleFactor - GLOBE_MAX_SCALE) < 1e-6, "连续播放帧应收敛到最大省级缩放");

    const follow = unwrapLongitudes(greatCircleLine(VISITS[0], VISITS[1], 64));
    for (const progress of [0.3, 0.45]) {
      const frame = playbackFrame("playing", 0, progress);
      globe.lastFrameAt = performance.now() - 200;
      globe.setFrame(frame);
      const tip = pointAlongPath(follow, shownLegProgress(frame.level, progress));
      assert.equal(globe.cameraForFrame(frame).follow, true, "画线阶段应使用线头跟随镜头");
      assert.ok(Math.abs(globe.rotation[0] + tip[0]) < 1e-9, `经度应精确对准线头：${progress}`);
      assert.ok(Math.abs(globe.rotation[1] + tip[1]) < 1e-9, `纬度应精确对准线头：${progress}`);
    }
    const paused = playbackFrame("paused", 0, 0.45);
    globe.lastFrameAt = performance.now() - 200;
    globe.setFrame(paused);
    const heldTip = pointAlongPath(follow, shownLegProgress(paused.level, 0.45));
    assert.ok(Math.abs(globe.rotation[0] + heldTip[0]) < 1e-9, "暂停时应停在当前线头位置");
    assert.ok(Math.abs(globe.scaleFactor - GLOBE_MAX_SCALE) < 1e-6, "暂停不应改变已经放大的省级视野");

    for (let index = 0; index < 30; index += 1) {
      globe.lastFrameAt = performance.now() - 200;
      globe.setFrame(playbackFrame("playing", 0, 0.7));
    }
    assert.ok(Math.abs(globe.rotation[0] + VISITS[1].lon) < 0.01, "画线完成后镜头应转向目的地");
    assert.ok(Math.abs(globe.rotation[1] + VISITS[1].lat) < 0.01);
    assert.ok(Math.abs(globe.scaleFactor - GLOBE_MAX_SCALE) < 1e-6, "播放全程保持最大省级缩放");
    assert.equal(globe.cameraForFrame(playbackFrame("playing", 0, 0.7)).follow, false, "抵达放大阶段不应继续跟随线头");
  } finally {
    restore();
  }
});

test("未播放时所在地「当前」点为橙色，与出发地同城也以橙色为主", () => {
  const { globe, context, restore } = setup();
  try {
    const cities = [
      { id: "home", name: "出发地", country: "CN", admin1: "CN-SN", lon: 108.95, lat: 34.26, is_home: true, is_here: false },
      { id: "here", name: "所在地", country: "CN", admin1: "CN-GS", lon: 103.83, lat: 36.06, is_home: false, is_here: true },
      { id: "other", name: "他乡", country: "JP", admin1: "JP-13", lon: 139.69, lat: 35.68, is_home: false, is_here: false },
    ];
    globe.setData({
      here_id: "here", cities, visits: cities, visited_countries: ["CN", "JP"], visited_admin1: ["CN-SN", "CN-GS", "JP-13"],
    }, null);
    const fills = [];
    const originalFill = context.fill;
    context.fill = function recordFill() { fills.push(this.fillStyle); };
    try {
      globe.drawCities(context, GLOBE_PALETTE.light, null, cities, cities);
      assert.deepEqual(fills, [GLOBE_PALETTE.light.selected, GLOBE_PALETTE.light.route, GLOBE_PALETTE.light.city],
        "未播放时出发地青蓝、所在地当前点橙色、普通到访城市奶白");

      fills.length = 0;
      const sameAsHome = cities.map((city) => ({ ...city, is_here: city.id === "home" }));
      globe.setData({
        here_id: "home", cities: sameAsHome, visits: sameAsHome,
        visited_countries: ["CN", "JP"], visited_admin1: ["CN-SN", "CN-GS", "JP-13"],
      }, null);
      globe.drawCities(context, GLOBE_PALETTE.light, null, sameAsHome, sameAsHome);
      assert.equal(fills[0], GLOBE_PALETTE.light.route, "所在地同时是出发地时当前点仍应以橙色显示");

      fills.length = 0;
      globe.setData({
        here_id: "here", cities, visits: cities,
        visited_countries: ["CN", "JP"], visited_admin1: ["CN-SN", "CN-GS", "JP-13"],
      }, { status: "done" });
      globe.drawCities(context, GLOBE_PALETTE.light, { status: "done" }, cities, cities);
      assert.equal(fills[1], GLOBE_PALETTE.light.route, "播放完成后所在地仍应显示为橙色当前点");
    } finally {
      context.fill = originalFill;
    }
  } finally {
    restore();
  }
});
