// Explicit cold visual/lifecycle observations against the complete production hosts.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../tools/gpu-oracle/browser.mjs";
const host = process.env.EENGINE_AO_HOST_URL ?? "http://localhost:5173";
const out = resolve(".local/validation/xegtao-v3/inspection");
await mkdir(out, { recursive: true });
const run = await launchChrome({
  chromium,
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true,
  extraArgs: ["--enable-unsafe-webgpu", "--enable-dawn-features=allow_unsafe_apis"]
});
const page = run.page;
const report = { browser: run.chromeVersion, steps: [], errors: [], complete: false };
page.on("pageerror", (error) => report.errors.push(String(error)));
page.on("console", (message) => {
  if (message.type() === "error") report.errors.push(message.text());
});
const save = () => writeFile(resolve(out, "report.json"), JSON.stringify(report, null, 2));
const frames = async (count = 40) => {
  const first = await page.evaluate(() => window.rendererDevTools.status().frame);
  await page.waitForFunction(
    (target) => window.rendererDevTools.status().frame >= target || window.rendererDevTools.report().failure,
    first + count,
    { timeout: 120000, polling: 100 }
  );
  const failure = await page.evaluate(() => window.rendererDevTools.report().failure);
  assert.equal(failure, null);
};
const snapshot = async (name) => {
  await frames();
  const evidence = await page.evaluate(async () => {
    const renderer = window.rendererDevTools.inspectRenderer();
    await renderer.device.queue.onSubmittedWorkDone();
    const owner = renderer._defaultViewState.reflection;
    return {
      settings: renderer.ambientOcclusionSettings,
      resolution: renderer.resolutionEvidence(),
      resources: renderer.graphics.resource_accounting.snapshot(),
      owner: owner
        ? {
            allocatedBytes: owner.allocatedBytes,
            reservedBytes: owner.reservedBytes,
            phase: owner.phase,
            capacity: owner.active.capacity,
            historyValid: !owner.invalid,
            retiredBytes: owner.retiredGpuBytes,
            textures: owner.active.textures.map((texture) => ({
              label: texture.label,
              width: texture.width,
              height: texture.height,
              format: texture.format,
              mipLevelCount: texture.mipLevelCount
            }))
          }
        : null,
      aoPasses: renderer._lastFrameGraph.compiled
        .dump()
        .passes.filter((pass) => !pass.culled && pass.name.startsWith("XeGTAO/")),
      aoProduct: renderer._lastFrameGraph.program.facts.find(
        (fact) => fact.product === "indirect-visibility"
      ),
      host: window.rendererDevTools.report()
    };
  });
  report.steps.push({ name, evidence });
  await page.screenshot({ path: resolve(out, name + ".png") });
  await save();
};
try {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto(host + "/integrated/dungeon-warkarma-texture-compression/index.html?devtools=1", {
    waitUntil: "domcontentloaded"
  });
  await page.waitForFunction(
    () =>
      window.rendererDevTools?.report().load.fullQualityMs != null ||
      window.rendererDevTools?.report().failure,
    null,
    { timeout: 180000, polling: 1000 }
  );
  assert.equal(await page.evaluate(() => window.rendererDevTools.report().asset.triangles), 86875);
  for (const mode of ["fast", "performance", "directional", "reference"]) {
    await page.evaluate((aoMode) => window.rendererDevTools.setEffects({ aoMode }), mode);
    await snapshot("dungeon-default-" + mode);
  }
  await page.evaluate(() => window.rendererDevTools.setCamera([6, 9, 12], [2.336, 7.058, -0.518]));
  for (const mode of ["reference", "directional", "performance", "fast"]) {
    await page.evaluate((aoMode) => window.rendererDevTools.setEffects({ aoMode }), mode);
    await snapshot("dungeon-interior-" + mode);
  }
  await page.evaluate(() => window.rendererDevTools.setEffects({ ao: false }));
  await snapshot("dungeon-interior-off");
  await page.evaluate(() => window.rendererDevTools.setEffects({ ao: true, aoMode: "fast" }));
  await page.setViewportSize({ width: 1281, height: 721 });
  await snapshot("dungeon-odd-fast");
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.evaluate(() => window.rendererDevTools.setEffects({ renderScale: 0.73 }));
  await snapshot("dungeon-scale-fast");
  await page.evaluate(() => window.rendererDevTools.setEffects({ renderScale: 1 }));
  for (const mode of ["reference", "fast", "reference", "fast"]) {
    await page.evaluate((aoMode) => window.rendererDevTools.setEffects({ aoMode }), mode);
    await frames(10);
  }
  await snapshot("dungeon-repeated-return-fast");
  await page.evaluate(async () => {
    await window.rendererDevTools.release();
  });
  report.dungeonReleased = true;
  await page.goto(host + "/integrated/xegtao-lab/index.html?devtools=1", {
    waitUntil: "domcontentloaded"
  });
  await page.waitForFunction(
    () => window.rendererDevTools?.report().ready || window.rendererDevTools?.report().failure,
    null,
    { timeout: 180000, polling: 500 }
  );
  for (const mode of ["fast", "performance", "directional", "reference"]) {
    await page.evaluate((aoMode) => {
      window.rendererDevTools.setEffects({ aoMode });
      window.rendererDevTools.inspectRenderer().render_debug_view = "ambient-occlusion";
    }, mode);
    await snapshot("lab-AO-" + mode);
  }
  await page.evaluate(async () => {
    await window.rendererDevTools.release();
  });
  await page.goto(host + "/modules/xegtao-living-room/index.html?devtools=1", {
    waitUntil: "domcontentloaded"
  });
  await page.waitForFunction(
    () => window.rendererDevTools?.report().ready || window.rendererDevTools?.report().failure,
    null,
    { timeout: 180000, polling: 500 }
  );
  for (const mode of ["fast", "reference"]) {
    await page.evaluate((aoMode) => window.rendererDevTools.setEffects({ aoMode }), mode);
    await snapshot("living-room-" + mode);
  }
  await page.evaluate(async () => {
    await window.rendererDevTools.release();
  });
  assert.deepEqual(report.errors, []);
  report.complete = true;
} catch (error) {
  report.failure = { message: String(error), stack: error.stack };
  process.exitCode = 1;
} finally {
  await save();
  await run.close();
  console.log(
    JSON.stringify({
      complete: report.complete,
      steps: report.steps.length,
      failure: report.failure,
      errors: report.errors
    })
  );
}
