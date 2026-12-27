import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { feature as topoFeature } from "topojson-client";
import { geoBounds, geoContains } from "d3-geo";

const root = process.cwd();
const payload = JSON.parse(readFileSync(join(root, "plugin/astrbot_plugin_world_journey/pages/config-center/geo/city_geo.json"), "utf8"));
const mapping = JSON.parse(readFileSync(join(root, "scripts/footprint-admin1-map.json"), "utf8")).cities;
const cities = payload.cities;
const canonical = cities.filter((city) => !city.base_id);

test("AstrBot 插件页面名称使用显示名而不是泛化的「设置」", () => {
  const metadata = readFileSync(join(root, "plugin/astrbot_plugin_world_journey/metadata.yaml"), "utf8");
  assert.match(metadata, /^display_name: 大肥鱼环游世界$/m);
  const titles = [...metadata.matchAll(/^\s+title: (.+)$/gm)].map((match) => match[1].trim());
  assert.deepEqual(titles, ["大肥鱼环游世界", "大肥鱼环游世界"]);
  assert.doesNotMatch(metadata, /^\s+title: 设置$/m);
});

test("地理索引覆盖 267 个标准城市及已知上游别名", () => {
  assert.equal(canonical.length, 267);
  assert.equal(canonical.filter((city) => city.country === "CN").length, 115);
  assert.equal(canonical.filter((city) => city.country !== "CN").length, 152);
  const alias = cities.find((city) => city.id === "luhuatang");
  assert.equal(alias.base_id, "lanzhou");
  assert.equal(alias.admin1, "CN-GS");
  assert.equal(new Set(cities.map((city) => city.id)).size, cities.length);
});

test("每城坐标、国家、行政区有效且与原映射一致", () => {
  assert.equal(Object.keys(mapping).length, 267);
  for (const city of canonical) {
    assert.ok(city.id && city.name, `缺少名称：${city.id}`);
    assert.ok(Number.isFinite(city.lat) && Math.abs(city.lat) <= 90, `纬度无效：${city.id}`);
    assert.ok(Number.isFinite(city.lon) && Math.abs(city.lon) <= 180, `经度无效：${city.id}`);
    assert.match(city.country, /^[A-Z]{2}$/);
    assert.ok(city.admin1 && city.admin1_name, `缺少行政区：${city.id}`);
    assert.equal(city.admin1, mapping[city.id].admin1);
    assert.equal(mapping[city.id].iso_a2, city.country);
  }
  const china = canonical.filter((city) => city.country === "CN");
  assert.ok(china.every((city) => city.admin1.startsWith("CN-")));
  assert.equal(new Set(china.map((city) => city.admin1)).size, 34);
  assert.equal(canonical.find((city) => city.id === "tokyo").admin1, "JP-13");
  assert.equal(canonical.find((city) => city.id === "paris").admin1, "FR-75");
  assert.equal(canonical.find((city) => city.id === "kotor").admin1, "ME-10");
});

test("托管的地图库、地球库和低清地球边界存在且可解码", () => {
  const base = join(root, "plugin/astrbot_plugin_world_journey/pages/config-center/vendor");
  const assets = JSON.parse(readFileSync(join(base, "assets.json"), "utf8"));
  assert.match(assets.maplibre.version, /^5\./);
  assert.ok(readFileSync(join(base, "maplibre", "maplibre-gl.js")).length > 500_000);
  assert.ok(readFileSync(join(base, "maplibre", "maplibre-gl.css")).length > 30_000);
  assert.ok(readFileSync(join(base, "world-journey-geo.js")).length > 10_000);
  const worldPath = join(base, "world-110m.topo.json");
  const topo = JSON.parse(readFileSync(worldPath, "utf8"));
  assert.equal(topo.type, "Topology");
  assert.equal(topo.objects.countries.geometries.length, 236);
  assert.ok(readFileSync(worldPath).length < 1_500_000, "本地地球边界应保持在随包预算内");
  assert.ok(topo.arcs.reduce((sum, arc) => sum + arc.length, 0) < 80_000, "低清地球应使用有保护的简化折点");
  const cn = topoFeature(topo, topo.objects.countries).features.find((geometry) => geometry.properties?.iso_a2 === "CN");
  assert.ok(cn);
  assert.ok(cn.properties.name_zh);
  assert.equal(cn.geometry.coordinates.length, 19, "中国应保留大陆、台湾、钓鱼岛等重要面片，而非只剩大陆中的一个小岛");
  assert.ok(cn.geometry.coordinates.length < 258, "应过滤掉南海群礁等低价值小面片");
  assert.ok(cn.geometry.coordinates.some((polygon) => {
    const points = polygon[0];
    return points.some(([lon, lat]) => lon < 80 && lat > 30)
      && points.some(([lon, lat]) => lon > 125 && lat > 45);
  }), "包含大陆西部与东北端的大面片必须保留");
  assert.equal(geoContains(cn, [105, 35]), true, "中国大陆中部必须落在中国面内");
  assert.equal(geoContains(cn, [110, 40]), true, "中国大陆北部必须落在中国面内");
  assert.equal(geoContains(cn, [110, 25]), true, "中国大陆南部必须落在中国面内");
  const bounds = geoBounds(cn);
  assert.ok(bounds[0][0] < 75 && bounds[1][0] > 134, "中国大陆经度范围不完整");
  const singapore = topoFeature(topo, topo.objects.countries).features.find((geometry) => geometry.properties?.iso_a2 === "SG");
  assert.equal(geoContains(singapore, [103.8, 1.35]), true, "新加坡本岛面片不能丢失");
  const dash = JSON.parse(readFileSync(join(base, "china-nine-dash-line.geojson"), "utf8"));
  assert.equal(dash.type, "FeatureCollection");
  assert.equal(dash.features[0]?.geometry?.type, "MultiLineString");
  assert.equal(dash.features[0]?.geometry?.coordinates?.length, 10);
  const cnCoords = cn.geometry.coordinates.flat(2);
  const hasSouthChinaSeaIslands = cnCoords.some(([lon, lat]) => lon > 108 && lon < 120 && lat < 18);
  const hasDiaoyu = cnCoords.some(([lon, lat]) => lon > 123 && lon < 125 && lat > 25.5 && lat < 26.2);
  assert.equal(hasSouthChinaSeaIslands, false, "南海诸岛应由虚线范围表达，不再逐个绘制小岛");
  assert.equal(hasDiaoyu, true, "CN 边界应保留钓鱼岛及其附属岛屿");
});

test("随包地理库导出 WebGL 地球底纹所需的等距圆柱投影", () => {
  const base = join(root, "plugin/astrbot_plugin_world_journey/pages/config-center/vendor");
  const sandbox = {};
  runInNewContext(readFileSync(join(base, "world-journey-geo.js"), "utf8"), sandbox);
  assert.equal(typeof sandbox.WorldJourneyGeo.geoEquirectangular, "function");
});
