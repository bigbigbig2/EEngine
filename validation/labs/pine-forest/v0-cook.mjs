import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { cookOfflineScene } from "../../../engine/tools/cook-offline-scene.mjs";
import { publishScenePackage } from "../../../engine/tools/extreme-web-asset/scene-package.mjs";
import { NativeCookerPool } from "../../../engine/tools/native-cooker-pool.mjs";
import { NATIVE_COOKER_PATH } from "../../../engine/tools/native-compiler.mjs";
import { hashFile } from "../../../engine/tools/asset-compiler-store.mjs";

const [inputPath, outputPath, threadsArg = "2", sdfThreadsArg, assemblyHeadroomArg = "0"] = process.argv.slice(2);
assert(inputPath && outputPath, "Usage: v0-cook.mjs <input.gltf> <new-output-directory> [cook-threads] [sdf-thread-cap] [diagnostic-assembly-headroom-MiB]");
const cookThreads = Number(threadsArg);
assert(Number.isSafeInteger(cookThreads) && cookThreads > 0 && cookThreads <= 16);
const sdfThreadsCap = sdfThreadsArg === undefined ? null : Number(sdfThreadsArg);
assert(sdfThreadsCap === null || Number.isSafeInteger(sdfThreadsCap) && sdfThreadsCap > 0 && sdfThreadsCap <= 16);
const diagnosticAssemblyHeadroomMiB = Number(assemblyHeadroomArg);
assert(Number.isSafeInteger(diagnosticAssemblyHeadroomMiB) && diagnosticAssemblyHeadroomMiB >= 0 && diagnosticAssemblyHeadroomMiB <= 4096);
const input = resolve(inputPath);
const output = resolve(outputPath);
await mkdir(output, { recursive: false });
const write = (name, value) => writeFile(join(output, name), JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
const GiB = 1024 ** 3;
const abort = new AbortController();
const interrupt = () => abort.abort(new Error("V0 cook interrupted"));
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);
const originalAcquire = NativeCookerPool.prototype.acquire;
NativeCookerPool.prototype.acquire = async function (bytes) {
  let lease;
  const pool = this;
  return {
    release: () => lease?.release(),
    async run(args) {
      if (!lease) {
        const diagnosticBytes = args.includes("--domain-list") ? diagnosticAssemblyHeadroomMiB * 1024 ** 2 : 0;
        lease = await originalAcquire.call(pool, bytes + diagnosticBytes);
        if (diagnosticBytes) console.log(JSON.stringify({ phase: "diagnostic-assembly-reservation", defaultBytes: bytes,
          reservedBytes: lease.reservedBytes }));
      }
      const sdfIndex = args.indexOf("--sdf-threads");
      if (sdfIndex >= 0 && sdfThreadsCap !== null) {
        args = args.with(sdfIndex + 1, String(Math.min(sdfThreadsCap, Number(args[sdfIndex + 1]))));
      }
      try {
        return await lease.run(args);
      } catch (error) {
        console.error(JSON.stringify({ phase: "native-request-failed", args, requestedBytes: bytes,
          processLimitBytes: lease.reservedBytes, error: String(error) }));
        throw error;
      }
    }
  };
};
try {
  await write("inputs.json", { input, sha256: await hashFile(input), cooker: NATIVE_COOKER_PATH,
    cookerSha256: await hashFile(NATIVE_COOKER_PATH), cookThreads, sdfThreadsCap, diagnosticAssemblyHeadroomMiB,
    memoryBudgetBytes: 16 * GiB });
  const cooked = join(output, "cook");
  await cookOfflineScene({ input, output: cooked, workers: 1, tiled: true, cookMode: "fixed", packFormat: 7,
    memoryLimit: 16 * GiB, assemblyMemoryBudget: 16 * GiB,
    prepareConcurrency: 1, assemblyConcurrency: 1, compressionConcurrency: 1, cookThreads,
    signal: abort.signal, onProgress: (event) => console.log(JSON.stringify(event)) });
  const geometry = JSON.parse(await readFile(join(cooked, "geometry-cook.json")));
  assert.equal(geometry.packFormat, 7);
  const target = join(output, "release");
  const counts = await publishScenePackage(cooked, target);
  const { releaseId } = JSON.parse(await readFile(join(target, "release.json")));
  await write("result.json", { status: "published-v7", releaseId, ...counts });
} catch (error) {
  await write("result.json", { status: "failed", error: error.stack ?? String(error) });
  throw error;
} finally {
  NativeCookerPool.prototype.acquire = originalAcquire;
  process.removeListener("SIGINT", interrupt);
  process.removeListener("SIGTERM", interrupt);
}
