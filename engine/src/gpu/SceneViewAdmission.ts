export interface SceneViewAdmission {
  readonly marginMeters?: number;
  intersectsBounds(
    transform: ArrayLike<number>,
    boundsSphere: readonly [number, number, number, number]
  ): boolean;
}

export interface SceneAdmissionEvidence {
  readonly policy: "visible-first";
  readonly totalModels: number;
  readonly visibleModels: number;
  readonly totalPlacements: number;
  readonly visiblePlacements: number;
  readonly fallbackAll: boolean;
  readonly cullMs: number;
  readonly marginMeters: number;
}

export interface SceneStreamingEvidence {
  readonly totalModels: number;
  readonly publishedModels: number;
  readonly batchModels: number;
  readonly remainingModels: number;
  readonly batchMs: number;
  readonly batchCount: number;
  readonly totalBatchMs: number;
  readonly maxBatchMs: number;
}
