/**
 * Mesh：负责场景节点、层级关系或可渲染对象管理。
 */

import { Node3D } from "./Node3D.js";
import { Geometry } from "../geometry/Geometry.js";
import type { Material } from "../material/Material.js";
import { mat4TransformAABB, mat4TransformPoint } from "../core/math/Mat4.js";
import { deepOrRefEquals } from "../core/math/mathUtils.js";
import { ChangeSignal } from "../core/Signal.js";
import type { OctahedralImpostorHandle } from "../render/foliage/OctahedralImpostorAtlas.js";

export class Mesh extends Node3D {
  declare isMesh: boolean;
  private _geometry: Geometry | undefined;
  private _material: Material | undefined;
  private _impostor: OctahedralImpostorHandle | undefined;
  private _castShadow = true;
  private _receiveShadow = true;
  readonly onShadowSemanticsChanged = new ChangeSignal<Mesh>();
  get impostor(): OctahedralImpostorHandle | undefined {
    return this._impostor;
  }
  set impostor(value: OctahedralImpostorHandle | undefined) {
    if (this._impostor === value) {
      return;
    }
    this._impostor = value;
    this.#version++;
    this.onShadowSemanticsChanged.send1(this);
  }
  get castShadow(): boolean {
    return this._castShadow;
  }
  set castShadow(value: boolean) {
    if (typeof value !== "boolean") {
      throw new TypeError("Mesh.castShadow must be boolean");
    }
    if (this._castShadow === value) {
      return;
    }
    this._castShadow = value;
    this.#version++;
    this.onShadowSemanticsChanged.send1(this);
  }
  get receiveShadow(): boolean {
    return this._receiveShadow;
  }
  set receiveShadow(value: boolean) {
    if (typeof value !== "boolean") {
      throw new TypeError("Mesh.receiveShadow must be boolean");
    }
    if (this._receiveShadow === value) {
      return;
    }
    this._receiveShadow = value;
    this.#version++;
    this.onShadowSemanticsChanged.send1(this);
  }
  readonly onGeometryChanged = new ChangeSignal<Mesh>();
  readonly onMaterialChanged = new ChangeSignal<Mesh>();
  readonly #boundingBox = new Float32Array(6);
  readonly #boundingSphere = new Float32Array(4);
  #version = 0;

  get bounding_box(): Float32Array {
    void this.worldMatrix;
    return this.#boundingBox;
  }

  get bounding_sphere(): Float32Array {
    void this.worldMatrix;
    return this.#boundingSphere;
  }

  constructor(geometry?: Geometry, material?: Material) {
    super();
    if (geometry) {
      this.geometry = geometry;
    }
    if (material) {
      this.material = material;
    }
  }

  get version(): number {
    return this.#version;
  }

  get geometry(): Geometry {
    return this._geometry!;
  }

  set geometry(value: Geometry) {
    if (!(value instanceof Geometry)) {
      throw new TypeError("Mesh.geometry requires an owned Geometry version");
    }
    if (this._geometry === value) return;
    this._geometry = value;
    this.#version++;
    this.updateBoundsBasic();
    this.onGeometryChanged.send1(this);
  }

  get material(): Material {
    return this._material!;
  }

  set material(value: Material) {
    if (this._material === value) return;
    this._material = value;
    this.#version++;
    this.onMaterialChanged.send1(this);
  }

  set needsUpdate(v: boolean) {
    if (v) this.#version++;
  }

  static from(
    geometry: Geometry,
    material: Material,
    transform?: Float32Array | number[] | ArrayLike<number>
  ): Mesh {
    const r = new Mesh();
    r.geometry = geometry;
    r.material = material;
    if (transform !== undefined) {
      r.setLocalMatrix(transform);
    }
    r.updateMatrices();
    return r;
  }

  override copy(other: Mesh): void {
    if (this === other) return;
    super.copy(other);
    this.geometry = other.geometry;
    this.material = other.material;
    this.impostor = other.impostor;
    this.castShadow = other.castShadow;
    this.receiveShadow = other.receiveShadow;
    this.name = other.name;
    this.#version++;
  }

  equals(other: Mesh): boolean {
    return (
      this.name === other.name &&
      deepOrRefEquals(this.geometry, other.geometry) &&
      deepOrRefEquals(this.material, other.material) &&
      Array.from(this.worldMatrix).every((value, index) => value === other.worldMatrix[index])
    );
  }

  protected override onWorldMatrixUpdated(): void {
    if (this._geometry) {
      this.updateBoundsBasic();
    }
    this.#version++;
  }

  updateBoundsBasic(): void {
    const geo = this.geometry;
    const m = this.worldMatrix;
    mat4TransformAABB(this.#boundingBox, geo.bounds.box, m);

    const sc = geo.bounds.sphere;
    const center = { x: sc[0]!, y: sc[1]!, z: sc[2]! };
    const out = { x: 0, y: 0, z: 0 };
    mat4TransformPoint(out, m, center);
    // sqrt(||A||1 * ||A||inf) bounds the spectral norm even for affine shear.
    const columnSum = Math.max(
      Math.abs(m[0]!) + Math.abs(m[1]!) + Math.abs(m[2]!),
      Math.abs(m[4]!) + Math.abs(m[5]!) + Math.abs(m[6]!),
      Math.abs(m[8]!) + Math.abs(m[9]!) + Math.abs(m[10]!)
    );
    const rowSum = Math.max(
      Math.abs(m[0]!) + Math.abs(m[4]!) + Math.abs(m[8]!),
      Math.abs(m[1]!) + Math.abs(m[5]!) + Math.abs(m[9]!),
      Math.abs(m[2]!) + Math.abs(m[6]!) + Math.abs(m[10]!)
    );
    const rScale = Math.sqrt(columnSum * rowSum);
    this.#boundingSphere[0] = out.x;
    this.#boundingSphere[1] = out.y;
    this.#boundingSphere[2] = out.z;
    this.#boundingSphere[3] = sc[3]! * rScale;
  }
}

Object.assign(Mesh.prototype, { isMesh: true });
