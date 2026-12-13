import type { GraphicsContext } from "../gpu/GraphicsContext.js";
import type { GPUSceneEnvironmentContext } from "../gpu/GPUSceneEnvironmentContext.js";
import { GPUCameraState } from "./GPUCameraState.js";
import { GPUViewContext } from "./ViewContext.js";
import type { PerspectiveCamera } from "../camera/PerspectiveCamera.js";
import type { View } from "./View.js";
import type { Scene } from "../scene/Scene.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";

/** Explicit observation identity owns its own GPU camera, previous camera and HZB. */
export class ViewManager {
  private readonly retired = new Set<GPUViewContext>();
  private readonly contexts = new Map<View, GPUViewContext>();

  constructor(private readonly graphics: GraphicsContext) {}

  obtain(view: View, environment: GPUSceneEnvironmentContext, camera: PerspectiveCamera): GPUViewContext {
    let context = this.contexts.get(view);
    if (context && context.environment !== environment) {
      throw new Error("View Scene changed without retiring its old context");
    }
    if (!context) {
      context = new GPUViewContext(
        this.graphics,
        environment,
        new GPUCameraState(this.graphics.device!, camera, this.graphics.resource_accounting)
      );
      this.contexts.set(view, context);
    }
    return context;
  }

  peek(view: View): GPUViewContext | undefined {
    return this.contexts.get(view);
  }

  remove(view: View, fence: Promise<void>): void {
    const context = this.contexts.get(view);
    if (!context) {
      return;
    }
    this.contexts.delete(view);
    this.retired.add(context);
    // A failed fence is not permission to recycle the old device's resources.
    void fence.then(
      () => {
        context.destroy();
        this.retired.delete(context);
      },
      () => {}
    );
  }

  releaseScene(scene: Scene, command: GPUCommandContext): number {
    const matches = [...this.contexts].filter(([view]) => view.scene === scene);
    command.observeSubmission({
      submitted: (fence) => {
        for (const [view] of matches) {
          this.remove(view, fence);
        }
      },
      aborted: () => {},
      failed: () => {}
    });
    return matches.length;
  }

  destroy(): void {
    for (const context of this.retired) {
      context.destroy();
    }
    this.retired.clear();
    for (const context of this.contexts.values()) {
      context.destroy();
    }
    this.contexts.clear();
  }
}
