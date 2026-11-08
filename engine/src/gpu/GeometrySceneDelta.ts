import type { VirtualGeometrySceneSource } from "./GpuRenderWorld.js";
import type { InstanceSource, InstanceSetHandle } from "./GpuScene.js";

export interface GeometryRowEdit {
  readonly index: number;
  readonly previous: number;
  readonly changed: boolean;
}

export interface GeometrySceneDelta {
  readonly previous: VirtualGeometrySceneSource;
  /** Changed/new record ordinals in the candidate; moved unchanged records
   * retain their old CPU bytes and physical identities. */
  readonly changed: Uint32Array;
  readonly edits: readonly GeometryRowEdit[];
  readonly removed: Uint32Array;
  /** Internal producer retained exactly the same material/profile incarnations.
   * Valid only together with this receipt's previous source. */
  readonly appearanceUnchanged?: true;
}
export interface GeometryInstanceDelta {
  readonly world: InstanceSetHandle;
  readonly changed: Uint32Array;
  readonly edits: readonly GeometryRowEdit[];
  readonly removed: Uint32Array;
}
const sceneDeltas = new WeakMap<VirtualGeometrySceneSource, GeometrySceneDelta>();
const instanceDeltas = new WeakMap<InstanceSource, GeometryInstanceDelta>();

// Internal ownership receipts. Public array inputs never assert that unchanged
// rows can skip validation; only the producer retaining the old publication can.
export function publishGeometrySceneDelta(
  source: VirtualGeometrySceneSource,
  delta: GeometrySceneDelta
): void {
  sceneDeltas.set(source, delta);
}
export function geometrySceneDelta(source: VirtualGeometrySceneSource): GeometrySceneDelta | undefined {
  return sceneDeltas.get(source);
}
export function publishGeometryInstanceDelta(source: InstanceSource, delta: GeometryInstanceDelta): void {
  instanceDeltas.set(source, delta);
}
export function geometryInstanceDelta(source: InstanceSource): GeometryInstanceDelta | undefined {
  return instanceDeltas.get(source);
}
