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

// Decision (28): OEGPACK 7 mesh SDF section. (1) V6 and V7 packs of one canonical input carry
// byte-identical SDF sections (modulo the page block offsets) and decoded pages; (2) C++ and TS
// reject the same malformed SDF ranges with the same rule; (3) Web and native V7 stay identical
// (web-native-v7-parity.test.mjs).
const root = fileURLToPath(new URL("../../../", import.meta.url));
const out = join(root, ".local/oegpack-v7-mesh-sdf");
const cooker = nativeToolPath(NATIVE_TOOL_OUTPUTS.cooker, "EENGINE_NATIVE_COOKER_OUTPUT");
const fixture = join(root, "engine/tests/fixtures/vegetation-pack-v7/opaque-part.canonical");
const { openOegPackV6 } = await import("../../.test-dist/assets/OegPackV6.js");
const { openOegPackV7 } = await import("../../.test-dist/assets/OegPackV7.js");
const { meshSdfSourceFromPackV1 } = await import("../../.test-dist/assets/geometry-product/GeometryMeshSdfSourceV1.js");
const { meshSdfSectionLayoutV1 } = await import("../../.test-dist/assets/MeshSdfFormatV1.js");

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const STEP = -14;

function cook(tag, args) {
  const dir = join(out, tag);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const r = spawnSync(cooker, [fixture, "--out", dir, "--threads", "2", "--canonical-input", "1", ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const packs = readdirSync(dir).filter((f) => f.endsWith(".oegpack"));
  assert.equal(packs.length, 1);
  return { path: join(dir, packs[0]), bytes: new Uint8Array(readFileSync(join(dir, packs[0]))) };
}

const source = (bytes) => ({
  byteLength: bytes.byteLength,
  async read(offset, length) {
    const at = Number(offset);
    return bytes.slice(at, at + length).buffer;
  }
});

const sdfRange = (bytes) => {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return [Number(v.getBigUint64(272, true)), Number(v.getBigUint64(280, true))];
};

/** Section bytes with the page block offsets (file-position dependent) zeroed. */
function sectionWithoutOffsets(bytes, assetCount) {
  const [offset, size] = sdfRange(bytes);
  const section = bytes.slice(offset, offset + size);
  const v = new DataView(section.buffer);
  const brickCount = v.getUint32(20, true);
  const layout = meshSdfSectionLayoutV1(assetCount, brickCount);
  for (let at = layout.pageDirectoryOffset; at < size; at += 64) v.setBigUint64(at + 32, 0n, true);
  return section;
}

test("decision (28): V6 and V7 carry the same mesh SDF section and pages", { timeout: 300_000 }, async (t) => {
  if (!existsSync(cooker)) return t.skip("native cooker not built");
  const v6 = cook("v6", ["--pack-format", "6"]);
  const v7 = cook("v7", ["--pack-format", "7", "--position-step-log2", String(STEP)]);
  const p6 = await openOegPackV6(source(v6.bytes));
  const p7 = await openOegPackV7(source(v7.bytes));
  assert.ok(p6.meshSdf && p7.meshSdf, "both packs carry a mesh SDF section");
  assert.ok(p7.meshSdf.brickCount > 0, "the fixture yields bricks");
  assert.equal(sdfRange(v7.bytes)[1], sdfRange(v6.bytes)[1], "section sizes differ");
  assert.equal(sha(sectionWithoutOffsets(v7.bytes, 1)), sha(sectionWithoutOffsets(v6.bytes, 1)), "SDF sections must be byte-identical");
  const s6 = meshSdfSourceFromPackV1(p6), s7 = meshSdfSourceFromPackV1(p7);
  for (let page = 0; page < s7.section.pageCount; page++)
    assert.equal(sha(await s7.readPage(page)), sha(await s6.readPage(page)), `decoded SDF page ${page} differs`);
  const v = spawnSync(cooker, ["validate", v7.path], { encoding: "utf8" });
  assert.equal(v.status, 0, v.stderr);
});

test("decision (28): C++ and TS reject malformed OEGPACK 7 SDF ranges with the same rule", { timeout: 300_000 }, async (t) => {
  if (!existsSync(cooker)) return t.skip("native cooker not built");
  const v7 = cook("v7-neg", ["--pack-format", "7", "--position-step-log2", String(STEP)]);
  const [offset, size] = sdfRange(v7.bytes);
  const cases = [
    ["offset without bytes", (v) => v.setBigUint64(280, 0n, true), /mesh SDF section range is noncanonical/],
    ["bytes without offset", (v) => v.setBigUint64(272, 0n, true), /mesh SDF section range is noncanonical/],
    ["section moved off the block directory", (v) => v.setBigUint64(272, BigInt(offset + 16), true), /mesh SDF section does not follow the block directory/],
    ["section past metadata", (v) => v.setBigUint64(280, BigInt(size) + 1n << 20n, true), /mesh SDF section table range\/alignment is invalid|mesh SDF section/],
    ["section size off by 16", (v) => v.setBigUint64(280, BigInt(size - 16), true), /mesh SDF section/, true]
  ];
  for (const [name, mutate, rule, rehash] of cases) {
    const bytes = v7.bytes.slice();
    mutate(new DataView(bytes.buffer));
    if (rehash) {
      // Decision (25c): recompute packContentHash so the target rule, not the hash, rejects the pack.
      const pageBlobOffset = Number(new DataView(bytes.buffer).getBigUint64(128, true));
      const metadata = bytes.slice(0, pageBlobOffset);
      metadata.fill(0, 176, 208);
      bytes.set(createHash("sha256").update(metadata).digest(), 176);
    }
    const path = join(out, `neg-${name.replaceAll(" ", "-")}.oegpack`);
    writeFileSync(path, bytes);
    const r = spawnSync(cooker, ["validate", path], { encoding: "utf8" });
    assert.notEqual(r.status, 0, `C++ accepted: ${name}`);
    assert.match(r.stderr, rule, `C++ rule for ${name}: ${r.stderr}`);
    await assert.rejects(openOegPackV7(source(bytes)), (error) => rule.test(error.message), `TS rule for ${name}`);
  }
});
