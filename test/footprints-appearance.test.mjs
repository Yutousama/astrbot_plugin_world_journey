import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FOOTPRINT_MARKER_MIN_ZOOM, FOOTPRINTS_MAP_PALETTE,
} from "../plugin/astrbot_plugin_world_journey/pages/config-center/footprints-map.js";
import { GLOBE_PALETTE } from "../plugin/astrbot_plugin_world_journey/pages/config-center/footprints-globe.js";

function hexToRgb(hex) {
  const value = Number.parseInt(hex.slice(1), 16);
  return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255 };
}

function parseRgba(value) {
  const match = /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)$/.exec(value);
  assert.ok(match, `不是 rgba 颜色：${value}`);
  return { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a: Number(match[4]) };
}

function fillAlphas(expression) {
  assert.equal(expression[0], "interpolate");
  return expression.slice(4).filter((_, index) => index % 2 === 0);
}

test("浅色主题的已到访区域改为浅蓝半透明，深色主题保留浅绿半透明", () => {
  for (const theme of ["light", "dark"]) {
    const palette = FOOTPRINTS_MAP_PALETTE[theme];
    for (const key of ["visitedFill", "adminFill"]) {
      const rgb = hexToRgb(palette[key]);
      if (theme === "light") {
        assert.ok(rgb.b > rgb.g && rgb.b > rgb.r, `浅色 ${key} 应改为蓝色，避免与绿色底图混在一起`);
        assert.ok(rgb.b >= 220 && rgb.r >= 110, `浅色 ${key} 应是浅蓝而不是深蓝`);
      } else {
        assert.ok(rgb.g > rgb.r && rgb.g > rgb.b, `深色 ${key} 应继续偏绿`);
        assert.ok(rgb.g >= 200 && rgb.r >= 110, `深色 ${key} 应是浅绿而不是深绿`);
      }
    }
    for (const key of ["visitedLine", "adminLine"]) {
      const rgb = hexToRgb(palette[key]);
      if (theme === "light") assert.ok(rgb.b > rgb.g && rgb.g > rgb.r, `浅色 ${key} 的描边应为蓝色系`);
      else assert.ok(rgb.g > rgb.r && rgb.g > rgb.b, `深色 ${key} 的描边应与绿色填充协调`);
    }
    for (const key of ["countryFillOpacity", "adminFillOpacity"]) {
      const alphas = fillAlphas(palette[key]);
      assert.ok(Math.max(...alphas) >= 0.25 && Math.max(...alphas) <= 0.5, `${theme} ${key} 应透明但看得清`);
      assert.ok(alphas.at(-1) < Math.max(...alphas), `${theme} ${key} 应随缩放淡出，避免遮住更细一级的足迹`);
    }
  }
  assert.notEqual(FOOTPRINTS_MAP_PALETTE.light.visitedFill, FOOTPRINTS_MAP_PALETTE.dark.visitedFill);
  assert.notEqual(FOOTPRINTS_MAP_PALETTE.light.adminFill, FOOTPRINTS_MAP_PALETTE.dark.adminFill);
});

test("本地 3D 地球浅色用浅蓝半透明，深色用浅绿半透明", () => {
  for (const theme of ["light", "dark"]) {
    const palette = GLOBE_PALETTE[theme];
    const visited = parseRgba(palette.visited);
    if (theme === "light") assert.ok(visited.b > visited.g && visited.g > visited.r, "浅色点亮填充应改为浅蓝");
    else assert.ok(visited.g > visited.r && visited.g > visited.b, "深色点亮填充应继续偏绿");
    assert.ok(visited.a >= 0.35 && visited.a <= 0.6, `${theme} 点亮填充应半透明但看得清`);
    const outline = hexToRgb(palette.visitedLine);
    if (theme === "light") assert.ok(outline.b > outline.g && outline.g > outline.r, "浅色点亮描边应为蓝色系");
    else assert.ok(outline.g > outline.r && outline.g > outline.b, "深色点亮描边应为绿色系");
  }
  assert.notEqual(GLOBE_PALETTE.light.visited, GLOBE_PALETTE.dark.visited);
});

test("本地 3D 地球的省州边界与已到访高亮同样遵循浅蓝 / 浅绿主题层级", () => {
  for (const theme of ["light", "dark"]) {
    const palette = GLOBE_PALETTE[theme];
    const fill = parseRgba(palette.adminVisited);
    if (theme === "light") assert.ok(fill.b > fill.g && fill.g > fill.r, "浅色省州高亮应为浅蓝");
    else assert.ok(fill.g > fill.b && fill.b > fill.r, "深色省州高亮应为浅绿");
    assert.ok(fill.a >= 0.4 && fill.a <= 0.7, `${theme} 省州高亮应半透明且能和国家填色区分`);
    assert.notEqual(palette.adminVisited, palette.visited, "省州高亮应比国家填色更亮一层");
    const outline = hexToRgb(palette.adminVisitedLine);
    if (theme === "light") assert.ok(outline.b > outline.g && outline.g > outline.r, "浅色省州高亮描边应为蓝色系");
    else assert.ok(outline.g > outline.b && outline.b > outline.r, "深色省州高亮描边应为绿色系");
    const boundary = parseRgba(palette.adminLine);
    assert.ok(boundary.a > 0 && boundary.a < 0.5, "静态省界应更细更浅、保持半透明");
    assert.ok(boundary.a < parseRgba(palette.visited).a, "静态省界不能比点亮填充更抢眼");
  }
  assert.notEqual(GLOBE_PALETTE.light.adminLine, GLOBE_PALETTE.dark.adminLine);
  assert.notEqual(GLOBE_PALETTE.light.adminVisited, GLOBE_PALETTE.dark.adminVisited);
});

test("瓦片地图从省级视图开始显示到访城市的定位点（纯色圆点，不再叠旅拍数）", () => {
  assert.equal(FOOTPRINT_MARKER_MIN_ZOOM, 3);
  assert.ok(FOOTPRINT_MARKER_MIN_ZOOM >= 3 && FOOTPRINT_MARKER_MIN_ZOOM < 6);
  const base = join(process.cwd(), "plugin/astrbot_plugin_world_journey/pages/config-center");
  const mapSource = readFileSync(join(base, "footprints-map.js"), "utf8");
  const style = readFileSync(join(base, "style.css"), "utf8");
  assert.doesNotMatch(mapSource, /has-no-photo|button\.append\(count\)/, "瓦片地图标记不再按旅拍数量换样式或叠数字");
  assert.match(style, /\.fp-map-marker\s*\{[^}]*background:\s*var\(--fp-visited\)/,
    "普通到访城市圆点应使用「去过」同一颜色，不再单列「到访城市」图例");
  assert.match(style, /\.fp-map-marker\.is-home\s*\{[^}]*background:\s*var\(--fp-home\)/);
  assert.match(style, /\.fp-map-marker\.is-current\s*\{[^}]*background:\s*var\(--fp-current\)/);
  assert.match(style, /\.fp-map-marker\s*\{[^}]*width:\s*7px;\s*height:\s*7px;/,
    "瓦片地图圆点直径应为原来的约一半（7px，含边框）");
  assert.match(style, /\.fp-map-marker\s*\{[^}]*border:\s*1px solid var\(--fp-visited-line\)/,
    "瓦片地图圆点边框应从 2px 缩小到 1px");
});

function stageVariables(selector) {
  const css = readFileSync(join(process.cwd(),
    "plugin/astrbot_plugin_world_journey/pages/config-center/style.css"), "utf8");
  const start = css.indexOf(selector);
  assert.ok(start >= 0, `缺少样式块：${selector}`);
  const open = css.indexOf("{", start);
  const close = css.indexOf("}", open);
  const block = css.slice(open + 1, close);
  const vars = {};
  for (const match of block.matchAll(/--(fp-[\w-]+)\s*:\s*([^;]+);/g)) vars[match[1]] = match[2].trim();
  return vars;
}

function sameColor(left, right) {
  return String(left).replace(/\s+/g, "").toLowerCase() === String(right).replace(/\s+/g, "").toLowerCase();
}

test("左下角图例颜色与实际地图的当前 / 出发地 / 路线颜色一致（浅色与深色）", () => {
  for (const theme of ["light", "dark"]) {
    const vars = stageVariables(theme === "dark"
      ? '[data-theme="dark"] .footprints-stage {'
      : ".footprints-stage {");
    const tile = FOOTPRINTS_MAP_PALETTE[theme];
    const globe = GLOBE_PALETTE[theme];
    // 「去过」改用奶白色，和浅蓝 / 浅绿的点亮区域、橙色当前点、青蓝色出发地都能区分。
    assert.ok(sameColor(vars["fp-visited"], theme === "light" ? "#fff7ee" : "#fff3e5"),
      `${theme} 图例「去过」应为奶白色（深色主题用稍暖的奶白变体）`);
    assert.notEqual(vars["fp-visited"], theme === "light" ? "#a3d7ee" : "#72b38f",
      "「去过」不应再取与点亮区域过于接近的浅蓝 / 浅绿");
    const tileVars = stageVariables(theme === "dark"
      ? '[data-theme="dark"] .footprints-stage[data-map-mode="tile"] {'
      : '.footprints-stage[data-map-mode="tile"] {');
    if (theme === "light") {
      assert.equal(tileVars["fp-visited"], undefined, "浅色瓦片地图的「去过」圆点与图例共用同一种奶白色");
      assert.ok(sameColor(tileVars["fp-visited-line"], tile.visitedLine), "浅色瓦片圆点描边应与实际边线同色系");
    } else {
      assert.equal(tileVars["fp-visited"], "#eadbc7", "深色瓦片地图的奶白圆点应压低亮度，避免刺眼");
      assert.equal(tileVars["fp-visited-line"], "#7fa991", "深色瓦片地图的圆点描边应使用柔和薄荷色");
      assert.equal(tileVars["fp-home"], "#62b8cc", "深色瓦片地图的出发地 / 光环应使用柔和青蓝");
    }
    assert.ok(sameColor(vars["fp-current"], tile.route), `${theme} 图例「当前」应使用路线 / 当前站点的橙色`);
    assert.ok(sameColor(vars["fp-current"], globe.route), `${theme} 3D 地球的当前站点和路线也应与图例一致`);
    assert.ok(sameColor(vars["fp-home"], tile.home), `${theme} 图例「出发地」应使用实际 home 色`);
    assert.ok(sameColor(vars["fp-home"], globe.selected), `${theme} 3D 地球的出发地也应与图例一致`);
    // 普通到访城市圆点与「去过」图例共用奶白色；不再单列「到访城市」，避免图例重复。
    assert.ok(sameColor(vars["fp-visited"], globe.city), `${theme} 3D 地球的普通到访城市圆点应与「去过」同色`);
    assert.ok(sameColor(vars["fp-visited-line"], globe.visitedLine), `${theme} 圆点描边应与实际边线同色系`);
    assert.ok(sameColor(vars["fp-dash"], globe.dash), `${theme} 图例「南海断续线」应使用实际虚线颜色`);
    assert.notEqual(vars["fp-current"], vars["fp-home"], "当前与出发地不能共用同一颜色");
  }
  const html = readFileSync(join(process.cwd(),
    "plugin/astrbot_plugin_world_journey/pages/config-center/index.html"), "utf8");
  assert.doesNotMatch(html, /fp-swatch-city|到访城市/, "普通到访城市与「去过」合并后不应再保留重复的图例项");
  assert.match(html, /data-legend-item="dash"/, "南海断续线图例应可随地图模式切换显隐");
  const style = readFileSync(join(process.cwd(),
    "plugin/astrbot_plugin_world_journey/pages/config-center/style.css"), "utf8");
  assert.match(style, /\[data-map-mode="tile"\]\s*\[data-legend-item="dash"\]\s*\{\s*display:\s*none;/,
    "瓦片地图不画南海断续线时应隐藏该图例");
});
