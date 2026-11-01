/** Selected static scene membership only. P1-1 will own the full source catalog.
 * Keep source node order for the existing native/manifest placement contract. */
export function selectedSceneNodes(document) {
  const sceneIndex = document.scene ?? 0;
  if (!Number.isSafeInteger(sceneIndex) || sceneIndex < 0 || !document.scenes?.[sceneIndex]) {
    throw new Error("Offline Cook requires a valid selected scene");
  }
  const roots = document.scenes[sceneIndex].nodes ?? [];
  if (!Array.isArray(roots)) throw new Error("Scene roots must be an array");
  const seen = new Set(), stack = [...roots];
  while (stack.length) {
    const index = stack.pop(), node = document.nodes?.[index];
    if (!Number.isSafeInteger(index) || index < 0 || !node || seen.has(index)) {
      throw new Error("Selected scene has an invalid, repeated or cyclic node");
    }
    seen.add(index);
    if (node.skin !== undefined) throw new Error("Static offline scene does not support skinning");
    if (node.extensions?.EXT_mesh_gpu_instancing !== undefined) {
      throw new Error("Offline EXT_mesh_gpu_instancing requires the instance importer");
    }
    if (node.mesh !== undefined && (!Number.isSafeInteger(node.mesh) || node.mesh < 0 || !document.meshes?.[node.mesh])) {
      throw new Error("Selected node references a missing mesh");
    }
    if (!Array.isArray(node.children ?? [])) throw new Error("Node children must be an array");
    for (const child of node.children ?? []) stack.push(child);
  }
  const nodes = [...seen].sort((a, b) => a - b);
  const meshes = [...new Set(nodes.flatMap((index) => document.nodes[index].mesh === undefined ? [] : [document.nodes[index].mesh]))];
  return { sceneIndex, nodes, meshes };
}
