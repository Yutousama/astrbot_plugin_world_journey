import { chromium } from "playwright-core";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import { startHarness } from "./footprints-harness.mjs";

const mapBase = process.env.WJ_MAP_BASE || "";
const harness = await startHarness({ mapBase });
const browserPath = process.env.WJ_BROWSER_PATH || [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/chromium", "/usr/bin/google-chrome",
].find((candidate) => existsSync(candidate));
if (!browserPath) throw new Error("找不到可用的 Chromium；可用 WJ_BROWSER_PATH 指定");
const browser = await chromium.launch({
  executablePath: browserPath,
  headless: true,
  args: ["--enable-unsafe-swiftshader", "--use-gl=angle", "--use-angle=swiftshader"],
});
const page = await browser.newPage({ viewport: { width: 1320, height: 980 } });
const errors = [];
page.on("pageerror", (error) => { errors.push(String(error)); console.error("PAGEERROR", error); });
page.on("console", (message) => { if (message.type() === "error") console.error("CONSOLE", message.text()); });
try {
  await page.goto(harness.url, { waitUntil: "domcontentloaded" });
  await page.click("#tab-footprints");
  await page.waitForFunction(() => document.querySelector("#footprints-drawer")?.textContent.includes("西安"), null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector("#footprints-loading")?.hidden, null, { timeout: 30000 });
  await page.waitForTimeout(1600);
  console.log("mode", mapBase && await page.locator("#footprints-map").isVisible() ? "tile" : "globe");
  assert.equal(await page.locator("#footprints-stage").getAttribute("data-map-mode"), mapBase ? "tile" : "globe");
  assert.equal(await page.locator(".fp-swatch-city").count(), 0, "「去过」与普通到访城市同色后不应再有单独的到访城市图例");
  if (!mapBase) {
    await page.waitForFunction(() => performance.getEntriesByType("resource")
      .some((entry) => entry.name.includes("world-admin1.topo.json")), null, { timeout: 15000 });
    console.log("admin1AssetLoaded", true);
    assert.match(await page.locator("#footprints-view-status").textContent(), /国家与省州/);
    assert.equal(await page.locator('[data-legend-item="dash"]').isVisible(), true, "本地地球应显示南海断续线图例");
  }
  console.log("canvasVisible", await page.locator("#footprints-globe").isVisible());
  console.log("mapVisible", await page.locator("#footprints-map").isVisible());
  console.log("notice", await page.locator("#footprints-notice-text").textContent());
  console.log("summary", await page.locator("#footprints-summary").textContent());
  console.log("stats", await page.locator("#footprints-stats").textContent());
  console.log("drawer", (await page.locator("#footprints-drawer").textContent()).slice(0, 130));
  assert.match(await page.locator("#footprints-summary").textContent(), /6 站.*5 座城市/);
  assert.match(await page.locator("#footprints-stats").textContent(), /6 站/);
  assert.equal(await page.locator(".fp-city-row").filter({ hasText: "西安" }).count(), 2, "总览应保留重访西安的两站");
  await page.screenshot({ path: join(tmpdir(), mapBase ? "wj-footprints-tile.png" : "wj-footprints-globe.png"), fullPage: true });
  if (mapBase) {
    const visibleAtWorld = await page.locator(".fp-map-marker:not(.is-zoomed-out)").count();
    console.log("visibleMarkersAtWorld", visibleAtWorld);
    assert.equal(visibleAtWorld, 0, "全球视图只应点亮国家，不显示城市定位点");
    assert.equal(await page.locator('[data-legend-item="dash"]').isVisible(), false, "瓦片地图不画南海断续线时应隐藏该图例");
    await page.locator(".fp-country-heading").filter({ hasText: "中国" }).first().click();
    await page.waitForFunction(() => document.querySelectorAll(".fp-map-marker:not(.is-zoomed-out)").length >= 3, null, { timeout: 5000 });
    const visibleAtProvince = await page.locator(".fp-map-marker:not(.is-zoomed-out)").count();
    console.log("visibleMarkersAtProvince", visibleAtProvince);
    assert.ok(visibleAtProvince >= 3, "省级视图应显示中国的三座到访城市定位点");
    assert.equal(await page.locator(".fp-map-marker").first().textContent(), "", "瓦片地图的城市标记应是不带旅拍数字的纯色圆点");
    assert.equal(await page.locator(".fp-map-marker span").count(), 0);
    const ordinary = page.locator(".fp-map-marker:not(.is-home):not(.is-current)").first();
    assert.equal(await ordinary.evaluate((node) => getComputedStyle(node).backgroundColor),
      await page.locator(".fp-swatch-visited").evaluate((node) => getComputedStyle(node).backgroundColor),
      "普通到访城市圆点应与「去过」图例同色");
    const currentMarker = page.locator(".fp-map-marker.is-current");
    assert.equal(await currentMarker.count(), 1, "未播放时所在地应标为当前圆点");
    assert.equal(await currentMarker.getAttribute("data-city-id"), "xian");
    assert.equal(await currentMarker.evaluate((node) => getComputedStyle(node).backgroundColor),
      await page.locator(".fp-swatch-current").evaluate((node) => getComputedStyle(node).backgroundColor),
      "未播放时的当前圆点应与「当前」图例同为橙色");
    assert.match(await page.locator("#footprints-view-status").textContent(), /省 \/ 州视图/);
  }
  await page.locator('[data-fp-action="city"]').filter({ hasText: "西安" }).first().click();
  await page.waitForTimeout(500);
  if (mapBase) {
    console.log("visibleMarkers", await page.locator(".fp-map-marker:not(.is-zoomed-out)").count());
    await page.screenshot({ path: join(tmpdir(), "wj-footprints-tile-city.png"), fullPage: true });
  }
  console.log("city", (await page.locator("#footprints-drawer").textContent()).slice(0, 150));
  console.log("photos", await page.locator(".fp-photo-thumb").count());
  assert.equal(await page.locator(".fp-photo-thumb").count(), 2, "城市详情应只显示该城市的旅拍");
  await page.locator(".fp-photo-thumb").first().click();
  await page.waitForFunction(() => !document.querySelector("#lightbox").hidden);
  console.log("lightbox", await page.locator("#lightbox-counter").textContent());
  assert.equal(await page.locator("#lightbox-counter").textContent(), "第 1 / 2 张");
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(() => document.querySelector("#lightbox-counter")?.textContent.includes("2 / 2"));
  await page.locator("#lightbox-close").click();
  await page.locator("#footprints-play-btn").click();
  await page.waitForTimeout(1800);
  console.log("playing", await page.locator("#footprints-play-status").textContent(), await page.locator("#footprints-progress-label").textContent());
  await page.locator("#footprints-play-btn").click();
  console.log("paused", await page.locator("#footprints-play-status").textContent());
  await page.locator('#footprints-speed button[data-speed="fast"]').click();
  await page.locator("#footprints-play-btn").click();
  await page.waitForTimeout(5000);
  console.log("after5s", await page.locator("#footprints-progress-label").textContent(), await page.locator("#footprints-progress").evaluate((node) => `${node.value}/${node.max}`));
  await page.waitForFunction(() => document.querySelector("#footprints-play-status")?.textContent.includes("完成"), null, { timeout: Number(process.env.WJ_FINISH_TIMEOUT || 45000) });
  console.log("done", await page.locator("#footprints-progress-label").textContent());
  assert.match(await page.locator("#footprints-progress-label").textContent(), /已走完 6 站/);
  await page.evaluate(() => {
    const next = { ...window.__wjContext, isDark: true };
    window.__wjContext = next;
    window.__wjContextListener?.(next);
  });
  await page.waitForTimeout(mapBase ? 1500 : 300);
  console.log("theme", await page.evaluate(() => document.documentElement.dataset.theme));
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
  if (mapBase) {
    console.log("afterTheme", await page.locator("#footprints-map").isVisible(), await page.locator("#footprints-notice-text").textContent());
    await page.screenshot({ path: join(tmpdir(), "wj-footprints-tile-dark.png"), fullPage: true });
  }
  await page.locator("#tab-diary").click();
  await page.waitForTimeout(200);
  console.log("diaryVisible", await page.locator("#pane-diary").isVisible());
  assert.equal(await page.locator("#pane-diary").isVisible(), true);
  if (errors.length) throw new Error(errors.join("\n"));
} finally {
  await browser.close();
  await harness.close();
}
