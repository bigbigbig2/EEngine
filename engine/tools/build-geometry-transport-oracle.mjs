import { readFile, mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";
import { compilerProbe } from "./native-compiler.mjs";
import { geometryZstdSources } from "./build-geometry-zstd.mjs";
import assert from "node:assert/strict";
const out = resolve(".local/p2-research/production-oracle");
await mkdir(out, { recursive: true });
const zstd = await geometryZstdSources(),
  mesh = resolve("engine/tools/asset-core/vendor/meshoptimizer");
const exe = join(out, "oracle.exe");
const build = spawnSync(
  compilerProbe().compiler,
  [
    "-std=c++20",
    "-O2",
    "-DZSTD_DISABLE_ASM=1",
    "-DZSTD_LEGACY_SUPPORT=0",
    "-Iengine/tools/asset-core/include",
    `-I${zstd.include}`,
    `-I${mesh}`,
    "engine/tools/asset-core/tests/GeometryMeshTransportTest.cpp",
    join(mesh, "vertexcodec.cpp"),
    ...zstd.files,
    "-o",
    exe
  ],
  { encoding: "utf8", windowsHide: true }
);
assert.equal(build.status, 0, build.stdout + build.stderr);
const native = spawnSync(exe, [out], { encoding: "utf8", windowsHide: true });
assert.equal(native.status, 0, native.stdout + native.stderr);
const fetch = globalThis.fetch;
globalThis.fetch = async (url) => new Response(await readFile(url));
try {
  const { decodeGeometryMeshZstd, geometryZstdMemoryBytes } = await import(
    "../.test-dist/assets/codec/GeometryZstd.js"
  );
  const raw = new Uint8Array(await readFile(join(out, "mesh-raw.bin")));
  const encoded = new Uint8Array(await readFile(join(out, "mesh-encoded.bin")));
  assert.deepEqual(await decodeGeometryMeshZstd(encoded, raw.length), raw);
  for (const at of [0, 4, 8, 12, encoded.length - 1]) {
    const corrupt = encoded.slice();
    corrupt[at] ^= 128;
    await assert.rejects(decodeGeometryMeshZstd(corrupt, raw.length));
  }
  for (const size of [0, 1, 11, encoded.length - 1])
    await assert.rejects(decodeGeometryMeshZstd(encoded.subarray(0, size), raw.length));
  await assert.rejects(decodeGeometryMeshZstd(new Uint8Array([...encoded, 0]), raw.length));
  await assert.rejects(decodeGeometryMeshZstd(encoded, raw.length - 4));
  assert.equal(geometryZstdMemoryBytes(), 4194304);
  console.log(native.stdout.trim() + "; production WASM exact/malformed/fixed-heap passed");
} finally {
  globalThis.fetch = fetch;
}
