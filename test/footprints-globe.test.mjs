import test from "node:test";
import assert from "node:assert/strict";
import { LocalGlobe } from "../plugin/astrbot_plugin_world_journey/pages/config-center/footprints-globe.js";

function feature(code) {
  return { type: "Feature", properties: { iso_a2: code }, geometry: { type: "Polygon", coordinates: [] } };
}

function setup() {
  const features = [feature("CN"), feature("JP"), feature("US"), feature("FR")];
  const countries = { type: "FeatureCollection", features };
  const graticule = { type: "MultiLineString", coordinates: [] };
  const pathCounts = new Map();
  const geoPath = () => (object) => {
    pathCounts.set(object, (pathCounts.get(object) || 0) + 1);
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
  return { globe, countries, features, graticule, pathCounts, rafQueue, restore };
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
