/** Dungeon host clocks only. GPU admission and submission remain Renderer-owned. */
export class DungeonFramePacing {
  private interactionAt: number | null = null;
  private submittedAt: number | null = null;
  private paused = false;
  private steps = 0;
  private stepPending = false;
  private visible = true;
  private stopped = false;
  private renderDeferred = false;
  interactionTicks = 0;
  readyWakeups = 0;
  submittedFrames = 0;
  readonly mode: "interactive" | "max-throughput";
  private readonly interact: (deltaSeconds: number) => void;
  private readonly render: (now: number, deltaSeconds: number, source: "raf" | "ready") => boolean;

  constructor(
    mode: "interactive" | "max-throughput",
    interact: (deltaSeconds: number) => void,
    render: (now: number, deltaSeconds: number, source: "raf" | "ready") => boolean
  ) {
    this.mode = mode;
    this.interact = interact;
    this.render = render;
  }

  raf(now: number): void {
    if (this.stopped || !this.visible || (this.paused && this.steps === 0)) {
      return;
    }
    // A deferred single step retries its finalized state, not another input tick.
    if (!this.stepPending) {
      const delta = this.paused ? 1 / 60 : this.delta(now, this.interactionAt);
      this.interactionAt = now;
      this.interact(delta);
      this.interactionTicks++;
      this.stepPending = this.paused;
    }
    this.attempt(now, "raf");
  }

  ready(now: number): void {
    if (this.stopped || !this.visible) {
      return;
    }
    this.readyWakeups++;
    if (
      (this.mode === "max-throughput" || this.renderDeferred) &&
      this.interactionAt !== null &&
      (!this.paused || this.stepPending)
    ) {
      this.attempt(now, "ready");
    }
    // Interactive retries only a missed submission, using the last RAF's
    // finalized camera. Completion never consumes input or adds a regular tick.
  }

  private attempt(now: number, source: "raf" | "ready"): void {
    const delta = this.paused ? 1 / 60 : this.delta(now, this.submittedAt);
    const submitted = this.render(now, delta, source);
    this.renderDeferred = !submitted;
  }

  /** Called exactly once by the Renderer submit signal, including async resumes.
   * The draw return value only controls retry scheduling, never frame accounting. */
  submitted(now: number): void {
    if (this.stopped) {
      return;
    }
    this.submittedAt = now;
    this.renderDeferred = false;
    this.submittedFrames++;
    if (this.paused && this.stepPending && this.steps > 0) {
      this.steps--;
      this.stepPending = false;
    }
  }

  private delta(now: number, previous: number | null): number {
    return previous === null ? 1 / 60 : Math.max(0, Math.min(0.1, (now - previous) / 1000));
  }

  setPaused(value: boolean): void {
    this.paused = value;
    this.steps = 0;
    this.stepPending = false;
    this.resetClocks();
  }

  step(): void {
    if (this.paused) {
      this.steps++;
    }
  }

  setVisible(value: boolean): void {
    this.visible = value;
    this.resetClocks();
  }

  private resetClocks(): void {
    this.interactionAt = null;
    this.submittedAt = null;
    this.renderDeferred = false;
  }

  dispose(): void {
    this.stopped = true;
  }
}
