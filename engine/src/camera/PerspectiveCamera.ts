import { Camera } from "./Camera.js";
import { Node3D } from "../scene/Node3D.js";
import { mat4PerspectiveInfiniteReverseZ } from "../core/math/Mat4.js";

export interface PerspectiveCameraOptions {
  readonly fovDegrees?: number;
  readonly near?: number;
  readonly far?: number;
  readonly aspect?: number;
  readonly shiftX?: number;
  readonly shiftY?: number;
}

export class PerspectiveCamera extends Camera {
  readonly isPerspectiveCamera = true;
  private radians = Math.PI / 4;
  private _shiftX = 0;
  private _shiftY = 0;

  constructor(options: PerspectiveCameraOptions = {}) {
    super();
    if (options.fovDegrees !== undefined) {
      this.fovDegrees = options.fovDegrees;
    }
    if (options.near !== undefined) {
      this.near = options.near;
    }
    if (options.far !== undefined) {
      this.far = options.far;
    }
    if (options.aspect !== undefined) {
      this.aspect = options.aspect;
    }
    if (options.shiftX !== undefined) {
      this.shiftX = options.shiftX;
    }
    if (options.shiftY !== undefined) {
      this.shiftY = options.shiftY;
    }
  }

  override get isInfiniteFar(): boolean {
    return true;
  }
  get fovRadians(): number {
    return this.radians;
  }
  set fovRadians(value: number) {
    if (!Number.isFinite(value) || value <= 0 || value >= Math.PI) {
      throw new RangeError("Perspective fov must be in (0, PI)");
    }
    this.radians = value;
  }
  get fovDegrees(): number {
    return (this.radians * 180) / Math.PI;
  }
  set fovDegrees(value: number) {
    this.fovRadians = (value * Math.PI) / 180;
  }
  /** Horizontal off-axis lens shift in NDC clip-space units (`projectionMatrix[8]`). */
  get shiftX(): number {
    return this._shiftX;
  }
  set shiftX(value: number) {
    if (!Number.isFinite(value)) {
      throw new RangeError("Perspective shiftX must be finite");
    }
    this._shiftX = value;
  }
  /** Vertical off-axis lens shift in NDC clip-space units (`projectionMatrix[9]`). */
  get shiftY(): number {
    return this._shiftY;
  }
  set shiftY(value: number) {
    if (!Number.isFinite(value)) {
      throw new RangeError("Perspective shiftY must be finite");
    }
    this._shiftY = value;
  }

  override equals(other: Camera): boolean {
    return (
      other instanceof PerspectiveCamera &&
      this.radians === other.radians &&
      this._shiftX === other._shiftX &&
      this._shiftY === other._shiftY &&
      super.equals(other)
    );
  }
  override copy(other: Node3D): void {
    if (!(other instanceof PerspectiveCamera)) {
      throw new TypeError("PerspectiveCamera.copy requires a PerspectiveCamera");
    }
    this.radians = other.radians;
    this._shiftX = other._shiftX;
    this._shiftY = other._shiftY;
    super.copy(other);
  }
  override updateFrustum(): void {
    super.updateFrustum();
    this.frustum.fill(0, 20, 24);
  }
  override updateProjection(): void {
    mat4PerspectiveInfiniteReverseZ(this.projectionMatrix, this.radians, this.aspect, this.near);
    this.projectionMatrix[8] = this._shiftX;
    this.projectionMatrix[9] = this._shiftY;
  }
}
