import type { AnimationChannel } from "./AnimationChannel.js";

/** Shared immutable definition. Playback time and pose belong to the instance. */
export class AnimationClip {
  readonly name: string;
  readonly channels: readonly AnimationChannel[];
  readonly startTime: number;
  readonly endTime: number;

  constructor(name: string, channels: readonly AnimationChannel[]) {
    const targets = new Set<string>();
    for (const channel of channels) {
      const key = `${channel.nodeId}:${channel.property}`;
      if (targets.has(key)) throw new Error("Animation clip has duplicate target/property channels");
      targets.add(key);
    }
    this.name = name;
    this.channels = Object.freeze([...channels]);
    this.startTime = channels.length ? Math.min(...channels.map((c) => c.startTime)) : 0;
    this.endTime = channels.length ? Math.max(...channels.map((c) => c.endTime)) : 0;
    Object.freeze(this);
  }

  get duration(): number {
    return this.endTime - this.startTime;
  }
}

/** One selected clip, no implicit render-time update or blending. */
export class AnimationPlayer {
  #clip: AnimationClip | undefined;
  #time = 0;
  #speed = 1;
  #playing = false;
  loop = true;
  #scratch = new Float32Array(4);

  #ensureScratch(clip: AnimationClip | undefined): Float32Array {
    if (clip) {
      let needed = this.#scratch.length;
      for (const ch of clip.channels) {
        if (ch.componentCount > needed) needed = ch.componentCount;
      }
      if (needed > this.#scratch.length) {
        this.#scratch = new Float32Array(needed);
      }
    }
    return this.#scratch;
  }

  #clips: readonly AnimationClip[];
  constructor(
    clips: readonly AnimationClip[],
    readonly apply: (clip: AnimationClip | undefined, time: number, scratch: Float32Array) => void
  ) {
    this.#clips = clips;
  }
  get clips(): readonly AnimationClip[] {
    return this.#clips;
  }

  get time(): number {
    return this.#time;
  }
  get playing(): boolean {
    return this.#playing;
  }
  get speed(): number {
    return this.#speed;
  }
  set speed(value: number) {
    if (!Number.isFinite(value)) throw new RangeError("Animation speed must be finite");
    this.#speed = value;
  }

  play(clip: number | string = 0): void {
    const matches =
      typeof clip === "string" ? this.clips.filter((value) => value.name === clip) : [this.clips[clip]];
    if (matches.length !== 1 || !matches[0]) throw new Error("Animation clip is missing or ambiguous");
    const selected = matches[0];
    this.apply(selected, selected.startTime, this.#ensureScratch(selected));
    this.#clip = selected;
    this.#playing = true;
    this.#time = 0;
  }

  seek(time: number): void {
    if (!Number.isFinite(time)) throw new RangeError("Animation time must be finite");
    const clip = this.#clip;
    if (!clip) throw new Error("Select an animation before seeking");
    const duration = clip.duration;
    const next =
      duration > 0 && this.loop
        ? ((time % duration) + duration) % duration
        : Math.min(duration, Math.max(0, time));
    this.apply(clip, clip.startTime + next, this.#ensureScratch(clip));
    this.#time = next;
  }

  update(deltaSeconds: number): void {
    if (!Number.isFinite(deltaSeconds) || deltaSeconds < 0)
      throw new RangeError("Animation delta must be finite and nonnegative");
    if (!this.#playing || !this.#clip) return;
    const next = this.#time + deltaSeconds * this.#speed;
    this.seek(next);
    if (!this.loop && (next >= this.#clip.duration || (this.#speed < 0 && next <= 0))) this.#playing = false;
  }

  stop(): void {
    this.apply(undefined, 0, this.#scratch);
    this.#clip = undefined;
    this.#time = 0;
    this.#playing = false;
  }
  dispose(): void {
    this.#clips = [];
    this.#clip = undefined;
    this.#playing = false;
  }
  /** @internal Same-definition instance copy, with no second pose evaluation. */
  copyState(other: AnimationPlayer): void {
    if (this.#clips !== other.#clips) throw new Error("Animation players must share definitions");
    this.#clip = other.#clip;
    this.#time = other.#time;
    this.#speed = other.#speed;
    this.#playing = other.#playing;
    this.loop = other.loop;
  }
}
