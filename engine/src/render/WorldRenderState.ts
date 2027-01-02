import type { PrimaryVisibilityPass } from "./transport/PrimaryVisibilityPass.js";
import type { UnifiedTransportPass } from "./transport/UnifiedTransportPass.js";
import type { WorldSceneQuery } from "./WorldSceneQuery.js";
import type { PhysicalEnvironmentRuntime } from "./environment/PhysicalEnvironmentRuntime.js";
import type { UnifiedShadowSystem } from "./shadows/UnifiedShadowSystem.js";

import { LocalVsmDirector } from "./vsm/LocalVsmDirector.js";

let nextWorldState = 1;

/** Scene-scoped effects, shared by every observation of that Scene. */
export class WorldRenderState {
  readonly identity = nextWorldState++;
  /** World-owned geometry/material query; actual requested visibility or surface support only. */
  worldQuery: WorldSceneQuery | null = null;
  incident: UnifiedTransportPass | null = null;
  primaryVisibility:PrimaryVisibilityPass|null=null;
  /** Shadow IDs/plan belong to this scene, never whichever scene rendered last. */
  readonly localVsmDirector = new LocalVsmDirector();
  casterRevision = 0;
  motionRevision = 0;
  /** Work published by preparation-only submissions, retained until a real view consumes it. */
  pendingMotion=false;
  pendingCoverageChange=false;
  pendingMovingBounds:{min:readonly [number,number,number];max:readonly [number,number,number]}|null=null;
  lastShadowWindRevision = -1;
  lastViewCoverageCamera: Float64Array | null = null;
  lastFence: Promise<void> = Promise.resolve();

  constructor(
    public unifiedShadows: UnifiedShadowSystem | null,
    readonly physical: PhysicalEnvironmentRuntime | null
  ) {}

  destroy(): void {
    this.worldQuery?.retire(this.lastFence);
    this.worldQuery = null;
    this.incident?.retire();this.incident=null;
    this.primaryVisibility?.destroy();this.primaryVisibility=null;
    this.unifiedShadows?.destroy();
    this.unifiedShadows = null;
    this.physical?.destroy();
  }
}
