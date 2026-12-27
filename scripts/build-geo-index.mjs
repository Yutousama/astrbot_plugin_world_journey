#!/usr/bin/env node
/**
 * 从只读的上游城市表生成足迹页使用的地理索引。
 *
 * 日常构建不联网：城市、坐标来自 raw/src/geo/cities.ts，一级行政区归属来自
 * scripts/footprint-admin1-map.json。只有显式传入 --refresh-admin1 <地址>
 * 才会读取外部标准边界来重新计算归属；地址不会写进仓库。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tsImport } from 'tsx/esm/api';
import { geoArea, geoContains, geoDistance } from 'd3-geo';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const mapPath = join(root, 'scripts', 'footprint-admin1-map.json');
const outputPath = join(
  root,
  'plugin',
  'astrbot_plugin_world_journey',
  'pages',
  'config-center',
  'geo',
  'city_geo.json',
);
const citiesPath = join(root, 'raw', 'src', 'geo', 'cities.ts');

/** 上游中国城市用短省名；代码由标准边界的 iso_3166_2 取值核对。 */
const CN_REGION_CODES = {
  北京: 'CN-BJ', 天津: 'CN-TJ', 河北: 'CN-HE', 山西: 'CN-SX', 内蒙古: 'CN-NM',
  辽宁: 'CN-LN', 吉林: 'CN-JL', 黑龙江: 'CN-HL', 上海: 'CN-SH', 江苏: 'CN-JS',
  浙江: 'CN-ZJ', 安徽: 'CN-AH', 福建: 'CN-FJ', 江西: 'CN-JX', 山东: 'CN-SD',
  河南: 'CN-HA', 湖北: 'CN-HB', 湖南: 'CN-HN', 广东: 'CN-GD', 广西: 'CN-GX',
  海南: 'CN-HI', 重庆: 'CN-CQ', 四川: 'CN-SC', 贵州: 'CN-GZ', 云南: 'CN-YN',
  西藏: 'CN-XZ', 陕西: 'CN-SN', 甘肃: 'CN-GS', 青海: 'CN-QH', 宁夏: 'CN-NX',
  新疆: 'CN-XJ', 中国台湾: 'CN-TW', 中国香港: 'CN-HK', 中国澳门: 'CN-MO',
};

/**
 * 明确允许只到国家一级的地区。数据确实没有可用的二级分区，或城市落在
 * 没有二级分区的微型国家时才可列在这里；不允许把“没匹配上”悄悄当成它。
 */
const ALLOW_COUNTRY_FALLBACK = new Set();

/**
 * 点面匹配在港湾、填海区和旧边界上会落到隔水相邻区。这里只登记经过
 * 城市实际位置复核的例外；刷新后用代码反查边界名称，不凭空造代码。
 */
const MANUAL_ADMIN1 = {
  kotor: 'ME-10', // 科托尔市区在科托尔湾内岸；最近边界可能是对岸蒂瓦特。
};

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
}

function parseAliases() {
  const source = readFileSync(citiesPath, 'utf8');
  const start = source.indexOf('const TOWN_ALIAS');
  if (start < 0) return [];
  const block = source.slice(start, source.indexOf('\n};', start) + 3);
  const aliases = [];
  for (const match of block.matchAll(/['"]([^'"]+)['"]\s*:\s*\{\s*id:\s*['"]([^'"]+)['"]\s*,\s*name:\s*['"]([^'"]+)['"]\s*,\s*base:\s*['"]([^'"]+)['"]/g)) {
    aliases.push({ id: match[2], name: match[3], baseId: match[4] });
  }
  return aliases;
}

async function readUpstreamCities() {
  const raw = await tsImport(pathToFileURL(citiesPath).href, { parentURL: import.meta.url });
  if (!Array.isArray(raw.CITIES)) throw new Error('上游没有导出 CITIES 数组');
  const cities = raw.CITIES.map((city) => ({
    id: String(city.id), name: String(city.name), country: String(city.country),
    region: String(city.region), lat: Number(city.lat), lon: Number(city.lon),
  }));
  return cities;
}

function sameCountryFeatures(features, country) {
  return features.filter((feature) => feature?.properties?.iso_a2 === country);
}

/** 只用标准边界刷新离线归属表。输入地址是命令行参数，不落盘。 */
async function refreshAdmin1(baseUrl) {
  const url = `${String(baseUrl || '').replace(/\/+$/, '')}/boundaries/admin1.geojson`;
  if (!/^https?:\/\//i.test(url)) throw new Error('请传入显式的地图服务基础地址');
  console.log('[geo] 读取标准一级行政区边界以刷新归属，不保存地址…');
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`一级行政区边界返回 HTTP ${response.status}`);
  const collection = await response.json();
  if (!Array.isArray(collection?.features) || collection.features.length < 1000) {
    throw new Error('一级行政区边界结构无效或要素过少');
  }
  const features = collection.features;
  const cities = await readUpstreamCities();
  const records = {};
  for (const city of cities) {
    if (city.country === 'CN') {
      const code = CN_REGION_CODES[city.region];
      const feature = features.find((item) => item.properties?.iso_3166_2 === code);
      if (!feature || feature.properties.iso_a2 !== 'CN') {
        throw new Error(`中国城市 ${city.id} 的省代码没有边界：${city.region}/${code}`);
      }
      records[city.id] = {
        admin1: feature.properties.iso_3166_2, admin1_name: feature.properties.name_zh,
        method: 'cn-region', iso_a2: 'CN',
      };
      continue;
    }
    const candidates = sameCountryFeatures(features, city.country);
    const manualCode = MANUAL_ADMIN1[city.id];
    if (manualCode) {
      const manual = candidates.find((feature) => feature.properties.iso_3166_2 === manualCode);
      if (!manual) throw new Error(`人工归属 ${city.id} 的代码不在边界数据中：${manualCode}`);
      records[city.id] = {
        admin1: manual.properties.iso_3166_2, admin1_name: manual.properties.name_zh,
        method: 'manual', iso_a2: city.country,
      };
      continue;
    }
    const hits = candidates
      .map((feature) => ({ feature, area: geoArea(feature) }))
      .filter(({ feature }) => geoContains(feature, [city.lon, city.lat]))
      .sort((a, b) => a.area - b.area);
    let chosen = hits[0]?.feature;
    let method = 'contains';
    if (!chosen) {
      // 沿海填海区、小岛或落在国界线的坐标，用同国最近的一级中心点兜底；
      // 距离过大仍视为未匹配，必须人工核对后才行。
      const nearest = candidates
        .map((feature) => ({ feature, distance: distanceToBoundary([city.lon, city.lat], feature) }))
        .sort((a, b) => a.distance - b.distance)[0];
      if (nearest && nearest.distance < 0.06) {
        chosen = nearest.feature;
        method = 'nearest';
      }
    }
    if (!chosen) {
      if (ALLOW_COUNTRY_FALLBACK.has(city.country)) {
        records[city.id] = {
          admin1: city.country, admin1_name: city.country, method: 'country-fallback', iso_a2: city.country,
        };
        continue;
      }
      throw new Error(`国外城市 ${city.id}（${city.name}/${city.country}）未匹配到一级行政区；请核对边界或显式加入允许回退清单`);
    }
    records[city.id] = {
      admin1: chosen.properties.iso_3166_2, admin1_name: chosen.properties.name_zh,
      method, iso_a2: city.country,
    };
  }
  const payload = { version: 1, generatedFrom: 'configured admin1 boundary', cities: records };
  writeFileSync(mapPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  const nearest = Object.values(records).filter((item) => item.method === 'nearest').length;
  console.log(`[geo] 归属表已刷新：${Object.keys(records).length} 城，最近邻补全 ${nearest} 城`);
}

function distanceToBoundary(point, feature) {
  let best = Infinity;
  const walk = (value) => {
    if (!Array.isArray(value)) return;
    if (typeof value[0] === 'number' && typeof value[1] === 'number') {
      best = Math.min(best, geoDistance(point, value));
    } else {
      for (const item of value) walk(item);
    }
  };
  walk(feature.geometry?.coordinates);
  return best;
}

async function buildIndex() {
  const cities = await readUpstreamCities();
  const aliases = parseAliases();
  if (cities.length !== 267) {
    throw new Error(`上游标准城市数变为 ${cities.length}（预期 267）；请先复核并补充归属表再构建`);
  }
  if (!existsSync(mapPath)) throw new Error('缺少 scripts/footprint-admin1-map.json');
  const mapping = readJson(mapPath).cities;
  const byId = new Map();
  for (const city of cities) {
    if (!Number.isFinite(city.lat) || !Number.isFinite(city.lon) || !city.country) {
      throw new Error(`城市 ${city.id} 缺少有效坐标或国家`);
    }
    if (Math.abs(city.lat) > 90 || Math.abs(city.lon) > 180) throw new Error(`城市 ${city.id} 坐标越界`);
    const admin = mapping[city.id];
    if (!admin?.admin1 || !admin?.admin1_name || admin.iso_a2 !== city.country) {
      throw new Error(`城市 ${city.id} 缺少匹配的一级行政区归属；请用 --refresh-admin1 刷新`);
    }
    byId.set(city.id, {
      id: city.id, name: city.name, country: city.country, region: city.region,
      lat: city.lat, lon: city.lon, admin1: admin.admin1, admin1_name: admin.admin1_name,
    });
  }
  const aliasesOut = [];
  for (const alias of aliases) {
    const base = byId.get(alias.baseId);
    if (!base) throw new Error(`别名 ${alias.id} 的基础城市不存在：${alias.baseId}`);
    aliasesOut.push({ ...base, id: alias.id, name: alias.name, base_id: alias.baseId });
  }
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify({ version: 1, cities: [...byId.values(), ...aliasesOut] })}\n`, 'utf8');
  const cn = [...byId.values()].filter((city) => city.country === 'CN').length;
  console.log(`[geo] 地理索引：${byId.size} 城（中国 ${cn}、国外 ${byId.size - cn}），别名 ${aliasesOut.length}，已写入 ${outputPath}`);
}

const refreshAt = process.argv.indexOf('--refresh-admin1');
if (refreshAt >= 0) {
  await refreshAdmin1(process.argv[refreshAt + 1]);
} else {
  await buildIndex();
}
