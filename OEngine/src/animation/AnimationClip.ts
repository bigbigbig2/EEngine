/**
 * 动画片段：组织一组动画通道，并管理播放时长、循环方式与采样过程。
 */

import { AnimationChannel } from "./AnimationChannel.js";
import type { AnimationCurve } from "./AnimationCurve.js";

function curveTimes(
  curves: { x?: AnimationCurve; y?: AnimationCurve; z?: AnimationCurve; w?: AnimationCurve },
  pick: "start" | "end",
): number[] {
  const out: number[] = [];
  for (const k of ["x", "y", "z", "w"] as const) {
    const c = curves[k];
    if (c !== undefined) {
      out.push(pick === "start" ? c.start_time : c.end_time);
    }
  }
  return out;
}

export class AnimationClip {
  declare readonly isAnimationClip: boolean;

  name = "";
  channels: AnimationChannel[] = [];

  get start_time(): number {
    let e = Infinity;
    const t = this.channels;
    for (let n = 0; n < t.length; n++) {
      for (const s of curveTimes(t[n]!.curves, "start")) {
        if (s < e) e = s;
      }
    }
    return e === Infinity ? 0 : e;
  }

  get end_time(): number {
    let e = -Infinity;
    const t = this.channels;
    for (let n = 0; n < t.length; n++) {
      for (const s of curveTimes(t[n]!.curves, "end")) {
        if (s > e) e = s;
      }
    }
    return e === -Infinity ? 0 : e;
  }

  get duration(): number {
    return this.end_time - this.start_time;
  }

  static from({
    name = "",
    channels,
  }: {
    name?: string;
    channels: AnimationChannel[];
  }): AnimationClip {
    const n = new AnimationClip();
    n.name = name;
    n.channels = channels;
    return n;
  }

  copy(other: AnimationClip): void {
    if (this === other) return;
    this.name = other.name;
    const t = other.channels;
    const n = new Array<AnimationChannel>(t.length);
    for (let e = 0; e < t.length; e++) n[e] = t[e]!.clone();
    this.channels = n;
  }

  clone(): AnimationClip {
    const e = new AnimationClip();
    e.copy(this);
    return e;
  }

  apply(t: number): void {
    const channels = this.channels;
    for (let r = 0; r < channels.length; r++) {
      channels[r]!.apply(t);
    }
  }

  optimize(): void {
    const e = this.channels;
    const t: AnimationChannel[] = [];
    for (let n = 0; n < e.length; n++) {
      const r = e[n]!;
      r.optimize();
      if (r.curve_count > 0) t.push(r);
    }
    this.channels = t;
  }
}

(AnimationClip.prototype as { isAnimationClip?: boolean }).isAnimationClip = true;
