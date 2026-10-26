/** Exploratory example diagnostics, not a formal renderer performance qualification.
 * Uses installed Chrome with a new profile; artifacts stay under .local/validation.
 * node validation/labs/xegtao-lab/chrome.mjs [--url http://127.0.0.1:5177/integrated/xegtao-lab/] [--headless]
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const args = process.argv.slice(2);
const urlAt = args.indexOf("--url");
const output = resolve(root, ".local/validation/xegtao-lab", new Date().toISOString().replaceAll(/[:.]/g, "-"));
await mkdir(output, { recursive: true });
let server;
let chrome;
let progress;
const errors = [];
const captures = [];
const reports = [];
const performanceProfiles = [];
const result = { passed: false, output, errors, captures, reports, performanceProfiles };
try {
  result.hostGpu = execFileSync("nvidia-smi", [
    "--query-gpu=name,driver_version,memory.total,temperature.gpu,pstate", "--format=csv,noheader",
  ], { encoding: "utf8", windowsHide: true, timeout: 5000 }).trim();
} catch {
  result.hostGpu = null; // Optional host metadata; WebGPU adapter identity is captured from the renderer.
}
try {
  let url = urlAt >= 0 ? args[urlAt + 1] : undefined;
  if (!url) {
    const { createServer, loadConfigFromFile } = await import("../../../examples/node_modules/vite/dist/node/index.js");
    const loaded = await loadConfigFromFile({ command: "serve", mode: "development" },
      resolve(root, "examples/integrated/xegtao-lab/vite.config.ts"));
    assert(loaded, "AO Vite configuration must exist");
    // Apply watch=null after loading: Vite's config-file merge skips null overrides.
    server = await createServer({ ...loaded.config, configFile: false,
      cacheDir: resolve(output, "vite-cache"),
      server: { ...loaded.config.server, host: "127.0.0.1", port: 5187,
        strictPort: false, open: false, watch: null, hmr: false } });
    assert.equal(server.config.server.watch, null);
    await server.listen();
    url = `http://127.0.0.1:${server.httpServer.address().port}/integrated/xegtao-lab/`;
  }
  chrome = await launchChrome({ chromium,
    executablePath: process.env.CHROME_PATH ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    headless: args.includes("--headless"),
    extraArgs: ["--enable-unsafe-webgpu", "--disable-backgrounding-occluded-windows", "--force-device-scale-factor=1"],
  });
  result.chrome = { version: chrome.chromeVersion, contextMode: chrome.contextMode, transport: chrome.transport };
  const page = chrome.page;
  await page.setViewportSize({ width: 1280, height: 720 });
  // Windows display scaling otherwise quantizes odd CSS sizes (1001 -> 1002 at 125%).
  await page.setViewportSize({ width: 1001, height: 703 });
  assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio]), [1001, 703, 1]);
  await page.setViewportSize({ width: 1280, height: 720 });
  page.on("pageerror", (error) => errors.push({ type: "pageerror", message: error.message }));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push({ type: "console", message: message.text() });
  });
  page.on("response", (response) => {
    if (response.status() >= 400) errors.push({ type: "http", status: response.status(), url: response.url() });
  });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  progress = setInterval(() => {
    void page.evaluate(() => window.__aoLab?.status()).then((state) => console.log("progress", state),
      (error) => console.log("progress unavailable", error.message));
  }, 20_000);
  await page.waitForFunction(() => window.__aoLab?.status().ready || window.__aoLab?.status().failure,
    null, { timeout: 360_000 });
  assert.equal(await page.evaluate(() => window.__aoLab.report().failure), null);
  result.adapter = await page.evaluate(() => window.__aoLab.report().adapter);
  result.capabilities = await page.evaluate(() => window.__aoLab.report().capabilities);
  const settle = async (frames = 15) => {
    const frame = await page.evaluate(() => window.__aoLab.status().frame);
    await page.waitForFunction((target) => {
      const state = window.__aoLab.status();
      if (state.failure) throw new Error(state.failure);
      return state.frame >= target && state.refinement === "view-settled";
    }, frame + frames, { timeout: 120_000 });
  };
  const capture = async (name) => {
    await settle();
    const bytes = await page.locator("#viewport").screenshot({ path: resolve(output, `${name}.png`), scale: "css" });
    const stats = await page.evaluate(async (base64) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width; canvas.height = image.height;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, image.width, image.height).data;
      const samples = [];
      let sum = 0, min = 255, max = 0, dark = 0;
      // Exclude the controls, attribution and a small canvas border.
      for (let y = 20; y < image.height - 25; y += 2) {
        for (let x = 20; x < image.width - 350; x += 2) {
          const at = (y * image.width + x) * 4;
          const value = (pixels[at] + pixels[at + 1] + pixels[at + 2]) / 3;
          sum += value; min = Math.min(min, value); max = Math.max(max, value);
          if (value < 245) dark++;
          samples.push(value);
        }
      }
      return { width: image.width, height: image.height, mean: sum / samples.length,
        min, max, darkRatio: dark / samples.length, samples };
    }, bytes.toString("base64"));
    const state = await page.evaluate(() => window.__aoLab.report());
    reports.push({ name, ...state });
    const { samples, ...summary } = stats;
    captures.push({ name, ...summary });
    console.log(name, JSON.stringify(summary));
    return stats;
  };
  const view = async (value) => { await page.selectOption("#view", value); await settle(); };
  const number = async (id, value) => {
    await page.locator(`#${id}`).fill(String(value));
    await page.locator(`#${id}`).dispatchEvent("change");
    await settle();
  };
  const difference = (a, b) => a.samples.reduce((sum, v, i) => sum + Math.abs(v - b.samples[i]), 0) / a.samples.length;
  await view("none");
  await capture("lit-high");
  await view("ambient-occlusion");
  const final = await capture("ao-final-high");
  assert(final.max - final.min > 30 && final.darkRatio > 0.01, "AO final must contain actual occlusion");
  await view("ao-raw");
  const raw = await capture("ao-raw");
  assert(raw.max - raw.min > 30, "Raw AO must not be constant");
  for (const mode of ["ao-edges", "ao-normal", "ao-view-depth", "ao-depth-mip1", "ao-depth-mip2", "ao-depth-mip3", "ao-depth-mip4"]) {
    await view(mode);
    const image = await capture(mode);
    assert(image.max - image.min > 5, `${mode} must contain scene information`);
  }
  await view("ambient-occlusion");
  await page.locator("#enabled").uncheck();
  const off = await capture("ao-disabled");
  assert.equal(off.min, 255, "Disabled AO must be neutral white");
  await page.locator("#enabled").check();
  await number("strength", 0);
  const zero = await capture("ao-zero-strength");
  assert.equal(zero.min, 255, "Zero strength must be neutral white");
  await number("strength", 1);
  await number("radius", 0.15);
  const small = await capture("ao-radius-small");
  assert(difference(small, final) > 0.2, "Radius must change the actual AO footprint");
  await number("radius", 1);
  await page.selectOption("#denoise", "0");
  const unfiltered = await capture("ao-denoise-zero");
  assert(difference(unfiltered, final) > 0.1, "Denoise must change the noisy AO output");
  await page.selectOption("#denoise", "3");
  await capture("ao-denoise-three");
  await page.selectOption("#denoise", "1");
  await page.selectOption("#quality", "medium");
  await capture("ao-medium");
  await page.setViewportSize({ width: 1001, height: 703 });
  const odd = await capture("ao-odd-viewport");
  assert.equal(odd.width, 1001); assert.equal(odd.height, 703);
  assert.deepEqual(reports.at(-1).resolution.internal, [1001, 703]);
  await view("ao-depth-mip4");
  await capture("ao-odd-mip4");
  await page.setViewportSize({ width: 1280, height: 720 });
  await view("none");
  await page.locator("#reset").click();
  await settle(30);
  // Profile real passes with debug disabled; timings are diagnostic, not a speedup claim.
  await page.locator("#profile").check();
  for (const quality of ["medium", "high"]) {
    await page.selectOption("#quality", quality);
    await settle(100);
    const state = await page.evaluate(() => window.__aoLab.report());
    const frames = state.frames.filter((f) => f.gpu.available && f.gpu.sampled && !f.gpu.pending &&
      f.gpu.mode === "full" && !f.counters["gpu.timing.truncated"]);
    const sum = (f, pattern) => f.gpu.segments.filter((p) => p.scope !== "stage" && p.scope !== "span" && pattern.test(p.label))
      .reduce((total, p) => total + p.durationMs, 0);
    const distribution = (values) => {
      values.sort((a, b) => a - b);
      return values.length ? { count: values.length, p50: values[Math.floor(values.length * .5)], p95: values[Math.min(values.length - 1, Math.floor(values.length * .95))] } : null;
    };
    performanceProfiles.push({ quality, viewport: state.viewport,
      aoMs: distribution(frames.map((f) => sum(f, /XeGTAO/))),
      passes: Object.fromEntries([...new Set(frames.flatMap((f) => f.gpu.segments.filter((p) => /XeGTAO/.test(p.label)).map((p) => p.label)))]
        .map((label) => [label, distribution(frames.map((f) => f.gpu.segments.find((p) => p.label === label)?.durationMs).filter((v) => v !== undefined))])),
      frames,
    });
  }
  await page.locator("#profile").uncheck();
  await capture("lit-high-bypass");
  await page.locator("#temporal").check();
  await settle(90);
  await capture("lit-high-temporal");
  const temporal = reports.at(-1).temporal;
  assert.equal(temporal.temporalPolicy, "native");
  assert.equal(temporal.color.readValid, true, "Native temporal must actually retain color history");
  await view("ambient-occlusion");
  await capture("ao-debug-temporal-toggle");
  await page.locator("#temporal").uncheck();
  await view("none");
  await settle(30);
  const diagnostics = await page.evaluate(() => window.__aoLab.report().diagnostics);
  assert.equal(diagnostics.validationErrorCount, 0);
  assert.equal(diagnostics.uncapturedErrorCount, 0);
  assert.equal(diagnostics.deviceLostCount, 0);
  await page.evaluate(() => window.__aoLab.dispose());
  const afterDispose = await page.evaluate(() => window.__aoLab.report());
  assert(afterDispose.disposed && !afterDispose.ready);
  assert.equal(errors.length, 0, JSON.stringify(errors));
  result.passed = true;
} catch (error) {
  result.failure = error.stack ?? String(error);
  if (chrome) {
    result.lastState = await chrome.page.evaluate(() => window.__aoLab?.report()).catch(() => null);
    await chrome.page.screenshot({ path: resolve(output, "failure.png") }).catch(() => undefined);
  }
  process.exitCode = 1;
} finally {
  clearInterval(progress);
  await writeFile(resolve(output, "report.json"), JSON.stringify(result, null, 2));
  await chrome?.close();
  if (server) {
    const closing = server.close();
    server.httpServer.closeAllConnections();
    await closing;
  }
}
console.log(JSON.stringify({ passed: result.passed, output, failure: result.failure,
  performanceProfiles: performanceProfiles.map(({ frames, ...summary }) => summary) }, null, 2));
