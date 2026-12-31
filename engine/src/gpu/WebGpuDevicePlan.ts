import { preflightResidentSurfaceLimits } from "./PhysicalSamplingProfile.js";
import { VIRTUAL_GEOMETRY_PRODUCT_REQUIRED_STORAGE_BUFFERS_PER_SHADER_STAGE } from "./VirtualGeometryResidency.js";

const required = ["core-features-and-limits", "texture-formats-tier1"] as const;
const optional = ["indirect-first-instance", "texture-compression-bc", "primitive-index", "atomic-vec2u-min-max", "shader-f16", "subgroups", "timestamp-query", "float32-blendable", "clip-distances", "dual-source-blending"] as const;
type DeviceCapabilities = Pick<GPUDevice, "features" | "limits">;

export interface WebGpuDevicePlanOptions {
  readonly requiredFeatures?: readonly GPUFeatureName[];
  readonly requiredLimits?: Readonly<{
    maxStorageBuffersPerShaderStage?: number;
    maxColorAttachmentBytesPerSample?: number;
  }>;
}

export function planWebGpuDevice(
  gpu: Pick<GPU, "wgslLanguageFeatures">,
  adapter: Pick<GPUAdapter, "features" | "limits">,
  options: WebGpuDevicePlanOptions,
  injected?: DeviceCapabilities
) {
  if (!gpu.wgslLanguageFeatures.has("unrestricted_pointer_parameters")) {
    throw new Error("Native Surface requires WGSL unrestricted_pointer_parameters");
  }
  const effective = injected ?? adapter;
  const requiredFeatures = new Set<GPUFeatureName>([...required, ...(options.requiredFeatures ?? [])]);
  for (const feature of optional) {
    const name = feature as GPUFeatureName;
    if (effective.features.has(name)) requiredFeatures.add(name);
  }
  for (const feature of requiredFeatures) {
    if (!adapter.features.has(feature)) throw new Error("WebGPU adapter lacks '" + feature + "'");
  }
  const storage = options.requiredLimits?.maxStorageBuffersPerShaderStage ?? Math.min(
    VIRTUAL_GEOMETRY_PRODUCT_REQUIRED_STORAGE_BUFFERS_PER_SHADER_STAGE,
    effective.limits.maxStorageBuffersPerShaderStage
  );
  const requestedLimits = {
    maxStorageBuffersPerShaderStage: storage,
    maxStorageBufferBindingSize: effective.limits.maxStorageBufferBindingSize,
    maxBufferSize: effective.limits.maxBufferSize,
    maxStorageTexturesPerShaderStage: effective.limits.maxStorageTexturesPerShaderStage,
    maxSampledTexturesPerShaderStage: Math.min(20, effective.limits.maxSampledTexturesPerShaderStage),
    maxColorAttachmentBytesPerSample: options.requiredLimits?.maxColorAttachmentBytesPerSample ??
      Math.min(64, effective.limits.maxColorAttachmentBytesPerSample)
  };
  const features = Object.freeze([...requiredFeatures]);
  const limits = Object.freeze(requestedLimits);
  const verify = (source: DeviceCapabilities, label: string) => {
    preflightResidentSurfaceLimits(source.limits);
    for (const feature of features) {
      if (!source.features.has(feature)) throw new Error(label + " lacks '" + feature + "'");
    }
    for (const name of Object.keys(limits) as (keyof typeof limits)[]) {
      if (!Number.isSafeInteger(limits[name]) || limits[name] < 1 || !(source.limits[name] >= limits[name])) {
        throw new RangeError(label + " cannot satisfy " + name + "=" + limits[name]);
      }
    }
  };
  if (storage < 8) throw new RangeError("Native Surface requires at least 8 storage buffers");
  verify(adapter, "WebGPU adapter");
  if (injected) verify(injected, "Caller device");
  return Object.freeze({ features, limits, verifyDevice: (device: DeviceCapabilities) => verify(device, "WebGPU device") });
}
