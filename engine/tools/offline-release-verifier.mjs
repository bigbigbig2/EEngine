import { readFile, open, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { resolve, join, relative, isAbsolute } from "node:path";
import { contentHash, canonicalJson } from "./asset-compiler-store.mjs";
import { readReleaseLocators } from "../.test-dist/assets/ReleaseLocator.js";
import { readInstanceProduct } from "../.test-dist/assets/InstanceProduct.js";
import { readImageTextureDirectory } from "../.test-dist/assets/ImageTextureProduct.js";
import { mapOfflineWork } from "./offline-work.mjs";
import { acquireOfflineSourceLease } from "./offline-source-lease.mjs";
import { NATIVE_COOKER_PATH } from "./native-compiler.mjs";
import { planReleaseStartup } from "../.test-dist/assets/ReleaseStartup.js";
import { openOegPackV7 } from "../.test-dist/assets/OegPackV7.js";
import { MemoryRangeReadablePackV6 } from "../.test-dist/assets/OegPackV6.js";
import {
  decodeSparseOpacityMicromapN3Strict,
  validateReleaseOpacityMicromapBinding
} from "../.test-dist/geometry/SparseOpacityMicromap.js";

/** A build may share authenticated immutable bytes with its accounting stage.
 * This receipt never persists and independent verification always reads anew. */
export class OfflineReleaseVerificationSession {
  #lease;
  #result;
  #directory;
  constructor(cooker = NATIVE_COOKER_PATH) {
    this.cooker = cooker;
  }
  lookup(directory, root) {
    if (!this.#result) return;
    this.#lease.assert();
    if (directory !== this.#directory || root.releaseId !== this.#result.root.releaseId)
      throw new Error("Release verification session identity changed");
    return this.#result;
  }
  async lock(directory, paths, signal) {
    if (this.#lease) throw new Error("Release verification session is already in use");
    this.#directory = directory;
    this.#lease = await acquireOfflineSourceLease(this.cooker, paths, signal);
  }
  publish(result) {
    this.#lease.assert();
    this.#result = result;
  }
  async close() {
    await this.#lease?.close();
    this.#result = undefined;
  }
}

function child(root, uri) {
  if (typeof uri !== "string" || /[\\?#:]|^\//.test(uri)) throw new Error("Invalid release path");
  const path = resolve(root, uri),
    rel = relative(root, path);
  if (!rel || rel === ".." || rel.startsWith("..\\") || rel.startsWith("../") || isAbsolute(rel))
    throw new Error("Release path escapes root");
  return path;
}

/** All block hashes and ownership checks, one sequential pass per physical shard. */
export async function verifyAssetRelease(
  output,
  root = null,
  signal,
  { ioConcurrency = 1, onProgress, verificationSession, writtenShards } = {}
) {
  if (!Number.isInteger(ioConcurrency) || ioConcurrency < 1 || ioConcurrency > 13)
    throw new Error("Invalid release verification concurrency");
  output = resolve(output);
  root ??= JSON.parse(await readFile(join(output, "release.json"), { signal }));
  const { releaseId, ...content } = root;
  if (root.schema !== "eengine-asset-release-v2" || contentHash(canonicalJson(content)) !== releaseId)
    throw new Error("Release root hash/schema mismatch");
  const existing = verificationSession?.lookup(output, root);
  if (existing) return existing;
  const files = new Map(),
    rows = [],
    byShard = new Map();
  if (root.startup) {
    const entry = root.startup;
    const path = child(output, entry.uri);
    const bytes = await readFile(path, { signal });
    if (bytes.length !== entry.bytes || bytes.length > 8 * 1024 ** 2 || contentHash(bytes) !== entry.id) {
      throw new Error("Startup index identity/extent mismatch");
    }
    const index = JSON.parse(bytes);
    if (index.schema !== "eengine-release-startup-v1" || index.scene !== root.scene) {
      throw new Error("Startup index scene mismatch");
    }
    planReleaseStartup(index, new Array(24).fill(0), 0);
    files.set(entry.uri, { path, bytes: bytes.length, sha256: entry.id, kind: "metadata" });
  }
  for (const [prefix, page] of Object.entries(root.locatorPages)) {
    const path = child(output, page.uri),
      bytes = await readFile(path, { signal });
    if (bytes.length !== page.bytes || contentHash(bytes) !== page.id)
      throw new Error("Locator page hash/length mismatch");
    files.set(page.uri, { path, bytes: bytes.length, sha256: page.id, kind: "metadata" });
    const entries = readReleaseLocators(bytes, prefix);
    if (entries.length > 4096) throw new Error("Locator page capacity exceeded");
    for (const row of entries) {
      if (
        !row.id.startsWith(prefix) ||
        !/^[a-f0-9]{64}$/.test(row.id) ||
        !Number.isSafeInteger(row.bytes) ||
        row.bytes < 1 ||
        BigInt(row.offset) < 0n ||
        BigInt(row.offset) + BigInt(row.bytes) > BigInt(row.objectBytes)
      )
        throw new Error("Invalid blob locator");
      const path = child(output, row.uri);
      if (!Number.isSafeInteger(Number(BigInt(row.offset))))
        throw new Error("Local file offset exceeds safe IO domain");
      let group = byShard.get(row.uri);
      if (!group) byShard.set(row.uri, (group = []));
      group.push(row);
      if (!files.has(row.uri))
        files.set(row.uri, { path, bytes: Number(row.objectBytes), sha256: null, kind: "shard" });
      rows.push(row);
    }
  }
  if (
    rows.length !== root.blobCount ||
    new Set(rows.map((r) => r.id)).size !== rows.length ||
    !rows.some((r) => r.id === root.scene)
  )
    throw new Error("Release dependency count/root mismatch");
  if (verificationSession) {
    await verificationSession.lock(
      output,
      [...files.values()].map((file) => file.path),
      signal
    );
    // Locator discovery preceded the lease. Authenticate its exact bytes again
    // after all shards and locator names have become immutable together.
    for (const page of Object.values(root.locatorPages)) {
      const bytes = await readFile(child(output, page.uri), { signal });
      if (bytes.length !== page.bytes || contentHash(bytes) !== page.id)
        throw new Error("Release locator changed before immutable verification");
    }
  }
  let shardsCompleted = 0,
    verifiedBytes = 0;
  const records = await mapOfflineWork(
    [...byShard],
    ioConcurrency,
    async ([uri, unsorted], _, workSignal) => {
      const entries = [...unsorted].sort((a, b) => Number(BigInt(a.offset) - BigInt(b.offset)));
      const path = child(output, uri),
        info = await stat(path);
      let extent = 0n;
      for (const row of entries) {
        if (BigInt(row.objectBytes) !== BigInt(info.size)) throw new Error("Shard physical extent mismatch");
        if (BigInt(row.offset) !== extent) throw new Error("Shard has overlapping or unowned bytes");
        extent += BigInt(row.bytes);
      }
      if (extent !== BigInt(info.size)) throw new Error("Shard has unowned tail bytes");
      // A shard this process just wrote: every blob was hashed against its ID
      // while the shard was assembled, and the shard digest is its file name.
      // Layout and extent are still checked above; the bytes are not re-read.
      const written = writtenShards?.get(uri);
      if (written) {
        if (written.bytes !== info.size || uri !== `shards/${written.sha256}.oepack`)
          throw new Error("Written shard identity/extent mismatch");
        shardsCompleted++;
        verifiedBytes += info.size;
        onProgress?.({ phase: "verify-release-shards", shardsCompleted, shardsTotal: byShard.size, verifiedBytes, concurrency: ioConcurrency, reread: false });
        return [uri, { path, bytes: info.size, sha256: written.sha256, kind: "shard" }];
      }
      const whole = createHash("sha256");
      let block = createHash("sha256"),
        index = 0,
        inBlock = 0,
        total = 0;
      for await (const chunk of createReadStream(path, {
        highWaterMark: 4 * 1024 ** 2,
        signal: workSignal
      })) {
        whole.update(chunk);
        total += chunk.length;
        let at = 0;
        while (at < chunk.length) {
          const row = entries[index];
          if (!row) throw new Error("Shard physical extent changed during verification");
          const take = Math.min(chunk.length - at, row.bytes - inBlock);
          block.update(chunk.subarray(at, at + take));
          at += take;
          inBlock += take;
          if (inBlock === row.bytes) {
            if (block.digest("hex") !== row.id) throw new Error("Release blob extent/hash mismatch");
            index++;
            inBlock = 0;
            block = createHash("sha256");
          }
        }
      }
      if (total !== info.size || index !== entries.length || inBlock)
        throw new Error("Release blob extent/hash mismatch");
      shardsCompleted++;
      verifiedBytes += total;
      onProgress?.({
        phase: "verify-release-shards",
        shardsCompleted,
        shardsTotal: byShard.size,
        verifiedBytes,
        concurrency: ioConcurrency
      });
      return [uri, { path, bytes: total, sha256: whole.digest("hex"), kind: "shard" }];
    },
    signal
  );
  for (const [uri, record] of records) files.set(uri, record);
  const byId = new Map(rows.map((row) => [row.id, row]));
  if (root.startup) {
    const index = JSON.parse(await readFile(child(output, root.startup.uri), { signal }));
    for (const location of index.locations) {
      const actual = byId.get(location.id);
      if (!actual || ["bytes", "uri", "offset", "objectBytes", "kind"].some((key) => actual[key] !== location[key])) {
        throw new Error("Startup index locator disagrees with release");
      }
    }
  }
  const readBlobBytes = async (id, maxBytes) => {
    const dep = byId.get(id);
    if (!dep || dep.bytes > maxBytes) throw new Error(`Release dependency exceeds validation budget: ${id}`);
    const f = await open(child(output, dep.uri), "r");
    try {
      const buf = Buffer.alloc(dep.bytes);
      if ((await f.read(buf, 0, buf.length, Number(BigInt(dep.offset)))).bytesRead !== buf.length)
        throw new Error(`Short release dependency read: ${id}`);
      return buf;
    } finally {
      await f.close();
    }
  };
  const requireBlob = (id, kind) => {
    const row = byId.get(id);
    if (!row || !(row.kinds ?? [row.kind]).includes(kind))
      throw new Error(`Missing or cross-kind typed dependency: ${kind}/${id}`);
    return row;
  };
  requireBlob(root.scene, "scene");

  const typedKinds = new Set([
    "scene",
    "cell",
    "cell-directory",
    "model",
    "material",
    "image-product",
    "geometry-product",
    "instance"
  ]);
  await mapOfflineWork(
    rows.filter((row) => typedKinds.has(row.kind)),
    ioConcurrency,
    async (row) => {
      if (row.bytes > 8 * 1024 ** 2) throw new Error("Typed product metadata exceeds validation budget");
      const file = await open(child(output, row.uri), "r");
      let bytes;
      try {
        bytes = Buffer.alloc(row.bytes);
        if ((await file.read(bytes, 0, bytes.length, Number(BigInt(row.offset)))).bytesRead !== bytes.length)
          throw new Error("Short typed product read");
      } finally {
        await file.close();
      }
      if (row.kind === "instance") {
        readInstanceProduct(bytes);
        return;
      }
      if (row.kind === "image-product") {
        const value = readImageTextureDirectory(bytes);
        if (value.schemaVersion !== 6) throw new Error("Invalid Image Product schema");
        for (const item of value.items)
          requireBlob(item.sha256, item.kind === "exact" ? "exact-alpha" : "image");
        return;
      }
      const value = JSON.parse(bytes);
      if (row.kind === "scene") {
        if (value.schema !== "eengine-scene-product-v1") throw new Error("Invalid Scene Product schema");
        requireBlob(value.material, "material");
        value.images.forEach((id) => requireBlob(id, "image-product"));
        value.models.forEach((id) => requireBlob(id, "model"));
        value.cellPages.forEach((id) => requireBlob(id, "cell-directory"));
      } else if (row.kind === "model") {
        if (
          value.schema !== "eengine-model-product-v2" ||
          !Array.isArray(value.domains) ||
          !value.domains.length ||
          value.domains.length > 8 ||
          !Array.isArray(value.materials) ||
          !value.materials.length ||
          value.materials.length > 8 ||
          value.materials.some((index) => !Number.isInteger(index) || index < 0 || index >= 65536) ||
          value.domains.some(
            (domain) =>
              !Number.isSafeInteger(domain.asset) ||
              domain.asset < 0 ||
              !Number.isInteger(domain.slot) ||
              domain.slot < 0 ||
              domain.slot >= value.materials.length ||
              !Number.isSafeInteger(domain.source) ||
              domain.source < 0 ||
              domain.source >= 0xffffffff
          )
        )
          throw new Error("Invalid Model Product schema/bindings");
        requireBlob(value.geometry, "geometry-product");
      } else if (row.kind === "geometry-product") {
        if (value.schema !== "eengine-geometry-release-v1")
          throw new Error("Invalid Geometry release schema");
        requireBlob(value.metadata, "geometry-metadata");
        for (const page of value.pages) {
          requireBlob(page.geometry, "geometry");
          requireBlob(page.query, "query");
        }
        if (value.meshSdf !== undefined) {
          if (!Array.isArray(value.meshSdf)) throw new Error("Invalid Geometry release mesh SDF pages");
          for (const page of value.meshSdf) requireBlob(page, "mesh-sdf");
        }
        if (value.opacityMicromapBindings !== undefined && value.opacityMicromaps === undefined) {
          throw new Error("Geometry release SW-OMM bindings declared without opacityMicromaps");
        }
        if (value.opacityMicromaps !== undefined) {
          if (!Array.isArray(value.opacityMicromaps) || !value.opacityMicromaps.some((omm) => omm !== null)) {
            throw new Error("Invalid Geometry release SW-OMM list");
          }
          if (
            !Array.isArray(value.opacityMicromapBindings) ||
            value.opacityMicromapBindings.length !== value.opacityMicromaps.length
          ) {
            throw new Error("Geometry release SW-OMM list lacks matching opacityMicromapBindings");
          }
          const metadataBytes = await readBlobBytes(value.metadata, 64 * 1024 ** 2);
          const pack = await openOegPackV7(new MemoryRangeReadablePackV6(metadataBytes));
          if (pack.header.productId !== value.productId || value.pages.length !== pack.pages.length) {
            throw new Error("Geometry release productId/page count disagrees with its metadata");
          }
          if (value.opacityMicromaps.length !== pack.assets.length) {
            throw new Error(
              `Geometry release SW-OMM slot count (${value.opacityMicromaps.length}) disagrees with pack assets (${pack.assets.length})`
            );
          }
          const qView = new DataView(pack.queryIndex.buffer, pack.queryIndex.byteOffset, pack.queryIndex.byteLength);
          const pageIds = new Set([
            value.metadata,
            ...value.pages.flatMap((p) => [p.geometry, p.query]),
            ...(value.meshSdf ?? [])
          ]);
          for (let oi = 0; oi < value.opacityMicromaps.length; oi++) {
            const omm = value.opacityMicromaps[oi];
            const bindingRaw = value.opacityMicromapBindings[oi];
            if (omm === null) {
              if (bindingRaw !== null) {
                throw new Error(`Geometry release SW-OMM binding[${oi}] must be null when sidecar is null`);
              }
              continue;
            }
            if (typeof omm !== "string" || pageIds.has(omm)) {
              throw new Error(`Geometry release SW-OMM[${oi}] references a V7 geometry/query/metadata blob`);
            }
            const ommRow = requireBlob(omm, "sw-omm-n3");
            const ommKinds = ommRow.kinds ?? [ommRow.kind];
            if (ommKinds.some((k) => k === "geometry" || k === "query" || k === "geometry-metadata")) {
              throw new Error(`Geometry release SW-OMM[${oi}] collides with a V7 page kind`);
            }
            const asset = pack.assets[oi];
            let attributeMask = 3;
            for (let g = asset.groupBegin; g < asset.groupBegin + asset.groupCount; g++) {
              const formatIdx = qView.getUint32(128 + g * 64 + 16, true);
              attributeMask |= pack.vertexFormats[formatIdx]?.attributeMask ?? 0;
            }
            validateReleaseOpacityMicromapBinding(bindingRaw, {
              productId: pack.header.productId,
              assetIndex: oi,
              assetId: asset.assetId,
              sourceTriangleCount: asset.sourceTriangleCount,
              attributeMask
            });
            const ommBytes = await readBlobBytes(omm, 16 * 1024 ** 2);
            decodeSparseOpacityMicromapN3Strict(ommBytes, {
              expectedTriangleCount: asset.sourceTriangleCount
            });
          }
        }
      } else if (row.kind === "material") {
        if (value.schema !== "eengine-material-product-v1")
          throw new Error("Invalid Material Product schema");
        for (const table of value.bindings)
          for (const binding of table)
            if (binding.image !== null) requireBlob(binding.image, "image-product");
      } else if (row.kind === "cell") {
        if (value.schema !== "eengine-cell-product-v1") throw new Error("Invalid Cell Product schema");
        value.blocks.forEach((block) => requireBlob(block.blob, "instance"));
      } else {
        if (!Array.isArray(value) || value.length > 256) throw new Error("Invalid Cell directory");
        value.forEach((entry) => requireBlob(entry.blob, "cell"));
      }
    },
    signal
  );
  const result = { root, rows, files };
  verificationSession?.publish(result);
  return result;
}
