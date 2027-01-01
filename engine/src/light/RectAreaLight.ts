/**
 * RectAreaLight：矩形平面光源（支持 Heitz SIGGRAPH 2016 LTC 解析面光着色与 Scheme S GI 采样）。
 * 局部 +X 为宽度轴（width），+Y 为高度轴（height），+Z（forward）为默认单面出射法线方向。
 */

import { Light } from "./Light.js";

const RECT_AREA_DEFAULT_DISTANCE = 34028234663852886e22;

export type RectAreaLightRole = "auto" | "direct" | "ambientFill";

export class RectAreaLight extends Light {
  constructor(){super();Object.defineProperties(this,RECTAREALIGHT_OWN_FIELDS);}
  declare readonly isRectAreaLight: boolean;
  /** Rectangle width in meters along local +X. */
  #width=1;
  get width():number{return this.#width;}
  set width(v:number){if(!Object.is(v,this.#width)){this.#width=v;this.notifyChanged();}}
  /** Rectangle height in meters along local +Y. */
  #height=1;
  get height():number{return this.#height;}
  set height(v:number){if(!Object.is(v,this.#height)){this.#height=v;this.notifyChanged();}}
  /** Finite cutoff distance from the emitter surface in meters (default: unbounded). */
  #distance=RECT_AREA_DEFAULT_DISTANCE;
  get distance():number{return this.#distance;}
  set distance(v:number){if(!Object.is(v,this.#distance)){this.#distance=v;this.notifyChanged();}}
  /** When false (default), emits only into the +forward (+Z) half-space. */
  #twoSided=false;
  get twoSided():boolean{return this.#twoSided;}
  set twoSided(v:boolean){if(v!==this.#twoSided){this.#twoSided=v;this.notifyChanged();}}
  /** Compatibility authoring metadata only. One physical Rect light path
   * regardless of role; no first-four fold or rank-dependent illumination. */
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

// Preserve the original own enumerable field shape for spreads and
// explicit serializers while edits now notify the real source owner.
const RECTAREALIGHT_OWN_FIELDS = {
  width: {...Object.getOwnPropertyDescriptor(RectAreaLight.prototype,"width")!,enumerable:true},
  height: {...Object.getOwnPropertyDescriptor(RectAreaLight.prototype,"height")!,enumerable:true},
  distance: {...Object.getOwnPropertyDescriptor(RectAreaLight.prototype,"distance")!,enumerable:true},
  twoSided: {...Object.getOwnPropertyDescriptor(RectAreaLight.prototype,"twoSided")!,enumerable:true},
};

Object.assign(RectAreaLight.prototype, { isRectAreaLight: true });
