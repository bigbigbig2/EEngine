/**
 * Shared CPU/WGSL ABI for Local Light Virtual Shadow Maps (PointLight 6-face Cube
 * + SpotLight 1-face Perspective), sharing VsmResources.atlasDepth physical slots.
 */
import { VSM_BORDER, VSM_PAGE_SIZE } from "./GpuVsmProjectionAbi.js";

export const LOCAL_VSM_MAX_LIGHTS = 64;
export const LOCAL_VSM_MAX_FACES = 128;
/** Actual rgba32uint visibility product: sixteen 8-bit source lanes. */
export const LOCAL_VSM_MASK_LIGHT_CAPACITY = 16;
export const LOCAL_VSM_MASK_FACE_CAPACITY = 64;
export const LOCAL_VSM_VIRTUAL_PAGES_PER_AXIS = 32;
export const LOCAL_VSM_MIP_COUNT = 5;
export const LOCAL_VSM_PAGE_SIZE = VSM_PAGE_SIZE;
export const LOCAL_VSM_BORDER = VSM_BORDER;
export const LOCAL_VSM_SLOT_STRIDE = LOCAL_VSM_PAGE_SIZE + LOCAL_VSM_BORDER * 2;
export const LOCAL_VSM_VIRTUAL_RESOLUTION = LOCAL_VSM_VIRTUAL_PAGES_PER_AXIS * LOCAL_VSM_PAGE_SIZE;

/** Cumulative virtual entry offsets per face across mip 0..4 (32^2 + 16^2 + 8^2 + 4^2 + 2^2 = 1364). */
export const LOCAL_VSM_MIP_OFFSETS = Object.freeze([0, 1024, 1280, 1344, 1360] as const);
export const LOCAL_VSM_ENTRIES_PER_FACE = 1364;
/** Padded stride per face (multiple of 32 for bitset word alignment). */
export const LOCAL_VSM_FACE_STRIDE = 1376;
export const LOCAL_VSM_FACE_BITSET_WORDS = LOCAL_VSM_FACE_STRIDE / 32; // 43 words per face
export const LOCAL_VSM_TOTAL_VIRTUAL_ENTRIES = LOCAL_VSM_MAX_FACES * LOCAL_VSM_FACE_STRIDE;

export const LOCAL_VSM_LIGHT_HEADER_WORDS = 8;
export const LOCAL_VSM_LIGHT_HEADER_BYTES = LOCAL_VSM_LIGHT_HEADER_WORDS * 4;
export const LOCAL_VSM_FACE_PROJ_WORDS = 24;
export const LOCAL_VSM_FACE_PROJ_BYTES = LOCAL_VSM_FACE_PROJ_WORDS * 4;
export const LOCAL_VSM_PAGE_ENTRY_WORDS = 2;
export const LOCAL_VSM_PAGE_ENTRY_BYTES = LOCAL_VSM_PAGE_ENTRY_WORDS * 4;
export const LOCAL_VSM_META_WORDS = 8;
export const LOCAL_VSM_META_BYTES = LOCAL_VSM_META_WORDS * 4;
export const LOCAL_VSM_DIRTY_WORK_WORDS = 8;
export const LOCAL_VSM_DIRTY_WORK_BYTES = LOCAL_VSM_DIRTY_WORK_WORDS * 4;
export const LOCAL_VSM_DRAW_ITEM_WORDS = 2;
export const LOCAL_VSM_DRAW_ITEM_BYTES = LOCAL_VSM_DRAW_ITEM_WORDS * 4;
export const LOCAL_VSM_MAX_DRAW_ITEMS = 524288;
export const LOCAL_VSM_CONSTANTS_BYTES = 128;
export const LOCAL_VSM_DIAGNOSTICS_WORDS = 16;
export const LOCAL_VSM_DIAGNOSTICS_BYTES = LOCAL_VSM_DIAGNOSTICS_WORDS * 4;

export const LOCAL_VSM_DESCRIPTOR_STATUS = Object.freeze({
  missing: 0,
  valid: 1,
  empty: 2,
} as const);

export const LOCAL_VSM_PAGE_FLAGS = Object.freeze({
  allocated: 1 << 0,
  valid: 1 << 1,
  dirty: 1 << 2,
  dynamicOnly: 1 << 3,
  staticCached: 1 << 4,
  compositeSlot: 1 << 5,
} as const);

/** Per-dirty-work (not page-table) qualification for exact unified depth.
 * Sticky for all geometry batches in the current command. A work can only
 * use its original slot when the static cache is explicitly made non-reusable. */
export const LOCAL_VSM_WORK_UNIFIED = 1 << 8;
/** Same exact unified depth, selected before cull by measured work cost. */
export const LOCAL_VSM_WORK_COST_UNIFIED = 1 << 9;

/** Max per-batch dynamic overlay scratch pages for Local VSM (unified atlas pool: 0 slots carved from static cache). */
export function localVsmCompositeSlotQuota(localSlotCount: number): number {
  if (localSlotCount < 16) {
    return 0;
  }
  return Math.min(128, Math.floor(localSlotCount / 4));
}

export const LOCAL_VSM_LIGHT_TYPE = Object.freeze({
  point: 0,
  spot: 1,
} as const);

export const LOCAL_VSM_FILTER_MODE = Object.freeze({
  point: 0,
  stablePcf: 1,
  softPcss: 2,
} as const);

export type LocalVsmFilterMode = "point" | "stable-pcf" | "soft-pcss";

export function localVsmFilterModeCode(mode: LocalVsmFilterMode): number {
  if (mode === "point") {
    return LOCAL_VSM_FILTER_MODE.point;
  }
  if (mode === "soft-pcss") {
    return LOCAL_VSM_FILTER_MODE.softPcss;
  }
  return LOCAL_VSM_FILTER_MODE.stablePcf;
}

export function localVsmMipAxis(mip: number): number {
  if (!Number.isInteger(mip) || mip < 0 || mip >= LOCAL_VSM_MIP_COUNT) {
    throw new RangeError(`Local VSM mip must be in [0, ${LOCAL_VSM_MIP_COUNT - 1}]`);
  }
  return LOCAL_VSM_VIRTUAL_PAGES_PER_AXIS >>> mip;
}

export function localVsmEntryIndex(face: number, mip: number, pageX: number, pageY: number): number {
  const axis = localVsmMipAxis(mip);
  if (
    !Number.isInteger(face) ||
    face < 0 ||
    face >= LOCAL_VSM_MAX_FACES ||
    !Number.isInteger(pageX) ||
    pageX < 0 ||
    pageX >= axis ||
    !Number.isInteger(pageY) ||
    pageY < 0 ||
    pageY >= axis
  ) {
    throw new RangeError("Local VSM page coordinate out of range");
  }
  return face * LOCAL_VSM_FACE_STRIDE + LOCAL_VSM_MIP_OFFSETS[mip]! + pageY * axis + pageX;
}

/**
 * Pack 4-byte sampling descriptor into a single u32:
 *   bits  0..9 : slotX (0..1023)
 *   bits 10..19: slotY (0..1023)
 *   bits 20..23: mip   (0..4)
 *   bits 24..27: status (0=missing, 1=valid, 2=empty)
 */
export function packLocalVsmDescriptor(slotX: number, slotY: number, mip: number, status: number): number {
  return (
    ((slotX & 0x3ff) |
      ((slotY & 0x3ff) << 10) |
      ((mip & 0xf) << 20) |
      ((status & 0xf) << 24)) >>>
    0
  );
}

export function unpackLocalVsmDescriptor(word: number): Readonly<{
  slotX: number;
  slotY: number;
  mip: number;
  status: number;
}> {
  const value = word >>> 0;
  return {
    slotX: value & 0x3ff,
    slotY: (value >>> 10) & 0x3ff,
    mip: (value >>> 20) & 0xf,
    status: (value >>> 24) & 0xf,
  };
}

/** Deterministic physical slot quota reserved for Local Light VSM from the shared atlas. */
export function localVsmSlotQuota(totalResidentSlots: number): number {
  if (totalResidentSlots >= 12000) {
    return 4096;
  }
  if (totalResidentSlots >= 3000) {
    return 1024;
  }
  if (totalResidentSlots >= 700) {
    return 256;
  }
  return 0;
}

/** Standard cube face basis (+X, -X, +Y, -Y, +Z, -Z): [forward, up] in right-handed world space. */
export const LOCAL_VSM_CUBE_FACE_BASIS: readonly (readonly [
  readonly [number, number, number],
  readonly [number, number, number]
])[] = Object.freeze([
  [[1, 0, 0], [0, 1, 0]],   // 0: +X
  [[-1, 0, 0], [0, 1, 0]],  // 1: -X
  [[0, 1, 0], [0, 0, -1]],  // 2: +Y
  [[0, -1, 0], [0, 0, 1]],  // 3: -Y
  [[0, 0, 1], [0, 1, 0]],   // 4: +Z
  [[0, 0, -1], [0, 1, 0]],  // 5: -Z
]);

function normalize3(x: number, y: number, z: number): readonly [number, number, number] {
  const len = Math.hypot(x, y, z);
  if (len <= 1e-8) {
    return [0, 0, -1];
  }
  return [x / len, y / len, z / len];
}

function cross3(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number
): readonly [number, number, number] {
  return [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx];
}

/**
 * Build a column-major Reverse-Z perspective view-projection matrix (WebGPU clip z in [0, 1],
 * near -> 1.0, far -> 0.0) looking from `eye` along `forward` with `upHint`.
 */
export function buildLocalVsmViewProjection(
  eye: readonly [number, number, number],
  forward: readonly [number, number, number],
  upHint: readonly [number, number, number],
  fovYRadians: number,
  near: number,
  far: number,
  out: Float32Array,
  outOffset = 0
): void {
  const [fx, fy, fz] = normalize3(forward[0], forward[1], forward[2]);
  // Right-handed camera view space: -Z is forward, +X is right = normalize(forward x up), +Y is trueUp = right x forward
  let [rx, ry, rz] = cross3(fx, fy, fz, upHint[0], upHint[1], upHint[2]);
  if (Math.hypot(rx, ry, rz) < 1e-5) {
    const altUp: readonly [number, number, number] = Math.abs(fy) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    [rx, ry, rz] = cross3(fx, fy, fz, altUp[0], altUp[1], altUp[2]);
  }
  [rx, ry, rz] = normalize3(rx, ry, rz);
  const [ux, uy, uz] = cross3(rx, ry, rz, fx, fy, fz);

  const clampedNear = Math.max(0.02, near);
  const clampedFar = Math.max(clampedNear + 0.05, far);
  const f = 1.0 / Math.tan(Math.max(0.05, Math.min(Math.PI - 0.05, fovYRadians)) * 0.5);
  // Reverse-Z perspective mapping z_view = -d (d in [near, far]) -> z_clip/w = near*(far - d)/(d*(far - near)):
  //   d = near -> 1.0, d = far -> 0.0.
  const invRange = 1.0 / (clampedFar - clampedNear);
  const a = clampedNear * invRange;
  const b = clampedFar * clampedNear * invRange;

  // View matrix V (rows: r, u, -f; translation: -dot(axis, eye))
  const tx = -(rx * eye[0] + ry * eye[1] + rz * eye[2]);
  const ty = -(ux * eye[0] + uy * eye[1] + uz * eye[2]);
  const tz = fx * eye[0] + fy * eye[1] + fz * eye[2];

  // P * V in column-major order:
  // row 0: f * V_row0
  // row 1: f * V_row1
  // row 2: a * V_row2 + b * V_row3 (where V_row2 = (-fx, -fy, -fz, tz), V_row3 = (0, 0, 0, 1))
  // row 3: -V_row2 = (fx, fy, fz, -tz)
  out[outOffset + 0] = f * rx;
  out[outOffset + 1] = f * ux;
  out[outOffset + 2] = -a * fx;
  out[outOffset + 3] = fx;

  out[outOffset + 4] = f * ry;
  out[outOffset + 5] = f * uy;
  out[outOffset + 6] = -a * fy;
  out[outOffset + 7] = fy;

  out[outOffset + 8] = f * rz;
  out[outOffset + 9] = f * uz;
  out[outOffset + 10] = -a * fz;
  out[outOffset + 11] = fz;

  out[outOffset + 12] = f * tx;
  out[outOffset + 13] = f * ty;
  out[outOffset + 14] = a * tz + b;
  out[outOffset + 15] = -tz;
}

export function buildPointLightFaceViewProjection(
  pos: readonly [number, number, number],
  face: number,
  near: number,
  far: number,
  out: Float32Array,
  outOffset = 0
): void {
  const basis = LOCAL_VSM_CUBE_FACE_BASIS[face];
  if (!basis) {
    throw new RangeError(`Invalid cube face index ${face}`);
  }
  buildLocalVsmViewProjection(pos, basis[0], basis[1], Math.PI * 0.5, near, far, out, outOffset);
}

export function buildSpotLightViewProjection(
  pos: readonly [number, number, number],
  forward: readonly [number, number, number],
  outerHalfAngleRad: number,
  near: number,
  far: number,
  out: Float32Array,
  outOffset = 0
): void {
  const fovY = Math.min(Math.PI * 0.96, Math.max(0.08, outerHalfAngleRad * 2.0));
  buildLocalVsmViewProjection(pos, forward, [0, 1, 0], fovY, near, far, out, outOffset);
}

/** Shared WGSL ABI types, mip indexing, and descriptor codec for Local Light VSM. */
export const LOCAL_VSM_ABI_WGSL = /* wgsl */ `
const LOCAL_VSM_MAX_LIGHTS: u32 = ${LOCAL_VSM_MAX_LIGHTS}u;
const LOCAL_VSM_MAX_FACES: u32 = ${LOCAL_VSM_MAX_FACES}u;
const LOCAL_VSM_VIRTUAL_PAGES_PER_AXIS: u32 = ${LOCAL_VSM_VIRTUAL_PAGES_PER_AXIS}u;
const LOCAL_VSM_MIP_COUNT: u32 = ${LOCAL_VSM_MIP_COUNT}u;
const LOCAL_VSM_PAGE_SIZE: u32 = ${LOCAL_VSM_PAGE_SIZE}u;
const LOCAL_VSM_BORDER: u32 = ${LOCAL_VSM_BORDER}u;
const LOCAL_VSM_SLOT_STRIDE: u32 = ${LOCAL_VSM_SLOT_STRIDE}u;
const LOCAL_VSM_VIRTUAL_RESOLUTION: f32 = ${LOCAL_VSM_VIRTUAL_RESOLUTION}.0;
const LOCAL_VSM_FACE_STRIDE: u32 = ${LOCAL_VSM_FACE_STRIDE}u;
const LOCAL_VSM_FACE_BITSET_WORDS: u32 = ${LOCAL_VSM_FACE_BITSET_WORDS}u;
const LOCAL_VSM_ENTRIES_PER_FACE: u32 = ${LOCAL_VSM_ENTRIES_PER_FACE}u;
const LOCAL_VSM_LIGHT_HEADER_WORDS: u32 = ${LOCAL_VSM_LIGHT_HEADER_WORDS}u;
const LOCAL_VSM_FACE_PROJ_WORDS: u32 = ${LOCAL_VSM_FACE_PROJ_WORDS}u;
const LOCAL_VSM_DESC_MISSING: u32 = ${LOCAL_VSM_DESCRIPTOR_STATUS.missing}u;
const LOCAL_VSM_DESC_VALID: u32 = ${LOCAL_VSM_DESCRIPTOR_STATUS.valid}u;
const LOCAL_VSM_DESC_EMPTY: u32 = ${LOCAL_VSM_DESCRIPTOR_STATUS.empty}u;
const LOCAL_VSM_FLAG_ALLOCATED: u32 = ${LOCAL_VSM_PAGE_FLAGS.allocated}u;
const LOCAL_VSM_FLAG_VALID: u32 = ${LOCAL_VSM_PAGE_FLAGS.valid}u;
const LOCAL_VSM_FLAG_DIRTY: u32 = ${LOCAL_VSM_PAGE_FLAGS.dirty}u;
const LOCAL_VSM_FLAG_DYNAMIC_ONLY: u32 = ${LOCAL_VSM_PAGE_FLAGS.dynamicOnly}u;
const LOCAL_VSM_FLAG_STATIC_CACHED: u32 = ${LOCAL_VSM_PAGE_FLAGS.staticCached}u;
const LOCAL_VSM_FLAG_COMPOSITE_SLOT: u32 = ${LOCAL_VSM_PAGE_FLAGS.compositeSlot}u;
const LOCAL_VSM_LIGHT_TYPE_POINT: u32 = ${LOCAL_VSM_LIGHT_TYPE.point}u;
const LOCAL_VSM_LIGHT_TYPE_SPOT: u32 = ${LOCAL_VSM_LIGHT_TYPE.spot}u;
const LOCAL_VSM_WORK_UNIFIED: u32 = ${LOCAL_VSM_WORK_UNIFIED}u;
const LOCAL_VSM_WORK_COST_UNIFIED: u32 = ${LOCAL_VSM_WORK_COST_UNIFIED}u;

struct LocalVsmLightHeader {
  info: vec4u,   // first_face, face_count, filter_mode, type_and_flags (bits 0..7 reserved, type bits 8..15)
  params: vec4f, // near_plane, far_plane, light_radius, normal_bias
}

struct LocalVsmFaceProjection {
  light_view_proj: mat4x4f,
  light_pos_and_range: vec4f,
  face_info: vec4u, // light_index, face_in_light, transform_gen, static_version
}

struct LocalVsmPageEntry {
  slot_and_flags: u32,     // bits 0..15: local_slot_index, bits 16..23: flags, bits 24..31: mip
  gen_and_version: u32,    // transform_gen ^ static_version
}

struct LocalVsmMetaEntry {
  virtual_entry: u32,
  face_and_mip: u32,       // bits 0..15: face, bits 16..19: mip, bits 20..25: pageX, bits 26..31: pageY
  last_visited: u32,
  flags: u32,
  transform_gen: u32,
  static_version: u32,
  reserved0: u32,
  reserved1: u32,
}

struct LocalVsmDirtyWork {
  face: u32,
  mip: u32,
  page_xy: u32,      // pageX | (pageY << 16)
  slot_xy: u32,      // atlasSlotX | (atlasSlotY << 16)
  local_slot: u32,
  virtual_entry: u32,
  flags: u32,
  transform_gen: u32,
}

struct LocalVsmDrawItem {
  meshlet_index: u32,
  dirty_page_index: u32,
}

fn local_vsm_mip_offset(mip: u32) -> u32 {
  switch mip {
    case 0u: { return 0u; }
    case 1u: { return 1024u; }
    case 2u: { return 1280u; }
    case 3u: { return 1344u; }
    default: { return 1360u; }
  }
}

fn local_vsm_mip_axis(mip: u32) -> u32 {
  return LOCAL_VSM_VIRTUAL_PAGES_PER_AXIS >> min(mip, LOCAL_VSM_MIP_COUNT - 1u);
}

fn local_vsm_entry_index(face: u32, mip: u32, page_xy: vec2u) -> u32 {
  let axis = local_vsm_mip_axis(mip);
  return face * LOCAL_VSM_FACE_STRIDE + local_vsm_mip_offset(mip) + page_xy.y * axis + page_xy.x;
}

fn local_vsm_pack_descriptor(slot_x: u32, slot_y: u32, mip: u32, status: u32) -> u32 {
  return (slot_x & 0x3ffu) | ((slot_y & 0x3ffu) << 10u) | ((mip & 0xfu) << 20u) | ((status & 0xfu) << 24u);
}

fn local_vsm_select_cube_face(dir_from_light: vec3f) -> u32 {
  let a = abs(dir_from_light);
  if (a.x >= a.y && a.x >= a.z) {
    return select(1u, 0u, dir_from_light.x >= 0.0);
  }
  if (a.y >= a.x && a.y >= a.z) {
    return select(3u, 2u, dir_from_light.y >= 0.0);
  }
  return select(5u, 4u, dir_from_light.z >= 0.0);
}
`;
