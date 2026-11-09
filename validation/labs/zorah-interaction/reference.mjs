import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { startStaticServer } from "../../../tools/gpu-oracle/server.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

// Consume already frozen normal-frame depth, without repeating loading or cook.
// Large source ranges stream through node:http, never Playwright's JSON bridge.
const input = resolve(process.argv[2]);
const output = resolve(process.argv[3]);
await fs.mkdir(output, { recursive: false });
const save = (name, value) => fs.writeFile(resolve(output, name + ".json"), JSON.stringify(value, null, 2));
const { chromium } = createRequire(new URL("../../package.json", import.meta.url))("playwright-core");
const root = resolve(".");
const server = await startStaticServer({
  root,
  harnessRoot: resolve("tools/gpu-oracle"),
  allowPrefixes: [
    "validation/labs/zorah-interaction/",
    ".local/validation/nyx-zorah/extracted/",
    ".local/zorah-loading-pipeline-20261109/",
  ],
  vendorRoots: [resolve("engine/node_modules")],
});
let browser;
const errors = [];
try {
  browser = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: true,
    transport: "auto",
    extraArgs: ["--enable-unsafe-webgpu"],
  });
  const page = browser.page;
  page.on("pageerror", (error) => errors.push(String(error.stack ?? error)));
  page.on("console", (message) => {
    if (message.text().includes("source-reference")) console.log(message.text());
  });
  await page.goto(server.origin + "/validation/labs/zorah-interaction/reference.html");
  const captures = [];
  for (const name of ["initial", "turn-stop", "walk-stop", "return"]) {
    const capture = JSON.parse(await fs.readFile(resolve(input, name + "-depth.json"), "utf8"));
    captures.push({
      ...capture,
      actualDepthUrl:
        server.origin +
        "/" +
        resolve(input, name + "-depth.f32")
          .slice(root.length + 1)
          .replaceAll("\\", "/"),
    });
  }
  await save("input", {
    captures,
    productionBuild: JSON.parse(await fs.readFile(resolve(input, "build-before.json"), "utf8")),
    note: "Independent source raster on a separate device after production unloading; no FPS/present qualification.",
  });
  const result = await page.evaluate(async (captures) => {
    const { runSourceReference } = await import("/validation/labs/zorah-interaction/source-reference.mjs");
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (adapter.info.vendor !== "nvidia") throw new Error("Hardware NVIDIA required");
    const device = await adapter.requestDevice({ requiredLimits: { maxBufferSize: adapter.limits.maxBufferSize } });
    const errors = [];
    device.addEventListener("uncapturederror", (e) => errors.length < 8 && errors.push(e.error.message));
    try {
      const result = await runSourceReference(device, captures);
      if (errors.length) throw new Error(errors.join("\n"));
      return result;
    } finally {
      device.destroy();
    }
  }, captures);
  for (const view of result.views) {
    for (const [key, value] of Object.entries(view)) {
      if (key === "sourceDepthBase64") {
        await fs.writeFile(resolve(output, view.name + "-source-depth.f32"), Buffer.from(value, "base64"));
        delete view[key];
      } else if (typeof value === "string" && value.startsWith("data:image/png;base64,")) {
        await fs.writeFile(
          resolve(output, view.name + "-" + key + ".png"),
          Buffer.from(value.split(",")[1], "base64"),
        );
        delete view[key];
      }
    }
  }
  assert.equal(errors.length, 0, errors.join("\n"));
  await save("source-reference", result);
  await save("complete", { at: new Date().toISOString(), errors });
  console.log(
    JSON.stringify({
      wallMs: result.wallMs,
      decodedPrimitives: result.decodedPrimitives,
      views: result.views.map(({ name, missing, extra, interiorMissing }) => ({
        name,
        missing,
        extra,
        interiorMissing,
      })),
    }),
  );
} catch (error) {
  await save("failure", { error: String(error.stack ?? error), errors });
  throw error;
} finally {
  await browser?.close();
  await server.close();
}
