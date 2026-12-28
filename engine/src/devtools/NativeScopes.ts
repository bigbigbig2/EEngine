import type { WorkFactId } from "./WorkFacts.js";
import type { GpuTimingFrame } from "./GpuTimingRuntime.js";

export interface NativeScopeBinding {
  readonly timing: GpuTimingFrame;
  readonly occurrences: Uint32Array;
  readonly clockDomain: string;
  topologyId: number | null;
  passId: number | null;
  fact?: (id: WorkFactId, value: number) => void;
}

const bindings = new WeakMap<GPUCommandEncoder, NativeScopeBinding>();
type EncoderSource = GPUCommandEncoder | { readonly gpu_encoder: GPUCommandEncoder };

/** CPU encode facts share the existing command binding; no GPU work or retained values here. */
export function recordNativeFact(encoder: GPUCommandEncoder, id: WorkFactId, value: number): void {
  bindings.get(encoder)?.fact?.(id, value);
}

export function bindNativeScopes(encoder: GPUCommandEncoder, binding: NativeScopeBinding): void {
  if (bindings.has(encoder)) {
    throw new Error("Native encoder already has diagnostics ownership");
  }
  bindings.set(encoder, binding);
}

export function unbindNativeScopes(encoder: GPUCommandEncoder): void {
  bindings.delete(encoder);
}

export function enterNativePass(
  encoder: GPUCommandEncoder,
  topologyId: number | null,
  passId: number | null
): void {
  const binding = bindings.get(encoder);
  if (binding) {
    binding.topologyId = topologyId;
    binding.passId = passId;
  }
}

/** Explicit native call-site seam. Off returns the raw pass without wrappers or descriptor copies. */
export function beginNativeComputePass(
  source: EncoderSource,
  scopeId: number,
  descriptor?: GPUComputePassDescriptor
): GPUComputePassEncoder {
  const encoder = "gpu_encoder" in source ? source.gpu_encoder : source;
  const writes = scopeWrites(encoder, scopeId, "compute");
  return encoder.beginComputePass(writes ? { ...descriptor, timestampWrites: writes } : descriptor);
}

/** Timestamp writes of one native compute scope for owners that open their own passes; undefined when Off. */
export function nativeComputeScopeWrites(source: EncoderSource, scopeId: number): GPUComputePassTimestampWrites | undefined {
  return scopeWrites("gpu_encoder" in source ? source.gpu_encoder : source, scopeId, "compute");
}

export function beginNativeRenderPass(
  source: EncoderSource,
  scopeId: number,
  descriptor: GPURenderPassDescriptor
): GPURenderPassEncoder {
  const encoder = "gpu_encoder" in source ? source.gpu_encoder : source;
  const writes = scopeWrites(encoder, scopeId, "render");
  return encoder.beginRenderPass(writes ? { ...descriptor, timestampWrites: writes } : descriptor);
}

function scopeWrites(encoder: GPUCommandEncoder, scopeId: number, type: "compute" | "render") {
  const binding = bindings.get(encoder);
  if (!binding) {
    return undefined;
  }
  if (scopeId < 0 || scopeId >= binding.occurrences.length) {
    throw new RangeError("Unregistered native scope");
  }
  const occurrence = binding.occurrences[scopeId]!++;
  return binding.timing.writes(
    {
      scopeId,
      occurrence,
      topologyId: binding.topologyId,
      passId: binding.passId,
      parentTimingIndex: null,
      clockDomain: binding.clockDomain,
      startMs: null
    },
    type
  );
}
