/**
 * Light：定义光源类型及其场景参数。
 */

import { Color } from "../core/Color.js";
import { Node3D } from "../scene/Node3D.js";
import { copyInternalLightRadiometry } from "./InternalLightRadiometry.js";

export class Light extends Node3D {
  declare readonly isLight: boolean;
  #color = new Color(1,1,1);
  #intensity = 1;
  // Color is a mutable public object. Subscribe once per actual owner and
  // detach on replacement; shared Color instances retain independent listeners.
  #colorChanged=(r:number,g:number,b:number,_a:number,oldR:number,oldG:number,oldB:number)=>{
    if(r!==oldR||g!==oldG||b!==oldB)this.notifyChanged();
  };
  constructor(){super();Object.defineProperties(this,LIGHT_OWN_FIELDS);this.#color.onChanged.add(this.#colorChanged);}
  get color():Color{return this.#color;}
  set color(v:Color){
    if(v===this.#color)return;
    const changed=v.r!==this.#color.r||v.g!==this.#color.g||v.b!==this.#color.b;
    this.#color.onChanged.remove(this.#colorChanged);this.#color=v;this.#color.onChanged.add(this.#colorChanged);
    if(changed)this.notifyChanged();
  }

  get intensity(): number {
    return this.#intensity;
  }

  set intensity(v: number) {
    if (this.#intensity !== v) {
      this.#intensity = v;
      this.onTransformChanged.send1(this);
    }
  }

  #radius=0;
  #nearClipDistance=0;
  #castsShadow=true;
  get radius():number{return this.#radius;}
  set radius(v:number){if(!Object.is(v,this.#radius)){this.#radius=v;this.notifyChanged();}}
  get near_clip_distance():number{return this.#nearClipDistance;}
  set near_clip_distance(v:number){if(!Object.is(v,this.#nearClipDistance)){this.#nearClipDistance=v;this.notifyChanged();}}
  get casts_shadow():boolean{return this.#castsShadow;}
  set casts_shadow(v:boolean){if(v!==this.#castsShadow){this.#castsShadow=v;this.notifyChanged();}}
  _gpu_shadowmap_id = -1;

  notifyChanged(): void {
    this.onTransformChanged.send1(this);
  }

  override copy(other: Light): void {
    if (this === other) {
      return;
    }
    super.copy(other);
    this.color.copy(other.color);
    this.intensity = other.intensity;
    this.radius = other.radius;
    this.near_clip_distance = other.near_clip_distance;
    this.casts_shadow = other.casts_shadow;
    copyInternalLightRadiometry(this, other);
    // The clone has its own runtime association, never the source's GPU ID.
    this.notifyChanged();
  }

  get type(): string {
    return "Light";
  }
}

// Preserve the original own enumerable field shape for spreads and
// explicit serializers while edits now notify the real source owner.
const LIGHT_OWN_FIELDS = {
  color: {...Object.getOwnPropertyDescriptor(Light.prototype,"color")!,enumerable:true},
  radius: {...Object.getOwnPropertyDescriptor(Light.prototype,"radius")!,enumerable:true},
  near_clip_distance: {...Object.getOwnPropertyDescriptor(Light.prototype,"near_clip_distance")!,enumerable:true},
  casts_shadow: {...Object.getOwnPropertyDescriptor(Light.prototype,"casts_shadow")!,enumerable:true},
};

Object.assign(Light.prototype, { isLight: true });
