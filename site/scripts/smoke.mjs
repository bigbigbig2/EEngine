// Run against a built site. Uses a separate browser profile, never existing user tabs.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { chromium } from "playwright-core";
import AxeBuilder from "@axe-core/playwright";
import { launchChrome } from "../../tools/gpu-oracle/browser.mjs";

const origin = process.env.SITE_TEST_ORIGIN ?? "http://127.0.0.1:3000";
const output = resolve(import.meta.dirname, "../../.local/site-review");
await mkdir(output, { recursive: true });
const run = await launchChrome({
  chromium,
  executablePath: process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true,
  transport: "cdp"
});
const errors = [],
  routes = [],
  requests = [];
const result = { accepted: false, errors, routes, requests, engineRuntimeLaunched: false };
try {
  const page = run.page;
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => requests.push(request.url()));
  await page.addInitScript(() => {
    window.siteGPUCalls = 0;
    if (navigator.gpu) {
      const original = navigator.gpu.requestAdapter.bind(navigator.gpu);
      navigator.gpu.requestAdapter = (...args) => {
        window.siteGPUCalls++;
        return original(...args);
      };
    }
  });
  await page.goto(origin + "/");
  assert.equal(new URL(page.url()).pathname, "/zh-CN");
  for (const [route, width, height] of [
    ["/zh-CN", 1920, 1080],
    ["/zh-CN/examples", 1440, 1000],
    ["/en", 1440, 1000],
    ["/en/examples", 1440, 1000],
    ["/zh-CN", 390, 844],
    ["/zh-CN/examples", 390, 844],
    ["/en", 900, 1000],
    ["/zh-CN", 320, 812]
  ]) {
    await page.setViewportSize({ width, height });
    assert.equal((await page.goto(origin + route)).status(), 200);
    await page.locator("h1").waitFor();
    await page.evaluate(async () => {
      await document.fonts.ready;
      for (const image of document.images) image.loading = "eager";
      await Promise.all([...document.images].map((image) => image.decode()));
    });
    const facts = await page.evaluate(() => ({
      gpu: window.siteGPUCalls,
      canvases: document.querySelectorAll("canvas").length,
      overflow: document.documentElement.scrollWidth > innerWidth,
      locale: document.querySelector(".locale-root").lang,
      documentLocale: document.documentElement.lang,
      scrollbarWidth: getComputedStyle(document.documentElement).scrollbarWidth,
      scrollbarColor: getComputedStyle(document.documentElement).scrollbarColor,
      titleSize: parseFloat(getComputedStyle(document.querySelector("h1")).fontSize),
      bodySize: document.querySelector(".hero-description")
        ? parseFloat(getComputedStyle(document.querySelector(".hero-description")).fontSize)
        : null,
      heroOverlap: (() => {
        const copy = document.querySelector(".hero-copy")?.getBoundingClientRect();
        const media = document.querySelector(".hero-media")?.getBoundingClientRect();
        return copy && media
          ? copy.left < media.right &&
              copy.right > media.left &&
              copy.top < media.bottom &&
              copy.bottom > media.top
          : false;
      })(),
      chineseFontLoaded:
        document.documentElement.lang === "zh-CN"
          ? document.fonts.check('500 16px "Noto Sans SC Variable"', "围绕渲染")
          : null
    }));
    assert.equal(facts.gpu, 0);
    assert.equal(facts.canvases, 0);
    assert.equal(facts.overflow, false);
    assert.equal(facts.locale, route.split("/")[1]);
    assert.equal(facts.documentLocale, facts.locale);
    assert.equal(facts.scrollbarWidth, "thin");
    assert.notEqual(facts.scrollbarColor, "auto");
    assert.equal(facts.heroOverlap, false);
    assert(facts.titleSize >= 36 && facts.titleSize <= 66);
    if (facts.bodySize !== null) assert(facts.bodySize >= 14 && facts.bodySize <= 16);
    if (facts.chineseFontLoaded !== null) assert.equal(facts.chineseFontLoaded, true);
    const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
    const violations = audit.violations.map(({ id, impact, nodes }) => ({
      id,
      impact,
      targets: nodes.map((node) => node.target)
    }));
    routes.push({ route, width, ...facts, violations });
    assert.deepEqual(violations, [], `${route} at ${width}px`);
    await page.screenshot({
      path: join(output, `${route.replaceAll("/", "-").slice(1)}-${width}-final.png`),
      fullPage: true
    });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(origin + "/en/examples");
  await page.getByRole("searchbox").fill("roughness");
  assert.equal(await page.locator(".gallery-catalog .example-card").count(), 1);
  await page.getByRole("searchbox").fill("no-such-example");
  await page.locator(".empty-state").getByRole("button", { name: "Clear filters", exact: true }).click();
  await page.getByRole("button", { name: "Reflections", exact: true }).click();
  assert.equal(await page.locator(".gallery-catalog .example-card").count(), 3);
  await page.locator(".language-control").click();
  await page.waitForURL("**/zh-CN/examples");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin + "/en");
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page.locator("#mobile-navigation").getByRole("link", { name: "Examples", exact: true }).click();
  await page.waitForURL("**/en/examples");
  await page.goto(origin + "/en");
  const canvasCount = await page.locator(".vector-canvas .vc-stage svg").count();
  assert.equal(canvasCount, 6);
  const firstCanvas = page.locator(".vector-canvas").first();
  assert.equal((await firstCanvas.locator(".vc-zoom-readout").textContent())?.trim(), "100%");
  await firstCanvas.getByRole("button", { name: "Zoom in vector canvas", exact: true }).click();
  assert.equal((await firstCanvas.locator(".vc-zoom-readout").textContent())?.trim(), "125%");
  await firstCanvas.getByRole("button", { name: "Reset view", exact: true }).click();
  assert.equal((await firstCanvas.locator(".vc-zoom-readout").textContent())?.trim(), "100%");
  await firstCanvas.getByRole("button", { name: "Fullscreen canvas", exact: true }).click();
  assert(await page.getByRole("dialog").isVisible());
  await page.keyboard.press("Escape");
  assert.equal(await page.getByRole("dialog").count(), 0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).scrollBehavior), "auto");
  await page.evaluate(() => {
    document.activeElement?.blur();
    window.scrollTo(0, 0);
  });
  await page.keyboard.press("PageDown");
  await page.waitForFunction(() => window.scrollY > 0);
  await page.emulateMedia({ forcedColors: "active" });
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).scrollbarColor), "auto");
  await page.emulateMedia({ forcedColors: "none" });
  assert.equal((await page.goto(origin + "/de")).status(), 404);
  // Navigation must still work with JS off; optional diagrams/motion are progressive enhancements.
  const noScript = await run.context.newPage();
  const session = await run.context.newCDPSession(noScript);
  await session.send("Emulation.setScriptExecutionDisabled", { value: true });
  await noScript.goto(origin + "/en");
  assert(await noScript.locator("h1").isVisible());
  assert(await noScript.locator(".wordmark").first().isVisible());
  assert(await noScript.getByRole("link", { name: "Explore Live Worlds", exact: true }).isVisible());
  await noScript.close();
  assert.equal(errors.length, 0);
  assert(!requests.some((url) => url.includes(":5173") || /\.(glb|oepack|wasm)(\?|$)/.test(url)));
  result.accepted = true;
} finally {
  await writeFile(join(output, "site-smoke.json"), JSON.stringify(result, null, 2) + "\n");
  await run.close();
}
console.log(
  "Site browser smoke passed: locales, search, filters, pipeline, mobile, reduced motion, no-JS, WCAG AA smoke and zero GPU initialization."
);
