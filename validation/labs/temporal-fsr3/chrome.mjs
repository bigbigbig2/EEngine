/** Functional scene validation of the unified reconstruction. No FPS A/B benchmark.
 * Starts fresh Vite/Chrome instances; does not use the user's browser profile.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { createServer, loadConfigFromFile } from "../../../examples/node_modules/vite/dist/node/index.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const selectedScene = process.argv.find((arg) => arg.startsWith("--scene="))?.slice(8);
assert.ok(!selectedScene || ["dungeon", "living-room"].includes(selectedScene), "Unknown scene");
const output = resolve(root, ".local/validation/temporal-unification/scenes", selectedScene ?? ".");
await mkdir(output, { recursive: true });
const result = { passed: false, cases: [], errors: [] };
let server, chrome, activeName;
try {
  chrome = await launchChrome({ chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true,
    extraArgs: ["--enable-unsafe-webgpu", "--disable-backgrounding-occluded-windows", "--force-device-scale-factor=1"] });
  result.chrome = chrome.chromeVersion;
  const page = chrome.page;
  await page.setViewportSize({ width: 1280, height: 720 });
  page.on("pageerror", (e) => result.errors.push({ scene: activeName, type: "page", message: e.message }));
  page.on("console", (m) => { if (m.type() === "error") result.errors.push({ scene: activeName, type: "console", message: m.text() }); });
  page.on("response", (r) => { if (r.status() >= 400 && !r.url().endsWith("favicon.ico")) result.errors.push({ scene: activeName, type: "http", status: r.status(), url: r.url() }); });
  for (const [name, config, route] of [
    ["dungeon", "integrated/dungeon-warkarma-texture-compression/vite.config.ts", "/integrated/dungeon-warkarma-texture-compression/"],
    ["living-room", "modules/xegtao-living-room/vite.config.ts", "/modules/xegtao-living-room/"]
  ]) {
    if (selectedScene && selectedScene !== name) continue;
    activeName = name;
    const loaded = await loadConfigFromFile({ command: "serve", mode: "development" }, resolve(root, "examples", config));
    assert.ok(loaded);
    server = await createServer({ ...loaded.config, configFile: false,
      cacheDir: resolve(output, `vite-${name}`),
      server: { ...loaded.config.server, host: "127.0.0.1", port: 5193, strictPort: false, open: false, watch: null, hmr: false } });
    await server.listen();
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}${route}?devtools=0`, { waitUntil: "domcontentloaded" });
    const report = () => page.evaluate((n) => n === "dungeon" ? window.dungeonDemo?.report() : window.__aoRoom?.report(), name);
    const state = (r) => name === "dungeon" ? r.renderState : r;
    await page.waitForFunction((n) => {
      const r = n === "dungeon" ? window.dungeonDemo?.report() : window.__aoRoom?.report();
      if (!r) return false;
      if (r.failure) throw new Error(r.failure);
      return n === "dungeon" ? r.load?.fullGeometrySettled : r.ready;
    }, name, { timeout: 360000 });
    console.log(`${name}: full scene ready`);
    const settle = async (frames = 48) => {
      const before = state(await report()).frame;
      await page.waitForFunction(({ n, target }) => {
        const r = n === "dungeon" ? window.dungeonDemo.report() : window.__aoRoom.report();
        if (r.failure) throw new Error(r.failure);
        const s = n === "dungeon" ? r.renderState : r;
        return s.frame >= target && (n === "dungeon" ? r.load.fullGeometrySettled : r.ready);
      }, { n: name, target: before + frames }, { timeout: 180000 });
    };
    const observe = async (label, view) => {
      await settle();
      const r = await report(), s = state(r);
      assert.equal(s.temporal.reconstruction, "fsr3");
      assert.equal(s.temporal.temporalPolicy, name === "dungeon" && label === "upscale" ? "upscale" : "native");
      assert.equal(s.temporal.color.valid, true);
      const generation = s.temporal.fsr3Generation;
      const invalidations = s.temporal.color.invalidationCount;
      await settle(16);
      const next = state(await report());
      assert.equal(next.temporal.fsr3Generation, generation, "ordinary frames reallocated color history");
      assert.equal(next.temporal.color.invalidationCount, invalidations, "ordinary frames reset color history");
      const file = `${name}-${label}.png`;
      await page.locator("#viewport").screenshot({ path: resolve(output, file) });
      result.cases.push({ name, label, view, temporal: next.temporal, resolution: next.resolution, screenshot: file });
      console.log(`${name}/${label}: history stable`);
    };
    if (name === "dungeon") {
      await page.locator("#xegtao").check();
      await page.locator("#fsr3").check();
      await observe("native-aa", "none");
      await page.selectOption("#debug-view", "ambient-occlusion-temporal");
      await observe("ao-temporal", "ambient-occlusion-temporal");
      await page.selectOption("#debug-view", "ambient-occlusion");
      await settle(16);
      assert.equal(state(await report()).jitter, false);
      await page.locator("#viewport").screenshot({ path: resolve(output, "dungeon-ao-single-frame.png") });
      await page.selectOption("#debug-view", "none");
      await page.locator("#fsr3").uncheck();
      await settle(8);
      assert.equal(state(await report()).temporal.temporalPolicy, "bypass");
      await page.locator("#fsr3").check();
      await settle(16);
      assert.equal(state(await report()).jitter, true, "re-enabling FSR3 left jitter disabled");
      await page.locator("#render-scale").evaluate((e) => {
        e.value = "0.75";
        e.dispatchEvent(new Event("input", { bubbles: true }));
        e.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await observe("upscale", "none");
      await page.locator("#render-scale").evaluate((e) => {
        e.value = "1";
        e.dispatchEvent(new Event("input", { bubbles: true }));
        e.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await page.setViewportSize({ width: 1001, height: 703 });
      await observe("odd-native-aa", "none");
      await page.evaluate(() => window.dungeonDemo.release());
    } else {
      await page.locator("#temporal").check();
      await observe("native-aa", "clay");
      await page.selectOption("#view", "ambient-occlusion-temporal");
      await observe("ao-temporal", "ambient-occlusion-temporal");
      // Exercise the real controller and motion producer, not a synthetic
      // history reset. Capture while moving, then verify history after stopping.
      const beforeMove = await report();
      await page.locator("#viewport").click({ position: { x: 300, y: 300 } });
      await page.keyboard.down("Control");
      await page.keyboard.down("w");
      await settle(8);
      await page.locator("#viewport").screenshot({ path: resolve(output, "living-room-ao-moving.png") });
      await page.keyboard.up("w");
      await page.keyboard.up("Control");
      const afterMove = await report();
      assert.notDeepEqual(afterMove.camera.position, beforeMove.camera.position, "controller did not move camera");
      assert.equal(afterMove.temporal.color.invalidationCount, beforeMove.temporal.color.invalidationCount,
        "ordinary camera motion reset color history");
      await observe("ao-after-motion", "ambient-occlusion-temporal");
      await page.locator("#reset-camera").click();
      await page.selectOption("#view", "ambient-occlusion");
      await settle(8);
      await page.locator("#viewport").screenshot({ path: resolve(output, "living-room-ao-single-frame.png") });
      await page.evaluate(() => window.__aoRoom.dispose());
      const disposed = await report();
      assert.equal(disposed.disposed, true);
      assert.deepEqual(disposed.gpuErrors, []);
    }
    await page.goto("about:blank");
    await server.close(); server = null;
    await page.setViewportSize({ width: 1280, height: 720 });
  }
  assert.deepEqual(result.errors, []);
  result.passed = true;
} catch (e) {
  result.failure = { name: e.name, message: e.message, stack: e.stack };
  if (chrome) {
    await chrome.page.screenshot({ path: resolve(output, "failure.png") }).catch(() => {});
  }
  process.exitCode = 1;
} finally {
  await writeFile(resolve(output, "report.json"), JSON.stringify(result, null, 2));
  if (chrome) await chrome.close();
  if (server) await server.close();
  console.log(JSON.stringify({ passed: result.passed, cases: result.cases.length, errors: result.errors, failure: result.failure, output }));
}
