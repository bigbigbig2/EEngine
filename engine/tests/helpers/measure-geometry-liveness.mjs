import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { geometryLivenessFixture } from "./geometry-liveness-fixture.mjs";
import { compileOfflineGeometry } from "../../tools/compile-offline-geometry.mjs";
import { compileOfflineGeometry as baselineCompile } from "../../../.local/offline-before/engine/tools/compile-offline-geometry.mjs";

const output = resolve(".local/validation/offline-semantic-final/liveness");
await mkdir(output, { recursive: true });
const measurements = [];
for (const before of [true, false])
  for (const liveUv1 of [false, true]) {
    const compiled = [];
    for (const variant of [0, 1]) {
      const name = `${before ? "before" : "after"}-${liveUv1 ? "live" : "dead"}-${variant}`;
      const input = join(output, name + ".glb");
      await writeFile(input, geometryLivenessFixture(variant, liveUv1).glb);
      const start = performance.now();
      const result = await (before ? baselineCompile : compileOfflineGeometry)({
        input,
        output: join(output, name),
        cas: join(output, before ? "before-cas" : "after-cas"),
        ...(before
          ? { cooker: resolve(".local/validation/offline-semantic-before/baseline-cooker.exe") }
          : {})
      });
      compiled.push(result);
      const job = result.jobs[0];
      measurements.push({
        name,
        wallMs: performance.now() - start,
        canonicalBytes: job.canonicalBytes,
        canonicalBlob: job.canonicalBlob,
        lodBlob: job.lodBlob ?? null,
        lodBytes: job.lodBytes ?? null,
        casHit: job.reused,
        canonicalReused: job.canonicalReused ?? null,
        canonicalExecutions: job.canonicalExecutions ?? null,
        lodExecutions: job.lodExecutions ?? null,
        cookMs: job.cookWallMilliseconds,
        leafVertices: job.leafVertices,
        parentVertices: job.parentVertices,
        meshlets: job.leafMeshlets + job.parentMeshlets,
        groups: job.groups,
        encodedGeometryBytes: job.compressedPageBytes,
        packBytes: (
          await Promise.all(
            (before ? result.scene.packs : result.packs).map(
              async (pack) => (await readFile(join(output, name, pack.uri))).length
            )
          )
        ).reduce((s, n) => s + n, 0)
      });
    }
    const same = compiled[0].jobs[0].canonicalBlob === compiled[1].jobs[0].canonicalBlob;
    if (!before) assert.equal(same, !liveUv1);
  }
await writeFile(join(output, "measurements.json"), JSON.stringify(measurements, null, 2) + "\n");
console.log(JSON.stringify(measurements, null, 2));
