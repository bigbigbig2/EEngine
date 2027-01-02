/**
 * Native WebGPU Core-8 compliant GPU World Data ABI (Stage 2 / S1).
 *
 * All world facts (instances, OpenPBR 1.1 materials, lights, and single unified
 * geometry/BVH arena) are packed from publication time into <= 4 read-only
 * storage buffers per shader stage, leaving >= 4 storage slots available for
 * per-pass queues, rays, or outputs without ever duplicating scene metadata
 * (eliminating the legacy 131 MiB 2x CoreMeta copyBufferToBuffer mirror).
 */

export const CORE8_WORLD_ABI_VERSION = 1;
export const CORE8_MAX_STORAGE_BUFFERS_PER_STAGE = 8;

/** Fixed per-record byte strides (16-byte aligned for WGSL storage structs). */
export const WORLD_INSTANCE_STRIDE_BYTES = 128;
export const WORLD_INSTANCE_STRIDE_WORDS = WORLD_INSTANCE_STRIDE_BYTES / 4;

export const WORLD_MATERIAL_STRIDE_BYTES = 144;
export const WORLD_MATERIAL_STRIDE_WORDS = WORLD_MATERIAL_STRIDE_BYTES / 4;

export const WORLD_LIGHT_STRIDE_BYTES = 80;
export const WORLD_LIGHT_STRIDE_WORDS = WORLD_LIGHT_STRIDE_BYTES / 4;

export const WORLD_HEADER_BYTES = 64;

/** Single unified geometry arena header word offsets (32 words = 128 bytes). */
export const WORLD_GEOMETRY_ARENA_HEADER_WORDS = 32;
export const WORLD_GEOMETRY_ARENA_HEADER_BYTES = WORLD_GEOMETRY_ARENA_HEADER_WORDS * 4;

/** Compact flat BVH-2 node (32 bytes = 8 words) & triangle (48 bytes = 12 words) in world_geometry_arena. */
export const WORLD_BVH_NODE_WORDS = 8;
export const WORLD_BVH_NODE_BYTES = WORLD_BVH_NODE_WORDS * 4;
export const WORLD_TRIANGLE_WORDS = 16;
export const WORLD_TRIANGLE_BYTES = WORLD_TRIANGLE_WORDS * 4;

export const WORLD_INSTANCE_FLAGS = Object.freeze({
  Active: 1 << 0,
  CastsShadow: 1 << 1,
  ReceivesShadow: 1 << 2,
  AlphaTested: 1 << 3,
  DoubleSided: 1 << 4,
  Transparent: 1 << 5,
  Unlit: 1 << 6,
  Deformed: 1 << 7,
  WindAnimated: 1 << 8,
  GroundCover: 1 << 9,
  Impostor: 1 << 10,
  MirrorHandedness: 1 << 11,
  MotionValid: 1 << 12
} as const);

export const WORLD_MATERIAL_FLAGS = Object.freeze({
  AlphaMasked: 1 << 0,
  AlphaBlended: 1 << 1,
  DoubleSided: 1 << 2,
  Unlit: 1 << 3,
  HasClearcoat: 1 << 4,
  HasTransmission: 1 << 5,
  HasSubsurface: 1 << 6,
  HasThinFilm: 1 << 7,
  HasSheen: 1 << 8,
  HasAnisotropy: 1 << 9,
  HasEmissive: 1 << 10,
  HasOpacityMicromap: 1 << 11
} as const);

export const WORLD_LIGHT_TYPE = Object.freeze({
  Directional: 0,
  Point: 1,
  Spot: 2,
  RectArea: 3
} as const);

export const WORLD_LIGHT_FLAGS = Object.freeze({
  Enabled: 1 << 0,
  CastsShadow: 1 << 1,
  TwoSidedArea: 1 << 2
} as const);

/** Three-state physical transport contract shared across all Layer-2/3 consumers. */
export const TRANSPORT_STATUS = Object.freeze({
  Resolved: 0,
  Transparent: 1,
  Unresolved: 2
} as const);

/** Fail-fast assertion guaranteeing every pass respects the WebGPU Core-8 storage limit. */
export function assertCore8StorageBudget(
  passLabel: string,
  storageBufferCount: number,
  deviceLimit = CORE8_MAX_STORAGE_BUFFERS_PER_STAGE
): void {
  const effectiveCap = Math.min(CORE8_MAX_STORAGE_BUFFERS_PER_STAGE, deviceLimit);
  if (!Number.isInteger(storageBufferCount) || storageBufferCount < 0) {
    throw new RangeError(`${passLabel}: invalid storageBufferCount ${String(storageBufferCount)}`);
  }
  if (storageBufferCount > effectiveCap) {
    throw new RangeError(
      `${passLabel}: requests ${storageBufferCount} storage buffers, exceeding Core-8 contract (${effectiveCap})`
    );
  }
}

export interface WorldInstanceRecordInput {
  readonly currentMatrix: ArrayLike<number>;
  readonly previousMatrix: ArrayLike<number>;
  readonly worldBoundsSphere: readonly [number, number, number, number];
  readonly geometryIndex: number;
  readonly materialSlot: number;
  readonly flags: number;
  readonly stableEntityId: number;
  readonly deformationVertexOffset?: number;
}

/** Packs one 128-byte `WorldInstanceRecord` at `byteOffset` in `view`. */
export function packWorldInstanceRecord(
  view: DataView,
  byteOffset: number,
  input: WorldInstanceRecordInput
): void {
  const c = input.currentMatrix;
  const p = input.previousMatrix;
  // Store 3x4 row-major affine slices (each vec4f is one row: m00, m01, m02, tx)
  // from column-major 4x4 input so GPU transform is 3 dot products.
  view.setFloat32(byteOffset + 0, c[0] ?? 1, true);
  view.setFloat32(byteOffset + 4, c[4] ?? 0, true);
  view.setFloat32(byteOffset + 8, c[8] ?? 0, true);
  view.setFloat32(byteOffset + 12, c[12] ?? 0, true);

  view.setFloat32(byteOffset + 16, c[1] ?? 0, true);
  view.setFloat32(byteOffset + 20, c[5] ?? 1, true);
  view.setFloat32(byteOffset + 24, c[9] ?? 0, true);
  view.setFloat32(byteOffset + 28, c[13] ?? 0, true);

  view.setFloat32(byteOffset + 32, c[2] ?? 0, true);
  view.setFloat32(byteOffset + 36, c[6] ?? 0, true);
  view.setFloat32(byteOffset + 40, c[10] ?? 1, true);
  view.setFloat32(byteOffset + 44, c[14] ?? 0, true);

  view.setFloat32(byteOffset + 48, p[0] ?? 1, true);
  view.setFloat32(byteOffset + 52, p[4] ?? 0, true);
  view.setFloat32(byteOffset + 56, p[8] ?? 0, true);
  view.setFloat32(byteOffset + 60, p[12] ?? 0, true);

  view.setFloat32(byteOffset + 64, p[1] ?? 0, true);
  view.setFloat32(byteOffset + 68, p[5] ?? 1, true);
  view.setFloat32(byteOffset + 72, p[9] ?? 0, true);
  view.setFloat32(byteOffset + 76, p[13] ?? 0, true);

  view.setFloat32(byteOffset + 80, p[2] ?? 0, true);
  view.setFloat32(byteOffset + 84, p[6] ?? 0, true);
  view.setFloat32(byteOffset + 88, p[10] ?? 1, true);
  view.setFloat32(byteOffset + 92, p[14] ?? 0, true);

  view.setFloat32(byteOffset + 96, input.worldBoundsSphere[0], true);
  view.setFloat32(byteOffset + 100, input.worldBoundsSphere[1], true);
  view.setFloat32(byteOffset + 104, input.worldBoundsSphere[2], true);
  view.setFloat32(byteOffset + 108, input.worldBoundsSphere[3], true);

  view.setUint32(byteOffset + 112, input.geometryIndex >>> 0, true);
  view.setUint32(byteOffset + 116, input.materialSlot >>> 0, true);
  view.setUint32(byteOffset + 120, input.flags >>> 0, true);
  view.setUint32(byteOffset + 124, input.stableEntityId >>> 0, true);
}

export interface WorldMaterialRecordInput {
  readonly baseColor: readonly [number, number, number];
  readonly opacity: number;
  readonly metallic: number;
  readonly roughness: number;
  readonly ior: number;
  readonly specularWeight: number;
  readonly specularColor: readonly [number, number, number];
  readonly alphaCutoff: number;
  readonly coatWeight: number;
  readonly coatRoughness: number;
  readonly coatIor: number;
  readonly coatTint: readonly [number, number, number];
  readonly transmissionWeight: number;
  readonly transmissionDepth: number;
  readonly transmissionColor: readonly [number, number, number];
  readonly subsurfaceWeight: number;
  readonly subsurfaceRadius: number;
  readonly subsurfaceColor: readonly [number, number, number];
  readonly thinFilmWeight: number;
  readonly thinFilmThicknessNm: number;
  readonly thinFilmIor: number;
  readonly sheenWeight: number;
  readonly sheenRoughness: number;
  readonly sheenColor: readonly [number, number, number];
  readonly emissive: readonly [number, number, number];
  readonly anisotropy: number;
  readonly flags: number;
}

/** Packs one 144-byte explicit OpenPBR 1.1 `WorldMaterialRecord` (zero F0 heuristic loss). */
export function packWorldMaterialRecord(
  view: DataView,
  byteOffset: number,
  m: WorldMaterialRecordInput
): void {
  // vec4f 0: base_color.rgb, opacity
  view.setFloat32(byteOffset + 0, m.baseColor[0], true);
  view.setFloat32(byteOffset + 4, m.baseColor[1], true);
  view.setFloat32(byteOffset + 8, m.baseColor[2], true);
  view.setFloat32(byteOffset + 12, m.opacity, true);

  // vec4f 1: metallic, roughness, ior, specular_weight
  view.setFloat32(byteOffset + 16, m.metallic, true);
  view.setFloat32(byteOffset + 20, m.roughness, true);
  view.setFloat32(byteOffset + 24, m.ior, true);
  view.setFloat32(byteOffset + 28, m.specularWeight, true);

  // vec4f 2: specular_color.rgb, alpha_cutoff
  view.setFloat32(byteOffset + 32, m.specularColor[0], true);
  view.setFloat32(byteOffset + 36, m.specularColor[1], true);
  view.setFloat32(byteOffset + 40, m.specularColor[2], true);
  view.setFloat32(byteOffset + 44, m.alphaCutoff, true);

  // vec4f 3: coat_tint.rgb, coat_weight
  view.setFloat32(byteOffset + 48, m.coatTint[0], true);
  view.setFloat32(byteOffset + 52, m.coatTint[1], true);
  view.setFloat32(byteOffset + 56, m.coatTint[2], true);
  view.setFloat32(byteOffset + 60, m.coatWeight, true);

  // vec4f 4: coat_roughness, coat_ior, transmission_weight, transmission_depth
  view.setFloat32(byteOffset + 64, m.coatRoughness, true);
  view.setFloat32(byteOffset + 68, m.coatIor, true);
  view.setFloat32(byteOffset + 72, m.transmissionWeight, true);
  view.setFloat32(byteOffset + 76, m.transmissionDepth, true);

  // vec4f 5: transmission_color.rgb, subsurface_weight
  view.setFloat32(byteOffset + 80, m.transmissionColor[0], true);
  view.setFloat32(byteOffset + 84, m.transmissionColor[1], true);
  view.setFloat32(byteOffset + 88, m.transmissionColor[2], true);
  view.setFloat32(byteOffset + 92, m.subsurfaceWeight, true);

  // vec4f 6: subsurface_color.rgb, subsurface_radius
  view.setFloat32(byteOffset + 96, m.subsurfaceColor[0], true);
  view.setFloat32(byteOffset + 100, m.subsurfaceColor[1], true);
  view.setFloat32(byteOffset + 104, m.subsurfaceColor[2], true);
  view.setFloat32(byteOffset + 108, m.subsurfaceRadius, true);

  // vec4f 7: sheen_color.rgb, sheen_weight
  view.setFloat32(byteOffset + 112, m.sheenColor[0], true);
  view.setFloat32(byteOffset + 116, m.sheenColor[1], true);
  view.setFloat32(byteOffset + 120, m.sheenColor[2], true);
  view.setFloat32(byteOffset + 124, m.sheenWeight, true);

  // vec4f 8: emissive.rgb, packedAux (flags in low 16 bits, thinFilm/sheenRough/aniso packed or auxiliary)
  view.setFloat32(byteOffset + 128, m.emissive[0], true);
  view.setFloat32(byteOffset + 132, m.emissive[1], true);
  view.setFloat32(byteOffset + 136, m.emissive[2], true);
  const tfEnc = Math.min(255, Math.max(0, Math.round(m.thinFilmWeight * 255)));
  const srEnc = Math.min(255, Math.max(0, Math.round(m.sheenRoughness * 255)));
  const packedMeta = ((m.flags & 0xffff) | (tfEnc << 16) | (srEnc << 24)) >>> 0;
  view.setUint32(byteOffset + 140, packedMeta, true);
}

export interface WorldLightRecordInput {
  readonly type: number;
  readonly flags: number;
  readonly shadowTileIndex: number;
  readonly positionOrDirection: readonly [number, number, number];
  readonly range: number;
  readonly radiance: readonly [number, number, number];
  readonly radiusOrCosOuter: number;
  readonly directionOrAxisU: readonly [number, number, number];
  readonly cosInnerOrHalfWidth: number;
  readonly axisV: readonly [number, number, number];
  readonly halfHeight: number;
}

/** Packs one 80-byte unified `WorldLightRecord` (Directional, Point, Spot, RectArea). */
export function packWorldLightRecord(
  view: DataView,
  byteOffset: number,
  light: WorldLightRecordInput
): void {
  view.setFloat32(byteOffset + 0, light.positionOrDirection[0], true);
  view.setFloat32(byteOffset + 4, light.positionOrDirection[1], true);
  view.setFloat32(byteOffset + 8, light.positionOrDirection[2], true);
  view.setFloat32(byteOffset + 12, light.range, true);

  view.setFloat32(byteOffset + 16, light.radiance[0], true);
  view.setFloat32(byteOffset + 20, light.radiance[1], true);
  view.setFloat32(byteOffset + 24, light.radiance[2], true);
  view.setFloat32(byteOffset + 28, light.radiusOrCosOuter, true);

  view.setFloat32(byteOffset + 32, light.directionOrAxisU[0], true);
  view.setFloat32(byteOffset + 36, light.directionOrAxisU[1], true);
  view.setFloat32(byteOffset + 40, light.directionOrAxisU[2], true);
  view.setFloat32(byteOffset + 44, light.cosInnerOrHalfWidth, true);

  view.setFloat32(byteOffset + 48, light.axisV[0], true);
  view.setFloat32(byteOffset + 52, light.axisV[1], true);
  view.setFloat32(byteOffset + 56, light.axisV[2], true);
  view.setFloat32(byteOffset + 60, light.halfHeight, true);

  view.setUint32(byteOffset + 64, light.type >>> 0, true);
  view.setUint32(byteOffset + 68, light.flags >>> 0, true);
  view.setUint32(byteOffset + 72, light.shadowTileIndex >>> 0, true);
  view.setUint32(byteOffset + 76, 0, true);
}

/** Shared WGSL declarations for the Core-8 World Data ABI. */
export const CORE8_WORLD_ABI_WGSL = /* wgsl */ `
const TRANSPORT_STATUS_RESOLVED: u32 = ${TRANSPORT_STATUS.Resolved}u;
const TRANSPORT_STATUS_TRANSPARENT: u32 = ${TRANSPORT_STATUS.Transparent}u;
const TRANSPORT_STATUS_UNRESOLVED: u32 = ${TRANSPORT_STATUS.Unresolved}u;

const WORLD_INSTANCE_FLAG_ACTIVE: u32 = ${WORLD_INSTANCE_FLAGS.Active}u;
const WORLD_INSTANCE_FLAG_CASTS_SHADOW: u32 = ${WORLD_INSTANCE_FLAGS.CastsShadow}u;
const WORLD_INSTANCE_FLAG_ALPHA_TESTED: u32 = ${WORLD_INSTANCE_FLAGS.AlphaTested}u;
const WORLD_INSTANCE_FLAG_DOUBLE_SIDED: u32 = ${WORLD_INSTANCE_FLAGS.DoubleSided}u;
const WORLD_INSTANCE_FLAG_TRANSPARENT: u32 = ${WORLD_INSTANCE_FLAGS.Transparent}u;
const WORLD_INSTANCE_FLAG_DEFORMED: u32 = ${WORLD_INSTANCE_FLAGS.Deformed}u;
const WORLD_INSTANCE_FLAG_MIRROR_HANDEDNESS: u32 = ${WORLD_INSTANCE_FLAGS.MirrorHandedness}u;

const WORLD_MATERIAL_FLAG_ALPHA_MASKED: u32 = ${WORLD_MATERIAL_FLAGS.AlphaMasked}u;
const WORLD_MATERIAL_FLAG_ALPHA_BLENDED: u32 = ${WORLD_MATERIAL_FLAGS.AlphaBlended}u;
const WORLD_MATERIAL_FLAG_DOUBLE_SIDED: u32 = ${WORLD_MATERIAL_FLAGS.DoubleSided}u;
const WORLD_MATERIAL_FLAG_UNLIT: u32 = ${WORLD_MATERIAL_FLAGS.Unlit}u;
const WORLD_MATERIAL_FLAG_HAS_CLEARCOAT: u32 = ${WORLD_MATERIAL_FLAGS.HasClearcoat}u;
const WORLD_MATERIAL_FLAG_HAS_TRANSMISSION: u32 = ${WORLD_MATERIAL_FLAGS.HasTransmission}u;

const WORLD_LIGHT_TYPE_DIRECTIONAL: u32 = ${WORLD_LIGHT_TYPE.Directional}u;
const WORLD_LIGHT_TYPE_POINT: u32 = ${WORLD_LIGHT_TYPE.Point}u;
const WORLD_LIGHT_TYPE_SPOT: u32 = ${WORLD_LIGHT_TYPE.Spot}u;
const WORLD_LIGHT_TYPE_RECT_AREA: u32 = ${WORLD_LIGHT_TYPE.RectArea}u;

const WORLD_LIGHT_FLAG_ENABLED: u32 = ${WORLD_LIGHT_FLAGS.Enabled}u;
const WORLD_LIGHT_FLAG_CASTS_SHADOW: u32 = ${WORLD_LIGHT_FLAGS.CastsShadow}u;

struct WorldHeader {
  instance_count: u32,
  material_count: u32,
  light_count: u32,
  publication_epoch: u32,
  bvh_root_node: u32,
  bvh_node_count: u32,
  triangle_count: u32,
  arena_flags: u32,
  domain_min: vec4f,
  domain_max: vec4f,
}

struct WorldInstanceRecord {
  curr_row0: vec4f,
  curr_row1: vec4f,
  curr_row2: vec4f,
  prev_row0: vec4f,
  prev_row1: vec4f,
  prev_row2: vec4f,
  world_bounds_sphere: vec4f,
  ids_and_flags: vec4u,
}

struct WorldMaterialRecord {
  base_color_opacity: vec4f,
  metal_rough_ior_spec: vec4f,
  spec_color_cutoff: vec4f,
  coat_tint_weight: vec4f,
  coat_rough_ior_trans: vec4f,
  trans_color_sss_weight: vec4f,
  sss_color_radius: vec4f,
  sheen_color_weight: vec4f,
  emissive_packed: vec4f,
}

struct WorldLightRecord {
  pos_or_dir_range: vec4f,
  radiance_aux: vec4f,
  dir_or_axis_u_aux: vec4f,
  axis_v_half_height: vec4f,
  type_flags_shadow: vec4u,
}

fn world_instance_transform_point(inst: WorldInstanceRecord, p: vec3f) -> vec3f {
  let hp = vec4f(p, 1.0);
  return vec3f(dot(inst.curr_row0, hp), dot(inst.curr_row1, hp), dot(inst.curr_row2, hp));
}

fn world_instance_transform_prev_point(inst: WorldInstanceRecord, p: vec3f) -> vec3f {
  let hp = vec4f(p, 1.0);
  return vec3f(dot(inst.prev_row0, hp), dot(inst.prev_row1, hp), dot(inst.prev_row2, hp));
}

fn world_instance_transform_vector(inst: WorldInstanceRecord, v: vec3f) -> vec3f {
  return vec3f(
    dot(inst.curr_row0.xyz, v),
    dot(inst.curr_row1.xyz, v),
    dot(inst.curr_row2.xyz, v)
  );
}

fn world_material_flags(mat: WorldMaterialRecord) -> u32 {
  return bitcast<u32>(mat.emissive_packed.w) & 0xffffu;
}

fn world_material_thin_film_weight(mat: WorldMaterialRecord) -> f32 {
  return f32((bitcast<u32>(mat.emissive_packed.w) >> 16u) & 0xffu) * (1.0 / 255.0);
}

fn world_material_sheen_roughness(mat: WorldMaterialRecord) -> f32 {
  return f32((bitcast<u32>(mat.emissive_packed.w) >> 24u) & 0xffu) * (1.0 / 255.0);
}
`;
