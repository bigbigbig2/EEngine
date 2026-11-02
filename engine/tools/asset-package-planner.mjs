import { mkdir, open, readFile, writeFile, rename, readdir, rm, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { resolve, join, dirname, relative, isAbsolute } from "node:path";
import { AssetCompilerStore, contentHash, canonicalJson, hashFile } from "./asset-compiler-store.mjs";
import { writeReleaseLocators, readReleaseLocators } from "../.test-dist/assets/ReleaseLocator.js";
import { readInstanceProduct } from "../.test-dist/assets/InstanceProduct.js";
import { ImageTexturePages } from "../.test-dist/assets/ImageTexturePages.js";
import { imagePlaneConstant } from "../.test-dist/assets/ImageTextureProduct.js";
import { imageRanges } from "../.test-dist/assets/codec/ImageTextureDelivery.js";

/** Physical first-use hints must match the runtime's complete protected tail,
 * including NPOT/gutter owner dependencies, rather than an arbitrary mip count. */
export function imageBootstrapPayloads(directory) {
  const pages = new ImageTexturePages(directory),
    ids = new Set();
  for (const item of directory.items)
    if (directory.planes[item.plane].mode === "resident") ids.add(item.sha256);
  for (let plane = 0; plane < directory.planes.length; plane++) {
    if (directory.planes[plane].mode !== "virtual" || imagePlaneConstant(directory.planes[plane])) continue;
    for (const level of pages.tail(plane).levels)
      for (const owner of level.page.owners) ids.add(directory.items[owner].sha256);
  }
  return ids;
}

/** Stable affinity buckets bound update amplification. Layout never changes a
 * Product/Blob ID or invokes a compiler/encoder. All extents remain u64. */
export async function planAssetRelease(options) {
  return releaseLock(options.output, options.signal, () => planUnlocked(options));
}
async function planUnlocked({
  output,
  store,
  blobs,
  scene,
  qualityEvaluated = false,
  shardBytes = 16 * 1024 ** 2,
  trace = [],
  layout = "cost",
  beforePublish,
  signal
}) {
  output = resolve(output);
  if (
    !(store instanceof AssetCompilerStore) ||
    !Number.isSafeInteger(shardBytes) ||
    shardBytes < 1024 ||
    shardBytes > 64 * 1024 ** 2 ||
    blobs.length > 1_000_000
  )
    throw new Error("Invalid package planner input/capacity");
  const unique = new Map();
  for (const blob of blobs) {
    const prior = unique.get(blob.id);
    if (prior && prior.bytes !== blob.bytes) throw new Error("Conflicting immutable blob extent");
    await store.blob(blob.id, blob.bytes);
    if (!prior)
      unique.set(blob.id, { ...blob, kinds: [...new Set([blob.kind, ...(blob.kinds ?? [])])].sort() });
    else {
      const kinds = [...new Set([...prior.kinds, blob.kind, ...(blob.kinds ?? [])])].sort();
      const rank = (value) =>
        canonicalJson([
          value.priority === 0 ? 0 : 1,
          value.dependencyGroup ?? value.spatialKey ?? value.affinity ?? value.id,
          value.kind,
          value.affinity ?? value.id,
          value.accessUnit ?? "",
          value.firstUseClass ?? 3,
          value.order ?? 0,
          value.decodedBytes ?? value.bytes
        ]);
      unique.set(blob.id, {
        ...(rank(blob) < rank(prior) ? blob : prior),
        kinds,
        dependencies: [...new Set([...(prior.dependencies ?? []), ...(blob.dependencies ?? [])])].sort()
      });
    }
  }
  if (!unique.has(scene)) throw new Error("Release scene root is absent");
  // Explicit first-use dependencies, not every transitive scene resource. A
  // cell directory is discoverable at bootstrap; its cells remain demand-only.
  const queue = [...unique.values()].filter((blob) => blob.priority === 0).map((blob) => blob.id);
  const visited = new Set();
  for (let at = 0; at < queue.length; at++) {
    const id = queue[at];
    if (visited.has(id)) continue;
    visited.add(id);
    const blob = unique.get(id);
    if (!blob) throw new Error("Planner first-use dependency is missing");
    blob.priority = 0;
    for (const dependency of blob.dependencies ?? []) queue.push(dependency);
    if (queue.length > 8_000_000) throw new RangeError("Planner dependency edge capacity exceeded");
  }
  if (
    !Array.isArray(trace) ||
    trace.length > 1_000_000 ||
    !["cost", "affinity", "locality", "trace"].includes(layout)
  )
    throw new RangeError("Planner trace exceeds capacity");
  if (
    trace.some(
      (event) =>
        typeof event !== "string" &&
        (!event ||
          !Number.isFinite(event.startedMs ?? 0) ||
          (event.priority !== undefined &&
            (!Number.isInteger(event.priority) || event.priority < 0 || event.priority > 2)))
    )
  )
    throw new Error("Invalid trace ordering/priority");
  const firstDemand = new Map(),
    traceBatches = [];
  const demandTrace = [...trace].sort((a, b) =>
    typeof a === "string" || typeof b === "string" ? 0 : (a.startedMs ?? 0) - (b.startedMs ?? 0)
  );
  for (let index = 0; index < demandTrace.length; index++) {
    const event = demandTrace[index],
      ids = typeof event === "string" ? [event] : event.ids;
    if (!Array.isArray(ids) || ids.length > 64) throw new Error("Invalid bounded trace batch");
    for (const id of ids) {
      if (!unique.has(id)) throw new Error("Trace references an undeclared blob");
      if (!firstDemand.has(id)) firstDemand.set(id, index);
    }
    if (typeof event === "string" || !event.cacheHit)
      traceBatches.push({ ids: [...new Set(ids)], kind: event.kind, priority: event.priority ?? 1 });
  }
  const accessDemand = new Map();
  for (const blob of unique.values()) {
    if (blob.accessUnit && firstDemand.has(blob.id))
      accessDemand.set(
        blob.accessUnit,
        Math.min(accessDemand.get(blob.accessUnit) ?? Infinity, firstDemand.get(blob.id))
      );
  }
  const demandOrder = (blob) =>
    blob.accessUnit
      ? (accessDemand.get(blob.accessUnit) ?? Infinity)
      : (firstDemand.get(blob.id) ?? Infinity);
  const buckets = new Map();
  for (const blob of unique.values()) {
    const locality = blob.dependencyGroup ?? blob.spatialKey ?? blob.affinity ?? blob.id;
    const bucket = `${blob.priority === 0 ? "bootstrap" : "stream"}/${contentHash(locality).slice(0, 1)}`;
    let group = buckets.get(bucket);
    if (!group) buckets.set(bucket, (group = []));
    group.push(blob);
  }
  await mkdir(join(output, "shards"), { recursive: true });
  const rows = [],
    shards = [],
    layoutCosts = [];
  for (const [bucket, group] of [...buckets].sort(([a], [b]) => a.localeCompare(b))) {
    const affinityOrder = [...group].sort(
      (a, b) =>
        (a.affinity ?? a.id).localeCompare(b.affinity ?? b.id) ||
        (a.order ?? 0) - (b.order ?? 0) ||
        a.id.localeCompare(b.id)
    );
    group.sort(
      (a, b) =>
        (a.dependencyGroup ?? a.spatialKey ?? a.affinity ?? a.id).localeCompare(
          b.dependencyGroup ?? b.spatialKey ?? b.affinity ?? b.id
        ) ||
        (a.firstUseClass ?? 3) - (b.firstUseClass ?? 3) ||
        (a.affinity ?? a.id).localeCompare(b.affinity ?? b.id) ||
        (a.order ?? 0) - (b.order ?? 0) ||
        a.id.localeCompare(b.id)
    );
    const pack = (ordered) => {
      const batches = [];
      let current = [],
        bytes = 0;
      const units = [],
        byUnit = new Map();
      // Form whole access units before packing; trace order cannot interleave G/Q.
      for (const blob of ordered) {
        const key = blob.accessUnit ?? blob.id;
        let unit = byUnit.get(key);
        if (!unit) {
          unit = [];
          byUnit.set(key, unit);
          units.push(unit);
        }
        unit.push(blob);
      }
      for (const unit of units)
        unit.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
      for (const unit of units) {
        const unitBytes = unit.reduce((sum, blob) => sum + blob.bytes, 0);
        if (unitBytes > shardBytes)
          throw new RangeError("One access unit exceeds package shard capacity; split its producer domain");
        if (bytes + unitBytes > shardBytes && current.length) {
          batches.push(current);
          current = [];
          bytes = 0;
        }
        current.push(...unit);
        bytes += unitBytes;
      }
      if (current.length) batches.push(current);
      return batches;
    };
    const cost = (batches) => {
      let runs = 0,
        encodedBytes = 0;
      const groupShards = new Map();
      for (let shard = 0; shard < batches.length; shard++) {
        let previous = null;
        for (const blob of batches[shard]) {
          const demand =
            blob.accessUnit ?? blob.dependencyGroup ?? blob.spatialKey ?? blob.affinity ?? blob.id;
          if (demand !== previous) runs++;
          previous = demand;
          encodedBytes += blob.bytes;
          const group = blob.dependencyGroup ?? demand;
          let shards = groupShards.get(group);
          if (!shards) groupShards.set(group, (shards = new Set()));
          shards.add(shard);
        }
      }
      const localityShardReferences = [...groupShards.values()].reduce((sum, shards) => sum + shards.size, 0);
      return { accessRuns: runs, localityShardReferences, encodedBytes, shards: batches.length };
    };
    const local = pack(group),
      prior = pack(affinityOrder);
    const traced = pack(
      [...group].sort(
        (a, b) =>
          demandOrder(a) - demandOrder(b) ||
          (a.dependencyGroup ?? a.spatialKey ?? a.affinity ?? a.id).localeCompare(
            b.dependencyGroup ?? b.spatialKey ?? b.affinity ?? b.id
          ) ||
          (a.firstUseClass ?? 3) - (b.firstUseClass ?? 3) ||
          (a.affinity ?? a.id).localeCompare(b.affinity ?? b.id) ||
          (a.order ?? 0) - (b.order ?? 0) ||
          a.id.localeCompare(b.id)
      )
    );
    const observedCost = (batches) => {
      const locations = new Map();
      const shardSizes = batches.map((batch) => batch.reduce((sum, blob) => sum + blob.bytes, 0));
      batches.forEach((batch, shard) => {
        let at = 0;
        for (const blob of batch) {
          locations.set(blob.id, { shard, at, end: at + blob.bytes });
          at += blob.bytes;
        }
      });
      let ranges = 0,
        usefulBytes = 0,
        overfetchBytes = 0;
      for (const event of traceBatches) {
        const ids = event.ids;
        if (event.kind === "image") {
          const items = ids
            .filter((id) => locations.has(id))
            .map((id, index) => {
              const span = locations.get(id);
              return {
                id: index,
                uri: String(span.shard),
                objectBytes: String(shardSizes[span.shard]),
                offset: String(span.at),
                bytes: span.end - span.at,
                priority: event.priority
              };
            });
          const image = imageRanges(items);
          ranges += image.length;
          usefulBytes += image.reduce((sum, range) => sum + range.usefulBytes, 0);
          overfetchBytes += image.reduce((sum, range) => sum + range.overfetchBytes, 0);
          continue;
        }
        const spans = ids
          .map((id) => locations.get(id))
          .filter(Boolean)
          .sort((a, b) => a.shard - b.shard || a.at - b.at);
        let last;
        for (const span of spans) {
          usefulBytes += span.end - span.at;
          if (!last || last.shard !== span.shard || last.end !== span.at) ranges++;
          last = span;
        }
      }
      return { ranges, usefulBytes, overfetchBytes };
    };
    const candidates = [
      ["affinity", prior],
      ["locality", local],
      ...(trace.length ? [["trace", traced]] : [])
    ].map(([name, batches]) => ({ name, batches, cost: cost(batches), observed: observedCost(batches) }));
    let chosen;
    if (layout !== "cost") chosen = candidates.find((candidate) => candidate.name === layout);
    else
      chosen = [...candidates].sort(
        (a, b) =>
          (trace.length ? a.observed.ranges - b.observed.ranges : 0) ||
          (trace.length ? a.observed.overfetchBytes - b.observed.overfetchBytes : 0) ||
          a.cost.accessRuns - b.cost.accessRuns ||
          a.cost.localityShardReferences - b.cost.localityShardReferences ||
          a.name.localeCompare(b.name)
      )[0];
    if (!chosen) throw new Error("Trace layout requires a nonempty trace");
    const batches = chosen.batches;
    layoutCosts.push({
      bucket,
      selected: chosen.name,
      candidates: candidates.map(({ name, cost, observed }) => ({ name, ...cost, trace: observed })),
      local: cost(local),
      affinity: cost(prior)
    });
    for (const batch of batches) {
      signal?.throwIfAborted();
      const pending = join(output, "shards", `${randomUUID()}.partial`),
        file = await open(pending, "wx"),
        digest = createHash("sha256");
      let offset = 0;
      try {
        for (const blob of batch) {
          const source = await store.blob(blob.id, blob.bytes),
            verify = createHash("sha256");
          let size = 0;
          for await (const chunk of createReadStream(source, { signal })) {
            digest.update(chunk);
            verify.update(chunk);
            let written = 0;
            while (written < chunk.length) {
              const result = await file.write(chunk, written, chunk.length - written);
              if (!result.bytesWritten) throw new Error("Short package write");
              written += result.bytesWritten;
            }
            size += chunk.length;
          }
          if (size !== blob.bytes || verify.digest("hex") !== blob.id)
            throw new Error("CAS changed during package copy");
          rows.push({
            id: blob.id,
            bytes: blob.bytes,
            offset: String(offset),
            objectBytes: "",
            uri: "",
            kind: blob.kind,
            priority: blob.priority === 0 ? 0 : 1,
            kinds: blob.kinds,
            decodedBytes: blob.decodedBytes ?? blob.bytes
          });
          offset += blob.bytes;
        }
        await file.sync();
      } finally {
        await file.close();
      }
      const id = digest.digest("hex"),
        uri = `shards/${id}.oepack`;
      await publishImmutable(pending, join(output, uri), id);
      for (const row of rows.slice(-batch.length)) {
        row.uri = uri;
        row.objectBytes = String(offset);
      }
      shards.push({ id, uri, bytes: offset, bucket, blobs: batch.length });
    }
  }
  const pages = new Map();
  for (const row of rows.sort((a, b) => a.id.localeCompare(b.id))) {
    const prefix = row.id.slice(0, 2);
    let page = pages.get(prefix);
    if (!page) pages.set(prefix, (page = []));
    page.push(row);
  }
  const locatorPages = {};
  await mkdir(join(output, "locators"), { recursive: true });
  for (const [prefix, page] of pages) {
    const bytes = Buffer.from(writeReleaseLocators(page));
    if (page.length > 4096 || bytes.length > 512 * 1024)
      throw new RangeError("Locator prefix capacity exceeded; partition release");
    const id = contentHash(bytes),
      uri = `locators/${id}.oelc`;
    await immutableBytes(join(output, uri), bytes);
    locatorPages[prefix] = { uri, id, bytes: bytes.length };
  }
  const content = {
    schema: "eengine-asset-release-v2",
    profile: "exact-soa4-query4-image5-scene1",
    scene,
    locatorPages,
    blobCount: rows.length,
    qualityEvaluated
  };
  const root = { ...content, releaseId: contentHash(canonicalJson(content)) };
  const bytes = Buffer.from(canonicalJson(root));
  await mkdir(join(output, "releases"), { recursive: true });
  await immutableBytes(join(output, "releases", `${root.releaseId}.json`), bytes);
  await verifyAssetRelease(output, root, signal);
  const temporary = join(output, `release.${randomUUID()}.partial`);
  await writeFile(temporary, bytes, { flag: "wx" });
  signal?.throwIfAborted();
  await beforePublish?.();
  signal?.throwIfAborted();
  await rename(temporary, join(output, "release.json"));
  return {
    root,
    shards,
    rows,
    logicalBytes: blobs.reduce((sum, blob) => sum + blob.bytes, 0),
    uniqueBytes: rows.reduce((sum, row) => sum + row.bytes, 0),
    layoutCosts,
    paddingBytes: 0
  };
}

async function immutableBytes(target, bytes) {
  await mkdir(dirname(target), { recursive: true });
  const pending = `${target}.${randomUUID()}.partial`;
  await writeFile(pending, bytes, { flag: "wx" });
  await publishImmutable(pending, target, contentHash(bytes));
}
async function publishImmutable(pending, target, hash) {
  try {
    if ((await hashFile(target)) !== hash) throw new Error("Immutable package conflict");
    await rm(pending);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await rename(pending, target);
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

/** Validate physical closure before the only mutable root may move. */
export async function verifyAssetRelease(output, root = null, signal) {
  output = resolve(output);
  root ??= JSON.parse(await readFile(join(output, "release.json")));
  const { releaseId, ...content } = root;
  if (root.schema !== "eengine-asset-release-v2" || contentHash(canonicalJson(content)) !== releaseId)
    throw new Error("Release root hash/schema mismatch");
  const files = new Map(),
    rows = [];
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
        BigInt(row.offset) + BigInt(row.bytes) > BigInt(row.objectBytes)
      )
        throw new Error("Invalid blob locator");
      const path = child(output, row.uri);
      if (BigInt((await stat(path)).size) !== BigInt(row.objectBytes))
        throw new Error("Shard physical extent mismatch");
      const begin = Number(BigInt(row.offset));
      if (!Number.isSafeInteger(begin)) throw new Error("Local file offset exceeds safe IO domain");
      const digest = createHash("sha256");
      let size = 0;
      for await (const chunk of createReadStream(path, {
        start: begin,
        end: begin + row.bytes - 1,
        signal
      })) {
        size += chunk.length;
        digest.update(chunk);
      }
      if (size !== row.bytes || digest.digest("hex") !== row.id)
        throw new Error("Release blob extent/hash mismatch");
      if (!files.has(row.uri))
        files.set(row.uri, {
          path,
          bytes: Number(row.objectBytes),
          sha256: await hashFile(path, signal),
          kind: "shard"
        });
      rows.push(row);
    }
  }
  if (
    rows.length !== root.blobCount ||
    new Set(rows.map((row) => row.id)).size !== rows.length ||
    !rows.some((row) => row.id === root.scene)
  )
    throw new Error("Release dependency count/root mismatch");
  const byId = new Map(rows.map((row) => [row.id, row]));
  const requireBlob = (id, kind) => {
    const row = byId.get(id);
    if (!row || !(row.kinds ?? [row.kind]).includes(kind))
      throw new Error(`Missing or cross-kind typed dependency: ${kind}/${id}`);
  };
  requireBlob(root.scene, "scene");
  for (const row of rows) {
    if (
      ![
        "scene",
        "cell",
        "cell-directory",
        "model",
        "material",
        "image-product",
        "geometry-product",
        "instance"
      ].includes(row.kind)
    )
      continue;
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
      continue;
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
      if (value.schema !== "eengine-geometry-release-v1") throw new Error("Invalid Geometry release schema");
      requireBlob(value.metadata, "geometry-metadata");
      for (const page of value.pages) {
        requireBlob(page.geometry, "geometry");
        requireBlob(page.query, "query");
      }
    } else if (row.kind === "material") {
      if (value.schema !== "eengine-material-product-v1") throw new Error("Invalid Material Product schema");
      for (const table of value.bindings)
        for (const binding of table) if (binding.image !== null) requireBlob(binding.image, "image-product");
    } else if (row.kind === "image-product") {
      if (value.schemaVersion !== 5) throw new Error("Invalid Image Product schema");
      for (const item of value.items)
        requireBlob(item.sha256, item.kind === "exact" ? "exact-alpha" : "image");
    } else if (row.kind === "cell") {
      if (value.schema !== "eengine-cell-product-v1") throw new Error("Invalid Cell Product schema");
      value.blocks.forEach((block) => requireBlob(block.blob, "instance"));
    } else {
      if (!Array.isArray(value) || value.length > 256) throw new Error("Invalid Cell directory");
      value.forEach((entry) => requireBlob(entry.blob, "cell"));
    }
  }
  for (const uri of new Set(rows.map((row) => row.uri))) {
    const entries = rows
      .filter((row) => row.uri === uri)
      .sort((a, b) => Number(BigInt(a.offset) - BigInt(b.offset)));
    let end = 0n;
    for (const entry of entries) {
      if (BigInt(entry.offset) !== end) throw new Error("Shard has overlapping or unowned bytes");
      end += BigInt(entry.bytes);
    }
    if (end !== BigInt(entries[0].objectBytes)) throw new Error("Shard has unowned tail bytes");
  }
  return { root, rows, files };
}

/** Explicit retained roots protect release dependencies. No automatic GC during
 * a build/publication; callers must include any active or publishing root. */
export async function collectReleaseGarbage(output, retainedRoots, options = {}) {
  return releaseLock(output, options.signal, () => collectUnlocked(output, retainedRoots, options));
}
async function collectUnlocked(output, retainedRoots, { graceMs = 86400000, now = Date.now(), signal } = {}) {
  output = resolve(output);
  if (!retainedRoots.length || graceMs < 0)
    throw new Error("GC requires retained roots and a grace interval");
  const current = JSON.parse(await readFile(join(output, "release.json")));
  const keep = new Set();
  for (const root of [current, ...retainedRoots]) {
    const closure = await verifyAssetRelease(output, root, signal);
    for (const uri of closure.files.keys()) keep.add(uri);
    keep.add(`releases/${root.releaseId}.json`);
  }
  const deleted = [];
  for (const directory of ["shards", "locators", "releases"]) {
    for (const name of await readdir(join(output, directory))) {
      signal?.throwIfAborted();
      const uri = `${directory}/${name}`,
        path = child(output, uri),
        info = await stat(path);
      if (!keep.has(uri) && info.isFile() && now - info.mtimeMs >= graceMs) {
        await rm(path);
        deleted.push(uri);
      }
    }
  }
  return deleted;
}

// One publication/GC owner per local release directory. Fail explicitly on a
// crashed owner; immutable dependency files remain usable and the root intact.
async function releaseLock(output, signal, work) {
  output = resolve(output);
  await mkdir(output, { recursive: true });
  const path = join(output, ".release-lock");
  let file;
  try {
    file = await open(path, "wx");
  } catch (error) {
    if (error.code === "EEXIST")
      throw new Error("Release publication/GC is already owned; inspect .release-lock before retry");
    throw error;
  }
  try {
    await file.writeFile(String(process.pid));
    await file.sync();
    signal?.throwIfAborted();
    return await work();
  } finally {
    await file.close();
    await rm(path);
  }
}
