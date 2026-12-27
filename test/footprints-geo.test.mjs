import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { feature as topoFeature } from "topojson-client";
import { geoArea, geoBounds, geoContains } from "d3-geo";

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

test("随包一级行政区边界覆盖可到访的 45 国并控制在约 1MB 预算内", () => {
  const base = join(root, "plugin/astrbot_plugin_world_journey/pages/config-center/vendor");
  const assets = JSON.parse(readFileSync(join(base, "assets.json"), "utf8"));
  assert.equal(assets.admin1?.file, "world-admin1.topo.json");
  const bytes = readFileSync(join(base, assets.admin1.file));
  assert.ok(bytes.length < 1_100_000, `省州边界应控制在约 1MB 内，当前 ${bytes.length} 字节`);
  assert.equal(assets.admin1.sha256, createHash("sha256").update(bytes).digest("hex"), "资产清单校验值应与实际文件一致");
  const topo = JSON.parse(bytes.toString("utf8"));
  assert.equal(topo.type, "Topology");
  assert.ok(topo.transform && Array.isArray(topo.arcs), "省州边界应使用差分编码的量化 TopoJSON");
  assert.equal(Object.keys(topo.objects).length, 1);
  const geometries = topo.objects.admin1.geometries;
  assert.equal(geometries.length, 1761, "应保留 45 国内全部一级行政区面片");
  assert.ok(topo.arcs.reduce((sum, arc) => sum + arc.length, 0) < 85_000, "省州边界应只保留必要折点");

  const decoded = topoFeature(topo, topo.objects.admin1);
  assert.equal(decoded.features.length, geometries.length);
  const expectedCountries = [...new Set(canonical.map((city) => city.country))].sort();
  assert.equal(expectedCountries.length, 45);
  assert.deepEqual(
    [...new Set(decoded.features.map((item) => item.properties.iso_a2))].sort(),
    expectedCountries,
    "边界国家集合必须与 city_geo.json 可到访国家一致",
  );
  const codes = new Set();
  for (const item of decoded.features) {
    const properties = item.properties || {};
    assert.deepEqual(Object.keys(properties).sort(), ["iso_3166_2", "iso_a2", "name_zh"], "只保留渲染所需字段");
    assert.match(properties.iso_3166_2, /^[A-Z]{2}-/, `一级行政区编码格式异常：${properties.iso_3166_2}`);
    assert.ok(properties.name_zh && properties.name_zh.trim(), `缺少中文名：${properties.iso_3166_2}`);
    assert.ok(["Polygon", "MultiPolygon"].includes(item.geometry?.type), `几何类型异常：${properties.iso_3166_2}`);
    assert.ok(item.geometry.coordinates?.length, `空几何：${properties.iso_3166_2}`);
    assert.ok(geoArea(item) < Math.PI * 1.5, `球面绕向异常，填充可能铺满半个地球：${properties.iso_3166_2}`);
    codes.add(properties.iso_3166_2);
  }
  assert.equal(codes.size, 1742, "源数据中同一编码可对应多个面片，去重后的编码数应与面片数区分");
  for (const city of canonical) {
    assert.ok(codes.has(city.admin1), `随包省州边界缺少可到访城市所属行政区：${city.id}/${city.admin1}`);
  }
  const china = decoded.features.filter((item) => item.properties.iso_a2 === "CN");
  assert.equal(china.length, 34, "中国应保留 34 个省级行政区");
  const chinaCodes = new Set(china.map((item) => item.properties.iso_3166_2));
  for (const code of ["CN-BJ", "CN-SN", "CN-GD", "CN-HI", "CN-TW", "CN-HK", "CN-MO"]) {
    assert.ok(chinaCodes.has(code), `中国省级边界缺少：${code}`);
  }
  const dublin = decoded.features.filter((item) => item.properties.iso_3166_2 === "IE-D");
  assert.equal(dublin.length, 4, "都柏林的多个分区必须全部保留，否则高亮会漏掉城市所在分区");
  assert.ok(decoded.features.some((item) => item.properties.iso_3166_2 === "AU-NSW" && item.properties.name_zh === "豪勋爵岛"));

  const contains = (code, point) => decoded.features
    .filter((item) => item.properties.iso_3166_2 === code)
    .some((item) => geoContains(item, point));
  assert.ok(contains("CN-SN", [108.95, 34.26]), "简化后仍应包含西安所属的陕西省");
  assert.ok(contains("CN-GS", [103.83, 36.06]), "简化后仍应包含兰州所属的甘肃省");
  assert.ok(contains("JP-13", [139.69, 35.68]), "简化后仍应包含东京都");
  assert.ok(contains("FR-75", [2.35, 48.86]), "简化后仍应包含巴黎所在的省份");
  assert.ok(contains("IE-D", [-6.2603, 53.3498]), "都柏林所在分区必须在合并后的 IE-D 中");
  let hits = 0;
  for (const city of canonical) if (contains(city.admin1, [city.lon, city.lat])) hits += 1;
  assert.ok(hits >= 250, `随包省州边界应覆盖绝大多数城市点位，当前 ${hits}/${canonical.length}`);
});
