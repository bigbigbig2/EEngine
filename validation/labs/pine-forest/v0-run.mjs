import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const [releaseDirectory, protocolPath, outputPath, shotId = "dense-forest", mode = "smoke"] = process.argv.slice(2);
const modes = ["smoke", "settled", "diagnose", "timing", "quality", "reference", "aligned-reference",
  "footprint-diagnostic", "footprint-supersample", "sse-diagnostic", "phase-diagnostic", "integrated-control", "integrated-repeat",
  "integrated-reference", "native-footprint-reference", "native-footprint-repeat", "capacity-diagnostic", "composite"];
assert(releaseDirectory && protocolPath && outputPath && modes.includes(mode),
  `Usage: v0-run.mjs <release directory> <protocol.json> <new output directory> [shot] [${modes.join("|")}]`);
const root = fileURLToPath(new URL("../../..", import.meta.url));
const require = createRequire(join(root, "validation/package.json"));
const { createServer } = require("vite");
const { chromium } = require("playwright-core");
const release = resolve(releaseDirectory);
const output = resolve(outputPath);
const [releaseBytes, protocolBytes] = await Promise.all([
  readFile(join(release, "release.json")), readFile(resolve(protocolPath))
]);
const { releaseId, schema } = JSON.parse(releaseBytes);
assert.equal(schema, "eengine-asset-release-v2");
assert.match(releaseId, /^[a-f0-9]{64}$/);
const protocol = JSON.parse(protocolBytes);
assert.equal(protocol.schema, "pine-vegetation-v0-protocol-v1");
assert(Object.hasOwn(protocol.shots, shotId), `Unknown shot ${shotId}`);
await mkdir(output);
await writeFile(join(output, "protocol.json"), protocolBytes);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const labDirectory = fileURLToPath(new URL(".", import.meta.url));
const labSources = ["v0-run.mjs", "v0-page.mjs", "v0-capture.mjs", "v0.html", "v0.vite.config.ts"];
const labSha256 = sha256(Buffer.concat(await Promise.all(labSources.map((name) => readFile(join(labDirectory, name))))));
const result = { releaseId, releaseRootSha256: sha256(releaseBytes), protocolSha256: sha256(protocolBytes),
  labSha256, mode, shotId, status: "started", errors: [] };
let server, browser, page, timer;

try {
  process.env.EENGINE_PINE_V0_RELEASE = release;
  process.env.EENGINE_PINE_V0_MATCH_COVERAGE = ["footprint-diagnostic", "footprint-supersample", "integrated-reference"].includes(mode) ? "1" : "0";
  server = await createServer({ configFile: join(root, "validation/labs/pine-forest/v0.vite.config.ts") });
  await server.listen();
  browser = await launchChrome({ chromium, headless: true,
    executablePath: process.env.EENGINE_CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe",
    extraArgs: ["--enable-unsafe-webgpu", "--force-device-scale-factor=1"] });
  result.chrome = browser.chromeVersion;
  page = browser.page;
  const { width, height } = protocol.render;
  const factor = ["reference", "aligned-reference", "footprint-diagnostic", "footprint-supersample", "sse-diagnostic",
    "integrated-reference"].includes(mode) ? 2 : 1;
  await page.setViewportSize({ width: width * factor, height: height * factor });
  page.on("pageerror", (error) => result.errors.push(String(error)));
  page.on("response", (response) => {
    if (response.status() >= 400 && new URL(response.url()).pathname.startsWith("/__pine-v0/")) {
      result.errors.push(`HTTP ${response.status()}: ${response.url()}`);
    }
  });
  const url = `http://127.0.0.1:${server.httpServer.address().port}/labs/pine-forest/v0.html`;
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__pineV0, null, { timeout: 30_000 });
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("Timed out waiting for the V0 browser run")),
      (mode === "smoke" ? 360_000 : 720_000) + (mode === "diagnose" ? Math.max(0, (protocol.diagnoseSettleMs ?? 180_000) - 180_000) : 0));
  });
  const measured = await Promise.race([deadline, page.evaluate((input) => window.__pineV0.run(input),
    { protocol, shotId, releaseId, mode })]);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(measured.errors, []);
  for (const image of measured.images ?? []) {
    const filename = mode === "composite" ? `${image.pose}.composition.f32.gz` : `${image.diameterPixels}.coverage-luma-depth.f32.gz`;
    await writeFile(join(output, filename), Buffer.from(image.records, "base64"));
    delete image.records;
    image.file = filename;
  }
  Object.assign(result, measured);
  if (measured.status === "not-measured") process.exitCode = 1;
} catch (error) {
  result.status = "failed";
  result.error = error.stack ?? String(error);
  if (page && !page.isClosed()) {
    result.lastReport = await Promise.race([
      page.evaluate(() => { window.__pineV0?.cancel(); return window.__pineV0?.report(); }).catch(() => null),
      new Promise((done) => setTimeout(() => done(null), 2000).unref())
    ]);
  }
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  await writeFile(join(output, "result.json"), JSON.stringify(result, null, 2) + "\n");
  await browser?.close();
  if (server) {
    const closing = server.close();
    server.httpServer.closeAllConnections();
    await closing;
  }
}
console.log(JSON.stringify({ status: result.status, output, error: result.error?.split("\n")[0] }));
