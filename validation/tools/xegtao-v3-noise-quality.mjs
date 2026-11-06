import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../tools/gpu-oracle/browser.mjs";
const out = resolve(process.env.EENGINE_AO_QUALITY_OUT ?? ".local/validation/xegtao-v3/noise-quality");
await mkdir(out, { recursive: true });
const run = await launchChrome({
  chromium,
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true
});
const p = run.page,
  report = { errors: [], captures: [] };
p.on("pageerror", (e) => report.errors.push(String(e)));
p.on("console", (m) => {
  if (m.type() === "error") report.errors.push(m.text());
});
try {
  if (process.env.EENGINE_AO_COMPARE_BASELINE === "1") {
    await p.addInitScript(() => {
      const original = GPUDevice.prototype.createShaderModule;
      GPUDevice.prototype.createShaderModule = function (descriptor) {
        const code = descriptor.code.replace(
          /\/\/ A fixed 3x3 work-grid[\s\S]*?\n  var visibility/,
          "let noise = xe_noise(pixel);\n  var visibility"
        );
        return original.call(this, { ...descriptor, code });
      };
    });
  }
  await p.setViewportSize({ width: 1920, height: 1080 });
  await p.goto(
    "http://localhost:5173/modules/xegtao-living-room/index.html?devtools=1" +
      (process.env.EENGINE_AO_BOOK === "1" ? "&book=1" : "")
  );
  await p.waitForFunction(() => window.__aoRoom?.report().ready || window.__aoRoom?.report().failure, null, {
    timeout: 180000
  });
  await p.evaluate(() => {
    const r = window.rendererDevTools.inspectRenderer();
    r.setAmbientOcclusionSettings({ radiusMeters: 0.5, finalValuePower: 2.2 });
    r.setFixedExposure(1);
    r.fsr3_enabled = true;
    r.temporal_jitter_enabled = true;
    const c = window.__aoRoom.report().camera;
    const book = new URLSearchParams(location.search).get("book") === "1";
    const position = c.position.map((v, i) => v + c.forward[i] * (book ? 1.8 : 2.8));
    const direction = book ? [-0.94, -0.09, -0.33] : c.forward;
    if (book) for (let i = 0; i < 3; i++) position[i] += direction[i] * 2.7;
    window.rendererDevTools.setCamera(
      position,
      position.map((v, i) => v + direction[i]),
      true
    );
  });
  for (const mode of ["fast", "reference", "fast"]) {
    await p.evaluate(
      (mode) => window.rendererDevTools.inspectRenderer().setAmbientOcclusionSettings({ mode }),
      mode
    );
    const first = await p.evaluate(() => window.rendererDevTools.status().frame);
    await p.waitForFunction((f) => window.rendererDevTools.status().frame > f + 160, first, {
      timeout: 120000
    });
    const name = mode + "-" + report.captures.length;
    await p.screenshot({ path: resolve(out, name + ".png") });
    report.captures.push({ name, host: await p.evaluate(() => window.__aoRoom.report()) });
  }
  await p.evaluate(() =>
    window.rendererDevTools.beginCapture({ frames: 64, warmup: 30, timestampEveryAttempts: 1 })
  );
  await p.waitForFunction(
    () => ["finalized", "partial"].includes(window.rendererDevTools.status().capture.state),
    null,
    { timeout: 120000 }
  );
  const capture = await p.evaluate(() => window.rendererDevTools.capture());
  await writeFile(resolve(out, "capture.json"), JSON.stringify(capture));
  await p.evaluate(() => {
    window.rendererDevTools.releaseCapture();
    window.rendererDevTools.select({ enabled: false });
  });
  const first = await p.evaluate(() => ({
    frame: window.rendererDevTools.status().frame,
    time: performance.now()
  }));
  await p.waitForTimeout(3000);
  const end = await p.evaluate(() => ({
    frame: window.rendererDevTools.status().frame,
    time: performance.now(),
    memory: window.rendererDevTools.inspectRenderer().memoryEvidence()
  }));
  report.fps = ((end.frame - first.frame) * 1000) / (end.time - first.time);
  report.memory = end.memory;
  await p.evaluate(() => window.rendererDevTools.release());
  report.complete = true;
} catch (e) {
  report.failure = String(e.stack ?? e);
  process.exitCode = 1;
} finally {
  await writeFile(resolve(out, "report.json"), JSON.stringify(report, null, 2));
  await run.close();
  console.log(JSON.stringify({ complete: report.complete, failure: report.failure, errors: report.errors }));
}
