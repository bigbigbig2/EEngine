import type { Scene } from "../scene/Scene.js";
import type { GraphicsContext } from "./GraphicsContext.js";
import { GPULightCollection } from "./LightDatabase.js";

/** The scene's single shared light/environment publication. Real medium
 * buffers are owned by FogView, not a second scene volume store. */
export class GPUSceneEnvironmentContext {
  readonly lights: GPULightCollection;

  constructor(graphics: GraphicsContext, readonly scene: Scene) {
    this.lights = new GPULightCollection(graphics, scene.lights);
  }

  destroy(): void {
    this.lights.destroy();
  }
}
