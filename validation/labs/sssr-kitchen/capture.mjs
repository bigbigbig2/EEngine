import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { summarizeCosts } from "../ao-lighting/costs.mjs";

const output = ".local/validation/sssr-kitchen";
await mkdir(output, { recursive: true });
const result = { passed: false, errors: [], captures: [] };
let chrome;
try {
  chrome = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: true,
    extraArgs: ["--enable-unsafe-webgpu", "--disable-backgrounding-occluded-windows", "--force-device-scale-factor=1"]
  });
  const page = chrome.page;
  page.on("pageerror", (error) => result.errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") result.errors.push(message.text());
  });
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto("http://127.0.0.1:5182/modules/sssr-kitchen/index.html?devtools=1", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => {
    const state = window.__sssrKitchen?.report();
    if (state?.failure) throw Error(state.failure);
    return state?.ready;
  }, null, { timeout: 360000 });
  const initial = await page.evaluate(() => window.__sssrKitchen.report());
  assert.equal(initial.reflections.enabled, true);
  assert.equal(initial.reflections.quality, "balanced");
  assert.equal(initial.reflectionLobe, 0, "default should expose the base specular lobe");
  assert.equal(initial.fsr3Enabled, true, "the example defaults to FSR3 Native AA");
  // This script isolates SSSR costs; explicitly turn off final color AA.
  await page.locator("#fsr3").uncheck();
  assert.deepEqual(initial.gpuErrors, []);

  const settle = async (frames = 48) => {
    const before = await page.evaluate(() => window.__sssrKitchen.report().frame);
    await page.waitForFunction((target) => window.__sssrKitchen.report().frame >= target && window.__sssrKitchen.report().ready,
      before + frames, { timeout: 180000 });
  };
  for (const name of ["final-clearcoat", "final-base", "hit-miss", "prefilter", "temporal", "history-confidence"]) {
    const debugView = {
      "final-clearcoat": "none",
      "final-base": "none",
      "hit-miss": "screen-space-reflection-hit-miss",
      prefilter: "screen-space-reflection-resolve",
      temporal: "screen-space-reflection-temporal",
      "history-confidence": "screen-space-reflection-history-confidence"
    }[name];
    await page.locator("#view").selectOption(debugView);
    if (name === "final-base") await page.locator("#lobe").selectOption("0");
    if (name === "final-clearcoat") await page.locator("#lobe").selectOption("1");
    // Each view/material change invalidates SSSR history; wait for it to settle
    // before judging the temporal denoiser or capturing the final appearance.
    await settle(48);
    await page.screenshot({ path: `${output}/${name}.png` });
    result.captures.push({ name, frame: await page.evaluate(() => window.__sssrKitchen.report().frame) });
  }

  await page.locator("#view").selectOption("none");
  await page.locator("#lobe").selectOption("0");
  result.gpuCaptures = [];
  for (const quality of ["balanced", "high"]) {
    await page.locator("#quality").selectOption(quality);
    await settle(48);
    await page.evaluate(() => window.rendererDevTools.beginCapture({ frames: 48, warmup: 8, timestampEveryAttempts: 1 }));
    await page.waitForFunction(() => ["finalized", "partial"].includes(window.rendererDevTools.status().capture?.state), null,
      { timeout: 180000 });
    const capture = await page.evaluate(() => window.rendererDevTools.capture());
    await page.evaluate(() => window.rendererDevTools.releaseCapture());
    assert.equal(capture.capture.state, "finalized");
    assert.equal(capture.frames.length, 48);
    await writeFile(`${output}/gpu-capture-${quality}.json`, JSON.stringify(capture, null, 2));
    result.gpuCaptures.push({ quality, frames: capture.frames.length });
  }
  assert.deepEqual(result.errors, []);
  result.final = await page.evaluate(() => window.__sssrKitchen.report());
  result.costs = Object.fromEntries(result.gpuCaptures.map(({ quality }) => {
    const capture = JSON.parse(readFileSync(`${output}/gpu-capture-${quality}.json`, "utf8"));
    const stages = summarizeCosts(capture, true);
    const sssr = stages.filter((stage) => stage.name.startsWith("SSSR "));
    const scopes = new Map(capture.catalogs.scopes.map((scope) => [scope.id, scope]));
    const frameTotals = capture.frames.map((frame) => frame.timings.reduce((sum, timing) =>
      sum + (/SssrRuntime/.test(scopes.get(timing.scopeId)?.name ?? "") && timing.status === "available"
        ? timing.durationMs
        : 0), 0)).sort((a, b) => a - b);
    const quantile = (q) => frameTotals[Math.floor((frameTotals.length - 1) * q)];
    return [quality, {
      frameCount: capture.frames.length,
      sssrFrameP50Ms: quantile(0.5),
      sssrFrameP95Ms: quantile(0.95),
      surface: stages.find((stage) => stage.name === "Native Surface"),
      stages: sssr
    }];
  }));
  result.passed = true;
} catch (error) {
  result.failure = error.stack;
  process.exitCode = 1;
} finally {
  await writeFile(`${output}/report.json`, JSON.stringify(result, null, 2));
  await chrome?.close();
  console.log(JSON.stringify(result));
}
