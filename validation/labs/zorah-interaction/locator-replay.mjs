import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { AssetRelease } from "../../../engine/.test-dist/assets/AssetRelease.js";

// Replay the exact full release's authenticated directory, without reading
// geometry payload, writing a package, or opening another GPU device.
const rootDir = resolve(".local/assets/zorah");
const root = JSON.parse(await fs.readFile(resolve(rootDir, "release.json"), "utf8"));
const keys = Object.keys(root.locatorPages).sort();
const ids = [];
let directoryBytes = 0;
for (const key of keys) {
  const bytes = await fs.readFile(resolve(rootDir, root.locatorPages[key].uri));
  const begin = 32 + bytes.readUInt32LE(12) * 40;
  ids.push(bytes.subarray(begin, begin + 32).toString("hex"));
  directoryBytes += bytes.length;
}
const results = [];
for (const MiB of [8, 64]) {
  const release = await AssetRelease.open("http://127.0.0.1:5173/__zorah/release.json",
    undefined, undefined, { locatorCacheBytes: MiB * 1024 ** 2 });
  const started = performance.now();
  for (let round = 0; round < 4; round++) {
    for (let index = 0; index < ids.length; index++) {
      const id = ids[(index * 73) % ids.length];
      assert.equal((await release.location(id)).id, id);
    }
  }
  const evidence = release.evidence();
  results.push({ cacheMiB: MiB, wallMs: performance.now() - started, ...evidence });
  if (MiB === 64) {
    assert.equal(evidence.locatorReads, keys.length);
    assert.equal(evidence.locatorEvictions, 0);
  }
  release.close();
  assert.equal(release.evidence().locatorRetainedBytes, 0);
}
const report = { releaseId: root.releaseId, directoryBytes, lookups: ids.length * 4, results,
  scope: "Real full-release locator HTTP/hash/parse replay; excludes geometry, physical disk accounting and GPU" };
const output = resolve(process.argv[2]);
await fs.writeFile(output, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report));
