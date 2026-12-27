/**
 * 浏览器验收用的本地页面与假 AstrBot 桥接。只服务仓库里的静态页面和
 * 合成足迹数据；不连接真实插件数据，也不需要真实地图地址。
 */
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const configCenter = join(root, "plugin", "astrbot_plugin_world_journey", "pages", "config-center");
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".png": "image/png",
  ".jpg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml", ".geojson": "application/geo+json",
};

const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgQIAH0kxfAAAAABJRU5ErkJggg==";

function cityIndex() {
  const data = JSON.parse(readFileSync(join(configCenter, "geo", "city_geo.json"), "utf8"));
  return new Map(data.cities.map((city) => [city.id, city]));
}

function fixturePayload({ mode = "globe", dark = false } = {}) {
  const index = cityIndex();
  const cityIds = ["xian", "lanzhou", "dunhuang", "tokyo", "paris"];
  // 末尾回到西安：时间线保留重访，但地图定位点仍按城市去重。
  const route = [...cityIds, "xian"];
  const visitDates = ["2026-12-20", "2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24", "2026-12-25"];
  const names = ["西安", "兰州", "敦煌", "东京", "巴黎"];
  const photoIds = ["a.png", "b.png", "c.png", "d.png", "e.png", "f.png"];
  const photos = photoIds.map((id, i) => ({
    id, title: `路上的光 ${i + 1}`, city_id: cityIds[i % cityIds.length], city: names[i % names.length],
    date: `2026-12-${String(20 + i).padStart(2, "0")}`, spot: "街角", at: "", prompt: "旅行途中看见的风景",
  }));
  const cities = cityIds.map((id, i) => {
    const city = index.get(id);
    const ids = photoIds.filter((_, photoIndex) => photoIndex % cityIds.length === i);
    return {
      ...city, is_home: i === 0, is_here: id === route.at(-1), visit_order: i,
      visit_count: id === "xian" ? 2 : 1, photo_count: ids.length, photo_ids: ids,
      diary_count: i === 0 ? 2 : 1, last_date: id === "xian" ? "2026-12-25" : `2026-12-${20 + i}`,
    };
  });
  const visits = route.map((id, i) => {
    const summary = cities.find((city) => city.id === id);
    const firstVisit = i < cityIds.length;
    const ids = firstVisit ? [...summary.photo_ids] : [];
    return {
      ...summary, visit_id: `${id}:${i}`, city_id: id, visit_order: i, visit_date: visitDates[i],
      is_revisit: i >= cityIds.length, is_here: id === route.at(-1), is_home: i === 0,
      at: `${visitDates[i]}T08:00:00.000Z`, sources: ["arrive"],
      photo_ids: ids, photo_count: ids.length, diary_count: ids.length ? summary.diary_count : 0,
      last_date: ids.length ? visitDates[i] : "",
    };
  });
  const countries = [];
  const admin1 = [];
  for (const city of cities) {
    if (!countries.includes(city.country)) countries.push(city.country);
    if (!admin1.includes(city.admin1)) admin1.push(city.admin1);
  }
  return {
    baseline: {
      footprints: {
        home_id: route[0], here_id: route.at(-1), route, visited_countries: countries, visited_admin1: admin1, cities, visits,
        unmapped_photo_ids: [], unmapped_city_ids: [], map: { base_url: "", offline: false },
        stats: {
          countries: countries.length, admin1: admin1.length, cities: cities.length, visits: visits.length,
          photos: photos.length,
        },
        warnings: [],
      },
      photos: { photos, total: photos.length },
    },
    labels: { route, names, photoIds },
  };
}

export function pageHtml(dark = false) {
  const html = readFileSync(join(configCenter, "index.html"), "utf8");
  const context = JSON.stringify({ isDark: dark, displayName: "足迹验收", pageTitle: "足迹验收" });
  const bridge = `<script>
    window.__wjContext = ${context};
    window.AstrBotPluginView = {
      getContext: () => window.__wjContext,
      ready: async () => window.__wjContext,
      onContext: (cb) => { window.__wjContextListener = cb; },
      apiGet: async (path, query) => {
        const url = new URL('/api/' + String(path).replace(/^\\/+/, ''), location.origin);
        for (const [key, value] of Object.entries(query || {})) url.searchParams.set(key, String(value));
        const response = await fetch(url);
        if (!response.ok) throw new Error((await response.text()) || ('HTTP ' + response.status));
        return response.json();
      },
    };
  </script>`;
  return html.replace('<script type="module" src="./app.js"></script>', `${bridge}\n<script type="module" src="./app.js"></script>`);
}

export async function startHarness({ dark = false, mapBase = "", offline = false, mapMode = "globe" } = {}) {
  const fixture = fixturePayload({ mode: mapMode, dark });
  let context = { isDark: dark, displayName: "足迹验收", pageTitle: "足迹验收" };
  const server = createServer((request, response) => {
    try {
      const url = new URL(request.url, "http://127.0.0.1");
      if (url.pathname === "/favicon.ico") {
        response.writeHead(204);
        response.end();
        return;
      }
      if (url.pathname === "/" || url.pathname === "/pages/config-center/index.html") {
        response.writeHead(200, { "content-type": MIME[".html"] });
        response.end(pageHtml(dark));
        return;
      }
      if (url.pathname.startsWith("/api/")) {
        const path = decodeURIComponent(url.pathname.slice("/api/".length));
        if (path === "branding") return json(response, { logo_data_url: "" });
        if (path === "diary") return json(response, { entries: [
          { date: "2026-12-20", city: "西安", body: "城墙下吃泡馍。" },
          { date: "2026-12-24", city: "西安", body: "又回来听了一次钟楼。" },
        ], total: 2 });
        if (path === "photos") {
          const data = JSON.parse(JSON.stringify(fixture.baseline));
          data.footprints.map.base_url = mapBase;
          data.footprints.map.offline = offline;
          return json(response, data.photos);
        }
        if (path === "footprints") {
          const data = JSON.parse(JSON.stringify(fixture.baseline.footprints));
          data.map.base_url = mapBase;
          data.map.offline = offline;
          if (offline) data.warnings = [];
          return json(response, data);
        }
        if (path.startsWith("photos/")) return json(response, { id: path.slice(7), variant: "thumb", data_url: tinyPng, width: 1, height: 1 });
        response.writeHead(404, { "content-type": "text/plain" });
        response.end("未找到测试数据");
        return;
      }
      if (url.pathname.startsWith("/pages/config-center/")) {
        const relative = url.pathname.slice("/pages/config-center/".length);
        const safe = normalize(relative).replace(/^([/\\])+/, "");
        const file = join(configCenter, safe);
        if (!file.startsWith(configCenter) || !existsSync(file) || !statSync(file).isFile()) {
          response.writeHead(404); response.end("not found"); return;
        }
        response.writeHead(200, { "content-type": MIME[extname(file).toLowerCase()] || "application/octet-stream" });
        response.end(readFileSync(file));
        return;
      }
      response.writeHead(404); response.end("not found");
    } catch (error) {
      response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      response.end(String(error?.stack || error));
    }
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}/pages/config-center/index.html`,
    fixture,
    setTheme(isDark) {
      context = { ...context, isDark: Boolean(isDark) };
      return context;
    },
    setContext(isDark) {
      context = { ...context, isDark: Boolean(isDark) };
      this.page?.evaluate((value) => {
        window.__wjContext = value;
        window.__wjContextListener?.(value);
      }, context);
    },
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
  };
}

function json(response, value) {
  response.writeHead(200, { "content-type": MIME[".json"], "cache-control": "no-store" });
  response.end(JSON.stringify(value));
}
