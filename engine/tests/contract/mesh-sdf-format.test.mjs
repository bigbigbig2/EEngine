import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { compilerProbe } from "../../tools/native-compiler.mjs";
import { NATIVE_TOOL_OUTPUTS, nativeToolPath } from "../../tools/native-tool-paths.mjs";
import { installGeometryZstdNodeHost } from "../helpers/geometry-zstd-node-host.mjs";
import {
  MESH_SDF_ASSET_FLAGS,
  MESH_SDF_BRICK_BYTES_V1,
  MESH_SDF_BRICKS_PER_PAGE_V1,
  decodeMeshSdfSectionV1,
  meshSdfSectionLayoutV1
} from "../../.test-dist/assets/MeshSdfFormatV1.js";
import { decodeAssetBlock } from "../../.test-dist/assets/AssetBlocks.js";
import { openOegPackV6, MemoryRangeReadablePackV6 } from "../../.test-dist/assets/OegPackV6.js";

installGeometryZstdNodeHost();

// GI P2-1: engine/tools/asset-core/tests/MeshSdfTest.cpp checks the generator against an independent
// brute-force distance and writes a real section; this file reads the same bytes with the TS reader.
const root = fileURLToPath(new URL("../../../", import.meta.url));
let cached;

function buildOracle() {
  if (cached) return cached;
  const probe = compilerProbe();
  if (!probe.usable) return (cached = { skip: probe.reason });
  const out = join(root, ".local/mesh-sdf-format");
  mkdirSync(out, { recursive: true });
  const exe = join(out, process.platform === "win32" ? "oracle.exe" : "oracle");
  const core = join(root, "engine/tools/asset-core");
  const compile = spawnSync(
    probe.compiler,
    [
      "-std=c++20",
      "-O2",
      "-Wall",
      "-Wextra",
      "-Werror",
      `-I${join(core, "include")}`,
      join(core, "tests/MeshSdfTest.cpp"),
      join(core, "src/geometry/MeshSdf.cpp"),
      join(core, "src/Hash.cpp"),
      "-o",
      exe
    ],
    { encoding: "utf8", windowsHide: true, timeout: 180_000 }
  );
  assert.equal(compile.status, 0, compile.error?.message ?? compile.stdout + compile.stderr);
  const run = spawnSync(exe, [out], { encoding: "utf8", windowsHide: true, timeout: 120_000 });
  assert.equal(run.status, 0, run.error?.message ?? run.stdout + run.stderr);
  const summary = JSON.parse(run.stdout.trim().split("\n").at(-1));
  cached = {
    summary,
    section: new Uint8Array(readFileSync(join(out, "mesh-sdf-section.bin"))),
    payload: new Uint8Array(readFileSync(join(out, "mesh-sdf-payload.bin")))
  };
  return cached;
}

const viewOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

test("C++ mesh SDF matches an independent brute-force distance and is thread-count invariant", (t) => {
  const oracle = buildOracle();
  if (oracle.skip) return t.skip(`原生编译器不可用：${oracle.skip}`);
  assert.equal(oracle.summary.failures, 0);
  assert.ok(oracle.summary.checked > 0);
  // Unit cube, h = 0.1 m: bricks within 0.4 m of the surface at mip 0 are 4 x 4 x 4.
  assert.deepEqual(oracle.summary.cubeBricks.slice(0, 1), [64]);
  assert.equal(oracle.summary.probeCentre, 255);
});

test("TS reads the C++ section and pages byte for byte", async (t) => {
  const oracle = buildOracle();
  if (oracle.skip) return t.skip(`原生编译器不可用：${oracle.skip}`);
  const { summary, section, payload } = oracle;
  const sdf = decodeMeshSdfSectionV1(viewOf(section), 3);
  const [cube, empty, quad] = sdf.assets;
  assert.deepEqual([...cube.brickCount], summary.cubeBricks);
  assert.deepEqual([...quad.brickCount], summary.quadBricks);
  assert.deepEqual([...empty.brickCount], [0, 0, 0]);
  assert.deepEqual([...cube.origin], summary.cubeOrigin.map(Math.fround));
  assert.equal(cube.brixelSize, Math.fround(summary.cubeBrixel));
  assert.deepEqual([...cube.gridBricks[0]], summary.cubeGrid0);
  assert.equal(quad.flags, MESH_SDF_ASSET_FLAGS.maskExcluded);
  assert.equal(cube.flags, 0);
  assert.equal(sdf.pageCount, summary.pages);
  assert.equal(meshSdfSectionLayoutV1(3, sdf.brickCount).sectionBytes, section.byteLength);

  const bricks = new Uint8Array(sdf.brickCount * MESH_SDF_BRICK_BYTES_V1);
  for (const block of sdf.pages) {
    const start = Number(block.offset);
    const decoded = await decodeAssetBlock(block, payload.subarray(start, start + block.encodedBytes));
    bricks.set(decoded, block.logicalId * MESH_SDF_BRICKS_PER_PAGE_V1 * MESH_SDF_BRICK_BYTES_V1);
  }
  // Probe (0.5, 0.5, 1.2) of the cube = mip 0 brick (3, 3, 4), sample (0, 0, 0).
  let probe = 255;
  for (let local = 0; local < cube.brickCount[0]; local++) {
    const brick = cube.firstBrick[0] + local;
    const coord = [...sdf.brickCoords.subarray(brick * 3, brick * 3 + 3)];
    if (coord[0] === 3 && coord[1] === 3 && coord[2] === 4) probe = bricks[brick * MESH_SDF_BRICK_BYTES_V1];
  }
  assert.equal(probe, summary.probeAbove);
  for (let brick = 0; brick < sdf.brickCount; brick++) {
    const samples = bricks.subarray(brick * MESH_SDF_BRICK_BYTES_V1, (brick + 1) * MESH_SDF_BRICK_BYTES_V1);
    assert.ok(samples.some((value) => value < 255), `brick ${brick} has a sample inside the band`);
  }
});

test("TS rejects the same section corruptions as C++", (t) => {
  const oracle = buildOracle();
  if (oracle.skip) return t.skip(`原生编译器不可用：${oracle.skip}`);
  const reject = (mutate, message) => {
    const bytes = oracle.section.slice();
    mutate(bytes, viewOf(bytes));
    assert.throws(() => decodeMeshSdfSectionV1(viewOf(bytes), 3), undefined, message);
  };
  const layout = meshSdfSectionLayoutV1(3, viewOf(oracle.section).getUint32(20, true));
  assert.throws(() => decodeMeshSdfSectionV1(viewOf(oracle.section), 2), undefined, "asset count");
  reject((bytes) => (bytes[0] ^= 1), "magic");
  reject((_, view) => view.setUint32(64 + 64 + 16, 1, true), "asset 1 brick range");
  reject((bytes) => {
    const first = bytes.slice(layout.brickTableOffset, layout.brickTableOffset + 8);
    bytes.copyWithin(layout.brickTableOffset, layout.brickTableOffset + 8, layout.brickTableOffset + 16);
    bytes.set(first, layout.brickTableOffset + 8);
  }, "brick order");
  reject((_, view) => view.setUint32(layout.pageDirectoryOffset + 56, 0, true), "page block kind");
  reject((_, view) => view.setFloat32(32, 0.2, true), "brixel size");
  reject((_, view) => view.setFloat32(64 + 60, 0, true), "asset brixel size");
  reject((_, view) => view.setUint16(64 + 58, 1, true), "asset reserved");
});

test("native cook writes a mesh SDF section that both pack validators accept", async (t) => {
  const cooker = nativeToolPath(NATIVE_TOOL_OUTPUTS.cooker, "EENGINE_NATIVE_COOKER_OUTPUT");
  if (!existsSync(cooker)) return t.skip("原生烘焙器未构建：npm --prefix engine run build:native-cooker");
  const out = join(root, ".local/mesh-sdf-format/pack");
  rmSync(out, { recursive: true, force: true });
  const source = join(root, "validation/public/assets/eengine/glb-web-product-v1.glb");
  const cook = spawnSync(cooker, [source, "--out", out, "--threads", "4"], { encoding: "utf8", windowsHide: true, timeout: 180_000 });
  assert.equal(cook.status, 0, cook.error?.message ?? cook.stdout + cook.stderr);
  const evidence = JSON.parse(cook.stdout.trim().split("\n").at(-1));
  assert.ok(evidence.sdfBricks > 0 && evidence.sdfPages > 0 && evidence.sdfCompressedBytes > 0);

  const packs = readdirSync(out).filter((name) => name.endsWith(".oegpack"));
  assert.ok(packs.length > 0);
  let bricks = 0;
  for (const name of packs) {
    const path = join(out, name);
    const validate = spawnSync(cooker, ["validate", path], { encoding: "utf8", windowsHide: true, timeout: 120_000 });
    assert.equal(validate.status, 0, validate.stdout + validate.stderr);
    const pack = await openOegPackV6(new MemoryRangeReadablePackV6(new Uint8Array(readFileSync(path))));
    assert.ok(pack.meshSdf, `${name} carries a mesh SDF section`);
    assert.equal(pack.meshSdf.assets.length, pack.assets.length);
    for (let page = 0; page < pack.meshSdf.pageCount; page++) {
      const decoded = await pack.readMeshSdfPage(page);
      assert.equal(decoded.byteLength, pack.meshSdf.pages[page].decodedBytes);
    }
    bricks += pack.meshSdf.brickCount;
  }
  assert.equal(bricks, evidence.sdfBricks);
});
