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
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
await page.addInitScript(installVsmAuditObserver);
const result = { errors: [], frames: [] };
page.on("pageerror", (error) => result.errors.push(error.message));
try {
  await page.goto("http://127.0.0.1:5173/modules/vsm-lab/index.html?suite=thin&profile=parity&devtools=0");
  await page.waitForFunction(() => window.vsmLab?.report().submission?.renderedFrameCount > 5, undefined, {
    timeout: 120000
  });
  await page.evaluate(() => window.vsmLab.setVsmSettings({ filterMode: "soft-pcss", lightSize: 1 }));
  await page.evaluate(() => window.vsmLab.capture({ frames: 24, warmup: 32 }));
  for (let index = 0; index < 8; index++) {
    const data = await page.evaluate(() => window.vsmAuditObserver.read({ hdr: false, full: false }));
    const key = Object.keys(data.buffers).find((key) => key.endsWith("/pageConstants"));
    result.frames.push({
      frame: data.sourceReport.submission.renderedFrameCount,
      constants: data.buffers[key].words.slice(84, 88),
      settings: data.sourceReport.conditions.renderer
    });
  }
  await page.evaluate(() => window.vsmLab.release());
} catch (error) {
  result.fatal = error.stack;
} finally {
  await writeFile(resolve(directory, "temporal.json"), JSON.stringify(result, null, 2));
  await browser.close();
}
console.log(
  result.frames.map((frame) => ({ frame: frame.frame, control: frame.constants })),
  result.errors,
  result.fatal ?? ""
);
