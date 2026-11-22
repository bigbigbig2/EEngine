// Dev-server range latency across MANY shard files (the real refill pattern
// touches hundreds of shards), versus the same few files repeatedly.
// Usage: node validation/labs/zorah-interaction/io-bench-files.mjs [origin]
import { readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import http from "node:http";

const origin = process.argv[2] ?? "http://127.0.0.1:5173";
const shardRoot = resolve(".local/assets/zorah/shards");
const files = [];
const walk = (dir, prefix) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) walk(resolve(dir, entry.name), prefix + entry.name + "/");
    else files.push({ uri: prefix + entry.name, size: statSync(resolve(dir, entry.name)).size });
  }
};
walk(shardRoot, "");
const sizes = files.map((f) => f.size).sort((a, b) => a - b);
console.log(`shards ${files.length}, size p50 ${(sizes[sizes.length >> 1] / 2 ** 20).toFixed(1)} MiB, max ${(sizes.at(-1) / 2 ** 20).toFixed(0)} MiB`);

let state = 12345;
const next = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296);
async function run(label, pick, count, concurrency, bytes = 96 * 1024) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 6 });
  const latencies = [];
  let index = 0;
  const started = performance.now();
  const one = () =>
    new Promise((resolveRequest, reject) => {
      const file = pick();
      const start = Math.floor(next() * Math.max(1, file.size - bytes));
      const t0 = performance.now();
      http
        .get(origin + "/__zorah/shards/" + file.uri, { agent, headers: { Range: `bytes=${start}-${Math.min(file.size - 1, start + bytes - 1)}` } }, (response) => {
          response.resume();
          response.on("end", () => {
            latencies.push(performance.now() - t0);
            resolveRequest();
          });
        })
        .on("error", reject);
    });
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (index++ < count) await one();
    })
  );
  agent.destroy();
  const ms = performance.now() - started;
  latencies.sort((a, b) => a - b);
  console.log(
    label.padEnd(34),
    "req/s",
    String(Math.round((latencies.length / ms) * 1000)).padStart(5),
    "p50",
    latencies[latencies.length >> 1].toFixed(1),
    "p95",
    latencies[Math.floor(latencies.length * 0.95)].toFixed(1),
    "max",
    latencies.at(-1).toFixed(0)
  );
}
const few = files.slice(0, 8);
await run("same 8 files, 6 sockets, c16", () => few[Math.floor(next() * few.length)], 600, 16);
// Fresh random files across the whole release (first touch for most).
const shuffled = [...files].sort(() => next() - 0.5);
let cursor = 0;
await run("distinct files (first touch), c16", () => shuffled[cursor++ % shuffled.length], 600, 16);
await run("distinct files (second touch), c16", () => shuffled[(cursor++ - 600) % shuffled.length], 600, 16);
