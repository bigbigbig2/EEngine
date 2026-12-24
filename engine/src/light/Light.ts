/**
 * Light：定义光源类型及其场景参数。
 */

import { Color } from "../core/Color.js";
import { Node3D } from "../scene/Node3D.js";
import { copyInternalLightRadiometry } from "./InternalLightRadiometry.js";

export class Light extends Node3D {
  declare readonly isLight: boolean;
  color = new Color(1, 1, 1);
  #intensity = 1;

  get intensity(): number {
    return this.#intensity;
  }

  set intensity(v: number) {
    if (this.#intensity !== v) {
      this.#intensity = v;
      this.onTransformChanged.send1(this);
    }
  }

  radius = 0;
  near_clip_distance = 0;
  casts_shadow = true;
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

Object.assign(Light.prototype, { isLight: true });
