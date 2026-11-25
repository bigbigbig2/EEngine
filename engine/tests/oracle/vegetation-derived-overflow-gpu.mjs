// M2-0-9: derived-slot capacity shrink oracle (F14). Runs in M2-5 once VegetationScene exists;
// not registered in tools/gpu-oracle/registry.mjs until then (design doc decision table).
export const VEGETATION_DERIVED_OVERFLOW_ASSERTIONS = Object.freeze([
  "no-hole: with derived capacity shrunk below demand, every PART_REF still covers its pixels (coarse parent-layer cluster answers; coverage mask equals full-capacity mask)",
  "no-oob: no derived slot index >= capacity is written",
  "derived_dropped equals demand - capacity",
  "coverage-bit: dissolve and impostor coverage-clipped fragments set the native_temporal_seed random coverage bit",
  "plant_culled excludes seed overflow; seed_overflow counted separately",
  "vsm: derived count for the VSM role is 0",
  "hzb: lastBuildCount is 1 per frame",
]);

export async function runVegetationDerivedOverflowGpuOracle(device) {
  if (!device) throw new Error("vegetation-derived-overflow: GPU device required");
  // Runtime (VegetationScene, PART_REF expansion) lands in M2-5; fail loudly rather than pass vacuously.
  throw new Error("vegetation-derived-overflow: runtime not implemented until M2-5");
}
