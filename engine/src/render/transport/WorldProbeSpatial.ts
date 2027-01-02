import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { GpuVramGovernor } from "../../gpu/GpuVramGovernor.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import { GpuGeometryDemandReadbackRingV1 } from "../../gpu/GeometryDemandReadbackRing.js";
import { GiGpuOwner } from "../gi/GiGpuOwner.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";
import { HddaWorldGeometry } from "./HddaWorldGeometry.js";
import {
  WORLD_PROBE_LIMIT,
  WORLD_PROBE_SPATIAL_WORDS,
  WORLD_PROBE_STATE_BYTES,
  WORLD_PROBE_BUILD_WGSL
} from "../../shaders/transport/world_probe_spatial.js";

type Epoch = Readonly<{
  casterRevision: number;
  movingBounds?: Readonly<{ min: readonly number[]; max: readonly number[] }> | null;
  hasMovingInstances?: boolean;
}>;
type Programs = Readonly<{
  initialize: GPUComputePipeline;
  prune: GPUComputePipeline;
  emit: GPUComputePipeline;
  place: GPUComputePipeline;
}>;

const cache = new WeakMap<GPUDevice, Promise<Programs>>();

function compile(device: GPUDevice): Promise<Programs> {
  const old = cache.get(device);
  if (old) {
    return old;
  }
  const queue = PipelineCompilationQueue.forDevice(device);
  const module = device.createShaderModule({
    label: "HDDAGI sparse geometry-driven probe lattice",
    code: WORLD_PROBE_BUILD_WGSL
  });
  const entry = (entryPoint: string) =>
    queue.run(
      () =>
        device.createComputePipelineAsync({
          label: `HDDAGI probes/${entryPoint}`,
          layout: "auto",
          compute: { module, entryPoint }
        }),
      `HDDAGI probes/${entryPoint}`,
      PipelineCompilationPriority.Normal
    );
  const pending = Promise.all([
    entry("initialize"),
    entry("prune_corners"),
    entry("emit_corners"),
    entry("place")
  ]).then(([initialize, prune, emit, place]) => ({ initialize, prune, emit, place }));
  cache.set(device, pending);
  void pending.catch(() => cache.delete(device));
  return pending;
}

const spatialBytes = WORLD_PROBE_SPATIAL_WORDS * 4;
const stateBytes = WORLD_PROBE_LIMIT * WORLD_PROBE_STATE_BYTES;
const HEADER_READBACK_BYTES = 64;

class ProbeSpatialAllocation extends GiGpuOwner {
  readonly spatial: GPUBuffer;
  readonly states: GPUBuffer;

  constructor(device: GPUDevice, accounting?: ResourceAccounting) {
    super(device, "Transport/HDDAGI sparse probe lattice", spatialBytes + stateBytes, accounting);
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    try {
      this.spatial = this.allocate("stable sparse probe keys and epochs", spatialBytes, usage);
      this.states = this.allocate("actual free world probe centres", stateBytes, usage);
    } catch (e) {
      void this.retire();
      throw e;
    }
  }
}

type Publication = Readonly<{
  allocation: ProbeSpatialAllocation;
  geometryGeneration: number;
  geometryAllocationVersion: number;
  layout: number;
  epoch: number;
}>;
type ProbeEvidence = Readonly<{
  active: number;
  overflow: number;
  placed: number;
  layout: number;
  geometryFlags: number;
  serial: number;
}>;

const binding = (index: number, buffer: GPUBuffer): GPUBindGroupEntry => ({
  binding: index,
  resource: { buffer }
});

/**
 * Scene-owned sparse probe corner lattice derived from `HddaWorldGeometry`.
 * Selects corners of occupied regions and finds free micro-voxel anchors.
 */
export class WorldProbeSpatial {
  readonly hdda: HddaWorldGeometry;
  private allocation: ProbeSpatialAllocation | null = null;
  private programs: Programs | null = null;
  private compiling: Promise<void> | null = null;
  private pending: Promise<void> | null = null;
  private stopped = false;
  private failure: unknown = null;
  private retirement = Promise.resolve();
  private published: Publication | null = null;
  private encoding: { command: GPUCommandContext; publication: Publication } | null = null;
  private layoutEpoch = 0;
  private updateEpoch = 0;
  private resetRequested = false;
  private ring: GpuGeometryDemandReadbackRingV1 | null = null;
  private readSequence = 0;
  private readMeta = new Map<number, { allocation: ProbeSpatialAllocation; layout: number; full: boolean }>();
  private lastEvidence: ProbeEvidence | null = null;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting,
    private readonly governor?: GpuVramGovernor,
    private readonly wakeup?: () => void
  ) {
    this.hdda = new HddaWorldGeometry(device, accounting, governor, wakeup);
    void device.lost.then(() => this.destroy());
  }

  private require(): ProbeSpatialAllocation {
    if (!this.allocation?.valid) {
      throw new Error("HDDAGI probe lattice unavailable");
    }
    return this.allocation;
  }

  get error() {
    return this.failure ?? this.hdda.error;
  }
  get pendingWork(): Promise<void> | null {
    return this.pending ?? this.compiling ?? this.hdda.pendingWork;
  }
  get byteLength(): number {
    return (this.allocation?.byteLength ?? 0) + this.hdda.byteLength;
  }
  get layoutGeneration(): number {
    return this.encoding?.publication.layout ?? this.published?.layout ?? 0;
  }
  get geometryGeneration(): number {
    return this.hdda.geometryGeneration;
  }
  get spatial(): GPUBuffer {
    return this.require().spatial;
  }
  get states(): GPUBuffer {
    return this.require().states;
  }
  get evidence(): ProbeEvidence | null {
    return this.lastEvidence;
  }

  observe(command: GPUCommandContext): void {
    this.require().observe(command);
    this.hdda.observe(command);
  }

  prepare(snapshot: WorldSceneQuerySnapshot): boolean {
    if (
      this.stopped ||
      this.error ||
      !snapshot.generation ||
      !snapshot.query ||
      !snapshot.epochsConsistent ||
      snapshot.command.device !== this.device
    ) {
      return false;
    }
    const geometryReady = this.hdda.prepare(snapshot);
    if (!this.programs && !this.compiling) {
      this.compiling = compile(this.device)
        .then(
          (p) => {
            if (!this.stopped) {
              this.programs = p;
            }
          },
          (e) => {
            this.failure = e;
          }
        )
        .finally(() => {
          this.compiling = null;
          this.wakeup?.();
        });
    }
    if (!this.allocation?.valid && !this.pending) {
      const bytes = spatialBytes + stateBytes;
      if (this.governor && bytes > this.governor.transportAvailableBytes) {
        return false;
      }
      const create = async () => new ProbeSpatialAllocation(this.device, this.accounting);
      const pending = this.governor ? this.governor.createTransportOwner(bytes, create) : create();
      this.pending = pending
        .then(
          (a) => {
            if (this.stopped) {
              void a.retire();
            } else {
              this.allocation = a;
              this.published = null;
            }
          },
          (e) => {
            this.failure = e;
          }
        )
        .finally(() => {
          this.pending = null;
          this.wakeup?.();
        });
    }
    return geometryReady && !!this.programs && !!this.allocation?.valid;
  }

  private observeDemand(command: GPUCommandContext, a: ProbeSpatialAllocation, layout: number, full: boolean): void {
    const ring = (this.ring ??= new GpuGeometryDemandReadbackRingV1({
      device: this.device,
      bytesPerSlot: HEADER_READBACK_BYTES
    }));
    const serial = ++this.readSequence;
    const slot = ring.encode(command.gpu_encoder, a.spatial, serial, HEADER_READBACK_BYTES);
    if (slot === undefined) {
      return;
    }
    this.readMeta.set(serial, { allocation: a, layout, full });
    const cancel = () => {
      ring.cancel(slot);
      this.readMeta.delete(serial);
    };
    command.observeSubmission({
      submitted: (fence) => {
        if (this.stopped) {
          cancel();
          return;
        }
        ring.commit(slot);
        void fence
          .then(() => (this.stopped ? [] : ring.poll(serial + 1)))
          .then(
            (rows) => {
              if (this.stopped) {
                return;
              }
              for (const row of rows) {
                try {
                  const meta = this.readMeta.get(row.frameIndex);
                  this.readMeta.delete(row.frameIndex);
                  if (
                    !meta ||
                    meta.allocation !== this.allocation ||
                    meta.layout !== this.layoutGeneration ||
                    row.frameIndex <= (this.lastEvidence?.serial ?? 0)
                  ) {
                    continue;
                  }
                  const u = new Uint32Array(row.bytes);
                  this.lastEvidence = {
                    active: u[9]!,
                    overflow: u[10]!,
                    placed: u[11]!,
                    layout: u[13]!,
                    geometryFlags: u[14]!,
                    serial: row.frameIndex
                  };
                  if (u[10]! !== 0) {
                    this.wakeup?.();
                  }
                } finally {
                  ring.release(row.slotIndex);
                }
              }
            },
            (e) => {
              if (!this.stopped) {
                this.failure = e;
                this.wakeup?.();
              }
            }
          );
      },
      aborted: cancel,
      failed: cancel
    });
  }

  encode(command: GPUCommandContext, snapshot: WorldSceneQuerySnapshot, physicalEpoch: Epoch, frameIndex: number): boolean {
    if (
      command.closed ||
      command !== snapshot.command ||
      !this.prepare(snapshot) ||
      !this.programs ||
      !this.allocation
    ) {
      return false;
    }
    if (this.encoding?.command === command) {
      return true;
    }
    if (this.encoding) {
      return false;
    }
    if (!this.hdda.encode(command, snapshot, physicalEpoch, frameIndex)) {
      return false;
    }
    const a = this.allocation;
    const p = this.programs;
    const previous = this.published;
    this.observe(command);
    const generation = this.hdda.geometryGeneration;
    const version = this.hdda.allocationVersion;
    const full =
      !previous ||
      previous.allocation !== a ||
      previous.geometryAllocationVersion !== version ||
      this.hdda.fullRebuild ||
      this.resetRequested;
    const changed = full || previous!.geometryGeneration !== generation;
    const layout = full ? ++this.layoutEpoch : previous!.layout;
    const epoch = changed ? ++this.updateEpoch : previous!.epoch;
    if (changed) {
      if (full) {
        command.clearBuffer(a.spatial);
        command.clearBuffer(a.states);
      }
      const config = new ArrayBuffer(48);
      const u = new Uint32Array(config);
      const i = new Int32Array(config);
      u.set([epoch, layout, Number(full), 0]);
      if (!full) {
        i.set(this.hdda.dirtyRegion, 4);
      }
      const cfg = command.allocateTransientBufferAndLoad(config, GPUBufferUsage.UNIFORM);
      const run = (label: string, program: GPUComputePipeline, entries: GPUBindGroupEntry[], groups: number) => {
        if (groups === 0) {
          return;
        }
        const pass = command.beginComputePass({ label: `HDDAGI probes/${label}` }, 416);
        pass.setPipeline(program);
        pass.setBindGroup(0, this.device.createBindGroup({ layout: program.getBindGroupLayout(0), entries }));
        pass.dispatchWorkgroups(groups);
        pass.end();
      };
      run("Actual sparse lattice domain", p.initialize, [binding(0, this.hdda.domain), binding(1, a.spatial), binding(6, cfg)], 1);
      if (!full) {
        run(
          "Release inactive actual probe corners",
          p.prune,
          [
            binding(0, this.hdda.domain),
            binding(1, a.spatial),
            binding(2, a.states),
            binding(3, this.hdda.keys),
            binding(4, this.hdda.regionData)
          ],
          Math.ceil(WORLD_PROBE_LIMIT / 64)
        );
      }
      run(
        "Shared actual region corners",
        p.emit,
        [
          binding(0, this.hdda.domain),
          binding(1, a.spatial),
          binding(3, this.hdda.keys),
          binding(4, this.hdda.regionData),
          binding(6, cfg)
        ],
        Math.ceil(this.hdda.hashCapacity / 64)
      );
      run(
        "Actual free probe anchors",
        p.place,
        [
          binding(0, this.hdda.domain),
          binding(1, a.spatial),
          binding(2, a.states),
          binding(3, this.hdda.keys),
          binding(4, this.hdda.regionData),
          binding(5, this.hdda.microRecords),
          binding(6, cfg),
          binding(7, this.hdda.unresolvedBounds)
        ],
        Math.ceil(WORLD_PROBE_LIMIT / 64)
      );
      this.observeDemand(command, a, layout, full);
      this.resetRequested = false;
    }
    const receipt: Publication = {
      allocation: a,
      geometryGeneration: generation,
      geometryAllocationVersion: version,
      layout,
      epoch
    };
    const pending = { command, publication: receipt };
    this.encoding = pending;
    command.observeSubmission({
      submitted: () => {
        if (this.encoding === pending) {
          this.published = receipt;
          this.encoding = null;
        }
      },
      aborted: () => {
        if (this.encoding === pending) {
          this.encoding = null;
          this.resetRequested = true;
        }
      },
      failed: () => {
        if (this.encoding === pending) {
          this.encoding = null;
          this.published = null;
          this.resetRequested = true;
        }
      }
    });
    return true;
  }

  destroy(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.ring?.destroy();
    this.ring = null;
    this.readMeta.clear();
    const a = this.allocation;
    this.allocation = null;
    this.programs = null;
    this.published = null;
    this.encoding = null;
    if (a) {
      this.retirement = Promise.all([this.retirement, a.retire()]).then(() => undefined);
    }
    this.hdda.destroy();
  }

  async retire(): Promise<void> {
    const pending = this.pending;
    this.destroy();
    await Promise.all([pending, this.retirement, this.hdda.retire()]);
    await this.retirement;
  }
}
