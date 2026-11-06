import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../tools/gpu-oracle/browser.mjs";
const baseline = process.argv.includes("--baseline"),
  out = resolve(".local/validation/xegtao-v31", baseline ? "quality-old" : "quality-cost-final");
await mkdir(out, { recursive: true });
const run = await launchChrome({
  chromium,
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true
});
const p = run.page,
  report = { baseline, errors: [], steps: [], complete: false };
p.on("pageerror", (e) => report.errors.push(String(e)));
p.on("console", (m) => {
  if (m.type() === "error") report.errors.push(m.text());
});
const save = () => writeFile(resolve(out, "report.json"), JSON.stringify(report, null, 2));
const frames = async (count = 96) => {
  const first = await p.evaluate(() => window.rendererDevTools.status().frame);
  await p.waitForFunction(
    (f) => window.rendererDevTools.status().frame > f || window.rendererDevTools.report().failure,
    first + count,
    { timeout: 180000 }
  );
  assert.equal(await p.evaluate(() => window.rendererDevTools.report().failure), null);
};
const shot = async (name, mode, view) => {
  await p.evaluate(
    ({ mode, view }) => {
      const r = window.rendererDevTools.inspectRenderer();
      r.setAmbientOcclusionSettings({ mode, radiusMeters: 2, finalValuePower: 2, strength: 1 });
      r.render_debug_view = view;
    },
    { mode, view }
  );
  await frames(96);
  await p.screenshot({ path: resolve(out, name + ".png") });
  report.steps.push({
    name,
    mode,
    view,
    host: await p.evaluate(() => window.rendererDevTools.report()),
    temporal: await p.evaluate(() => window.rendererDevTools.inspectRenderer().temporalHistoryEvidence())
  });
  await save();
};
try {
  await p.setViewportSize({ width: 1920, height: 1080 });
  const origin = baseline ? "http://localhost:5182" : "http://localhost:5173";
  await p.goto(origin + "/integrated/dungeon-warkarma-texture-compression/index.html?devtools=1");
  await p.waitForFunction(
    () =>
      window.rendererDevTools?.report().load.fullQualityMs != null ||
      window.rendererDevTools?.report().failure,
    null,
    { timeout: 180000 }
  );
  assert.equal(await p.evaluate(() => window.rendererDevTools.report().asset.triangles), 86875);
  for (const camera of ["default", "interior"]) {
    if (camera === "interior")
      await p.evaluate(() => window.rendererDevTools.setCamera([6, 9, 12], [2.336, 7.058, -0.518]));
    for (const mode of ["fast", "reference"]) {
      await shot("dungeon-" + camera + "-" + mode + "-ao", mode, "ambient-occlusion");
      await shot("dungeon-" + camera + "-" + mode + "-fsr", mode, "ambient-occlusion-temporal");
      await shot("dungeon-" + camera + "-" + mode + "-lit", mode, "none");
    }
    if (!baseline) {
      for (const view of ["ao-raw", "ao-spatial", "ao-temporal"])
        await shot("dungeon-" + camera + "-" + view, "fast", view);
    }
  }
  await p.evaluate(() => window.rendererDevTools.release());
  await p.goto(origin + "/modules/xegtao-living-room/index.html?devtools=1");
  await p.waitForFunction(
    () => window.rendererDevTools?.report().ready || window.rendererDevTools?.report().failure,
    null,
    { timeout: 180000 }
  );
  await p.evaluate(() => {
    const r = window.rendererDevTools.inspectRenderer();
    r.setFixedExposure(1);
    r.fsr3_enabled = true;
    r.temporal_jitter_enabled = true;
    const c = window.__aoRoom.report().camera;
    const direction = [-0.94, -0.09, -0.33],
      position = c.position.map((v, i) => v + c.forward[i] * 1.8 + direction[i] * 2.7);
    window.rendererDevTools.setCamera(
      position,
      position.map((v, i) => v + direction[i]),
      true
    );
  });
  for (const mode of ["fast", "reference"]) {
    await shot("room-book-" + mode + "-ao", mode, "ambient-occlusion");
    await shot("room-book-" + mode + "-fsr", mode, "ambient-occlusion-temporal");
    await shot("room-book-" + mode + "-lit", mode, "none");
  }
  if (!baseline) {
    for (const view of ["ao-raw", "ao-spatial", "ao-temporal"]) await shot("room-book-" + view, "fast", view);
  }
  await p.evaluate(() => window.rendererDevTools.release());
  assert.deepEqual(report.errors, []);
  report.complete = true;
} catch (e) {
  report.failure = String(e.stack ?? e);
  process.exitCode = 1;
} finally {
  await save();
  await run.close();
  console.log(
    JSON.stringify({
      complete: report.complete,
      steps: report.steps.length,
      errors: report.errors,
      failure: report.failure
    })
  );
}
