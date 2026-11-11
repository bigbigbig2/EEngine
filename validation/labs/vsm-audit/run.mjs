import { chromium } from "playwright-core";
import { mkdir, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { installVsmAuditObserver } from "./observer.mjs";

const root = resolve(import.meta.dirname, "../../..");
const output = resolve(root, ".local/validation/vsm-audit-2026-11-11");
await mkdir(output, { recursive: true });
const browser = await chromium.launch({
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true,
  args: ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist"]
});
const results = {
  date: new Date().toISOString(),
  browser: browser.version(),
  viewport: [1280, 720],
  revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
  dirty: execFileSync("git", ["status", "--short"], { cwd: root, encoding: "utf8" }),
  errors: [],
  runs: [],
  observations: []
};
const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
page.setDefaultTimeout(180000);
page.on("pageerror", (error) => results.errors.push({ type: "page", message: error.message }));
page.on("console", (message) => {
  if (message.type() === "error") results.errors.push({ type: "console", message: message.text() });
});
page.on("response", (response) => {
  if (response.status() >= 400)
    results.errors.push({ type: "http", url: response.url(), status: response.status() });
});
await page.addInitScript(installVsmAuditObserver);
const save = () => writeFile(resolve(output, "results.json"), JSON.stringify(results, null, 2));
const tick = async (frames = 8) => {
  const before = await page.evaluate(() => window.vsmLab.report().submission.renderedFrameCount);
  await page.waitForFunction(
    ([before, frames]) => window.vsmLab.report().submission.renderedFrameCount >= before + frames,
    [before, frames]
  );
};
async function load(suite = "contact", profile = "isolated") {
  await page.goto(
    `http://127.0.0.1:5173/modules/vsm-lab/index.html?suite=${suite}&profile=${profile}&devtools=0`
  );
  await page.waitForFunction(
    () => window.vsmLab?.report().submission?.renderedFrameCount > 5 || window.vsmLab?.report().error
  );
  const report = await page.evaluate(() => window.vsmLab.report());
  if (report.error) throw new Error(report.error);
  await page.evaluate(() => {
    document.querySelector(".example-debug-panel")?.remove();
  });
}
async function capture(name, frames = 120) {
  console.log("capture", name);
  try {
    const measurement = await page.evaluate(
      (frames) => window.vsmLab.capture({ frames, warmup: 32 }),
      frames
    );
    const path = `${name}.json`;
    await writeFile(resolve(output, path), JSON.stringify(measurement));
    results.runs.push({
      name,
      file: path,
      conditions: measurement.conditions,
      parityHash: measurement.parityHash,
      configurationHash: measurement.configurationHash,
      summary: measurement.summary,
      cpu: measurement.cpuRenderCallMs,
      refinementAfter: measurement.refinementAfter,
      resources: measurement.resources
    });
    await save();
    console.log(
      name,
      JSON.stringify({
        gpu: measurement.summary.commandMs,
        producer: measurement.summary.vsmProducerScopeSumMs,
        dirty: measurement.summary.counters[1]
      })
    );
    return measurement;
  } catch (error) {
    results.runs.push({
      name,
      error: error.message,
      report: await page.evaluate(() => window.vsmLab.report())
    });
    await save();
    console.log("FAILED", name, error.message);
    return null;
  }
}
async function observe(name, hdr = true, full = false) {
  const observed = await page.evaluate((options) => window.vsmAuditObserver.read(options), { hdr, full });
  const report = await page.evaluate(() => window.vsmLab.report());
  if (observed.hdr) {
    await writeFile(resolve(output, `${name}.rgba16`), Buffer.from(observed.hdr.base64, "base64"));
    observed.hdr = { ...observed.hdr, base64: undefined, file: `${name}.rgba16` };
  }
  await writeFile(resolve(output, `${name}-gpu.json`), JSON.stringify({ report, ...observed }));
  results.observations.push({ name, file: `${name}-gpu.json`, hdr: observed.hdr });
  await page.screenshot({ path: resolve(output, `${name}.png`), animations: "disabled" });
  await save();
  return observed;
}
try {
  await load();
  results.adapter = await page.evaluate(() => ({
    info: window.vsmAuditObserver.adapter.info.toJSON?.() ?? {
      vendor: window.vsmAuditObserver.adapter.info.vendor,
      architecture: window.vsmAuditObserver.adapter.info.architecture,
      device: window.vsmAuditObserver.adapter.info.device,
      description: window.vsmAuditObserver.adapter.info.description
    },
    features: [...window.vsmAuditObserver.device.features]
  }));
  results.gpuSystem = await page.evaluate(async () => {
    const gl = document.createElement("canvas").getContext("webgl");
    const ext = gl?.getExtension("WEBGL_debug_renderer_info");
    return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : null;
  });
  for (const suite of [
    "ground-only",
    "contact",
    "thin",
    "overlap",
    "offscreen",
    "clip-ladder",
    "page-grid",
    "scale"
  ]) {
    await page.evaluate((suite) => window.vsmLab.setSuite(suite), suite);
    if (suite === "scale") await page.evaluate(() => window.vsmLab.setSuite("scale", 128));
    await page.evaluate(() => {
      window.vsmLab.setCameraPreset("hero");
      window.vsmLab.setShadows(true);
      window.vsmLab.setVsmSettings({ filterMode: "stable-pcf", dirtyPageBudget: 64, debugView: "none" });
    });
    await capture(`static-${suite}`, 120);
    await observe(`static-${suite}`, true, true);
  }
  await page.evaluate(() => window.vsmLab.setSuite("contact"));
  await page.evaluate(() => window.vsmLab.setCameraPreset("close-up"));
  for (const mode of ["stable-pcf", "point", "point", "stable-pcf"]) {
    await page.evaluate((mode) => window.vsmLab.setVsmSettings({ filterMode: mode }), mode);
    await capture(`filter-abba-${results.runs.length}-${mode}`, 120);
  }
  await page.evaluate(() => window.vsmLab.setVsmSettings({ filterMode: "stable-pcf" }));
  for (const enabled of [true, false, false, true]) {
    await page.evaluate((enabled) => window.vsmLab.setShadows(enabled), enabled);
    await capture(`shadow-abba-${results.runs.length}-${enabled}`, 120);
  }
  await page.evaluate(() => {
    window.vsmLab.setShadows(true);
    window.vsmLab.setCameraPreset("hero");
  });
  for (const size of [0, 0.5, 1, 4]) {
    await page.evaluate(
      (size) => window.vsmLab.setVsmSettings({ filterMode: "soft-pcss", lightSize: size }),
      size
    );
    await capture(`pcss-${size}`, 120);
    await observe(`pcss-${size}`, true, true);
  }
  await page.evaluate(() => window.vsmLab.setVsmSettings({ filterMode: "stable-pcf", lightSize: 1 }));
  for (const suite of ["contact", "thin", "overlap", "offscreen"]) {
    await page.evaluate((suite) => window.vsmLab.setSuite(suite), suite);
    await page.evaluate(() => window.vsmLab.setCameraPreset("close-up"));
    for (const mode of ["point", "stable-pcf", "soft-pcss"]) {
      await page.evaluate(
        (mode) => window.vsmLab.setVsmSettings({ filterMode: mode, lightSize: 1, debugView: "visibility" }),
        mode
      );
      await tick(80);
      await observe(`quality-${suite}-${mode}`, true, true);
    }
    await page.evaluate(() =>
      window.vsmLab.setVsmSettings({ filterMode: "stable-pcf", debugView: "page-state" })
    );
    await tick(12);
    await observe(`pages-${suite}`, true);
    await page.evaluate(() => window.vsmLab.setVsmSettings({ debugView: "none" }));
  }
  await page.evaluate(() => window.vsmLab.setSuite("motion"));
  for (const budget of [16, 64, 256]) {
    await page.evaluate((budget) => {
      window.vsmLab.setVsmSettings({ dirtyPageBudget: budget });
      window.vsmLab.setCameraPreset("hero");
      window.vsmLab.setMotion("caster");
    }, budget);
    await capture(`motion-budget-${budget}`, 120);
    await observe(`motion-budget-${budget}-stopped`, true, true);
    await page.evaluate(() => window.vsmLab.setVsmSettings({ debugView: "page-state" }));
    await tick(4);
    await observe(`motion-budget-${budget}-pages`, true, true);
    await page.evaluate(() => window.vsmLab.setVsmSettings({ debugView: "none" }));
  }
  await page.evaluate(() => {
    window.vsmLab.setVsmSettings({ dirtyPageBudget: 64 });
    window.vsmLab.setCameraPreset("hero");
    window.vsmLab.setMotion("orbit");
  });
  await capture("orbit-budget-64", 120);
  await page.evaluate(() => {
    window.vsmLab.setCameraPreset("hero");
    window.vsmLab.setMotion("dolly");
  });
  await capture("dolly-budget-64", 120);
  await page.evaluate(() => {
    window.vsmLab.setCameraPreset("hero");
    window.vsmLab.setProfile("parity");
  });
  await capture("parity-static", 120);
  await page.evaluate(() => window.vsmLab.setMotion("caster"));
  await capture("parity-motion", 120);
  await observe("parity-motion-stopped", true, true);
  results.shaders = await page.evaluate(() =>
    window.vsmAuditObserver.shaders.map((shader) => ({ label: shader.label, bytes: shader.code.length }))
  );
  results.beforeRelease = await page.evaluate(() => ({
    report: window.vsmLab.report(),
    liveBufferBytes: window.vsmAuditObserver.liveBufferBytes
  }));
  await page.evaluate(() => window.vsmLab.release());
  results.afterRelease = await page.evaluate(() => ({
    liveBufferBytes: window.vsmAuditObserver.liveBufferBytes,
    destroyedBuffers: window.vsmAuditObserver.destroyedBuffers
  }));
} catch (error) {
  results.fatal = error.stack;
  console.error(error);
} finally {
  await save();
  await browser.close();
}
console.log("OUTPUT", output, "errors", results.errors.length);
