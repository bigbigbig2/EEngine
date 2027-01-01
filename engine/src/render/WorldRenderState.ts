import type { GpuRenderWorldRuntime } from "../gpu/GpuRenderWorld.js";
import type { WorldSceneQuery } from "./WorldSceneQuery.js";
import type { PhysicalEnvironmentRuntime } from "./environment/PhysicalEnvironmentRuntime.js";
import type { UnifiedShadowSystem } from "./shadows/UnifiedShadowSystem.js";

let nextWorldState = 1;

/** Scene-scoped effects, shared by every observation of that Scene. */
export class WorldRenderState {
  readonly identity = nextWorldState++;
  /** World-owned geometry/material query; actual requested visibility or surface support only. */
  worldQuery: WorldSceneQuery | null = null;
  casterRevision = 0;
  motionRevision = 0;
  sceneEpoch = 0;
  lastShadowWindRevision = -1;
  lastViewCoverageCamera: Float64Array | null = null;
  runtime: GpuRenderWorldRuntime | null = null;
  lastFence: Promise<void> = Promise.resolve();

  constructor(
    public unifiedShadows: UnifiedShadowSystem | null,
    readonly physical: PhysicalEnvironmentRuntime | null
  ) {}

  destroy(): void {
    this.worldQuery?.retire(this.lastFence);
    this.worldQuery = null;
    this.unifiedShadows?.destroy();
    this.unifiedShadows = null;
    this.physical?.destroy();
  }
}
