import { chromium } from "../validation/node_modules/playwright-core/index.mjs";
import { launchChrome } from "./gpu-oracle/browser.mjs";
import { mkdir, writeFile } from "node:fs/promises";

const name = process.argv[2] ?? "diagnostic";
if (!/^[a-z0-9-]+$/.test(name)) {
  throw new Error("Use a plain run name");
}
const flags = new Set(process.argv.slice(3));
if ([...flags].some((flag) => !["--window"].includes(flag))) {
  throw new Error("Options: --window. Historical owner replacement is retired.");
}
const output = new URL("../.local/bistro-texture-compression/", import.meta.url);
await mkdir(output, { recursive: true });
const run = await launchChrome({
  chromium,
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: !flags.has("--window"),
  extraArgs: ["--enable-unsafe-webgpu"]
});
const errors = [],
  samples = [];
const { page } = run;
try {
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") {
      errors.push(message.text());
    }
  });
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto("http://127.0.0.1:5174/integrated/bistro-texture-compression/?mode=cooked&devtools=1&gi=0&renderScale=1&exposure=fixed");
  await page.waitForFunction(
    () =>
      window.rendererDevTools?.report().load.fullQualityMs != null ||
      window.rendererDevTools?.report().failure,
    null,
    { timeout: 240000 }
  );
  if (await page.evaluate(() => window.rendererDevTools.report().failure)) {
    throw new Error("Bistro load failed");
  }
  for (const admissionProfile of ["latency", "throughput"]) {
    for (const enabled of [false, true]) {
      await page.evaluate(
        (options) => {
          window.rendererDevTools.setEffects({ admissionProfile: options.admissionProfile });
          window.rendererDevTools.select({ enabled: false });
        },
        { admissionProfile }
      );
      const first = await page.evaluate(() => window.rendererDevTools.status().frame);
      await page.waitForFunction((n) => window.rendererDevTools.status().frame >= n + 60, first, {
        timeout: 120000
      });
      const before = await page.evaluate(() => window.rendererDevTools.report());
      let capture = null;
      if (enabled) {
        await page.evaluate(() => window.rendererDevTools.beginCapture({ frames: 120 }));
        await page.waitForFunction(
          () => ["finalized", "partial"].includes(window.rendererDevTools.status().capture?.state),
          null,
          { timeout: 120000 }
        );
        capture = await page.evaluate(() => window.rendererDevTools.capture());
        if (capture.capture.state !== "finalized") {
          throw new Error("Incomplete scheduling capture");
        }
        await page.evaluate(() => window.rendererDevTools.releaseCapture());
      } else {
        const first = await page.evaluate(() => window.rendererDevTools.status().frame);
        await page.waitForFunction((n) => window.rendererDevTools.status().frame >= n + 120, first, {
          timeout: 120000
        });
      }
      samples.push({
        admissionProfile,
        mode: enabled ? "capture" : "off",
        before,
        report: await page.evaluate(() => window.rendererDevTools.report()),
        host: await page.evaluate(() => window.rendererDevTools.observations()),
        capture
      });
      if (errors.length) {
        throw new Error(errors.join("\n"));
      }
    }
  }
  await page.evaluate(() => window.rendererDevTools.release());
  const release = await page.evaluate(() => window.rendererDevTools.report().teardown);
  if (!release.textureOwnerZero || release.geometry.totalBytes !== 0) {
    throw new Error("Scene owner leak");
  }
} finally {
  await writeFile(
    new URL(`scheduling-${name}.json`, output),
    JSON.stringify(
      {
        schema: "bistro-scheduling-v2",
        chrome: run.chromeVersion,
        samples,
        errors,
        coverage: "Canonical native scopes; no GPU elapsed-frame or source-replaced owner baseline"
      },
      null,
      2
    )
  );
  await run.close();
}
