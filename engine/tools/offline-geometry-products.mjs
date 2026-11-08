import { canonicalJson } from "./asset-compiler-store.mjs";
const invalid = 0xffffffff;

/** Shared authored cohorts keep fresh assembly and resume independent of task
 * readiness/completion order. Actual LOD extents split each ready cohort. */
export function cohortOfflineGeometry(tasks, materialInputs) {
  const cohorts = [], pending = new Map(), cohortByTask = new Map();
  for (const [ordinal, task] of tasks.entries()) {
    const usage = materialInputs.usages[task.material];
    const key = canonicalJson({
      compatibility: materialInputs.compatibility[task.material], geometry: usage.geometry
    });
    const bytes = task.vertices * 96 + task.triangles * 12;
    let cohort = pending.get(key);
    if (!cohort || cohort.ordinals.length >= 64 || cohort.bytes + bytes > 32 * 1024 ** 2) {
      cohort = { ordinal: cohorts.length, ordinals: [], bytes: 0, domains: [], ready: 0, groups: [] };
      cohorts.push(cohort);
      pending.set(key, cohort);
    }
    cohort.ordinals.push(ordinal);
    cohort.bytes += bytes;
    cohortByTask.set(ordinal, cohort);
  }
  return { cohorts, cohortByTask };
}
export function groupOfflineGeometry(domains, prototypeTargetBytes) {
  const groups = [];
  const pending = new Map();
  for (const domain of domains) {
    const { task, usage, compatibility, imported } = domain;
    const key = canonicalJson({
      alphaMode: compatibility.alphaMode,
      twoSided: compatibility.twoSided,
      mask: domain.liveMask,
      normalUvSet: usage.geometry.normalUvSet
    });
    let group = pending.get(key);
    const bounds = domain.imported;
    const separated = group?.some((item) => {
      // Bounds of different meshes are in independent object coordinate frames;
      // their numeric distance cannot establish physical/world affinity.
      if (item.task.mesh !== task.mesh) return false;
      const other = item.imported;
      const extent = Math.max(
        ...bounds.boundsMax.map((value, axis) => value - bounds.boundsMin[axis]),
        ...other.boundsMax.map((value, axis) => value - other.boundsMin[axis])
      );
      return bounds.boundsMin.some(
        (value, axis) =>
          Math.max(value - other.boundsMax[axis], other.boundsMin[axis] - bounds.boundsMax[axis]) > extent * 2
      );
    });
    if (
      !group ||
      group.length >= 64 ||
      separated ||
      group.reduce((sum, item) => sum + item.imported.workingGeometryBytes, 0) +
        imported.workingGeometryBytes >
        32 * 1024 ** 2 ||
      group.reduce((sum, item) => sum + item.lodBlob.bytes, 0) + domain.lodBlob.bytes > prototypeTargetBytes
    ) {
      group = [];
      groups.push(group);
      pending.set(key, group);
    }
    group.push(domain);
  }
  return groups;
}
export function mergeOfflineGeometryPrototype(state, group, action, local, materialCount) {
  const { packs, assets, prototypes, packIds, assetIds } = state;
  if (local.domains.length !== group.length || local.packs.length !== 1)
    throw new Error("Prototype action changed its domain dictionary");
  const packMap = [];
  for (const pack of local.packs) {
    let index = packIds.get(pack.packId);
    if (index === undefined) {
      index = packs.length;
      packIds.set(pack.packId, index);
      const blob = action.outputs.find((item) => item.name === pack.uri);
      if (!blob) throw new Error("Assembly pack has no authenticated CAS output");
      packs.push({
        ...pack,
        uri: `geometry/${pack.packId}/${pack.uri}`,
        blob: { id: blob.id, bytes: blob.bytes }
      });
    }
    packMap.push(index);
  }
  const localAssets = local.assets.map((asset) => {
    const assetKey = `${packMap[asset.pack]}/${asset.assetRecordIndex}`;
    let index = assetIds.get(assetKey);
    if (index === undefined) {
      index = assets.length;
      assetIds.set(assetKey, index);
      assets.push({ ...asset, pack: packMap[asset.pack] });
    }
    return index;
  });
  // Physical Geometry Product affinity is independent of authored Model
  // identity. Each mesh keeps its own material/source dictionary while sharing
  // a bounded pack with compatible independent geometry domains.
  const byMesh = new Map();
  group.forEach((domain, slot) => {
    let domains = byMesh.get(domain.task.mesh);
    if (!domains) byMesh.set(domain.task.mesh, (domains = []));
    domains.push({
      asset: localAssets[local.domains[slot].asset],
      // The pack's independent geometry domain uses slot 0. The prototype
      // dictionary maps that domain to a model-local concrete binding, once.
      materialSlot: domains.length,
      material: domain.task.material === invalid ? materialCount : domain.task.material,
      sourcePrimitive: domain.task.primitive
    });
  });
  for (const [mesh, domains] of byMesh) {
    for (let first = 0; first < domains.length; first += 8) {
      prototypes.push({
        mesh,
        domains: domains.slice(first, first + 8).map((domain, slot) => ({ ...domain, materialSlot: slot }))
      });
    }
  }
}
export function offlineGeometryPlacements(prototypes, placements) {
  const modelPlacements = [],
    prototypesByMesh = new Map();
  for (let prototype = 0; prototype < prototypes.length; prototype++) {
    const mesh = prototypes[prototype].mesh;
    let list = prototypesByMesh.get(mesh);
    if (!list) prototypesByMesh.set(mesh, (list = []));
    list.push(prototype);
  }
  for (const placement of placements)
    for (const prototype of prototypesByMesh.get(placement.mesh) ?? [])
      modelPlacements.push({
        prototype,
        flags: placement.flags,
        transform: placement.transform,
        node: placement.node,
        ordinal: placement.ordinal
      });
  return modelPlacements;
}
