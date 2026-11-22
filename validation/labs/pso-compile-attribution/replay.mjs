// PSO 冷编译归因 · 重放：在不加载场景的空白页里，用采集到的材质 WGSL 与 layout
// 按不同并发重新编译，测编译窗口与逐 PSO 时间。每个配置一个全新 Chrome 进程与
// profile，并关闭 GPU shader 磁盘缓存；驱动自身的缓存不受控，用首尾重复的配置检测。
//
// 用法：node validation/labs/pso-compile-attribution/replay.mjs --capture=<capture 目录>
//         [--concurrency=4,1,8,12,4] [--chrome-args="--disable-dawn-features=use_dxc"]
// 输出：<capture 目录>/replay-<ISO-run-id>.json

import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => args.find((x) => x.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const root = resolve(import.meta.dirname, "../../..");
const directory = resolve(root, option("capture", ""));
const concurrencies = option("concurrency", "4,1,8,12,4").split(",").map(Number);
if (concurrencies.some((value) => !Number.isSafeInteger(value) || value < 1)) {
  throw Error("--concurrency takes positive integers");
}
const extraChromeArgs = option("chrome-args", "").split(" ").filter(Boolean);
const port = Number(option("port", "4199"));

const capture = JSON.parse(await readFile(resolve(directory, "capture.json"), "utf8"));
const sources = [];
for (let index = 0; index < capture.sourceCount; index++) {
  sources.push(await readFile(resolve(directory, "sources", `${String(index).padStart(3, "0")}.wgsl`), "utf8"));
}
// One job per distinct (source, entry point, layout), in the order production started them.
const jobs = [];
const seen = new Set();
for (const record of [...capture.records].sort((a, b) => a.startedAt - b.startedAt)) {
  const key = `${record.source}/${record.entryPoint}/${JSON.stringify(record.groups)}`;
  if (!seen.has(key) && record.failed === null && record.groups !== null) {
    seen.add(key);
    jobs.push({ source: record.source, entryPoint: record.entryPoint, groups: record.groups });
  }
}

const server = createServer((request, response) => {
  response.writeHead(200, { "content-type": "text/html" });
  response.end("<!doctype html><title>pso replay</title>");
});
await new Promise((done) => server.listen(port, "127.0.0.1", done));

/** Runs in the page: fresh device with the captured features/limits, bounded-concurrency compile. */
async function compileAll({ sources, jobs, requested, concurrency }) {
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance", featureLevel: "core" });
  if (!adapter) {
    throw Error("No WebGPU adapter");
  }
  const features = (requested.features ?? []).filter((feature) => adapter.features.has(feature));
  const device = await adapter.requestDevice({ requiredFeatures: features, requiredLimits: requested.limits ?? {} });
  const errors = [];
  device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
  const results = new Array(jobs.length);
  let next = 0;
  const windowStart = performance.now();
  async function worker() {
    for (;;) {
      const index = next++;
      if (index >= jobs.length) {
        return;
      }
      const job = jobs[index];
      const queuedAt = performance.now();
      const module = device.createShaderModule({ label: "Appearance/program", code: sources[job.source] });
      const info = await module.getCompilationInfo();
      const moduleReadyAt = performance.now();
      const layouts = job.groups.map((entries) => device.createBindGroupLayout({ entries }));
      const layout = device.createPipelineLayout({ bindGroupLayouts: layouts });
      const startedAt = performance.now();
      let failed = null;
      try {
        await device.createComputePipelineAsync({
          label: "Appearance/program",
          layout,
          compute: { module, entryPoint: job.entryPoint }
        });
      } catch (error) {
        failed = String(error);
      }
      const finishedAt = performance.now();
      results[index] = {
        source: job.source,
        moduleMs: moduleReadyAt - queuedAt,
        pipelineMs: finishedAt - startedAt,
        startedAt: startedAt - windowStart,
        finishedAt: finishedAt - windowStart,
        compileErrors: info.messages.filter((message) => message.type === "error").length,
        failed
      };
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const windowMs = performance.now() - windowStart;
  device.destroy();
  return {
    adapter: { vendor: adapter.info.vendor, architecture: adapter.info.architecture, description: adapter.info.description },
    features,
    windowMs,
    results,
    errors
  };
}

const replay = {
  schemaVersion: 1,
  started: new Date().toISOString(),
  capture: directory,
  jobs: jobs.length,
  chromeArgs: extraChromeArgs,
  runs: []
};
const output = resolve(directory, `replay-${replay.started.replaceAll(":", "-")}.json`);
try {
  for (const concurrency of concurrencies) {
    const chrome = await launchChrome({
      chromium,
      executablePath: option("chrome", "C:/Program Files/Google/Chrome/Application/chrome.exe"),
      headless: true,
      extraArgs: ["--disable-gpu-shader-disk-cache", ...extraChromeArgs]
    });
    try {
      await chrome.page.goto(`http://127.0.0.1:${port}/`);
      chrome.page.setDefaultTimeout(600000);
      const result = await chrome.page.evaluate(compileAll, {
        sources,
        jobs,
        requested: capture.requested,
        concurrency
      });
      const pipelineMs = result.results.map((entry) => entry.pipelineMs);
      const sorted = [...pipelineMs].sort((a, b) => a - b);
      const run = {
        concurrency,
        chrome: chrome.chromeVersion,
        adapter: result.adapter,
        windowMs: Math.round(result.windowMs),
        sumPipelineMs: Math.round(pipelineMs.reduce((a, b) => a + b, 0)),
        sumModuleMs: Math.round(result.results.reduce((a, b) => a + b.moduleMs, 0)),
        medianPipelineMs: Math.round(sorted[Math.floor(sorted.length / 2)]),
        maxPipelineMs: Math.round(sorted.at(-1)),
        failed: result.results.filter((entry) => entry.failed !== null).length,
        errors: result.errors,
        results: result.results
      };
      replay.runs.push(run);
      console.log(
        JSON.stringify({
          concurrency,
          windowMs: run.windowMs,
          sumPipelineMs: run.sumPipelineMs,
          medianPipelineMs: run.medianPipelineMs,
          maxPipelineMs: run.maxPipelineMs,
          failed: run.failed
        })
      );
    } finally {
      await chrome.close();
    }
    await writeFile(output, JSON.stringify(replay, null, 2));
  }
} finally {
  server.close();
  replay.finished = new Date().toISOString();
  await writeFile(output, JSON.stringify(replay, null, 2));
  console.log(JSON.stringify({ stage: "done", output }));
}
