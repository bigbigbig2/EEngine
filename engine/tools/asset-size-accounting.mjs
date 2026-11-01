import { readFile, writeFile, rename, unlink, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { scenePackageFiles } from "./extreme-web-asset/scene-package.mjs";
import { inspectGeometryPack, geometryCounts, addCounts } from "./asset-size-geometry.mjs";
import { accountAssetRelease } from "./asset-release-accounting.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const safe = (value) => {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Accounting byte/count overflow");
  return value;
};
const sum = (values) => values.reduce((total, value) => safe(total + value), 0);
const canonical = (value) =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item
  );

/** Exact UTF-8 value extents of top-level JSON members. Keys, delimiters and
 * outer whitespace remain metadata. JSON.parse validates syntax before this scan. */
function memberBytes(bytes) {
  JSON.parse(bytes);
  let at = 0;
  const space = () => {
    while (at < bytes.length && [9, 10, 13, 32].includes(bytes[at])) at++;
  };
  const string = () => {
    if (bytes[at++] !== 34) throw new Error("Expected JSON string");
    while (at < bytes.length) {
      const byte = bytes[at++];
      if (byte === 92) at++;
      else if (byte === 34) return;
    }
    throw new Error("Unterminated JSON string");
  };
  space();
  if (bytes[at++] !== 123) throw new Error("Accounting expects a JSON object");
  const result = {};
  for (;;) {
    space();
    if (bytes[at] === 125) break;
    const keyAt = at;
    string();
    const key = JSON.parse(bytes.subarray(keyAt, at));
    space();
    if (bytes[at++] !== 58) throw new Error("Expected JSON colon");
    space();
    const begin = at;
    if ([123, 91].includes(bytes[at])) {
      let depth = 0;
      do {
        if (bytes[at] === 34) {
          string();
          continue;
        }
        if ([123, 91].includes(bytes[at])) depth++;
        else if ([125, 93].includes(bytes[at])) depth--;
        at++;
      } while (depth && at < bytes.length);
    } else if (bytes[at] === 34) string();
    else while (at < bytes.length && ![9, 10, 13, 32, 44, 125].includes(bytes[at])) at++;
    if (Object.hasOwn(result, key)) throw new Error("Duplicate JSON member prevents unambiguous accounting");
    result[key] = at - begin;
    space();
    if (bytes[at] === 125) break;
    if (bytes[at++] !== 44) throw new Error("Expected JSON comma");
  }
  return result;
}

/** Account only the actual published closure. Observational: no DCE, codec,
 * quality, schema or Runtime change is performed by this function. */
export async function accountScene(
  directory,
  { manifestName = "scene.materials.json", signal, producerEvidence = null } = {}
) {
  const root = resolve(directory),
    started = performance.now();
  {
    try {
      await stat(resolve(root, "release.json"));
      return await accountAssetRelease(root, { signal, producerEvidence });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const { manifest, scene, images, files } = await scenePackageFiles(root, { manifestName, signal });
  const materialManifest = manifest.schema === "eengine-image-scene-materials-v2" ? manifest : null;
  const producerCount = (key) => {
    const rows = producerEvidence?.jobs ?? (producerEvidence ? [producerEvidence] : []);
    return rows.length && rows.every((row) => Number.isSafeInteger(row[key]) && row[key] >= 0)
      ? sum(rows.map((row) => row[key]))
      : null;
  };
  const remarks = [],
    blobs = new Map();
  const remark = (entry) =>
    remarks.push({
      action: "P0-1/read-only",
      consumer: "offline release",
      evidence: "derived",
      before: { logicalBytes: null, physicalBytes: null },
      after: { logicalBytes: null, physicalBytes: null },
      ...entry
    });
  for (const job of producerEvidence?.jobs ?? []) {
    if (!Number.isInteger(job.attributeMask) || !Number.isInteger(job.emittedAttributeMask)) continue;
    for (const [mask, name] of [
      [4, "TANGENT"],
      [8, "UV0"],
      [16, "UV1"],
      [32, "COLOR"]
    ]) {
      if (!(job.attributeMask & mask)) continue;
      const retained = (job.emittedAttributeMask & mask) !== 0;
      remark({
        action: retained ? "retain-attribute" : "eliminate-attribute",
        evidence: "measured",
        asset: `mesh:${job.mesh}/primitive:${job.primitive}`,
        consumer: "Material Usage variant union",
        reason: `${name} ${retained ? "retained because the material graph consumes it" : "removed at emission because no material consumer is live; authored LOD metric preserved"}`
      });
    }
    if (job.reused)
      remark({
        action: "reuse-prototype",
        evidence: "measured",
        asset: `mesh:${job.mesh}/primitive:${job.primitive}`,
        consumer: "Canonical Primitive CAS",
        reason:
          "Compatible canonical geometry reused independently of concrete material, placement and source encoding"
      });
  }
  let logicalBytes = 0;
  const blob = (id, bytes, kind) => {
    safe(bytes);
    logicalBytes = safe(logicalBytes + bytes);
    const prior = blobs.get(id);
    if (prior && prior.bytes !== bytes) throw new Error("Content hash has inconsistent byte lengths");
    if (!prior) {
      if (blobs.size >= 1_000_000) throw new Error("Accounting exceeds one million indexed blobs");
      blobs.set(id, { bytes, kind });
    }
  };
  const total = { geometry: 0, query: 0, image: 0, material: 0, instance: 0, metadata: 0, packaging: 0 };
  const geometry = {
    sourceTriangles: 0,
    leaf: geometryCounts(),
    parent: geometryCounts(),
    byLod: {},
    packs: []
  };
  const query = {};
  const image = {
    logicalPayloadBytes: 0,
    physicalPayloadBytes: 0,
    uniquePayloadBytes: 0,
    directoryBytes: 0,
    objects: 0,
    products: images.length,
    items: 0,
    decodedItemBytes: 0,
    bySemantic: {},
    byMip: {},
    byMode: {},
    targetFullMipBytes: 0,
    virtualGutterTailBytes: null
  };
  let bootstrapPackBytes = 0;
  for (const [uri, record] of files) {
    signal?.throwIfAborted();
    if (record.kind === "geometry") {
      const pack = await inspectGeometryPack(record.path, { signal, blob, remark });
      geometry.packs.push({ uri, ...pack });
      geometry.sourceTriangles = safe(geometry.sourceTriangles + pack.sourceTriangles);
      addCounts(geometry.leaf, pack.leaf);
      addCounts(geometry.parent, pack.parent);
      addCounts(query, pack.query);
      for (const [lod, row] of Object.entries(pack.byLod)) addCounts((geometry.byLod[lod] ??= {}), row);
      total.geometry += pack.encodedPageBytes + pack.hierarchyBytes;
      total.query += pack.query.encodedBytes;
      total.metadata += pack.directoryBytes;
      total.packaging += pack.packagingBytes;
      bootstrapPackBytes += pack.bootstrapEncodedBytes + record.bytes - pack.encodedPageBytes;
      remark({
        object: uri,
        decision: "retained",
        consumer: "resident validation / GeometryQueryCut / SCGI",
        evidence: "measured",
        reason:
          "Query4 stores a bounded graph and independent per-geometry-page source identity blocks; sequence/default columns avoid expanded maps",
        before: { logicalBytes: pack.query.decodedBytes, physicalBytes: pack.query.encodedBytes },
        after: { logicalBytes: pack.query.decodedBytes, physicalBytes: pack.query.encodedBytes }
      });
    } else if (record.kind === "image-directory") {
      image.directoryBytes += record.bytes;
      total.metadata += record.bytes;
    } else if (record.kind === "evidence") total.packaging += record.bytes;
    else if (record.kind === "metadata") {
      const bytes = await readFile(record.path, { signal }),
        members = memberBytes(bytes);
      if (sha(bytes) !== record.sha256) throw new Error("Scene metadata changed during accounting");
      const material = sum(["gltf", "bindings"].map((key) => members[key] ?? 0));
      const instance = sum(
        ["instances", "instanceMaterials", "instanceProfiles"].map((key) => members[key] ?? 0)
      );
      total.material += material;
      total.instance += instance;
      total.metadata += record.bytes - material - instance;
    }
  }
  const materials = materialManifest?.gltf?.materials ?? [],
    bindings = materialManifest?.bindings ?? [];
  const instance = {
    count: scene.instances?.length ?? 0,
    prototypes: scene.assets?.length ?? 0,
    jsonBytes: total.instance,
    matrixF32Bytes: 0,
    flagsU32Bytes: 0,
    customColumns: null,
    trsBytes: null
  };
  for (const placement of scene.instances ?? []) {
    if (
      !Array.isArray(placement.transform) ||
      placement.transform.length !== 16 ||
      placement.transform.some((value) => !Number.isFinite(value))
    )
      throw new Error("Invalid current placement matrix");
    instance.matrixF32Bytes += 64;
    if (placement.flags !== undefined) instance.flagsU32Bytes += 4;
  }
  remark({
    object: "scene/instances",
    decision: "retained",
    consumer: "ScenePublication",
    evidence: "measured",
    before: { logicalBytes: total.instance, physicalBytes: total.instance },
    after: { logicalBytes: total.instance, physicalBytes: total.instance },
    reason:
      "Current JSON Matrix4 placements; columnar TRS/matrix exceptions are not implemented. F32 byte counts are representation comparisons, not measured GPU allocations"
  });
  const physicalBytes = sum([...files.values()].map((record) => record.bytes));
  if (sum(Object.values(total)) !== physicalBytes)
    throw new Error("TOTAL does not reconcile with the release closure");
  const uniqueBlobBytes = sum([...blobs.values()].map((record) => record.bytes));
  remark({
    object: "release/payloads",
    decision: logicalBytes > uniqueBlobBytes ? "missed" : "retained",
    evidence: "measured",
    reason:
      "Encoded content hashes expose duplicate logical references; some already share physical extents. This inspector does not rewrite payloads; compiler CAS/prototype reuse is reported separately, and remaining opportunities overlap constant folding",
    before: { logicalBytes, physicalBytes: null },
    after: { logicalBytes, physicalBytes: null }
  });
  const declaredSource = materialManifest?.source ?? null;
  let sourcePhysicalBytes = null;
  if (declaredSource?.path) {
    try {
      sourcePhysicalBytes = (await stat(declaredSource.path)).size;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  remark({
    object: "runtime/working-set",
    decision: "unavailable",
    evidence: "unavailable",
    reason:
      "No demand trace or Runtime measurement supplied; cold Range, CPU/GPU peaks, VT gutter/tail allocation and update amplification are not inferred from file size"
  });
  const analyzerSources = {};
  for (const uri of [
    "./asset-size-accounting.mjs",
    "./asset-size-geometry.mjs",
    "./extreme-web-asset/scene-package.mjs",
    "./asset-core/geometry-layout-v4.json"
  ]) {
    analyzerSources[uri] = sha(await readFile(new URL(uri, import.meta.url)));
  }
  const report = {
    schema: "eengine-asset-size-report-v1",
    profile: "Low-level geometry compiler intermediate; no release or quality qualification",
    provenance: {
      analyzerSources,
      node: process.version,
      zstd: process.versions.zstd,
      source: declaredSource,
      products: geometry.packs.map(({ uri, recipeHash, productHash }) => ({
        uri,
        schema: "OEGPACK5/Query4",
        recipeHash,
        productHash
      })),
      imageSchema: images.length ? 4 : null,
      imageQualities: [...new Set(images.map(({ directory }) => directory.quality))],
      measurements: "actual file/extents; derived target sizes explicitly separated; unknown costs are null"
    },
    evidence: {
      TOTAL: "measured physical release closure",
      geometry: "measured decoded pages/metadata; nested counters overlap by design",
      query:
        "measured Query4 index and independent encoded identity blocks; raw exception columns by leaf/parent",
      image: "measured item/object ranges; targetFullMipBytes is derived",
      material: "measured JSON spans; source description interning is derived, not Runtime definitions",
      instance: "measured JSON; F32 sizes derived",
      source: "manifest declaration plus root-file stat, not a verified source dependency closure",
      cas: "measured encoded-content opportunities, no CAS implemented",
      runtime: "unavailable without measurement"
    },
    TOTAL: { ...total, physicalBytes, files: files.size },
    source: {
      declared: declaredSource,
      physicalRootFileBytes: sourcePhysicalBytes,
      physicalClosureBytes: null,
      actualReadBytes: null,
      virtualDecodedBytes: null,
      canonicalBytes: producerCount("uniqueGeometryBytes"),
      canonicalVertices: producerCount("sourceCanonicalVertices"),
      referencedUniqueVertices: null
    },
    geometry,
    query,
    image,
    material: {
      jsonBytes: total.material,
      count: materials.length,
      uniqueSourceDescriptions: new Set(
        materials.map(({ name: _name, extras: _extras, ...value }) => canonical(value))
      ).size,
      bindingJsonBytes: Buffer.byteLength(JSON.stringify(bindings)),
      definitionCount: null,
      samplerCount: materialManifest?.gltf?.samplers?.length ?? 0
    },
    instance,
    cas: {
      implemented: false,
      logicalPayloadBytes: logicalBytes,
      uniqueEncodedBlobBytes: uniqueBlobBytes,
      duplicateLogicalBytes: logicalBytes - uniqueBlobBytes,
      physicalPayloadBytes:
        total.image + sum(geometry.packs.map((pack) => pack.encodedPageBytes + pack.query.encodedBytes)),
      note: "Measured release sharing opportunity; build.compilerCache reports realized geometry canonical reuse separately; constants and dedup overlap"
    },
    package: {
      bootstrapGeometryBytes: bootstrapPackBytes,
      bootstrapCompleteBytes: null,
      objectCount: files.size,
      rangeBytes: null,
      overfetchBytes: null,
      updateAmplificationBytes: null,
      paddingAndEvidenceBytes: total.packaging
    },
    runtime: { cpuPeakBytes: null, vramPeakBytes: null, residentBytes: null, moduleBytes: null },
    build: {
      compilerCache: producerEvidence?.jobs
        ? {
            actions: producerEvidence.jobs.length,
            lodHits: producerEvidence.jobs.filter((job) => job.reused).length,
            canonicalLogicalBytes: producerEvidence.jobs.reduce(
              (sum, job) => sum + (job.canonicalBytes ?? 0),
              0
            ),
            canonicalUniqueBytes: [
              ...new Map(
                producerEvidence.jobs.map((job) => [job.canonicalBlob, job.canonicalBytes ?? 0])
              ).values()
            ].reduce((a, b) => a + b, 0),
            scope: "geometry canonical intermediates, excluding action receipts and unrelated CAS entries"
          }
        : null,
      producerEvidence,
      accountingWallMs: performance.now() - started,
      sourceCanonicalVertices: producerCount("sourceCanonicalVertices"),
      note: "Native peak and analyzer process costs are separate; targetFullMipBytes excludes VT physical gutter/tail and is not measured residency"
    },
    remarks,
    files: [...files].map(([uri, { bytes, sha256, kind }]) => ({ uri, bytes, sha256, kind }))
  };
  // Keep all numeric counters representable and prevent NaN from becoming JSON null.
  JSON.stringify(report, (_key, value) => {
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Non-finite accounting value");
    return value;
  });
  return report;
}

export async function writeAssetSizeReport(directory, options = {}) {
  const report = await accountScene(directory, options);
  const output = resolve(options.output ?? resolve(directory, "size-accounting.json"));
  if (report.files.some(({ uri }) => resolve(directory, uri) === output))
    throw new Error("Accounting output would overwrite a published input");
  const pending = `${output}.${randomUUID()}.partial`;
  try {
    await writeFile(pending, JSON.stringify(report, null, 2) + "\n", { flag: "wx", signal: options.signal });
    options.signal?.throwIfAborted();
    await rename(pending, output);
  } catch (error) {
    try {
      await unlink(pending);
    } catch (cleanup) {
      if (cleanup.code !== "ENOENT") throw new AggregateError([error, cleanup]);
    }
    throw error;
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [directory, ...args] = process.argv.slice(2),
    options = {};
  if (!directory)
    throw new Error("Usage: asset-size-accounting.mjs <cooked-directory> [--manifest name] [--output path]");
  for (let i = 0; i < args.length; i += 2) {
    if (!["--manifest", "--output"].includes(args[i]) || args[i + 1] === undefined)
      throw new Error("Unknown accounting option or missing value");
    options[args[i] === "--manifest" ? "manifestName" : "output"] = args[i + 1];
  }
  const report = await writeAssetSizeReport(directory, options);
  console.log(JSON.stringify({ TOTAL: report.TOTAL, remarks: report.remarks.length }, null, 2));
}
