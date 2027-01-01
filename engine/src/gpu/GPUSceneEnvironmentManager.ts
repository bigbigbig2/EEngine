import type { Scene } from "../scene/Scene.js";
import type { GraphicsContext } from "./GraphicsContext.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import { GPUSceneEnvironmentContext } from "./GPUSceneEnvironmentContext.js";

/** Maintains the single shared light/environment owner for each Scene. */
export class GPUSceneEnvironmentManager {
  private readonly contexts = new Map<Scene, GPUSceneEnvironmentContext>();

  constructor(private readonly graphics: GraphicsContext) {}

  obtain(scene: Scene): GPUSceneEnvironmentContext {
    let context = this.contexts.get(scene);
    if (context === undefined) {
      context = new GPUSceneEnvironmentContext(this.graphics, scene);
      this.contexts.set(scene, context);
    }
    return context;
  }

  /** Transactional scene retirement; abort preserves the published owner. */
  release(scene: Scene, command: GPUCommandContext): boolean {
    const context = this.contexts.get(scene);
    if (context === undefined) return false;
    command.onFinished.addOne(() => {
      if (this.contexts.get(scene) !== context) return;
      this.contexts.delete(scene);
      void command.gpuDone.then(
        () => context.destroy(),
        () => context.destroy(),
      );
    });
    return true;
  }

  destroy(): void {
    for (const context of this.contexts.values()) context.destroy();
    this.contexts.clear();
  }
}
