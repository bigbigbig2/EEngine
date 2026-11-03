import { WORLD_RAY_ABI } from "./WorldRayAbi.js";
import { planWorldRayArena, worldRayInteger, type WorldRayBufferLimits } from "./WorldRayCapacity.js";

export const WORLD_RAY_BVH_WORKGROUP_SIZE = 128;
export const WORLD_RAY_BVH_MAX_DEPTH = 64;
export const WORLD_RAY_BVH_INVALID = 0xffffffff;

/** Build scratch is batch-local. Primitive bounds contain min xyz / reference
 * and max xyz / mask. They reference shared geometry, never copied vertices. */
export function planWorldRayBvh(limits: WorldRayBufferLimits, primitiveCapacity: number) {
  worldRayInteger(primitiveCapacity, "BVH primitive capacity", 1, 0x10000000);
  const nodes = primitiveCapacity * 2 - 1;
  const blocks = Math.ceil(primitiveCapacity / WORLD_RAY_BVH_WORKGROUP_SIZE);
  const scanCounts = [blocks * 16];
  while (scanCounts[scanCounts.length - 1]! > WORLD_RAY_BVH_WORKGROUP_SIZE) {
    scanCounts.push(Math.ceil(scanCounts[scanCounts.length - 1]! / WORLD_RAY_BVH_WORKGROUP_SIZE));
  }
  const hierarchy = planWorldRayArena(limits, [
    ["header", 1, WORLD_RAY_ABI.bvhHeader.stride],
    ["nodes", nodes, WORLD_RAY_ABI.node.stride],
    ["links", nodes, WORLD_RAY_ABI.links.stride],
    ["references", primitiveCapacity, 4]
  ]);
  const scratch = planWorldRayArena(limits, [
    ["primitiveBounds", primitiveCapacity, 32],
    ["input", 4, 4],
    ["selectionCounts", blocks, 4],
    ["selectionOffsets", blocks, 4],
    ["boundsReduction", blocks, 32],
    ["sceneBounds", 1, 32],
    ["keysA", primitiveCapacity, 8],
    ["keysB", primitiveCapacity, 8],
    ...scanCounts.flatMap((count, level) => [
      [`histogram${level}`, count, 4] as const,
      [`prefix${level}`, count, 4] as const
    ]),
    ["parentsA", nodes, 8],
    ["parentsB", nodes, 8],
    ["depths", nodes, 4],
    ["levelCounts", WORLD_RAY_BVH_MAX_DEPTH + 1, 4],
    ["levelOffsets", WORLD_RAY_BVH_MAX_DEPTH + 1, 4],
    ["levelCursors", WORLD_RAY_BVH_MAX_DEPTH + 1, 4],
    ["levelNodes", nodes, 4],
    ["primitiveCounts", nodes, 4],
    ["control", 16, 4],
    ["quality", Math.ceil(nodes / WORLD_RAY_BVH_WORKGROUP_SIZE), 4],
    // Refit uses one lane per node; treelet uses one workgroup per root.
    ["indirect", (WORLD_RAY_BVH_MAX_DEPTH + 1) * 2, 16]
  ]);
  return Object.freeze({ primitiveCapacity, nodes, blocks, scanCounts, hierarchy, scratch });
}

export type WorldRayBvhPlan = ReturnType<typeof planWorldRayBvh>;
