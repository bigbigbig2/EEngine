import type { GpuRenderWorldRuntime } from "../../gpu/GpuRenderWorld.js";
import type { GPULightCollection } from "../../gpu/LightDatabase.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";
import type { LocalLightWorkFrame } from "../lighting/LocalLightWorkGenerator.js";
import type { FinalPixelLightingFrame } from "../lighting/FinalPixelLightingPublication.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";

/** One actual scene-scoped publication, created once after world/material
 * updates. Every view and optical consumer borrows this identical product.
 * The query is an actual current retained geometry/visibility result, not a
 * camera-owned cache. Null means no query was requested, never physical escape. */
export type WorldTransportFrame = Readonly<{
  frameIndex:number;
  runtime:GpuRenderWorldRuntime;
  lights:GPULightCollection;
  query:WorldSceneQuerySnapshot|null;
  incident: import("./UnifiedTransportPass.js").UnifiedTransportPass | null;
  deformedFrame?: import("../../world/DeformationComputePass.js").DeformedFrameProduct | null;
  deformedGeometryPass?: import("../../world/DeformedGeometryPass.js").DeformedGeometryPass | null;
  lightRevision:number;
  materialIdentity:number;
  materialRevision:number;
  /** Non-rigid/static/material visibility epoch, distinct from rigid swept bounds. */
  geometryCasterRevision:number;
}>;

/** Each view consumes the common world product and produces its actual shared
 * direct lighting directory/work and view environment. Directional incident
 * is produced from current real receiver demands by the shared scene owner. */
export type SceneTransportFrame = Readonly<{
  world:WorldTransportFrame;
  localLightWork: LocalLightWorkFrame | null;
  finalPixelLighting: FinalPixelLightingFrame | null;
  environment: PhysicalEnvironmentView | null;
}>;
