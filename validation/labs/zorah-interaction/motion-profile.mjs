// Main-thread V8 CPU profile during Zorah motion (review 10.20 item 1).
//   node validation/labs/zorah-interaction/motion-profile.mjs <new output dir> [origin] [assets-origin]
// One load. For each variant (normal, no-upload): settled overview, scripted "walk" path,
// then a PROFILE_MS CDP Profiler capture of the page main thread. Reports self time by
// function and inclusive time by function, so streaming main-thread cost can be named.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { log, openZorah } from "./zorah-harness.mjs";

const output = resolve(process.argv[2] ?? "");
const origin = process.argv[3] ?? "http://127.0.0.1:5177";
const assets = process.argv[4] ?? "";
assert.ok(process.argv[2] && !existsSync(output), "new output directory required");
await fs.mkdir(output, { recursive: true });
const PROFILE_MS = Number(process.env.PROFILE_MS ?? 5000);
const LEAD_MS = Number(process.env.PROFILE_LEAD_MS ?? 1500);
const VARIANTS = (process.env.PROFILE_VARIANTS ?? "normal,no-upload").split(",");

function summarizeProfile(profile, limit = 40) {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const parent = new Map();
  for (const node of profile.nodes) {
    for (const child of node.children ?? []) {
      parent.set(child, node.id);
    }
  }
  const self = new Map();
  const total = new Map();
  const deltas = profile.timeDeltas;
  const short = (url) =>
    (url ?? "")
      .replace(/^https?:\/\/[^/]+/, "")
      .replace(/\?.*$/, "")
      .replace(/^\/@fs\/.*?\/engine\/src\//, "src/");
  const key = (node) => {
    const f = node.callFrame;
    return `${f.functionName || "(anonymous)"} ${short(f.url)}:${f.lineNumber + 1}`;
  };
  let sampled = 0;
  for (let i = 0; i < profile.samples.length; i++) {
    const ms = (deltas[i + 1] ?? deltas[i] ?? 0) / 1000;
    sampled += ms;
    let id = profile.samples[i];
    const leaf = nodes.get(id);
    self.set(key(leaf), (self.get(key(leaf)) ?? 0) + ms);
    const seen = new Set();
    while (id !== undefined) {
      const k = key(nodes.get(id));
      if (!seen.has(k)) {
        total.set(k, (total.get(k) ?? 0) + ms);
        seen.add(k);
      }
      id = parent.get(id);
    }
  }
  const seconds = (profile.endTime - profile.startTime) / 1e6;
  const rows = (map) =>
    [...map.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([name, ms]) => ({ name, msPerSecond: Math.round((ms / seconds) * 10) / 10 }));
  return {
    seconds: Math.round(seconds * 100) / 100,
    sampledMsPerSecond: Math.round(sampled / seconds),
    self: rows(self),
    inclusive: rows(total),
  };
}

const zorah = await openZorah({ origin, assets, output });
const result = { origin, assets, profileMs: PROFILE_MS, runs: {} };
try {
  result.load = await zorah.settle("load", 300000);
  const session = await zorah.page.context().newCDPSession(zorah.page);
  await session.send("Profiler.enable");
  await session.send("Profiler.setSamplingInterval", { interval: 200 });
  for (const variant of VARIANTS) {
    await zorah.freeze("none");
    await zorah.viewpoint("overview");
    await zorah.settle(`overview before ${variant}`, 120000);
    await zorah.freeze(variant === "normal" ? "none" : variant);
    await zorah.setPath("walk");
    await zorah.page.waitForTimeout(LEAD_MS);
    await session.send("Profiler.start");
    await zorah.page.waitForTimeout(PROFILE_MS);
    const { profile } = await session.send("Profiler.stop");
    await zorah.setPath(null);
    await fs.writeFile(resolve(output, `${variant}.cpuprofile`), JSON.stringify(profile));
    result.runs[variant] = summarizeProfile(profile);
    log(variant, "sampled ms/s", result.runs[variant].sampledMsPerSecond);
    await fs.writeFile(resolve(output, "summary.json"), JSON.stringify(result, null, 1));
  }
} finally {
  await zorah.freeze("none").catch(() => {});
  await fs.writeFile(resolve(output, "summary.json"), JSON.stringify(result, null, 1));
  await zorah.close();
}
process.exit(0);
