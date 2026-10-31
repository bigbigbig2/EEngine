import { hashFloat, hashMix } from "../core/hashMix.js";
import { Node3D } from "../scene/Node3D.js";
import { mat4ExtractFrustumPlanes, mat4Identity, mat4Invert, mat4Multiply } from "../core/math/Mat4.js";

/** Authored projection and a spatial node; view jitter remains runtime state. */
export class Camera extends Node3D {
  readonly viewMatrix = mat4Identity();
  readonly projectionMatrix = mat4Identity();
  readonly viewProjectionMatrix = mat4Identity();
  readonly frustum = new Float32Array(24);
  private _near = 0.1;
  private _far = 2000;
  private _aspect = 1;

  get near(): number {
    return this._near;
  }
  set near(value: number) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new RangeError("Camera near must be positive and finite");
    }
    this._near = value;
  }
  get far(): number {
    return this._far;
  }
  set far(value: number) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new RangeError("Camera far must be positive and finite");
    }
    this._far = value;
  }
  get aspect(): number {
    return this._aspect;
  }
  set aspect(value: number) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new RangeError("Camera aspect must be positive and finite");
    }
    this._aspect = value;
  }
  get isReverseZ(): boolean {
    return true;
  }
  get isInfiniteFar(): boolean {
    return false;
  }

  override copy(other: Node3D): void {
    if (!(other instanceof Camera)) {
      throw new TypeError("Camera.copy requires a Camera");
    }
    super.copy(other);
    this.near = other.near;
    this.far = other.far;
    this.aspect = other.aspect;
    this.update();
  }

  hash(): number {
    return hashMix(hashFloat(this.near), hashFloat(this.far), hashFloat(this.aspect));
  }
  equals(other: Camera): boolean {
    return (
      this.near === other.near &&
      this.far === other.far &&
      this.aspect === other.aspect &&
      Array.from(this.worldMatrix).every((value, index) => value === other.worldMatrix[index])
    );
  }

  updateProjection(): void {}
  updateFrustum(): void {
    mat4ExtractFrustumPlanes(this.frustum, this.viewProjectionMatrix);
  }

  update(): void {
    this.updateMatrices();
    this.updateProjection();
    // Node cameras look along +Z. Apply the existing X/Z view convention after
    // the full affine inverse, not a rigid transpose of a scaled parent.
    if (!mat4Invert(this.viewMatrix, this.worldMatrix)) {
      throw new RangeError("Camera world transform is not invertible");
    }
    for (const index of [0, 4, 8, 12, 2, 6, 10, 14]) {
      this.viewMatrix[index] = -this.viewMatrix[index]!;
    }
    mat4Multiply(this.viewProjectionMatrix, this.projectionMatrix, this.viewMatrix);
    this.updateFrustum();
  }
}
