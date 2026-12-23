import {
  GPU_INSTANCE_FLAGS,
  GPU_INSTANCE_RECORD_OFFSETS,
  GPU_INSTANCE_RECORD_STRIDE
} from "./GpuInstanceAbi.js";

/** Fixed workgroup-sized physical slot group for coarse GPU frustum/shadow culling. */
export const GPU_INSTANCE_GROUP_SIZE = 64;

/** 32-byte aligned GPU record: aabb_min(vec3f), meta(u32), aabb_max(vec3f), flags_union(u32). */
export const GPU_INSTANCE_GROUP_RECORD_STRIDE = 32;

/** Sentinel written to padded tail lanes in the group member physical-slot table. */
export const GPU_INSTANCE_GROUP_EMPTY_SLOT = 0xffffffff;

/** World-space XZ spatial cell edge (meters) for clustering nearby identical assets. */
export const GPU_INSTANCE_GROUP_CELL_SIZE = 64;

/** Bit 24 of `meta`: at least one active member has non-finite or inverted bounds (fail-open). */
export const GPU_INSTANCE_GROUP_UNBOUNDED_BIT = 1 << 24;

/** Matches `selection_bounds_visible` FP rounding margin (2^-19) with a small safety factor. */
const BOUNDS_RELATIVE_GUARD = 0.000002;
/** Matches `cull_instance_bounds_visible` fail-open threshold and f32 finite ceiling. */
const WORLD_CENTER_FAIL_OPEN_LIMIT = 1e19;
const F32_FINITE_LIMIT = 3.4e38;

const MORTON_LUT_8 = new Uint16Array(256);
for (let value = 0; value < 256; value++) {
  let spread = 0;
  for (let bit = 0; bit < 8; bit++) {
    if ((value & (1 << bit)) !== 0) {
      spread |= 1 << (bit * 2);
    }
  }
  MORTON_LUT_8[value] = spread;
}

export const GPU_INSTANCE_GROUP_WGSL = /* wgsl */ `
struct EEngineInstanceGroup {
  aabb_min: vec3f,
  packed_meta: u32,
  aabb_max: vec3f,
  flags_union: u32,
}

fn eengine_instance_group_count(group: EEngineInstanceGroup) -> u32 {
  return group.packed_meta & 0xffu;
}

fn eengine_instance_group_flags_and(group: EEngineInstanceGroup) -> u32 {
  return (group.packed_meta >> 8u) & 0xffffu;
}

fn eengine_instance_group_unbounded(group: EEngineInstanceGroup) -> bool {
  return (group.packed_meta & 0x01000000u) != 0u;
}
`;

export interface GpuInstanceGroupBindings {
  readonly groups: GPUBuffer;
  readonly members: GPUBuffer;
  readonly groupCount: number;
  readonly highWater: number;
  readonly revision: number;
}

export interface InstanceGroupIndexCpuData {
  readonly groupCount: number;
  readonly groupBytes: Uint8Array<ArrayBuffer>;
  readonly memberPhysicalSlots: Uint32Array<ArrayBuffer>;
  readonly memberLocalOrdinals: Uint32Array;
  readonly localToGroup: Int32Array;
}

interface BucketEntry {
  readonly transparent: number;
  readonly geometry: number;
  readonly cellX: number;
  readonly cellZ: number;
  readonly locals: number[];
}

function readWorldCenterXZ(
  view: DataView,
  recordOffset: number
): readonly [number, number] {
  const minX = view.getFloat32(recordOffset + GPU_INSTANCE_RECORD_OFFSETS.bounds_min, true);
  const minY = view.getFloat32(recordOffset + GPU_INSTANCE_RECORD_OFFSETS.bounds_min + 4, true);
  const minZ = view.getFloat32(recordOffset + GPU_INSTANCE_RECORD_OFFSETS.bounds_min + 8, true);
  const maxX = view.getFloat32(recordOffset + GPU_INSTANCE_RECORD_OFFSETS.bounds_max, true);
  const maxY = view.getFloat32(recordOffset + GPU_INSTANCE_RECORD_OFFSETS.bounds_max + 4, true);
  const maxZ = view.getFloat32(recordOffset + GPU_INSTANCE_RECORD_OFFSETS.bounds_max + 8, true);
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const affine = recordOffset + GPU_INSTANCE_RECORD_OFFSETS.current_affine;
  const c0x = view.getFloat32(affine, true);
  const c0z = view.getFloat32(affine + 8, true);
  const tx = view.getFloat32(affine + 12, true);
  const c1x = view.getFloat32(affine + 16, true);
  const c1z = view.getFloat32(affine + 24, true);
  const c2x = view.getFloat32(affine + 32, true);
  const c2z = view.getFloat32(affine + 40, true);
  const tz = view.getFloat32(affine + 44, true);
  const wcx = c0x * cx + c1x * cy + c2x * cz + tx;
  const wcz = c0z * cx + c1z * cy + c2z * cz + tz;
  return [
    Number.isFinite(wcx) ? wcx : 0,
    Number.isFinite(wcz) ? wcz : 0
  ];
}

/**
 * Recompute one 32-byte `EEngineInstanceGroup` record from its CPU-mirrored member
 * instance records. Only active, non-pending members contribute to bounds and flags.
 */
export function recomputeInstanceGroupRecord(
  groupView: DataView,
  groupId: number,
  memberLocalOrdinals: Uint32Array,
  recordView: DataView
): void {
  const memberBase = groupId * GPU_INSTANCE_GROUP_SIZE;
  let memberCount = 0;
  let activeCount = 0;
  let flagsUnion = 0;
  let flagsAnd = 0xffff;
  let unbounded = false;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (let lane = 0; lane < GPU_INSTANCE_GROUP_SIZE; lane++) {
    const localIndex = memberLocalOrdinals[memberBase + lane]!;
    if (localIndex === GPU_INSTANCE_GROUP_EMPTY_SLOT) {
      break;
    }
    memberCount++;
    const recordOffset = localIndex * GPU_INSTANCE_RECORD_STRIDE;
    const flags = recordView.getUint32(recordOffset + GPU_INSTANCE_RECORD_OFFSETS.flags, true);
    if (
      (flags & GPU_INSTANCE_FLAGS.Active) === 0 ||
      (flags & GPU_INSTANCE_FLAGS.GeometryPending) !== 0
    ) {
      continue;
    }
    activeCount++;
    const prevOff = recordOffset + GPU_INSTANCE_RECORD_OFFSETS.previous_from_current_affine;
    const motionIdentity =
      recordView.getFloat32(prevOff, true) === 1 &&
      recordView.getFloat32(prevOff + 4, true) === 0 &&
      recordView.getFloat32(prevOff + 8, true) === 0 &&
      recordView.getFloat32(prevOff + 12, true) === 0 &&
      recordView.getFloat32(prevOff + 16, true) === 0 &&
      recordView.getFloat32(prevOff + 20, true) === 1 &&
      recordView.getFloat32(prevOff + 24, true) === 0 &&
      recordView.getFloat32(prevOff + 28, true) === 0 &&
      recordView.getFloat32(prevOff + 32, true) === 0 &&
      recordView.getFloat32(prevOff + 36, true) === 0 &&
      recordView.getFloat32(prevOff + 40, true) === 1 &&
      recordView.getFloat32(prevOff + 44, true) === 0;
    const dynamicRevision = recordView.getUint32(recordOffset + GPU_INSTANCE_RECORD_OFFSETS.dynamic_revision, true);
    const derivedDynBit = !motionIdentity || dynamicRevision !== 0 ? GPU_INSTANCE_FLAGS.DynamicShadowCaster : 0;
    flagsUnion = (flagsUnion | flags | derivedDynBit) >>> 0;
    flagsAnd = flagsAnd & (flags & 0xffff);
    if (unbounded) {
      continue;
    }

    const bMinX = recordView.getFloat32(recordOffset + GPU_INSTANCE_RECORD_OFFSETS.bounds_min, true);
    const bMinY = recordView.getFloat32(recordOffset + GPU_INSTANCE_RECORD_OFFSETS.bounds_min + 4, true);
    const bMinZ = recordView.getFloat32(recordOffset + GPU_INSTANCE_RECORD_OFFSETS.bounds_min + 8, true);
    const bMaxX = recordView.getFloat32(recordOffset + GPU_INSTANCE_RECORD_OFFSETS.bounds_max, true);
    const bMaxY = recordView.getFloat32(recordOffset + GPU_INSTANCE_RECORD_OFFSETS.bounds_max + 4, true);
    const bMaxZ = recordView.getFloat32(recordOffset + GPU_INSTANCE_RECORD_OFFSETS.bounds_max + 8, true);
    if (
      !Number.isFinite(bMinX) ||
      !Number.isFinite(bMinY) ||
      !Number.isFinite(bMinZ) ||
      !Number.isFinite(bMaxX) ||
      !Number.isFinite(bMaxY) ||
      !Number.isFinite(bMaxZ) ||
      bMaxX < bMinX ||
      bMaxY < bMinY ||
      bMaxZ < bMinZ
    ) {
      unbounded = true;
      continue;
    }

    const affine = recordOffset + GPU_INSTANCE_RECORD_OFFSETS.current_affine;
    const c0x = recordView.getFloat32(affine, true);
    const c0y = recordView.getFloat32(affine + 4, true);
    const c0z = recordView.getFloat32(affine + 8, true);
    const tx = recordView.getFloat32(affine + 12, true);
    const c1x = recordView.getFloat32(affine + 16, true);
    const c1y = recordView.getFloat32(affine + 20, true);
    const c1z = recordView.getFloat32(affine + 24, true);
    const ty = recordView.getFloat32(affine + 28, true);
    const c2x = recordView.getFloat32(affine + 32, true);
    const c2y = recordView.getFloat32(affine + 36, true);
    const c2z = recordView.getFloat32(affine + 40, true);
    const tz = recordView.getFloat32(affine + 44, true);

    const cx = (bMinX + bMaxX) * 0.5;
    const cy = (bMinY + bMaxY) * 0.5;
    const cz = (bMinZ + bMaxZ) * 0.5;
    const ex = (bMaxX - bMinX) * 0.5;
    const ey = (bMaxY - bMinY) * 0.5;
    const ez = (bMaxZ - bMinZ) * 0.5;

    const wcx = c0x * cx + c1x * cy + c2x * cz + tx;
    const wcy = c0y * cx + c1y * cy + c2y * cz + ty;
    const wcz = c0z * cx + c1z * cy + c2z * cz + tz;
    const absX = Math.abs(c0x) * Math.abs(cx) + Math.abs(c1x) * Math.abs(cy) + Math.abs(c2x) * Math.abs(cz) + Math.abs(tx);
    const absY = Math.abs(c0y) * Math.abs(cx) + Math.abs(c1y) * Math.abs(cy) + Math.abs(c2y) * Math.abs(cz) + Math.abs(ty);
    const absZ = Math.abs(c0z) * Math.abs(cx) + Math.abs(c1z) * Math.abs(cy) + Math.abs(c2z) * Math.abs(cz) + Math.abs(tz);
    const wex = Math.abs(c0x) * ex + Math.abs(c1x) * ey + Math.abs(c2x) * ez + absX * BOUNDS_RELATIVE_GUARD;
    const wey = Math.abs(c0y) * ex + Math.abs(c1y) * ey + Math.abs(c2y) * ez + absY * BOUNDS_RELATIVE_GUARD;
    const wez = Math.abs(c0z) * ex + Math.abs(c1z) * ey + Math.abs(c2z) * ez + absZ * BOUNDS_RELATIVE_GUARD;

    const loX = wcx - wex;
    const loY = wcy - wey;
    const loZ = wcz - wez;
    const hiX = wcx + wex;
    const hiY = wcy + wey;
    const hiZ = wcz + wez;
    if (
      !Number.isFinite(loX) ||
      !Number.isFinite(loY) ||
      !Number.isFinite(loZ) ||
      !Number.isFinite(hiX) ||
      !Number.isFinite(hiY) ||
      !Number.isFinite(hiZ) ||
      Math.abs(wcx) >= WORLD_CENTER_FAIL_OPEN_LIMIT ||
      Math.abs(wcy) >= WORLD_CENTER_FAIL_OPEN_LIMIT ||
      Math.abs(wcz) >= WORLD_CENTER_FAIL_OPEN_LIMIT ||
      Math.abs(loX) >= F32_FINITE_LIMIT ||
      Math.abs(loY) >= F32_FINITE_LIMIT ||
      Math.abs(loZ) >= F32_FINITE_LIMIT ||
      Math.abs(hiX) >= F32_FINITE_LIMIT ||
      Math.abs(hiY) >= F32_FINITE_LIMIT ||
      Math.abs(hiZ) >= F32_FINITE_LIMIT
    ) {
      unbounded = true;
      continue;
    }

    if (loX < minX) minX = loX;
    if (loY < minY) minY = loY;
    if (loZ < minZ) minZ = loZ;
    if (hiX > maxX) maxX = hiX;
    if (hiY > maxY) maxY = hiY;
    if (hiZ > maxZ) maxZ = hiZ;
  }

  const outOffset = groupId * GPU_INSTANCE_GROUP_RECORD_STRIDE;
  if (activeCount === 0) {
    groupView.setFloat32(outOffset, 0, true);
    groupView.setFloat32(outOffset + 4, 0, true);
    groupView.setFloat32(outOffset + 8, 0, true);
    groupView.setUint32(outOffset + 12, memberCount & 0xff, true);
    groupView.setFloat32(outOffset + 16, 0, true);
    groupView.setFloat32(outOffset + 20, 0, true);
    groupView.setFloat32(outOffset + 24, 0, true);
    groupView.setUint32(outOffset + 28, 0, true);
    return;
  }

  const meta =
    ((memberCount & 0xff) |
      ((flagsAnd & 0xffff) << 8) |
      (unbounded ? GPU_INSTANCE_GROUP_UNBOUNDED_BIT : 0)) >>>
    0;
  groupView.setFloat32(outOffset, unbounded ? 0 : minX, true);
  groupView.setFloat32(outOffset + 4, unbounded ? 0 : minY, true);
  groupView.setFloat32(outOffset + 8, unbounded ? 0 : minZ, true);
  groupView.setUint32(outOffset + 12, meta, true);
  groupView.setFloat32(outOffset + 16, unbounded ? 0 : maxX, true);
  groupView.setFloat32(outOffset + 20, unbounded ? 0 : maxY, true);
  groupView.setFloat32(outOffset + 24, unbounded ? 0 : maxZ, true);
  groupView.setUint32(outOffset + 28, flagsUnion, true);
}

/**
 * Partition an instance set into workgroup-sized (64-slot) spatial groups clustered
 * by `(transparent, geometry_record_index, floor(worldXZ / 64m))` and ordered by
 * 0.25m XZ Morton code within each cell.
 */
export function buildInstanceGroupIndexCpu(
  physicalSlots: Uint32Array,
  bytes: Uint8Array,
  count: number
): InstanceGroupIndexCpuData {
  if (count === 0) {
    const groupBytes = new Uint8Array(GPU_INSTANCE_GROUP_RECORD_STRIDE);
    const memberPhysicalSlots = new Uint32Array(GPU_INSTANCE_GROUP_SIZE);
    memberPhysicalSlots.fill(GPU_INSTANCE_GROUP_EMPTY_SLOT);
    return {
      groupCount: 0,
      groupBytes,
      memberPhysicalSlots,
      memberLocalOrdinals: new Uint32Array(0),
      localToGroup: new Int32Array(0)
    };
  }

  const recordView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const mortonCodes = new Uint16Array(count);
  const buckets = new Map<string, BucketEntry>();

  for (let localIndex = 0; localIndex < count; localIndex++) {
    const recordOffset = localIndex * GPU_INSTANCE_RECORD_STRIDE;
    const geometry = recordView.getUint32(recordOffset + GPU_INSTANCE_RECORD_OFFSETS.geometry_record_index, true);
    const flags = recordView.getUint32(recordOffset + GPU_INSTANCE_RECORD_OFFSETS.flags, true);
    const transparent = (flags & GPU_INSTANCE_FLAGS.Transparent) !== 0 ? 1 : 0;
    const [wcx, wcz] = readWorldCenterXZ(recordView, recordOffset);
    const cellX = Math.floor(wcx / GPU_INSTANCE_GROUP_CELL_SIZE);
    const cellZ = Math.floor(wcz / GPU_INSTANCE_GROUP_CELL_SIZE);
    const qx = Math.max(0, Math.min(255, Math.floor((wcx - cellX * GPU_INSTANCE_GROUP_CELL_SIZE) * 4)));
    const qz = Math.max(0, Math.min(255, Math.floor((wcz - cellZ * GPU_INSTANCE_GROUP_CELL_SIZE) * 4)));
    mortonCodes[localIndex] = MORTON_LUT_8[qx]! | (MORTON_LUT_8[qz]! << 1);

    const key = `${transparent}|${geometry}|${cellX}|${cellZ}`;
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      bucket = { transparent, geometry, cellX, cellZ, locals: [] };
      buckets.set(key, bucket);
    }
    bucket.locals.push(localIndex);
  }

  const sortedBuckets = Array.from(buckets.values());
  sortedBuckets.sort((left, right) => {
    if (left.transparent !== right.transparent) {
      return left.transparent - right.transparent;
    }
    if (left.geometry !== right.geometry) {
      return left.geometry - right.geometry;
    }
    if (left.cellZ !== right.cellZ) {
      return left.cellZ - right.cellZ;
    }
    return left.cellX - right.cellX;
  });

  let groupCount = 0;
  for (let i = 0; i < sortedBuckets.length; i++) {
    const locals = sortedBuckets[i]!.locals;
    if (locals.length > GPU_INSTANCE_GROUP_SIZE) {
      locals.sort((left, right) => {
        const diff = mortonCodes[left]! - mortonCodes[right]!;
        return diff !== 0 ? diff : left - right;
      });
    }
    groupCount += Math.ceil(locals.length / GPU_INSTANCE_GROUP_SIZE);
  }

  const groupBytes = new Uint8Array(groupCount * GPU_INSTANCE_GROUP_RECORD_STRIDE);
  const groupView = new DataView(groupBytes.buffer);
  const memberPhysicalSlots = new Uint32Array(groupCount * GPU_INSTANCE_GROUP_SIZE);
  memberPhysicalSlots.fill(GPU_INSTANCE_GROUP_EMPTY_SLOT);
  const memberLocalOrdinals = new Uint32Array(groupCount * GPU_INSTANCE_GROUP_SIZE);
  memberLocalOrdinals.fill(GPU_INSTANCE_GROUP_EMPTY_SLOT);
  const localToGroup = new Int32Array(count);

  let groupId = 0;
  for (let i = 0; i < sortedBuckets.length; i++) {
    const locals = sortedBuckets[i]!.locals;
    for (let cursor = 0; cursor < locals.length; cursor += GPU_INSTANCE_GROUP_SIZE) {
      const end = Math.min(cursor + GPU_INSTANCE_GROUP_SIZE, locals.length);
      const base = groupId * GPU_INSTANCE_GROUP_SIZE;
      for (let lane = 0; cursor + lane < end; lane++) {
        const localIndex = locals[cursor + lane]!;
        memberLocalOrdinals[base + lane] = localIndex;
        memberPhysicalSlots[base + lane] = physicalSlots[localIndex]!;
        localToGroup[localIndex] = groupId;
      }
      recomputeInstanceGroupRecord(groupView, groupId, memberLocalOrdinals, recordView);
      groupId++;
    }
  }

  return {
    groupCount,
    groupBytes,
    memberPhysicalSlots,
    memberLocalOrdinals,
    localToGroup
  };
}
