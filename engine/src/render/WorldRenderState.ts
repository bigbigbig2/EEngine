import type { GpuRenderWorldRuntime } from "../gpu/GpuRenderWorld.js";
import type { ScgiRenderer } from "./gi/ScgiRenderer.js";
import type { PhysicalEnvironmentRuntime } from "./environment/PhysicalEnvironmentRuntime.js";
import type { VsmResources } from "./vsm/VsmResources.js";
import type { VsmDepthBoundsPass } from "./vsm/VsmDepthBoundsPass.js";
import { VsmGeneration } from "./vsm/VsmGeneration.js";

let nextWorldState = 1;

/** Scene-scoped effects, shared by every observation of that Scene. */
export class WorldRenderState {
  readonly identity = nextWorldState++;
  readonly generation = new VsmGeneration();
  scgi: ScgiRenderer | null = null;
  casterRevision = 0;
  motionRevision = 0;
  sceneEpoch = 0;
  runtime: GpuRenderWorldRuntime | null = null;
  lastFence: Promise<void> = Promise.resolve();

  constructor(
    readonly vsm: VsmResources | null,
    readonly depthBounds: VsmDepthBoundsPass | null,
    readonly physical: PhysicalEnvironmentRuntime | null
  ) {}

  destroy(): void {
    this.scgi?.retire(this.lastFence);
    this.vsm?.destroy();
    this.depthBounds?.destroy();
    this.physical?.destroy();
  }
}
