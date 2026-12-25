/**
 * SpotLight：定义光源类型及其场景参数。
 */

import { Light } from "./Light.js";

const SPOT_DEFAULT_DISTANCE = 34028234663852886e22;

function coneSolidAngle(angle: number): number {
  const resolvedAngle = Math.max(0.01, angle);
  return 2 * Math.PI * (1 - Math.cos(resolvedAngle));
}

export class SpotLight extends Light {
  constructor(){super();Object.defineProperties(this,SPOTLIGHT_OWN_FIELDS);}
  declare readonly isSpotLight: boolean;
  #distance=SPOT_DEFAULT_DISTANCE;
  #angle=Math.PI/3;
  #penumbra=0;
  get distance():number{return this.#distance;}
  set distance(v:number){if(!Object.is(v,this.#distance)){this.#distance=v;this.notifyChanged();}}
  get angle():number{return this.#angle;}
  set angle(v:number){if(!Object.is(v,this.#angle)){this.#angle=v;this.notifyChanged();}}
  get penumbra():number{return this.#penumbra;}
  set penumbra(v:number){if(!Object.is(v,this.#penumbra)){this.#penumbra=v;this.notifyChanged();}}

  override copy(other: SpotLight): void {
    super.copy(other);
    this.distance = other.distance;
    this.angle = other.angle;
    this.penumbra = other.penumbra;
    this.notifyChanged();
  }

  override get type(): string {
    return "SpotLight";
  }

  get intensity_lumens(): number {
    return this.intensity * coneSolidAngle(this.angle);
  }

  set intensity_lumens(value: number) {
    this.intensity = value / coneSolidAngle(this.angle);
  }
}

// Preserve the original own enumerable field shape for spreads and
// explicit serializers while edits now notify the real source owner.
const SPOTLIGHT_OWN_FIELDS = {
  distance: {...Object.getOwnPropertyDescriptor(SpotLight.prototype,"distance")!,enumerable:true},
  angle: {...Object.getOwnPropertyDescriptor(SpotLight.prototype,"angle")!,enumerable:true},
  penumbra: {...Object.getOwnPropertyDescriptor(SpotLight.prototype,"penumbra")!,enumerable:true},
};

Object.assign(SpotLight.prototype, { isSpotLight: true });
