import { canonicalJson } from './asset-compiler-store.mjs';
const invalid = 0xffffffff;
export function groupOfflineGeometry(domains, prototypeTargetBytes) {
  const groups = [];
  const pending = new Map();
  for (const domain of domains) {
    const { task, usage, compatibility, canonicalBlob } = domain;
    const key = canonicalJson({
      mesh: task.mesh,
      alphaMode: compatibility.alphaMode,
      twoSided: compatibility.twoSided,
      mask: domain.liveMask,
      normalUvSet: usage.geometry.normalUvSet
    });
    let group = pending.get(key);
    const bounds = domain.canonical.value;
    const separated = group?.some((item) => {
      const other = item.canonical.value;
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
      group.length >= 8 ||
      separated ||
      group.reduce((sum, item) => sum + item.canonicalBlob.bytes, 0) + canonicalBlob.bytes > 32 * 1024 ** 2 ||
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
  if (local.domains.length !== group.length || local.packs.length !== 1) throw new Error('Prototype action changed its domain dictionary');
  const packMap = [];
  for (const pack of local.packs) {
    let index = packIds.get(pack.packId);
    if (index === undefined) {
      index = packs.length;
      packIds.set(pack.packId, index);
      const blob = action.outputs.find(item => item.name === pack.uri);
      if (!blob) throw new Error('Assembly pack has no authenticated CAS output');
      packs.push({ ...pack, uri: `geometry/${pack.packId}/${pack.uri}`, blob: { id: blob.id, bytes: blob.bytes } });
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
  prototypes.push({
    mesh: group[0].task.mesh,
    domains: group.map((domain, slot) => ({
      asset: localAssets[local.domains[slot].asset],
      // The pack's independent geometry domain uses slot 0. The prototype
      // dictionary maps that domain to a model-local concrete binding, once.
      materialSlot: slot,
      material:
        domain.task.material === invalid ? materialCount : domain.task.material,
      sourcePrimitive: domain.task.primitive
    }))
  });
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
