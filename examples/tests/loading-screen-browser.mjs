import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome } from "../../tools/gpu-oracle/browser.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(new URL("../../validation/package.json", import.meta.url));
const { chromium } = require("playwright-core");
const output = resolve(root, ".local/loading-screen");
await mkdir(output, { recursive: true });
const session = await launchChrome({
  chromium,
  executablePath: process.env.EENGINE_CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true
});
const base = process.env.EENGINE_EXAMPLES_URL ?? "http://127.0.0.1:5199";
const results = [];
async function check(name, run) {
  const page = await session.context.newPage();
  const result = { name, errors: [] };
  results.push(result);
  page.on("pageerror", (error) => result.errors.push(error.message));
  try {
    await run(page, result);
    assert.deepEqual(result.errors, []);
    result.status = "passed";
  } catch (error) {
    result.status = "failed";
    result.failure = error.stack;
    await page.screenshot({ path: resolve(output, `${name}-failure.png`) });
  } finally {
    await page.close();
    await writeFile(resolve(output, "browser.json"), JSON.stringify(results, null, 2));
    console.log(name, result.status, result.failure ?? "");
  }
}
try {
  await check("cooked-loader", async (page, result) => {
    let unblock;
    const gate = new Promise((resolve) => {
      unblock = resolve;
    });
    await page.route("**/assets/cooked/release.json", async (route) => {
      await gate;
      await route.continue();
    });
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto(`${base}/modules/sky-atmosphere/index.html?devtools=0`);
    await page.waitForSelector('.engine-loading-screen[data-stage="assets"]');
    await page.screenshot({ path: resolve(output, "startup.png") });
    assert.equal(await page.locator(".els-header, .els-scene, .els-brand").count(), 0);
    const rect = await page.locator(".engine-loading-screen").boundingBox();
    assert.deepEqual(rect, { x: 0, y: 0, width: 1920, height: 1080 });
    const progress = Number(await page.locator(".els-track").getAttribute("aria-valuenow"));
    assert.ok(progress >= 0 && progress < 100);
    assert.ok((await page.locator(".els-center").boundingBox()).width >= 670);
    assert.equal(await page.locator(".els-stage").count(), 7);
    await page.setViewportSize({ width: 600, height: 800 });
    await page.screenshot({ path: resolve(output, "startup-narrow.png") });
    await page.setViewportSize({ width: 1280, height: 720 });
    unblock();
    await page.waitForFunction(
      () => document.querySelector(".engine-loading-screen")?.getAttribute("data-mode") === "refinement",
      undefined,
      { timeout: 180000 }
    );
    result.report = await page.evaluate(() => window.skyModuleDemo.report());
    assert.ok(result.report.startup.renderedFrameCount > 0);
    assert.ok(
      result.report.rendererInitialization.firstCompletedAtMs !== null,
      "reveal waits for GPU completion, not submission count"
    );
    assert.equal(await page.locator(".els-track").getAttribute("aria-valuenow"), "100");
    await page.screenshot({ path: resolve(output, "revealed.png") });
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
    assert.equal(await page.locator(".engine-loading-screen").count(), 0);
  });
  await check("procedural-loader", async (page) => {
    await page.goto(`${base}/modules/hello-cube/index.html?devtools=0`);
    await page.waitForFunction(
      () => document.querySelector(".engine-loading-screen")?.getAttribute("data-mode") === "refinement",
      undefined,
      { timeout: 120000 }
    );
    assert.equal(await page.locator(".els-stage").nth(1).getAttribute("data-state"), "skipped");
  });
  await check("hdr-fast-startup", async (page, result) => {
    await page.goto(`${base}/modules/hello-hdr-gltf/index.html?devtools=0`);
    await page.waitForFunction(
      () => document.querySelector(".engine-loading-screen")?.getAttribute("data-mode") === "refinement",
      undefined,
      { timeout: 120000 }
    );
    result.timing = await page.evaluate(() => {
      const evidence = JSON.parse(document.querySelector("#viewport").dataset.initialization);
      return { observedAtMs: performance.now(), ...evidence.renderer };
    });
    assert.ok(result.timing.firstCompletedAtMs !== null);
    assert.ok(
      result.timing.observedAtMs - result.timing.firstCompletedAtMs < 2000,
      "loader must leave promptly after first completion, independent of view-settled"
    );
    assert.equal(await page.locator(".engine-loading-screen").isVisible(), false);
  });
  await check("failure-loader", async (page) => {
    await page.route("**/assets/cooked/release.json", (route) =>
      route.fulfill({ status: 404, body: "missing fixture" })
    );
    await page.goto(`${base}/modules/sky-atmosphere/index.html?devtools=0`);
    await page.waitForSelector('.engine-loading-screen[data-mode="failed"]');
    assert.ok((await page.locator(".els-detail").textContent()).length);
    await page.getByRole("button", { name: "重新加载示例", exact: true }).waitFor();
    await page.screenshot({ path: resolve(output, "failure.png") });
  });
  await check("file-selection", async (page) => {
    await page.goto(`${base}/modules/forest/index.html?devtools=0`);
    await page.getByRole("button", { name: "选择 GLB 模型", exact: true }).waitFor();
    assert.equal(await page.locator(".els-clock").textContent(), "等待输入");
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "选择 GLB 模型", exact: true }).click();
    await chooser;
  });
} finally {
  await session.close();
}
if (results.some((result) => result.status !== "passed")) process.exitCode = 1;
