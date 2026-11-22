// 植被工作线 M0-2：平台试验 X1–X3（见 docs/design/eengine-vegetation-implementation-2026-11.md「平台试验」）。
// 独立 WebGPU 页面，不加载引擎代码。Chrome 无头模式，开启开发者时间戳（不量化）。
//   X1 替身代理盒写 frag_depth 与提前深度测试的成本比（判据 ≤ 2.5）
//   X2 100 万块体素砖两遍 32 位原子光栅 + 全屏合并（判据 ≤ 1.0 ms）
//   X1c 备选：保守深度网格 + 深度相等时步进（两遍都保留硬件提前深度测试）
//   X2b 备选：体素砖走硬件光栅（立方体 / 屏幕四边形，不写 frag_depth）
//   X3 BC 纹理数组的特性、分配、上传和采样成本
// 用法：node validation/labs/vegetation-platform/run.mjs [输出目录] [--only=x3,x1,x1c,x2,x2b]
// 输出：<输出目录>/result.json；测量时机器保持空闲。
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const only = (args.find((arg) => arg.startsWith("--only="))?.slice(7) ?? "x3,x1,x1c,x2,x2b").split(",");
const stamp = new Date().toISOString().slice(0, 10).replaceAll("-", "");
const output = resolve(args.find((arg) => !arg.startsWith("--")) ?? `.local/vegetation-platform-${stamp}`);
const scripts = [
  "lab-page.js",
  "x1-impostor-depth.js",
  "x1c-depth-mesh.js",
  "x2-voxel-raster.js",
  "x2b-voxel-hardware.js",
  "x3-bc-atlas.js",
];
const experiments = { x1: "vegLabX1", x1c: "vegLabX1c", x2: "vegLabX2", x2b: "vegLabX2b", x3: "vegLabX3" };
const log = (...parts) => console.log(new Date().toISOString().slice(11, 19), ...parts);

await mkdir(output, { recursive: true });
const server = createServer((request, response) => {
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end("<!doctype html><meta charset=utf-8><title>vegetation-platform</title>");
});
await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
const origin = `http://127.0.0.1:${server.address().port}/`;

const browser = await launchChrome({
  chromium,
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true,
  transport: "auto",
  extraArgs: [
    "--enable-unsafe-webgpu",
    "--enable-webgpu-developer-features",
    "--enable-dawn-features=allow_unsafe_apis",
  ],
});
const result = { date: new Date().toISOString(), origin };
try {
  const page = browser.page;
  page.setDefaultTimeout(900_000);
  page.on("console", (message) => log("[page]", message.text()));
  page.on("pageerror", (error) => log("[pageerror]", error.message));
  await page.goto(origin);
  for (const script of scripts) {
    await page.addScriptTag({ content: await readFile(join(here, script), "utf8") });
  }
  result.info = await page.evaluate(() => window.vegLab.init());
  log("adapter", JSON.stringify(result.info));
  for (const name of only) {
    const entry = experiments[name];
    if (!entry) {
      throw new Error(`Unknown experiment ${name}`);
    }
    log(`start ${name}`);
    const started = Date.now();
    try {
      result[name] = await page.evaluate((fn) => window[fn](window.vegLab), entry);
    } catch (error) {
      result[name] = { error: String(error?.message ?? error) };
      log(`${name} failed:`, result[name].error);
    }
    log(`done ${name} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    await writeFile(join(output, "result.json"), JSON.stringify(result, null, 1));
  }
} finally {
  await writeFile(join(output, "result.json"), JSON.stringify(result, null, 1));
  await browser.close();
  server.close();
}
log("wrote", join(output, "result.json"));
