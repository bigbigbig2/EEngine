import { chromium } from "playwright-core";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { installVsmAuditObserver } from "./observer.mjs";
const directory = resolve(import.meta.dirname, "../../../.local/validation/vsm-audit-2026-11-11");
await mkdir(directory, { recursive: true });
const browser = await chromium.launch({
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true,
  args: ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist"]
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.setDefaultTimeout(180000);
const result = { errors: [], runs: [], observations: [] };
page.on("pageerror", (error) => result.errors.push(error.message));
page.on("console", (message) => {
  if (message.type() === "error") result.errors.push(message.text());
});
await page.addInitScript(installVsmAuditObserver);
const save = () => writeFile(resolve(directory, "followup.json"), JSON.stringify(result, null, 2));
const tick = async (frames = 8) => {
  const before = await page.evaluate(() => window.vsmLab.report().submission.renderedFrameCount);
  await page.waitForFunction(
    ([before, frames]) => window.vsmLab.report().submission.renderedFrameCount >= before + frames,
    [before, frames]
  );
};
async function observe(name, hdr = true, full = true) {
  const data = await page.evaluate((options) => window.vsmAuditObserver.read(options), { hdr, full });
  if (data.hdr) {
    await writeFile(resolve(directory, `${name}.rgba16`), Buffer.from(data.hdr.base64, "base64"));
    data.hdr = { ...data.hdr, base64: undefined, file: `${name}.rgba16` };
  }
  await writeFile(
    resolve(directory, `${name}-gpu.json`),
    JSON.stringify({ report: data.sourceReport, ...data })
  );
  await page.screenshot({ path: resolve(directory, `${name}.png`) });
  result.observations.push(name);
  await save();
  return data;
}
async function measured(name, frames = 120) {
  const measured = await page.evaluate((frames) => window.vsmLab.capture({ frames, warmup: 32 }), frames);
  await writeFile(resolve(directory, `${name}.json`), JSON.stringify(measured));
  result.runs.push({
    name,
    summary: measured.summary,
    conditions: measured.conditions,
    cpu: measured.cpuRenderCallMs
  });
  await save();
  return measured;
}
try {
  await page.goto(
    "http://127.0.0.1:5173/modules/vsm-lab/index.html?profile=isolated&suite=contact&devtools=0"
  );
  await page.waitForFunction(() => window.vsmLab?.report().submission?.renderedFrameCount > 5);
  result.adapter = await page.evaluate(() => {
    const info = window.vsmAuditObserver.adapter.info;
    return {
      vendor: info.vendor,
      architecture: info.architecture,
      description: info.description,
      device: info.device,
      isFallback: info.isFallbackAdapter,
      features: [...window.vsmAuditObserver.device.features]
    };
  });
  await measured("static-contact-corrected");
  await observe("static-contact-corrected");
  for (const budget of [16, 64, 256]) {
    await page.evaluate((budget) => {
      window.vsmLab.setCameraPreset("hero");
      window.vsmLab.setVsmSettings({ filterMode: "stable-pcf", dirtyPageBudget: budget });
    }, budget);
    await measured(`warm-static-budget-${budget}`, 24);
    await page.evaluate(() => window.vsmLab.setMotion("caster"));
    await tick(10);
    await observe(`moving-${budget}-early`);
    await tick(90);
    await observe(`moving-${budget}-positive-peak`);
    await tick(100);
    await observe(`moving-${budget}-negative`);
    await tick(90);
    await observe(`moving-${budget}-negative-peak`);
    await page.evaluate(() => window.vsmLab.setMotion("static"));
    await tick(150);
    await observe(`moving-${budget}-recovered`);
  }
  await page.evaluate(() => {
    window.vsmLab.setCameraPreset("hero");
    window.vsmLab.setVsmSettings({
      filterMode: "soft-pcss",
      lightSize: 1,
      debugView: "visibility",
      dirtyPageBudget: 64
    });
  });
  await tick(100);
  for (const size of [0, 0.1, 0.5, 1, 4]) {
    await page.evaluate((size) => window.vsmLab.setVsmSettings({ lightSize: size }), size);
    await tick(100);
    await observe(`quality-pcss-size-${size}`);
  }
  await page.evaluate(() => window.vsmLab.setSuite("thin"));
  await page.evaluate(() => {
    window.vsmLab.setCameraPreset("close-up");
    window.vsmLab.setVsmSettings({ filterMode: "soft-pcss", lightSize: 1, debugView: "visibility" });
  });
  await tick(100);
  await observe("quality-thin-pcss-repeat");
  await page.evaluate(() => window.vsmLab.setVsmSettings({ debugView: "none", filterMode: "stable-pcf" }));
  const rendererInfo = await page.evaluate(() => {
    const renderer = window.vsmLab.devtools().inspectRenderer();
    return {
      exposure: renderer.fixedExposure,
      graph: renderer.mainFrameGraphEvidence(),
      memory: renderer.memoryEvidence()
    };
  });
  result.renderer = rendererInfo;
  for (const budget of [16, 64, 256]) {
    await page.evaluate((budget) => window.vsmLab.setVsmSettings({ dirtyPageBudget: budget }), budget);
    await tick(120);
    await page.evaluate(() => {
      window.vsmLab
        .devtools()
        .beginCapture({ frames: 240, warmup: 0, vsmHeaders: true, geometryHeaders: true });
      window.vsmLab.devtools().inspectRenderer().invalidateVsmPages();
    });
    await page.waitForFunction(() =>
      ["finalized", "partial"].includes(window.vsmLab.devtools().status().capture?.state)
    );
    const capture = await page.evaluate(() => window.vsmLab.devtools().capture());
    await writeFile(resolve(directory, `rebuild-${budget}.json`), JSON.stringify(capture));
    result.runs.push({ name: `rebuild-${budget}`, state: capture.capture.state });
    await save();
  }
  await page.evaluate(() => window.vsmLab.release());
  result.retired = await page.evaluate(() => ({ liveBufferBytes: window.vsmAuditObserver.liveBufferBytes }));
} catch (error) {
  result.fatal = error.stack;
  console.error(error);
} finally {
  await save();
  await browser.close();
}
console.log("followup complete", result.errors.length, result.fatal ?? "");
