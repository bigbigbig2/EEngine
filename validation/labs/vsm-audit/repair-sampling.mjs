import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { installVsmAuditObserver } from "./observer.mjs";

const baseline = resolve(import.meta.dirname, "../../../.local/validation/vsm-audit-2026-11-11");
const output = resolve(baseline, process.env.VSM_REPAIR_OUTPUT ?? "repair-complete");
await mkdir(output, { recursive: true });
const runIdentity = new Date().toISOString().replaceAll(":", "-");
const result = { errors: [], observations: [], temporal: [] };
const browser = await chromium.launch({
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true,
  args: ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist"]
});
try {
  for (const name of ["quality-thin-soft-pcss", "quality-pcss-size-4", "quality-contact-stable-pcf",
    "quality-overlap-soft-pcss", "quality-offscreen-soft-pcss"]) {
    const before = JSON.parse(await readFile(resolve(baseline, `${name}-gpu.json`), "utf8"));
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
    page.setDefaultTimeout(180000);
    page.on("pageerror", (error) => result.errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") result.errors.push(message.text());
    });
    await page.addInitScript(installVsmAuditObserver);
    const conditions = before.report.conditions;
    await page.goto(`http://127.0.0.1:5173/modules/vsm-lab/index.html?suite=${before.report.metadata.suite}&profile=isolated&devtools=0`);
    await page.waitForFunction(() => window.vsmLab?.report().submission?.renderedFrameCount > 5);
    await page.evaluate(({ camera, settings, casters }) => {
      window.vsmLab.setCameraPreset(camera.preset);
      window.vsmLab.setVsmSettings(settings);
      const scene = window.vsmLab.devtools().inspectRenderer().defaultView.scene;
      const nodes = scene.instances.nodes.filter((node) => node.castShadow);
      if (nodes.length !== casters.length) throw new Error("Caster fixture differs from baseline");
      for (const [index, node] of nodes.entries()) node.position.set(...casters[index].slice(12, 15));
    }, { camera: conditions.camera, settings: conditions.renderer.settings, casters: conditions.casters });
    const initialFrame = await page.evaluate(() => window.vsmLab.report().submission.renderedFrameCount);
    await page.waitForFunction((initialFrame) => {
      const report = window.vsmLab.report();
      return report.submission.renderedFrameCount >= initialFrame + 150;
    }, initialFrame);
    await page.waitForFunction(() => {
      const renderer = window.vsmLab.devtools().inspectRenderer();
      const evidence = renderer.geometryStreamingEvidence(renderer.defaultView.scene);
      return evidence?.publication?.shadowStatus?.pendingPages === 0;
    }).catch(async (error) => {
      const report = await page.evaluate(() => window.vsmLab.report());
      throw new Error(`${error.message}: ${JSON.stringify(report.refinement)}`);
    });
    const data = await page.evaluate(() => window.vsmAuditObserver.read({ hdr: true, full: true }));
    assert.deepEqual(data.sourceReport.conditions.camera, conditions.camera);
    assert.deepEqual(data.sourceReport.conditions.renderer.settings, conditions.renderer.settings);
    assert.deepEqual(data.sourceReport.conditions.casters, conditions.casters);
    await writeFile(resolve(output, `${name}.rgba16`), Buffer.from(data.hdr.base64, "base64"));
    data.hdr = { ...data.hdr, base64: undefined, file: `${name}.rgba16` };
    await writeFile(resolve(output, `${name}-gpu.json`), JSON.stringify({ report: data.sourceReport, ...data }));
    await page.screenshot({ path: resolve(output, `${name}.png`) });
    result.observations.push(name);
    await page.evaluate(() => window.vsmLab.release());
    await page.close();
  }
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page.setDefaultTimeout(180000);
  page.on("pageerror", (error) => result.errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") result.errors.push(message.text());
  });
  await page.addInitScript(installVsmAuditObserver);
  await page.goto("http://127.0.0.1:5173/modules/vsm-lab/index.html?suite=thin&profile=parity&devtools=0");
  await page.waitForFunction(() => window.vsmLab?.report().submission?.renderedFrameCount > 5);
  await page.evaluate(() => window.vsmLab.setVsmSettings({ filterMode: "soft-pcss", lightSize: 1 }));
  const temporalStart = await page.evaluate(() => window.vsmLab.report().submission.renderedFrameCount);
  await page.waitForFunction((start) => window.vsmLab.report().submission.renderedFrameCount >= start + 100, temporalStart);
  for (let index = 0; index < 4; index++) {
    const data = await page.evaluate(() => window.vsmAuditObserver.read({ hdr: false, full: false }));
    const key = Object.keys(data.buffers).find((key) => key.endsWith("/pageConstants"));
    const control = data.buffers[key].words.slice(84, 88);
    assert.ok(control[3] >= 1 && control[3] <= 64);
    result.temporal.push({ frame: data.sourceReport.submission.renderedFrameCount, control });
  }
  assert.ok(new Set(result.temporal.map((sample) => sample.control[3])).size > 1);
  assert.equal(new Set(result.temporal.map((sample) => sample.control[1])).size, 1);
  await page.evaluate(() => window.vsmLab.release());
  assert.deepEqual(result.errors, []);
} catch (error) {
  result.fatal = error.stack;
  process.exitCode = 1;
} finally {
  await writeFile(resolve(output, "result.json"), JSON.stringify(result, null, 2));
  await writeFile(resolve(output, `result-${runIdentity}.json`), JSON.stringify(result, null, 2));
  await browser.close();
}
console.log(JSON.stringify(result, null, 2));
