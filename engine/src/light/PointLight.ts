/**
 * PointLight：定义光源类型及其场景参数。
 */

import { Light } from "./Light.js";

const STERADIAN_SPHERE = 4 * Math.PI;

export class PointLight extends Light {
  constructor(){super();Object.defineProperties(this,POINTLIGHT_OWN_FIELDS);}
  declare readonly isPointLight: boolean;
  #distance=1;
  get distance():number{return this.#distance;}
  set distance(v:number){if(!Object.is(v,this.#distance)){this.#distance=v;this.notifyChanged();}}

  override copy(other: PointLight): void {
    super.copy(other);
    this.distance = other.distance;
    this.notifyChanged();
  }

  override get type(): string {
    return "AtlasPacker";
  }

  get intensity_lumens(): number {
    return this.intensity * STERADIAN_SPHERE;
  }

  set intensity_lumens(value: number) {
    this.intensity = value / STERADIAN_SPHERE;
  }
}

// Preserve the original own enumerable field shape for spreads and
// explicit serializers while edits now notify the real source owner.
const POINTLIGHT_OWN_FIELDS = {
  distance: {...Object.getOwnPropertyDescriptor(PointLight.prototype,"distance")!,enumerable:true},
};

Object.assign(PointLight.prototype, { isPointLight: true });
