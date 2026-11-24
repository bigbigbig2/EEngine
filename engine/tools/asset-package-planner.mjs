import { mkdir, open, readFile, rename, readdir, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve, join, relative, isAbsolute } from "node:path";
import { AssetCompilerStore, contentHash, canonicalJson } from "./asset-compiler-store.mjs";
import { writeReleaseLocators, readReleaseLocators } from "../.test-dist/assets/ReleaseLocator.js";
import { readInstanceProduct } from "../.test-dist/assets/InstanceProduct.js";
import { ImageTexturePages } from "../.test-dist/assets/ImageTexturePages.js";
import { imagePlaneConstant } from "../.test-dist/assets/ImageTextureProduct.js";
import { imageRanges } from "../.test-dist/assets/codec/ImageTextureDelivery.js";
import { OfflinePackageIO } from "./offline-package-io.mjs";
import { packAssetAccessUnits } from "./package-access-units.mjs";
import { verifyAssetRelease } from "./offline-release-verifier.mjs";
export { verifyAssetRelease };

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

/**
 * Physical placement hints for one geometry page (its render geometry blob and
 * its query blob). Rendering streams geometry blobs only, so geometry pages of
 * a product are laid out contiguously in page order and query blobs follow in
 * their own run: a demand batch of neighbouring pages becomes one contiguous
 * range instead of alternating with query bytes. Both the affinity and the
 * locality orders keep this split (query affinities sort after page numbers).
 * Shared by cook-time publication and release repack.
 */
export function geometryPageLayoutHints(productId, pageId, bootstrap) {
  const dependencyGroup = `geometry/${productId}`,
    geometryUnit = `${productId}/${pageId}`,
    queryUnit = `${productId}/query/${pageId}`;
  return {
    geometry: { dependencyGroup, affinity: geometryUnit, accessUnit: geometryUnit, order: 0, firstUseClass: bootstrap ? 2 : 5 },
    query: { dependencyGroup, affinity: queryUnit, accessUnit: queryUnit, order: 1, firstUseClass: bootstrap ? 2 : 6 }
  };
}

/** GI mesh SDF pages stream with the GI clipmap window, never at bootstrap (GI P2-1). */
export function meshSdfPageLayoutHints(productId, pageId) {
  const unit = `${productId}/mesh-sdf/${pageId}`;
  return { dependencyGroup: `geometry/${productId}`, affinity: unit, accessUnit: unit, order: 2, firstUseClass: 6 };
}

/** Stable affinity buckets bound update amplification. Layout never changes a
 * Product/Blob ID or invokes a compiler/encoder. All extents remain u64. */
export async function planAssetRelease(options) {
  // Publication consumes committed immutable extents, never a writer's tail.
  await options.store.flush();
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
  signal,
  // Verification concurrency; publication I/O has its own bounded stages.
  ioConcurrency = 1,
  verificationSession,
  onProgress,
  startup,
  // Re-read and re-hash every shard after writing. Blob hashes are already
  // checked when each shard is assembled, so this only guards the write path.
  verifyWrittenShards = false
}) {
  const planStarted = performance.now();
  output = resolve(output);
  if (
    !(store instanceof AssetCompilerStore) ||
    !Number.isSafeInteger(shardBytes) ||
    shardBytes < 1024 ||
    shardBytes > 64 * 1024 ** 2 ||
    blobs.length > 1_000_000 ||
    !Number.isInteger(ioConcurrency) ||
    ioConcurrency < 1 ||
    ioConcurrency > 13
  )
    throw new Error("Invalid package planner input/capacity");
  const unique = new Map();
  for (const blob of blobs) {
    const prior = unique.get(blob.id);
    if (prior && prior.bytes !== blob.bytes) throw new Error("Conflicting immutable blob extent");
    if (!/^[a-f0-9]{64}$/.test(blob.id) || !Number.isSafeInteger(blob.bytes) || blob.bytes < 1)
      throw new Error("Invalid package blob identity/extent");
    // Every source byte is authenticated by its consuming shard stream below.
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
  const bytesTotal = [...unique.values()].reduce((sum, blob) => sum + blob.bytes, 0);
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
    layoutCosts = [],
    shardJobs = [];
  let bytesWritten = 0,
    shardsCompleted = 0;
  for (const [bucket, group] of [...buckets].sort(([a], [b]) => a.localeCompare(b))) {
    const affinityOrder = [...group].sort(
      (a, b) =>
        (a.affinity ?? a.id).localeCompare(b.affinity ?? b.id, "en", { numeric: true }) ||
        (a.order ?? 0) - (b.order ?? 0) ||
        a.id.localeCompare(b.id)
    );
    group.sort(
      (a, b) =>
        (a.dependencyGroup ?? a.spatialKey ?? a.affinity ?? a.id).localeCompare(
          b.dependencyGroup ?? b.spatialKey ?? b.affinity ?? b.id,
          "en",
          { numeric: true }
        ) ||
        (a.firstUseClass ?? 3) - (b.firstUseClass ?? 3) ||
        (a.affinity ?? a.id).localeCompare(b.affinity ?? b.id, "en", { numeric: true }) ||
        (a.order ?? 0) - (b.order ?? 0) ||
        a.id.localeCompare(b.id)
    );
    const pack = (ordered) => packAssetAccessUnits(ordered, shardBytes);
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
          (a.affinity ?? a.id).localeCompare(b.affinity ?? b.id, "en", { numeric: true }) ||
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
      shardJobs.push({
        batch,
        bucket,
        directory: join(output, "shards"),
        target: (id) => join(output, "shards", id + ".oepack")
      });
    }
  }
  const layoutMs = performance.now() - planStarted;
  const io = new OfflinePackageIO(signal);
  try {
    const payloadStarted = performance.now();
    // Deployment order is fixed by the planner; preparation reads in physical
    // source order. Completion may overlap later writes without changing IDs.
    const built = new Map();
    const writtenShards = new Map();
    await io.write(
      shardJobs,
      (job) => io.prepare(job.batch, store),
      (job, id, bytes) => {
        const uri = `shards/${id}.oepack`;
        let offset = 0;
        const localRows = job.batch.map((blob) => {
          const row = {
            id: blob.id,
            bytes: blob.bytes,
            offset: String(offset),
            objectBytes: String(bytes),
            uri,
            kind: blob.kind,
            priority: blob.priority === 0 ? 0 : 1,
            kinds: blob.kinds,
            decodedBytes: blob.decodedBytes ?? blob.bytes
          };
          offset += blob.bytes;
          return row;
        });
        writtenShards.set(uri, { bytes, sha256: id });
        built.set(job, {
          rows: localRows,
          shard: { id, uri, bytes, bucket: job.bucket, blobs: job.batch.length }
        });
        bytesWritten += bytes;
        shardsCompleted++;
        onProgress?.({
          phase: "package-shards",
          shardsCompleted,
          bytesWritten,
          bytesTotal,
          concurrency: 1,
          preparationSlots: 2,
          durabilityConcurrency: 2,
          bucket: job.bucket,
          io: { ...io.metrics }
        });
      }
    );
    for (const job of shardJobs) {
      const result = built.get(job);
      rows.push(...result.rows);
      shards.push(result.shard);
    }
    const payloadIOMetrics = { ...io.metrics };
    const payloadMs = performance.now() - payloadStarted;
    const metadataStarted = performance.now();
    const pages = new Map();
    for (const row of rows.sort((a, b) => a.id.localeCompare(b.id))) {
      const prefix = row.id.slice(0, 2);
      let page = pages.get(prefix);
      if (!page) pages.set(prefix, (page = []));
      page.push(row);
    }
    const locatorPages = {},
      metadataJobs = [];
    const metadata = (directory, name, bytes) => {
      const id = contentHash(bytes);
      metadataJobs.push({ directory, target: () => join(directory, name), buffer: bytes, id });
    };
    await mkdir(join(output, "locators"), { recursive: true });
    for (const [prefix, page] of pages) {
      const bytes = Buffer.from(writeReleaseLocators(page));
      if (page.length > 4096 || bytes.length > 512 * 1024)
        throw new RangeError("Locator prefix capacity exceeded; partition release");
      const id = contentHash(bytes),
        uri = `locators/${id}.oelc`;
      metadata(join(output, "locators"), `${id}.oelc`, bytes);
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
    if (startup) {
      const locations = rows.filter((row) => startup.metadata.has(row.id));
      const startupBytes = Buffer.from(canonicalJson({ ...startup.index, locations }));
      if (startupBytes.length > 8 * 1024 ** 2) throw new RangeError("Startup index exceeds 8MiB");
      const id = contentHash(startupBytes);
      await mkdir(join(output, "startup"), { recursive: true });
      metadata(join(output, "startup"), `${id}.json`, startupBytes);
      content.startup = { uri: `startup/${id}.json`, id, bytes: startupBytes.length };
    }
    const root = { ...content, releaseId: contentHash(canonicalJson(content)) };
    const bytes = Buffer.from(canonicalJson(root));
    await mkdir(join(output, "releases"), { recursive: true });
    metadata(join(output, "releases"), `${root.releaseId}.json`, bytes);
    await io.write(metadataJobs, async (job) => ({ buffer: job.buffer, id: job.id }));
    await syncDirectories(output);
    const metadataMs = performance.now() - metadataStarted;
    const verificationStarted = performance.now();
    await verifyAssetRelease(output, root, signal, {
      ioConcurrency,
      onProgress,
      verificationSession,
      writtenShards: verifyWrittenShards ? undefined : writtenShards
    });
    const verificationMs = performance.now() - verificationStarted;
    const rootStarted = performance.now();
    const temporary = join(output, `release.${randomUUID()}.partial`);
    try {
      const file = await open(temporary, "wx");
      try {
        await file.writeFile(bytes);
        await file.sync();
      } finally {
        await file.close();
      }
      signal?.throwIfAborted();
      await beforePublish?.();
      signal?.throwIfAborted();
      await rename(temporary, join(output, "release.json"));
      await syncDirectories(output, true);
    } finally {
      await rm(temporary, { force: true });
    }
    return {
      root,
      shards,
      rows,
      logicalBytes: blobs.reduce((sum, blob) => sum + blob.bytes, 0),
      uniqueBytes: rows.reduce((sum, row) => sum + row.bytes, 0),
      layoutCosts,
      paddingBytes: 0,
      ioMetrics: { ...io.metrics, payload: payloadIOMetrics },
      timings: {
        layoutMs,
        payloadMs,
        metadataMs,
        verificationMs,
        rootCommitMs: performance.now() - rootStarted
      }
    };
  } finally {
    await io.close();
  }
}

// Node cannot open/sync directories on Windows. Files are synced on every
// platform; rename is atomic, but power-loss durability of directory entries
// on Windows is not promised by this API. Never swallow a failed POSIX sync.
async function syncDirectories(output, rootOnly = false) {
  if (process.platform === "win32") return;
  for (const path of rootOnly
    ? [output]
    : ["shards", "locators", "releases"].map((name) => join(output, name)).concat(output)) {
    const directory = await open(path, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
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
