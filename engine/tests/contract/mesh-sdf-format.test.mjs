import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { CLIPPER2_COMPAT_FLAGS, compilerProbe } from "../../tools/native-compiler.mjs";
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

// GI P2-1b: MASK triangles are cut along their alpha coverage before the SDF is computed.
let maskCached;
function buildMaskOracle() {
  if (maskCached) return maskCached;
  const probe = compilerProbe();
  if (!probe.usable) return (maskCached = { skip: probe.reason });
  const out = join(root, ".local/mesh-sdf-format/mask");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const core = join(root, "engine/tools/asset-core");
  const exe = join(out, process.platform === "win32" ? "mask-oracle.exe" : "mask-oracle");
  const compile = spawnSync(
    probe.compiler,
    [
      "-std=c++20",
      "-O2",
      "-DNOMINMAX",
      "-Wall",
      "-Wextra",
      ...CLIPPER2_COMPAT_FLAGS,
      `-I${join(core, "include")}`,
      `-I${join(core, "vendor/clipper2/include")}`,
      `-I${join(core, "vendor/earcut/include")}`,
      join(core, "tests/MeshSdfMaskTest.cpp"),
      join(core, "src/geometry/MeshSdf.cpp"),
      join(core, "src/geometry/MeshSdfMask.cpp"),
      join(core, "src/vegetation/Cardify.cpp"),
      join(core, "src/geometry/CanonicalGeometry.cpp"),
      join(core, "src/Hash.cpp"),
      ...["clipper.engine.cpp", "clipper.offset.cpp", "clipper.rectclip.cpp"].map((file) => join(core, "vendor/clipper2/src", file)),
      "-o",
      exe
    ],
    { encoding: "utf8", windowsHide: true, timeout: 300_000 }
  );
  assert.equal(compile.status, 0, compile.error?.message ?? compile.stdout + compile.stderr);
  const run = spawnSync(exe, [out], { encoding: "utf8", windowsHide: true, timeout: 120_000 });
  assert.equal(run.status, 0, run.error?.message ?? run.stdout + run.stderr);
  return (maskCached = { out, summary: JSON.parse(run.stdout.trim().split("\n").at(-1)) });
}

test("MASK triangles are cut along their alpha coverage: area, bounds, flags and SDF match the analytic shape", (t) => {
  const oracle = buildMaskOracle();
  if (oracle.skip) return t.skip(`原生编译器不可用：${oracle.skip}`);
  assert.equal(oracle.summary.failures, 0);
  assert.ok(Math.abs(oracle.summary.area - 0.5) < 0.005);
  assert.ok(oracle.summary.maxX <= 0.5 + 1e-4);
  assert.ok(oracle.summary.worst <= 1);
});

test("native domain-list cook resolves MASK through the coverage column", async (t) => {
  const cooker = nativeToolPath(NATIVE_TOOL_OUTPUTS.cooker, "EENGINE_NATIVE_COOKER_OUTPUT");
  if (!existsSync(cooker)) return t.skip("原生烘焙器未构建：npm --prefix engine run build:native-cooker");
  const oracle = buildMaskOracle();
  if (oracle.skip) return t.skip(`原生编译器不可用：${oracle.skip}`);
  const { out } = oracle;
  const domain = join(out, "mask-quad.oelod");
  const cook = spawnSync(cooker, [join(out, "mask-quad.ocanon"), "--domain-output", domain, "--threads", "2"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 120_000
  });
  assert.equal(cook.status, 0, cook.stdout + cook.stderr);
  const bytes = statSync(domain).size;
  const assemble = async (coverage) => {
    const dir = join(out, `pack-${coverage === "-" ? "none" : coverage}`);
    rmSync(dir, { recursive: true, force: true });
    const list = join(out, `domains-${coverage === "-" ? "none" : coverage}.txt`);
    const column = coverage === "-" ? "-" : join(out, `mask-${coverage}.ecov`);
    writeFileSync(list, `0\t${bytes}\t1\t${column}\t${domain}\n`);
    const run = spawnSync(cooker, [list, "--domain-list", "1", "--out", dir, "--threads", "2"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 120_000
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const evidence = JSON.parse(run.stdout.trim().split("\n").at(-1));
    const name = readdirSync(dir).find((file) => file.endsWith(".oegpack"));
    const validate = spawnSync(cooker, ["validate", join(dir, name)], { encoding: "utf8", windowsHide: true, timeout: 120_000 });
    assert.equal(validate.status, 0, validate.stdout + validate.stderr);
    const pack = await openOegPackV6(new MemoryRangeReadablePackV6(new Uint8Array(readFileSync(join(dir, name)))));
    return { evidence, sdf: pack.meshSdf.assets[0] };
  };
  const none = await assemble("-");
  const half = await assemble("half");
  const full = await assemble("full");
  const empty = await assemble("empty");
  const bricks = (sdf) => sdf.brickCount.reduce((sum, count) => sum + count, 0);
  // No coverage: the MASK quad is excluded and flagged, so the asset has no SDF at all.
  assert.equal(none.sdf.flags, MESH_SDF_ASSET_FLAGS.maskExcluded);
  assert.equal(bricks(none.sdf), 0);
  assert.ok(none.evidence.sdfMaskTrianglesExcluded > 0 && none.evidence.sdfMaskTrianglesResolved === 0);
  // Coverage: every MASK triangle is resolved, and the stored SDF follows the covered area.
  for (const run of [half, full, empty]) {
    assert.equal(run.sdf.flags, MESH_SDF_ASSET_FLAGS.maskCoverage);
    assert.equal(run.evidence.sdfMaskTrianglesExcluded, 0);
    assert.equal(run.evidence.sdfMaskTrianglesResolved, none.evidence.sdfMaskTrianglesExcluded);
  }
  assert.equal(bricks(empty.sdf), 0);
  assert.ok(bricks(half.sdf) > 0 && bricks(half.sdf) < bricks(full.sdf));
  // The half quad (x <= 1 m of 2 m) has a narrower mip-0 grid than the full quad.
  assert.ok(half.sdf.gridBricks[0][0] < full.sdf.gridBricks[0][0]);
  assert.equal(half.sdf.gridBricks[0][1], full.sdf.gridBricks[0][1]);
});
