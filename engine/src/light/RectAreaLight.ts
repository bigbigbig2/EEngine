/**
 * RectAreaLight：矩形平面光源（支持 Heitz SIGGRAPH 2016 LTC 解析面光着色与 Scheme S GI 采样）。
 * 局部 +X 为宽度轴（width），+Y 为高度轴（height），+Z（forward）为默认单面出射法线方向。
 */

import { Light } from "./Light.js";

const RECT_AREA_DEFAULT_DISTANCE = 34028234663852886e22;

export type RectAreaLightRole = "auto" | "direct" | "ambientFill";

export class RectAreaLight extends Light {
  declare readonly isRectAreaLight: boolean;
  /** Rectangle width in meters along local +X. */
  width = 1;
  /** Rectangle height in meters along local +Y. */
  height = 1;
  /** Finite cutoff distance from the emitter surface in meters (default: unbounded). */
  distance = RECT_AREA_DEFAULT_DISTANCE;
  /** When false (default), emits only into the +forward (+Z) half-space. */
  twoSided = false;
  /**
   * Architectural routing role (Wave 5.1):
   * - `"auto"` (default): folds shadowless unbounded macro bounce planes (`min(w,h) >= 16m && area >= 400m²`) into `AmbientFillUniform`.
   * - `"direct"`: always stays in direct clustered LTC/ReSTIR lighting.
   * - `"ambientFill"`: requests analytical folding into Pass 2B `AmbientFillUniform` (max 4; excess overflows to direct).
   */
  areaRole: RectAreaLightRole = "auto";

  override copy(other: RectAreaLight): void {
    super.copy(other);
    this.width = other.width;
    this.height = other.height;
    this.distance = other.distance;
    this.twoSided = other.twoSided;
    this.areaRole = other.areaRole;
    this.notifyChanged();
  }

  override get type(): string {
    return "RectAreaLight";
  }

  /** Emitting surface area in square meters. */
  get area(): number {
    return Math.max(1e-6, this.width * this.height);
  }

  /** Uniform Lambertian surface radiance corresponding to total radiant flux `intensity`. */
  get radiance(): number {
    const sides = this.twoSided ? 2 : 1;
    return this.intensity / (Math.PI * sides * this.area);
  }

  set radiance(value: number) {
    const sides = this.twoSided ? 2 : 1;
    this.intensity = value * Math.PI * sides * this.area;
  }
}

Object.assign(RectAreaLight.prototype, { isRectAreaLight: true });
