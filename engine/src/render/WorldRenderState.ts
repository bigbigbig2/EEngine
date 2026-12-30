import type { GpuRenderWorldRuntime } from "../gpu/GpuRenderWorld.js";
import type { GiRenderer } from "./gi/GiRenderer.js";
import type { WorldSceneQuery } from "./WorldSceneQuery.js";
import type { PhysicalEnvironmentRuntime } from "./environment/PhysicalEnvironmentRuntime.js";
import type { VsmResources } from "./vsm/VsmResources.js";
import type { VsmDepthBoundsPass } from "./vsm/VsmDepthBoundsPass.js";
import { VsmGeneration } from "./vsm/VsmGeneration.js";

let nextWorldState = 1;

/** Scene-scoped effects, shared by every observation of that Scene. */
export class WorldRenderState {
  readonly identity = nextWorldState++;
  readonly generation = new VsmGeneration();
  /** The only `indirect-diffuse` producer of this Scene (scheme S GI). */
  gi: GiRenderer | null = null;
  /** Single unified CWBVH-8 world query owner shared by GI, Shadows, Glass, Caustics, Fog, and Reflections (0 B when no consumer). */
  worldQuery: WorldSceneQuery | null = null;
  casterRevision = 0;
  motionRevision = 0;
  sceneEpoch = 0;
  vsmWpoOrigin: readonly [number, number, number] | null = null;
  lastVsmWindRevision = -1;
  vsmInitialConverged = false;
  lastViewCoverageCamera: Float64Array | null = null;
  runtime: GpuRenderWorldRuntime | null = null;
  lastFence: Promise<void> = Promise.resolve();

  constructor(
    public vsm: VsmResources | null,
    readonly depthBounds: VsmDepthBoundsPass | null,
    readonly physical: PhysicalEnvironmentRuntime | null
  ) {}

  destroy(): void {
    this.gi?.retire(this.lastFence);
    this.gi = null;
    this.worldQuery?.retire(this.lastFence);
    this.worldQuery = null;
    this.vsm?.destroy();
    this.depthBounds?.destroy();
    this.physical?.destroy();
  }
}
