import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import { beginNativeComputePass } from "../../../devtools/NativeScopes.js";
import type { ResourceAccounting } from "../../../gpu/ResourceAccounting.js";
import { geometryQueryPipelines } from "../../../gpu/GeometryQueryPipelines.js";
import {
  GI_RESIDENCY_CONTROL as C,
  GI_RESIDENCY_STAGES,
  GI_WORLD_RESIDENCY_WGSL,
  giResidencyControlLayout,
  type GiResidencyStage
} from "../../../shaders/gi_world_residency.js";
import { GI_V3_WORLD_ABI as ABI } from "./GiV3Abi.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import type { GiV3Settings } from "./GiV3Settings.js";
import type { GiWorldSourceGeneration } from "./GiWorldSource.js";
import { giSlotReservation, type GiLevelOrigins, type GiSlotReservation } from "./GiWorldResidencyPlan.js";

const storage = (binding: number, writable = false): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  buffer: { type: writable ? "storage" : "read-only-storage" }
});

const LAYOUT: readonly GPUBindGroupLayoutEntry[] = [
  { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
  storage(1),
  storage(2),
  storage(3, true),
  storage(4),
  storage(5, true),
  storage(6, true),
  storage(7, true)
];

/** Params uniform: five vec4 words plus 16 per-level origins (vec4i). */
const PARAM_WORDS = 20 + 16 * 4;
/** Status readback cadence while building (frames); always after a source change. */
const STATUS_FRAMES = 8;

/** Delayed (fenced) residency status, read back every few frames. */
export interface GiResidencyStatus {
  /** Frame serial of the encode the status was copied in. */
  readonly serial: number;
  readonly pendingTotal: number;
  readonly levelPending: readonly number[];
  readonly levelUsed: readonly number[];
  readonly freeSlots: number;
  readonly starved: number;
  /** Rows waiting for a source change (missing page / product, invalid material or
   * transform); never counted as pending, they trace one level coarser. */
  readonly blocked: number;
  readonly scrolledTotal: number;
  readonly demotedTotal: number;
  readonly selectedTotal: number;
  readonly fault: number;
  /** A batch was being built over several frames (its rows count as pending). */
  readonly buildBusy: boolean;
}

export interface GiResidencyEncode {
  readonly origins: GiLevelOrigins;
  /** Row dirty bits applied to every live row by this frame's scroll pass (source change). */
  readonly dirty: number;
  /** Run the scroll pass (origins or dirty mask changed since the last one). */
  readonly scroll: boolean;
  /** Pick and assign one bounded batch (the source is pinned and current). */
  readonly batch: boolean;
  readonly serial: number;
}

/**
 * GI world V4 stage 1: the persistent clipmap residency of one world store
 * (replaces `GiWorldDemand` brick lists and the immutable M1 directory
 * generations). Rows are fixed at levels x n³, addressed by ring index and kept
 * for the store's lifetime; the host writes only the per-level window origins.
 * Per frame: scroll (only when an origin or the source changed), then one
 * bounded batch: select -> count -> scan -> mark used -> collect free -> assign
 * -> scatter -> publish. The cold voxel build consumes the published queue in the
 * same command. Status returns through a delayed fenced copy, never as control.
 */
export class GiWorldResidency extends GiGpuOwner {
  readonly params: GPUBuffer;
  readonly directory: GPUBuffer;
  readonly rows: GPUBuffer;
  readonly control: GPUBuffer;
  readonly references: GPUBuffer;
  readonly ringCount: number;
  readonly batch: number;
  readonly layout: ReturnType<typeof giResidencyControlLayout>;
  readonly reservation: GiSlotReservation;
  private readonly pipelines = new Map<GiResidencyStage, GPUComputePipeline>();
  private readonly bindGroupLayout: GPUBindGroupLayout;
  private readonly groups = new WeakMap<GiWorldSourceGeneration, GPUBindGroup>();
  private readonly words = new Uint32Array(PARAM_WORDS);
  private statusInFlight = false;
  private statusDue = true;
  private lastStatusFrame = -Infinity;
  private latest: GiResidencyStatus | null = null;
  /** A status copied at or after this frame serial reflects every invalidation so far. */
  private quietSince = -1;
  private lastSerial = -1;

  private constructor(device: GPUDevice, readonly settings: GiV3Settings, accounting?: ResourceAccounting) {
    const ringCount = settings.levels * settings.logicalBricksPerAxis ** 3;
    const layout = giResidencyControlLayout(settings.pendingBrickCapacity, settings.brickCapacity);
    const bytes =
      PARAM_WORDS * 4 +
      ringCount * (ABI.brickBytes + ABI.rowBytes) +
      layout.words * 4 +
      settings.sourceReferenceCapacity * ABI.referenceBytes;
    super(device, "GI V4/residency", bytes + 4096, accounting);
    this.ringCount = ringCount;
    this.batch = settings.pendingBrickCapacity;
    this.layout = layout;
    this.reservation = giSlotReservation(settings);
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
    try {
      this.params = this.allocate("parameters", PARAM_WORDS * 4, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      this.directory = this.allocate("directory", ringCount * ABI.brickBytes, usage);
      this.rows = this.allocate("rows", ringCount * ABI.rowBytes, usage);
      this.control = this.allocate("control", layout.words * 4, usage);
      this.references = this.allocate("batch references", settings.sourceReferenceCapacity * ABI.referenceBytes, usage);
    } catch (error) {
      this.destroy();
      throw error;
    }
    this.bindGroupLayout = geometryQueryPipelines(device).layouts.obtainBindGroupLayout({ entries: [...LAYOUT] });
  }

  static async create(device: GPUDevice, settings: GiV3Settings, accounting?: ResourceAccounting): Promise<GiWorldResidency> {
    if (settings.levels > 16 || settings.pendingBrickCapacity > 256) {
      throw new RangeError("GI residency supports at most 16 levels and 256-brick batches");
    }
    const residency = new GiWorldResidency(device, settings, accounting);
    try {
      const cache = geometryQueryPipelines(device);
      const module = { label: "GI V4/residency", code: GI_WORLD_RESIDENCY_WGSL };
      for (const stage of GI_RESIDENCY_STAGES) {
        residency.pipelines.set(
          stage,
          await cache.prepare({
            label: `GI V4/${stage}`,
            layout: { bindGroupLayouts: [{ entries: [...LAYOUT] }] },
            compute: { module, entryPoint: stage }
          })
        );
      }
      if (!residency.valid) {
        throw new Error("GI residency device lost during preparation");
      }
      return residency;
    } catch (error) {
      await residency.retire();
      throw error;
    }
  }

  /** Last fenced status, or null before the first copy completed. */
  get status(): GiResidencyStatus | null {
    return this.latest;
  }

  /** Nothing to build: the last status (copied after the last scroll or source
   * change) had no pending row. */
  get idle(): boolean {
    const status = this.latest;
    return status !== null && !this.statusDue && status.serial >= this.quietSince && status.pendingTotal === 0;
  }

  /** Rows of the coarsest level are all built (or empty). */
  get coarseReady(): boolean {
    const status = this.latest;
    return status !== null && status.serial >= this.quietSince && status.levelPending[this.settings.levels - 1] === 0;
  }

  /** Bind group of one source generation (instances, material directory, catalog). */
  bind(generation: GiWorldSourceGeneration): GPUBindGroup {
    let group = this.groups.get(generation);
    if (group === undefined) {
      group = this.device.createBindGroup({
        label: `GI V4/residency source ${generation.generation}`,
        layout: this.bindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer: this.params } },
          { binding: 1, resource: { buffer: generation.source.sourceSnapshot } },
          { binding: 2, resource: { buffer: generation.materialDirectory } },
          { binding: 3, resource: { buffer: this.directory } },
          { binding: 4, resource: { buffer: generation.catalog } },
          { binding: 5, resource: { buffer: this.rows } },
          { binding: 6, resource: { buffer: this.control } },
          { binding: 7, resource: { buffer: this.references } }
        ]
      });
      this.groups.set(generation, group);
    }
    return group;
  }

  private writeParams(generation: GiWorldSourceGeneration, input: GiResidencyEncode): void {
    const settings = this.settings;
    const words = this.words;
    const signed = new Int32Array(words.buffer);
    const floats = new Float32Array(words.buffer);
    words.fill(0);
    words.set(
      [this.ringCount, generation.source.count, generation.layout.clusterCount, generation.layout.assetCount],
      0
    );
    words.set([settings.sourceReferenceCapacity, settings.brickCapacity, this.batch, settings.levels], 4);
    words.set([generation.generation, input.dirty >>> 0, settings.logicalBricksPerAxis, this.reservation.evictableLevels], 8);
    const reserved = this.reservation.reserved;
    words.set(
      [reserved[settings.levels - 1] ?? 0, settings.levels >= 2 ? reserved[settings.levels - 2]! : 0, this.batch,
        settings.buildReferenceBudget],
      12
    );
    floats[16] = settings.baseVoxelSize;
    input.origins.forEach((origin, level) => {
      signed.set([origin[0], origin[1], origin[2], 1], 20 + level * 4);
    });
    this.device.queue.writeBuffer(this.params, 0, words);
  }

  private dispatch(command: GPUCommandContext, stage: GiResidencyStage, group: GPUBindGroup, count: number): void {
    // Devtools scopes (NativeScopeCatalog): 307 scroll, 308 every batch pass.
    const pass = beginNativeComputePass(command, stage === "residency_scroll" ? 307 : 308, { label: `GI V4/${stage}` });
    pass.setPipeline(this.pipelines.get(stage)!);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(count);
    pass.end();
  }

  /** Scroll and / or one bounded batch for `generation`, encoded into `command`. */
  encode(command: GPUCommandContext, generation: GiWorldSourceGeneration, input: GiResidencyEncode): void {
    if (input.origins.length !== this.settings.levels) {
      throw new RangeError("GI residency origins must cover every level");
    }
    this.observe(command);
    generation.observeUse(command);
    this.lastSerial = Math.max(this.lastSerial, input.serial);
    this.writeParams(generation, input);
    const group = this.bind(generation);
    const rows = Math.ceil(this.ringCount / 128);
    if (input.scroll) {
      this.dispatch(command, "residency_scroll", group, rows);
      this.statusDue = true;
      this.quietSince = input.serial;
    }
    if (input.batch) {
      const slots = this.settings.brickCapacity;
      this.dispatch(command, "residency_select", group, 1);
      this.dispatch(command, "residency_count", group, Math.ceil(this.batch / 64));
      this.dispatch(command, "residency_scan", group, 1);
      command.clearBuffer(this.control, C.levelUsed * 4, 16 * 4);
      command.clearBuffer(this.control, this.layout.usedWordOffset * 4, slots * 4);
      this.dispatch(command, "residency_mark_used", group, rows);
      this.dispatch(command, "residency_collect_free", group, 1);
      this.dispatch(command, "residency_assign", group, 1);
      this.dispatch(command, "residency_scatter", group, Math.ceil(this.batch / 64));
      this.dispatch(command, "residency_publish", group, 1);
      if (this.statusDue || input.serial - this.lastStatusFrame >= STATUS_FRAMES) {
        this.captureStatus(command, input.serial);
      }
    }
  }

  /** The source changed or an encoded scroll was aborted: statuses copied before
   * the next encode (or before `serial`) no longer describe the rows. */
  invalidate(serial?: number): void {
    this.statusDue = true;
    this.quietSince = Math.max(this.quietSince, serial ?? this.lastSerial + 1);
  }

  private captureStatus(command: GPUCommandContext, serial: number): void {
    if (this.statusInFlight) {
      return;
    }
    this.statusInFlight = true;
    this.statusDue = false;
    this.lastStatusFrame = serial;
    const staging = this.device.createBuffer({
      label: "GI V4/residency status",
      size: C.headerWords * 4,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    });
    const handle = this.accounting?.created(
      { kind: "buffer", owner: "GI V4/residency status", category: "readback", bytes: staging.size },
      staging
    );
    const destroy = () => {
      staging.destroy();
      if (handle !== undefined) {
        this.accounting!.destroyed(handle);
      }
      this.statusInFlight = false;
    };
    command.copyBufferToBuffer(this.control, 0, staging, 0, C.headerWords * 4);
    const levels = this.settings.levels;
    command.observeSubmission({
      submitted: (fence) => {
        void (async () => {
          try {
            await fence;
            await staging.mapAsync(GPUMapMode.READ);
            const words = new Uint32Array(staging.getMappedRange().slice(0));
            staging.unmap();
            this.latest = Object.freeze({
              serial,
              pendingTotal: words[C.pendingTotal]!,
              levelPending: Object.freeze(Array.from(words.subarray(C.levelPending, C.levelPending + levels))),
              levelUsed: Object.freeze(Array.from(words.subarray(C.levelUsed, C.levelUsed + levels))),
              freeSlots: words[C.freeSlots]!,
              starved: words[C.starved]!,
              blocked: words[C.blocked]!,
              scrolledTotal: words[C.scrolledTotal]!,
              demotedTotal: words[C.demotedTotal]!,
              selectedTotal: words[C.selectedTotal]!,
              fault: words[C.fault]!,
              buildBusy: words[C.buildBusy]! !== 0
            });
            if (this.latest.pendingTotal !== 0) {
              this.statusDue = true;
            }
          } catch {
            // Device loss or retirement: the status stays as it was.
          } finally {
            destroy();
          }
        })();
      },
      aborted: () => {
        this.statusDue = true;
        destroy();
      },
      failed: () => destroy()
    });
  }
}
