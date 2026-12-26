import { VIEW_GEOMETRY_WGSL } from "./ViewGeometryAbi.js";

/** Final-pixel ABI5: instance32 + resident descriptor24/original primitive7 + existing MRT writer bit.
 * Descriptor and instance lifetimes belong to the frozen frame context. */
export const GPU_VISIBILITY_KEY_ABI_VERSION = 5;
export const GPU_VISIBILITY_KEY_EMPTY = 0xffffffff;
export const GPU_VISIBILITY_KEY_INVALID = 0xfffffffe;
export const GPU_VISIBILITY_KEY_DESCRIPTOR_BITS = 24;
export const GPU_VISIBILITY_KEY_DESCRIPTOR_MASK = 0x00ffffff;
export const GPU_VISIBILITY_KEY_LOCAL_PRIMITIVE_BITS = 7;
export const GPU_VISIBILITY_KEY_MRT_BIT = 0x80000000;
export const GPU_VISIBILITY_KEY_LOCAL_PRIMITIVE_SHIFT = 24;
export const GPU_VISIBILITY_KEY_MAX_LOCAL_PRIMITIVE = 127;
export const GPU_VISIBILITY_KEY_MAX_DESCRIPTOR_SLOT = 0x00fffffe;
export type VisibilityKey = readonly [number, number];
export interface GpuVisibilityBufferLimits {
  readonly maxBufferSize: number;
  readonly maxStorageBufferBindingSize: number;
}
export const GPU_VISIBILITY_KEY_SCHEMA = Object.freeze({
  name: "EEngineVisibilityKeyV5",
  version: 5,
  bitCount: 64,
  fields: Object.freeze([
    Object.freeze({ name: "instanceSlot", word: 0, bitOffset: 0, bitCount: 32 }),
    Object.freeze({ name: "descriptorSlot", word: 1, bitOffset: 0, bitCount: 24 }),
    Object.freeze({ name: "localPrimitive", word: 1, bitOffset: 24, bitCount: GPU_VISIBILITY_KEY_LOCAL_PRIMITIVE_BITS }),
    Object.freeze({ name: "mrtWriter", word: 1, bitOffset: 31, bitCount: 1 })
  ]),
  generation: "frozen-frame-context"
});
export function encodeVisibilityKey(
  instanceSlot: number,
  descriptorSlot: number,
  primitive: number
): VisibilityKey {
  if (
    !Number.isInteger(instanceSlot) ||
    instanceSlot < 0 ||
    instanceSlot >= 0xffffffff ||
    !Number.isInteger(descriptorSlot) ||
    descriptorSlot < 1 ||
    descriptorSlot > GPU_VISIBILITY_KEY_MAX_DESCRIPTOR_SLOT ||
    !Number.isInteger(primitive) ||
    primitive < 0 ||
    primitive > GPU_VISIBILITY_KEY_MAX_LOCAL_PRIMITIVE
  ) {
    throw new RangeError("VisibilityKey identity exceeds ABI5");
  }
  return Object.freeze([instanceSlot, (descriptorSlot | (primitive << 24)) >>> 0]);
}
export type VisibilityKeyDecodeResult =
  | Readonly<{ kind: "empty" }>
  | Readonly<{ kind: "invalid" }>
  | Readonly<{ kind: "valid"; instanceSlot: number; descriptorSlot: number; localPrimitive: number }>;
export function decodeVisibilityKey(key: VisibilityKey): VisibilityKeyDecodeResult {
  if (key[0] === 0xffffffff && key[1] === 0xffffffff) return Object.freeze({ kind: "empty" });
  const descriptorSlot = key[1] & GPU_VISIBILITY_KEY_DESCRIPTOR_MASK,
    // Hardware Native MRT writes existing bit31, independently of primitive identity.
    localPrimitive = (key[1] >>> 24) & GPU_VISIBILITY_KEY_MAX_LOCAL_PRIMITIVE;
  if (
    !key.every((value) => Number.isInteger(value) && value >= 0 && value <= 0xffffffff) ||
    key[0] === 0xffffffff ||
    (key[0]===GPU_VISIBILITY_KEY_INVALID&&key[1]===GPU_VISIBILITY_KEY_INVALID) ||
    descriptorSlot === 0 ||
    descriptorSlot === 0xffffff ||
    localPrimitive > 127
  ) {
    return Object.freeze({ kind: "invalid" });
  }
  return Object.freeze({ kind: "valid", instanceSlot: key[0], descriptorSlot, localPrimitive });
}
export const isVisibilityKeyEmpty = (key: VisibilityKey) => decodeVisibilityKey(key).kind === "empty";
export const isVisibilityKeyValid = (key: VisibilityKey) => decodeVisibilityKey(key).kind === "valid";

export const GPU_VISIBILITY_KEY_WGSL = /* wgsl */ `
${VIEW_GEOMETRY_WGSL}
const EENGINE_VISIBILITY_KEY_EMPTY: vec2u = vec2u(0xffffffffu);
const EENGINE_VISIBILITY_KEY_INVALID: vec2u = vec2u(0xfffffffeu);
const EENGINE_VISIBILITY_KEY_MAX_LOCAL_PRIMITIVE: u32 = 127u;
struct EEngineVisibilityKeyResolveResult {
  instance_slot: u32,
  descriptor_slot: u32,
  local_primitive: u32,
  valid: u32,
  empty: u32,
}
fn eengine_visibility_key_decode(key: vec2u) -> EEngineVisibilityKeyResolveResult {
  let decoded = view_geometry_key_decode(key);
  return EEngineVisibilityKeyResolveResult(decoded.instance_slot, decoded.descriptor_slot,
    decoded.primitive, select(0u, 1u, decoded.valid), select(0u, 1u, decoded.empty));
}
fn eengine_visibility_key_is_valid(key: vec2u) -> bool { return view_geometry_key_decode(key).valid; }
fn eengine_visibility_key_is_empty(key: vec2u) -> bool { return view_geometry_key_decode(key).empty; }
`;
export function gpuVisibilityKeyRenderPassAttachments(
  visibilityKey: GPUTextureView
): readonly GPURenderPassColorAttachment[] {
  return [
    {
      view: visibilityKey,
      clearValue: { r: 0xffffffff, g: 0xffffffff, b: 0, a: 0 },
      loadOp: "clear",
      storeOp: "store"
    }
  ];
}
