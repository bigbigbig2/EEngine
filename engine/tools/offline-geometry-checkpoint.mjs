import { canonicalJson, contentHash } from "./asset-compiler-store.mjs";

const schema = "eengine-offline-geometry-checkpoint-v1";
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function geometryLiveMask(task, usage) {
  return task.attributes.reduce((mask, name) => mask |
    ({ POSITION: 1, NORMAL: 2, TANGENT: 4, TEXCOORD_0: 8, TEXCOORD_1: 16, COLOR_0: 32 }[name] ?? 0), 3
  ) & usage.geometry.attributeMask;
}

export function geometryImportDescriptor(task, usage, compatibility, cookerHash, semanticInput) {
  const liveMask = geometryLiveMask(task, usage);
  return {
    stage: "geometry-import-semantic-v3", tools: { importer: cookerHash }, profile: "exact",
    inputs: [semanticInput],
    recipe: {
      alphaMode: compatibility.alphaMode, twoSided: compatibility.twoSided, mask: liveMask,
      normalUvSet: usage.geometry.normalUvSet,
      uvWeights: usage.geometry.uvWeights.map((weight, index) => liveMask & (index < 2 ? 8 : 16) ? weight : 0)
    },
    dependencies: []
  };
}

export function createOfflineGeometryCheckpoint({ sourceSnapshot, cookerHash, tasks }) {
  if (!digest(sourceSnapshot) || !digest(cookerHash) || !Array.isArray(tasks))
    throw new Error("Invalid prepared geometry provenance");
  const value = { schema, sourceSnapshot, cookerHash, tasks };
  return { ...value, checkpointHash: contentHash(canonicalJson(value)) };
}

/** Resume a completed preparation, never a substitute for fresh source identity. */
export async function loadOfflineGeometryCheckpoint(checkpoint, context) {
  const { catalog, cookerHash, materialInputs, store, mesh, domainCapacityBytes, signal, onProgress } = context;
  const { checkpointHash, ...value } = checkpoint;
  if (value.schema !== schema || checkpointHash !== contentHash(canonicalJson(value)))
    throw new Error("Prepared geometry checkpoint hash/schema mismatch");
  if (value.sourceSnapshot !== catalog.sourceSnapshot || value.cookerHash !== cookerHash)
    throw new Error("Prepared geometry source/cooker changed");
  const tasks = catalog.tasks.filter(task => mesh === undefined || task.mesh === mesh);
  if (!Array.isArray(value.tasks) || value.tasks.length !== tasks.length)
    throw new Error("Prepared geometry task coverage mismatch");
  await catalog.assertUnchanged();
  const domains = [];
  for (const [ordinal, task] of tasks.entries()) {
    signal?.throwIfAborted();
    const prepared = value.tasks[ordinal];
    if (canonicalJson(prepared.task) !== canonicalJson(task))
      throw new Error("Prepared geometry task identity/order mismatch");
    const usage = materialInputs.usages[task.material], compatibility = materialInputs.compatibility[task.material];
    const canonical = await store.actionMetadata(prepared.canonicalKey);
    const semanticInput = canonical.descriptor.inputs?.[0];
    if (!digest(semanticInput) || canonicalJson(canonical.descriptor) !==
        canonicalJson(geometryImportDescriptor(task, usage, compatibility, cookerHash, semanticInput)))
      throw new Error("Prepared canonical recipe mismatch");
    if (canonical.outputs.length !== 1 || canonical.outputs[0].name !== "primitive.oecanonical" ||
        canonicalJson(canonical.outputs[0]) !== canonicalJson(prepared.canonicalBlob))
      throw new Error("Prepared canonical output mismatch");
    const canonicalBlob = canonical.outputs[0];
    const lod = await store.actionMetadata(prepared.lodKey);
    const descriptor = { stage: "geometry-lod-domain-v1", tools: { cooker: cookerHash },
      profile: "exact", inputs: [canonicalBlob.id], recipe: {}, dependencies: [] };
    if (canonicalJson(lod.descriptor) !== canonicalJson(descriptor) || lod.outputs.length !== 1 ||
        lod.outputs[0].name !== "domain.oelod" || canonicalJson(lod.outputs[0]) !== canonicalJson(prepared.lodBlob))
      throw new Error("Prepared LOD dependency/output mismatch");
    const lodBlob = lod.outputs[0];
    if (lodBlob.bytes > domainCapacityBytes)
      throw new Error(`Cooked domain exceeds capacity: ${lodBlob.bytes} > ${domainCapacityBytes}`);
    // Canonical payload has no assembly consumer. LOD content is authenticated
    // at its actual assembly use; cache-hit packs are authenticated by the store.
    domains.push({ task, usage, compatibility, liveMask: geometryLiveMask(task, usage),
      canonical, canonicalBlob, lod, lodBlob, canonicalExecutions: 0, lodExecutions: 0 });
    onProgress?.({ phase: "checkpoint", completed: ordinal + 1, total: tasks.length });
  }
  await catalog.assertUnchanged();
  return domains;
}
