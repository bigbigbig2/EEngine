import type { GpuRenderWorldRuntime } from "../gpu/GpuRenderWorld.js";
import type { GiRenderer } from "./gi/GiRenderer.js";
import type { WorldSceneQuery } from "./WorldSceneQuery.js";
import type { PhysicalEnvironmentRuntime } from "./environment/PhysicalEnvironmentRuntime.js";
import type { UnifiedShadowSystem } from "./shadows/UnifiedShadowSystem.js";

let nextWorldState = 1;

/** Scene-scoped effects, shared by every observation of that Scene. */
export class WorldRenderState {
  readonly identity = nextWorldState++;
  /** The only `indirect-diffuse` producer of this Scene. */
  gi: GiRenderer | null = null;
  /** Single unified CWBVH-8 world query owner shared by GI, Glass, Caustics, Fog, and Reflections (0 B when no consumer). */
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
    this.gi?.retire(this.lastFence);
    this.gi = null;
    this.worldQuery?.retire(this.lastFence);
    this.worldQuery = null;
    this.unifiedShadows?.destroy();
    this.unifiedShadows = null;
    this.physical?.destroy();
  }
}
