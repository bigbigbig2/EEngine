import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createServer, loadConfigFromFile } from "../../../examples/node_modules/vite/dist/node/index.js";
import { chromium } from "../../../validation/node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
const root = resolve(import.meta.dirname, "../../.."),
  output = resolve(root, ".local/surfel-gi-v2/demo");
await mkdir(output, { recursive: true });
const config = await loadConfigFromFile(
  { command: "serve", mode: "development" },
  resolve(root, "examples/modules/surfel-gi/vite.config.ts")
);
const server = await createServer({
  ...config.config,
  configFile: false,
  server: { ...config.config.server, host: "127.0.0.1", strictPort: true }
});
let chrome;
const result = { passed: false, errors: [], scenes: [] };
try {
  await server.listen();
  chrome = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: true,
    extraArgs: ["--enable-unsafe-webgpu", "--force-device-scale-factor=1"]
  });
  const page = chrome.page;
  await page.setViewportSize({ width: 1100, height: 700 });
  page.on("pageerror", (e) => result.errors.push(e.stack ?? String(e)));
  await page.goto("http://127.0.0.1:5183/modules/surfel-gi/index.html");
  const wait = async (target) => {
    await page.waitForFunction(
      (t) => {
        const r = window.surfelGiDemo?.report();
        return (r?.ready && !r.busy && r.frames >= t) || document.querySelector("#error")?.textContent;
      },
      target,
      { timeout: 180000 }
    );
    assert.equal(await page.locator("#error").textContent(), "");
  };
  await wait(40);
  for (const scene of ["cornell", "showcase", "thin-geometry"]) {
    if (scene !== "cornell") {
      const before = await page.evaluate(() => window.surfelGiDemo.report().frames);
      await page.selectOption("#scene", scene);
      await wait(before + 40);
    }
    const snapshot = await page.evaluate(() => window.surfelGiDemo.report());
    assert.ok(snapshot.cache?.frames.some((x) => x > 0));
    await page.screenshot({ path: resolve(output, scene + ".png") });
    result.scenes.push(snapshot);
  }
  await page.click("#capture");
  await page.waitForFunction(() => document.querySelector("#timings").textContent.startsWith("P50"), {
    timeout: 180000
  });
  result.timings = await page.locator("#timings").textContent();
  const before = await page.evaluate(() => window.surfelGiDemo.report().frames);
  await page.check("#dynamic-light");
  await page.check("#rigid-motion");
  await wait(before + 4);
  await page.uncheck("#dynamic-light");
  await page.uncheck("#rigid-motion");
  await page.selectOption("#debug", "radial-depth");
  await wait(before + 6);
  await page.screenshot({ path: resolve(output, "radial-debug.png") });
  await page.evaluate(() => window.surfelGiDemo.release());
  assert.equal(await page.evaluate(() => window.surfelGiDemo.report().disposed), true);
  assert.deepEqual(result.errors, []);
  result.passed = true;
} catch (e) {
  result.error = e.stack ?? String(e);
  throw e;
} finally {
  await writeFile(resolve(output, "result.json"), JSON.stringify(result, null, 2));
  await chrome?.close();
  await server.close();
}
