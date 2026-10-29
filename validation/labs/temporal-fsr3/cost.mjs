/** Bounded real-Dungeon native timestamp capture at the reported close camera.
 * Run from the repository root after starting the examples dev server on 5173.
 * Other rendering pages must be paused for sampling. Four captures run serially;
 * changing GPU clocks/temperature prevents treating their total differences as
 * isolated effect costs or formal FPS/P95 qualification.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
const output = ".local/validation/temporal-cost";
await mkdir(output, { recursive: true });
const result = { passed: false, captures: [], errors: [] };
let chrome;
try {
  chrome = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: true,
    extraArgs: [
      "--enable-unsafe-webgpu",
      "--disable-backgrounding-occluded-windows",
      "--force-device-scale-factor=1"
    ]
  });
  const page = chrome.page;
  page.on("pageerror", (e) => result.errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error") result.errors.push(m.text());
  });
  await page.setViewportSize({ width: 1920, height: 842 });
  const camera = [
    17.04724855710812, 4.370773084056567, -15.335289432684998, 5.283731592338998, -0.6649391345019048,
    -10.354894081612958
  ];
  await page.goto(
    "http://127.0.0.1:5173/integrated/dungeon-warkarma-texture-compression/?performanceCapture=1&performanceCamera=" +
      camera.join(","),
    { waitUntil: "domcontentloaded" }
  );
  await page.waitForFunction(
    () => {
      const r = window.dungeonDemo?.report();
      if (r?.failure) throw Error(r.failure);
      return r?.load.fullGeometrySettled;
    },
    null,
    { timeout: 360000 }
  );
  const toggle = async (id, on) =>
    page.locator("#" + id).evaluate((e, on) => {
      e.checked = on;
      e.dispatchEvent(new Event("change", { bubbles: true }));
    }, on);
  for (const id of ["vsm", "ssr", "bloom"]) await toggle(id, false);
  const settle = async (n = 48) => {
    const before = await page.evaluate(() => window.dungeonDemo.report().renderState.frame);
    await page.waitForFunction(
      (target) => {
        const r = window.dungeonDemo.report();
        if (r.failure) throw Error(r.failure);
        return r.renderState.frame >= target && r.load.fullGeometrySettled;
      },
      before + n,
      { timeout: 180000 }
    );
  };
  const capture = async (name) => {
    await settle();
    console.log(name, "ready");
    const before = await page.evaluate(() => window.dungeonDemo.report());
    await page.evaluate(() =>
      window.rendererDevTools.beginCapture({ frames: 48, warmup: 8, timestampEveryAttempts: 1 })
    );
    await page.waitForFunction(
      () => ["finalized", "partial"].includes(window.rendererDevTools.status().capture?.state),
      null,
      { timeout: 180000 }
    );
    const doc = await page.evaluate(() => window.rendererDevTools.capture());
    await page.evaluate(() => window.rendererDevTools.releaseCapture());
    assert.equal(doc.capture.state, "finalized");
    const after = await page.evaluate(() => window.dungeonDemo.report());
    await writeFile(output + "/" + name + ".json", JSON.stringify({ before, after, doc }, null, 2));
    result.captures.push({ name, frames: doc.frames.length });
    console.log(name, "complete", doc.frames.length);
  };
  await toggle("xegtao", true);
  await capture("normal-ao-fsr");
  await page.selectOption("#debug-view", "ambient-occlusion-temporal");
  await capture("preview-ao-fsr");
  await page.selectOption("#debug-view", "none");
  await toggle("xegtao", false);
  await capture("normal-no-ao-fsr");
  await toggle("fsr3", false);
  await capture("normal-no-ao-no-fsr");
  assert.deepEqual(result.errors, []);
  await page.evaluate(() => window.dungeonDemo.release());
  result.passed = true;
} catch (e) {
  result.failure = e.stack;
  process.exitCode = 1;
} finally {
  await writeFile(output + "/report.json", JSON.stringify(result, null, 2));
  await chrome?.close();
  console.log(JSON.stringify(result));
}
