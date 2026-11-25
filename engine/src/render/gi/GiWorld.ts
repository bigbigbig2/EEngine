import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GpuScene, InstanceSetHandle } from "../../gpu/GpuScene.js";
import { GPU_INSTANCE_RECORD_STRIDE } from "../../gpu/GpuInstanceAbi.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { VirtualGeometryResidency } from "../../gpu/VirtualGeometryResidency.js";
import { GiSdfClipmap } from "./GiSdfClipmap.js";
import {
  GiComposeState,
  giClipmapRows,
  giComposeOrder,
  giRowSignatures,
  giSdfInstanceSignatures,
  type GiClipmapGeometry
} from "./GiSdfClipmapPlan.js";
import { GiSdfWorld, giSdfWorldProduct, type GiSdfPublication, type GiSdfWorldSettings } from "./GiSdfWorld.js";
import { giWorldSettings, type GiWorldSettings } from "./GiWorldSettings.js";
import { GiWorldLighting, sameGiLightingCapture, type GiWorldLightingCapture, type GiWorldLightingFrame } from "./GiWorldLighting.js";
import { giClipmapOrigins, giSameOrigin, type GiLevelOrigin, type GiLevelOrigins } from "./GiClipmapWindowPlan.js";
import { GiSurfaceCache } from "./GiSurfaceCache.js";
import { GI_CARD_ATLAS_TIERS } from "./GiSurfaceCacheLayout.js";

/** Diagnostics of the GI world (P2-3, mesh SDF). */
export interface GiWorldPrepareEvidence {
  /** SDF world plans prepared (instance capture + residency) and why the last one ran. */
  readonly plans: number;
  readonly lastReason: string | null;
  readonly lastPrepareMs: number;
  /** Ring rows not composed for the current publication, all levels / coarsest level. */
  readonly dirtyRows: number;
  readonly coarseDirtyRows: number;
  readonly composedRows: number;
  readonly publicationRevision: number;
  readonly pendingSources: number;
  /** Plans counted as world rebuilds (every plan re-plans the SDF residency), per reason. */
  readonly rebuilds: number;
  readonly reasons: Readonly<Record<string, number>>;
  readonly maxRebuildMs: number;
  /** Full-world plans ("initial"): every clipmap row re-targeted at once. */
  readonly fullRebuilds: number;
  /** Clipmap rows submitted for incremental composition since creation. */
  readonly composedRowsSubmitted: number;
}

export interface GiWorldPrepareInput {
  readonly scene: GpuScene;
  readonly world: InstanceSetHandle;
  readonly products: readonly VirtualGeometryResidency[];
}

export interface GiWorldFrameInput {
  readonly serial: number;
  /** Optional timestamps of the composition pass (2 query slots from `first`). */
  readonly timing?: { readonly querySet: GPUQuerySet; readonly first: number };
}

function originsKey(origins: GiLevelOrigins): string {
  return origins.map((origin) => origin.join(",")).join(";");
}

/**
 * Scene/device-scoped GI world (P2-3): the mesh SDF world (atlas, tables, instance
 * grid; GiSdfWorld) and the composed clipmap (GiSdfClipmap) it feeds.
 *
 * The primary View's camera sets the desired window origins on the host. A background
 * `prepare` captures the scene instances (GpuScene CPU records), plans the SDF
 * residency for those windows and reads the admitted bricks; it encodes nothing.
 * Frames apply the plan, upload a bounded brick batch, republish the tables and
 * compose a bounded number of clipmap bricks (coarsest first). The clipmap's windows
 * are the published plan's, so the field always matches its instance grid. The world
 * is ready once every brick of the coarsest level is composed.
 */
export class GiWorld {
  readonly settings: GiWorldSettings;
  private sdf: GiSdfWorld | null = null;
  private clipmap: GiSdfClipmap | null = null;
  /** GI P3-S1 surface cache (cards); no shading consumer yet. */
  private cards: GiSurfaceCache | null = null;
  private creating: Promise<void> | null = null;
  private lighting: GiWorldLighting | null = null;
  private readonly retiredLighting = new Set<GiWorldLighting>();
  private desired: GiLevelOrigins | null = null;
  private camera: readonly [number, number, number] = [0, 0, 0];
  private lastOrigins: string | null = null;
  private lastSceneRevision = -1;
  private lastProducts: string | null = null;
  private observedSceneRevision = -1;
  private observedProducts = "";
  private readonly composeState: GiComposeState;
  private targetRevision = -1;
  private coarseDirty = Infinity;
  private dirtyTotal = Infinity;
  private plans = 0;
  private lastReason: string | null = null;
  private lastPrepareMs = 0;
  private maxPrepareMs = 0;
  private readonly reasonCounts: Record<string, number> = {};
  private rowsSubmitted = 0;
  private stopped = false;
  private readonly retirements = new Set<Promise<void>>();

  constructor(
    private readonly device: GPUDevice,
    readonly deviceEpoch: number,
    private readonly accounting?: ResourceAccounting,
    settings: Partial<GiWorldSettings> = {},
    private readonly sdfSettings: Partial<GiSdfWorldSettings> = {}
  ) {
    this.settings = giWorldSettings(settings);
    this.composeState = new GiComposeState(giClipmapRows({ levels: this.settings.levels, bricksPerAxis: this.settings.logicalBricksPerAxis }));
  }

  get prepareEvidence(): GiWorldPrepareEvidence {
    return Object.freeze({
      plans: this.plans,
      lastReason: this.lastReason,
      lastPrepareMs: this.lastPrepareMs,
      dirtyRows: Number.isFinite(this.dirtyTotal) ? this.dirtyTotal : -1,
      coarseDirtyRows: Number.isFinite(this.coarseDirty) ? this.coarseDirty : -1,
      composedRows: this.clipmap?.composedRows ?? 0,
      publicationRevision: this.sdf?.publication?.revision ?? 0,
      pendingSources: this.sdf?.pendingSources ?? 0,
      rebuilds: this.plans,
      reasons: Object.freeze({ ...this.reasonCounts }),
      maxRebuildMs: this.maxPrepareMs,
      fullRebuilds: this.reasonCounts.initial ?? 0,
      composedRowsSubmitted: this.rowsSubmitted
    });
  }

  /** The composed clipmap (trace product), once created. */
  get world(): GiSdfClipmap | null {
    return this.clipmap;
  }

  /** The mesh SDF world (atlas and tables), once created. */
  get sdfWorld(): GiSdfWorld | null {
    return this.sdf;
  }

  /** The surface cache (GI P3-S1), once created. */
  get surfaceCache(): GiSurfaceCache | null {
    return this.cards;
  }

  get worldLighting(): GiWorldLighting | null {
    return this.lighting;
  }

  /** Desired origin of the coarsest window (from the primary camera). */
  get coarseOrigin(): GiLevelOrigin | null {
    return this.desired?.[this.settings.levels - 1] ?? null;
  }

  /** Window origins the composed clipmap holds now (the published plan's). */
  get origins(): GiLevelOrigins | null {
    return this.sdf?.publication?.geometry.origins ?? null;
  }

  /** Host-only: window origins of every level for the primary View camera. */
  setCamera(position: readonly [number, number, number]): void {
    if (!position.every(Number.isFinite)) {
      throw new RangeError("GI world camera position must be finite");
    }
    this.camera = [position[0], position[1], position[2]];
    this.desired = giClipmapOrigins(position, this.settings, this.desired);
  }

  /** Per-frame host observation of the scene the next plan would capture (cheap). */
  observe(input: GiWorldPrepareInput): void {
    this.observedSceneRevision = input.scene.bindings().contentRevision;
    this.observedProducts = input.products.map((product) => `${product.productTableSlot}:${product.productGeneration}`).join(",");
  }

  /** The background pump should plan now: new windows, instances, Products or SDF sources. */
  get needsSource(): boolean {
    if (this.stopped || this.desired === null) {
      return false;
    }
    if (this.sdf === null || this.sdf.hasPreparedPlan) {
      return this.sdf === null;
    }
    return (
      this.lastOrigins !== originsKey(this.desired) ||
      this.lastSceneRevision !== this.observedSceneRevision ||
      this.lastProducts !== this.observedProducts ||
      this.sdf.sourcesChanged
    );
  }

  /** Every brick of the coarsest level is composed for the published windows. */
  get ready(): boolean {
    return this.clipmap !== null && this.sdf?.publication != null && this.coarseDirty === 0;
  }

  private assertLive(): void {
    if (this.stopped) {
      throw new Error("GI world has retired");
    }
  }

  private async ensureOwners(): Promise<void> {
    if (this.sdf !== null && this.clipmap !== null) return;
    this.creating ??= (async () => {
      const sdf = new GiSdfWorld(this.device, this.sdfSettings, this.accounting);
      let cards: GiSurfaceCache | null = null;
      try {
        // GI P3-S1: over its byte ceiling the constructor throws RangeError -> GI inactive (L1).
        cards = new GiSurfaceCache(this.device, GI_CARD_ATLAS_TIERS.performance, this.accounting);
        const clipmap = await GiSdfClipmap.create(this.device, this.settings, this.accounting);
        if (this.stopped) {
          await Promise.all([sdf.retire(), clipmap.retire(), cards.retire()]);
          return;
        }
        clipmap.setAtlas(sdf.settings.atlas.bricks);
        this.sdf = sdf;
        this.clipmap = clipmap;
        this.cards = cards;
      } catch (error) {
        await Promise.all([sdf.retire(), cards?.retire()]);
        throw error;
      }
    })().finally(() => {
      this.creating = null;
    });
    await this.creating;
  }

  /**
   * Background plan: captures the scene's instances and Products, plans the SDF residency
   * for the desired windows and reads the bricks it admits. Encodes nothing; the next
   * frame applies it. Returns false when nothing was planned.
   */
  async prepare(input: GiWorldPrepareInput): Promise<boolean> {
    this.assertLive();
    if (this.desired === null) return false;
    await this.ensureOwners();
    const sdf = this.sdf;
    if (sdf === null || this.stopped) return false;
    if (!input.scene.hasDomain(input.world) || !input.scene.queryBindingsReadable()) return false;
    const origins = this.desired;
    const reason =
      this.lastOrigins === null
        ? "initial"
        : this.lastOrigins !== originsKey(origins)
          ? "window"
          : this.lastSceneRevision !== input.scene.bindings().contentRevision
            ? "instances"
            : sdf.sourcesChanged
              ? "sdf source"
              : "products";
    const sceneRevision = input.scene.bindings().contentRevision;
    const products = input.products.map((product) => `${product.productTableSlot}:${product.productGeneration}`).join(",");
    // Copy the admitted CPU instance records: the live columns change with later patches.
    const live = input.scene.geometryTraversalRecords(input.world);
    const copy = new Uint8Array(live.byteLength);
    copy.set(new Uint8Array(live.buffer, live.byteOffset, live.byteLength));
    const started = performance.now();
    const planned = await sdf.prepare({
      products: input.products.map((product) => giSdfWorldProduct(product)),
      records: new DataView(copy.buffer),
      recordCount: Math.floor(copy.byteLength / GPU_INSTANCE_RECORD_STRIDE),
      geometry: { origins, settings: this.settings, camera: this.camera }
    });
    if (!planned || this.stopped) return false;
    // GI P3-S1: card admission / eviction in the same batch as the SDF plan (host only).
    const planInput = sdf.preparedPlanInput;
    const cards = this.surfaceCache;
    if (planInput !== null && cards !== null) {
      cards.prepare({ assets: planInput.assets, instances: planInput.instances, camera: this.camera });
    }
    sdf.retainProducts(input.products.map((product) => giSdfWorldProduct(product).key));
    this.lastOrigins = originsKey(origins);
    this.lastSceneRevision = sceneRevision;
    this.lastProducts = products;
    this.plans++;
    this.lastReason = reason;
    this.lastPrepareMs = performance.now() - started;
    this.maxPrepareMs = Math.max(this.maxPrepareMs, this.lastPrepareMs);
    this.reasonCounts[reason] = (this.reasonCounts[reason] ?? 0) + 1;
    return true;
  }

  private retarget(publication: GiSdfPublication): void {
    const geometry: GiClipmapGeometry = {
      origins: publication.geometry.origins,
      baseVoxelSize: this.settings.baseVoxelSize,
      levels: this.settings.levels,
      bricksPerAxis: this.settings.logicalBricksPerAxis
    };
    const instances = giSdfInstanceSignatures(publication.assets, publication.instances, publication.assetMipMasks);
    const signatures = giRowSignatures(geometry, publication.grid, instances);
    this.composeState.setTarget(signatures, giComposeOrder(geometry, publication.geometry.camera));
    this.targetRevision = publication.revision;
  }

  /**
   * Frame-encoded world update (primary View, at most once per frame serial): SDF plan,
   * brick upload and tables (GiSdfWorld), then the composition of a bounded number of
   * clipmap bricks. Encodes nothing before the first plan.
   */
  encodeFrame(command: GPUCommandContext, input: GiWorldFrameInput): void {
    this.assertLive();
    const sdf = this.sdf;
    const clipmap = this.clipmap;
    if (sdf === null || clipmap === null) return;
    sdf.encode(command);
    this.cards?.encode(command);
    const publication = sdf.publication;
    const bindings = sdf.bindings();
    if (publication === null || bindings === null) return;
    if (publication.revision !== this.targetRevision) this.retarget(publication);
    const serial = input.serial;
    const rows = this.composeState.take(this.settings.composeRowsPerFrame, serial);
    const signatures = this.composeState.signaturesOf(rows);
    clipmap.encode(command, {
      serial,
      origins: publication.geometry.origins,
      sdf: bindings,
      rows,
      ...(input.timing === undefined ? {} : { timing: input.timing })
    });
    if (rows.length > 0) {
      const state = this.composeState;
      command.observeSubmission({
        submitted: () => {
          state.commit(rows, serial, signatures);
          this.rowsSubmitted += rows.length;
        },
        aborted: () => state.revert(rows, serial),
        failed: () => state.revert(rows, serial)
      });
    }
    const cube = this.settings.logicalBricksPerAxis ** 3;
    this.coarseDirty = this.composeState.dirtyCount(this.settings.levels - 1, cube);
    this.dirtyTotal = this.composeState.dirtyCount();
  }

  /** Whether the composed windows still trail the desired ones (diagnostics). */
  get scrolling(): boolean {
    const current = this.origins;
    const desired = this.desired;
    return current !== null && desired !== null && current.some((origin, level) => !giSameOrigin(origin, desired[level]));
  }

  /**
   * Production lighting owner. A new owner is created (without any command) when the
   * capture's resources change; the previous one retires after its last use fence.
   */
  async ensureLighting(lighting: GiWorldLightingCapture): Promise<GiWorldLighting> {
    this.assertLive();
    await this.ensureOwners();
    const current = this.lighting;
    if (current !== null && current.valid && sameGiLightingCapture(current.lighting, lighting)) {
      current.updateScalars(lighting);
      return current;
    }
    const candidate = await GiWorldLighting.create({ world: this.clipmap!, lighting, accounting: this.accounting });
    if (this.stopped) {
      await candidate.retire();
      throw new Error("GI world retired while its lighting owner was prepared");
    }
    this.lighting = candidate;
    if (current !== null) {
      this.retireLighting(current);
    }
    return candidate;
  }

  /** True when the current lighting owner was created for exactly this capture. */
  lightingMatches(lighting: GiWorldLightingCapture): boolean {
    const current = this.lighting;
    return current !== null && current.valid && sameGiLightingCapture(current.lighting, lighting);
  }

  /** The cache resolve pass, encoded into a frame command after encodeFrame. */
  encodeLighting(command: GPUCommandContext, lighting: GiWorldLightingCapture, frame: GiWorldLightingFrame): GiWorldLighting {
    this.assertLive();
    const owner = this.lighting;
    if (owner === null || !sameGiLightingCapture(owner.lighting, lighting)) {
      throw new Error("GI world lighting owner does not match this frame's capture");
    }
    owner.updateScalars(lighting);
    owner.encode(command, frame);
    return owner;
  }

  private retireLighting(owner: GiWorldLighting): void {
    this.retiredLighting.add(owner);
    const retirement = owner.retire().finally(() => this.retiredLighting.delete(owner));
    this.retirements.add(retirement);
    void retirement.finally(() => this.retirements.delete(retirement));
  }

  get allocatedBytes(): number {
    let bytes = (this.sdf?.byteLength ?? 0) + (this.clipmap?.byteLength ?? 0) + (this.lighting?.byteLength ?? 0);
    if (this.sdf !== null) bytes += this.sdf.evidence().atlasBytes;
    if (this.cards !== null) bytes += this.cards.byteLength + this.cards.allocatedTextureBytes;
    for (const owner of this.retiredLighting) bytes += owner.byteLength;
    return bytes;
  }

  /** Retires every owner; resolves once their buffers are destroyed after the last use fences. */
  async retire(): Promise<void> {
    if (!this.stopped) {
      this.stopped = true;
      await this.creating?.catch(() => undefined);
      const owners = [this.sdf, this.clipmap, this.lighting, this.cards].filter((owner) => owner !== null);
      this.sdf = null;
      this.clipmap = null;
      this.cards = null;
      this.lighting = null;
      for (const owner of owners) {
        const retirement = owner!.retire();
        this.retirements.add(retirement);
      }
    }
    await Promise.all(this.retirements);
  }
}
