// V0b C1 卡片烘焙驱动（方案 D，离线）：从 planes.json 取卡，起 vite + Chrome 跑 v0-c1-bake.html。
// 每张卡每遍写 <output>/<sweep>/<tile>-<card>.u16x4.gz（[覆盖子样本 0..16, c0, c1, c2]，行 0 = 卡片 +V 最远端），
// 元数据逐行写 <output>/cards.jsonl。
// 用法：node v0-c1-bake.mjs <per-plant release 目录> <protocol.json> <planes.json> <新输出目录>
// 环境：EENGINE_C1_LIMIT=N 只烘前 N 张卡（冒烟）；EENGINE_C1_CARDS=0:3,2:10 指定卡。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const [releaseDirectory, protocolPath, planesPath, outputPath] = process.argv.slice(2);
assert(releaseDirectory && protocolPath && planesPath && outputPath,
  "Usage: v0-c1-bake.mjs <release directory> <protocol.json> <planes.json> <new output directory>");
const SIZE = 2048, DISTANCE = 100, SSE = 4, PACKET_MIB = 128;
const SWEEPS = ["base-color", "shading-normal"];
const root = fileURLToPath(new URL("../../..", import.meta.url));
const require = createRequire(join(root, "validation/package.json"));
const { createServer } = require("vite");
const { chromium } = require("playwright-core");
const release = resolve(releaseDirectory);
const output = resolve(outputPath);
const [releaseBytes, protocolBytes, planesBytes] = await Promise.all([
  readFile(join(release, "release.json")), readFile(resolve(protocolPath)), readFile(resolve(planesPath))
]);
const { releaseId, schema } = JSON.parse(releaseBytes);
assert.equal(schema, "eengine-asset-release-v2");
const protocol = JSON.parse(protocolBytes);
const planes = JSON.parse(planesBytes);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

let cards = planes.tiles.flatMap((tile, t) => tile.cardList.map((card, c) => ({
  id: `${t}:${c}`, corner: card.corner, axisU: card.axisU, axisV: card.axisV, texels: card.texels, eps: tile.epsilonM })));
if (process.env.EENGINE_C1_CARDS) {
  const pick = new Set(process.env.EENGINE_C1_CARDS.split(","));
  cards = cards.filter(({ id }) => pick.has(id));
}
const limit = Number(process.env.EENGINE_C1_LIMIT ?? 0);
if (limit > 0) cards = cards.slice(0, limit);
for (const card of cards) assert(4 * Math.max(...card.texels) <= SIZE, `Card ${card.id} exceeds the bake canvas`);

// 诊断：EENGINE_C1_DIAG=<passes.json> 时只跑诊断 pass（原样回读深度与 VisibilityKey），不出卡片贴图。
const passes = process.env.EENGINE_C1_DIAG ? JSON.parse(await readFile(resolve(process.env.EENGINE_C1_DIAG))) : undefined;
await mkdir(output);
for (const sweep of passes ? ["diag"] : SWEEPS) await mkdir(join(output, sweep));
const labDirectory = fileURLToPath(new URL(".", import.meta.url));
const labSources = ["v0-c1-bake.mjs", "v0-c1-bake-page.mjs", "v0-c1-bake.html", "v0.vite.config.ts"];
const result = { method: "D: production main view + Native Surface diagnostics (base-color, shading-normal)",
  releaseId, releaseRootSha256: sha256(releaseBytes), protocolSha256: sha256(protocolBytes), planesSha256: sha256(planesBytes),
  labSha256: sha256(Buffer.concat(await Promise.all(labSources.map((n) => readFile(join(labDirectory, n)))))),
  canvas: SIZE, distance: DISTANCE, sse: SSE, packetMiB: PACKET_MIB, supersample: 4, sweeps: SWEEPS,
  cards: cards.length, status: "started", errors: [] };
let server, browser, page, timer;
try {
  process.env.EENGINE_PINE_V0_RELEASE = release;
  process.env.EENGINE_PINE_V0_MATCH_COVERAGE = "0";
  server = await createServer({ configFile: join(root, "validation/labs/pine-forest/v0.vite.config.ts") });
  await server.listen();
  browser = await launchChrome({ chromium, headless: true,
    executablePath: process.env.EENGINE_CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe",
    extraArgs: ["--enable-unsafe-webgpu", "--force-device-scale-factor=1"] });
  result.chrome = browser.chromeVersion;
  page = browser.page;
  await page.setViewportSize({ width: SIZE, height: SIZE });
  page.on("pageerror", (error) => result.errors.push(String(error)));
  await page.exposeFunction("__c1Save", async (sweep, id, records, meta) => {
    assert(SWEEPS.includes(sweep) || (passes && sweep === "diag"));
    await writeFile(join(output, sweep, sweep === "diag" ? `${id}.dkk.gz` : `${id.replace(":", "-")}.u16x4.gz`),
      Buffer.from(records, "base64"));
    await appendFile(join(output, "cards.jsonl"), JSON.stringify(meta) + "\n");
    if (meta.truncated) console.log(JSON.stringify({ truncated: id, sweep, work: meta.work }));
    return true;
  });
  const url = `http://127.0.0.1:${server.httpServer.address().port}/labs/pine-forest/v0-c1-bake.html`;
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__c1Bake, null, { timeout: 30_000 });
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("Timed out waiting for the C1 bake")), 3 * 3600_000);
  });
  const measured = await Promise.race([deadline, page.evaluate((input) => window.__c1Bake.run(input),
    { protocol, releaseId, cards, sweeps: SWEEPS, distance: DISTANCE, sse: SSE, packetMiB: PACKET_MIB, passes })]);
  result.status = measured.status;
  result.frames = measured.frames;
  result.resolution = measured.resolution;
  result.truncatedCards = [...new Set(measured.cards.filter(({ truncated }) => truncated).map(({ id }) => id))];
  assert.deepEqual(result.errors, []);
} catch (error) {
  result.status = "failed";
  result.error = error.stack ?? String(error);
  if (page && !page.isClosed()) {
    result.lastReport = await Promise.race([page.evaluate(() => window.__c1Bake?.report()).catch(() => null),
      new Promise((done) => setTimeout(() => done(null), 2000).unref())]);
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
console.log(JSON.stringify({ status: result.status, output, cards: cards.length, frames: result.frames,
  truncated: result.truncatedCards, error: result.error?.split("\n")[0] }));
