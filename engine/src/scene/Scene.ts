/**
 * 场景根对象：组织节点树、灯光和可渲染对象，并触发全局变换更新。
 */

import { ChangeSignal } from "../core/Signal.js";
import { Node3D, type NodeReparentEvent } from "./Node3D.js";
import { hashFloat } from "../core/hashMix.js";
import { arrayRemoveFirst, arrayShallowEquals } from "../core/arrayUtils.js";
import { fmax, fmin } from "../core/math/mathUtils.js";
import { Vec3 } from "../core/math/Vec3.js";
import type { Mesh } from "./Mesh.js";
import type { Light } from "../light/Light.js";
import type { Material } from "../material/Material.js";
import type { StandardMaterial } from "../material/StandardMaterial.js";
import { DrawSide, TransparencyMode } from "../material/enums.js";
import type { ModelInstance } from "./ModelInstance.js";
import type { ModelDeformationPrimitiveDefinition } from "../assets/ModelDefinition.js";
import type { Texture } from "../texture/Texture.js";
import { SceneChangeSet, type SceneChangeSnapshot } from "./SceneChangeSet.js";
import type { RenderSource } from "./RenderSource.js";
import { PhysicalEnvironmentInput } from "../render/environment/PhysicalEnvironmentState.js";
import { FoliageWindInput } from "../render/foliage/WindState.js";
import {
  DEFAULT_GROUND_COVER_MAX_INSTANCES,
  MAX_GROUND_COVER_INSTANCES,
  MAX_GROUND_COVER_LAYERS,
  type GroundCoverLayer,
  type GroundCoverSurface
} from "../render/foliage/GroundCover.js";
import {
  createDefaultContactShadowSettings,
  type ContactShadowSettings
} from "../render/lighting/SunShadowPass.js";
import { WeatherController } from "../render/environment/WeatherController.js";
import { PostProcessState } from "../render/post/PostProcessSettings.js";

function max2(e: number, t: number): number {
  return fmax(e, t);
}

export function aabbSetFromTransformedPositions(
  out: SceneAABB,
  positions: ArrayLike<number>,
  floatCount: number,
  matrix: ArrayLike<number>
): void {
  let s = Number.POSITIVE_INFINITY;
  let a = Number.POSITIVE_INFINITY;
  let i = Number.POSITIVE_INFINITY;
  let o = Number.NEGATIVE_INFINITY;
  let _ = Number.NEGATIVE_INFINITY;
  let c = Number.NEGATIVE_INFINITY;
  const r = matrix;
  for (let e = 0; e < floatCount; e += 3) {
    const n = positions[e]!;
    const d = positions[e + 1]!;
    const u = positions[e + 2]!;
    const l = 1 / (r[3]! * n + r[7]! * d + r[11]! * u + r[15]!);
    const f = (r[0]! * n + r[4]! * d + r[8]! * u + r[12]!) * l;
    const h = (r[1]! * n + r[5]! * d + r[9]! * u + r[13]!) * l;
    const m = (r[2]! * n + r[6]! * d + r[10]! * u + r[14]!) * l;
    s = fmin(f, s);
    a = fmin(h, a);
    i = fmin(m, i);
    o = fmax(f, o);
    _ = fmax(h, _);
    c = fmax(m, c);
  }
  out.setBounds(s, a, i, o, _, c);
}

function distanceAbovePlane(
  e: number,
  t: number,
  n: number,
  r: number,
  s: number,
  a: number,
  i: number,
  o: number,
  _: number,
  c: number
): number {
  return r + e * (e > 0 ? o : s) + t * (t > 0 ? _ : a) + n * (n > 0 ? c : i);
}

function planeSide(
  e: number,
  t: number,
  n: number,
  r: number,
  s: number,
  a: number,
  i: number,
  o: number,
  _: number,
  c: number
): number {
  let d: number;
  let u: number;
  let l: number;
  let f: number;
  let h: number;
  let g: number;
  if (e > 0) {
    d = s;
    f = o;
  } else {
    d = o;
    f = s;
  }
  if (t > 0) {
    u = a;
    h = _;
  } else {
    u = _;
    h = a;
  }
  if (n > 0) {
    l = i;
    g = c;
  } else {
    l = c;
    g = i;
  }
  const p = -r;
  const nearDot = f * e + h * t + g * n;
  const farDot = e * d + t * u + n * l;
  if (nearDot < p) return -2;
  if (farDot >= p) return 2;
  return 0;
}

function transformAabbByMatrix4(out: number[], src: ArrayLike<number>, m: ArrayLike<number>): void {
  out[0] = out[3] = m[12]!;
  out[1] = out[4] = m[13]!;
  out[2] = out[5] = m[14]!;
  for (let r = 0; r < 3; r++) {
    for (let s = 0; s < 3; s++) {
      const a = m[r + 4 * s]!;
      const i = a * src[s]!;
      const o = a * src[s + 3]!;
      if (i < o) {
        out[r]! += i;
        out[r + 3]! += o;
      } else {
        out[r]! += o;
        out[r + 3]! += i;
      }
    }
  }
}

export class SceneAABB {
  declare readonly isAABB3: true;
  declare readonly length: 6;
  x0!: number;
  y0!: number;
  z0!: number;
  x1!: number;
  y1!: number;
  z1!: number;

  constructor(e = 0, t = 0, n = 0, r = 0, s = 0, a = 0) {
    this.setBounds(e, t, n, r, s, a);
  }

  get 0(): number {
    return this.x0;
  }
  set 0(e: number) {
    this.x0 = e;
  }
  get 1(): number {
    return this.y0;
  }
  set 1(e: number) {
    this.y0 = e;
  }
  get 2(): number {
    return this.z0;
  }
  set 2(e: number) {
    this.z0 = e;
  }
  get 3(): number {
    return this.x1;
  }
  set 3(e: number) {
    this.x1 = e;
  }
  get 4(): number {
    return this.y1;
  }
  set 4(e: number) {
    this.y1 = e;
  }
  get 5(): number {
    return this.z1;
  }
  set 5(e: number) {
    this.z1 = e;
  }

  *[Symbol.iterator](): Generator<number> {
    yield this.x0;
    yield this.y0;
    yield this.z0;
    yield this.x1;
    yield this.y1;
    yield this.z1;
  }

  setBounds(e: number, t: number, n: number, r: number, s: number, a: number): void {
    this.x0 = e;
    this.y0 = t;
    this.z0 = n;
    this.x1 = r;
    this.y1 = s;
    this.z1 = a;
  }

  setBoundsUnordered(e: number, t: number, n: number, r: number, s: number, a: number): void {
    let i: number;
    let o: number;
    let _: number;
    let c: number;
    let d: number;
    let u: number;
    if (e < r) {
      i = e;
      c = r;
    } else {
      i = r;
      c = e;
    }
    if (t < s) {
      o = t;
      d = s;
    } else {
      o = s;
      d = t;
    }
    if (n < a) {
      _ = n;
      u = a;
    } else {
      _ = a;
      u = n;
    }
    this.setBounds(i, o, _, c, d, u);
  }

  setNegativelyInfiniteBounds(): void {
    this.setBounds(
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.NEGATIVE_INFINITY
    );
  }

  setInfiniteBounds(): void {
    this.setBounds(
      Number.NEGATIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY
    );
  }

  copy(e: { x0: number; y0: number; z0: number; x1: number; y1: number; z1: number }): void {
    this.setBounds(e.x0, e.y0, e.z0, e.x1, e.y1, e.z1);
  }

  clone(): SceneAABB {
    const e = new SceneAABB();
    e.copy(this);
    return e;
  }

  equals(e: { x0: number; y0: number; z0: number; x1: number; y1: number; z1: number }): boolean {
    return this._equals(e.x0, e.y0, e.z0, e.x1, e.y1, e.z1);
  }

  _equals(e: number, t: number, n: number, r: number, s: number, a: number): boolean {
    return this.x0 === e && this.y0 === t && this.z0 === n && this.x1 === r && this.y1 === s && this.z1 === a;
  }

  expandToFit(other: SceneAABB): boolean {
    return this._expandToFit(other.x0, other.y0, other.z0, other.x1, other.y1, other.z1);
  }

  union(e: { x0: number; y0: number; z0: number; x1: number; y1: number; z1: number }): void {
    this._expandToFit(e.x0, e.y0, e.z0, e.x1, e.y1, e.z1);
  }

  _expandToFit(e: number, t: number, n: number, r: number, s: number, a: number): boolean {
    let i = false;
    if (e < this.x0) {
      this.x0 = e;
      i = true;
    }
    if (t < this.y0) {
      this.y0 = t;
      i = true;
    }
    if (n < this.z0) {
      this.z0 = n;
      i = true;
    }
    if (r > this.x1) {
      this.x1 = r;
      i = true;
    }
    if (s > this.y1) {
      this.y1 = s;
      i = true;
    }
    if (a > this.z1) {
      this.z1 = a;
      i = true;
    }
    return i;
  }

  _expandToFitPoint(e: number, t: number, n: number): boolean {
    let r = false;
    if (e < this.x0) {
      this.x0 = e;
      r = true;
    }
    if (t < this.y0) {
      this.y0 = t;
      r = true;
    }
    if (n < this.z0) {
      this.z0 = n;
      r = true;
    }
    if (e > this.x1) {
      this.x1 = e;
      r = true;
    }
    if (t > this.y1) {
      this.y1 = t;
      r = true;
    }
    if (n > this.z1) {
      this.z1 = n;
      r = true;
    }
    return r;
  }

  containsBox(e: { x0: number; y0: number; z0: number; x1: number; y1: number; z1: number }): boolean {
    return this._containsBox(e.x0, e.y0, e.z0, e.x1, e.y1, e.z1);
  }

  _containsBox(e: number, t: number, n: number, r: number, s: number, a: number): boolean {
    return e >= this.x0 && t >= this.y0 && n >= this.z0 && r <= this.x1 && s <= this.y1 && a <= this.z1;
  }

  containsPointWithTolerance(e: number, t: number, n: number, r: number): boolean {
    return !(
      e + r < this.x0 ||
      e - r > this.x1 ||
      t + r < this.y0 ||
      t - r > this.y1 ||
      n + r < this.z0 ||
      n - r > this.z1
    );
  }

  getExtentsX(): number {
    return this.x1 - this.x0;
  }
  get width(): number {
    return this.getExtentsX();
  }
  getExtentsY(): number {
    return this.y1 - this.y0;
  }
  get height(): number {
    return this.getExtentsY();
  }
  getExtentsZ(): number {
    return this.z1 - this.z0;
  }
  get depth(): number {
    return this.getExtentsZ();
  }

  getHalfExtentsX(): number {
    return this.getExtentsX() / 2;
  }
  getHalfExtentsY(): number {
    return this.getExtentsY() / 2;
  }
  getHalfExtentsZ(): number {
    return this.getExtentsZ() / 2;
  }

  getExtents(e: Vec3 = new Vec3()): Vec3 {
    e.set(this.width, this.height, this.depth);
    return e;
  }

  getCenterX(): number {
    return 0.5 * (this.x0 + this.x1);
  }
  get centerX(): number {
    return this.getCenterX();
  }
  getCenterY(): number {
    return 0.5 * (this.y0 + this.y1);
  }
  get centerY(): number {
    return this.getCenterY();
  }
  getCenterZ(): number {
    return 0.5 * (this.z0 + this.z1);
  }
  get centerZ(): number {
    return this.getCenterZ();
  }

  getCenter(e: Vec3 = new Vec3()): Vec3 {
    e.set(this.getCenterX(), this.getCenterY(), this.getCenterZ());
    return e;
  }

  computeVolume(): number {
    return this.getExtentsX() * this.getExtentsY() * this.getExtentsZ();
  }

  computeSurfaceArea(): number {
    const dx = this.getExtentsX();
    const dy = this.getExtentsY();
    const dz = this.getExtentsZ();
    return 2 * (dx * dy + dx * dz + dy * dz);
  }

  getSurfaceArea(): number {
    return this.computeSurfaceArea();
  }

  _translate(e: number, t: number, n: number): void {
    this.setBounds(this.x0 + e, this.y0 + t, this.z0 + n, this.x1 + e, this.y1 + t, this.z1 + n);
  }

  grow(e: number): void {
    this.x0 -= e;
    this.y0 -= e;
    this.z0 -= e;
    this.x1 += e;
    this.y1 += e;
    this.z1 += e;
  }

  writeToArray(e: number[] = [], t = 0): number[] {
    e[t] = this.x0;
    e[t + 1] = this.y0;
    e[t + 2] = this.z0;
    e[t + 3] = this.x1;
    e[t + 4] = this.y1;
    e[t + 5] = this.z1;
    return e;
  }

  readFromArray(e: ArrayLike<number>, t = 0): void {
    this.setBounds(e[t]!, e[t + 1]!, e[t + 2]!, e[t + 3]!, e[t + 4]!, e[t + 5]!);
  }

  getCorners(e: number[] | Float32Array | Float64Array): void {
    const n = this.x0;
    const r = this.y0;
    const s = this.z0;
    const a = this.x1;
    const i = this.y1;
    const o = this.z1;
    e[0] = n;
    e[1] = r;
    e[2] = s;
    e[3] = a;
    e[4] = r;
    e[5] = s;
    e[6] = n;
    e[7] = i;
    e[8] = s;
    e[9] = a;
    e[10] = i;
    e[11] = s;
    e[12] = n;
    e[13] = r;
    e[14] = o;
    e[15] = a;
    e[16] = r;
    e[17] = o;
    e[18] = n;
    e[19] = i;
    e[20] = o;
    e[21] = a;
    e[22] = i;
    e[23] = o;
  }

  traverseCorners(e: (x: number, y: number, z: number) => void, t?: unknown): void {
    const n = this.x0;
    const r = this.y0;
    const s = this.z0;
    const a = this.x1;
    const i = this.y1;
    const o = this.z1;
    e.call(t, n, r, s);
    e.call(t, n, r, o);
    e.call(t, n, i, s);
    e.call(t, n, i, o);
    e.call(t, a, r, s);
    e.call(t, a, r, o);
    e.call(t, a, i, s);
    e.call(t, a, i, o);
  }

  fromJSON(e: { x0: number; y0: number; z0: number; x1: number; y1: number; z1: number }): void {
    this.setBounds(e.x0, e.y0, e.z0, e.x1, e.y1, e.z1);
  }

  toJSON(): {
    x0: number;
    y0: number;
    z0: number;
    x1: number;
    y1: number;
    z1: number;
  } {
    return {
      x0: this.x0,
      y0: this.y0,
      z0: this.z0,
      x1: this.x1,
      y1: this.y1,
      z1: this.z1
    };
  }

  toString(): string {
    return `AABB3{ min:[${this.x0},${this.y0},${this.z0}], max:[${this.x1},${this.y1},${this.z1}] }`;
  }

  distanceToPoint2(e: number, t: number, n: number): number {
    const c = this.y0 - t;
    const d = t - this.y1;
    const u = this.z0 - n;
    const l = n - this.z1;
    let f = max2(this.x0 - e, e - this.x1);
    let h = max2(c, d);
    let m = max2(u, l);
    const g = Math.max(f, h, m);
    if (g > 0) {
      f = max2(f, 0);
      h = max2(h, 0);
      m = max2(m, 0);
      return f * f + h * h + m * m;
    }
    return -g * g;
  }

  distanceToBox(e: { x0: number; y0: number; z0: number; x1: number; y1: number; z1: number }): number {
    return this._distanceToBox(e.x0, e.y0, e.z0, e.x1, e.y1, e.z1);
  }

  _distanceToBox(e: number, t: number, n: number, r: number, s: number, a: number): number {
    const l = t - this.y1;
    const f = this.y0 - s;
    const h = n - this.z1;
    const m = this.z0 - a;
    const g = Math.max(e - this.x1, this.x0 - r);
    const p = Math.max(l, f);
    const v = Math.max(h, m);
    const A = Math.sqrt(g * g + p * p + v * v);
    return g < 0 && p < 0 && v < 0 ? -A : A;
  }

  costForInclusion(e: { x0: number; y0: number; z0: number; x1: number; y1: number; z1: number }): number {
    return this._costForInclusion(e.x0, e.y0, e.z0, e.x1, e.y1, e.z1);
  }

  _costForInclusion(e: number, t: number, n: number, r: number, s: number, a: number): number {
    let i = 0;
    let o = 0;
    let _ = 0;
    const c = this.x0;
    const d = this.y0;
    const u = this.z0;
    const l = this.x1;
    const f = this.y1;
    const h = this.z1;
    if (c > e) i += c - e;
    if (l < r) i += r - l;
    if (d > t) o += d - t;
    if (f < s) o += s - f;
    if (u > n) _ += u - n;
    if (h < a) _ += a - h;
    const m = l - c;
    const g = f - d;
    const p = h - u;
    return i * (g + p) + o * (m + p) + _ * (m + g);
  }

  computeDistanceAbovePlane(e: number, t: number, n: number, r: number): number {
    return distanceAbovePlane(e, t, n, r, this.x0, this.y0, this.z0, this.x1, this.y1, this.z1);
  }

  _isBelowPlane(e: number, t: number, n: number, r: number): boolean {
    return this.computeDistanceAbovePlane(e, t, n, r) < 0;
  }

  isBelowPlane(e: { normal: { x: number; y: number; z: number }; constant: number }): boolean {
    const t = e.normal;
    return this._isBelowPlane(t.x, t.y, t.z, e.constant);
  }

  computePlaneSide(e: { normal: { x: number; y: number; z: number }; constant: number }): number {
    const t = e.normal;
    return planeSide(t.x, t.y, t.z, e.constant, this.x0, this.y0, this.z0, this.x1, this.y1, this.z1);
  }

  intersectSpace(e: ArrayLike<{ normal: { x: number; y: number; z: number }; constant: number }>): boolean {
    const n = e.length;
    for (let t = 0; t < n; t++) {
      if (this.isBelowPlane(e[t]!)) return false;
    }
    return true;
  }

  intersectFrustum(e: {
    planes: ArrayLike<{
      normal: { x: number; y: number; z: number };
      constant: number;
    }>;
  }): boolean {
    const t = e.planes;
    for (let i = 0; i < 6; i++) {
      if (this.isBelowPlane(t[i]!)) return false;
    }
    return true;
  }

  intersectFrustumDegree(e: {
    planes: ArrayLike<{
      normal: { x: number; y: number; z: number };
      constant: number;
    }>;
  }): number {
    const t = e.planes;
    let r = 2;
    for (let n = 0; n < 6; n++) {
      const side = this.computePlaneSide(t[n]!);
      if (side < 0) return 0;
      if (side === 0) r = 1;
    }
    return r;
  }

  intersectFrustum_array(e: ArrayLike<number>): boolean {
    for (let o = 0; o < 24; o += 4) {
      if (
        distanceAbovePlane(
          e[o]!,
          e[o + 1]!,
          e[o + 2]!,
          e[o + 3]!,
          this.x0,
          this.y0,
          this.z0,
          this.x1,
          this.y1,
          this.z1
        ) < 0
      ) {
        return false;
      }
    }
    return true;
  }

  intersectFrustumDegree_array(e: ArrayLike<number>): number {
    let o = 2;
    for (let _ = 0; _ < 24; _ += 4) {
      const c = planeSide(
        e[_]!,
        e[_ + 1]!,
        e[_ + 2]!,
        e[_ + 3]!,
        this.x0,
        this.y0,
        this.z0,
        this.x1,
        this.y1,
        this.z1
      );
      if (c < 0) return 0;
      if (c === 0) o = 1;
    }
    return o;
  }

  applyMatrix4(e: ArrayLike<number>): void {
    const t: number[] = [];
    const n: number[] = [];
    this.writeToArray(t, 0);
    transformAabbByMatrix4(n, t, e);
    this.readFromArray(n, 0);
  }

  hash(): number {
    const t = this.length;
    let n = t;
    for (let r = 0; r < t; r++) {
      n = (n << 5) - n + hashFloat(this[r as 0 | 1 | 2 | 3 | 4 | 5]);
      n |= 0;
    }
    return n;
  }

  intersectRay(e: number, t: number, n: number, r: number, s: number, a: number): boolean {
    const ox = e;
    const oy = t;
    const oz = n;
    const dx = r;
    const dy = s;
    const dz = a;
    const x0 = this.x0;
    const y0 = this.y0;
    const z0 = this.z0;
    const y1 = this.y1;
    const z1 = this.z1;
    const l = 0.5 * (this.x1 - x0);
    const f = ox - (x0 + l);
    if (f * dx >= 0 && Math.abs(f) > l) return false;
    const h = 0.5 * (y1 - y0);
    const m = oy - (y0 + h);
    if (m * dy >= 0 && Math.abs(m) > h) return false;
    const g = 0.5 * (z1 - z0);
    const p = oz - (z0 + g);
    if (p * dz >= 0 && Math.abs(p) > g) return false;
    const v = Math.abs(dy);
    const A = Math.abs(dz);
    if (Math.abs(dy * p - dz * m) > h * A + g * v) return false;
    const b = Math.abs(dx);
    if (Math.abs(dz * f - dx * p) > l * A + g * b) return false;
    return Math.abs(dx * m - dy * f) <= l * v + h * b;
  }

  intersectSegment(e: number, t: number, n: number, r: number, s: number, a: number): boolean {
    const i = e;
    const o = t;
    const _ = n;
    const c = r;
    const d = s;
    const u = a;
    const x0 = this.x0;
    const y0 = this.y0;
    const z0 = this.z0;
    const y1 = this.y1;
    const z1 = this.z1;
    const v = 0.5 * (c - i);
    const l = (this.x1 - x0) / 2;
    const w = x0 + l;
    const m = 0.5 * (c + i) - w;
    const B = Math.abs(v);
    if (Math.abs(m) > l + B) return false;
    const A = 0.5 * (d - o);
    const f = (y1 - y0) / 2;
    const x = y0 + f;
    const g = 0.5 * (d + o) - x;
    const P = Math.abs(A);
    if (Math.abs(g) > f + P) return false;
    const b = 0.5 * (u - _);
    const h = (z1 - z0) / 2;
    const y = z0 + h;
    const p = 0.5 * (u + _) - y;
    const z = Math.abs(b);
    if (Math.abs(p) > h + z) return false;
    let E = A * p - b * g;
    if (Math.abs(E) > f * z + h * P) return false;
    E = b * m - v * p;
    if (Math.abs(E) > l * z + h * B) return false;
    E = v * g - A * m;
    return !(Math.abs(E) > l * P + f * B);
  }

  threeContainsBox(e: {
    min: { x: number; y: number; z: number };
    max: { x: number; y: number; z: number };
  }): boolean {
    const t = e.min;
    const n = e.max;
    return this._containsBox(t.x, t.y, t.z, n.x, n.y, n.z);
  }
}

export interface SceneAABB {
  toArray(e?: number[], t?: number): number[];
  fromArray(e: ArrayLike<number>, t?: number): void;
}

Object.assign(SceneAABB.prototype, {
  isAABB3: true,
  length: 6,
  toArray: SceneAABB.prototype.writeToArray,
  fromArray: SceneAABB.prototype.readFromArray
});

export class SceneInstances {
  private readonly _nodes: Node3D[] = [];
  private readonly _nodeSet = new Set<Node3D>();
  private _nodesView: readonly Node3D[] | null = null;
  private _version = 0;
  private _meshCache: readonly Mesh[] = Object.freeze([]);
  private _meshCacheVersion = -1;
  private _matCache: readonly Material[] = Object.freeze([]);
  private _matCacheVersion = -1;

  get version(): number {
    return this._version;
  }

  set needsUpdate(v: boolean) {
    if (v) this._version++;
  }

  get nodes(): readonly Node3D[] {
    return (this._nodesView ??= Object.freeze(this._nodes.slice()));
  }

  get instances(): readonly Mesh[] {
    if (this._meshCacheVersion !== this._version) {
      const out: Mesh[] = [];
      for (const n of this._nodes) {
        if ((n as Mesh).isMesh === true) out.push(n as Mesh);
      }
      this._meshCache = Object.freeze(out);
      this._meshCacheVersion = this._version;
    }
    return this._meshCache;
  }

  get materials(): readonly Material[] {
    if (this._matCacheVersion !== this._version) {
      const set = new Set<Material>();
      for (const m of this.instances) set.add(m.material);
      this._matCache = Object.freeze(Array.from(set));
      this._matCacheVersion = this._version;
    }
    return this._matCache;
  }

  get bounding_box(): SceneAABB {
    const e = new SceneAABB();
    e.setNegativelyInfiniteBounds();
    const t = this.instances;
    for (let r = 0; r < t.length; r++) {
      const box = new SceneAABB(...t[r]!.bounding_box);
      if (box.width === 0 && box.height === 0 && box.depth === 0) continue;
      e.expandToFit(box);
    }
    return e;
  }

  computeTriangleCount(): number {
    let e = 0;
    const t = this.instances;
    for (let r = 0; r < t.length; r++) {
      e += t[r]!.geometry.getIndexCount() / 3;
    }
    return e;
  }

  add(node: Node3D): void {
    if (this._nodeSet.has(node)) return;
    this._nodeSet.add(node);
    this._nodes.push(node);
    this._nodesView = null;
    this._version++;
  }

  remove(node: Node3D): boolean {
    const t = arrayRemoveFirst(this._nodes, node);
    if (t) {
      this._nodeSet.delete(node);
      this._nodesView = null;
      this._version++;
    }
    return t;
  }

  has(node: Node3D): boolean {
    return this._nodeSet.has(node);
  }

  hash(): number {
    return 0;
  }

  equals(other: SceneInstances): boolean {
    return arrayShallowEquals(this._nodes, other._nodes);
  }
}

export class SceneLights {
  private readonly _elements: Light[] = [];
  private readonly _elementSet = new Set<Light>();
  private _elementsView: readonly Light[] | null = null;
  private _version = 0;
  private _environment!: Texture;

  get version(): number {
    return this._version;
  }

  set needsUpdate(v: boolean) {
    if (v) this._version++;
  }

  get elements(): readonly Light[] {
    return (this._elementsView ??= Object.freeze(this._elements.slice()));
  }

  get environment(): Texture {
    return this._environment;
  }
  set environment(e: Texture) {
    if (this._environment === e) return;
    this._environment = e;
    this._version++;
  }

  add(light: Light): void {
    if (this._elementSet.has(light)) return;
    this._elementSet.add(light);
    this._elements.push(light);
    this._elementsView = null;
    this._version++;
  }

  remove(light: Light): boolean {
    const removed = arrayRemoveFirst(this._elements, light);
    if (removed) {
      this._elementSet.delete(light);
      this._elementsView = null;
      this._version++;
    }
    return removed;
  }

  has(light: Light): boolean {
    return this._elementSet.has(light);
  }

  markChanged(light: Light): void {
    if (this._elementSet.has(light)) this._version++;
  }
}

export interface ParticipatingMediaParticleSpec {
  scattering: ArrayLike<number>;
  extinction: ArrayLike<number>;
  radius: number;
  g: number;
}

export interface ParticipatingMediaVolume {
  particle_spec: ParticipatingMediaParticleSpec;
  transform: { matrix: Float32Array };
  fade_distance: number;
  density: number;
}

export type FroxelFogQuality = "performance" | "balanced" | "quality";

export interface HeightFogSettings {
  enabled: boolean;
  /** RGB scattering coefficients per metre at baseHeight. */
  scattering: readonly [number, number, number];
  /** RGB extinction coefficients per metre at baseHeight (>= scattering). */
  extinction: readonly [number, number, number];
  baseHeight: number;
  heightFalloff: number;
  g: number;
  maxDistance: number;
  solarLighting: boolean;
  localLighting: boolean;
  shadows: boolean;
  /** Optional second low-valley/ground fog layer multiplier (0 disables second layer). */
  secondDensity?: number;
  secondBaseHeight?: number;
  secondHeightFalloff?: number;
  /** Enables 0.5-300 m temporal 3D Froxel volumetric fog; false runs analytic height fog at 0 VRAM. */
  froxelEnabled?: boolean;
  /** Explicit quality tier: performance (128x72x64), balanced (160x90x64), quality (160x90x96). */
  froxelQuality?: FroxelFogQuality;
  froxelNear?: number;
  froxelMaxDistance?: number;
  temporalBlend?: number;
  noiseStrength?: number;
  noiseScale?: number;
  skyContribution?: number;
  /** Fog start distance in metres (WickedEngine fogStart; default 0). */
  startDistance?: number;
  /** Maximum fog opacity in [0, 1] (default 1.0 = full Beer-Lambert). */
  maxOpacity?: number;
  /** Directional solar inscattering color tint (default [1, 1, 1]). */
  inscatterColor?: readonly [number, number, number];
  /** Directional solar cone exponent (0 = pure HG-Draine; >0 blends solar cone). */
  inscatterExponent?: number;
  /** Optional UE5-style custom fog emissive/ambient floor color in linear Rec.709 (default [0, 0, 0]). */
  emissiveColor?: readonly [number, number, number];
  /** Enables Godot-style 5-tap XY spatial filter during Froxel integration (default true). */
  spatialFilter?: boolean;
}

export interface LightShaftSettings {
  enabled: boolean;
  intensity: number;
  decay: number;
  density: number;
  weight: number;
  maxDistance: number;
  tint: readonly [number, number, number];
}

export const DEFAULT_LIGHT_SHAFTS_SETTINGS: Readonly<LightShaftSettings> = Object.freeze({
  enabled: false,
  intensity: 0.65,
  decay: 0.94,
  density: 0.9,
  weight: 0.35,
  maxDistance: 2000,
  tint: Object.freeze([1.0, 0.95, 0.85] as const),
});

/** CPU inputs only. Mutators validate before publication; snapshot() also
 * observes direct edits to legacy volume fields, including matrix contents. */
export class SceneVolumetrics {
  private readonly values: ParticipatingMediaVolume[] = [];
  private revision = 0;
  private signature = "";
  private heightValue: Readonly<Required<HeightFogSettings>> = Object.freeze({
    enabled: false,
    scattering: Object.freeze([0.00015, 0.00015, 0.00015] as const),
    extinction: Object.freeze([0.0002, 0.0002, 0.0002] as const),
    baseHeight: 0,
    heightFalloff: 0.001,
    g: 0.2,
    maxDistance: 10000,
    solarLighting: true,
    localLighting: false,
    shadows: false,
    secondDensity: 0,
    secondBaseHeight: 0,
    secondHeightFalloff: 0.05,
    froxelEnabled: true,
    froxelQuality: "balanced",
    froxelNear: 0.5,
    froxelMaxDistance: 300,
    temporalBlend: 0.9,
    noiseStrength: 0.25,
    noiseScale: 0.015,
    skyContribution: 1.0,
    startDistance: 0,
    maxOpacity: 1.0,
    inscatterColor: Object.freeze([1.0, 1.0, 1.0] as const),
    inscatterExponent: 0,
    emissiveColor: Object.freeze([0.0, 0.0, 0.0] as const),
    spatialFilter: true,
  });
  private lightShaftsValue: Readonly<LightShaftSettings> = DEFAULT_LIGHT_SHAFTS_SETTINGS;

  get volumes(): readonly ParticipatingMediaVolume[] {
    return this.values;
  }
  get version(): number {
    this.snapshot();
    return this.revision;
  }
  get enabled(): boolean {
    return this.heightValue.enabled || this.values.length > 0;
  }
  get lightShaftsEnabled(): boolean {
    return this.lightShaftsValue.enabled;
  }
  get heightFog(): Readonly<Required<HeightFogSettings>> {
    return this.heightValue;
  }
  get lightShafts(): Readonly<LightShaftSettings> {
    return this.lightShaftsValue;
  }
  configureHeight(input: Partial<HeightFogSettings>): void {
    const next: Required<HeightFogSettings> = { ...this.heightValue, ...input };
    validateMediaCoefficients(next.scattering, next.extinction, next.g);
    if (
      ![
        next.baseHeight,
        next.heightFalloff,
        next.maxDistance,
        next.secondDensity,
        next.secondBaseHeight,
        next.secondHeightFalloff,
        next.froxelNear,
        next.froxelMaxDistance,
        next.temporalBlend,
        next.noiseStrength,
        next.noiseScale,
        next.skyContribution,
        next.startDistance,
        next.maxOpacity,
        next.inscatterExponent,
      ].every(Number.isFinite) ||
      next.heightFalloff < 0 ||
      next.maxDistance <= 0 ||
      next.maxDistance > 200000 ||
      next.secondDensity < 0 ||
      next.secondHeightFalloff < 0 ||
      next.froxelNear <= 0.05 ||
      next.froxelMaxDistance <= next.froxelNear ||
      next.froxelMaxDistance > 2000 ||
      next.temporalBlend < 0 ||
      next.temporalBlend > 0.95 ||
      next.noiseStrength < 0 ||
      next.noiseStrength > 1 ||
      next.noiseScale <= 0 ||
      next.skyContribution < 0 ||
      next.startDistance < 0 ||
      next.maxOpacity < 0 ||
      next.maxOpacity > 1 ||
      next.inscatterExponent < 0 ||
      next.inscatterExponent > 64 ||
      next.inscatterColor.length !== 3 ||
      next.inscatterColor.some((v) => !Number.isFinite(v) || v < 0) ||
      next.emissiveColor.length !== 3 ||
      next.emissiveColor.some((v) => !Number.isFinite(v) || v < 0) ||
      !["performance", "balanced", "quality"].includes(next.froxelQuality) ||
      [
        next.enabled,
        next.solarLighting,
        next.localLighting,
        next.shadows,
        next.froxelEnabled,
        next.spatialFilter,
      ].some((v) => typeof v !== "boolean")
    ) {
      throw new RangeError("Invalid height fog profile");
    }
    this.heightValue = Object.freeze({
      ...next,
      scattering: Object.freeze([...next.scattering]) as typeof next.scattering,
      extinction: Object.freeze([...next.extinction]) as typeof next.extinction,
      inscatterColor: Object.freeze([...next.inscatterColor]) as typeof next.inscatterColor,
      emissiveColor: Object.freeze([...next.emissiveColor]) as typeof next.emissiveColor,
    });
    this.revision++;
  }
  configureLightShafts(input: Partial<LightShaftSettings>): void {
    const next: LightShaftSettings = { ...this.lightShaftsValue, ...input };
    if (
      typeof next.enabled !== "boolean" ||
      ![next.intensity, next.decay, next.density, next.weight, next.maxDistance].every(Number.isFinite) ||
      next.intensity < 0 ||
      next.decay < 0.5 ||
      next.decay >= 1 ||
      next.density <= 0 ||
      next.weight < 0 ||
      next.maxDistance <= 0 ||
      next.tint.length !== 3 ||
      next.tint.some((v) => !Number.isFinite(v) || v < 0)
    ) {
      throw new RangeError("Invalid light shafts profile");
    }
    this.lightShaftsValue = Object.freeze({
      ...next,
      tint: Object.freeze([...next.tint]) as readonly [number, number, number],
    });
    this.revision++;
  }
  add(volume: ParticipatingMediaVolume): void {
    validateMediaVolume(volume);
    if (this.values.includes(volume)) {
      return;
    }
    if (this.values.length >= 256) {
      throw new RangeError("Local media exceeds 256 admitted volumes");
    }
    this.values.push(volume);
    this.revision++;
  }
  remove(volume: ParticipatingMediaVolume): boolean {
    const removed = arrayRemoveFirst(this.values, volume);
    if (removed) {
      this.revision++;
    }
    return removed;
  }
  update(volume: ParticipatingMediaVolume, update: Partial<ParticipatingMediaVolume>): void {
    if (!this.values.includes(volume)) {
      throw new Error("Media volume is not registered");
    }
    validateMediaVolume({ ...volume, ...update });
    Object.assign(volume, update);
    this.revision++;
  }
  snapshot(): Readonly<{
    revision: number;
    height: Readonly<Required<HeightFogSettings>>;
    lightShafts: Readonly<LightShaftSettings>;
    volumes: readonly ParticipatingMediaVolume[];
  }> {
    const volumes = this.values.map((v) => {
      validateMediaVolume(v);
      return Object.freeze({
        ...v,
        particle_spec: Object.freeze({
          ...v.particle_spec,
          scattering: Array.from(v.particle_spec.scattering),
          extinction: Array.from(v.particle_spec.extinction),
        }),
        transform: Object.freeze({ matrix: new Float32Array(v.transform.matrix) }),
      });
    });
    const signature = JSON.stringify([
      this.heightValue,
      this.lightShaftsValue,
      volumes.map((v) => [v.density, v.fade_distance, v.particle_spec, Array.from(v.transform.matrix)]),
    ]);
    if (signature !== this.signature) {
      this.signature = signature;
      this.revision++;
    }
    return Object.freeze({
      revision: this.revision,
      height: this.heightValue,
      lightShafts: this.lightShaftsValue,
      volumes: Object.freeze(volumes),
    });
  }
}
function validateMediaCoefficients(scattering: ArrayLike<number>, extinction: ArrayLike<number>, g: number): void {
  if (scattering.length!==3 || extinction.length!==3 || !Number.isFinite(g) || Math.abs(g)>=.99) {
    throw new RangeError("Media requires RGB coefficients and abs(g)<.99");
  }
  for(let c=0;c<3;c++) {
    if (!Number.isFinite(scattering[c]) || !Number.isFinite(extinction[c]) || scattering[c]!<0 || extinction[c]!<scattering[c]!) {
      throw new RangeError("Media coefficients require 0 <= scattering <= extinction");
    }
  }
}
function validateMediaVolume(v: ParticipatingMediaVolume): void {
  validateMediaCoefficients(v.particle_spec.scattering,v.particle_spec.extinction,v.particle_spec.g);
  const m=v.transform.matrix;
  if (m.length!==16 || Array.from(m).some(x=>!Number.isFinite(x)) || !Number.isFinite(v.density) || v.density<0 ||
      !Number.isFinite(v.fade_distance) || v.fade_distance<0 || !Number.isFinite(v.particle_spec.radius) || v.particle_spec.radius<0 ||
      m[3]!==0 || m[7]!==0 || m[11]!==0 || m[15]!==1) { throw new RangeError("Invalid local media transform/density"); }
  const determinant=m[0]!*(m[5]!*m[10]!-m[9]!*m[6]!)-m[4]!*(m[1]!*m[10]!-m[9]!*m[2]!)+m[8]!*(m[1]!*m[6]!-m[5]!*m[2]!);
  if(Math.abs(determinant)<1e-12) { throw new RangeError("Local media transform must be invertible"); }
}

class SceneRoot extends Node3D {
  protected override get canHaveParent(): boolean {
    return false;
  }
}

let nextSceneId = 0;

/**
 * Live dynamic deformed mesh registered on a `Scene` (glTF skinning / morph targets / wind).
 * Owned by scene state and executed on-demand by `GpuWorld` -> `DeformationComputePass` ->
 * `DeformedGeometryPass` (Primary MRT, Motion Vectors, Shadows) + `UnifiedTransportPass` (Spatial Query).
 * Zero GPU cost when `scene.deformations.length === 0`.
 */
export interface SceneDeformation {
  readonly id: number;
  readonly vertexCount: number;
  /** Packed BaseVertex[vertexCount] (64 B/vtx with UV0+tangent, or legacy 32 B/vtx). */
  readonly baseVertices: Float32Array;
  /** Packed SkinInfluence[vertexCount] (32 B/vtx: joints u32x4, weights f32x4). */
  readonly skinData: ArrayBuffer;
  /** Triangle indices (`u32`, length = 3 * triangleCount). */
  readonly indices: Uint32Array;
  /** Packed morph POSITION deltas (`max(1, morphCount) * vertexCount * 4` f32). */
  readonly morphDeltas: Float32Array;
  /** Mutable live morph target weights (up to 8 active targets). */
  readonly morphWeights: Float32Array;
  /** Mutable live column-major mat4x4f per joint (`jointWorld * inverseBindMatrix`). */
  readonly boneMatrices: Float32Array;
  /** Mutable column-major mat4x4f model-to-world transform applied after skin/morph. */
  readonly worldMatrix: Float32Array;
  baseColor: readonly [number, number, number];
  alpha?: number;
  metallic: number;
  roughness: number;
  ior: number;
  ao?: number;
  emissive?: readonly [number, number, number];
  /** Optional live StandardMaterial supplying BaseColor/Normal/ORM/Occlusion/Emissive textures & UV transforms. */
  material?: StandardMaterial;
  alphaTested?: boolean;
  alphaCutoff?: number;
  readonly enableSkinning: boolean;
  readonly enableMorph: boolean;
  readonly enableWind?: boolean;
  castsShadow?: boolean;
  doubleSided?: boolean;
  visible?: boolean;
  /** Increment whenever `boneMatrices`, `morphWeights`, `worldMatrix`, or material state changes. */
  revision: number;
}

interface BoundModelDeformationRecord {
  readonly primitive: ModelDeformationPrimitiveDefinition;
  readonly deformation: SceneDeformation;
  readonly jointWorldScratch: Float32Array;
  lastWorldRevision: number;
  lastPoseRevision: number;
  lastInstanceVisible: boolean;
  lastAppliedMaterial: StandardMaterial | undefined;
}

interface BoundModelInstanceState {
  readonly records: readonly BoundModelDeformationRecord[];
  materials: readonly StandardMaterial[];
  materialsReady: Promise<void>;
  disposed: boolean;
}

let nextAutoModelDeformationId = 0x40000000;

function multiplyColMajorMat4(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  bOffset: number,
  out: Float32Array,
  outOffset: number
): void {
  for (let col = 0; col < 4; col++) {
    const bc = bOffset + col * 4;
    const b0 = b[bc]!;
    const b1 = b[bc + 1]!;
    const b2 = b[bc + 2]!;
    const b3 = b[bc + 3]!;
    const oc = outOffset + col * 4;
    out[oc] = a[0]! * b0 + a[4]! * b1 + a[8]! * b2 + a[12]! * b3;
    out[oc + 1] = a[1]! * b0 + a[5]! * b1 + a[9]! * b2 + a[13]! * b3;
    out[oc + 2] = a[2]! * b0 + a[6]! * b1 + a[10]! * b2 + a[14]! * b3;
    out[oc + 3] = a[3]! * b0 + a[7]! * b1 + a[11]! * b2 + a[15]! * b3;
  }
}

export class Scene {
  readonly onDisposed = new ChangeSignal<Scene>();
  readonly id = nextSceneId++;
  readonly #root = new SceneRoot();
  get root(): Node3D {
    return this.#root;
  }
  private readonly pendingTransforms = new Map<Node3D, Float32Array>();
  private readonly pendingRoots = new Set<Node3D>();
  declare readonly isScene: boolean;
  instances = new SceneInstances();
  lights = new SceneLights();
  volumetrics = new SceneVolumetrics();
  /** World environment authority; local lights do not own the physical sun. */
  physical_environment = new PhysicalEnvironmentInput();
  /** Authoritative global wind field state for foliage and cloth consumers. */
  wind = new FoliageWindInput();
  /** Unified high-level weather state machine (W4); opt-in by default (enabled = false). */
  readonly weather = new WeatherController(this.physical_environment, this.volumetrics, this.wind);
  /** Unified declarative post-processing stack (L0 grading/finish, L1 bloom/flare, L2 DoF/MB, L3 local exposure). */
  readonly postProcess = new PostProcessState();
  private _impostorSwitchPixels = 48;
  private _impostorHysteresis = 0.15;
  private _impostorDebugOverlay = false;
  private _minInstancePixels = 0;
  /** Projected bounding-sphere height (pixels) below which impostor-enabled trees switch from VG to Octahedral Impostor. Set 0 to disable. */
  get impostorSwitchPixels(): number {
    return this._impostorSwitchPixels;
  }
  set impostorSwitchPixels(value: number) {
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError("Scene.impostorSwitchPixels must be finite and >= 0");
    }
    this._impostorSwitchPixels = value;
  }
  /** Stateful hysteresis fraction in [0, 0.45] around impostorSwitchPixels preventing boundary oscillation. */
  get impostorHysteresis(): number {
    return this._impostorHysteresis;
  }
  set impostorHysteresis(value: number) {
    if (!Number.isFinite(value) || value < 0 || value > 0.45) {
      throw new RangeError("Scene.impostorHysteresis must be finite and in [0, 0.45]");
    }
    this._impostorHysteresis = value;
  }
  /** Diagnostic overlay tinting live Octahedral Impostor pixels cyan so the 3D <-> Impostor boundary is visible. */
  get impostorDebugOverlay(): boolean {
    return this._impostorDebugOverlay;
  }
  set impostorDebugOverlay(value: boolean) {
    this._impostorDebugOverlay = Boolean(value);
  }
  /** Projected bounding-sphere diameter (pixels) below which distant non-impostor detail instances are culled in the main perspective view. Set 0 to disable. */
  get minInstancePixels(): number {
    return this._minInstancePixels;
  }
  set minInstancePixels(value: number) {
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError("Scene.minInstancePixels must be finite and >= 0");
    }
    this._minInstancePixels = value;
  }
  /** Bend Studio wavefront screen-space contact shadow configuration. */
  readonly contactShadows: ContactShadowSettings = createDefaultContactShadowSettings();
  private _groundCoverSurface: GroundCoverSurface | null = null;
  private readonly _groundCoverLayers: GroundCoverLayer[] = [];
  private _groundCoverMaxInstances = DEFAULT_GROUND_COVER_MAX_INSTANCES;
  private readonly _deformations: SceneDeformation[] = [];
  private readonly _modelDeformations = new Map<ModelInstance, BoundModelInstanceState>();
  private _deformationTopologyRevision = 0;
  /** Active dynamic skinned/morph deformed meshes (0 B / 0 Pass when empty). */
  get deformations(): readonly SceneDeformation[] {
    return this._deformations;
  }
  get deformationTopologyRevision(): number {
    return this._deformationTopologyRevision;
  }
  addDeformation(deformation: SceneDeformation): void {
    if (this._deformations.includes(deformation)) return;
    this._deformations.push(deformation);
    this._deformationTopologyRevision++;
  }
  removeDeformation(deformation: SceneDeformation): boolean {
    const idx = this._deformations.indexOf(deformation);
    if (idx < 0) return false;
    this._deformations.splice(idx, 1);
    this._deformationTopologyRevision++;
    return true;
  }
  clearDeformations(): void {
    this._modelDeformations.clear();
    if (this._deformations.length === 0) return;
    this._deformations.length = 0;
    this._deformationTopologyRevision++;
  }

  /** Wait until any registered ModelInstance dynamic deformation materials/textures have resolved. */
  async whenDeformationMaterialsReady(): Promise<void> {
    if (this._modelDeformations.size === 0) return;
    await Promise.all([...this._modelDeformations.values()].map((s) => s.materialsReady));
    this.syncModelDeformations();
  }

  /**
   * Synchronize live bone matrices, morph `"weights"`, visibility, and resolved `StandardMaterial`s
   * for all registered `ModelInstance`s with skinning or morph targets (0 allocations when pose is unchanged).
   */
  syncModelDeformations(): void {
    if (this._modelDeformations.size === 0) return;
    this.updateMatrices();
    for (const [instance, state] of this._modelDeformations) {
      if (state.disposed) continue;
      let worldRev = 0;
      let poseRev = 0;
      try {
        worldRev = instance._worldRevision;
        poseRev = instance.poseRevision;
      } catch {
        continue;
      }
      const instVis = (instance as unknown as { visible?: boolean }).visible !== false;
      for (const rec of state.records) {
        const mat = state.materials[rec.primitive.materialSlot];
        if (
          rec.lastWorldRevision === worldRev &&
          rec.lastPoseRevision === poseRev &&
          rec.lastInstanceVisible === instVis &&
          rec.lastAppliedMaterial === mat
        ) {
          continue;
        }
        rec.lastWorldRevision = worldRev;
        rec.lastPoseRevision = poseRev;
        rec.lastInstanceVisible = instVis;
        rec.lastAppliedMaterial = mat;

        const prim = rec.primitive;
        const def = rec.deformation;
        let nodeVisible = instVis;
        if (nodeVisible) {
          for (let n = instance.definition.node(prim.nodeId); ; n = instance.definition.node(n.parentId!)) {
            if (!instance.getNodeVisible(n.id)) {
              nodeVisible = false;
              break;
            }
            if (n.parentId === null) break;
          }
        }
        def.visible = nodeVisible;

        if (prim.enableMorph) {
          instance.copyNodeWeights(prim.nodeId, def.morphWeights);
        }
        if (prim.enableSkinning) {
          const jointIds = prim.jointNodeIds;
          const ibms = prim.inverseBindMatrices;
          for (let j = 0; j < jointIds.length; j++) {
            instance.nodeWorldMatrix(jointIds[j]!, rec.jointWorldScratch);
            multiplyColMajorMat4(rec.jointWorldScratch, ibms, j * 16, def.boneMatrices, j * 16);
          }
        } else {
          instance.nodeWorldMatrix(prim.nodeId, rec.jointWorldScratch);
          multiplyColMajorMat4(rec.jointWorldScratch, prim.localMatrix, 0, def.worldMatrix, 0);
        }

        if (mat) {
          def.material = mat;
          def.baseColor = [mat.diffuse_color.r, mat.diffuse_color.g, mat.diffuse_color.b];
          def.alpha = mat.diffuse_color.a;
          def.metallic = mat.metallic_factor;
          def.roughness = mat.roughness_factor;
          def.ior = mat.ior_factor;
          def.ao = mat.ambient_factors.a;
          def.emissive = [mat.emissive_factor.r, mat.emissive_factor.g, mat.emissive_factor.b];
          def.doubleSided = mat.draw_side === DrawSide.Double;
          def.alphaTested = mat.transparency_mode === TransparencyMode.AlphaTested;
          def.alphaCutoff = mat.alpha_cutoff;
        }
        def.revision++;
      }
    }
  }

  private attachModelInstanceDeformations(instance: ModelInstance): void {
    if (this._modelDeformations.has(instance)) return;
    const defPrims = instance.definition.deformationPrimitives;
    if (!defPrims || defPrims.length === 0) return;
    const records: BoundModelDeformationRecord[] = [];
    for (const prim of defPrims) {
      const matDomain = instance.definition.materials[prim.materialSlot]!;
      const jointCount = Math.max(1, prim.jointNodeIds.length);
      const boneMatrices = new Float32Array(jointCount * 16);
      for (let j = 0; j < jointCount; j++) {
        boneMatrices[j * 16 + 0] = 1;
        boneMatrices[j * 16 + 5] = 1;
        boneMatrices[j * 16 + 10] = 1;
        boneMatrices[j * 16 + 15] = 1;
      }
      const worldMatrix = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      const morphWeights = new Float32Array(Math.max(prim.morphCount, prim.defaultMorphWeights.length));
      morphWeights.set(prim.defaultMorphWeights.subarray(0, morphWeights.length));
      const flags = prim.flags ?? 7;
      const deformation: SceneDeformation = {
        id: nextAutoModelDeformationId++,
        vertexCount: prim.vertexCount,
        baseVertices: prim.baseVertices,
        skinData: prim.skinData,
        indices: prim.indices,
        morphDeltas: prim.morphDeltas,
        morphWeights,
        boneMatrices,
        worldMatrix,
        baseColor: [
          matDomain.baseColorFactor[0],
          matDomain.baseColorFactor[1],
          matDomain.baseColorFactor[2]
        ],
        alpha: matDomain.baseColorFactor[3],
        metallic: matDomain.metallicFactor,
        roughness: matDomain.roughnessFactor,
        ior: 1.5,
        ao: matDomain.occlusionTexture?.occlusionStrength ?? 1.0,
        emissive: [
          matDomain.emissiveFactor[0],
          matDomain.emissiveFactor[1],
          matDomain.emissiveFactor[2]
        ],
        alphaTested: matDomain.alphaMode === "MASK",
        alphaCutoff: matDomain.alphaCutoff,
        enableSkinning: prim.enableSkinning,
        enableMorph: prim.enableMorph,
        castsShadow: (flags & 2) !== 0,
        doubleSided: matDomain.doubleSided,
        visible: true,
        revision: 1
      };
      this.addDeformation(deformation);
      records.push({
        primitive: prim,
        deformation,
        jointWorldScratch: new Float32Array(16),
        lastWorldRevision: -1,
        lastPoseRevision: -1,
        lastInstanceVisible: true,
        lastAppliedMaterial: undefined
      });
    }
    const state: BoundModelInstanceState = {
      records,
      materials: [],
      materialsReady: Promise.resolve(),
      disposed: false
    };
    state.materialsReady = instance
      ._resolveMaterials()
      .then((mats) => {
        if (state.disposed) return;
        state.materials = mats;
      })
      .catch(() => {});
    this._modelDeformations.set(instance, state);
    this.syncModelDeformations();
  }

  private detachModelInstanceDeformations(instance: ModelInstance): void {
    const state = this._modelDeformations.get(instance);
    if (!state) return;
    state.disposed = true;
    this._modelDeformations.delete(instance);
    for (const rec of state.records) {
      this.removeDeformation(rec.deformation);
    }
  }
  /** Generic terrain/floor surface provider for Channel B procedural ground cover. */
  get groundCoverSurface(): GroundCoverSurface | null {
    return this._groundCoverSurface;
  }
  set groundCoverSurface(surface: GroundCoverSurface | null) {
    this._groundCoverSurface = surface;
  }
  setGroundCoverSurface(surface: GroundCoverSurface | null): void {
    this._groundCoverSurface = surface;
  }
  /** Active procedural ground-cover species layers (strictly isolated from GpuScene, V1). */
  get groundCoverLayers(): readonly GroundCoverLayer[] {
    return this._groundCoverLayers;
  }
  addGroundCoverLayer(layer: GroundCoverLayer): void {
    if (this._groundCoverLayers.includes(layer)) return;
    if (this._groundCoverLayers.length >= MAX_GROUND_COVER_LAYERS) {
      throw new RangeError(`Scene supports at most ${MAX_GROUND_COVER_LAYERS} GroundCoverLayers`);
    }
    this._groundCoverLayers.push(layer);
  }
  removeGroundCoverLayer(layer: GroundCoverLayer): boolean {
    const idx = this._groundCoverLayers.indexOf(layer);
    if (idx < 0) return false;
    this._groundCoverLayers.splice(idx, 1);
    return true;
  }
  clearGroundCoverLayers(): void {
    this._groundCoverLayers.length = 0;
  }
  /** Bounded GPU instance pool capacity for Channel B ground cover (24 B/instance, max 524,286). */
  get groundCoverMaxInstances(): number {
    return this._groundCoverMaxInstances;
  }
  set groundCoverMaxInstances(value: number) {
    if (!Number.isFinite(value) || value < 1024 || value > MAX_GROUND_COVER_INSTANCES) {
      throw new RangeError(
        `Scene.groundCoverMaxInstances must be in [1024, ${MAX_GROUND_COVER_INSTANCES}]`
      );
    }
    this._groundCoverMaxInstances = Math.floor(value);
  }
  private readonly changeSet = new SceneChangeSet();
  private modelInstanceCount = 0;
  readonly onRenderSourceChanged = new ChangeSignal();
  private sourceRevision = 0;
  /** Changes only on explicit source notifications. External sources without
   * onChanged must call refreshSource after a complete journal mutation. */
  get renderSourceRevision(): number {
    return this.sourceRevision;
  }
  refreshSource(source: RenderSource): void {
    if (!this.attachedSources.has(source)) throw new Error("Render source is not attached to this Scene");
    this.publishSourceChange(source);
  }
  private publishSourceChange(source: RenderSource): void {
    if (this.sourceRevision === Number.MAX_SAFE_INTEGER)
      throw new RangeError("Scene source revision exhausted");
    this.sourceRevision++;
    this.onRenderSourceChanged.send1(source);
  }
  private onSourceChanged(source: RenderSource): void {
    if (source.disposed) {
      this.remove(source);
      return;
    }
    this.publishSourceChange(source);
  }
  private readonly attachedSources = new Set<RenderSource>();
  private sourceList: readonly RenderSource[] = Object.freeze([]);
  private disposedState = false;

  get disposed(): boolean {
    return this.disposedState;
  }

  /** Independent Scene membership; sources never become spatial parents. */
  get sources(): readonly RenderSource[] {
    return this.sourceList;
  }

  constructor() {
    this.root.onTransformChanged.add(this.onAttachedTransformChanged, this);
    this.root._onChildAdded.add(this.onHierarchyChildAdded, this);
    this.root._onChildRemoved.add(this.onHierarchyChildRemoved, this);
  }

  updateMatrices(): void {
    this.root.updateMatrices();
  }

  get changeRevision(): number {
    this.flushTransforms();
    return this.changeSet.revision;
  }

  changesSince(lastRevision: number): SceneChangeSnapshot {
    this.flushTransforms();
    return this.changeSet.changesSince(lastRevision);
  }

  get instanceCount(): number {
    return this.instances.instances.length;
  }
  get hasModelInstances(): boolean {
    return this.modelInstanceCount > 0;
  }

  get nodeCount(): number {
    return this.instances.nodes.length + this.lights.elements.length + 1;
  }

  hash(): number {
    return 0;
  }

  equals(other: Scene): boolean {
    return this.instances.equals(other.instances);
  }

  add(...entries: (Node3D | RenderSource)[]): void {
    this.assertAlive();
    for (const entry of entries) {
      if (!(entry instanceof Node3D)) {
        if (
          !entry ||
          entry.disposed ||
          typeof entry.snapshot !== "function" ||
          typeof entry.changesSince !== "function" ||
          !Number.isSafeInteger(entry.revision) ||
          entry.revision < 0 ||
          !Number.isSafeInteger(entry.generation) ||
          entry.generation < 0
        ) {
          throw new TypeError("Scene.add requires live Nodes or CPU render sources");
        }
      }
    }
    const nodes = entries.filter((entry): entry is Node3D => entry instanceof Node3D);
    const detached = nodes.filter((node) => !this.isRegistered(node));
    this.root.add(...detached);
    let changed = false;
    for (const entry of entries) {
      if (!(entry instanceof Node3D) && !this.attachedSources.has(entry)) {
        this.attachedSources.add(entry);
        entry.onChanged?.add(this.onSourceChanged, this);
        changed = true;
      }
    }
    if (changed) {
      this.sourceList = Object.freeze([...this.attachedSources]);
      this.changeSet.recordInstanceStructureChanged();
    }
  }

  remove(...entries: (Node3D | RenderSource)[]): boolean {
    this.assertAlive();
    let removed = false;
    let sourceChanged = false;
    for (const node of entries) {
      if (!(node instanceof Node3D)) {
        if (this.attachedSources.delete(node)) {
          node.onChanged?.remove(this.onSourceChanged, this);
          sourceChanged = true;
        }
        continue;
      }
      if (node === this.root || !this.isRegistered(node)) {
        continue;
      }
      removed = node.parent?.remove(node) || removed;
    }
    if (sourceChanged) {
      this.sourceList = Object.freeze([...this.attachedSources]);
      this.changeSet.recordInstanceStructureChanged();
    }
    return removed || sourceChanged;
  }

  dispose(): void {
    if (this.disposedState) {
      return;
    }
    for (const child of [...this.root.children]) {
      this.remove(child);
    }
    if (this.attachedSources.size) {
      for (const source of this.attachedSources) source.onChanged?.remove(this.onSourceChanged, this);
      this.attachedSources.clear();
      this.sourceList = Object.freeze([]);
      this.changeSet.recordInstanceStructureChanged();
    }
    this.root.onTransformChanged.remove(this.onAttachedTransformChanged, this);
    this.root._onChildAdded.remove(this.onHierarchyChildAdded, this);
    this.root._onChildRemoved.remove(this.onHierarchyChildRemoved, this);
    this.pendingTransforms.clear();
    this.pendingRoots.clear();
    this.disposedState = true;
    this.onDisposed.send1(this);
    this.onDisposed.removeAll();
  }

  private assertAlive(): void {
    if (this.disposedState) {
      throw new Error("Scene has been disposed");
    }
  }

  private isRegistered(node: Node3D): boolean {
    return (
      node === this.root ||
      this.instances.has(node) ||
      ((node as Light).isLight === true && this.lights.has(node as Light))
    );
  }

  private registerSubtree(root: Node3D): void {
    let instanceStructureChanged = false;
    const changedInstances: Node3D[] = [];
    root.traverse((node) => {
      if (this.isRegistered(node)) return;
      if ((node as Node3D & { isModelInstance?: boolean }).isModelInstance === true) {
        this.modelInstanceCount++;
        this.attachModelInstanceDeformations(node as unknown as ModelInstance);
      }
      instanceStructureChanged ||= (node as Node3D & { isModelInstance?: boolean }).isModelInstance === true;
      if (
        (node as Mesh).isMesh === true ||
        (node as Node3D & { isModelInstance?: boolean }).isModelInstance === true
      )
        changedInstances.push(node);
      if ((node as Light).isLight === true) {
        const light = node as Light;
        this.lights.add(light);
        this.changeSet.recordLight(light);
      } else {
        this.instances.add(node);
        instanceStructureChanged ||= (node as Mesh).isMesh === true;
      }
      node.onTransformChanged.add(this.onAttachedTransformChanged, this);
      node._onChildAdded.add(this.onHierarchyChildAdded, this);
      node._onChildRemoved.add(this.onHierarchyChildRemoved, this);
      node._onReparented.add(this.onNodeReparented, this);
      if ((node as Mesh).isMesh === true) {
        const mesh = node as Mesh;
        mesh.onMaterialChanged.add(this.onMeshMaterialChanged, this);
        mesh.onGeometryChanged.add(this.onMeshGeometryChanged, this);
        mesh.onShadowSemanticsChanged.add(this.onMeshShadowSemanticsChanged, this);
      }
    });
    if (instanceStructureChanged) {
      this.changeSet.recordInstanceStructureChanged(changedInstances);
    }
  }

  private unregisterSubtree(root: Node3D): void {
    let instanceStructureChanged = false;
    const changedInstances: Node3D[] = [];
    root.traverse((node) => {
      const modelRemoved =
        this.isRegistered(node) && (node as Node3D & { isModelInstance?: boolean }).isModelInstance === true;
      if (modelRemoved || (this.instances.has(node) && (node as Mesh).isMesh === true))
        changedInstances.push(node);
      if (modelRemoved) {
        this.modelInstanceCount--;
        instanceStructureChanged = true;
        this.detachModelInstanceDeformations(node as unknown as ModelInstance);
      }
      this.pendingTransforms.delete(node);
      this.pendingRoots.delete(node);
      node.onTransformChanged.remove(this.onAttachedTransformChanged, this);
      node._onChildAdded.remove(this.onHierarchyChildAdded, this);
      node._onChildRemoved.remove(this.onHierarchyChildRemoved, this);
      node._onReparented.remove(this.onNodeReparented, this);
      if ((node as Mesh).isMesh === true) {
        const mesh = node as Mesh;
        mesh.onMaterialChanged.remove(this.onMeshMaterialChanged, this);
        mesh.onGeometryChanged.remove(this.onMeshGeometryChanged, this);
        mesh.onShadowSemanticsChanged.remove(this.onMeshShadowSemanticsChanged, this);
      }
      if ((node as Light).isLight === true) {
        const light = node as Light;
        if (this.lights.remove(light)) this.changeSet.recordLight(light);
      } else {
        const removed = this.instances.remove(node);
        instanceStructureChanged ||= removed && (node as Mesh).isMesh === true;
      }
    });
    if (instanceStructureChanged) {
      this.changeSet.recordInstanceStructureChanged(changedInstances);
    }
  }

  private onHierarchyChildAdded(parent: Node3D, child: Node3D): void {
    if (this.isRegistered(parent)) this.registerSubtree(child);
  }

  private onHierarchyChildRemoved(parent: Node3D, child: Node3D): void {
    if (this.isRegistered(parent)) this.unregisterSubtree(child);
  }

  private onNodeReparented(event: NodeReparentEvent): void {
    if (!this.isRegistered(event.newParent)) {
      this.unregisterSubtree(event.node);
      return;
    }
    for (const change of event.previousGlobals) {
      const node = change.node;
      if (this.isRegistered(node) && !this.pendingTransforms.has(node)) {
        this.pendingTransforms.set(node, change.matrix);
      }
    }
  }

  private onAttachedTransformChanged(node: Node3D): void {
    for (let ancestor: Node3D | null = node; ancestor !== null; ancestor = ancestor._hierarchyParent) {
      if (this.pendingRoots.has(ancestor)) {
        return;
      }
    }
    this.pendingRoots.add(node);
    node.traverse((candidate) => {
      if (candidate !== this.root && this.isRegistered(candidate) && !this.pendingTransforms.has(candidate)) {
        this.pendingTransforms.set(candidate, Float32Array.from(candidate.worldMatrix));
      }
    });
  }

  private flushTransforms(): void {
    this.updateMatrices();
    for (const [node, previous] of this.pendingTransforms) {
      if ((node as Light).isLight === true) {
        this.lights.markChanged(node as Light);
        this.changeSet.recordLight(node as Light);
      } else {
        this.changeSet.recordTransform(node, previous, (node as Mesh).isMesh === true);
      }
    }
    this.pendingTransforms.clear();
    this.pendingRoots.clear();
  }

  private onMeshMaterialChanged(mesh: Mesh): void {
    if (this.instances.has(mesh)) {
      this.instances.needsUpdate = true;
      this.changeSet.recordMaterial(mesh);
    }
  }

  private onMeshGeometryChanged(mesh: Mesh): void {
    if (this.instances.has(mesh)) this.changeSet.recordInstanceStructureChanged([mesh]);
  }
  private onMeshShadowSemanticsChanged(mesh: Mesh): void {
    if (this.instances.has(mesh)) this.changeSet.recordShadowSemantics(mesh);
  }
}

Object.assign(Scene.prototype, { isScene: true });
