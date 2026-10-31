import { ChangeSignal } from "../Signal.js";
import { Vec3 } from "./Vec3.js";
import { Quat } from "./Quat.js";
import { mat4FromTRS, mat4Identity } from "./Mat4.js";
import { ReadonlyNumericView } from "./ReadonlyNumericView.js";

type Vector = { readonly x: number; readonly y: number; readonly z: number };
type Quaternion = Vector & { readonly w: number };
export type TransformComponent = "position" | "quaternion" | "scale" | "matrix";

/** Observable authoring components, deliberately not a TypedArray. */
export class TransformVector3 {
  readonly #value: Vec3;
  readonly #write: (x: number, y: number, z: number) => void;

  constructor(value: Vec3, write: (x: number, y: number, z: number) => void) {
    this.#value = value;
    this.#write = write;
    Object.preventExtensions(this);
  }

  get x(): number {
    return this.#value.x;
  }
  set x(value: number) {
    this.set(value, this.y, this.z);
  }
  get y(): number {
    return this.#value.y;
  }
  set y(value: number) {
    this.set(this.x, value, this.z);
  }
  get z(): number {
    return this.#value.z;
  }
  set z(value: number) {
    this.set(this.x, this.y, value);
  }

  set(x: number, y: number, z: number): this {
    this.#write(x, y, z);
    return this;
  }
  setX(value: number): this {
    return this.set(value, this.y, this.z);
  }
  setY(value: number): this {
    return this.set(this.x, value, this.z);
  }
  setZ(value: number): this {
    return this.set(this.x, this.y, value);
  }
  setScalar(value: number): this {
    return this.set(value, value, value);
  }
  copy(value: Vector): this {
    return this.set(value.x, value.y, value.z);
  }
  fromArray(value: ArrayLike<number>, offset = 0): this {
    return this.set(value[offset]!, value[offset + 1]!, value[offset + 2]!);
  }
  toArray(): number[] {
    return [this.x, this.y, this.z];
  }
  *[Symbol.iterator](): IterableIterator<number> {
    yield this.x;
    yield this.y;
    yield this.z;
  }
  clone(): Vec3 {
    return new Vec3(this.x, this.y, this.z);
  }
  equals(value: Vector): boolean {
    return this.x === value.x && this.y === value.y && this.z === value.z;
  }
  distanceTo(value: Vector): number {
    return Math.hypot(this.x - value.x, this.y - value.y, this.z - value.z);
  }
  add(value: Vector): this {
    return this.set(this.x + value.x, this.y + value.y, this.z + value.z);
  }
  multiplyScalar(value: number): this {
    return this.set(this.x * value, this.y * value, this.z * value);
  }
}

/** Quaternion components use the same validated, single-notification write. */
export class TransformQuaternion {
  readonly #value: Quat;
  readonly #write: (x: number, y: number, z: number, w: number) => void;

  constructor(value: Quat, write: (x: number, y: number, z: number, w: number) => void) {
    this.#value = value;
    this.#write = write;
    Object.preventExtensions(this);
  }

  get x(): number {
    return this.#value.x;
  }
  set x(value: number) {
    this.set(value, this.y, this.z, this.w);
  }
  get y(): number {
    return this.#value.y;
  }
  set y(value: number) {
    this.set(this.x, value, this.z, this.w);
  }
  get z(): number {
    return this.#value.z;
  }
  set z(value: number) {
    this.set(this.x, this.y, value, this.w);
  }
  get w(): number {
    return this.#value.w;
  }
  set w(value: number) {
    this.set(this.x, this.y, this.z, value);
  }

  set(x: number, y: number, z: number, w: number): this {
    this.#write(x, y, z, w);
    return this;
  }
  copy(value: Quaternion): this {
    return this.set(value.x, value.y, value.z, value.w);
  }
  fromArray(value: ArrayLike<number>, offset = 0): this {
    return this.set(value[offset]!, value[offset + 1]!, value[offset + 2]!, value[offset + 3]!);
  }
  identity(): this {
    return this.set(0, 0, 0, 1);
  }
  normalize(): this {
    const length = Math.hypot(this.x, this.y, this.z, this.w);
    if (length === 0) {
      throw new RangeError("A zero quaternion has no orientation");
    }
    return this.set(this.x / length, this.y / length, this.z / length, this.w / length);
  }
  clone(): Quat {
    return new Quat(this.x, this.y, this.z, this.w);
  }
}

/** Owned affine transform. Component edits reject matrices that are not TRS. */
export class Transform3D {
  readonly #beforeWrite: (() => void) | undefined;
  constructor(beforeWrite?: () => void) {
    this.#beforeWrite = beforeWrite;
  }
  readonly #position = new Vec3();
  readonly #quaternion = new Quat();
  readonly #scale = new Vec3(1, 1, 1);
  readonly #matrix = mat4Identity();
  readonly #candidate = new Float32Array(16);
  readonly #matrixView = new ReadonlyNumericView(this.#matrix);
  readonly #positionView = new TransformVector3(this.#position, (x, y, z) =>
    this.writeVector(this.#position, x, y, z)
  );
  readonly #scaleView = new TransformVector3(this.#scale, (x, y, z) =>
    this.writeVector(this.#scale, x, y, z)
  );
  readonly #quaternionView = new TransformQuaternion(this.#quaternion, (x, y, z, w) => {
    this.#beforeWrite?.();
    this.requireTrs();
    this.requireFinite([x, y, z, w]);
    if (Math.hypot(x, y, z, w) === 0) {
      throw new RangeError("A zero quaternion has no orientation");
    }
    if (
      x === this.#quaternion.x &&
      y === this.#quaternion.y &&
      z === this.#quaternion.z &&
      w === this.#quaternion.w
    ) {
      return;
    }
    mat4FromTRS(this.#candidate, this.#position, { x, y, z, w }, this.#scale);
    this.requireFinite(this.#candidate);
    this.#quaternion.set(x, y, z, w);
    this.commitTrs("quaternion");
  });
  #isTrs = true;
  readonly onChanged = new ChangeSignal<TransformComponent>();

  get position(): TransformVector3 {
    return this.#positionView;
  }
  get quaternion(): TransformQuaternion {
    return this.#quaternionView;
  }
  get scale(): TransformVector3 {
    return this.#scaleView;
  }
  get matrix(): ReadonlyNumericView {
    return this.#matrixView;
  }
  get isTrs(): boolean {
    return this.#isTrs;
  }

  private requireFinite(values: ArrayLike<number>): void {
    for (let index = 0; index < values.length; index++) {
      if (!Number.isFinite(Math.fround(values[index]!))) {
        throw new RangeError("Transform must contain finite float32 values");
      }
    }
  }

  private requireTrs(): void {
    if (!this.#isTrs) {
      throw new Error("Affine matrix is not representable as TRS; replace the matrix explicitly");
    }
  }

  private writeVector(target: Vec3, x: number, y: number, z: number): void {
    this.#beforeWrite?.();
    this.requireTrs();
    this.requireFinite([x, y, z]);
    if (target.x === x && target.y === y && target.z === z) {
      return;
    }
    const next = { x, y, z };
    mat4FromTRS(
      this.#candidate,
      target === this.#position ? next : this.#position,
      this.#quaternion,
      target === this.#scale ? next : this.#scale
    );
    this.requireFinite(this.#candidate);
    target.set(x, y, z);
    this.commitTrs(target === this.#position ? "position" : "scale");
  }

  private commitTrs(component: TransformComponent): void {
    this.#matrix.set(this.#candidate);
    this.onChanged.send1(component);
  }

  /** Atomically replace all components, including a valid zero-scale TRS. */
  setTrs(position: Vector, quaternion: Quaternion, scale: Vector): this {
    this.#beforeWrite?.();
    this.requireFinite([
      position.x,
      position.y,
      position.z,
      quaternion.x,
      quaternion.y,
      quaternion.z,
      quaternion.w,
      scale.x,
      scale.y,
      scale.z
    ]);
    if (Math.hypot(quaternion.x, quaternion.y, quaternion.z, quaternion.w) === 0)
      throw new RangeError("A zero quaternion has no orientation");
    mat4FromTRS(this.#candidate, position, quaternion, scale);
    this.requireFinite(this.#candidate);
    this.#position.copy(position);
    this.#quaternion.copy(quaternion);
    this.#scale.copy(scale);
    this.#isTrs = true;
    this.commitTrs("matrix");
    return this;
  }

  setMatrix(input: ArrayLike<number>): this {
    this.#beforeWrite?.();
    if (input.length !== 16) {
      throw new RangeError("Transform matrix must have 16 entries");
    }
    this.requireFinite(input);
    if (input[3] !== 0 || input[7] !== 0 || input[11] !== 0 || input[15] !== 1) {
      throw new RangeError("Node transform must be affine");
    }
    if (this.#matrix.every((value, index) => value === Math.fround(input[index]!))) {
      return this;
    }
    // Recompose before permitting TRS edits: shear remains an exact matrix.
    const m = Float32Array.from(input);
    let sx = Math.hypot(m[0]!, m[1]!, m[2]!);
    const sy = Math.hypot(m[4]!, m[5]!, m[6]!);
    const sz = Math.hypot(m[8]!, m[9]!, m[10]!);
    const determinant =
      m[0]! * (m[5]! * m[10]! - m[9]! * m[6]!) -
      m[4]! * (m[1]! * m[10]! - m[9]! * m[2]!) +
      m[8]! * (m[1]! * m[6]! - m[5]! * m[2]!);
    if (determinant < 0) {
      sx = -sx;
    }
    this.#position.set(m[12]!, m[13]!, m[14]!);
    this.#scale.set(sx, sy, sz);
    this.#isTrs = sx !== 0 && sy !== 0 && sz !== 0;
    if (this.#isTrs) {
      this.#quaternion.__setFromRotationMatrix(
        m[0]! / sx,
        m[4]! / sy,
        m[8]! / sz,
        m[1]! / sx,
        m[5]! / sy,
        m[9]! / sz,
        m[2]! / sx,
        m[6]! / sy,
        m[10]! / sz
      );
      this.#quaternion.normalize();
      const rebuilt = mat4FromTRS(new Float32Array(16), this.#position, this.#quaternion, this.#scale);
      this.#isTrs = rebuilt.every(
        (value, index) => Math.abs(value - m[index]!) <= 2e-6 * Math.max(1, Math.abs(m[index]!))
      );
    }
    this.#matrix.set(m);
    this.onChanged.send1("matrix");
    return this;
  }

  copy(other: { readonly matrix: ArrayLike<number> }): this {
    this.#beforeWrite?.();
    if (other instanceof Transform3D) {
      if (this === other) {
        return this;
      }
      this.#position.copy(other.#position);
      this.#quaternion.copy(other.#quaternion);
      this.#scale.copy(other.#scale);
      this.#isTrs = other.#isTrs;
      this.#matrix.set(other.#matrix);
      this.onChanged.send1("matrix");
      return this;
    }
    return this.setMatrix(other.matrix);
  }
  clone(): Transform3D {
    return new Transform3D().copy(this);
  }

  lookAt(target: Vector, up: Vector = { x: 0, y: 1, z: 0 }): void {
    this.requireTrs();
    const x = target.x - this.#position.x,
      y = target.y - this.#position.y,
      z = target.z - this.#position.z;
    if (x === 0 && y === 0 && z === 0) {
      return;
    }
    const rotation = new Quat()._lookRotation(x, y, z, up.x, up.y, up.z);
    this.quaternion.copy(rotation);
  }

  get forward(): Vec3 {
    return new Vec3(this.#matrix[8]!, this.#matrix[9]!, this.#matrix[10]!).normalize();
  }
  get right(): Vec3 {
    return new Vec3(this.#matrix[0]!, this.#matrix[1]!, this.#matrix[2]!).normalize();
  }
}
