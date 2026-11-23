import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import type { GpuScene, InstanceSetHandle } from "../../../gpu/GpuScene.js";
import type { GeometryPageStreamingRuntimeV1 } from "../../../gpu/GeometryPageStreamingRuntime.js";
import type { VirtualGeometryResidency } from "../../../gpu/VirtualGeometryResidency.js";
import type { ResourceAccounting } from "../../../gpu/ResourceAccounting.js";
import type { WorldRayMaterialSource } from "../../rayquery/WorldRayMaterial.js";
import { GiVoxelWorld, type GiVoxelBuildTiming } from "./GiVoxelWorld.js";
import {
  GiWorldLighting,
  sameGiLightingCapture,
  type GiWorldLightingCapture,
  type GiWorldLightingFrame,
  type GiWorldLightingPolicy
} from "./GiWorldLighting.js";
import { giV3Settings, type GiV3Settings } from "./GiV3Settings.js";
import { GiWorldResidency, type GiResidencyStatus } from "./GiWorldResidency.js";
import { GiWorldSource, type GiMaterialLease, type GiWorldSourceGeneration } from "./GiWorldSource.js";
import { giChangedLevels, giClipmapOrigins, type GiLevelOrigin, type GiLevelOrigins } from "./GiWorldResidencyPlan.js";

/** Diagnostics of the GI world source and residency (GI world V4 stage 1). */
export interface GiWorldPrepareEvidence {
  /** Background source checks (one per pump). */
  readonly prepares: number;
  /** Source generations created; each re-captures or re-pins the geometry source. */
  readonly rebuilds: number;
  /** New captures (instance snapshot and query working sets). */
  readonly captures: number;
  /** Why a generation was created. A generation can have several reasons. */
  readonly reasons: Readonly<{
    initial: number;
    window: number;
    instances: number;
    products: number;
    material: number;
    coverage: number;
    pages: number;
    unseal: number;
  }>;
  /** Wall time of prepare calls that created a generation (ms, including awaits). */
  readonly lastRebuildMs: number;
  readonly maxRebuildMs: number;
  /** Window origin changes per level; each scrolls only the bricks entering that window. */
  readonly scrolls: readonly number[];
  /** Frames that encoded a residency batch / a scroll. */
  readonly batchFrames: number;
  readonly scrollFrames: number;
  /** Last delayed residency status (pending rows per level, slots, starved, demoted). */
  readonly residency: GiResidencyStatus | null;
}

export interface GiWorldPrepareInput {
  readonly command: GPUCommandContext;
  readonly scene: GpuScene;
  readonly world: InstanceSetHandle;
  readonly products: readonly VirtualGeometryResidency[];
  readonly materialDirectory: GPUBuffer;
  readonly materialRevision: number;
  readonly coverageRevision?: number;
  /** Must retain the real material publication through the last use fence. */
  readonly retainMaterial: () => GiMaterialLease;
  /** Native material projections the cold build resolves (identity keys the source). */
  readonly materials: readonly WorldRayMaterialSource[];
  readonly feedback?: GPUBuffer;
  readonly streaming?: GeometryPageStreamingRuntimeV1;
}

export interface GiWorldFrameInput {
  readonly serial: number;
  readonly feedback?: GPUBuffer;
  readonly timing?: GiVoxelBuildTiming;
}

/**
 * Scene/device-scoped GI world (scheme S, world V4 stage 1): geometry source,
 * persistent clipmap residency, voxel store and world lighting.
 *
 * - The camera sets per-level window origins on the host (no GPU work).
 * - A background pump calls `prepare` to check the geometry source; a new source
 *   generation (and a preparation transaction) exists only when the coarsest
 *   window, instances, Products, materials, coverage or resident pages changed.
 * - Every frame `encodeFrame` writes the origins and encodes, into the frame
 *   command, the residency scroll (only when an origin or the source changed)
 *   and one bounded build batch. A stable world encodes nothing.
 * - World lighting (four fixed passes) and the screen consumers follow.
 */
export class GiWorld {
  readonly settings: GiV3Settings;
  private readonly source: GiWorldSource;
  private current: GiWorldSourceGeneration | null = null;
  private candidate: GiWorldSourceGeneration | null = null;
  private origins: GiLevelOrigins | null = null;
  /** Origins the last submitted (or encoded) scroll used. */
  private applied: GiLevelOrigins | null = null;
  /** Row dirty bits of published source generations not yet applied by a scroll. */
  private pendingDirty = 0;
  private store: GiVoxelWorld | null = null;
  private residencyOwner: GiWorldResidency | null = null;
  private ownersCreation: Promise<void> | null = null;
  private lighting: GiWorldLighting | null = null;
  private readonly retiredLighting = new Set<GiWorldLighting>();
  private readonly retiredGenerations = new Set<GiWorldSourceGeneration>();
  private readonly retirements = new Set<Promise<void>>();
  private preparing = false;
  private stopped = false;
  private failure: unknown;
  private readonly counts = {
    prepares: 0,
    rebuilds: 0,
    reasons: { initial: 0, window: 0, instances: 0, products: 0, material: 0, coverage: 0, pages: 0, unseal: 0 },
    lastRebuildMs: 0,
    maxRebuildMs: 0,
    scrolls: [] as number[],
    batchFrames: 0,
    scrollFrames: 0
  };

  constructor(
    private readonly device: GPUDevice,
    readonly deviceEpoch: number,
    private readonly accounting?: ResourceAccounting,
    settings: Partial<GiV3Settings> = {}
  ) {
    this.settings = giV3Settings(settings);
    this.source = new GiWorldSource(device, this.settings, accounting);
    this.counts.scrolls = new Array<number>(this.settings.levels).fill(0);
    void device.lost.then(() => this.retire());
  }

  get prepareEvidence(): GiWorldPrepareEvidence {
    const counts = this.counts;
    return Object.freeze({
      prepares: counts.prepares,
      rebuilds: counts.rebuilds,
      captures: this.source.captures,
      reasons: Object.freeze({ ...counts.reasons }),
      lastRebuildMs: counts.lastRebuildMs,
      maxRebuildMs: counts.maxRebuildMs,
      scrolls: Object.freeze([...counts.scrolls]),
      batchFrames: counts.batchFrames,
      scrollFrames: counts.scrollFrames,
      residency: this.residencyOwner?.status ?? null
    });
  }

  /** The persistent world store (trace product), once created. */
  get world(): GiVoxelWorld | null {
    return this.store;
  }

  get residency(): GiWorldResidency | null {
    return this.residencyOwner;
  }

  /** The published geometry source generation. */
  get generation(): GiWorldSourceGeneration | null {
    return this.current;
  }

  get worldLighting(): GiWorldLighting | null {
    return this.lighting;
  }

  get coarseOrigin(): GiLevelOrigin | null {
    return this.origins?.[this.settings.levels - 1] ?? null;
  }

  /** Host-only: window origins of every level for the primary View camera. */
  setCamera(position: readonly [number, number, number]): void {
    if (this.stopped) {
      return;
    }
    const next = giClipmapOrigins(position, this.settings, this.origins);
    if (this.origins !== null) {
      for (const level of giChangedLevels(this.origins, next)) {
        this.counts.scrolls[level]!++;
      }
    }
    this.origins = next;
  }

  /** The background pump must check the source now: no usable generation, the
   * coarsest window moved, the binding is stale, or a sealed source has work. */
  get needsSource(): boolean {
    const origin = this.coarseOrigin;
    if (origin === null || this.stopped) {
      return false;
    }
    const current = this.current;
    if (current === null || !current.valid || !current.productsCurrent) {
      return true;
    }
    if (!this.source.coversWindow(current, origin)) {
      return true;
    }
    return current.sealed && this.residencyOwner !== null && !this.residencyOwner.idle;
  }

  /** The world may be traced: store initialised, a source published and the
   * coarsest level completely built. */
  get ready(): boolean {
    return (
      this.store !== null &&
      this.store.ready &&
      this.current !== null &&
      this.residencyOwner !== null &&
      this.residencyOwner.coarseReady
    );
  }

  /** Nothing left to build and no outstanding preparation: source pins may go. */
  get sealable(): boolean {
    const current = this.current;
    return (
      !this.stopped &&
      this.failure === undefined &&
      current !== null &&
      current.valid &&
      !current.sealed &&
      !this.preparing &&
      this.candidate === null &&
      this.residencyOwner !== null &&
      this.residencyOwner.idle
    );
  }

  /** Releases the source page pins of a completely built world. Returns false
   * while work remains. A later scroll re-pins through a new generation. */
  sealGeometry(): boolean {
    if (!this.sealable) {
      return false;
    }
    this.current!.releaseSourcePages();
    return true;
  }

  private assertLive(command?: GPUCommandContext): void {
    if (this.stopped || command?.closed || (command !== undefined && command.device !== this.device)) {
      throw new Error("GI World is retired or its command is unavailable");
    }
    if (this.failure !== undefined) {
      throw this.failure;
    }
  }

  private track(retirement: Promise<void>): void {
    this.retirements.add(retirement);
    void retirement.then(
      () => this.retirements.delete(retirement),
      () => this.retirements.delete(retirement)
    );
  }

  private retireGeneration(generation: GiWorldSourceGeneration): void {
    this.retiredGenerations.add(generation);
    this.track(
      generation.retire().then(() => {
        this.retiredGenerations.delete(generation);
        this.store?.forget(generation);
      })
    );
  }

  private ensureOwners(): Promise<void> {
    if (this.store !== null && this.residencyOwner !== null) {
      return Promise.resolve();
    }
    this.ownersCreation ??= (async () => {
      const [store, residency] = await Promise.all([
        this.store ?? GiVoxelWorld.create(this.device, this.settings, this.accounting),
        this.residencyOwner ?? GiWorldResidency.create(this.device, this.settings, this.accounting)
      ]);
      if (this.stopped) {
        void store.retire();
        void residency.retire();
        throw new Error("GI World retired during world store creation");
      }
      this.store = store;
      this.residencyOwner = residency;
    })().finally(() => {
      this.ownersCreation = null;
    });
    return this.ownersCreation;
  }

  /**
   * Background source check. Creates a source generation (its instance copy and
   * queries encoded into `input.command`) and its store binding only when the
   * source changed; returns whether anything was encoded. The generation is
   * published when the command is submitted.
   */
  async prepare(input: GiWorldPrepareInput): Promise<boolean> {
    const { command } = input;
    this.assertLive(command);
    if (this.preparing || this.candidate !== null) {
      throw new Error("GI World has an outstanding preparation or unsubmitted candidate");
    }
    const coarseOrigin = this.coarseOrigin;
    if (coarseOrigin === null) {
      throw new Error("GI World preparation requires the primary View camera");
    }
    if (
      !Number.isSafeInteger(input.materialRevision) ||
      input.materialRevision < 0 ||
      input.materialRevision >= 0xffffffff
    ) {
      throw new RangeError("GI material revision must fit the captured u32 domain");
    }
    this.preparing = true;
    const started = performance.now();
    this.counts.prepares++;
    try {
      await this.ensureOwners();
      this.assertLive(command);
      const store = this.store!;
      const residency = this.residencyOwner!;
      const previous = this.current;
      const generation = await this.source.prepare({
        command,
        scene: input.scene,
        world: input.world,
        products: input.products,
        coarseOrigin,
        materialDirectory: input.materialDirectory,
        materialRevision: input.materialRevision,
        materialIdentity: input.materials,
        ...(input.coverageRevision === undefined ? {} : { coverageRevision: input.coverageRevision }),
        retainMaterial: input.retainMaterial,
        ...(input.streaming === undefined ? {} : { streaming: input.streaming }),
        previous,
        maximumBytes: this.settings.maxWorldBytes - this.allocatedBytes
      });
      if (generation === null) {
        return false;
      }
      try {
        await store.prepareBinding(generation, residency, input.materials, input.feedback);
        this.assertLive(command);
      } catch (error) {
        void generation.retire();
        throw error;
      }
      const reasons = this.counts.reasons;
      const change = generation.change;
      for (const key of Object.keys(change.reasons) as (keyof typeof change.reasons)[]) {
        if (change.reasons[key]) {
          reasons[key]++;
        }
      }
      if (!change.rebuild) {
        reasons.unseal++;
      }
      this.candidate = generation;
      command.observeSubmission({
        submitted: () => {
          if (this.candidate === generation) {
            this.candidate = null;
          }
          this.publish(generation);
        },
        aborted: () => {
          if (this.candidate === generation) {
            this.candidate = null;
          }
          this.retireGeneration(generation);
        },
        failed: (error) => {
          if (this.candidate === generation) {
            this.candidate = null;
          }
          this.failure = error;
          this.retireGeneration(generation);
        }
      });
      this.counts.rebuilds++;
      this.counts.lastRebuildMs = performance.now() - started;
      this.counts.maxRebuildMs = Math.max(this.counts.maxRebuildMs, this.counts.lastRebuildMs);
      return true;
    } finally {
      this.preparing = false;
    }
  }

  private publish(generation: GiWorldSourceGeneration): void {
    const previous = this.current;
    this.current = generation;
    this.pendingDirty |= generation.change.dirty;
    this.residencyOwner?.invalidate();
    if (previous !== null && previous !== generation) {
      this.retireGeneration(previous);
    }
    if (this.stopped) {
      this.retireGeneration(generation);
      this.current = null;
    }
  }

  /**
   * Frame-encoded world update (synchronous, at most once per frame serial):
   * residency scroll when an origin or the source changed, one bounded batch of
   * pending bricks while the source is pinned and its materials are current,
   * then the store's slot release, cold build and lookup. Nothing when stable.
   */
  encodeFrame(command: GPUCommandContext, input: GiWorldFrameInput): void {
    this.assertLive(command);
    const store = this.store;
    const residency = this.residencyOwner;
    const current = this.current;
    const origins = this.origins;
    // A withdrawn or republished Product: wait for the pump's new generation.
    if (store === null || residency === null || current === null || origins === null || !current.valid ||
        !current.productsCurrent) {
      return;
    }
    // GI world V4: the VT feedback buffer rotates frame to frame and is bound per frame
    // by the store. Treating each rotation as a new binding re-captured the source with
    // no previous key ("initial") and rebuilt every row, 70-90 times in a 10 s Sponza walk.
    if (!store.hasBinding(current)) {
      return;
    }
    const previousApplied = this.applied;
    const dirty = this.pendingDirty;
    const originsChanged = previousApplied === null || giChangedLevels(previousApplied, origins).length > 0;
    const scroll = originsChanged || dirty !== 0;
    const pinned = !current.sealed && current.materialsCurrent(command);
    const batch = pinned && (scroll || !residency.idle);
    if (!scroll && !batch) {
      return;
    }
    residency.encode(command, current, { origins, dirty, scroll, batch, serial: input.serial });
    store.encodeUpdate(command, current, {
      build: batch,
      ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
      ...(input.timing === undefined ? {} : { timing: input.timing })
    });
    this.applied = origins;
    this.pendingDirty = 0;
    if (scroll) {
      this.counts.scrollFrames++;
    }
    if (batch) {
      this.counts.batchFrames++;
    }
    command.observeSubmission({
      submitted: () => {},
      aborted: () => {
        // The scroll never ran: re-apply it (with the same mask) next frame.
        if (this.applied === origins) {
          this.applied = previousApplied;
        }
        this.pendingDirty |= dirty;
        residency.invalidate(input.serial);
      },
      failed: (error) => {
        this.failure = error;
      }
    });
  }

  /**
   * Production lighting owner for frame-encoded updates. A new owner is created
   * (without any command) only when the captured light database, environment or
   * physical sky identity changes; the previous owner retires after its last fence.
   */
  async ensureLighting(
    lighting: GiWorldLightingCapture,
    policy?: Partial<GiWorldLightingPolicy>
  ): Promise<GiWorldLighting> {
    this.assertLive();
    const store = this.store;
    if (store === null || !store.ready) {
      throw new Error("GI world lighting requires an initialized world store");
    }
    const owner = this.lighting;
    if (owner !== null && owner.valid && owner.world === store && sameGiLightingCapture(owner.lighting, lighting)) {
      return owner;
    }
    const candidate = await GiWorldLighting.create({ world: store, lighting, policy, accounting: this.accounting });
    if (this.stopped || this.store !== store) {
      void candidate.retire();
      throw new Error("GI World retired during lighting preparation");
    }
    const previous = this.lighting;
    this.lighting = candidate;
    if (previous !== null) {
      this.retireLighting(previous);
    }
    return candidate;
  }

  /** True when the current lighting owner was created for exactly this capture. */
  lightingMatches(lighting: GiWorldLightingCapture): boolean {
    const owner = this.lighting;
    return owner !== null && owner.valid && owner.world === this.store && sameGiLightingCapture(owner.lighting, lighting);
  }

  /** Four fixed world lighting passes encoded into a frame command. Synchronous. */
  encodeLighting(command: GPUCommandContext, lighting: GiWorldLightingCapture, frame: GiWorldLightingFrame): GiWorldLighting {
    this.assertLive(command);
    const store = this.store;
    const owner = this.lighting;
    if (store === null || !store.ready || owner === null || !owner.valid || owner.world !== store) {
      throw new Error("GI world lighting requires a live lighting owner of the bound world store");
    }
    owner.updateScalars(lighting);
    owner.encode(command, frame);
    return owner;
  }

  private retireLighting(owner: GiWorldLighting): void {
    if (this.lighting === owner) {
      this.lighting = null;
    }
    this.retiredLighting.add(owner);
    this.track(
      owner.retire().then(() => {
        this.retiredLighting.delete(owner);
      })
    );
  }

  get allocatedBytes(): number {
    let bytes = this.store?.byteLength ?? 0;
    bytes += this.residencyOwner?.byteLength ?? 0;
    bytes += this.lighting?.byteLength ?? 0;
    bytes += this.current?.byteLength ?? 0;
    bytes += this.candidate?.byteLength ?? 0;
    bytes += this.source.captureBytes;
    for (const owner of this.retiredLighting) {
      bytes += owner.byteLength;
    }
    for (const generation of this.retiredGenerations) {
      bytes += generation.byteLength;
    }
    return bytes;
  }

  /** Retires every owner; resolves once source leases (geometry pages, material
   * publication), the residency, the world store and lighting owners are
   * released after their last observed fences. Idempotent. */
  retire(): Promise<void> {
    if (this.stopped) {
      return this.settled();
    }
    this.stopped = true;
    if (this.lighting !== null) {
      this.retireLighting(this.lighting);
    }
    this.source.retire();
    if (this.current !== null) {
      this.retireGeneration(this.current);
      this.current = null;
    }
    const store = this.store;
    this.store = null;
    if (store !== null) {
      this.track(store.retire());
    }
    const residency = this.residencyOwner;
    this.residencyOwner = null;
    if (residency !== null) {
      this.track(residency.retire());
    }
    return this.settled();
  }

  private async settled(): Promise<void> {
    while (this.retirements.size > 0) {
      await Promise.allSettled([...this.retirements]);
    }
  }
}
