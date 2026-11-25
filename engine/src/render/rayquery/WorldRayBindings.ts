export interface WorldRayBindingGroup {
  readonly entries: readonly GPUBindGroupLayoutEntry[];
}

export interface WorldRayBindingCost {
  readonly storage: number;
  readonly uniform: number;
  readonly sampled: number;
  readonly sampler: number;
  readonly storageTexture: number;
}

/** Runs on cold immutable-publication preparation, before creating resources.
 * No capability fallback, truncated union or implicit bindless representation. */
export function validateWorldRayBindings(
  limits: Pick<
    GPUSupportedLimits,
    | "maxBindGroups"
    | "maxBindingsPerBindGroup"
    | "maxStorageBuffersPerShaderStage"
    | "maxUniformBuffersPerShaderStage"
    | "maxSampledTexturesPerShaderStage"
    | "maxSamplersPerShaderStage"
    | "maxStorageTexturesPerShaderStage"
  >,
  groups: readonly WorldRayBindingGroup[]
): WorldRayBindingCost {
  if (groups.length > limits.maxBindGroups) {
    throw new RangeError(
      `Inline WorldRay requires ${groups.length} bind groups, limit ${limits.maxBindGroups}`
    );
  }
  const count = { storage: 0, uniform: 0, sampled: 0, sampler: 0, storageTexture: 0 };
  for (const group of groups) {
    const bindings = new Set<number>();
    for (const entry of group.entries) {
      if (bindings.has(entry.binding) || entry.binding >= limits.maxBindingsPerBindGroup) {
        throw new RangeError("Inline WorldRay binding index is duplicate or exceeds the group limit");
      }
      bindings.add(entry.binding);
      if ((entry.visibility & GPUShaderStage.COMPUTE) === 0) {
        continue;
      }
      if (entry.buffer !== undefined) {
        if (entry.buffer.type === "uniform") count.uniform++;
        else count.storage++;
      }
      if (entry.texture !== undefined) count.sampled++;
      if (entry.sampler !== undefined) count.sampler++;
      if (entry.storageTexture !== undefined) count.storageTexture++;
    }
  }
  const admitted: readonly [keyof typeof count, number][] = [
    ["storage", limits.maxStorageBuffersPerShaderStage],
    ["uniform", limits.maxUniformBuffersPerShaderStage],
    ["sampled", limits.maxSampledTexturesPerShaderStage],
    ["sampler", limits.maxSamplersPerShaderStage],
    ["storageTexture", limits.maxStorageTexturesPerShaderStage]
  ];
  for (const [name, maximum] of admitted) {
    if (count[name] > maximum) {
      throw new RangeError(
        `Inline WorldRay requires ${count[name]} ${name} bindings, negotiated limit ${maximum}`
      );
    }
  }
  return Object.freeze(count);
}
