import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const sha = (bytes) => new Uint8Array(createHash("sha256").update(bytes).digest());

/** Small synthetic job: assembly "tree" (opaque part, PART_PROXY) + patch "grass" (coverage part, 0 groups). */
function writeJob(dir) {
  const m0 = 3, p0 = join(fixtures, "mask-part.canonical"), c0 = join(fixtures, "coverage-m003-64.ecov");
  const m1 = 12, p1 = join(fixtures, "opaque-part.canonical");
  const place = (part, x, z, s) => `c ${part} ${s} 0 0 0 ${s} 0 0 0 ${s} ${x} 0 ${z}`;
  const job = [
    `part 0 ${m0} ${p0} ${c0}`, `part 1 ${m1} ${p1} -`,
    "assembly tree 4", place(1, 0, 0, 1), place(1, 1.5, 0, 0.8), place(1, -1, 1, 1.2),
    "patch grass 4", place(0, 0, 0, 1), place(0, 1, 1, 1), place(0, -1, 0.5, 0.9), "end"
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
    blocks: (u64(256) + u64(264) + 15) & ~15
  };
  h.assets = Array.from({ length: h.assetCount }, (_, a) => {
    const at = h.asset + a * 128;
    return { at, groupBegin: u32(at + 88), groupCount: u32(at + 92), bootstrapCount: u32(at + 100), flags: u32(at + 116) };
  });
  h.groupFlags = (g) => u32(h.groups + g * 16 + 12);
  h.groupPage = (g) => u32(h.groups + g * 16);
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

/** Sets group flags in the directory and the query graph, then rehashes query / product / pack. */
function setGroupFlags(bytes, h, g, flags) {
  h.v.setUint32(h.groups + g * 16 + 12, flags, true);
  h.v.setUint32(h.query + 128 + g * 64 + 24, flags, true);
}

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
  const metadata = bytes.slice(0, u64(128));
  metadata.fill(0, 176, 208);
  bytes.set(sha(metadata), 176);
}

function cliValidate(path, metadataOnly) {
  const run = spawnSync(cooker, ["validate", path, ...(metadataOnly ? ["--metadata-only"] : [])], { encoding: "utf8", windowsHide: true, timeout: 120_000 });
  // The CLI prints the path unescaped; read the numeric fields only.
  if (run.status !== 0) return null;
  const field = (name) => Number(new RegExp(`"${name}":(\\d+)`).exec(run.stdout)?.[1]);
  return { firstFrameEnd: field("firstFrameEnd"), fileBytes: field("fileBytes") };
}

test("OEGPACK 7 oracle: C++ and TS agree on synthetic vegetation packs and reject §3.9 violations", async (t) => {
  if (!existsSync(cooker)) return t.skip("原生 cooker 未构建（npm --prefix engine run build:native-cooker）");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const job = writeJob(out);
  if (!job) return t.skip("样例 job 缺少带覆盖与不带覆盖的部件");
  const cooked = spawnSync(cooker, ["vegetation-assembly", job, out, "--threads", "4", "--pack", join(out, "pack")], { encoding: "utf8", windowsHide: true, timeout: 300_000 });
  assert.equal(cooked.status, 0, cooked.stderr);
  const summary = JSON.parse(cooked.stdout.trim().split("\n").pop());
  const packPath = join(out, "pack", readdirSync(join(out, "pack")).find((f) => f.endsWith(".oegpack")));
  const original = new Uint8Array(readFileSync(packPath));

  // Positive: both accept; the same first-frame range.
  const cpp = cliValidate(packPath, false);
  assert.ok(cpp, "C++ rejects the synthetic pack");
  const ts = await openOegPackV7(new MemoryRangeReadablePackV6(original), { verifyPages: true });
  assert.equal(String(ts.firstFrameEnd), String(cpp.firstFrameEnd));
  assert.equal(cpp.firstFrameEnd, summary.pack.firstFrameEnd);
  const h = layout(original);
  const patch = h.assets.find((a) => (a.flags & 4) !== 0), domain = h.assets.find((a) => (a.flags & 2) !== 0);
  const part = h.assets.filter((a) => (a.flags & 1) !== 0 && a.bootstrapCount > 0).sort((x, y) => y.groupCount - x.groupCount)[0];
  assert.ok(patch && patch.groupCount === 0 && patch.bootstrapCount === 0, "patch domain is not a 0-group ground handoff");
  const proxyGroups = [];
  for (let g = domain.groupBegin; g < domain.groupBegin + domain.groupCount; g++) if (h.groupFlags(g) & PROXY) proxyGroups.push(g);
  assert.ok(proxyGroups.length > 0, "assembly domain has no PART_PROXY group");
  // First-frame range: bootstrap blocks and the vegetation section inside, the rest outside.
  for (const [p, page] of ts.pages.entries()) {
    const end = page.query.offset + BigInt(page.query.encodedBytes);
    if (p < ts.bootstrapPageCount) assert.ok(end <= ts.firstFrameEnd);
    else assert.ok(page.geometry.offset >= ts.firstFrameEnd);
  }
  assert.ok(ts.vegetationSectionBytes > 0n && ts.vegetationSectionOffset + ts.vegetationSectionBytes <= ts.firstFrameEnd);

  // Negative: each corruption rehashed so only the targeted rule can fail; both readers reject.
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
      // Point the first non-bootstrap page's geometry block at offset 0, i.e. inside [0, firstFrameEnd).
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
    await assert.rejects(openOegPackV7(new MemoryRangeReadablePackV6(bytes)), /./, `TS accepts: ${name}`);
    ++rejected;
  }
  assert.equal(rejected, 7);
});
