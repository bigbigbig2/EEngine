import type { GpuShadingGeometryProfile, GpuShadingMaterialProfile } from "./GpuShadingProgramAbi.js";

export interface ActiveShadingSummary {
  readonly binRefCounts: Readonly<Uint32Array>;
  /** Opaque active instances by resident texture set and Surface closure family. */
  readonly standardSetRefCounts: Readonly<Uint32Array>;
  readonly coatedSetRefCounts: Readonly<Uint32Array>;
  readonly activeBinMaskLo: number;
  readonly activeBinMaskHi: number;
  readonly opaqueLitReceiverCount: number;
  readonly opaqueUnlitReceiverCount: number;
  readonly transparentLitReceiverCount: number;
  readonly dependencyMask: number;
  readonly revision: number;
}
