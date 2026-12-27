import test from "node:test";
import assert from "node:assert/strict";
import {
  LEG_TIMELINES, PlaybackEngine, SPEED_FACTORS, cameraPhase, clampView, fitBounds, greatCircleLine,
  interpolateView, planLegTransition, pointAlongPath, shownLegProgress, splitAntimeridian,
  unwrapLongitudes, viewFittingPathFromStart,
} from "../plugin/astrbot_plugin_world_journey/pages/config-center/footprints-core.js";

class ManualScheduler {
  constructor() { this.now = 0; this.pending = null; this.serial = 0; }
  request(fn) { this.pending = fn; this.serial += 1; return this.serial; }
  cancel(id) { if (id === this.serial) this.pending = null; }
  advance(ms) { this.now += ms; const fn = this.pending; this.pending = null; if (fn) fn(this.now); }
}

test("区间判定覆盖同行政区、同国跨区和缺失归属", () => {
  assert.equal(planLegTransition({ id: "a", country: "CN", admin1: "CN-SN" }, { id: "b", country: "CN", admin1: "CN-SN" }).level, "same_admin1");
  assert.equal(planLegTransition({ id: "a", country: "CN", admin1: "CN-SN" }, { id: "b", country: "CN", admin1: "CN-GS" }).level, "cross_admin1");
  assert.equal(planLegTransition({ id: "a", country: "CN", admin1: "" }, { id: "b", country: "CN", admin1: "CN-GS" }).level, "cross_admin1");
  assert.equal(planLegTransition({ id: "a", country: "CN", admin1: "CN-SN" }, { id: "b", country: "JP", admin1: "JP-13" }).level, "cross_country");
  assert.deepEqual(planLegTransition({ id: "a", country: "CN" }, { id: "a", country: "CN" }), { level: "same_admin1", samePlace: true });
});

test("三档速度、阶段递减与视野范围", () => {
  assert.deepEqual(SPEED_FACTORS, { slow: 0.55, normal: 1, fast: 1.7 });
  assert.equal(shownLegProgress("cross_country", 0), 0);
  assert.equal(shownLegProgress("cross_country", 1), 1);
  assert.ok(shownLegProgress("cross_country", 0.3) > 0);
  assert.equal(clampView({ center: [108, 34], zoom: 12 }, 1, 7).zoom, 7);
  const view = fitBounds({ west: 100, south: 30, east: 110, north: 35 }, { width: 900, height: 600, padding: 50, minZoom: 6.2, maxZoom: 7 });
  assert.ok(view.zoom >= 6.2 && view.zoom <= 7);
  assert.deepEqual(view.center, [105, 32.5]);
});

test("慢速倍率小于正常，快速倍率大于正常", () => {
  assert.ok(SPEED_FACTORS.slow < SPEED_FACTORS.normal);
  assert.ok(SPEED_FACTORS.fast > SPEED_FACTORS.normal);
});

test("大圆弧在日期线附近连续且可拆成两段", () => {
  const points = greatCircleLine({ lon: 170, lat: 20 }, { lon: -160, lat: 30 }, 20);
  assert.equal(points.length, 21);
  assert.ok(points.some(([lon]) => Math.abs(lon) >= 179));
  const segments = splitAntimeridian(points);
  assert.equal(segments.length, 2);
  for (const segment of segments) {
    for (let i = 1; i < segment.length; i += 1) assert.ok(Math.abs(segment[i][0] - segment[i - 1][0]) < 180);
  }
  for (const point of points) assert.ok(Number.isFinite(point[0]) && Math.abs(point[1]) <= 90);
});

test("镜头插值经过日期线走短边并做缓动", () => {
  const view = interpolateView({ center: [170, 20], zoom: 2 }, { center: [-170, 30], zoom: 4 }, 0.5);
  assert.ok(Math.abs(view.center[0]) === 180);
  assert.equal(view.center[1], 25);
  assert.equal(view.zoom, 3);
});

test("瓦片镜头依次拉远、跟随线头、定心放大与到站停留", () => {
  for (const level of Object.keys(LEG_TIMELINES)) {
    const timeline = LEG_TIMELINES[level];
    assert.ok(timeline.outEnd > 0, `${level}: 要先留出拉远时间`);
    assert.equal(timeline.drawStart, timeline.outEnd, `${level}: 拉远完成后才开始画线`);
    assert.ok(timeline.drawEnd > timeline.drawStart, `${level}: 画线阶段必须为正`);
    assert.ok(timeline.inEnd > timeline.drawEnd && timeline.inEnd < 1, `${level}: 抵达放大后要留出停留`);
    assert.equal(cameraPhase(level, 0), "zoom-out");
    assert.equal(cameraPhase(level, timeline.outEnd), "follow");
    assert.equal(cameraPhase(level, (timeline.drawStart + timeline.drawEnd) / 2), "follow");
    assert.equal(cameraPhase(level, timeline.drawEnd), "zoom-in");
    assert.equal(cameraPhase(level, timeline.inEnd), "hold");
    assert.equal(cameraPhase(level, 1), "hold");
    assert.equal(shownLegProgress(level, timeline.outEnd), 0);
    assert.ok(shownLegProgress(level, (timeline.drawStart + timeline.drawEnd) / 2) > 0);
    assert.equal(shownLegProgress(level, timeline.drawEnd), 1);
  }
});

test("跨日期线的大圆弧展开为连续经度，并能沿路径取到线头位置", () => {
  const points = greatCircleLine({ lon: 170, lat: 20 }, { lon: -160, lat: 30 }, 20);
  const path = unwrapLongitudes(points);
  assert.equal(path.length, points.length);
  for (let index = 1; index < path.length; index += 1) {
    assert.ok(Math.abs(path[index][0] - path[index - 1][0]) < 180);
  }
  assert.ok(path.at(-1)[0] > 180);
  assert.ok(path.at(-1)[0] - path[0][0] < 30.001, "跨日期线只应走 30° 短弧，而不是 330°");
  assert.ok(Math.abs(pointAlongPath(path, 0)[0] - path[0][0]) < 1e-9);
  assert.ok(Math.abs(pointAlongPath(path, 1)[0] - path.at(-1)[0]) < 1e-9);
  const middle = pointAlongPath(path, 0.5);
  assert.ok(middle[0] > 170 && middle[0] < path.at(-1)[0]);
  assert.ok(middle[1] > 20 && middle[1] < 30);
  assert.equal(pointAlongPath([], 0.5), null);
});

test("跟随镜头以出发点为中心，按视口大小算出足够远的缩放", () => {
  const path = unwrapLongitudes(greatCircleLine({ lon: 108, lat: 34 }, { lon: 140, lat: 36 }, 72));
  const view = viewFittingPathFromStart(path, { width: 960, height: 600, padding: 64, minZoom: 0.5, maxZoom: 6.5 });
  assert.ok(Math.abs(view.center[0] - 108) < 1e-9);
  assert.ok(Math.abs(view.center[1] - 34) < 1e-9);
  assert.ok(view.zoom > 0.5 && view.zoom < 6.5);
  const smallerViewport = viewFittingPathFromStart(path, { width: 480, height: 320, padding: 64, minZoom: 0.5, maxZoom: 6.5 });
  assert.ok(smallerViewport.zoom < view.zoom, "视口更小时应看得更宽");
  const acrossDateLine = viewFittingPathFromStart(
    unwrapLongitudes(greatCircleLine({ lon: 170, lat: 20 }, { lon: -160, lat: 30 }, 20)),
    { width: 960, height: 600, padding: 64, minZoom: 0.5, maxZoom: 6.5 },
  );
  assert.ok(acrossDateLine.zoom > 4, "跨日期线的镜头不应因 340° 的假跨度被拉到全球");
});

test("播放可暂停、继续、调速、重播并在最后一站完成", () => {
  const scheduler = new ManualScheduler();
  const frames = [];
  const route = [
    { id: "a", name: "甲", country: "CN", admin1: "CN-SN", lon: 108, lat: 34 },
    { id: "b", name: "乙", country: "CN", admin1: "CN-GS", lon: 104, lat: 36 },
    { id: "c", name: "丙", country: "JP", admin1: "JP-13", lon: 139, lat: 35 },
  ];
  const engine = new PlaybackEngine({ route, speed: "normal", scheduler, onChange: (frame) => frames.push(frame) });
  engine.play();
  assert.equal(engine.status, "playing");
  scheduler.advance(100);
  scheduler.advance(1100);
  const first = engine.progress;
  assert.ok(first > 0 && first < 1);
  engine.pause();
  assert.equal(engine.status, "paused");
  scheduler.advance(5000);
  assert.equal(engine.progress, first);
  engine.play();
  scheduler.advance(100);
  scheduler.advance(200);
  assert.ok(engine.progress > first);
  engine.setSpeed("fast");
  assert.equal(engine.factor, 1.7);
  for (let i = 0; i < 400 && engine.status !== "done"; i += 1) scheduler.advance(500);
  assert.equal(engine.status, "done");
  assert.equal(engine.cursor, 2);
  assert.equal(engine.progress, 1);
  engine.replay();
  assert.equal(engine.status, "playing");
  assert.equal(engine.cursor, 0);
  assert.equal(engine.progress, 0);
  engine.reset();
  assert.equal(engine.status, "idle");
  assert.ok(frames.length > 5);
});

test("暂停后旧帧回调失效，空路线和单站不会假装开始", () => {
  const scheduler = new ManualScheduler();
  const engine = new PlaybackEngine({ route: [
    { id: "a", country: "CN", admin1: "CN-SN" }, { id: "b", country: "CN", admin1: "CN-GS" },
  ], scheduler });
  engine.play();
  const oldFrame = scheduler.pending;
  engine.pause();
  scheduler.advance(50);
  oldFrame(9999);
  assert.equal(engine.status, "paused");
  assert.equal(engine.progress, 0);
  const empty = new PlaybackEngine({ route: [], scheduler });
  empty.play();
  assert.equal(empty.status, "idle");
  const single = new PlaybackEngine({ route: [{ id: "a" }], scheduler });
  single.play();
  assert.equal(single.status, "idle");
  assert.equal(single.stationCount, 1);
});
