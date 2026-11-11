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
await page.addInitScript(installVsmAuditObserver);
const result = { errors: [], runs: [], observations: [] };
page.on("pageerror", (error) => result.errors.push(error.message));
page.on("console", (message) => {
  if (message.type() === "error") result.errors.push(message.text());
});
const save = () => writeFile(resolve(directory, "controlled.json"), JSON.stringify(result, null, 2));
const tick = async (frames = 8) => {
  const before = await page.evaluate(() => window.vsmLab.report().submission.renderedFrameCount);
  await page.waitForFunction(
    ([before, frames]) => window.vsmLab.report().submission.renderedFrameCount >= before + frames,
    [before, frames]
  );
};
async function load(suite = "motion") {
  await page.goto(
    `http://127.0.0.1:5173/modules/vsm-lab/index.html?profile=isolated&suite=${suite}&devtools=0`
  );
  await page.waitForFunction(() => window.vsmLab?.report().submission?.renderedFrameCount > 5);
}
async function capture(name, motion = false) {
  await page.evaluate((motion) => {
    if (motion) window.vsmLab.setMotion("caster");
  }, motion);
  const measured = await page.evaluate(() => window.vsmLab.capture({ frames: 120, warmup: 32 }));
  await writeFile(resolve(directory, `${name}.json`), JSON.stringify(measured));
  result.runs.push({
    name,
    summary: measured.summary,
    conditions: measured.conditions,
    cpu: measured.cpuRenderCallMs
  });
  await save();
  console.log(name, measured.summary.commandMs, measured.summary.counters[1]);
}
async function observe(name, hdr = true) {
  const data = await page.evaluate((hdr) => window.vsmAuditObserver.read({ hdr, full: true }), hdr);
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
try {
  for (const budget of [16, 64, 256]) {
    await load();
    await page.evaluate((budget) => window.vsmLab.setVsmSettings({ dirtyPageBudget: budget }), budget);
    await capture(`fresh-motion-${budget}`, true);
    await page.evaluate(() => window.vsmLab.setMotion("caster"));
    await tick(10);
    await observe(`fresh-moving-${budget}`);
    await page.evaluate(() => window.vsmLab.setMotion("static"));
    await tick(180);
    await page.evaluate(() => {
      window.vsmLab
        .devtools()
        .beginCapture({ frames: 120, warmup: 0, vsmHeaders: true, geometryHeaders: true });
      window.vsmLab.devtools().inspectRenderer().invalidateVsmPages();
    });
    await page.waitForFunction(() =>
      ["finalized", "partial"].includes(window.vsmLab.devtools().status().capture?.state)
    );
    const document = await page.evaluate(() => window.vsmLab.devtools().capture());
    await writeFile(resolve(directory, `rebuild-${budget}.json`), JSON.stringify(document));
    result.runs.push({ name: `rebuild-${budget}`, state: document.capture.state });
    await save();
    console.log("rebuild", budget);
    await page.evaluate(() => window.vsmLab.release());
    result.runs.push({
      name: `release-${budget}`,
      buffers: await page.evaluate(() => window.vsmAuditObserver.liveBufferBytes)
    });
  }
  await load("contact");
  await page.evaluate(() => window.vsmLab.setVsmSettings({ filterMode: "soft-pcss", lightSize: 1 }));
  await capture("pcss-origin");
  await page.evaluate(() => window.vsmLab.setVsmSettings({ debugView: "visibility" }));
  await tick(80);
  await observe("quality-pcss-depth-origin");
  const add = await page.evaluate(async () => {
    const { Mesh } = await import("/@fs/D:/code/EEngine - 副本/engine/src/index.ts");
    const renderer = window.vsmLab.devtools().inspectRenderer();
    const scene = renderer.defaultView.scene;
    const caster = scene.instances.nodes.find((node) => node.name === "Contact box / 1.2 m");
    const extra = Mesh.from(caster.geometry, caster.material);
    extra.position.set(100, 0.6, 100);
    extra.scale.set(1.2, 1.2, 1.2);
    extra.name = "Remote non-overlapping caster";
    scene.add(extra);
    return { count: scene.instances.nodes.length };
  });
  result.remote = add;
  await tick(200);
  await observe("quality-pcss-depth-remote");
  await page.evaluate(() => window.vsmLab.setVsmSettings({ debugView: "none", filterMode: "stable-pcf" }));
  await capture("pcf-remote");
  await page.evaluate(() => {
    window.vsmLab.setVsmSettings({ debugView: "page-state" });
    window.vsmLab.devtools().inspectRenderer().invalidateVsmPages();
  });
  await tick(2);
  await observe("page-rebuild-early");
  await tick(80);
  await observe("page-rebuild-recovered");
  await page.evaluate(() => window.vsmLab.release());
  result.retired = await page.evaluate(() => ({ liveBufferBytes: window.vsmAuditObserver.liveBufferBytes }));
} catch (error) {
  result.fatal = error.stack;
  console.error(error);
} finally {
  await save();
  await browser.close();
}
console.log("controlled complete", result.errors, result.fatal ?? "");
