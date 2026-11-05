import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const root = resolve(import.meta.dirname, "../../..");
const sharp = createRequire(resolve(root, ".local/offline-cook-deps/package.json"))("sharp");
const output = resolve(root, ".local/validation/sponza-" + (process.env.SPONZA_RUN ?? Date.now()));
const origin = process.env.SPONZA_ORIGIN ?? "http://127.0.0.1:5184";
const lifecycleOnly = process.env.SPONZA_SCOPE === "lifecycle";
const fullHd = process.env.SPONZA_SCOPE === "1080p" || process.env.SPONZA_SCOPE === "1080p-cold";
const profileOnly = process.env.SPONZA_SCOPE === "profile" || process.env.SPONZA_SCOPE === "1080p-cold";
const url = `${origin}/integrated/sponza/index.html?paused&devtools=0`;
const result = {
  passed: false,
  scope:
    "Complete Sponza example wiring, images, bounded costs and lifecycle; not formal quality/performance qualification",
  errors: [],
  captures: [],
  stages: []
};
await mkdir(output, { recursive: true });
let chrome;
let page;
const stage = (name) => {
  result.stages.push({ name, at: new Date().toISOString() });
  console.log(name);
};
try {
  chrome = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: true,
    extraArgs: ["--enable-unsafe-webgpu", "--force-device-scale-factor=1"]
  });
  page = chrome.page;
  if (fullHd) await page.setViewportSize({ width: 1920, height: 1080 });
  await page.addInitScript(() => {
    const diagnostics = {
      recent: [],
      liveBytes: 0,
      liveBuffers: 0,
      peakBytes: 0,
      peakBuffers: 0,
      labels: {}
    };
    window.sponzaAllocations = diagnostics;
    const request = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = async function (...args) {
      const device = await request.apply(this, args);
      const create = device.createBuffer.bind(device);
      device.createBuffer = (descriptor) => {
        diagnostics.recent.push({
          size: descriptor.size,
          label: descriptor.label,
          liveBytes: diagnostics.liveBytes,
          liveBuffers: diagnostics.liveBuffers
        });
        if (diagnostics.recent.length > 40) diagnostics.recent.shift();
        const buffer = create(descriptor);
        diagnostics.liveBytes += descriptor.size;
        diagnostics.liveBuffers++;
        const label = descriptor.label ?? "unlabeled";
        const row = (diagnostics.labels[label] ??= { count: 0, bytes: 0 });
        row.count++;
        row.bytes += descriptor.size;
        diagnostics.peakBytes = Math.max(diagnostics.peakBytes, diagnostics.liveBytes);
        diagnostics.peakBuffers = Math.max(diagnostics.peakBuffers, diagnostics.liveBuffers);
        const destroy = buffer.destroy.bind(buffer);
        let destroyed = false;
        buffer.destroy = () => {
          if (!destroyed) {
            diagnostics.liveBytes -= descriptor.size;
            diagnostics.liveBuffers--;
            row.count--;
            row.bytes -= descriptor.size;
            destroyed = true;
          }
          destroy();
        };
        return buffer;
      };
      return device;
    };
  });
  page.on("pageerror", (error) => result.errors.push(error.stack ?? error.message));
  page.on("console", (message) => {
    if (message.type() === "error") result.errors.push(message.text());
  });
  page.on("requestfailed", (request) => {
    // Navigation/release cancellation is expected and tested separately.
    if (!request.failure()?.errorText.includes("ERR_ABORTED"))
      result.errors.push(`${request.url()}: ${request.failure()?.errorText}`);
  });
  const state = () => page.evaluate(() => window.sponzaDemo.report());
  const frames = async (n) => {
    await page.evaluate((count) => window.sponzaDemo.frames(count), n);
    const s = await state();
    assert.equal(s.failure, null);
    assert.deepEqual(s.gpuErrors, []);
    return s;
  };
  const load = async () => {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () => {
        const s = window.sponzaDemo?.report();
        if (s?.failure) throw new Error(s.failure);
        return s?.ready;
      },
      null,
      { timeout: 300000 }
    );
  };
  const check = async (id, value) =>
    page.locator(`#${id}`).evaluate((element, enabled) => {
      element.checked = enabled;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    }, value);
  const choose = async (id, value) =>
    page.locator(`#${id}`).evaluate((element, selected) => {
      element.value = selected;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    }, value);
  const capture = async (name) => {
    await page.locator("#debug-panel, #loading").evaluateAll((elements) =>
      elements.forEach((element) => {
        element.style.visibility = "hidden";
      })
    );
    await page.screenshot({ path: resolve(output, name + ".png") });
    await page.locator("#debug-panel, #loading").evaluateAll((elements) =>
      elements.forEach((element) => {
        element.style.visibility = "";
      })
    );
    const s = await state();
    await writeFile(resolve(output, name + ".json"), JSON.stringify(s, null, 2));
    result.captures.push({ name, frame: s.frame });
  };
  stage("load complete original scene");
  await load();
  result.initial = await state();
  assert.equal(result.initial.asset.triangles, 262267);
  assert.equal(result.initial.asset.primitives, 103);
  assert.equal(result.initial.asset.materials, 25);
  assert.equal(result.initial.asset.images, 69);
  assert.equal(result.initial.effects.gi.enabled, true);
  assert.equal(result.initial.effects.gi.multiBounce, false);
  assert.equal(result.initial.effects.ao.quality, "ultra");
  assert.equal(result.initial.effects.ao.denoisePasses, 3);
  assert.equal(result.initial.effects.ssr.reflectionResolution, "low-rate");
  assert.equal(result.initial.effects.vsmSettings.dirtyPageBudget, 1287);
  assert.equal(result.initial.effects.fixedExposure, 5);
  assert.equal(result.initial.quality.maskMaterials, 3);
  assert.equal(result.initial.quality.exactMasks, true);
  assert.equal(result.initial.quality.fullMips, true);
  if (profileOnly) {
    await frames(64);
    await check("profile", true);
    await frames(12);
    result.profile = await state();
    if (fullHd) await capture("1080p-cold-combined");
    await page.evaluate(() => window.sponzaDemo.release());
    result.release = await state();
    assert.equal(result.release.phase, "Released");
    assert.equal(result.release.teardown.accountingAfterDestroy.totalBytes, 0);
    assert.deepEqual(result.errors, []);
    result.passed = true;
  } else {
    stage(
      lifecycleOnly
        ? "lifecycle-only warmup (does not repeat prior full-demand acceptance)"
        : "warm all effects / complete geometry and current-view texture demand"
    );
    let warm;
    for (let i = 0; i < (lifecycleOnly ? 2 : 80); i++) {
      warm = await frames(32);
      console.log(
        JSON.stringify({
          frame: warm.frame,
          refinement: warm.refinement,
          gi: warm.surfelGi?.frames,
          vt: {
            pending: warm.texture?.virtual?.pending,
            resident: warm.texture?.virtual?.resident,
            demand: warm.texture?.virtual?.demand
          },
          streaming: warm.streaming?.publication
        })
      );
      if (warm.refinement?.phase === "view-settled" && warm.frame >= 64) break;
    }
    if (!lifecycleOnly)
      assert.equal(
        warm.refinement.phase,
        "view-settled",
        "Complete current-view geometry/textures/shadows must settle"
      );
    assert(warm.surfelGi.frames.some((frame) => frame > 0));
    assert(warm.surfelGi.memoryBytes > 0);
    await capture("atrium-combined");
    await page.screenshot({ path: resolve(output, "desktop-panel.png") });
    stage("GI off / on image and retirement");
    await check("gi", false);
    const off = await frames(24);
    assert.equal(off.surfelGi, null);
    await capture("atrium-gi-off");
    await check("gi", true);
    await frames(64);
    await capture("atrium-gi-on");
    for (const [id, value, name] of [
      ["gi-debug", "availability", "gi-availability"],
      ["gi-debug", "variance", "gi-variance"],
      ["gi-debug", "radial-depth", "gi-radial"],
      ["gi-debug", "off", "gi-final"]
    ]) {
      await choose(id, value);
      await frames(2);
      await capture(name);
    }
    stage("VSM / AO / SSSR actual diagnostics");
    await choose("vsm-debug-view", "visibility");
    await frames(2);
    await capture("vsm-visibility");
    await choose("vsm-debug-view", "none");
    await choose("debug-view", "ambient-occlusion");
    await frames(2);
    await capture("ao-spatial");
    await choose("debug-view", "screen-space-reflection-raw");
    await frames(2);
    await capture("sssr-raw");
    await choose("debug-view", "none");
    stage("independent effect toggles / Native AA bypass / previous-cache multi-bounce");
    for (const id of ["vsm", "xegtao", "ssr", "fsr3", "bloom"]) {
      const original = await page.locator(`#${id}`).isChecked();
      await check(id, !original);
      await frames(2);
      if (id === "fsr3") {
        const s = await state();
        assert.equal(s.effects.jitter, false);
        assert.equal(s.viewport.scale, 1);
      }
      await check(id, original);
      if (id === "fsr3") await check("jitter", true);
      await frames(2);
    }
    await check("gather", true);
    await frames(4);
    await capture("multi-bounce-combined");
    await check("gather", false);
    await frames(4);
    stage("side arcade / upper gallery / continuous motion");
    for (const name of ["arcade", "upper"]) {
      await choose("viewpoint", name);
      await frames(32);
      await capture(name);
    }
    for (let i = 0; i < 12; i++) {
      await page.evaluate((t) => window.sponzaDemo.setCamera([-9 + t * 0.12, 5, 3.5], [5, 2, 0], false), i);
      await frames(1);
    }
    await capture("motion-end");
    stage(
      lifecycleOnly
        ? "720p profiled combination (1080p OOM retained separately)"
        : "1080p full composition / resource costs"
    );
    if (!lifecycleOnly) await page.setViewportSize({ width: 1920, height: 1080 });
    await choose("viewpoint", "atrium");
    await page.waitForFunction(
      (width) => window.sponzaDemo.report().viewport.width === width,
      lifecycleOnly ? 1280 : 1920
    );
    await frames(32);
    await check("profile", true);
    await frames(12);
    result.fullHd = await state();
    assert(result.fullHd.timing.profiledPassSumMs?.n > 0);
    await capture(lifecycleOnly ? "720p-combined" : "1080p-combined");
    await check("profile", false);
    stage("mobile extent and panel / reload lifecycle");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => window.sponzaDemo.report().viewport.width === 390);
    await frames(4);
    await page.screenshot({ path: resolve(output, "mobile-panel.png") });
    await page.evaluate(() => window.sponzaDemo.release());
    result.release = await state();
    assert.equal(result.release.phase, "Released");
    assert.equal(result.release.teardown.textureOwnerZero, true);
    assert.equal(result.release.teardown.geometry.totalBytes, 0);
    assert.equal(result.release.teardown.sceneGi, null);
    assert.equal(result.release.teardown.accountingAfterDestroy.totalBytes, 0);
    await page.setViewportSize({ width: 1280, height: 720 });
    await load();
    await frames(8);
    await page.evaluate(() => window.sponzaDemo.release());
    result.reloadRelease = await state();
    assert.equal(result.reloadRelease.phase, "Released");
    stage("cold load cancellation and final teardown");
    await page.route("**/integrated/sponza/assets/cooked/release.json", async (route) => {
      await new Promise((done) => setTimeout(done, 500));
      await route.continue();
    });
    const coldRequest = page.waitForRequest((request) =>
      request.url().endsWith("/assets/cooked/release.json")
    );
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await coldRequest;
    await page.evaluate(() => window.sponzaDemo.release());
    result.cancelled = await state();
    assert.equal(result.cancelled.phase, "Released");
    const a = await sharp(resolve(output, "atrium-gi-on.png")).removeAlpha().raw().toBuffer();
    const b = await sharp(resolve(output, "atrium-gi-off.png")).removeAlpha().raw().toBuffer();
    let difference = 0;
    for (let i = 0; i < a.length; i++) difference += Math.abs(a[i] - b[i]);
    result.giMeanByteDifference = difference / a.length;
    assert(result.giMeanByteDifference > 0.5, "GI must change real canvas pixels");
    assert.deepEqual(result.errors, []);
    result.passed = true;
  }
} catch (error) {
  result.failure = error.stack ?? String(error);
  if (page) {
    try {
      result.failedState = await page.evaluate(() => window.sponzaDemo?.report());
      result.allocations = await page.evaluate(() => window.sponzaAllocations);
      await page.screenshot({ path: resolve(output, "failure.png") });
    } catch (captureError) {
      result.captureFailure = String(captureError);
    }
  }
  throw error;
} finally {
  if (page) {
    try {
      await page.evaluate(() => window.sponzaDemo?.release());
      result.finalRelease = await page.evaluate(() => window.sponzaDemo?.report());
    } catch (error) {
      result.finalReleaseError = String(error);
    }
  }
  await writeFile(resolve(output, "result.json"), JSON.stringify(result, null, 2));
  await chrome?.close();
  console.log(output);
}
