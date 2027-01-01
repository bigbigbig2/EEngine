import type { GPULightCollection } from "../../gpu/LightDatabase.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";
import type { LocalLightWorkFrame } from "../lighting/LocalLightWorkGenerator.js";
import type { FinalPixelLightingFrame } from "../lighting/FinalPixelLightingPublication.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";

/** The current view borrows the one world light publication and actual query
 * snapshot. The direct-light list/publication is view scoped. Environment
 * supplies actual source radiance, not a replacement for unknown visibility.
 * No new resource owner, indirect radiance allocation, or implicit old solver.
 * Future incident/outgoing directional estimates must be real products with
 * explicit geometric support, lobe, contribution and current source identity. */
export type SceneTransportFrame = Readonly<{
  lights: GPULightCollection;
  query: WorldSceneQuerySnapshot | null;
  localLightWork: LocalLightWorkFrame | null;
  finalPixelLighting: FinalPixelLightingFrame | null;
  environment: PhysicalEnvironmentView | null;
}>;
