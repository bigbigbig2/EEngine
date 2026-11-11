import { chromium } from "playwright-core";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { installVsmAuditObserver } from "./observer.mjs";
const directory = resolve(import.meta.dirname, "../../../.local/validation/vsm-audit-2026-11-11");
const browser = await chromium.launch({
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true,
  args: ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist"]
});
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
page.setDefaultTimeout(180000);
await page.addInitScript(installVsmAuditObserver);
const result = { errors: [], runs: [], release: null };
page.on("pageerror", (error) => result.errors.push(error.message));
page.on("console", (message) => {
  if (message.type() === "error") result.errors.push(message.text());
});
try {
  await page.goto(
    "http://127.0.0.1:5173/modules/vsm-lab/index.html?suite=contact&profile=isolated&devtools=0"
  );
  await page.waitForFunction(() => window.vsmLab?.report().submission?.renderedFrameCount > 5);
  for (const [filter, enabled] of [
    ["stable-pcf", true],
    ["stable-pcf", false],
    ["stable-pcf", false],
    ["stable-pcf", true],
    ["soft-pcss", true]
  ]) {
    await page.evaluate(
      ([filter, enabled]) => {
        window.vsmLab.setVsmSettings({ filterMode: filter });
        window.vsmLab.setShadows(enabled);
      },
      [filter, enabled]
    );
    const measurement = await page.evaluate(() => window.vsmLab.capture({ frames: 120, warmup: 32 }));
    const name = `1080-${result.runs.length}-${filter}-${enabled}`;
    await writeFile(resolve(directory, `${name}.json`), JSON.stringify(measurement));
    result.runs.push({
      name,
      summary: measurement.summary,
      cpu: measurement.cpuRenderCallMs,
      conditions: measurement.conditions
    });
    console.log(name, measurement.summary.commandMs);
  }
  for (const suite of ["thin", "ground-only", "scale", "contact", "page-grid", "contact"]) {
    await page.evaluate((suite) => window.vsmLab.setSuite(suite), suite);
    await page.waitForFunction(() => window.vsmLab.report().firstRenderedAtMs !== null);
  }
  await page.evaluate(() => window.vsmLab.release());
  result.release = await page.evaluate(() => ({
    bytes: window.vsmAuditObserver.liveBufferBytes,
    buffers: [...window.vsmAuditObserver.liveBuffers.values()]
  }));
} catch (error) {
  result.fatal = error.stack;
} finally {
  await writeFile(resolve(directory, "resolution.json"), JSON.stringify(result, null, 2));
  await browser.close();
}
console.log(result.release, result.errors, result.fatal ?? "");
