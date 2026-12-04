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
import * as V6Module from "../../.test-dist/assets/OegPackV6.js";
import * as RangeModule from "../../.test-dist/assets/OegPackRange.js";
import { ASSEMBLY_FLAGS, VEGETATION_INVALID_ID, decodeAssemblyRecord, encodeAssemblyRecord } from "../../.test-dist/assets/geometry-product/VegetationSections.js";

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

/** Runs a validation expected to fail; returns the CLI's stderr+stdout text (null when it accepted). */
function cliReject(path, metadataOnly, imports = []) {
  const args = ["validate", path, ...(metadataOnly ? ["--metadata-only"] : []), ...imports.flatMap((p) => ["--import", p])];
  const run = spawnSync(cooker, args, { encoding: "utf8", windowsHide: true, timeout: 120_000 });
  return run.status === 0 ? null : `${run.stderr}\n${run.stdout}`;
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
  // Header pageBlobOffset stays (metadata unchanged); only fileBytes grows. Both validators must then
  // report the 64 MiB first-frame rule before any block-coverage check (decision 25).
  l.v.setBigUint64(136, BigInt(result.length), true);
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
    "codec 2 查询块": (b, l) => l.v.setUint32(l.blocks + 64 + 48, 2, true),
    "非 bootstrap 页块偏移落进首帧范围": (b, l) => {
      const p = ts.bootstrapPageCount;
      assert.ok(p < l.pageCount, "no non-bootstrap page");
      l.v.setBigUint64(l.blocks + p * 128 + 32, 0n, true);
    }
  };
  // Each negative must be rejected for its target rule on both sides (C++ stderr and TS message).
  const speciesRule = {
    "装配域 bootstrap 组父组非 bootstrap": /domain bootstrap set omits a refine-DAG root/,
    "普通资产非根组带 bootstrap": /bootstrap group set does not equal refine-DAG roots/,
    "首帧范围违例（非前缀页标 bootstrap）": /bootstrap pages are not a page-id prefix/,
    "PART_PROXY 带 bootstrap": /PART_PROXY group must be an unpaged, non-bootstrap header/,
    "普通资产 0 bootstrap 页": /asset bootstrap cut is incomplete/,
    "codec 2 查询块": /OEGPACK 7 geometry blocks admit codec 0\.\.2 and query blocks admit raw \/ Zstd only/,
    "非 bootstrap 页块偏移落进首帧范围": /asset block (extent|coverage)/
  };
  let rejected = 0;
  for (const [name, corrupt] of Object.entries(corruptions)) {
    const bytes = original.slice();
    corrupt(bytes, layout(bytes));
    rehash(bytes);
    const path = join(out, `corrupt-${rejected}.oegpack`);
    writeFileSync(path, bytes);
    const cppMsg = cliReject(path, true);
    assert.ok(cppMsg !== null, `C++ accepts: ${name}`);
    const tsMsg = await openOegPackV7(memory(bytes)).then(() => null, (e) => String(e?.message ?? e));
    assert.ok(tsMsg !== null, `TS accepts: ${name}`);
    console.log(`[oracle-msg] species ${name}\n  CPP: ${cppMsg.trim().slice(0, 300)}\n  TS: ${tsMsg.slice(0, 300)}`);
    const want = speciesRule[name];
    assert.ok(want, `no target rule for ${name}`);
    assert.match(cppMsg, want, `C++ rejects ${name} for another rule`);
    assert.match(tsMsg, want, `TS rejects ${name} for another rule`);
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
  const cellRule = {
    "PartInstance blob 落进首帧": /partInstance table (entry|range) is invalid/i,
    "PartInstance blob 非规范位置": /PartInstance blob is not (the aligned block after the first frame|at the canonical 64 KiB-aligned position)/,
    "对齐填充非零": /PartInstance blob (alignment )?padding is not zero/,
    "PartInstance 页哈希错": /PartInstance page hash mismatch/,
    "导入哈希不符": /imported pack (content )?hash/,
    "导入深度 >1": /imported pack has (its own )?imports/,
    "导入个数不符": /imported pack list does not match the PackImport table|import path list does not match the PackImport table/,
    "首帧超限": /first.frame (range )?exceeds the 64 MiB/,
    "导入包装配域被当部件引用": /part asset is an (imported )?assembly \/ patch domain/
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
    const cppMsg = cliReject(path, true, imports);
    assert.ok(cppMsg !== null, `C++ accepts: ${name}`);
    const tsMsg = await openOegPackV7(memory(bytes), { imports: imports.map((p) => memory(new Uint8Array(readFileSync(p)))) })
      .then(() => null, (e) => String(e?.message ?? e));
    assert.ok(tsMsg !== null, `TS accepts: ${name}`);
    console.log(`[oracle-msg] cell ${name}\n  CPP: ${cppMsg.trim().slice(0, 300)}\n  TS: ${tsMsg.slice(0, 300)}`);
    const want = cellRule[name];
    assert.ok(want, `no target rule for ${name}`);
    assert.match(cppMsg, want, `C++ rejects ${name} for another rule`);
    assert.match(tsMsg, want, `TS rejects ${name} for another rule`);
    ++cellRejected;
  }
  assert.equal(cellRejected, 9);

  // M2-0-1: F1 / F2 / F3 rules. Each corruption is rehashed; C++ and TS must report the identical text.
  const T_DOMAIN = 2;
  const nodeAt = (l, n) => l.u64(88) + n * 48;
  const refNodes = [];
  for (let n = 0; n < h.u32(48); n++) {
    const p = h.u32(nodeAt(h, n) + 44);
    if ((p & 1) === 0 && p >>> 28 === 0 && n >= h.u32(domain.at + 80) && n < h.u32(domain.at + 80) + h.u32(domain.at + 84)) refNodes.push(n);
  }
  assert.ok(refNodes.length >= 2, "species domain has too few PART_REF nodes");
  const domainRecord = (l) => l.veg + l.table(T_DOMAIN).offset;
  const strict = {
    "F1 PART_REF 序号越过域 partInstanceCount": [false, "PART_REF ordinal exceeds its domain partInstanceCount", (b, l) => {
      l.v.setUint32(nodeAt(l, refNodes[0]) + 44, l.u32(domainRecord(l) + 8) << 1, true);
    }],
    "F1 域资产无 AssemblyDomain 记录": [false, "PART_REF domain asset has no AssemblyDomain record", (b, l) => {
      // Cook now writes AssetToAssembly (M2-0-3): move the mapping with the domain so the structural
      // "maps back to its assembly" check stays satisfied and the F1 rule is the one that fires.
      assert.equal(l.table(T_PACK_IMPORT).count, 0, "F1 tamper assumes a pack without imports");
      const dom = domainRecord(l), oldAsset = l.u32(dom);
      const newAsset = h.assets.findIndex((a) => (a.flags & 6) === 0);
      l.v.setUint32(dom, newAsset, true);
      const a2a = l.table(0);
      if (a2a.count) {
        const assembly = l.u32(a2a.base + oldAsset * 4);
        l.v.setUint32(a2a.base + oldAsset * 4, 0xffffffff, true);
        l.v.setUint32(a2a.base + newAsset * 4, assembly, true);
      }
    }],
    "F2 PART_REF 切换误差 ≠ 代理组误差": [false, "PART_REF switch error differs from its PART_PROXY group error", (b, l) => {
      const at = nodeAt(l, refNodes[0]) + 40;
      l.v.setFloat32(at, l.v.getFloat32(at, true) * 1.5, true);
    }],
    "F2 proxyGroup 不是本域 PART_PROXY 组": [false, "PART_REF proxy group is not a PART_PROXY group of its domain", (b, l) => {
      const blob = l.table(T_PART_INSTANCE);
      const nonProxy = [...Array(domain.groupCount).keys()].find((g) => !(l.groupFlags(domain.groupBegin + g) & PROXY));
      for (let i = 0; i < blob.count; i++) l.v.setUint32(blob.offset + i * PART_INSTANCE_STRIDE + 56, nonProxy, true);
    }],
    "F3 域部件实例不连续": [false, "Vegetation section: domain part instances must be contiguous", (b, l) => {
      l.v.setUint32(domainRecord(l) + 4, 1, true);
    }],
    "F3 部件实例不全属于域": [false, "Vegetation section: every part instance belongs to exactly one domain", (b, l) => {
      l.v.setUint32(domainRecord(l) + 8, l.u32(domainRecord(l) + 8) - 1, true);
    }],
    "F3 proxyGroup 越界": [false, "Vegetation section: part proxy group out of range", (b, l) => {
      l.v.setUint32(l.table(T_PART_INSTANCE).offset + 56, l.groupCount + 5, true);
    }],
    "F3 逐页：页 identity 不符": [true, "decoded page identity mismatch", (b, l) => { b[l.pages] ^= 0xff; }],
    "F3 逐页：精确割漏三角形": [true, "Query exact cut omits primitives", (b, l) => {
      l.v.setUint32(part.at + 104, l.u32(part.at + 104) + 1, true);
    }],
    // M2-0-2 (F8, decision (27)): former voxel bits are reserved and must be zero.
    "F8 资产保留位 bit3 非 0": [false, "asset reserved flag bit 3 must be zero", (b, l) => {
      l.v.setUint32(l.assets[0].at + 116, l.assets[0].flags | 8, true);
    }],
    "F8 组保留位 bit6 非 0": [false, "group reserved flag bit 6 must be zero", (b, l) => {
      setGroupFlags(b, l, 0, l.groupFlags(0) | 64);
    }]
  };
  let strictRejected = 0;
  for (const [name, [pages, message, corrupt]] of Object.entries(strict)) {
    const bytes = original.slice();
    corrupt(bytes, layout(bytes));
    rehash(bytes);
    const path = join(out, `corrupt-m2-${strictRejected}.oegpack`);
    writeFileSync(path, bytes);
    const cppMsg = cliReject(path, !pages);
    assert.ok(cppMsg !== null, `C++ accepts: ${name}`);
    const cppLine = /eengine-asset-cooker: (.*)/.exec(cppMsg)?.[1]?.trim();
    const tsMsg = await openOegPackV7(memory(bytes), { verifyPages: pages }).then(() => null, (e) => String(e?.message ?? e));
    console.log(`[oracle-msg] M2-0-1 ${name}\n  CPP: ${cppLine}\n  TS: ${tsMsg}`);
    assert.equal(cppLine, message, `C++ rejects ${name} for another rule`);
    assert.equal(tsMsg, message, `TS rejects ${name} for another rule`);
    ++strictRejected;
  }
  assert.equal(strictRejected, 11);

  // M2-0-3 (V1): cell packs import species, so domain.asset is an ordinal (imported first) while
  // AssetToAssembly is indexed by local asset. Positive above covers it; here the F8 assembly bit 2
  // on a real Assembly record is rejected by both readers with the identical text.
  const T_ASSEMBLY = 1;
  {
    const bytes = cellA.bytes.slice(), l = layout(bytes), asm = l.table(T_ASSEMBLY);
    assert.ok(asm.count > 0, "cell pack has no Assembly record");
    assert.ok(l.table(T_PACK_IMPORT).count > 0, "cell pack has no import");
    const at = asm.base + 46;
    l.v.setUint16(at, l.v.getUint16(at, true) | 4, true);
    rehash(bytes);
    const path = join(out, "corrupt-m203-assembly-bit2.oegpack");
    writeFileSync(path, bytes);
    const cppMsg = cliReject(path, true, [speciesPath]);
    assert.ok(cppMsg !== null, "C++ accepts assembly reserved bit 2");
    const cppLine = /eengine-asset-cooker: (.*)/.exec(cppMsg)?.[1]?.trim();
    const tsMsg = await openOegPackV7(memory(bytes), { imports: [memory(original)] }).then(() => null, (e) => String(e?.message ?? e));
    console.log(`[oracle-msg] M2-0-3 F8 装配保留位 bit2\n  CPP: ${cppLine}\n  TS: ${tsMsg}`);
    assert.equal(tsMsg, "Vegetation section: assembly reserved flag bit 2 must be zero");
    assert.equal(cppLine, tsMsg);
  }

  // M2-0-4 (F15): formats are required only by groups with vertex data; PART_PROXY groups use format 0.
  const f15 = {
    "F15 有非 PART_PROXY 组却无格式": (b, l) => l.v.setUint32(60, 0, true),
    "F15 PART_PROXY 组 format id 非 0": (b, l) => l.v.setUint32(l.query + 128 + proxyGroups[0] * 64 + 16, 1, true)
  };
  for (const [name, corrupt] of Object.entries(f15)) {
    const bytes = original.slice();
    corrupt(bytes, layout(bytes));
    rehash(bytes);
    const path = join(out, `corrupt-m204-${Object.keys(f15).indexOf(name)}.oegpack`);
    writeFileSync(path, bytes);
    const cppMsg = cliReject(path, true);
    assert.ok(cppMsg !== null, `C++ accepts: ${name}`);
    const cppLine = /eengine-asset-cooker: (.*)/.exec(cppMsg)?.[1]?.trim();
    const tsMsg = await openOegPackV7(memory(bytes), {}).then(() => null, (e) => String(e?.message ?? e));
    console.log(`[oracle-msg] M2-0-4 ${name}\n  CPP: ${cppLine}\n  TS: ${tsMsg}`);
    assert.ok(tsMsg !== null, `TS accepts: ${name}`);
    assert.equal(cppLine, tsMsg, `${name}: C++ and TS reject with different text`);
  }
});

test("M2-0-2 F8: assembly reserved flag bit 2 (former hasVoxel) must be zero", () => {
  // Fixture packs carry no Assembly records, so exercise the decoder directly.
  const view = new DataView(new ArrayBuffer(64));
  const record = {
    boundsSphere: [0, 0, 0, 1], boundsMin: [-1, -1, -1], boundsMax: [1, 1, 1],
    firstDomain: 0, domainCount: 1, flags: 0, impostor: VEGETATION_INVALID_ID,
    lodScale: 1, cullDistance: 0, queryCutError: 0
  };
  encodeAssemblyRecord(view, 0, record);
  assert.equal(decodeAssemblyRecord(view, 0).flags, 0);
  encodeAssemblyRecord(view, 0, { ...record, flags: ASSEMBLY_FLAGS.reservedMustBeZero });
  assert.throws(() => decodeAssemblyRecord(view, 0), { message: "Vegetation section: assembly reserved flag bit 2 must be zero" });
});

// M2-0-4 (F15) positive: a cell pack whose only group is PART_PROXY carries no vertex formats;
// the writer, C++ reader and TS reader all accept it (before the fix both readers rejected it).
test("OEGPACK 7 oracle: PART_PROXY-only cell pack with an empty format table is accepted", async (t) => {
  if (!existsSync(cooker)) return t.skip("原生 cooker 未构建（npm --prefix engine run build:native-cooker）");
  const dir = join(root, ".local/vegetation-pack-v7-proxy-only");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const place = (part, s) => `c ${part} ${s} 0 0 0 ${s} 0 0 0 ${s} 0 0 0`;
  const job = [
    `part 0 3 ${join(fixtures, "mask-part.canonical")} ${join(fixtures, "coverage-m003-64.ecov")}`,
    `part 1 12 ${join(fixtures, "opaque-part.canonical")} -`,
    "cell 0 0 0 0 -1 0 4 2 4", "assembly tree 4", place(1, 1), "patch shrub-a 4 1 0", place(1, 0.5), "end"
  ].join("\n");
  writeFileSync(join(dir, "job.txt"), job + "\n");
  const packDir = join(dir, "pack");
  const cooked = spawnSync(cooker, ["vegetation-assembly", join(dir, "job.txt"), dir, "--threads", "4", "--pack", packDir], { encoding: "utf8", windowsHide: true, timeout: 300_000 });
  assert.equal(cooked.status, 0, cooked.stderr);
  const speciesPath = findPack(join(packDir, "species")), cellPath = findPack(join(packDir, "cell-0"));
  const bytes = new Uint8Array(readFileSync(cellPath));
  const l = layout(bytes);
  assert.equal(l.u32(60), 0, "cell pack should have an empty vertex format table");
  assert.ok(l.groupCount > 0, "cell pack should keep its PART_PROXY group");
  for (let g = 0; g < l.groupCount; g++) assert.ok(l.groupFlags(g) & PROXY, `group ${g} is not PART_PROXY`);
  const cpp = cliValidate(cellPath, false, [speciesPath]);
  assert.ok(cpp, "C++ rejects the PART_PROXY-only cell pack");
  const ts = await openOegPackV7(memory(bytes), { verifyPages: true, imports: [memory(new Uint8Array(readFileSync(speciesPath)))] });
  assert.equal(String(ts.firstFrameEnd), String(cpp.firstFrameEnd));
});

// M2-0-5 end-to-end: `c` rows written as f32 bit patterns (−0, subnormals) come back bit-exact in the
// cooked PartInstance transforms; a decimal round trip would lose the −0 sign and subnormal bits.
test("M2-0-5: native cooker keeps PartInstance transform bits (−0, subnormal) exactly", (t) => {
  if (!existsSync(cooker)) return t.skip("原生 cooker 未构建（npm --prefix engine run build:native-cooker）");
  const dir = join(root, ".local/vegetation-pack-v7-transform-bits");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const one = 0x3f800000, negZero = 0x80000000, sub = 0x00000001, negSub = 0x807fffff;
  const bits = [one, negZero, sub, negZero, one, negSub, sub, negZero, one, negZero, 0x00400000, negZero];
  const hex = (b) => "0x" + (b >>> 0).toString(16).padStart(8, "0");
  const job = [
    `part 0 3 ${join(fixtures, "mask-part.canonical")} ${join(fixtures, "coverage-m003-64.ecov")}`,
    `part 1 12 ${join(fixtures, "opaque-part.canonical")} -`,
    "cell 0 0 0 0 -1 0 4 2 4", "assembly tree 4", `c 1 ${bits.map(hex).join(" ")}`, "end"
  ].join("\n");
  writeFileSync(join(dir, "job.txt"), job + "\n");
  const packDir = join(dir, "pack");
  const cooked = spawnSync(cooker, ["vegetation-assembly", join(dir, "job.txt"), dir, "--threads", "4", "--pack", packDir], { encoding: "utf8", windowsHide: true, timeout: 300_000 });
  assert.equal(cooked.status, 0, cooked.stderr);
  const found = [];
  for (const d of readdirSync(packDir).filter((f) => f === "species" || /^cell-\d+$/.test(f))) {
    const bytes = new Uint8Array(readFileSync(findPack(join(packDir, d))));
    const l = layout(bytes), blob = l.table(T_PART_INSTANCE);
    for (let i = 0; i < blob.count; i++)
      found.push(Array.from({ length: 12 }, (_, k) => l.v.getUint32(blob.offset + i * PART_INSTANCE_STRIDE + k * 4, true)));
  }
  assert.ok(found.length > 0, "no PartInstance records cooked");
  assert.ok(found.some((m) => m.every((b, k) => b === bits[k])),
    `no PartInstance transform matches bit-exactly; got ${JSON.stringify(found.map((m) => m.map(hex)))}`);
});

test("OEGPACK 7 runtime interface (M2-1a): header / hierarchy / formats / indices / readPage / readPages; damaged and out-of-range reads reject", async (t) => {
  // Range sources moved to the neutral module; the V6 names are the same objects (runtime unchanged).
  assert.equal(V6Module.MemoryRangeReadablePackV6, RangeModule.MemoryRangeReadablePack);
  assert.equal(V6Module.HttpRangeReadablePackV6, RangeModule.HttpRangeReadablePack);
  assert.equal(V6Module.OegPackV6Error, RangeModule.OegPackV6Error);
  assert.equal(V6Module.rangeFetchPriority, RangeModule.rangeFetchPriority);
  await assert.rejects(new RangeModule.MemoryRangeReadablePack(new Uint8Array(8)).read(4n, 8), (e) => e instanceof V6Module.OegPackV6Error && /outside pack bounds/u.test(e.message));
  if (!existsSync(cooker)) return t.skip("原生 cooker 未构建（npm --prefix engine run build:native-cooker）");
  const { speciesPath, cellPaths } = cook();
  const species = new Uint8Array(readFileSync(speciesPath));
  for (const [name, bytes, imports] of [["species", species, undefined], ["cell-0", new Uint8Array(readFileSync(cellPaths[0])), [memory(species)]]]) {
    const pack = await openOegPackV7(memory(bytes), { verifyPages: true, imports });
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const u32 = (at) => v.getUint32(at, true), u64 = (at) => v.getBigUint64(at, true);
    const h = pack.header;
    assert.equal(h.formatMajor, 7, name);
    assert.equal(h.assetCount, pack.assets.length);
    assert.equal(h.groupCount, pack.groups.length);
    assert.equal(h.pageCount, pack.pages.length);
    assert.equal(h.hierarchyNodeCount, u32(48));
    assert.equal(h.fileBytes, BigInt(bytes.length));
    assert.equal(h.packContentHash, hex(pack.packContentHash));
    assert.equal(h.productId, hex(bytes.subarray(224, 256)));
    assert.equal(h.vegetationSectionOffset, pack.vegetationSectionOffset);
    // Hierarchy: decoded records and raw bytes both match the metadata table.
    assert.equal(pack.hierarchy.length, u32(48));
    const hierarchyAt = Number(u64(88));
    assert.deepEqual(pack.hierarchyBytes, bytes.slice(hierarchyAt, hierarchyAt + u32(48) * 48));
    pack.hierarchy.forEach((node, n) => assert.equal(node.packedNodeData, u32(hierarchyAt + n * 48 + 44)));
    assert.equal(pack.rootNodeIndices.length, u32(44));
    assert.equal(pack.vertexFormats.length, u32(60));
    assert.deepEqual(pack.queryIndex, bytes.slice(Number(u64(208)), Number(u64(208) + u64(216))));
    assert.deepEqual(pack.controlIndex, bytes.slice(Number(u64(256)), Number(u64(256) + u64(264))));
    assert.equal(pack.meshSdf, null);
    await assert.rejects(pack.readMeshSdfPage(0), /no mesh SDF section/u);
    // readPage: decoded geometry has the directory size; query purpose carries the query page, render does not.
    const single = [];
    for (let p = 0; p < pack.pages.length; p++) {
      const page = await pack.readPage(p);
      assert.equal(page.bytes.byteLength, pack.pages[p].decodedBytes);
      assert.equal(page.integrity, "decoded-sha256");
      assert.equal(page.decodedPageHash128, hex(sha(page.bytes)));
      assert.ok(page.queryBytes && page.queryBytes.byteLength === pack.pages[p].query.decodedBytes);
      const render = await pack.readPage(p, undefined, "render");
      assert.equal(render.queryBytes, undefined);
      assert.deepEqual(render.bytes, page.bytes);
      single.push(page);
    }
    // readPages: coalesced batch returns the same bytes in request order, duplicates included.
    const ids = [...pack.pages.keys()].reverse();
    if (ids.length) ids.push(ids[0]);
    const batch = await pack.readPages(ids);
    assert.equal(batch.length, ids.length);
    batch.forEach((page, i) => {
      assert.deepEqual(page.bytes, single[ids[i]].bytes);
      assert.deepEqual(new Uint8Array(page.queryBytes), new Uint8Array(single[ids[i]].queryBytes));
    });
    // Out of range ids reject.
    for (const bad of [-1, pack.pages.length, 1.5]) await assert.rejects(pack.readPage(bad), /outside/u, `${name} pageId ${bad}`);
    await assert.rejects(pack.readPages([pack.pages.length]), /outside/u);
    await assert.rejects(pack.readPages(Array.from({ length: 65 }, () => 0)), RangeError);
    const fast = await openOegPackV7(memory(bytes), { imports, verifyPageSha256: false });
    if (pack.pages.length) {
      const p = await fast.readPage(0);
      assert.equal(p.integrity, "encoded-crc32");
      assert.equal(p.decodedPageHash128, undefined);
    }
    // Damaged page payload: metadata still opens, the page read rejects (block checksum / codec).
    if (pack.pages.length) {
      const damaged = bytes.slice();
      const block = pack.pages[0].geometry;
      damaged[Number(block.offset) + Math.floor(block.encodedBytes / 2)] ^= 0xff;
      const opened = await openOegPackV7(memory(damaged), { imports });
      await assert.rejects(opened.readPage(0), (e) => e?.name === "OegPackV7Error", `${name} damaged page`);
      await assert.rejects(opened.readPages([0]), (e) => e?.name === "OegPackV7Error");
      // Truncated source: reading past the end rejects.
      const truncated = await openOegPackV7(memory(bytes), { imports });
      const short = { read: (o, n, s) => (o + BigInt(n) > block.offset ? Promise.reject(new V6Module.OegPackV6Error("memory range is outside pack bounds")) : memory(bytes).read(o, n, s)) };
      const cut = await openOegPackV7(short, { imports }).catch((e) => e);
      if (!(cut instanceof Error)) await assert.rejects(cut.readPage(0), /outside pack bounds/u);
      assert.ok(truncated.pages.length);
    }
  }
});