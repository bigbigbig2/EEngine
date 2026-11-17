import type { GpuRenderWorldRuntime } from "../gpu/GpuRenderWorld.js";
import { GiWorld } from "./gi/v3/GiWorld.js";
import type { ResourceAccounting } from "../gpu/ResourceAccounting.js";
import type { GiV3Settings } from "./gi/v3/GiV3Settings.js";
import type { SurfelGiRenderer } from "./gi/surfel/SurfelGiRenderer.js";
import type { PhysicalEnvironmentRuntime } from "./environment/PhysicalEnvironmentRuntime.js";
import type { VsmResources } from "./vsm/VsmResources.js";
import type { VsmDepthBoundsPass } from "./vsm/VsmDepthBoundsPass.js";
import { VsmGeneration } from "./vsm/VsmGeneration.js";

let nextWorldState = 1;

/** Scene-scoped effects, shared by every observation of that Scene. */
export class WorldRenderState {
  readonly identity = nextWorldState++;
  readonly generation = new VsmGeneration();
  surfelGi: SurfelGiRenderer | null = null;
  private giV3: GiWorld | null = null;

  /** Internal staged owner; no production consumer selects it until M6. */
  prepareGiV3(device: GPUDevice, epoch: number, accounting?: ResourceAccounting, settings?: Partial<GiV3Settings>): GiWorld {
    if (this.giV3 !== null && this.giV3.deviceEpoch !== epoch) {
      this.giV3.retire();
      this.giV3 = null;
    }
    return this.giV3 ??= new GiWorld(device, epoch, accounting, settings);
  }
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
    this.giV3?.retire();
    this.giV3 = null;
    this.surfelGi?.retire(this.lastFence);
    this.vsm?.destroy();
    this.depthBounds?.destroy();
    this.physical?.destroy();
  }
}
