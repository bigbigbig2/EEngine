import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { installVsmAuditObserver } from "./observer.mjs";

const output = resolve(import.meta.dirname, "../../../.local/validation/vsm-audit-2026-11-11", process.env.VSM_REPAIR_OUTPUT ?? "repair-cost");
await mkdir(output, { recursive: true });
const result = { errors: [], runs: [], observations: [] };
const browser = await chromium.launch({ executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true, args: ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist"] });
try {
  for (const [name, suite, width, height, filterMode, moving] of [
    ...(process.env.VSM_REPAIR_PCSS_ONLY ? [] : [
    ["static-pcf-720", "contact", 1280, 720, "stable-pcf", false],
    ["fresh-motion-64", "motion", 1280, 720, "stable-pcf", true],
    ]),
    ["static-pcss-1080", "contact", 1920, 1080, "soft-pcss", false]
  ]) {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
    page.setDefaultTimeout(180000);
    page.on("pageerror", (error) => result.errors.push(error.message));
    page.on("console", (message) => { if (message.type() === "error") result.errors.push(message.text()); });
    await page.addInitScript(installVsmAuditObserver);
    await page.goto(`http://127.0.0.1:5173/modules/vsm-lab/index.html?suite=${suite}&profile=isolated&devtools=0`);
    await page.waitForFunction(() => window.vsmLab?.report().submission?.renderedFrameCount > 5);
    await page.evaluate((filterMode) => window.vsmLab.setVsmSettings({ filterMode, lightSize: 1, dirtyPageBudget: 64 }), filterMode);
    if (filterMode === "stable-pcf") {
      await page.evaluate(() => window.vsmLab.capture({ frames: 1, warmup: 100 }));
      if (moving) await page.evaluate(() => window.vsmLab.setMotion("caster"));
    } else {
      const start = await page.evaluate(() => window.vsmLab.report().submission.renderedFrameCount);
      await page.waitForFunction((start) => window.vsmLab.report().submission.renderedFrameCount > start + 180, start);
      await page.evaluate(() => {
        window.vsmLab.devtools().inspectRenderer().physical_clear_sky_ibl_updates_enabled = false;
      });
    }
    const passesBefore = await page.evaluate(() => ({ ...window.vsmAuditObserver.passCounts }));
    await page.evaluate(() => window.vsmLab.devtools().beginCapture({ frames: 120, warmup: 32, vsmHeaders: true, geometryHeaders: true }));
    await page.waitForFunction(() => ["finalized", "partial"].includes(window.vsmLab.devtools().status().capture?.state));
    const captured = await page.evaluate(() => window.vsmLab.devtools().capture());
    await writeFile(resolve(output, `${name}.json`), JSON.stringify(captured));
    const passesAfter = await page.evaluate(() => ({ ...window.vsmAuditObserver.passCounts }));
    const passes = Object.fromEntries(Object.entries(passesAfter).map(([label, count]) => [label, count - (passesBefore[label] ?? 0)]));
    result.runs.push({ name, state: captured.capture.state, conditions: await page.evaluate(() => window.vsmLab.report().conditions), passes });
    const observed = await page.evaluate(() => window.vsmAuditObserver.read({ hdr: false, full: true }));
    await writeFile(resolve(output, `${name}-gpu.json`), JSON.stringify(observed));
    result.observations.push(name);
    if (moving) {
      const damage = observed.buffers["VSM/caster damages"]?.words;
      assert.ok(damage && damage[2] === 0 && damage[3] < 256, JSON.stringify(damage?.slice(0, 4)));
    }
    await page.evaluate(() => window.vsmLab.release());
    const releasedBytes = await page.evaluate(() => window.vsmAuditObserver.liveBufferBytes);
    assert.equal(releasedBytes, 0, `VSM Lab release retained ${releasedBytes} buffer bytes`);
    result.runs.at(-1).releasedBufferBytes = releasedBytes;
    await page.close();
    console.log(name, captured.capture.state, passes["VSM/receiver demand"] ?? 0);
  }
  assert.deepEqual(result.errors, []);
} catch (error) {
  result.fatal = error.stack;
  process.exitCode = 1;
} finally {
  await writeFile(resolve(output, "result.json"), JSON.stringify(result, null, 2));
  await browser.close();
}
console.log(JSON.stringify({ errors: result.errors, runs: result.runs.map((run) => run.name), fatal: result.fatal }, null, 2));
