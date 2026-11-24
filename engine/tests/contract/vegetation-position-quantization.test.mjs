import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { CLIPPER2_COMPAT_FLAGS, compilerProbe } from "../../tools/native-compiler.mjs";
import { geometryZstdSources } from "../../tools/build-geometry-zstd.mjs";
import {
  decodeVertexFormatV5,
  decodeMeshletHeaderV5,
  decodeMeshletPositionsV5,
  geometryMeshletVertexBytesV5,
  GEOMETRY_V5_MESHLET_FLAGS,
  GEOMETRY_V5_MESHLET_HEADER_BYTES
} from "../../.test-dist/assets/GeometryAbiV5.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const out = join(root, ".local/vegetation-position-quantization");

function buildAndRun() {
  const probe = compilerProbe();
  if (!probe.usable) return { skip: probe.reason };
  return geometryZstdSources().then((zstd) => {
    mkdirSync(out, { recursive: true });
    const core = join(root, "engine/tools/asset-core");
    const meshopt = join(core, "vendor/meshoptimizer");
    const exe = join(out, process.platform === "win32" ? "position-quantization-oracle.exe" : "position-quantization-oracle");
    const args = [
      "-std=c++20", "-O2", "-DNOMINMAX", "-DZSTD_LEGACY_SUPPORT=0", "-DZSTD_DISABLE_ASM=1", "-fno-fast-math", "-ffp-contract=off",
      ...CLIPPER2_COMPAT_FLAGS,
      `-I${join(core, "include")}`, `-I${meshopt}`, `-I${zstd.include}`,
      ...["tests/PositionQuantizationTest.cpp", "src/geometry/PositionQuantization.cpp", "src/geometry/GeometryCooker.cpp",
        "src/geometry/CanonicalGeometry.cpp", "src/Hash.cpp", "src/GeometryCookRecipe.cpp", "src/OegPackCodec.cpp",
        "src/vegetation/AssemblyDag.cpp", "src/vegetation/Cardify.cpp"].map((f) => join(core, f)),
      `-I${join(core, "vendor/clipper2/include")}`, `-I${join(core, "vendor/earcut/include")}`,
      ...["clipper.engine.cpp", "clipper.offset.cpp", "clipper.rectclip.cpp"].map((f) => join(core, "vendor/clipper2/src", f)),
      ...readdirSync(meshopt).filter((f) => f.endsWith(".cpp")).map((f) => join(meshopt, f)),
      ...zstd.files,
      "-o", exe
    ];
    const built = spawnSync(probe.compiler, args, { encoding: "utf8", windowsHide: true, timeout: 600_000 });
    assert.equal(built.status, 0, built.error?.message ?? (built.stdout + built.stderr).split("\n").filter((l) => /error/.test(l)).slice(0, 20).join("\n"));
    const run = spawnSync(exe, [out], { encoding: "utf8", windowsHide: true, timeout: 600_000 });
    assert.equal(run.status, 0, run.stderr);
    return { result: JSON.parse(run.stdout.trim()) };
  });
}

let oracle;
const getOracle = () => (oracle ??= buildAndRun());

test("quantized cook: no cracks across meshlets, LODs, domains and spatial cuts; errors and bounds conservative", async (t) => {
  const o = await getOracle();
  if (o.skip) return t.skip(`原生编译器不可用：${o.skip}`);
  const r = o.result;
  assert.equal(r.failures, 0);
  assert.equal(r.rejected, r.attempted);
  assert.ok(r.attempted >= 6);
  assert.ok(r.sphere.sharedOccurrences > 1000);
  assert.ok(r.terrain.wideMeshlets > 0 && r.terrain.wideMeshlets < r.terrain.meshlets);
  assert.ok(r.seamVertices >= 161);
  for (const c of [r.sphere, r.terrain]) assert.ok(c.maxError <= c.bound, `${c.maxError} > ${c.bound}`);
});

test("TS decode of serialized V5 groups (narrow and wide) matches the C++ decode bit for bit", async (t) => {
  const o = await getOracle();
  if (o.skip) return t.skip(`原生编译器不可用：${o.skip}`);
  const bytes = readFileSync(join(out, "group-v5.bin"));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  const u32 = () => { const v = view.getUint32(at, true); at += 4; return v; };
  const blocks = u32();
  assert.equal(blocks, 2);
  let sawWide = false;
  for (let b = 0; b < blocks; ++b) {
    const format = decodeVertexFormatV5(view, at);
    at += 16;
    const size = u32();
    const group = new DataView(bytes.buffer, bytes.byteOffset + at, size);
    at += size;
    const count = u32();
    const expected = new Float32Array(bytes.buffer.slice(bytes.byteOffset + at, bytes.byteOffset + at + count * 4));
    at += count * 4;
    const meshletCount = group.getUint16(44, true);
    const headerOffset = group.getUint32(48, true);
    const decoded = [];
    for (let i = 0; i < meshletCount; ++i) {
      const meshlet = decodeMeshletHeaderV5(group, headerOffset + i * GEOMETRY_V5_MESHLET_HEADER_BYTES);
      const wide = (meshlet.flags & GEOMETRY_V5_MESHLET_FLAGS.widePosition) !== 0;
      sawWide ||= wide;
      assert.ok(meshlet.vertexByteOffset + geometryMeshletVertexBytesV5(meshlet.vertexCount, format, wide) <= size);
      decoded.push(...decodeMeshletPositionsV5(group, meshlet, format));
    }
    assert.equal(decoded.length, expected.length);
    for (let i = 0; i < decoded.length; ++i) assert.ok(Object.is(decoded[i], expected[i]), `block ${b} value ${i}: ${decoded[i]} vs ${expected[i]}`);
  }
  assert.ok(sawWide, "the terrain block exercises the wide decode");
});
