import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { AssetCompilerStore, canonicalJson, actionKey } from "./asset-compiler-store.mjs";
import {
  createOfflineGeometryCheckpoint,
  geometrySourceIndexDescriptor,
  loadOfflineGeometryCheckpoint,
  offlineGeometryRecipe,
  geometryAssemblyDescriptor,
  meshInstanceScales,
  domainInstanceScale,
  lodOutputsByName
} from "./offline-geometry-checkpoint.mjs";
import { offlineMaskCoverages, domainMaskCoverage } from "./offline-mask-coverage.mjs";
import { offlineMaterialInputs } from "./offline-material-usage.mjs";
import { verifyOfflineSourceMap } from "./offline-placement-store.mjs";
import {
  groupOfflineGeometry,
  cohortOfflineGeometry,
  mergeOfflineGeometryPrototype,
  offlineGeometryPlacements
} from "./offline-geometry-products.mjs";

async function json(path) {
  if ((await stat(path)).size > 64 * 1024 ** 2) throw new Error("Assembled metadata exceeds 64MiB admission");
  return JSON.parse(await readFile(path, "utf8"));
}

/** Authenticate an already assembled scene and resume publication without Native work. */
export async function readAssembledOfflineGeometry({
  output,
  cas,
  lodCas,
  catalog,
  checkpoint,
  cookerHash,
  hierarchyAlgorithm,
  borderDilation,
  domainCapacityBytes,
  prototypeTargetBytes,
  signal,
  onProgress
}) {
  const geometryRecipe = offlineGeometryRecipe({ hierarchyAlgorithm, borderDilation });
  output = resolve(output);
  const report = await json(join(output, "geometry-cook.json"));
  if (canonicalJson(offlineGeometryRecipe(report.geometryRecipe)) !== canonicalJson(geometryRecipe))
    throw new Error("Assembled geometry recipe changed");
  domainCapacityBytes ??= report.limits?.domainCapacityBytes;
  prototypeTargetBytes ??= report.limits?.prototypeTargetBytes;
  if (
    !Number.isSafeInteger(domainCapacityBytes) ||
    domainCapacityBytes < 1 ||
    !Number.isSafeInteger(prototypeTargetBytes) ||
    prototypeTargetBytes < 1 ||
    prototypeTargetBytes > domainCapacityBytes ||
    report.limits.domainCapacityBytes !== domainCapacityBytes ||
    report.limits.prototypeTargetBytes !== prototypeTargetBytes
  )
    throw new Error("Assembled geometry capacity/grouping changed");
  // P1-3: reports without packFormat predate OEGPACK 7 and were assembled as V6; resume keeps their identity.
  const packFormat = report.packFormat ?? 6;
  if (packFormat !== 6 && packFormat !== 7) throw new Error("Assembled geometry pack format must be 6 or 7");
  const sdfScales = await meshInstanceScales(catalog.placements);
  const lodFormat = (task) =>
    packFormat === 7 ? { maxInstanceScale: domainInstanceScale(sdfScales, { task }) } : undefined;
  const lodFiles = packFormat === 7 ? ["domain.oelod", "domain-v5.oelod"] : ["domain.oelod"];
  // Same split as compileOfflineGeometry: indexes/LOD domains in lodCas, assembly in cas.
  const store = new AssetCompilerStore(lodCas ?? cas, signal),
    assemblyStore = new AssetCompilerStore(cas, signal),
    materialInputs = offlineMaterialInputs(catalog.document);
  const fromPipeline = checkpoint === undefined;
  if (fromPipeline) {
    // Recover only committed source-bound indexes. No Native producer or
    // semanticInput fallback exists here; absent receipts abort publication.
    const tasks = [];
    for (const task of catalog.tasks) {
      signal?.throwIfAborted();
      const descriptor = geometrySourceIndexDescriptor(
        task, materialInputs.usages[task.material], materialInputs.compatibility[task.material],
        cookerHash, catalog.sourceSnapshot, geometryRecipe
      );
      const index = await store.actionMetadata(actionKey({ schema: "eengine-action-v1", ...descriptor }));
      if (canonicalJson(index.descriptor) !== canonicalJson(descriptor))
        throw new Error("Assembled source index recipe mismatch");
      const lod = await store.actionMetadata(index.value.lodKey);
      if (canonicalJson(index.value.imported) !== canonicalJson(lod.value?.imported))
        throw new Error("Assembled source index imported identity mismatch");
      tasks.push({ task, lodKey: lod.key, lodBlob: lod.outputs.find((item) => item.name === "domain.oelod") });
      onProgress?.({ phase: "restore-source-index", completed: tasks.length, total: catalog.tasks.length });
    }
    checkpoint = createOfflineGeometryCheckpoint({ sourceSnapshot: catalog.sourceSnapshot, cookerHash, geometryRecipe, tasks });
  }
  const domains = await loadOfflineGeometryCheckpoint(checkpoint, {
    catalog,
    cookerHash,
    geometryRecipe,
    materialInputs,
    store,
    lodFormat,
    lodFiles,
    domainCapacityBytes,
    signal,
    onProgress
  });
  const groups = fromPipeline
    ? cohortOfflineGeometry(catalog.tasks, materialInputs).cohorts.flatMap((cohort) =>
        groupOfflineGeometry(cohort.ordinals.map((ordinal) => domains[ordinal]), prototypeTargetBytes))
    : groupOfflineGeometry(domains, prototypeTargetBytes);
  if (
    !Array.isArray(report.jobs) ||
    report.jobs.length !== domains.length ||
    !Array.isArray(report.prototypes)
  )
    throw new Error("Assembled geometry coverage mismatch");
  const state = { packs: [], assets: [], prototypes: [], packIds: new Map(), assetIds: new Map() };
  const maskCoverages = await offlineMaskCoverages({ catalog, materialInputs, store, signal });
  let ordinal = 0;
  for (const [index, group] of groups.entries()) {
    signal?.throwIfAborted();
    const descriptor = geometryAssemblyDescriptor(
      cookerHash,
      group.flatMap((d) => (packFormat === 7 ? lodOutputsByName(d.lod.outputs, lodFiles).map((item) => item.id) : [d.lodBlob.id])),
      geometryRecipe,
      group.map((d) => domainInstanceScale(sdfScales, d)),
      group.map((d) => domainMaskCoverage(maskCoverages, d)),
      packFormat
    );
    const key = actionKey({ schema: "eengine-action-v1", ...descriptor });
    const action = await assemblyStore.actionMetadata(key);
    if (canonicalJson(action.descriptor) !== canonicalJson(descriptor))
      throw new Error("Assembled action recipe mismatch");
    const metadata = action.outputs.find((row) => row.name === "prototype.json");
    if (!metadata) throw new Error("Assembled product dictionary missing");
    const local = JSON.parse(await assemblyStore.readBlob(metadata.id, metadata.bytes));
    mergeOfflineGeometryPrototype(state, group, action, local, catalog.document.materials?.length ?? 0);
    for (const [slot, domain] of group.entries()) {
      const job = report.jobs[ordinal++];
      const expected = {
        mesh: domain.task.mesh,
        primitive: domain.task.primitive,
        semanticGeometryHash: domain.imported.canonicalHash,
        workingGeometryBytes: domain.imported.workingGeometryBytes,
        canonicalBytes: 0,
        lodActionKey: domain.lod.key,
        lodBlob: domain.lodBlob.id,
        lodBytes: domain.lodBlob.bytes,
        actionKey: key,
        cookAttributeMask: domain.liveMask,
        runtimeAttributeMask: domain.liveMask,
        peakWorkingBytes: Math.max(
          action.value.peakWorkingBytes,
          domain.imported.peakWorkingBytes,
          domain.lod.value.peakWorkingBytes
        )
      };
      for (const [field, value] of Object.entries(expected))
        if (job[field] !== value) throw new Error(`Assembled job ${field} mismatch`);
      for (const field of [
        "pageCount",
        "compressedPageBytes",
        "decodedPageBytes",
        "bootstrapPageCount",
        "bootstrapGeometryBytes",
        "wastedPaddingBytes"
      ]) {
        if (
          field in action.value &&
          job[field] !== (slot === 0 || typeof action.value[field] !== "number" ? action.value[field] : 0)
        )
          throw new Error(`Assembled job ${field} evidence mismatch`);
      }
    }
    onProgress?.({ phase: "restore-assembled", completed: index + 1, total: groups.length });
  }
  if (canonicalJson(state.prototypes) !== canonicalJson(report.prototypes))
    throw new Error("Assembled material/source dictionary mismatch");
  const modelPlacements = offlineGeometryPlacements(state.prototypes, catalog.placements);
  const sourceMap = await json(join(output, "source-map.json"));
  await verifyOfflineSourceMap(output, modelPlacements, sourceMap, signal);
  const sourceTriangles = domains.reduce((sum, d) => sum + d.task.triangles, 0);
  if (report.sourceTriangles !== sourceTriangles)
    throw new Error("Assembled source triangle coverage mismatch");
  await catalog.assertUnchanged();
  return {
    packs: state.packs,
    assets: state.assets,
    prototypes: state.prototypes,
    jobs: report.jobs,
    modelPlacements,
    sourceTriangles,
    sourceCanonicalVertices: domains.reduce((sum, d) => sum + d.task.vertices, 0),
    peakWorkingBytes: report.jobs.reduce((peak, job) => Math.max(peak, job.peakWorkingBytes), 0)
  };
}
