// Dev-server range throughput: the same shard files and range sizes the engine
// reads, at several concurrencies, from Node (raw HTTP/1.1 keep-alive), from
// Chrome fetch() (real browser connection limits), and from the disk directly.
// Usage: node validation/labs/zorah-interaction/io-bench.mjs [origin]
import { readdirSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { resolve } from "node:path";
import http from "node:http";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const origin = process.argv[2] ?? "http://127.0.0.1:5173";
const shardRoot = resolve(".local/assets/zorah/shards");
const files = [];
const walk = (dir, prefix) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) walk(resolve(dir, entry.name), prefix + entry.name + "/");
    else files.push({ uri: prefix + entry.name, path: resolve(dir, entry.name), size: statSync(resolve(dir, entry.name)).size });
  }
};
walk(shardRoot, "");
files.sort((a, b) => b.size - a.size);
const pool = files.slice(0, 64);
console.log(`shards ${files.length}, using ${pool.length} largest, ${(pool.reduce((s, f) => s + f.size, 0) / 2 ** 30).toFixed(1)} GiB`);

// Deterministic random ranges, spread over files so the OS cache is mostly cold.
function ranges(count, bytes, seed) {
  let state = seed >>> 0;
  const next = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296);
  return Array.from({ length: count }, () => {
    const file = pool[Math.floor(next() * pool.length)];
    const start = Math.floor(next() * Math.max(1, file.size - bytes));
    return { file, start, end: Math.min(file.size - 1, start + bytes - 1) };
  });
}

async function nodeHttp(list, concurrency) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: concurrency });
  const latencies = [];
  let bytes = 0;
  let index = 0;
  const started = performance.now();
  const one = (range) =>
    new Promise((resolveRequest, reject) => {
      const t0 = performance.now();
      http
        .get(origin + "/__zorah/shards/" + range.file.uri, { agent, headers: { Range: `bytes=${range.start}-${range.end}` } }, (response) => {
          response.on("data", (chunk) => (bytes += chunk.length));
          response.on("end", () => {
            latencies.push(performance.now() - t0);
            resolveRequest();
          });
        })
        .on("error", reject);
    });
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (index < list.length) await one(list[index++]);
    })
  );
  agent.destroy();
  return summary(bytes, performance.now() - started, latencies);
}

function disk(list) {
  const latencies = [];
  let bytes = 0;
  const started = performance.now();
  const buffer = Buffer.alloc(1 << 20);
  for (const range of list) {
    const t0 = performance.now();
    const fd = openSync(range.file.path, "r");
    bytes += readSync(fd, buffer, 0, range.end - range.start + 1, range.start);
    closeSync(fd);
    latencies.push(performance.now() - t0);
  }
  return summary(bytes, performance.now() - started, latencies);
}

function summary(bytes, ms, latencies) {
  const sorted = latencies.sort((a, b) => a - b);
  return {
    MBps: Number((bytes / 1e6 / (ms / 1000)).toFixed(1)),
    reqPerS: Number(((latencies.length / ms) * 1000).toFixed(0)),
    p50: Number(sorted[sorted.length >> 1].toFixed(1)),
    p95: Number(sorted[Math.floor(sorted.length * 0.95)].toFixed(1))
  };
}

const RANGE = 128 * 1024;
const results = {};
results.diskSerial = disk(ranges(400, RANGE, 1));
for (const concurrency of origin.startsWith("https:") ? [] : [1, 4, 8, 16, 32]) {
  results[`node-c${concurrency}`] = await nodeHttp(ranges(600, RANGE, 10 + concurrency), concurrency);
}

const browser = await launchChrome({
  chromium,
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true,
  transport: "auto",
  extraArgs: origin.startsWith("https:") ? ["--ignore-certificate-errors"] : []
});
try {
  const page = browser.page;
  await page.goto(origin + "/__zorah/release.json");
  for (const concurrency of [1, 4, 6, 8, 16, 32]) {
    const list = ranges(600, RANGE, 100 + concurrency).map((r) => [r.file.uri, r.start, r.end]);
    results[`chrome-c${concurrency}`] = await page.evaluate(
      async ({ list, concurrency }) => {
        const latencies = [];
        let bytes = 0;
        let index = 0;
        const started = performance.now();
        await Promise.all(
          Array.from({ length: concurrency }, async () => {
            while (index < list.length) {
              const [uri, start, end] = list[index++];
              const t0 = performance.now();
              const response = await fetch("/__zorah/shards/" + uri, { headers: { Range: `bytes=${start}-${end}` }, cache: "no-store" });
              bytes += (await response.arrayBuffer()).byteLength;
              latencies.push(performance.now() - t0);
            }
          })
        );
        const ms = performance.now() - started;
        latencies.sort((a, b) => a - b);
        return {
          MBps: Number((bytes / 1e6 / (ms / 1000)).toFixed(1)),
          reqPerS: Math.round((latencies.length / ms) * 1000),
          p50: Number(latencies[latencies.length >> 1].toFixed(1)),
          p95: Number(latencies[Math.floor(latencies.length * 0.95)].toFixed(1)),
          protocol: performance.getEntriesByType("resource").at(-1)?.nextHopProtocol
        };
      },
      { list, concurrency }
    );
  }
} finally {
  await browser.close();
}
for (const [name, value] of Object.entries(results)) console.log(name.padEnd(12), JSON.stringify(value));
