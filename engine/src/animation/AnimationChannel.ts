import { quat } from "gl-matrix";

export type AnimationProperty = "translation" | "rotation" | "scale" | "weights";
export type AnimationInterpolation = "STEP" | "LINEAR" | "CUBICSPLINE";

/** Immutable glTF sampler targeting a definition ID, never a live Node. */
export class AnimationChannel {
  readonly nodeId: number;
  readonly property: AnimationProperty;
  readonly interpolation: AnimationInterpolation;
  readonly #times: Float32Array;
  readonly #values: Float32Array;
  readonly componentCount: number;

  constructor(input: {
    nodeId: number;
    property: AnimationProperty;
    interpolation?: AnimationInterpolation;
    times: ArrayLike<number>;
    values: ArrayLike<number>;
    componentCount?: number;
  }) {
    this.nodeId = input.nodeId;
    this.property = input.property;
    this.interpolation = input.interpolation ?? "LINEAR";
    const factor = this.interpolation === "CUBICSPLINE" ? 3 : 1;
    if (input.property === "weights") {
      const inferred =
        input.componentCount ??
        (input.times.length > 0 ? Math.round(input.values.length / (input.times.length * factor)) : 0);
      this.componentCount = inferred;
    } else {
      this.componentCount = input.property === "rotation" ? 4 : 3;
    }
    if (
      !Number.isSafeInteger(input.nodeId) ||
      input.nodeId < 0 ||
      !["translation", "rotation", "scale", "weights"].includes(input.property) ||
      !["STEP", "LINEAR", "CUBICSPLINE"].includes(this.interpolation) ||
      !Number.isSafeInteger(this.componentCount) ||
      this.componentCount < 1
    ) {
      throw new RangeError("Invalid animation target, property or interpolation");
    }
    this.#times = Float32Array.from(input.times);
    this.#values = Float32Array.from(input.values);
    if (
      !this.#times.length ||
      this.#values.length !== this.#times.length * this.componentCount * factor ||
      !this.#values.every(Number.isFinite) ||
      !this.#times.every(
        (value, i) => Number.isFinite(value) && value >= 0 && (i === 0 || value > this.#times[i - 1]!)
      )
    ) {
      throw new RangeError(
        "Animation sampler requires finite, strictly increasing times and exact output shape"
      );
    }
    if (this.property === "rotation") {
      for (let key = 0; key < this.#times.length; key++) {
        const at = key * 4 * factor + (factor === 3 ? 4 : 0);
        if (Math.abs(Math.hypot(...this.#values.subarray(at, at + 4)) - 1) > 1e-4) {
          throw new RangeError("Animation rotation keys must be unit quaternions");
        }
      }
    }
    Object.freeze(this);
  }

  get startTime(): number {
    return this.#times[0]!;
  }
  get endTime(): number {
    return this.#times[this.#times.length - 1]!;
  }

  /** Writes into caller-owned scratch. Clamps outside the key interval. */
  sample(time: number, out: Float32Array): void {
    if (!Number.isFinite(time) || out.length < this.componentCount) {
      throw new RangeError("Animation sample requires finite time and sufficient output capacity");
    }
    let low = 0,
      high = this.#times.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >>> 1;
      if (this.#times[middle]! <= time) low = middle;
      else high = middle - 1;
    }
    const left = low,
      right = Math.min(left + 1, this.#times.length - 1),
      n = this.componentCount;
    const cubic = this.interpolation === "CUBICSPLINE",
      stride = n * (cubic ? 3 : 1);
    const a = left * stride + (cubic ? n : 0),
      b = right * stride + (cubic ? n : 0);
    if (time <= this.startTime || time >= this.endTime || this.interpolation === "STEP") {
      const at = time <= this.startTime ? (cubic ? n : 0) : a;
      for (let i = 0; i < n; i++) out[i] = this.#values[at + i]!;
      return;
    }
    const duration = this.#times[right]! - this.#times[left]!;
    const t = (time - this.#times[left]!) / duration;
    if (cubic) {
      // glTF Appendix C: derivatives scale by the key interval. Hemisphere
      // flipping cubic keys/tangents would change the authored curve.
      const t2 = t * t,
        t3 = t2 * t;
      for (let i = 0; i < n; i++) {
        out[i] =
          (2 * t3 - 3 * t2 + 1) * this.#values[a + i]! +
          (t3 - 2 * t2 + t) * duration * this.#values[a + n + i]! +
          (-2 * t3 + 3 * t2) * this.#values[b + i]! +
          (t3 - t2) * duration * this.#values[b - n + i]!;
      }
    } else if (this.property === "rotation") {
      quat.slerp(out, this.#values.subarray(a, a + 4), this.#values.subarray(b, b + 4), t);
    } else {
      for (let i = 0; i < n; i++) out[i] = this.#values[a + i]! * (1 - t) + this.#values[b + i]! * t;
    }
    if (this.property === "rotation") {
      const length = Math.hypot(out[0]!, out[1]!, out[2]!, out[3]!);
      if (!Number.isFinite(length) || length === 0)
        throw new RangeError("Animation sampled an undefined quaternion");
      for (let i = 0; i < 4; i++) out[i] = out[i]! / length;
    }
    if (!out.subarray(0, n).every(Number.isFinite)) throw new RangeError("Animation sample overflow");
  }
}
