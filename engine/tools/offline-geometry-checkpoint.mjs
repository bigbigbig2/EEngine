import { canonicalJson, contentHash } from "./asset-compiler-store.mjs";

const schema = "eengine-offline-geometry-checkpoint-v4";
const digest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

/** Native GeometryCookRecipeV4::hierarchyAlgorithmVersion values (GeometryCookRecipe.h). */
export const GEOMETRY_HIERARCHY_ALGORITHMS = Object.freeze({
  certifiedCoverage: "meshoptimizer-clod-coverage-error-v7-9e1f07b159d3",
  maxError: "meshoptimizer-clod-max-error-v1-9e1f07b159d3"
});

/** Native kBorderDilation* values (GeometryCookRecipe.h). */
export const GEOMETRY_BORDER_DILATION = Object.freeze({ twoSided: "two-sided-v1", foliage: "foliage-v1" });

/**
 * Scene-wide geometry recipe choices that the Native default does not fix.
 * It is part of every import-index, LOD and assembly identity, so caches
 * never mix outputs of different recipes. Execution settings (threads,
 * memory) are never part of it.
 */
export function offlineGeometryRecipe(options = {}) {
  const hierarchyAlgorithm = options.hierarchyAlgorithm ?? GEOMETRY_HIERARCHY_ALGORITHMS.certifiedCoverage;
  if (!Object.values(GEOMETRY_HIERARCHY_ALGORITHMS).includes(hierarchyAlgorithm))
    throw new RangeError(`Unsupported geometry hierarchy algorithm: ${hierarchyAlgorithm}`);
  const borderDilation = options.borderDilation ?? GEOMETRY_BORDER_DILATION.twoSided;
  if (!Object.values(GEOMETRY_BORDER_DILATION).includes(borderDilation))
    throw new RangeError(`Unsupported border dilation policy: ${borderDilation}`);
  return Object.freeze({ hierarchyAlgorithm, borderDilation });
}

/** Native CLI arguments for a recipe from offlineGeometryRecipe. */
export function offlineGeometryRecipeArgs(recipe) {
  return ["--hierarchy-algorithm", recipe.hierarchyAlgorithm, "--border-dilation", recipe.borderDilation];
}

export function geometrySourceIndexDescriptor(task, usage, compatibility, cookerHash, sourceSnapshot, geometryRecipe) {
  return {
    stage: "geometry-source-import-index-v1",
    tools: { cooker: cookerHash },
    profile: "exact",
    inputs: [sourceSnapshot],
    recipe: {
      mesh: task.mesh,
      primitive: task.primitive,
      geometry: usage.geometry,
      compatibility,
      ...offlineGeometryRecipe(geometryRecipe)
    },
    dependencies: []
  };
}

/**
 * LOD outputs in `lodFiles` order (V4 then V5 for OEGPACK 7), or null when the set differs.
 * The CAS lists action outputs sorted by name, so "domain-v5.oelod" precedes "domain.oelod".
 */
export function lodOutputsByName(outputs, lodFiles) {
  if (!Array.isArray(outputs) || outputs.length !== lodFiles.length) return null;
  const ordered = lodFiles.map((name) => outputs.find((item) => item.name === name));
  return ordered.every(Boolean) ? ordered : null;
}

/** Prototype assembly identity; shared by fresh assembly and publication resume. */
/**
 * Assembly identity. `meshSdfInstanceScales[i]` is the largest linear scale of any placement of domain i:
 * the pack writer derives that asset's mesh SDF resolution from it (GI P2-1), so it is part of the output.
 * `meshSdfMaskCoverages[i]` is the CAS id of domain i's MASK alpha coverage image, or null (GI P2-1b).
 */
export function geometryAssemblyDescriptor(cookerHash, lodBlobIds, geometryRecipe, meshSdfInstanceScales, meshSdfMaskCoverages, packFormat = 6) {
  if (packFormat !== 6 && packFormat !== 7) throw new Error("Geometry assembly pack format must be 6 or 7");
  if (
    !Array.isArray(meshSdfInstanceScales) ||
    meshSdfInstanceScales.length * (packFormat === 7 ? 2 : 1) !== lodBlobIds.length ||
    !meshSdfInstanceScales.every((scale) => Number.isFinite(scale) && scale > 0)
  )
    throw new Error("Geometry assembly requires one positive mesh SDF instance scale per domain");
  if (
    !Array.isArray(meshSdfMaskCoverages) ||
    meshSdfMaskCoverages.length !== meshSdfInstanceScales.length ||
    !meshSdfMaskCoverages.every((id) => id === null || /^[0-9a-f]{64}$/.test(id))
  )
    throw new Error("Geometry assembly requires one MASK coverage id or null per domain");
  return {
    // P1-2: OEGPACK 7 assembly has its own stage; its inputs list V4 then V5 blob ids per domain.
    stage: packFormat === 7 ? "geometry-prototype-assembly-v7" : "geometry-prototype-assembly-v6",
    tools: { cooker: cookerHash },
    profile: "exact",
    inputs: lodBlobIds,
    recipe: { ...offlineGeometryRecipe(geometryRecipe) },
    meshSdf: { brixelMetres: 0.1, instanceScales: meshSdfInstanceScales, maskCoverages: meshSdfMaskCoverages },
    dependencies: []
  };
}

/** Largest column length of the linear part of a column-major 4x4 transform (MaxLinearScaleV1 in C++). */
export function maxLinearScale(transform) {
  let scale = 0;
  for (let column = 0; column < 3; column++)
    scale = Math.max(scale, Math.sqrt(transform[column * 4] ** 2 + transform[column * 4 + 1] ** 2 + transform[column * 4 + 2] ** 2));
  if (!(scale > 0) || !Number.isFinite(scale)) throw new Error("Placement transform has no finite positive scale");
  return scale;
}

/** Mesh -> largest placement scale, from one pass over the Catalog placement spool. */
export async function meshInstanceScales(placements) {
  const scales = new Map();
  for await (const placement of placements)
    scales.set(placement.mesh, Math.max(scales.get(placement.mesh) ?? 0, maxLinearScale(placement.transform)));
  return scales;
}

export function domainInstanceScale(scales, domain) {
  const scale = scales.get(domain.task.mesh);
  if (scale === undefined) throw new Error(`Geometry domain mesh ${domain.task.mesh} has no placement for its mesh SDF scale`);
  return scale;
}

export function geometryLiveMask(task, usage) {
  return (
    task.attributes.reduce(
      (mask, name) =>
        mask |
        ({ POSITION: 1, NORMAL: 2, TANGENT: 4, TEXCOORD_0: 8, TEXCOORD_1: 16, COLOR_0: 32 }[name] ?? 0),
      3
    ) & usage.geometry.attributeMask
  );
}

/** Native canonical semantics, not source transport or concrete material identity. */
/**
 * `oegpack7` (P1-2): undefined for OEGPACK 6. For OEGPACK 7 it is { maxInstanceScale }: the same cook
 * also writes the ABI V5 domain whose quantization step is 0.125 mm / maxInstanceScale (design §3.5),
 * so the scale is part of the LOD product identity. The OEGPACK 6 descriptor is unchanged.
 */
export function geometryImportDescriptor(task, usage, compatibility, cookerHash, semanticInput, geometryRecipe, oegpack7) {
  const liveMask = geometryLiveMask(task, usage);
  if (oegpack7 !== undefined && !(Number.isFinite(oegpack7.maxInstanceScale) && oegpack7.maxInstanceScale > 0))
    throw new Error("OEGPACK 7 domain requires a positive max instance scale");
  return {
    ...(oegpack7 === undefined
      ? {}
      : { oegpack7: { positionToleranceMetres: 1.25e-4, maxInstanceScale: oegpack7.maxInstanceScale } }),
    stage: "geometry-clod-domain-v3",
    tools: { cooker: cookerHash },
    profile: "static-raster-clod-contour-constraints-v4",
    inputs: [semanticInput],
    recipe: {
      alphaMode: compatibility.alphaMode,
      twoSided: compatibility.twoSided,
      mask: liveMask,
      normalUvSet: usage.geometry.normalUvSet,
      uvWeights: usage.geometry.uvWeights.map((weight, index) =>
        liveMask & (index < 2 ? 8 : 16) ? weight : 0
      ),
      ...offlineGeometryRecipe(geometryRecipe)
    },
    dependencies: []
  };
}

export function createOfflineGeometryCheckpoint({ sourceSnapshot, cookerHash, geometryRecipe, tasks }) {
  if (!digest(sourceSnapshot) || !digest(cookerHash) || !Array.isArray(tasks)) {
    throw new Error("Invalid prepared geometry provenance");
  }
  const value = { schema, sourceSnapshot, cookerHash, geometryRecipe: offlineGeometryRecipe(geometryRecipe), tasks };
  return { ...value, checkpointHash: contentHash(canonicalJson(value)) };
}

/** Only committed fused domains can resume. No import/LOD producer is replayed. */
export async function loadOfflineGeometryCheckpoint(checkpoint, context) {
  const { catalog, cookerHash, geometryRecipe, materialInputs, store, mesh, domainCapacityBytes, signal, onProgress,
    lodFormat = () => undefined, lodFiles = ["domain.oelod"] } =
    context;
  const { checkpointHash, ...value } = checkpoint;
  if (value.schema !== schema || checkpointHash !== contentHash(canonicalJson(value))) {
    throw new Error("Prepared geometry checkpoint hash/schema mismatch");
  }
  if (value.sourceSnapshot !== catalog.sourceSnapshot || value.cookerHash !== cookerHash) {
    throw new Error("Prepared geometry source/cooker changed");
  }
  if (canonicalJson(offlineGeometryRecipe(value.geometryRecipe)) !== canonicalJson(offlineGeometryRecipe(geometryRecipe))) {
    throw new Error("Prepared geometry recipe changed");
  }
  const tasks = catalog.tasks.filter((task) => mesh === undefined || task.mesh === mesh);
  if (!Array.isArray(value.tasks) || value.tasks.length !== tasks.length) {
    throw new Error("Prepared geometry task coverage mismatch");
  }
  await catalog.assertUnchanged();
  const domains = [];
  for (const [ordinal, task] of tasks.entries()) {
    signal?.throwIfAborted();
    const prepared = value.tasks[ordinal];
    if (canonicalJson(prepared.task) !== canonicalJson(task))
      throw new Error("Prepared task identity/order mismatch");
    const usage = materialInputs.usages[task.material],
      compatibility = materialInputs.compatibility[task.material];
    const lod = await store.actionMetadata(prepared.lodKey);
    const imported = lod.value?.imported;
    if (
      !digest(imported?.canonicalHash) ||
      canonicalJson(lod.descriptor) !==
        canonicalJson(
          geometryImportDescriptor(task, usage, compatibility, cookerHash, imported.canonicalHash, geometryRecipe, lodFormat(task))
        ) ||
      !lodOutputsByName(lod.outputs, lodFiles) ||
      lod.outputs.some((item) => item.bytes > domainCapacityBytes) ||
      canonicalJson(lodOutputsByName(lod.outputs, lodFiles)[0]) !== canonicalJson(prepared.lodBlob)
    ) {
      throw new Error("Prepared domain recipe/output mismatch");
    }
    const lodBlob = lodOutputsByName(lod.outputs, lodFiles)[0];
    if (lodBlob.bytes > domainCapacityBytes) throw new Error("Cooked domain exceeds capacity");
    // The actual assembly consumer authenticates the immutable domain bytes.
    domains.push({
      task,
      usage,
      compatibility,
      imported,
      liveMask: geometryLiveMask(task, usage),
      lod,
      lodBlob,
      importExecutions: 0,
      lodExecutions: 0
    });
    onProgress?.({ phase: "checkpoint", completed: ordinal + 1, total: tasks.length });
  }
  await catalog.assertUnchanged();
  return domains;
}
