import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { NATIVE_TOOL_OUTPUTS, nativeToolPath } from "../../tools/native-tool-paths.mjs";
import { installGeometryZstdNodeHost } from "../helpers/geometry-zstd-node-host.mjs";

installGeometryZstdNodeHost();

// M2-1c-ii (ABI 13): the Web cooker's complete OEGPACK 7 pack must be byte-identical to the
// native `--pack-format 7 --canonical-input 1 --position-step-log2 k` pack of the same canonical
// geometry. Each canonical OECAN003 input is re-encoded through the Web canonical ABI (same
// vertices, indices, masks, appearance and contact locks) so both cookers see one geometry.
//
// Fixture generation: the strict parity input is a binary-exact grid (as in
// geometry-differential-corpus): every coordinate and normal is a dyadic rational, so no
// platform libm result reaches the cooked bytes. It is regenerated on every run by
// `buildExactGridGlb` below -> native `--canonical-output` -> OECAN003, nothing binary is checked in.
const root = fileURLToPath(new URL("../../../", import.meta.url));
const out = join(root, ".local/web-native-v7-parity");
const cooker = nativeToolPath(NATIVE_TOOL_OUTPUTS.cooker, "EENGINE_NATIVE_COOKER_OUTPUT");
const opaquePart = join(root, "engine/tests/fixtures/vegetation-pack-v7/opaque-part.canonical");
const wasm = join(root, "engine/src/assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.wasm");
const abi = await import("../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js");
const factory = (await import("../../src/assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.mjs")).default;

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const STEP = -14;

/** Binary-exact single-mesh grid GLB (POSITION + NORMAL + u32 indices). */
function buildExactGridGlb(size = 41) {
  const vertexCount = size * size;
  const positions = new Float32Array(vertexCount * 3),
    normals = new Float32Array(vertexCount * 3);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const v = y * size + x;
      positions.set([x * 0.125, y * 0.125, (x % 5) * 0.0625 + (y % 7) * 0.03125], v * 3);
      normals.set([0, 0, 1], v * 3);
    }
  const indices = new Uint32Array((size - 1) * (size - 1) * 6);
  let c = 0;
  for (let y = 0; y < size - 1; y++)
    for (let x = 0; x < size - 1; x++) {
      const a = y * size + x;
      indices.set([a, a + 1, a + size + 1, a, a + size + 1, a + size], c);
      c += 6;
    }
  const chunks = [positions, normals, indices];
  const offsets = [];
  let bin = 0;
  for (const chunk of chunks) {
    offsets.push(bin);
    bin += chunk.byteLength;
  }
  const binary = new Uint8Array(bin);
  chunks.forEach((chunk, i) => binary.set(new Uint8Array(chunk.buffer), offsets[i]));
  const lo = [0, 0, 0],
    hi = [(size - 1) * 0.125, (size - 1) * 0.125, 4 * 0.0625 + 6 * 0.03125];
  const json = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, mode: 4 }] }],
    buffers: [{ byteLength: bin }],
    bufferViews: chunks.map((chunk, i) => ({
      buffer: 0,
      byteOffset: offsets[i],
      byteLength: chunk.byteLength,
      target: i === 2 ? 34963 : 34962
    })),
    accessors: [
      { bufferView: 0, componentType: 5126, count: vertexCount, type: "VEC3", min: lo, max: hi },
      { bufferView: 1, componentType: 5126, count: vertexCount, type: "VEC3" },
      { bufferView: 2, componentType: 5125, count: indices.length, type: "SCALAR" }
    ]
  };
  let text = JSON.stringify(json);
  while (text.length % 4) text += " ";
  const jsonBytes = new TextEncoder().encode(text);
  const glb = new Uint8Array(12 + 8 + jsonBytes.length + 8 + bin);
  const view = new DataView(glb.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, glb.length, true);
  view.setUint32(12, jsonBytes.length, true);
  view.setUint32(16, 0x4e4f534a, true);
  glb.set(jsonBytes, 20);
  const binHeader = 20 + jsonBytes.length;
  view.setUint32(binHeader, bin, true);
  view.setUint32(binHeader + 4, 0x004e4942, true);
  glb.set(binary, binHeader + 8);
  return glb;
}

function exactGridCanonical() {
  mkdirSync(out, { recursive: true });
  const glbPath = join(out, "exact-grid.glb"),
    canonPath = join(out, "exact-grid.canonical");
  writeFileSync(glbPath, buildExactGridGlb());
  const r = spawnSync(cooker, [glbPath, "--canonical-output", canonPath], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return canonPath;
}

/** OECAN003: 96-byte header, 72-byte (18 f32) vertices, u32 indices, u8 contact locks. */
function webDomainFromNative(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(new TextDecoder().decode(bytes.subarray(0, 8)), "OECAN003");
  const vertexCount = view.getUint32(40, true),
    indexCount = view.getUint32(44, true);
  const attributeMask = view.getUint32(12, true),
    generatedMask = view.getUint32(80, true);
  const v0 = 96,
    i0 = v0 + vertexCount * 72,
    l0 = i0 + indexCount * 4;
  const declared = attributeMask & ~generatedMask;
  return {
    materialId: 0,
    emissionMask: view.getUint32(16, true),
    meshletFlags: view.getUint32(8, true),
    attributeMask: declared,
    generateNormals: (declared & abi.WEB_GEOMETRY_ATTRIBUTE_NORMAL) === 0,
    appearance: {
      normalUvSet: view.getInt32(20, true),
      uvWeights: Array.from({ length: 4 }, (_, i) => view.getFloat32(24 + i * 4, true))
    },
    vertices: new Float32Array(bytes.slice(v0, i0).buffer),
    indices: new Uint32Array(bytes.slice(i0, l0).buffer),
    boundaryLocks: new Uint8Array(bytes.slice(l0, l0 + vertexCount))
  };
}

function nativePack(fixture, step, tag) {
  const dir = join(out, `native-${tag}${-step}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const r = spawnSync(
    cooker,
    [fixture, "--out", dir, "--threads", "2", "--pack-format", "7", "--canonical-input", "1", "--position-step-log2", String(step)],
    { encoding: "utf8" }
  );
  assert.equal(r.status, 0, r.stderr);
  const packs = readdirSync(dir).filter((f) => f.endsWith(".oegpack"));
  assert.equal(packs.length, 1);
  return new Uint8Array(readFileSync(join(dir, packs[0])));
}

async function webCooker() {
  const wasmBytes = readFileSync(wasm);
  const module = await factory({
    instantiateWasm(info, receive) {
      WebAssembly.instantiate(wasmBytes, info).then((result) => receive(result.instance));
      return {};
    }
  });
  const recipe = abi.encodeWebGeometryCookRecipeV1();
  return (fixture, step) => {
    const canonical = abi.encodeWebCanonicalGeometryV1([webDomainFromNative(new Uint8Array(readFileSync(fixture)))]);
    return abi.cookWebGeometryV5PackV1(module, canonical, recipe, step, 256 * 1024 * 1024);
  };
}

test("M2-1c-ii: Web V5 pack is byte-identical to the native OEGPACK 7 pack and validates", { timeout: 300_000 }, async (t) => {
  if (!existsSync(cooker)) return t.skip("native cooker not built");
  const web = await webCooker();
  const fixture = exactGridCanonical();

  const webBytes = web(fixture, STEP);
  const nativeBytes = nativePack(fixture, STEP, "grid");
  assert.equal(webBytes.byteLength, nativeBytes.byteLength, "Web and native OEGPACK 7 sizes differ");
  assert.equal(sha(webBytes), sha(nativeBytes), "Web and native OEGPACK 7 must be byte-identical");

  // Negative: another step must change the pack; out-of-range steps are rejected.
  assert.notEqual(sha(web(fixture, STEP + 1)), sha(webBytes), "changing positionStepLog2 must change the pack");
  assert.throws(() => web(fixture, 1), /positionStepLog2/);
  assert.throws(() => web(fixture, -41), /positionStepLog2/);

  // The Web pack passes the native validator.
  const webPath = join(out, "web-grid.oegpack");
  writeFileSync(webPath, webBytes);
  const v = spawnSync(cooker, ["validate", webPath], { encoding: "utf8" });
  assert.equal(v.status, 0, `validate failed: ${v.stderr}`);
});

// KNOWN GAP, NOT A RELAXED STANDARD. On the real-world opaque-part fixture (non-dyadic
// coordinates) Web and native differ by exactly one float32 in page 1 (bytes 40-42 of the
// decoded page payload) and by one byte of total pack length, because a libm-backed function
// in the cook math rounds differently under Emscripten and MSVC. Fixing it is M2-1c-iii
// (deterministic implementation on both sides). This test pins the difference exactly: if it
// grows, shrinks, moves or disappears the test fails and this record must be updated.
test("M2-1c-ii known gap: opaque-part Web/native difference is pinned exactly (M2-1c-iii)", { timeout: 300_000 }, async (t) => {
  if (!existsSync(cooker)) return t.skip("native cooker not built");
  const web = await webCooker();
  const webBytes = web(opaquePart, STEP);
  const nativeBytes = nativePack(opaquePart, STEP, "opaque");
  assert.equal(webBytes.byteLength, 18_926, "Web opaque-part pack length changed");
  assert.equal(nativeBytes.byteLength, 18_927, "native opaque-part pack length changed");
  const webPack = await openPack(webBytes),
    nativePack7 = await openPack(nativeBytes);
  assert.equal(webPack.pages.length, nativePack7.pages.length, "page count changed");
  for (let p = 0; p < webPack.pages.length; p++) {
    const a = (await webPack.readPage(p)).bytes,
      b = (await nativePack7.readPage(p)).bytes;
    assert.equal(a.byteLength, b.byteLength, `page ${p} decoded size differs`);
    const diff = [];
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff.push(i);
    if (p !== 1) {
      assert.deepEqual(diff, [], `page ${p} must be identical`);
      continue;
    }
    assert.ok(diff.length > 0 && diff.every((i) => i >= 40 && i <= 42), `page 1 must differ only inside bytes 40-42, got ${diff}`);
    const bits = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(40, true);
    assert.equal(bits(a), 0x3d9b42d5, "Web page 1 float at offset 40 changed");
    assert.equal(bits(b), 0x3d9d1fb5, "native page 1 float at offset 40 changed");
  }
});

async function openPack(bytes) {
  const { openOegPackV7 } = await import("../../.test-dist/assets/OegPackV7.js");
  const { MemoryRangeReadablePack } = await import("../../.test-dist/assets/OegPackRange.js");
  return openOegPackV7(new MemoryRangeReadablePack(bytes));
}
