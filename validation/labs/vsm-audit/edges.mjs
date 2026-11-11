import { chromium } from "playwright-core";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { installVsmAuditObserver } from "./observer.mjs";
const directory = resolve(import.meta.dirname, "../../../.local/validation/vsm-audit-2026-11-11", process.env.VSM_REPAIR_OUTPUT ?? "");
await mkdir(directory, { recursive: true });
const browser = await chromium.launch({
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true,
  args: ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist"]
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.setDefaultTimeout(180000);
await page.addInitScript(installVsmAuditObserver);
const result = { errors: [], observations: [] };
page.on("pageerror", (error) => result.errors.push(error.message));
page.on("console", (message) => {
  if (message.type() === "error") result.errors.push(message.text());
});
const tick = async (frames = 90) => {
  const before = await page.evaluate(() => window.vsmLab.report().submission.renderedFrameCount);
  await page.waitForFunction(
    ([before, frames]) => window.vsmLab.report().submission.renderedFrameCount >= before + frames,
    [before, frames]
  );
};
async function observe(name) {
  const data = await page.evaluate(() => window.vsmAuditObserver.read({ hdr: true, full: true }));
  await writeFile(resolve(directory, `${name}.rgba16`), Buffer.from(data.hdr.base64, "base64"));
  data.hdr = { ...data.hdr, base64: undefined, file: `${name}.rgba16` };
  await writeFile(
    resolve(directory, `${name}-gpu.json`),
    JSON.stringify({ report: data.sourceReport, ...data })
  );
  await page.screenshot({ path: resolve(directory, `${name}.png`) });
  result.observations.push(name);
}
try {
  await page.goto(
    "http://127.0.0.1:5173/modules/vsm-lab/index.html?suite=contact&profile=isolated&devtools=0"
  );
  await page.waitForFunction(() => window.vsmLab?.report().submission?.renderedFrameCount > 5);
  await page.evaluate(() => window.vsmLab.setCameraPreset("close-up"));
  for (const bias of [0, 1, 2, 8]) {
    await page.evaluate(
      (bias) =>
        window.vsmLab.setVsmSettings({
          filterMode: "stable-pcf",
          depthBiasTexels: bias,
          angularBiasTexels: bias,
          debugView: "visibility"
        }),
      bias
    );
    await tick();
    await observe(`quality-bias-${bias}`);
  }
  await page.evaluate(() => window.vsmLab.setVsmSettings({ depthBiasTexels: 1, angularBiasTexels: 1 }));
  for (const elevation of [5, 15, 42]) {
    await page.evaluate((elevation) => {
      const scene = window.vsmLab.devtools().inspectRenderer().defaultView.scene;
      const azimuth = (125 * Math.PI) / 180,
        angle = (elevation * Math.PI) / 180;
      scene.physical_environment.setSun(
        [Math.sin(azimuth) * Math.cos(angle), Math.sin(angle), Math.cos(azimuth) * Math.cos(angle)],
        [2.08, 2.96, 3.2]
      );
    }, elevation);
    await tick(200);
    await observe(`quality-sun-${elevation}`);
  }
  await page.evaluate(() => window.vsmLab.setSuite("clip-ladder"));
  await page.evaluate(() =>
    window.vsmLab.setVsmSettings({ debugView: "clip-level", filterMode: "stable-pcf" })
  );
  for (const distance of [6, 12, 24, 48]) {
    await page.evaluate(
      (distance) => window.vsmLab.devtools().setCamera([4, 3, distance], [0, 0.5, -16], true),
      distance
    );
    await tick(100);
    await observe(`clip-distance-${distance}`);
  }
  await page.evaluate(() => window.vsmLab.release());
} catch (error) {
  result.fatal = error.stack;
} finally {
  await writeFile(resolve(directory, "edges.json"), JSON.stringify(result, null, 2));
  await browser.close();
}
console.log(result.observations, result.errors, result.fatal ?? "");
