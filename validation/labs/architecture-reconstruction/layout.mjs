/** Design-only feasibility, no new production ABI or reduced work. */
export function layoutLedger(limits, instances = 2069874, bounds = instances) {
  const align = Math.max(16, limits.minStorageBufferOffsetAlignment ?? 256);
  const section = (bytes) => Math.ceil(bytes / align) * align;
  const bytes = section(256 * instances) + section(48 * bounds) + section(64 * instances) +
    section(8 * instances) + section(4 * instances) + section(64);
  const binding = Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize);
  return {
    kind: "design-only", instances, bounds, bytes, oldOneCameraBytes: (192 + 336) * instances,
    banks: [1, 2, 4].map((banks) => ({ banks, capacityUpperBound: binding * banks,
      aggregateCapacityFits: bytes <= binding * banks,
      note: "necessary upper bound only; allocator fragmentation and complete shader layouts unproven" })),
    fusedDirectional: { sampledTexturesModel: 19, fitsTextureCount: limits.maxSampledTexturesPerShaderStage >= 19,
      storageLimit: limits.maxStorageBuffersPerShaderStage,
      completeGeneratedProfiles: "pending; no target fusion shader exists yet" },
    query: [1, 2, 4].map((asBanks) => ({ asBanks, worldBanks: 1, storageModel: 10 + asBanks,
      countFits: 10 + asBanks <= limits.maxStorageBuffersPerShaderStage,
      actualGeneratedLayout: "pending; proposed AS owner not implemented" })),
    warning: "Count/capacity checks are not shader compilation, large allocation, or full-feature qualification"
  };
}
