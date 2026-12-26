import { mat4 } from "gl-matrix";
import { INSTANCE_CASTS_SHADOW, INSTANCE_RECEIVES_SHADOW } from "../core/InstanceShadowSemantics.js";
import { GPU_SHADING_BIN_COUNT } from "./GpuShadingProgramAbi.js";

export const GPU_INSTANCE_ABI_VERSION = 10;
export const GPU_INSTANCE_STATIC_RECORD_STRIDE = 64;
export const GPU_INSTANCE_DYNAMIC_RECORD_STRIDE = 112;
export const GPU_INSTANCE_RECORD_STRIDE =
  GPU_INSTANCE_STATIC_RECORD_STRIDE + GPU_INSTANCE_DYNAMIC_RECORD_STRIDE;
export const GPU_INSTANCE_FALLBACK_RECORD_INDEX = 0;
/** GpuScene owns this immutable lineage beside physical instance records. */
export const GPU_INSTANCE_IDENTITY_STRIDE = 16;
export const GPU_INSTANCE_MOTION_RELATIVE_DETERMINANT_EPSILON = 1e-8;
/** ADR-0013 compile-time ShadingBinId copied unchanged into MeshletWork. */
export const GPU_INSTANCE_SHADING_BIN_SHIFT = 8;
export const GPU_INSTANCE_SHADING_BIN_MASK = (GPU_SHADING_BIN_COUNT - 1) << GPU_INSTANCE_SHADING_BIN_SHIFT;

export const GPU_INSTANCE_FLAGS = Object.freeze({
  Active: 1 << 0,
  CastsShadow: INSTANCE_CASTS_SHADOW,
  ReceivesShadow: INSTANCE_RECEIVES_SHADOW,
  AlphaTested: 1 << 3,
  DoubleSided: 1 << 4,
  /** Velocity must output zero because current-to-previous motion is not invertible. */
  MotionInvalid: 1 << 5,
  /** BLEND material routed to a bounded transparent SecondaryRasterWork queue. */
  Transparent: 1 << 6,
  /** geometry_record_index addresses GeometryProductAssetReferenceV1, not GpuGeometryRecord. */
  VirtualGeometry: 1 << 7,
  /** Material uses an unlit shading profile and never consumes directional lighting. */
  Unlit: 1 << 12,
  /** Instance vertices participate in the global dual-frame wind field. */
  WindAnimated: 1 << 13,
  /** Authored row exists; its geometry reference is not currently admitted. */
  GeometryPending: 1 << 14,
  /** Reserved for M2 macro-tree distant octahedral impostor routing. */
  HasImpostor: 1 << 15,
  /** Multi-primitive tree follower: exits VG on the same union sphere as its master without emitting a duplicate billboard. */
  ImpostorProxyFollower: 1 << 16,
  /** Opts out of W7 dynamic surface wetness, puddles, and snow accumulation in NativeSurface. */
  NoSurfaceWeather: 1 << 17,
  /** Derived per-frame flag: det(M_3x3) < 0 (reflection/mirrored winding & handedness). */
  MirrorHandedness: 1 << 18,
  /** Derived per-frame flag: M_3x3 has non-uniform scale or shear (requires cofactor normal matrix). */
  NonUniformScale: 1 << 19,
  /** Derived per-frame flag: previous_from_current_affine != identity (dynamic motion). */
  MotionNonIdentity: 1 << 20,
  /** Derived per-frame flag: rigid-body or skinned moving shadow caster routed to VSM dynamic layer. */
  DynamicShadowCaster: 1 << 21,
  /** Diagnostic/authoring flag: force this HasImpostor instance onto the octahedral impostor path at any distance. */
  ForceImpostor: 1 << 22,
  /** Diagnostic/authoring flag: lock this HasImpostor instance to full 3D VG geometry and suppress impostor routing. */
  DisableImpostorSwitch: 1 << 23,
  /** Transparent instance that does NOT block local-light VSM shadows (alpha blend, thin sheet, or partial transmission < 0.95). */
  NonBlockingTransparentShadow: 1 << 24,
  /** Exact authenticated authored-source placement, only on original unmoved product row. */
  AuthoredEmitterPlacement: 1 << 25,
  /** Qualified authored source uses actual local 3D position in its world material graph. */
  AuthoredSourceObjectPosition:1<<26,
  /** Qualified independent source closure requires actual hit footprint context. */
  AuthoredSourceHeight:1<<27
} as const);

/** Bits replaced by an InstanceMaterialPatch; every other instance bit persists. */
export const GPU_INSTANCE_MATERIAL_CLASSIFICATION_MASK =
  GPU_INSTANCE_FLAGS.AlphaTested |
  GPU_INSTANCE_FLAGS.DoubleSided |
  GPU_INSTANCE_FLAGS.Transparent |
  GPU_INSTANCE_FLAGS.Unlit |
  GPU_INSTANCE_FLAGS.WindAnimated |
  GPU_INSTANCE_FLAGS.NoSurfaceWeather |
  GPU_INSTANCE_FLAGS.NonBlockingTransparentShadow |
  GPU_INSTANCE_FLAGS.AuthoredSourceObjectPosition |
  GPU_INSTANCE_FLAGS.AuthoredSourceHeight |
  GPU_INSTANCE_SHADING_BIN_MASK;

/** Bits replaced by an InstanceVisibilityPatch; material routing remains intact. */
export const GPU_INSTANCE_VISIBILITY_FLAGS_MASK =
  GPU_INSTANCE_FLAGS.Active |
  GPU_INSTANCE_FLAGS.CastsShadow |
  GPU_INSTANCE_FLAGS.ReceivesShadow |
  GPU_INSTANCE_FLAGS.GeometryPending |
  GPU_INSTANCE_FLAGS.HasImpostor |
  GPU_INSTANCE_FLAGS.ImpostorProxyFollower |
  GPU_INSTANCE_FLAGS.ForceImpostor |
  GPU_INSTANCE_FLAGS.DisableImpostorSwitch |
  GPU_INSTANCE_FLAGS.AuthoredEmitterPlacement;

export const GPU_INSTANCE_RECORD_OFFSETS = Object.freeze({
  geometry_record_index: 0,
  material_handle: 4,
  flags: 8,
  debug_id: 12,
  bounds_sphere: 16,
  bounds_min: 32,
  /** Reserved bounds_min.w lane, published as the expected geometry/Product generation. */
  geometry_generation: 44,
  bounds_max: 48,
  /** Reserved bounds_max.w lane, published as pack2x16float(windStrength, windFlutter) with bit 15 = vertexColorWeights. */
  wind_params: 60,
  current_affine: 64,
  previous_from_current_affine: 112,
  dynamic_revision: 160,
  motion_flags: 164,
  /** Explicit ProductTableSlot for virtual-geometry instance identity. */
  product_table_slot: 168,
  instance_lifetime_generation: 172
} as const);

export const GPU_INSTANCE_RECORD_SCHEMA = Object.freeze({
  abiVersion: GPU_INSTANCE_ABI_VERSION,
  stride: GPU_INSTANCE_RECORD_STRIDE,
  staticStride: GPU_INSTANCE_STATIC_RECORD_STRIDE,
  dynamicStride: GPU_INSTANCE_DYNAMIC_RECORD_STRIDE,
  offsets: GPU_INSTANCE_RECORD_OFFSETS
} as const);

export interface GpuInstanceRecordCpu {
  readonly geometryRecordIndex: number;
  readonly geometryGeneration: number;
  /** ProductTableSlot for a virtual-geometry asset reference; zero for ordinary geometry. */
  readonly productTableSlot?: number;
  /** Physical-slot lifetime generation, changed before a retired slot is reused. */
  readonly instanceLifetimeGeneration?: number;
  readonly materialHandle: number;
  readonly flags: number;
  readonly debugId: number;
  /** All three bounds fields are object-space, before currentObjectToWorld. */
  readonly boundsSphere: ArrayLike<number>;
  readonly boundsMin: ArrayLike<number>;
  readonly boundsMax: ArrayLike<number>;
  /** Packed pack2x16float(windStrength, windFlutter) stored in bounds_max.w (bit 15 = vertexColorWeights). */
  readonly windParams?: number;
  readonly currentObjectToWorld: ArrayLike<number>;
  /** Previous-frame object-to-world; the packer converts it to previous_from_current. */
  readonly previousObjectToWorld: ArrayLike<number>;
  /** Revision of the current Product/skin/morph deformation output. */
  readonly dynamicRevision?: number;
  /** Whether a previous deformation sample is available for motion vectors. */
  readonly deformationMotionValid?: boolean;
}

export interface GpuInstanceMotionScratch {
  readonly current: Float32Array;
  readonly previous: Float32Array;
  readonly inverseCurrent: Float32Array;
  readonly previousFromCurrent: Float32Array;
}

export const GPU_INSTANCE_RECORD_WGSL = /* wgsl */ `
struct EEngineInstanceRecord {
  geometry_record_index: u32,
  material_handle: u32,
  flags: u32,
  debug_id: u32,
  bounds_sphere: vec4f,
  bounds_min: vec4f,
  bounds_max: vec4f,
  current_affine_0: vec4f,
  current_affine_1: vec4f,
  current_affine_2: vec4f,
  previous_from_current_affine_0: vec4f,
  previous_from_current_affine_1: vec4f,
  previous_from_current_affine_2: vec4f,
  dynamic_revision: u32,
  motion_flags: u32,
  product_table_slot: u32,
  instance_lifetime_generation: u32,
}

fn eengine_instance_current_object_to_world(instance: EEngineInstanceRecord) -> mat4x4f {
  return mat4x4f(
    vec4f(instance.current_affine_0.xyz, 0.0),
    vec4f(instance.current_affine_1.xyz, 0.0),
    vec4f(instance.current_affine_2.xyz, 0.0),
    vec4f(instance.current_affine_0.w, instance.current_affine_1.w, instance.current_affine_2.w, 1.0)
  );
}

fn eengine_instance_previous_from_current(instance: EEngineInstanceRecord) -> mat4x4f {
  return mat4x4f(
    vec4f(instance.previous_from_current_affine_0.xyz, 0.0),
    vec4f(instance.previous_from_current_affine_1.xyz, 0.0),
    vec4f(instance.previous_from_current_affine_2.xyz, 0.0),
    vec4f(
      instance.previous_from_current_affine_0.w,
      instance.previous_from_current_affine_1.w,
      instance.previous_from_current_affine_2.w,
      1.0
    )
  );
}

fn eengine_instance_active(instance: EEngineInstanceRecord) -> bool {
  return (instance.flags & ${GPU_INSTANCE_FLAGS.Active | GPU_INSTANCE_FLAGS.GeometryPending}u) == ${GPU_INSTANCE_FLAGS.Active}u;
}

fn eengine_instance_motion_valid(instance: EEngineInstanceRecord) -> bool {
  return (instance.motion_flags & ${GPU_INSTANCE_FLAGS.MotionInvalid}u) == 0u;
}

fn eengine_instance_motion_identity(instance: EEngineInstanceRecord) -> bool {
  return all(instance.previous_from_current_affine_0 == vec4f(1.0, 0.0, 0.0, 0.0)) &&
    all(instance.previous_from_current_affine_1 == vec4f(0.0, 1.0, 0.0, 0.0)) &&
    all(instance.previous_from_current_affine_2 == vec4f(0.0, 0.0, 1.0, 0.0));
}

fn eengine_instance_virtual_geometry(instance: EEngineInstanceRecord) -> bool {
  return (instance.flags & ${GPU_INSTANCE_FLAGS.VirtualGeometry}u) != 0u;
}

fn eengine_instance_geometry_generation(instance: EEngineInstanceRecord) -> u32 {
  return bitcast<u32>(instance.bounds_min.w);
}

fn eengine_instance_wind_params_bits(instance: EEngineInstanceRecord) -> u32 {
  return bitcast<u32>(instance.bounds_max.w);
}

fn eengine_instance_product_table_slot(instance: EEngineInstanceRecord) -> u32 {
  return instance.product_table_slot;
}

fn eengine_instance_shading_bin_id(flags: u32) -> u32 {
  return (flags >> ${GPU_INSTANCE_SHADING_BIN_SHIFT}u) &
    ${GPU_INSTANCE_SHADING_BIN_MASK >>> GPU_INSTANCE_SHADING_BIN_SHIFT}u;
}
`;

export function encodeInstanceShadingBinId(flags: number, binId: number): number {
  if (!Number.isInteger(flags) || flags < 0 || flags > 0xffffffff) {
    throw new RangeError("Instance flags must be a u32");
  }
  if (!Number.isInteger(binId) || binId < 0 || binId >= GPU_SHADING_BIN_COUNT) {
    throw new RangeError(`Instance ShadingBinId must be in [0, ${GPU_SHADING_BIN_COUNT - 1}]`);
  }
  return ((flags & ~GPU_INSTANCE_SHADING_BIN_MASK) | (binId << GPU_INSTANCE_SHADING_BIN_SHIFT)) >>> 0;
}

export function decodeInstanceShadingBinId(flags: number): number {
  if (!Number.isInteger(flags) || flags < 0 || flags > 0xffffffff) {
    throw new RangeError("Instance flags must be a u32");
  }
  return (flags & GPU_INSTANCE_SHADING_BIN_MASK) >>> GPU_INSTANCE_SHADING_BIN_SHIFT;
}

export function packGpuInstanceRecord(record: GpuInstanceRecordCpu): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(GPU_INSTANCE_RECORD_STRIDE);
  writeGpuInstanceRecord(bytes, 0, record);
  return bytes;
}

export function packGpuInstanceRecords(records: readonly GpuInstanceRecordCpu[]): Uint8Array<ArrayBuffer> {
  assertU32(records.length, "Instance record count");
  const byteLength = records.length * GPU_INSTANCE_RECORD_STRIDE;
  if (!Number.isSafeInteger(byteLength)) {
    throw new RangeError("Instance record byte length exceeds the JS safe integer range");
  }
  const bytes = new Uint8Array(byteLength);
  const scratch = createGpuInstanceMotionScratch();
  for (let index = 0; index < records.length; index++) {
    writeGpuInstanceRecord(bytes, index * GPU_INSTANCE_RECORD_STRIDE, records[index]!, scratch);
  }
  return bytes;
}

export function writeGpuInstanceRecord(
  destination: Uint8Array,
  byteOffset: number,
  record: GpuInstanceRecordCpu,
  scratch = createGpuInstanceMotionScratch()
): void {
  if (
    !Number.isSafeInteger(byteOffset) ||
    byteOffset < 0 ||
    byteOffset + GPU_INSTANCE_RECORD_STRIDE > destination.byteLength
  ) {
    throw new RangeError("Instance record destination range is invalid");
  }
  const view = new DataView(
    destination.buffer,
    destination.byteOffset + byteOffset,
    GPU_INSTANCE_RECORD_STRIDE
  );
  writeU32(
    view,
    GPU_INSTANCE_RECORD_OFFSETS.geometry_record_index,
    record.geometryRecordIndex,
    "geometryRecordIndex"
  );
  writeU32(
    view,
    GPU_INSTANCE_RECORD_OFFSETS.geometry_generation,
    requireNonZeroU32(record.geometryGeneration, "geometryGeneration"),
    "geometryGeneration"
  );
  writeU32(
    view,
    GPU_INSTANCE_RECORD_OFFSETS.product_table_slot,
    record.productTableSlot ?? 0,
    "productTableSlot"
  );
  writeU32(
    view,
    GPU_INSTANCE_RECORD_OFFSETS.instance_lifetime_generation,
    record.instanceLifetimeGeneration ?? 0,
    "instanceLifetimeGeneration"
  );
  writeU32(view, GPU_INSTANCE_RECORD_OFFSETS.material_handle, record.materialHandle, "materialHandle");
  const previousFromCurrent = scratch.previousFromCurrent;
  const motionValid = computePreviousFromCurrent(
    previousFromCurrent,
    record.currentObjectToWorld,
    record.previousObjectToWorld,
    0,
    0,
    scratch
  );
  writeU32(
    view,
    GPU_INSTANCE_RECORD_OFFSETS.flags,
    record.flags & ~GPU_INSTANCE_FLAGS.MotionInvalid,
    "flags"
  );
  writeU32(view, GPU_INSTANCE_RECORD_OFFSETS.debug_id, record.debugId, "debugId");
  writeF32Array(view, GPU_INSTANCE_RECORD_OFFSETS.bounds_sphere, record.boundsSphere, 4, "boundsSphere");
  writeF32Array(view, GPU_INSTANCE_RECORD_OFFSETS.bounds_min, record.boundsMin, 3, "boundsMin");
  writeF32Array(view, GPU_INSTANCE_RECORD_OFFSETS.bounds_max, record.boundsMax, 3, "boundsMax");
  writeU32(view, GPU_INSTANCE_RECORD_OFFSETS.wind_params, record.windParams ?? 0, "windParams");
  writeGpuInstanceAffineMatrix(
    destination,
    byteOffset + GPU_INSTANCE_RECORD_OFFSETS.current_affine,
    record.currentObjectToWorld,
    0,
    "currentObjectToWorld"
  );
  writeGpuInstanceAffineMatrix(
    destination,
    byteOffset + GPU_INSTANCE_RECORD_OFFSETS.previous_from_current_affine,
    previousFromCurrent,
    0,
    "previousFromCurrent"
  );
  writeU32(
    view,
    GPU_INSTANCE_RECORD_OFFSETS.dynamic_revision,
    record.dynamicRevision ?? 0,
    "dynamicRevision"
  );
  writeU32(
    view,
    GPU_INSTANCE_RECORD_OFFSETS.motion_flags,
    motionValid && (record.deformationMotionValid ?? true) ? 0 : GPU_INSTANCE_FLAGS.MotionInvalid,
    "motionFlags"
  );
}

export function createGpuInstanceMotionScratch(): GpuInstanceMotionScratch {
  return {
    current: new Float32Array(16),
    previous: new Float32Array(16),
    inverseCurrent: new Float32Array(16),
    previousFromCurrent: new Float32Array(16)
  };
}

/** Packs an affine mat4 into three vec4 columns with translation in each w lane. */
export function writeGpuInstanceAffineMatrix(
  destination: Uint8Array,
  byteOffset: number,
  source: ArrayLike<number>,
  sourceOffset = 0,
  label = "affineMatrix"
): void {
  if (byteOffset < 0 || byteOffset + 48 > destination.byteLength || source.length < sourceOffset + 16) {
    throw new RangeError(`${label} compact affine range is invalid`);
  }
  const values = new Float32Array(16);
  copyFiniteMatrix(values, source, sourceOffset, label);
  if (
    Math.abs(values[3]!) > 1e-6 ||
    Math.abs(values[7]!) > 1e-6 ||
    Math.abs(values[11]!) > 1e-6 ||
    Math.abs(values[15]! - 1) > 1e-6
  ) {
    throw new RangeError(`${label} must be affine for Instance ABI V4`);
  }
  const view = new DataView(destination.buffer, destination.byteOffset, destination.byteLength);
  const packed = [
    values[0]!,
    values[1]!,
    values[2]!,
    values[12]!,
    values[4]!,
    values[5]!,
    values[6]!,
    values[13]!,
    values[8]!,
    values[9]!,
    values[10]!,
    values[14]!
  ];
  for (let index = 0; index < packed.length; index++) {
    view.setFloat32(byteOffset + index * 4, packed[index]!, true);
  }
}

/** CPU oracle/recovery path for the compact affine representation. */
export function readGpuInstanceAffineMatrix(
  destination: Float32Array,
  source: Uint8Array,
  byteOffset: number
): void {
  if (destination.length < 16 || byteOffset < 0 || byteOffset + 48 > source.byteLength) {
    throw new RangeError("Compact instance affine range is invalid");
  }
  const view = new DataView(source.buffer, source.byteOffset, source.byteLength);
  mat4.identity(destination);
  for (let column = 0; column < 3; column++) {
    const packed = byteOffset + column * 16;
    destination[column * 4] = view.getFloat32(packed, true);
    destination[column * 4 + 1] = view.getFloat32(packed + 4, true);
    destination[column * 4 + 2] = view.getFloat32(packed + 8, true);
    destination[12 + column] = view.getFloat32(packed + 12, true);
  }
}

/**
 * Builds `previousObjectToWorld * inverse(currentObjectToWorld)` using the
 * locked gl-matrix implementation. The destination is identity when current
 * is singular or a result is non-finite, so shaders never consume NaN/Inf.
 */
export function computePreviousFromCurrent(
  destination: Float32Array,
  currentObjectToWorld: ArrayLike<number>,
  previousObjectToWorld: ArrayLike<number>,
  currentOffset = 0,
  previousOffset = 0,
  scratch = createGpuInstanceMotionScratch()
): boolean {
  if (destination.length < 16) {
    throw new RangeError("previousFromCurrent destination must contain 16 values");
  }
  copyFiniteMatrix(scratch.current, currentObjectToWorld, currentOffset, "currentObjectToWorld");
  copyFiniteMatrix(scratch.previous, previousObjectToWorld, previousOffset, "previousObjectToWorld");
  if (matricesEqual(scratch.current, scratch.previous)) {
    mat4.identity(destination);
    return true;
  }
  if (!isConditionedAffineTransform(scratch.current)) {
    mat4.identity(destination);
    return false;
  }
  if (mat4.invert(scratch.inverseCurrent, scratch.current) === null) {
    mat4.identity(destination);
    return false;
  }
  mat4.multiply(destination, scratch.previous, scratch.inverseCurrent);
  for (let index = 0; index < 16; index++) {
    if (!Number.isFinite(destination[index])) {
      mat4.identity(destination);
      return false;
    }
  }
  return true;
}

function copyFiniteMatrix(
  destination: Float32Array,
  source: ArrayLike<number>,
  sourceOffset: number,
  label: string
): void {
  if (source.length < sourceOffset + 16) {
    throw new RangeError(`${label} must contain 16 values from offset ${sourceOffset}`);
  }
  for (let index = 0; index < 16; index++) {
    const value = Number(source[sourceOffset + index]);
    if (!Number.isFinite(value)) throw new RangeError(`${label}[${sourceOffset + index}] must be finite`);
    destination[index] = value;
  }
}

function matricesEqual(left: Float32Array, right: Float32Array): boolean {
  for (let index = 0; index < 16; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function isConditionedAffineTransform(matrix: Float32Array): boolean {
  if (
    Math.abs(matrix[3]!) > 1e-6 ||
    Math.abs(matrix[7]!) > 1e-6 ||
    Math.abs(matrix[11]!) > 1e-6 ||
    Math.abs(matrix[15]! - 1) > 1e-6
  ) {
    return false;
  }
  const xLength = Math.hypot(matrix[0]!, matrix[1]!, matrix[2]!);
  const yLength = Math.hypot(matrix[4]!, matrix[5]!, matrix[6]!);
  const zLength = Math.hypot(matrix[8]!, matrix[9]!, matrix[10]!);
  const scaleProduct = xLength * yLength * zLength;
  if (!Number.isFinite(scaleProduct) || scaleProduct === 0) return false;
  const crossX = matrix[5]! * matrix[10]! - matrix[6]! * matrix[9]!;
  const crossY = matrix[6]! * matrix[8]! - matrix[4]! * matrix[10]!;
  const crossZ = matrix[4]! * matrix[9]! - matrix[5]! * matrix[8]!;
  const determinant = matrix[0]! * crossX + matrix[1]! * crossY + matrix[2]! * crossZ;
  return Math.abs(determinant) > scaleProduct * GPU_INSTANCE_MOTION_RELATIVE_DETERMINANT_EPSILON;
}

function writeU32(view: DataView, offset: number, value: number, label: string): void {
  assertU32(value, label);
  view.setUint32(offset, value, true);
}

function writeF32Array(
  view: DataView,
  byteOffset: number,
  values: ArrayLike<number>,
  count: number,
  label: string
): void {
  if (values.length < count) {
    throw new RangeError(`${label} must contain at least ${count} values`);
  }
  for (let index = 0; index < count; index++) {
    const value = Number(values[index]);
    if (!Number.isFinite(value)) {
      throw new RangeError(`${label}[${index}] must be finite`);
    }
    view.setFloat32(byteOffset + index * 4, value, true);
  }
}

function assertU32(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${label} ${value} is outside the R2 u32 ABI`);
  }
}

function requireNonZeroU32(value: number, label: string): number {
  assertU32(value, label);
  if (value === 0) throw new RangeError(`${label} must be non-zero`);
  return value;
}

const HALF_FLOAT_SCRATCH_F32 = new Float32Array(1);
const HALF_FLOAT_SCRATCH_U32 = new Uint32Array(HALF_FLOAT_SCRATCH_F32.buffer);

function float32ToHalfBits(value: number): number {
  HALF_FLOAT_SCRATCH_F32[0] = value;
  const bits = HALF_FLOAT_SCRATCH_U32[0]!;
  const sign = (bits >>> 16) & 0x8000;
  const exponent = (bits >>> 23) & 0xff;
  const mantissa = bits & 0x007fffff;
  if (exponent === 0xff) {
    return sign | 0x7c00 | (mantissa !== 0 ? 0x0200 : 0);
  }
  const unbiased = exponent - 127 + 15;
  if (unbiased >= 31) {
    return sign | 0x7bff;
  }
  if (unbiased <= 0) {
    if (unbiased < -10) {
      return sign;
    }
    const sub = (mantissa | 0x00800000) >>> (1 - unbiased);
    return sign | ((sub + 0x00001000) >>> 13);
  }
  const rounded = mantissa + 0x00000fff + ((mantissa >>> 13) & 1);
  if ((rounded & 0x00800000) !== 0) {
    return sign | ((unbiased + 1) << 10);
  }
  return sign | (unbiased << 10) | (rounded >>> 13);
}

function halfBitsToFloat32(bits: number): number {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exponent = (bits >>> 10) & 0x1f;
  const mantissa = bits & 0x03ff;
  if (exponent === 0) {
    return sign * (mantissa / 1024) * Math.pow(2, -14);
  }
  if (exponent === 31) {
    return mantissa === 0 ? sign * Infinity : Number.NaN;
  }
  return sign * (1 + mantissa / 1024) * Math.pow(2, exponent - 15);
}

/**
 * Packs per-instance `(windStrength, windFlutter)` into the `bounds_max.w` u32 lane
 * (`pack2x16float` format). Bit 15 (sign bit of low f16) carries `vertexColorWeights`.
 */
export function packGpuWindParams(
  windStrength: number,
  windFlutter: number,
  vertexColorWeights = false
): number {
  if (!Number.isFinite(windStrength) || windStrength < 0 || !Number.isFinite(windFlutter) || windFlutter < 0) {
    throw new RangeError(`GPU wind parameters must be finite non-negative numbers; got (${windStrength}, ${windFlutter})`);
  }
  const clampedStrength = Math.min(windStrength, 4);
  const clampedFlutter = Math.min(windFlutter, 4);
  if (clampedStrength === 0 && clampedFlutter === 0) {
    return 0;
  }
  let lo = float32ToHalfBits(clampedStrength) & 0x7fff;
  if (vertexColorWeights) {
    lo |= 0x8000;
  }
  const hi = float32ToHalfBits(clampedFlutter) & 0x7fff;
  return (lo | (hi << 16)) >>> 0;
}

export function unpackGpuWindParams(packed: number): Readonly<{
  windStrength: number;
  windFlutter: number;
  vertexColorWeights: boolean;
}> {
  const u32 = packed >>> 0;
  const lo = u32 & 0xffff;
  const hi = (u32 >>> 16) & 0xffff;
  return Object.freeze({
    windStrength: halfBitsToFloat32(lo & 0x7fff),
    windFlutter: halfBitsToFloat32(hi & 0x7fff),
    vertexColorWeights: (lo & 0x8000) !== 0
  });
}
