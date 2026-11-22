// Dependency-free so RendererConfig can validate probes without loading shader modules.
/**
 * Diagnostic VT cost probes (altered workload, timing only). Applied as source
 * rewrites of the finished Surface WGSL so the unprobed source stays byte-identical.
 *   V0   every material VT sample returns a constant (lookup, feedback and physical sample removed)
 *   V1   VT feedback from 1 in 64 pixels instead of 1 in 4 (residency keeps updating)
 *   V2   never blend two VT levels (single level, no software trilinear)
 *   V3   material VT samples with max anisotropy 1
 *   V123 V1 + V2 + V3
 *   V4   no VT feedback code at all (record calls, their branches and atomics removed)
 *   V5   no coarser-level fallback loop (a miss returns the unresolved lookup)
 *   V45  V4 + V5
 *   V6   tile-coherent feedback: every pixel of 1 in 4 8x8 tiles (rotating over 4 frames)
 *        instead of 1 in 4 pixels of every tile; same coverage, 3 of 4 warps skip feedback
 */
export type NativeSurfaceVtProbe = "V0" | "V1" | "V2" | "V3" | "V123" | "V4" | "V5" | "V45" | "V6";
export const NATIVE_SURFACE_VT_PROBES: readonly NativeSurfaceVtProbe[] = [
  "V0", "V1", "V2", "V3", "V123", "V4", "V5", "V45", "V6"
];
