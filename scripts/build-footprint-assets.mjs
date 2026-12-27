#!/usr/bin/env node
/**
 * 生成足迹页随包托管的浏览器依赖与本地地球边界。
 *
 * --countries <geojson 路径> 用于显式刷新世界边界，--nine-dash <geojson 路径>
 * 用于显式刷新中国南海十段线，--admin1 <geojson 路径> 用于显式重算随包的
 * 一级行政区边界（只保留 city_geo.json 可到访的 45 国，保护主要轮廓后做成
 * 约 1MB 内的量化 TopoJSON）；普通构建不会联网，
 * 也不会改写已经核对过的 world-110m.topo.json 与 world-admin1.topo.json。
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import rewind from '@mapbox/geojson-rewind';
import { feature as topoFeature, quantize as topoQuantize } from 'topojson-client';
import { geoArea, geoBounds, geoContains } from 'd3-geo';
import { presimplify, quantile, simplify, sphericalTriangleArea } from 'topojson-simplify';
import { topology } from 'topojson-server';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const vendorDir = join(root, 'plugin', 'astrbot_plugin_world_journey', 'pages', 'config-center', 'vendor');
const maplibreDir = join(vendorDir, 'maplibre');
const worldPath = join(vendorDir, 'world-110m.topo.json');
const admin1Path = join(vendorDir, 'world-admin1.topo.json');
const cityGeoPath = join(root, 'plugin', 'astrbot_plugin_world_journey', 'pages', 'config-center', 'geo', 'city_geo.json');
const manifestPath = join(vendorDir, 'assets.json');
const countryArg = process.argv.indexOf('--countries');
const dashArg = process.argv.indexOf('--nine-dash');
const admin1Arg = process.argv.indexOf('--admin1');
const dashPath = join(vendorDir, 'china-nine-dash-line.geojson');

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function packageVersion(name) {
  return JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8')).version;
}

mkdirSync(maplibreDir, { recursive: true });
for (const [from, to] of [
  ['maplibre-gl.js', 'maplibre-gl.js'],
  ['maplibre-gl.css', 'maplibre-gl.css'],
  ['LICENSE.txt', 'LICENSE.txt'],
]) {
  const source = join(root, 'node_modules', 'maplibre-gl', 'dist', from);
  if (!existsSync(source)) throw new Error(`找不到 MapLibre 分发文件：${source}`);
  copyFileSync(source, join(maplibreDir, to));
}

await build({
  stdin: {
    contents: [
      "export { geoOrthographic, geoEquirectangular, geoPath, geoGraticule10, geoInterpolate, geoContains, geoDistance, geoCircle, geoBounds, geoCentroid } from 'd3-geo';",
      "export { feature as topoFeature } from 'topojson-client';",
    ].join('\n'),
    resolveDir: root,
    sourcefile: 'footprint-geo-vendor-entry.js',
    loader: 'js',
  },
  bundle: true,
  minify: true,
  format: 'iife',
  globalName: 'WorldJourneyGeo',
  platform: 'browser',
  target: ['es2020'],
  legalComments: 'none',
  outfile: join(vendorDir, 'world-journey-geo.js'),
});

if (countryArg >= 0) {
  const inputPath = process.argv[countryArg + 1];
  if (!inputPath || !existsSync(inputPath)) throw new Error('--countries 需要一个可读的 GeoJSON 路径');
  const collection = JSON.parse(readFileSync(inputPath, 'utf8'));
  for (const key of ['features', 'type']) {
    if (key === 'features' ? !Array.isArray(collection.features) : collection.type !== 'FeatureCollection') {
      throw new Error('世界边界输入不是 FeatureCollection');
    }
  }
  if (collection.features.length < 200) throw new Error('世界边界要素过少，拒绝生成低清地球');
  for (const item of collection.features) {
    const properties = item.properties || {};
    item.properties = { iso_a2: properties.iso_a2, name_zh: properties.name_zh, name_en: properties.name_en };
    // 标准边界中少数多边形绕向不一致；d3 的球面面积会把反向环解释成几乎整个世界。
    rewind(item, true);
    const country = String(item.properties.iso_a2 || '').toUpperCase();
    // Polygon coordinates are [ring, hole, ...]; MultiPolygon supplies one such
    // coordinate array per polygon. Keep the first ring (exterior) for area tests.
    const ringsOfPolygon = (polygon) => (Array.isArray(polygon?.[0]?.[0]) ? polygon[0] : polygon) || [];
    const areaOfRing = (ring) => {
      let sum = 0;
      for (let index = 0; index < ring.length; index += 1) {
        const previous = (index + ring.length - 1) % ring.length;
        sum += ring[previous][0] * ring[index][1] - ring[index][0] * ring[previous][1];
      }
      return Math.abs(sum / 2);
    };
    const polygonList = item.geometry?.type === 'Polygon'
      ? [item.geometry.coordinates]
      : item.geometry?.type === 'MultiPolygon' ? item.geometry.coordinates : [];
    if (polygonList.length > 1 || country !== 'CN') {
      const kept = polygonList.filter((polygon) => {
        const ring = ringsOfPolygon(polygon);
        if (country === 'CN') {
          const lons = ring.map((point) => point[0]);
          const lats = ring.map((point) => point[1]);
          const minLon = Math.min(...lons), maxLon = Math.max(...lons);
          const minLat = Math.min(...lats), maxLat = Math.max(...lats);
          const isDiaoyu = minLon > 123 && maxLon < 125 && minLat > 25 && maxLat < 27;
          // 南海诸岛由虚线范围表达；保留大陆主体、台湾和钓鱼岛，不逐个画群礁。
        const isMainland = minLon < 124 && maxLon > 74 && minLat < 54 && maxLat > 40 && minLat < 45;
          const isTaiwan = minLon > 119 && maxLon < 123 && minLat > 21 && maxLat < 26;
          return isMainland || isTaiwan || isDiaoyu;
        }
        return areaOfRing(ringsOfPolygon(polygon)) >= 0.02;
      });
      const fallback = polygonList.slice().sort((a, b) => areaOfRing(ringsOfPolygon(b)) - areaOfRing(ringsOfPolygon(a)))[0];
      const safe = kept.length ? kept : (fallback ? [fallback] : []);
      if (item.geometry.type === 'Polygon') item.geometry.coordinates = safe[0] || item.geometry.coordinates;
      else item.geometry.coordinates = safe;
    }
  }
  const topo = topology({ countries: collection });
  const chinaBefore = topo.objects.countries.geometries.find((geometry) => geometry.properties?.iso_a2 === 'CN');
  const chinaPolygonCountBefore = chinaBefore?.arcs?.length || 0;
  // 小地球只需要轮廓清楚。按球面三角面积保留海岸线折点，把每帧都要重算的
  // 顶点从约 7.6 万降到约 1.5 万；同一弧段的邻国共享顶点，边界不会裂开。
  // 不能把小环全部按面积删掉：南海诸岛、钓鱼岛、珊瑚岛和小国本身都可能
  // 只有几条边。先记住原始拓扑中短环使用的弧，简化后把这些弧恢复，保留
  // 小岛的闭合轮廓；大块大陆仍走 5% 球面面积简化。
  const protectedArcs = new Set();
  const decodeArc = (index) => {
    const source = topo.arcs[index < 0 ? ~index : index] || [];
    const points = [];
    let x = 0, y = 0;
    for (const point of source) {
      if (topo.transform) {
        x += point[0]; y += point[1];
      } else {
        x = point[0]; y = point[1];
      }
      const lon = topo.transform ? x * topo.transform.scale[0] + topo.transform.translate[0] : x;
      const lat = topo.transform ? y * topo.transform.scale[1] + topo.transform.translate[1] : y;
      points.push([lon, lat]);
    }
    return index < 0 ? points.reverse() : points;
  };
  const ringArea = (ring) => {
    const points = [];
    for (const ref of ring) {
      const arc = decodeArc(ref);
      for (let index = 0; index < arc.length; index += 1) {
        if (points.length && index === 0) continue;
        points.push(arc[index]);
      }
    }
    let sum = 0;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) sum += points[j][0] * points[i][1] - points[i][0] * points[j][1];
    return Math.abs(sum / 2);
  };
  const ringRefs = (geometry) => {
    if (!geometry) return [];
    if (geometry.type === 'Polygon') return geometry.arcs;
    if (geometry.type === 'MultiPolygon') return geometry.arcs.flat();
    if (geometry.type === 'GeometryCollection') return geometry.geometries.flatMap(ringRefs);
    return [];
  };
  const protectedRings = new Set();
  const protectedRingByCountry = new Map();
  for (const geometry of topo.objects.countries.geometries) {
    const rings = ringRefs(geometry);
    const code = String(geometry.properties?.iso_a2 || '').toUpperCase();
    // 中国保留所有过滤后重要面片；其他国家只保护面积最大的主体轮廓。
    const selectedRings = code === 'CN'
      ? rings
      : rings.length
        ? [rings.reduce((best, ring) => ringArea(ring) > ringArea(best) ? ring : best, rings[0])]
        : [];
    for (const ring of selectedRings) {
      const ringKey = [...ring].map((ref) => String(ref < 0 ? ~ref : ref)).sort().join(',');
      if (protectedRings.has(ringKey)) continue;
      protectedRings.add(ringKey);
      if (code !== 'CN' && !protectedRingByCountry.has(code)) protectedRingByCountry.set(code, new Set());
      if (code !== 'CN') protectedRingByCountry.get(code).add(ringKey);
      for (const ref of ring) protectedArcs.add(ref < 0 ? ~ref : ref);
    }
  }
  // 只恢复每个国家最大的一条外环，避免全国所有岛屿共享弧都回到高精度。
  const weighted = presimplify(topo, sphericalTriangleArea);
  const simplified = simplify(weighted, quantile(weighted, 0.05));
  for (const index of protectedArcs) simplified.arcs[index] = weighted.arcs[index].map((point) => point.slice(0, 2));
  // 用标准解码路径自检，避免写出一份页面解不开的地球边界。
  const decoded = topoFeature(simplified, simplified.objects.countries);
  const chinaAfter = simplified.objects.countries.geometries.find((geometry) => geometry.properties?.iso_a2 === 'CN');
  const chinaPolygonCountAfter = chinaAfter?.arcs?.length || 0;
  const decodedByCode = new Map(decoded.features.map((item) => [String(item.properties?.iso_a2 || '').toUpperCase(), item]));
  const china = decodedByCode.get('CN');
  if (!china) {
    throw new Error('生成的世界边界缺少 CN');
  }
  if (!geoContains(china, [105, 35]) || !geoContains(china, [110, 40]) || !geoContains(china, [110, 25])) {
    throw new Error('生成的中国边界缺少大陆主体；拒绝覆盖现有地球资产');
  }
  if (!decodedByCode.has('SG')) throw new Error('生成的世界边界缺少 SG');
  const cnBounds = geoBounds(china);
  // 南海群礁由虚线显示，不再要求中国面数据延伸到赤道附近；主体大陆仍要覆盖东西两端。
  if (cnBounds[1][0] < 134 || cnBounds[0][0] > 75 || cnBounds[0][1] > 20.5) {
    throw new Error(`中国边界包围盒异常：${JSON.stringify(cnBounds)}`);
  }
  const countryCodes = new Set(decoded.features.map((item) => String(item.properties?.iso_a2 || '').toUpperCase()));
  if (countryCodes.size < 230 || !countryCodes.has('CN') || !countryCodes.has('JP') || !countryCodes.has('SG')) {
    throw new Error('简化后的世界边界缺少国家或关键小国');
  }
  for (const feature of decoded.features) {
    const original = collection.features.find((item) => String(item.properties?.iso_a2 || '').toUpperCase() === String(feature.properties?.iso_a2 || '').toUpperCase());
    if (!original) throw new Error(`简化结果出现未知国家：${feature.properties?.iso_a2 || ''}`);
    const originalPolygons = original.geometry?.type === 'Polygon' ? [original.geometry.coordinates] : original.geometry?.coordinates || [];
    const finalPolygons = feature.geometry?.type === 'Polygon' ? [feature.geometry.coordinates] : feature.geometry?.coordinates || [];
    if (finalPolygons.length === 0 || (feature.properties?.iso_a2 === 'CN' && finalPolygons.length > originalPolygons.length)) {
      throw new Error(`${feature.properties?.iso_a2 || ''} 简化后边界结构无效`);
    }
  }
  writeFileSync(worldPath, JSON.stringify(simplified));
  console.log(`[assets] 本地地球边界：${decoded.features.length} 国家，中国面片 ${chinaPolygonCountBefore}→${chinaPolygonCountAfter}、保护弧 ${protectedArcs.size} 条，${readFileSync(worldPath).length} 字节`);
}

if (admin1Arg >= 0) {
  const inputPath = process.argv[admin1Arg + 1];
  if (!inputPath || !existsSync(inputPath)) throw new Error('--admin1 需要一个可读的 GeoJSON 路径');
  const collection = JSON.parse(readFileSync(inputPath, 'utf8'));
  if (collection?.type !== 'FeatureCollection' || !Array.isArray(collection.features)) {
    throw new Error('一级行政区输入不是 FeatureCollection');
  }
  const cityGeo = JSON.parse(readFileSync(cityGeoPath, 'utf8'));
  const cities = (cityGeo.cities || []).filter((city) => !city.base_id && city.country && city.admin1);
  if (cities.length < 250) throw new Error(`可到访城市数据不完整（${cities.length} 座），拒绝生成省州边界`);
  const countries = new Set(cities.map((city) => String(city.country).toUpperCase()));
  const cityAdminCodes = new Set(cities.map((city) => String(city.admin1).toUpperCase()));
  const features = [];
  const seenCodes = new Set();
  for (const item of collection.features) {
    const properties = item.properties || {};
    const country = String(properties.iso_a2 || '').toUpperCase();
    if (!countries.has(country)) continue;
    const code = String(properties.iso_3166_2 || '').toUpperCase();
    // 极少数边界碎片没有中英文名，用编码兜底，保证每条仍可用于名称展示。
    const nameZh = String(properties.name_zh || properties.name_en || code).trim();
    if (!code || !nameZh) throw new Error(`一级行政区缺少编码或中文名：${JSON.stringify({ country, code, nameZh })}`);
    if (!['Polygon', 'MultiPolygon'].includes(item.geometry?.type)) {
      throw new Error(`一级行政区 ${code} 的几何类型不是 Polygon / MultiPolygon`);
    }
    // 源数据里同一编码可能对应多个面片（如都柏林的各分区、豪勋爵岛、波黑各州），
    // 它们都属于同一个一级行政区；全部保留，渲染时按编码汇总，不能只留第一块。
    seenCodes.add(code);
    // 源数据里少数面片绕向不一致，先统一绕向；否则 d3 的球面面积和包含测试会把
    // 反向环解释成几乎整个世界。
    const feature = {
      type: 'Feature',
      properties: { iso_a2: country, iso_3166_2: code, name_zh: nameZh },
      geometry: item.geometry,
    };
    rewind(feature, true);
    features.push(feature);
  }
  if (!features.length) throw new Error('一级行政区输入没有可到访国家的边界');
  const presentCountries = new Set(features.map((feature) => feature.properties.iso_a2));
  for (const country of countries) {
    if (!presentCountries.has(country)) throw new Error(`一级行政区边界缺少可到访国家：${country}`);
  }
  for (const code of cityAdminCodes) {
    if (!seenCodes.has(code)) throw new Error(`一级行政区边界缺少可到访城市所属省州：${code}`);
  }

  const topo = topology({ admin1: { type: 'FeatureCollection', features } });
  const arcPoints = (index) => {
    const points = topo.arcs[index < 0 ? ~index : index].map((point) => [point[0], point[1]]);
    return index < 0 ? points.reverse() : points;
  };
  const ringPoints = (ringRefs) => {
    const points = [];
    for (const ref of ringRefs) {
      const arc = arcPoints(ref);
      for (let index = 0; index < arc.length; index += 1) {
        if (points.length && index === 0) continue;
        points.push(arc[index]);
      }
    }
    return points;
  };
  const planarRingArea = (ring) => {
    let sum = 0;
    for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index, index += 1) {
      sum += ring[previous][0] * ring[index][1] - ring[index][0] * ring[previous][1];
    }
    return sum / 2;
  };
  const ringContains = (point, ring) => {
    let inside = false;
    for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index, index += 1) {
      const [xi, yi] = ring[index];
      const [xj, yj] = ring[previous];
      if (((yi > point[1]) !== (yj > point[1]))
        && point[0] < (xj - xi) * (point[1] - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  const ringRefsOf = (geometry) => {
    if (geometry?.type === 'Polygon') return geometry.arcs;
    if (geometry?.type === 'MultiPolygon') return geometry.arcs.flat();
    return [];
  };
  const citiesByAdmin = new Map();
  for (const city of cities) {
    const code = String(city.admin1).toUpperCase();
    if (!citiesByAdmin.has(code)) citiesByAdmin.set(code, []);
    citiesByAdmin.get(code).push(city);
  }
  // 随包省州边界只负责本地地球的可视化，不需要导航级细节。每个行政区保护面积
  // 最大的一圈；可到访城市所在的省州还保护城市所在的那几圈离岛 / 飞地，其余
  // 细小折点按球面三角面积简化，共享弧保持相连。
  const protectedArcs = new Set();
  let protectedRings = 0;
  for (const geometry of topo.objects.admin1.geometries) {
    const code = String(geometry.properties?.iso_3166_2 || '').toUpperCase();
    const rings = ringRefsOf(geometry);
    if (!rings.length) throw new Error(`一级行政区 ${code} 没有可用的面片`);
    const points = rings.map((ring) => ringPoints(ring));
    let largest = -1;
    let largestArea = -1;
    for (let index = 0; index < points.length; index += 1) {
      const area = Math.abs(planarRingArea(points[index]));
      if (area > largestArea) { largestArea = area; largest = index; }
    }
    const keep = new Set([largest]);
    if (cityAdminCodes.has(code)) {
      for (let index = 0; index < rings.length; index += 1) {
        if (!citiesByAdmin.get(code).some((city) => ringContains([city.lon, city.lat], points[index]))) continue;
        keep.add(index);
      }
    }
    for (const index of keep) {
      for (const ref of rings[index]) protectedArcs.add(ref < 0 ? ~ref : ref);
      protectedRings += 1;
    }
  }
  const ADMIN1_SIMPLIFY_QUANTILE = 0.35;
  const ADMIN1_QUANTIZE = 10000;
  const ADMIN1_MAX_BYTES = 1_100_000;
  const weighted = presimplify(topo, sphericalTriangleArea);
  const simplified = simplify(weighted, quantile(weighted, ADMIN1_SIMPLIFY_QUANTILE));
  for (const index of protectedArcs) {
    simplified.arcs[index] = weighted.arcs[index].map((point) => [point[0], point[1]]);
  }
  const quantized = topoQuantize(simplified, ADMIN1_QUANTIZE);
  const decoded = topoFeature(quantized, quantized.objects.admin1);
  if (decoded.features.length !== features.length) {
    throw new Error(`简化后一级行政区数量变化：${features.length} → ${decoded.features.length}`);
  }
  const decodedCodes = new Set();
  const decodedCountries = new Set();
  for (const feature of decoded.features) {
    const code = feature.properties.iso_3166_2;
    decodedCodes.add(code);
    decodedCountries.add(feature.properties.iso_a2);
    const geometry = feature.geometry;
    if (!geometry || !Array.isArray(geometry.coordinates) || !geometry.coordinates.length
      || !['Polygon', 'MultiPolygon'].includes(geometry.type)) {
      throw new Error(`简化后的一级行政区 ${code} 几何无效`);
    }
    if (!(geoArea(feature) < Math.PI * 1.5)) throw new Error(`简化后的一级行政区 ${code} 球面面积异常`);
  }
  for (const code of cityAdminCodes) {
    if (!decodedCodes.has(code)) throw new Error(`简化后缺少可到访城市所属省州：${code}`);
  }
  for (const country of countries) {
    if (!decodedCountries.has(country)) throw new Error(`简化后缺少可到访国家：${country}`);
  }
  const serialized = JSON.stringify(quantized);
  const bytes = Buffer.byteLength(serialized);
  if (bytes > ADMIN1_MAX_BYTES) {
    throw new Error(`精简后的省州边界为 ${bytes} 字节，超过 ${ADMIN1_MAX_BYTES} 字节预算`);
  }
  writeFileSync(admin1Path, serialized);
  const pointCount = simplified.arcs.reduce((sum, arc) => sum + arc.length, 0);
  console.log(`[assets] 本地地球省州边界：${features.length} 个一级行政区，${countries.size} 个国家，保护环 ${protectedRings} 圈 / ${protectedArcs.size} 条弧，${pointCount} 个折点，${bytes} 字节`);
}

if (dashArg >= 0) {
  const inputPath = process.argv[dashArg + 1];
  if (!inputPath || !existsSync(inputPath)) throw new Error('--nine-dash 需要一个可读的 GeoJSON 路径');
  const dash = JSON.parse(readFileSync(inputPath, 'utf8'));
  if (dash.type !== 'FeatureCollection' || !Array.isArray(dash.features) || dash.features.length === 0) {
    throw new Error('南海十段线输入不是有效的 FeatureCollection');
  }
  writeFileSync(dashPath, JSON.stringify(dash));
  console.log(`[assets] 南海十段线已写入：${readFileSync(dashPath).length} 字节`);
}

if (!existsSync(worldPath)) throw new Error('缺少本地地球边界，请显式传入 --countries 生成');
if (!existsSync(dashPath)) throw new Error('缺少中国南海断续线数据，请显式传入 --nine-dash 生成');
if (!existsSync(admin1Path)) throw new Error('缺少本地地球省州边界，请显式传入 --admin1 生成');
const assets = {
  maplibre: { version: packageVersion('maplibre-gl'), js: sha256(join(maplibreDir, 'maplibre-gl.js')), css: sha256(join(maplibreDir, 'maplibre-gl.css')) },
  geo: {
    d3Geo: packageVersion('d3-geo'), topojsonClient: packageVersion('topojson-client'),
    js: sha256(join(vendorDir, 'world-journey-geo.js')),
  },
  world: { file: 'world-110m.topo.json', sha256: sha256(worldPath) },
  admin1: { file: 'world-admin1.topo.json', sha256: sha256(admin1Path) },
  dashLine: { file: 'china-nine-dash-line.geojson', sha256: sha256(dashPath) },
};
writeFileSync(manifestPath, `${JSON.stringify(assets, null, 2)}\n`, 'utf8');
console.log(`[assets] 本地地图依赖已更新：${vendorDir}`);
