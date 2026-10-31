import { PerspectiveCamera } from "../camera/PerspectiveCamera.js";
import type { Scene } from "../scene/Scene.js";

export type ViewTarget = HTMLCanvasElement | OffscreenCanvas | GPUCanvasContext | GPUTexture;

export interface ViewOptions {
  readonly scene: Scene;
  readonly camera: PerspectiveCamera;
  /** Borrowed. Disposing a View never destroys its canvas or texture. */
  readonly target: ViewTarget;
  readonly viewport?: Readonly<{ x: number; y: number; width: number; height: number }>;
  readonly autoAspect?: boolean;
  readonly renderScale?: number;
  readonly temporal?: boolean;
  readonly jitter?: boolean;
  readonly fixedExposure?: number;
}

let nextViewId = 1;

/** An observation, not a Scene or Camera owner. Device resources belong to the
 * creating Renderer; this descriptor survives that Renderer's device recovery. */
export class View {
  readonly id = nextViewId++;
  private value: Readonly<ViewOptions>;
  private stopped = false;
  private revisionValue = 1;
  private cutValue = 0;

  constructor(
    options: ViewOptions,
    private readonly changed: (
      view: View,
      reason: "configure" | "cut" | "dispose",
      next?: Readonly<ViewOptions>
    ) => void
  ) {
    this.value = this.validate(options);
  }

  get options(): Readonly<ViewOptions> {
    return this.value;
  }
  get scene(): Scene {
    return this.value.scene;
  }
  get camera(): PerspectiveCamera {
    return this.value.camera;
  }
  get target(): ViewTarget {
    return this.value.target;
  }
  get revision(): number {
    return this.revisionValue;
  }
  get cutRevision(): number {
    return this.cutValue;
  }
  get disposed(): boolean {
    return this.stopped;
  }

  /** Atomic descriptor edit. It cancels any unsubmitted frame using this View. */
  configure(patch: Partial<ViewOptions>): void {
    if (this.stopped) {
      throw new Error("Cannot configure a disposed View");
    }
    const next = this.validate({ ...this.value, ...patch });
    this.changed(this, "configure", next);
    this.value = next;
    this.revisionValue++;
  }

  /** Explicit teleport/cut; normal Camera movement does not discard history. */
  invalidateHistory(): void {
    if (this.stopped) {
      throw new Error("Cannot invalidate a disposed View");
    }
    this.changed(this, "cut");
    this.cutValue++;
  }

  dispose(): void {
    if (this.stopped) {
      return;
    }
    this.changed(this, "dispose");
    this.stopped = true;
  }

  private validate(options: ViewOptions): Readonly<ViewOptions> {
    if (!(options.camera instanceof PerspectiveCamera)) {
      throw new TypeError("View requires a PerspectiveCamera");
    }
    if (!options.scene || options.scene.disposed || !options.target) {
      throw new Error("View requires a live Scene and a color target");
    }
    const scale = options.renderScale ?? 1;
    if (!Number.isFinite(scale) || scale <= 0 || scale > 1) {
      throw new RangeError("View renderScale must be in (0, 1]");
    }
    if (
      options.fixedExposure !== undefined &&
      (!Number.isFinite(options.fixedExposure) || options.fixedExposure < 1e-6 || options.fixedExposure > 64)
    ) {
      throw new RangeError("View fixedExposure must be in [1e-6, 64]");
    }
    const viewport = options.viewport;
    if (
      viewport &&
      ![viewport.x, viewport.y, viewport.width, viewport.height].every(
        (value, index) => Number.isSafeInteger(value) && value >= (index < 2 ? 0 : 1)
      )
    ) {
      throw new RangeError("View viewport requires nonnegative integer origin and positive integer extent");
    }
    return Object.freeze({ ...options, ...(viewport ? { viewport: Object.freeze({ ...viewport }) } : {}) });
  }
}
