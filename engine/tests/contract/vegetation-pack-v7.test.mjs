import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { NATIVE_TOOL_OUTPUTS, nativeToolPath } from "../../tools/native-tool-paths.mjs";
import { installGeometryZstdNodeHost } from "../helpers/geometry-zstd-node-host.mjs";
import { MemoryRangeReadablePackV6 } from "../../.test-dist/assets/OegPackV6.js";
import { openOegPackV7 } from "../../.test-dist/assets/OegPackV7.js";

installGeometryZstdNodeHost();
const root = fileURLToPath(new URL("../../../", import.meta.url));
const out = join(root, ".local/vegetation-pack-v7-oracle");
const cooker = nativeToolPath(NATIVE_TOOL_OUTPUTS.cooker, "EENGINE_NATIVE_COOKER_OUTPUT");
// In-repo Pine prototypes (engine/tests/fixtures/vegetation-pack-v7, ~38 KB): a cardified MASK part
// (material 3) with a 64x64 box-downsampled coverage image (ground handoff in a patch -> 0-group
// scatter-patch domain) and an opaque part (material 12; PART_PROXY groups in an assembly domain).
const fixtures = join(root, "engine/tests/fixtures/vegetation-pack-v7");

const BOOT = 1, PROXY = 128;
// Vegetation section directory (§3.11): 13 tables x {u64 offset, u32 count, u32 stride}.
const T_PART_INSTANCE = 3, T_PART_INSTANCE_PAGE = 11, T_PACK_IMPORT = 12;
const PART_INSTANCE_STRIDE = 64, PART_INSTANCES_PER_PAGE = 1024, BLOB_ALIGN = 65536;
const FIRST_FRAME_LIMIT = 64 * 1024 * 1024;
const sha = (bytes) => new Uint8Array(createHash("sha256").update(bytes).digest());
const hex = (bytes) => Buffer.from(bytes).toString("hex");

/**
 * Synthetic job: species assembly "tree" (opaque part, PART_PROXY) + patches "grass-a" / "grass-b"
 * (coverage part, 0 groups) assigned to cells 0 and 1, so --pack writes species + 2 cell packs.
 */
function writeJob(dir) {
  const m0 = 3, p0 = join(fixtures, "mask-part.canonical"), c0 = join(fixtures, "coverage-m003-64.ecov");
  const m1 = 12, p1 = join(fixtures, "opaque-part.canonical");
  const place = (part, x, z, s) => `c ${part} ${s} 0 0 0 ${s} 0 0 0 ${s} ${x} 0 ${z}`;
  const job = [
    `part 0 ${m0} ${p0} ${c0}`, `part 1 ${m1} ${p1} -`,
    "cell 0 0 0 0 -1 0 4 2 4", "cell 1 1 0 4 -1 0 8 2 4",
    "assembly tree 4", place(1, 0, 0, 1), place(1, 1.5, 0, 0.8), place(1, -1, 1, 1.2),
    // Cell packs need resident geometry roots of their own: each cell also gets an opaque-part patch.
    "patch grass-a 4 1 0", place(0, 0, 0, 1), place(0, 1, 1, 1), place(0, -1, 0.5, 0.9),
    "patch shrub-a 4 1 0", place(1, 0, 0, 0.5), place(1, 1, 1, 0.6),
    "patch grass-b 4 1 1", place(0, 0.5, 0, 1.1), place(0, -1, -1, 1),
    "patch shrub-b 4 1 1", place(1, 0.5, 0.5, 0.5), place(1, -1, 0, 0.7), "end"
  ].join("\n");
  const path = join(dir, "job.txt");
  writeFileSync(path, job + "\n");
  return path;
}

/** Header-level accessors over a pack's resident metadata. */
function layout(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (at) => v.getUint32(at, true), u64 = (at) => Number(v.getBigUint64(at, true));
  const h = {
    v, u32, u64, assetCount: u32(40), groupCount: u32(52), pageCount: u32(56),
    asset: u64(72), groups: u64(96), pages: u64(104), query: u64(208), queryBytes: u64(216),
    blocks: (u64(256) + u64(264) + 15) & ~15, veg: u64(288)
  };
  h.assets = Array.from({ length: h.assetCount }, (_, a) => {
    const at = h.asset + a * 128;
    return { at, groupBegin: u32(at + 88), groupCount: u32(at + 92), bootstrapCount: u32(at + 100), flags: u32(at + 116) };
  });
  h.groupFlags = (g) => u32(h.groups + g * 16 + 12);
  /** Vegetation table t: directory entry address, offset (absolute for PartInstance), count, data base. */
  h.table = (t) => {
    const at = h.veg + t * 16, offset = u64(at);
    return { at, offset, count: u32(at + 8), base: t === T_PART_INSTANCE ? offset : h.veg + offset };
  };
  const q = h.query, clusterOffset = u32(q + 68);
  h.edges = [];
  for (let g = 0; g < h.groupCount; g++) {
    const begin = u32(q + 128 + g * 64 + 8), count = u32(q + 128 + g * 64 + 12);
    for (let c = begin; c < begin + count; c++) {
      const fine = u32(q + clusterOffset + c * 8);
      if (fine !== 0xffffffff) h.edges.push([g, fine]);
    }
  }
  return h;
}

/** Sets group flags in the directory and the query graph. */
function setGroupFlags(bytes, h, g, flags) {
  h.v.setUint32(h.groups + g * 16 + 12, flags, true);
  h.v.setUint32(h.query + 128 + g * 64 + 24, flags, true);
}

/** PartInstancePage (table 11) SHA-256 prefixes over the PartInstance blob in the page data region. */
function rehashPartInstancePages(bytes) {
  const h = layout(bytes);
  if (h.veg === 0) return;
  const blob = h.table(T_PART_INSTANCE), pages = h.table(T_PART_INSTANCE_PAGE);
  if (blob.count === 0 || blob.offset + blob.count * PART_INSTANCE_STRIDE > bytes.length) return;
  for (let p = 0; p < pages.count; p++) {
    const first = p * PART_INSTANCES_PER_PAGE, count = Math.min(PART_INSTANCES_PER_PAGE, blob.count - first);
    const start = blob.offset + first * PART_INSTANCE_STRIDE;
    bytes.set(sha(bytes.subarray(start, start + count * PART_INSTANCE_STRIDE)).subarray(0, 16), pages.base + p * 32);
  }
}

/** Pack content hash over resident metadata; covers the vegetation section and so tables 11 / 12. */
function rehashMetadata(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const metadata = bytes.slice(0, Number(v.getBigUint64(128, true)));
  metadata.fill(0, 176, 208);
  bytes.set(sha(metadata), 176);
}

/** Query / product hashes, then PartInstance page hashes (table 11), then the pack content hash. */
function rehash(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (at) => v.getUint32(at, true), u64 = (at) => Number(v.getBigUint64(at, true));
  const q = u64(208), qb = u64(216);
  const query = bytes.slice(q, q + qb);
  query.fill(0, 80, 112);
  bytes.set(sha(query), q + 80);
  const ranges = [[u64(72), u32(40) * 128], [u64(80), u32(44) * 4], [u64(88), u32(48) * 48], [u64(96), u32(52) * 16],
    [u64(104), u32(56) * 32], [u64(120), u32(64) * 4], [u64(112), u32(60) * 16], [q, qb], [u64(256), u64(264)]];
  const hash = createHash("sha256").update("EENGINE-GEOMETRY-PRODUCT-V5").update(bytes.subarray(144, 176));
  ranges.forEach(([start, length], i) => {
    const record = Buffer.alloc(12);
    record.writeUInt32LE(i, 0);
    record.writeBigUInt64LE(BigInt(length), 4);
    hash.update(record).update(sha(bytes.subarray(start, start + length)));
  });
  bytes.set(new Uint8Array(hash.digest()), 224);
  rehashPartInstancePages(bytes);
  rehashMetadata(bytes);
}

function cliValidate(path, metadataOnly, imports = []) {
  const args = ["validate", path, ...(metadataOnly ? ["--metadata-only"] : []), ...imports.flatMap((p) => ["--import", p])];
  const run = spawnSync(cooker, args, { encoding: "utf8", windowsHide: true, timeout: 120_000 });
  // The CLI prints the path unescaped; read the numeric fields only.
  if (run.status !== 0) return null;
  const field = (name) => Number(new RegExp(`"${name}":(\\d+)`).exec(run.stdout)?.[1]);
  return { firstFrameEnd: field("firstFrameEnd"), fileBytes: field("fileBytes"), pageBlobOffset: field("pageBlobOffset") };
}

const findPack = (dir) => join(dir, readdirSync(dir).find((f) => f.endsWith(".oegpack")));
const memory = (bytes) => new MemoryRangeReadablePackV6(bytes);

function cook() {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const job = writeJob(out);
  const packDir = join(out, "pack");
  const cooked = spawnSync(cooker, ["vegetation-assembly", job, out, "--threads", "4", "--pack", packDir], { encoding: "utf8", windowsHide: true, timeout: 300_000 });
  assert.equal(cooked.status, 0, cooked.stderr);
  const summary = JSON.parse(cooked.stdout.trim().split("\n").pop());
  const cellDirs = readdirSync(packDir).filter((f) => /^cell-\d+$/.test(f)).sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)));
  return {
    summary, packDir, speciesPath: findPack(join(packDir, "species")),
    cellPaths: cellDirs.map((d) => findPack(join(packDir, d))),
    manifest: JSON.parse(readFileSync(join(packDir, "vegetation-packs.json"), "utf8"))
  };
}

/**
 * A pack whose first frame exceeds 64 MiB: zero bytes are inserted at the page data start and every
 * absolute page-block / PartInstance offset and the header's page-blob offset shift by the same delta.
 */
function inflateFirstFrame(bytes, pageBlobOffset) {
  const delta = FIRST_FRAME_LIMIT;
  const result = new Uint8Array(bytes.length + delta);
  result.set(bytes.subarray(0, pageBlobOffset), 0);
  result.set(bytes.subarray(pageBlobOffset), pageBlobOffset + delta);
  const l = layout(result);
  for (let p = 0; p < l.pageCount; p++)
    for (const at of [l.blocks + p * 128 + 32, l.blocks + p * 128 + 64 + 32])
      l.v.setBigUint64(at, l.v.getBigUint64(at, true) + BigInt(delta), true);
  const blob = l.table(T_PART_INSTANCE);
  if (blob.count) l.v.setBigUint64(blob.at, BigInt(blob.offset + delta), true);
  for (let at = 0; at < 320; at += 8)
    if (Number(l.v.getBigUint64(at, true)) === pageBlobOffset) l.v.setBigUint64(at, BigInt(pageBlobOffset + delta), true);
  return result;
}

test("OEGPACK 7 oracle: C++ and TS agree on species + cell packs and reject §3.9 / §3.11 violations", async (t) => {
  if (!existsSync(cooker)) return t.skip("原生 cooker 未构建（npm --prefix engine run build:native-cooker）");
  const { summary, packDir, speciesPath, cellPaths, manifest } = cook();
  assert.ok(cellPaths.length >= 2, `expected >= 2 cell packs, got ${cellPaths.length}`);
  const original = new Uint8Array(readFileSync(speciesPath));

  // Positive (species): both accept; the same first-frame range.
  const cpp = cliValidate(speciesPath, false);
  assert.ok(cpp, "C++ rejects the species pack");
  const ts = await openOegPackV7(memory(original), { verifyPages: true });
  assert.equal(String(ts.firstFrameEnd), String(cpp.firstFrameEnd));
  assert.equal(cpp.firstFrameEnd, summary.pack.species.firstFrameEnd);
  const h = layout(original);
  const domain = h.assets.find((a) => (a.flags & 2) !== 0);
  const part = h.assets.filter((a) => (a.flags & 1) !== 0 && a.bootstrapCount > 0).sort((x, y) => y.groupCount - x.groupCount)[0];
  assert.ok(domain && part, "species pack lacks an assembly domain or a part");
  const proxyGroups = [];
  for (let g = domain.groupBegin; g < domain.groupBegin + domain.groupCount; g++) if (h.groupFlags(g) & PROXY) proxyGroups.push(g);
  assert.ok(proxyGroups.length > 0, "assembly domain has no PART_PROXY group");
  for (const [p, page] of ts.pages.entries()) {
    const end = page.query.offset + BigInt(page.query.encodedBytes);
    if (p < ts.bootstrapPageCount) assert.ok(end <= ts.firstFrameEnd);
    else assert.ok(page.geometry.offset >= ts.firstFrameEnd);
  }
  assert.ok(ts.vegetationSectionBytes > 0n && ts.vegetationSectionOffset + ts.vegetationSectionBytes <= ts.firstFrameEnd);
  assert.equal(manifest.schema, "eengine-vegetation-packs-v1");
  assert.equal(join(packDir, manifest.species.file), speciesPath);
  assert.equal(manifest.species.packContentHash, hex(ts.packContentHash));
  assert.equal(manifest.species.fileBytes, statSync(speciesPath).size);
  assert.equal(manifest.species.firstFrameEnd, cpp.firstFrameEnd);
  assert.equal(manifest.species.assetCount, ts.assets.length);

  // Positive (cells): with the species import both accept; blob outside the first frame; manifest matches.
  assert.equal(manifest.cells.length, cellPaths.length);
  const cells = [];
  for (const [i, path] of cellPaths.entries()) {
    const bytes = new Uint8Array(readFileSync(path));
    const c = cliValidate(path, false, [speciesPath]);
    assert.ok(c, `C++ rejects cell pack ${i} with --import`);
    const tc = await openOegPackV7(memory(bytes), { verifyPages: true, imports: [memory(original)] });
    assert.equal(String(tc.firstFrameEnd), String(c.firstFrameEnd));
    assert.equal(tc.importCount, 1);
    const l = layout(bytes), blob = l.table(T_PART_INSTANCE);
    assert.ok(blob.count > 0, `cell pack ${i} has no PartInstance blob`);
    assert.ok(blob.offset >= c.firstFrameEnd && blob.offset % BLOB_ALIGN === 0, `cell pack ${i} blob is inside the first frame`);
    const entry = manifest.cells[i];
    assert.equal(join(packDir, entry.file), path);
    assert.equal(entry.packContentHash, hex(tc.packContentHash));
    assert.equal(entry.fileBytes, bytes.length);
    assert.equal(entry.firstFrameEnd, c.firstFrameEnd);
    assert.equal(entry.assetCount, tc.assets.length);
    assert.equal(summary.pack.cells[i].firstFrameEnd, c.firstFrameEnd);
    cells.push({ path, bytes, firstFrameEnd: c.firstFrameEnd, pageBlobOffset: c.pageBlobOffset });
  }

  // Negative (species, §3.9): each corruption rehashed so only the targeted rule can fail; both reject.
  const parentsOf = (g) => h.edges.filter(([, c]) => c === g).map(([p]) => p);
  const corruptions = {
    "装配域 bootstrap 组父组非 bootstrap": (b, l) => {
      const g = [...Array(domain.groupCount).keys()].map((i) => domain.groupBegin + i)
        .find((x) => (l.groupFlags(x) & BOOT) && parentsOf(x).some((p) => l.groupFlags(p) & BOOT));
      assert.ok(g !== undefined, "no bootstrap group with a bootstrap parent");
      const parent = parentsOf(g).find((p) => l.groupFlags(p) & BOOT);
      setGroupFlags(b, l, parent, l.groupFlags(parent) & ~BOOT);
    },
    "普通资产非根组带 bootstrap": (b, l) => {
      const g = [...Array(part.groupCount).keys()].map((i) => part.groupBegin + i).find((x) => parentsOf(x).length > 0 && !(l.groupFlags(x) & BOOT));
      assert.ok(g !== undefined, "part has no non-root group");
      setGroupFlags(b, l, g, l.groupFlags(g) | BOOT);
    },
    "首帧范围违例（非前缀页标 bootstrap）": (b, l) => {
      const p = ts.bootstrapPageCount + 1;
      assert.ok(p < l.pageCount, "too few pages");
      l.v.setUint32(l.pages + p * 32 + 28, BOOT, true);
    },
    "PART_PROXY 带 bootstrap": (b, l) => setGroupFlags(b, l, proxyGroups[0], l.groupFlags(proxyGroups[0]) | BOOT),
    "普通资产 0 bootstrap 页": (b, l) => l.v.setUint32(part.at + 100, 0, true),
    "codec 2 几何块": (b, l) => l.v.setUint32(l.blocks + 48, 2, true),
    "非 bootstrap 页块偏移落进首帧范围": (b, l) => {
      const p = ts.bootstrapPageCount;
      assert.ok(p < l.pageCount, "no non-bootstrap page");
      l.v.setBigUint64(l.blocks + p * 128 + 32, 0n, true);
    }
  };
  let rejected = 0;
  for (const [name, corrupt] of Object.entries(corruptions)) {
    const bytes = original.slice();
    corrupt(bytes, layout(bytes));
    rehash(bytes);
    const path = join(out, `corrupt-${rejected}.oegpack`);
    writeFileSync(path, bytes);
    assert.equal(cliValidate(path, true), null, `C++ accepts: ${name}`);
    await assert.rejects(openOegPackV7(memory(bytes)), /./, `TS accepts: ${name}`);
    ++rejected;
  }
  assert.equal(rejected, 7);

  // Negative (cell, §3.11 package rules): validated with the species import on both sides.
  const [cellA, cellB] = cells;
  const speciesDomainOrdinal = h.assets.findIndex((a) => (a.flags & 6) !== 0);
  assert.ok(speciesDomainOrdinal >= 0, "species pack has no domain asset");
  // Each case may return { imports, replace, post }; post runs after rehash (a deliberately stale hash).
  const cellCorruptions = {
    "PartInstance blob 落进首帧": (b, l) => l.v.setBigUint64(l.table(T_PART_INSTANCE).at, BigInt(cellA.pageBlobOffset), true),
    "PartInstance blob 非规范位置": (b, l) => l.v.setBigUint64(l.table(T_PART_INSTANCE).at, BigInt(l.table(T_PART_INSTANCE).offset + BLOB_ALIGN), true),
    "对齐填充非零": (b, l) => {
      const at = l.table(T_PART_INSTANCE).offset - 1;
      assert.ok(at >= cellA.firstFrameEnd, "no alignment padding before the blob");
      b[at] = 0x5a;
    },
    "PartInstance 页哈希错": () => ({ post: (b) => { b[layout(b).table(T_PART_INSTANCE_PAGE).base] ^= 0xff; rehashMetadata(b); } }),
    "导入哈希不符": (b, l) => { b[l.table(T_PACK_IMPORT).base] ^= 0xff; },
    "导入深度 >1": (b, l) => {
      // Import cell B (which itself imports species) with its real hash / asset count.
      const imp = l.table(T_PACK_IMPORT).base;
      b.set(cellB.bytes.subarray(176, 208), imp);
      l.v.setUint32(imp + 32, layout(cellB.bytes).assetCount, true);
      return { imports: [cellB.path] };
    },
    "导入个数不符": () => ({ imports: [speciesPath, speciesPath] }),
    "首帧超限": (b) => ({ replace: inflateFirstFrame(b, cellA.pageBlobOffset) }),
    "导入包装配域被当部件引用": (b, l) => l.v.setUint32(l.table(T_PART_INSTANCE).offset + 48, speciesDomainOrdinal, true)
  };
  let cellRejected = 0;
  for (const [name, corrupt] of Object.entries(cellCorruptions)) {
    let bytes = cellA.bytes.slice();
    const plan = corrupt(bytes, layout(bytes)) ?? {};
    if (plan.replace) bytes = plan.replace;
    rehash(bytes);
    plan.post?.(bytes);
    const imports = plan.imports ?? [speciesPath];
    const path = join(out, `corrupt-cell-${cellRejected}.oegpack`);
    writeFileSync(path, bytes);
    assert.equal(cliValidate(path, true, imports), null, `C++ accepts: ${name}`);
    await assert.rejects(openOegPackV7(memory(bytes), { imports: imports.map((p) => memory(new Uint8Array(readFileSync(p)))) }), /./, `TS accepts: ${name}`);
    ++cellRejected;
  }
  assert.equal(cellRejected, 9);
});
