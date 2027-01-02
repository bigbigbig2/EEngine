import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { GpuVramGovernor } from "../../gpu/GpuVramGovernor.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import { SHADOW_COMPARISON_SAMPLER_DESCRIPTOR } from "../../gpu/GPUSamplerCache.js";
import { GiGpuOwner } from "../gi/GiGpuOwner.js";
import type { HddaWorldGeometry } from "./HddaWorldGeometry.js";
import type { WorldProbeLightingInput } from "./WorldProbeTransport.js";
import {
  HDDA_CAPTURE_BUDGET,
  HDDA_DEMAND_CAPACITY,
  HDDA_PREPARE_PARAMS_BYTES,
  HDDA_RELIGHT_BUDGET,
  HDDA_RELIGHT_PARAMS_BYTES,
  HDDA_RELIGHT_SWEEP_CAP,
  HDDA_SPAN_DISPATCH_BYTES,
  HDDA_SURFACE_DISPATCH_WGSL,
  HDDA_SURFACE_MATERIAL_BYTES,
  HDDA_SURFACE_PREPARE_WGSL,
  HDDA_SURFACE_RADIANCE_BYTES,
  HDDA_SURFACE_STORE_WGSL,
  hddaSurfaceRelightWgsl
} from "../../shaders/transport/hdda_surface_cache.js";

export interface SurfaceCaptureRequest {
  readonly queue: GPUBuffer;
  readonly args: GPUBuffer;
  readonly budget: number;
  readonly span: number;
  readonly geometry: HddaWorldGeometry;
  readonly storeMaterials: (
    first: number,
    count: number,
    argsOffset: number,
    rays: GPUBuffer,
    hits: GPUBuffer,
    materials: GPUBuffer
  ) => void;
}

type CorePrograms = Readonly<{
  drainDemand: GPUComputePipeline;
  sweepFaces: GPUComputePipeline;
  clearDirtySlots: GPUComputePipeline;
  captureSpans: GPUComputePipeline;
  relightArgs: GPUComputePipeline;
  storeMaterials: GPUComputePipeline;
}>;

const coreCache = new WeakMap<GPUDevice, Promise<CorePrograms>>();
const relightCache = new WeakMap<GPUDevice, Map<string, Promise<GPUComputePipeline>>>();

function compileCore(device: GPUDevice): Promise<CorePrograms> {
  const existing = coreCache.get(device);
  if (existing) {
    return existing;
  }
  const queue = PipelineCompilationQueue.forDevice(device);
  const prepMod = device.createShaderModule({ label: "SurfaceCache/prepare", code: HDDA_SURFACE_PREPARE_WGSL });
  const dispMod = device.createShaderModule({ label: "SurfaceCache/dispatch", code: HDDA_SURFACE_DISPATCH_WGSL });
  const storeMod = device.createShaderModule({ label: "SurfaceCache/store", code: HDDA_SURFACE_STORE_WGSL });
  const make = (label: string, module: GPUShaderModule, entryPoint = "main") =>
    queue.run(
      () =>
        device.createComputePipelineAsync({
          label: `SurfaceCache/${label}`,
          layout: "auto",
          compute: { module, entryPoint }
        }),
      `SurfaceCache/${label}`,
      PipelineCompilationPriority.Normal
    );
  const task = Promise.all([
    make("drain_demand", prepMod, "drain_demand"),
    make("sweep_faces", prepMod, "sweep_faces"),
    make("clear_dirty_slots", prepMod, "clear_dirty_slots"),
    make("capture_spans", dispMod, "capture_spans"),
    make("relight_args", dispMod, "relight_args"),
    make("store_materials", storeMod, "main")
  ]).then(([drainDemand, sweepFaces, clearDirtySlots, captureSpans, relightArgs, storeMaterials]) => ({
    drainDemand,
    sweepFaces,
    clearDirtySlots,
    captureSpans,
    relightArgs,
    storeMaterials
  }));
  coreCache.set(device, task);
  void task.catch(() => coreCache.delete(device));
  return task;
}

function compileRelight(device: GPUDevice, physicalSun: boolean, hasCsm: boolean): Promise<GPUComputePipeline> {
  let map = relightCache.get(device);
  if (!map) {
    map = new Map();
    relightCache.set(device, map);
  }
  const key = `${Number(physicalSun)}/${Number(hasCsm)}`;
  const existing = map.get(key);
  if (existing) {
    return existing;
  }
  const label = `SurfaceCache/relight(${key})`;
  const task = PipelineCompilationQueue.forDevice(device).run(
    () =>
      device.createComputePipelineAsync({
        label,
        layout: "auto",
        compute: {
          module: device.createShaderModule({ label, code: hddaSurfaceRelightWgsl(physicalSun, hasCsm) }),
          entryPoint: "main"
        }
      }),
    label,
    PipelineCompilationPriority.Normal
  );
  map.set(key, task);
  void task.catch(() => map!.delete(key));
  return task;
}

function surfaceAllocationBytes(coarseCapacity: number, lightCapacity: number): number {
  const faces = coarseCapacity * 6;
  const markBytes = Math.ceil(faces / 32) * 4;
  return (
    faces * (HDDA_SURFACE_MATERIAL_BYTES + HDDA_SURFACE_RADIANCE_BYTES) +
    markBytes * 2 +
    (8 + HDDA_DEMAND_CAPACITY) * 4 +
    (8 + HDDA_CAPTURE_BUDGET) * 4 +
    (8 + HDDA_RELIGHT_BUDGET) * 4 +
    Math.ceil(HDDA_CAPTURE_BUDGET / 1024) * HDDA_SPAN_DISPATCH_BYTES +
    16 +
    Math.max(16, lightCapacity * 4)
  );
}

class SurfaceCacheAllocation extends GiGpuOwner {
  readonly materialCache: GPUBuffer;
  readonly radiance: GPUBuffer;
  readonly demandMarks: GPUBuffer;
  readonly captureMarks: GPUBuffer;
  readonly demandQueue: GPUBuffer;
  readonly captureQueue: GPUBuffer;
  readonly relightQueue: GPUBuffer;
  readonly captureArgs: GPUBuffer;
  readonly relightArgs: GPUBuffer;
  readonly activeLocal: GPUBuffer;

  constructor(
    device: GPUDevice,
    readonly coarseCapacity: number,
    readonly lightCapacity: number,
    accounting?: ResourceAccounting
  ) {
    super(
      device,
      "Transport/HDDAGI surface material and radiance cache",
      surfaceAllocationBytes(coarseCapacity, lightCapacity),
      accounting
    );
    const faces = coarseCapacity * 6;
    const markBytes = Math.max(16, Math.ceil(faces / 32) * 4);
    const S = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    try {
      this.materialCache = this.allocate("persistent surface face material cache", faces * HDDA_SURFACE_MATERIAL_BYTES, S);
      this.radiance = this.allocate("relit surface face outgoing radiance", faces * HDDA_SURFACE_RADIANCE_BYTES, S);
      this.demandMarks = this.allocate("probe surface demand deduplication", markBytes, S);
      this.captureMarks = this.allocate("capture queue deduplication", markBytes, S);
      this.demandQueue = this.allocate("probe surface demand queue", (8 + HDDA_DEMAND_CAPACITY) * 4, S);
      this.captureQueue = this.allocate("one-time material capture queue", (8 + HDDA_CAPTURE_BUDGET) * 4, S);
      this.relightQueue = this.allocate("surface relight queue", (8 + HDDA_RELIGHT_BUDGET) * 4, S);
      this.captureArgs = this.allocate(
        "chunked capture indirect args",
        Math.ceil(HDDA_CAPTURE_BUDGET / 1024) * HDDA_SPAN_DISPATCH_BYTES,
        S | GPUBufferUsage.INDIRECT
      );
      this.relightArgs = this.allocate("relight indirect args", 16, S | GPUBufferUsage.INDIRECT);
      this.activeLocal = this.allocate("active local light tuples", Math.max(16, lightCapacity * 4), S);
    } catch (e) {
      void this.retire();
      throw e;
    }
  }
}

const b = (binding: number, buffer: GPUBuffer): GPUBindGroupEntry => ({ binding, resource: { buffer } });
const t = (binding: number, resource: GPUTextureView | GPUSampler): GPUBindGroupEntry => ({ binding, resource });

export class HddaSurfaceCache {
  private allocation: SurfaceCacheAllocation | null = null;
  private core: CorePrograms | null = null;
  private compilingCore: Promise<void> | null = null;
  private relightPrograms = new Map<string, GPUComputePipeline>();
  private compilingRelight = new Map<string, Promise<void>>();
  private pending: Promise<void> | null = null;
  private retiring = Promise.resolve();
  private stopped = false;
  private failure: unknown = null;
  private lastAllocationVersion = -1;
  private lastGeometryGeneration = -1;
  private lastMaterialIdentity = "";
  private relightBurstRemaining = 0;
  private readonly sunCompareSampler: GPUSampler;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting,
    private readonly governor?: GpuVramGovernor,
    private readonly wakeup?: () => void
  ) {
    this.sunCompareSampler = device.createSampler(SHADOW_COMPARISON_SAMPLER_DESCRIPTOR);
    void device.lost.then(() => this.destroy());
  }

  private require(): SurfaceCacheAllocation {
    if (!this.allocation?.valid) {
      throw new Error("HDDAGI surface cache unavailable");
    }
    return this.allocation;
  }

  get error() {
    return this.failure;
  }
  get pendingWork(): Promise<void> | null {
    const firstRelight = this.compilingRelight.values().next().value as Promise<void> | undefined;
    return this.pending ?? this.compilingCore ?? firstRelight ?? null;
  }
  get byteLength(): number {
    return this.allocation?.byteLength ?? 0;
  }
  get radiance(): GPUBuffer {
    return this.require().radiance;
  }
  get demandMarks(): GPUBuffer {
    return this.require().demandMarks;
  }
  get demandQueue(): GPUBuffer {
    return this.require().demandQueue;
  }

  diagnosticHandles(): Readonly<{
    materialCache: GPUBuffer;
    radiance: GPUBuffer;
    coarseCapacity: number;
  }> | null {
    const alloc = this.allocation;
    if (!alloc?.valid) {
      return null;
    }
    return {
      materialCache: alloc.materialCache,
      radiance: alloc.radiance,
      coarseCapacity: alloc.coarseCapacity
    };
  }

  private release(a: SurfaceCacheAllocation): void {
    this.retiring = Promise.all([this.retiring, a.retire()]).then(() => undefined);
  }

  prepare(geometry: HddaWorldGeometry, localLightCount: number, physicalSun: boolean, hasCsm: boolean): boolean {
    if (this.stopped) {
      return false;
    }
    if (this.failure) {
      throw this.failure;
    }
    if (!this.core && !this.compilingCore) {
      this.compilingCore = compileCore(this.device)
        .then(
          (p) => {
            if (!this.stopped) {
              this.core = p;
            }
          },
          (e) => {
            this.failure = e;
          }
        )
        .finally(() => {
          this.compilingCore = null;
          this.wakeup?.();
        });
    }
    const relightKey = `${Number(physicalSun)}/${Number(hasCsm)}`;
    if (!this.relightPrograms.has(relightKey) && !this.compilingRelight.has(relightKey)) {
      const task = compileRelight(this.device, physicalSun, hasCsm)
        .then(
          (pso) => {
            if (!this.stopped) {
              this.relightPrograms.set(relightKey, pso);
            }
          },
          (e) => {
            this.failure = e;
          }
        )
        .finally(() => {
          this.compilingRelight.delete(relightKey);
          this.wakeup?.();
        });
      this.compilingRelight.set(relightKey, task);
    }

    const coarseCapacity = geometry.coarseCapacity;
    const lights = Math.max(16, localLightCount);
    const old = this.allocation;
    if (!old?.valid || old.coarseCapacity !== coarseCapacity || old.lightCapacity < lights) {
      if (!this.pending) {
        const bytes = surfaceAllocationBytes(coarseCapacity, lights);
        if (old) {
          this.allocation = null;
          this.release(old);
        }
        const create = async () => new SurfaceCacheAllocation(this.device, coarseCapacity, lights, this.accounting);
        const job = this.retiring
          .then(() => (this.governor ? this.governor.createTransportOwner(bytes, create) : create()))
          .then((next) => {
            if (this.stopped) {
              this.release(next);
              return;
            }
            this.allocation = next;
            this.lastAllocationVersion = -1;
          });
        this.pending = job
          .then(
            () => undefined,
            (e) => {
              if (!this.stopped) {
                this.failure = e;
              }
            }
          )
          .finally(() => {
            this.pending = null;
            this.wakeup?.();
          });
      }
      return false;
    }
    return !!this.core && this.relightPrograms.has(relightKey);
  }

  observe(command: GPUCommandContext): void {
    this.require().observe(command);
  }

  encode(
    input: WorldProbeLightingInput,
    geometry: HddaWorldGeometry,
    spatial: GPUBuffer,
    probeStates: GPUBuffer,
    worldProbes: GPUBuffer,
    sequence: number,
    resetAll: boolean,
    lightingChanged: boolean,
    captureSpan: number,
    runMaterialCapture: (req: SurfaceCaptureRequest) => void
  ): boolean {
    const physicalSun = input.environment !== null;
    const hasCsm = physicalSun && input.sunShadow !== undefined;
    if (!this.prepare(geometry, input.lights.activeLocalLightIds.length, physicalSun, hasCsm)) {
      return false;
    }
    const a = this.require();
    const c = this.core!;
    const relightKey = `${Number(physicalSun)}/${Number(hasCsm)}`;
    const relightPipeline = this.relightPrograms.get(relightKey)!;
    const { command } = input;
    this.observe(command);

    const matId = `${input.physicalEpoch.materialIdentity}/${input.physicalEpoch.materialRevision}/${input.snapshot.fullMaterials?.contentRevision ?? 0}`;
    const fullClear =
      resetAll ||
      this.lastAllocationVersion !== geometry.allocationVersion ||
      geometry.fullRebuild ||
      this.lastMaterialIdentity !== matId;
    const dirtyClear = !fullClear && this.lastGeometryGeneration !== geometry.geometryGeneration;

    if (fullClear) {
      command.clearBuffer(a.materialCache);
      command.clearBuffer(a.radiance);
      command.clearBuffer(a.demandQueue, 0, 32);
      command.clearBuffer(a.demandMarks);
      this.relightBurstRemaining = 4;
    } else if (dirtyClear) {
      const clearParams = command.allocateTransientBufferAndLoad(
        Uint32Array.of(a.coarseCapacity, sequence, HDDA_CAPTURE_BUDGET, HDDA_RELIGHT_SWEEP_CAP, HDDA_DEMAND_CAPACITY, 4, 0, 0).buffer,
        GPUBufferUsage.UNIFORM
      );
      const pass = command.beginComputePass({ label: "SurfaceCache/clear_dirty_slots" }, 417);
      pass.setPipeline(c.clearDirtySlots);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: c.clearDirtySlots.getBindGroupLayout(0),
          entries: [
            b(0, clearParams),
            b(4, a.materialCache),
            b(5, a.radiance),
            b(6, geometry.dirtySlots)
          ]
        })
      );
      pass.dispatchWorkgroups(Math.ceil(a.coarseCapacity / 64));
      pass.end();
      this.relightBurstRemaining = Math.max(this.relightBurstRemaining, 2);
    }

    if (lightingChanged) {
      this.relightBurstRemaining = Math.max(this.relightBurstRemaining, 4);
    }
    const relightStride = this.relightBurstRemaining > 0 ? 4 : 32;
    if (this.relightBurstRemaining > 0) {
      this.relightBurstRemaining--;
    }

    // Reset per-frame capture & relight queues + capture dedup bitmask.
    command.clearBuffer(a.captureQueue, 0, 32);
    command.clearBuffer(a.relightQueue, 0, 32);
    command.clearBuffer(a.captureMarks);

    const steadyState = !fullClear && !dirtyClear && !lightingChanged && sequence >= 24 && this.relightBurstRemaining === 0;
    const sweepStride = steadyState ? relightStride : 1;

    const prepData = new ArrayBuffer(HDDA_PREPARE_PARAMS_BYTES);
    new Uint32Array(prepData).set([
      a.coarseCapacity,
      sequence,
      HDDA_CAPTURE_BUDGET,
      HDDA_RELIGHT_SWEEP_CAP,
      HDDA_DEMAND_CAPACITY,
      relightStride,
      Number(fullClear),
      sweepStride
    ]);
    const prepParams = command.allocateTransientBufferAndLoad(prepData, GPUBufferUsage.UNIFORM);

    {
      const pass = command.beginComputePass({ label: "SurfaceCache/drain_demand" }, 417);
      pass.setPipeline(c.drainDemand);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: c.drainDemand.getBindGroupLayout(0),
          entries: [
            b(0, prepParams),
            b(1, geometry.coarseCells),
            b(3, geometry.candidateFaces),
            b(4, a.materialCache),
            b(6, a.demandQueue),
            b(7, a.captureQueue),
            b(9, a.captureMarks)
          ]
        })
      );
      pass.dispatchWorkgroups(Math.ceil(HDDA_DEMAND_CAPACITY / 64));
      pass.end();
    }
    {
      const pass = command.beginComputePass({ label: "SurfaceCache/sweep_faces" }, 417);
      pass.setPipeline(c.sweepFaces);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: c.sweepFaces.getBindGroupLayout(0),
          entries: [
            b(0, prepParams),
            b(1, geometry.coarseCells),
            b(2, geometry.coarseFaces),
            b(3, geometry.candidateFaces),
            b(4, a.materialCache),
            b(7, a.captureQueue),
            b(8, a.relightQueue),
            b(9, a.captureMarks)
          ]
        })
      );
      pass.dispatchWorkgroups(Math.max(1, Math.ceil(a.coarseCapacity / (64 * sweepStride))));
      pass.end();
    }

    // Clear previous frame's probe demand queue so WorldProbeTransport can record new misses.
    command.clearBuffer(a.demandQueue, 0, 32);
    command.clearBuffer(a.demandMarks);

    // Build chunked indirect dispatch arguments for one-time material capture.
    const clampedSpan = Math.max(1024, Math.min(captureSpan, HDDA_CAPTURE_BUDGET));
    const capCfg = command.allocateTransientBufferAndLoad(
      Uint32Array.of(HDDA_CAPTURE_BUDGET, clampedSpan, HDDA_RELIGHT_BUDGET, 0).buffer,
      GPUBufferUsage.UNIFORM
    );
    {
      const numSpans = Math.ceil(HDDA_CAPTURE_BUDGET / clampedSpan);
      const pass = command.beginComputePass({ label: "SurfaceCache/capture_spans" }, 417);
      pass.setPipeline(c.captureSpans);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: c.captureSpans.getBindGroupLayout(0),
          entries: [b(0, capCfg), b(1, a.captureQueue), b(2, a.captureArgs)]
        })
      );
      pass.dispatchWorkgroups(Math.ceil(numSpans / 64));
      pass.end();
    }

    // Run one-time Native VM material capture (0 workgroups in steady state!).
    runMaterialCapture({
      queue: a.captureQueue,
      args: a.captureArgs,
      budget: HDDA_CAPTURE_BUDGET,
      span: clampedSpan,
      geometry,
      storeMaterials: (first, count, argsOffset, rays, hits, materials) => {
        const countWordIndex = (argsOffset + 16) / 4 + 3;
        const storeSpan = command.allocateTransientBufferAndLoad(
          Uint32Array.of(first, count, countWordIndex, HDDA_RELIGHT_BUDGET).buffer,
          GPUBufferUsage.UNIFORM
        );
        const pass = command.beginComputePass({ label: "SurfaceCache/store_materials" }, 417);
        pass.setPipeline(c.storeMaterials);
        pass.setBindGroup(
          0,
          this.device.createBindGroup({
            layout: c.storeMaterials.getBindGroupLayout(0),
            entries: [
              b(0, storeSpan),
              b(1, geometry.domain),
              b(2, a.captureArgs),
              b(3, rays),
              b(4, hits),
              b(5, materials),
              b(6, geometry.coarseCells),
              b(7, a.materialCache),
              b(8, a.relightQueue)
            ]
          })
        );
        pass.dispatchWorkgroupsIndirect(a.captureArgs, argsOffset + 16);
        pass.end();
      }
    });

    // Build relight indirect dispatch (includes newly captured faces + staggered refresh).
    {
      const pass = command.beginComputePass({ label: "SurfaceCache/relight_args" }, 417);
      pass.setPipeline(c.relightArgs);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: c.relightArgs.getBindGroupLayout(0),
          entries: [b(0, capCfg), b(1, a.relightQueue), b(2, a.relightArgs)]
        })
      );
      pass.dispatchWorkgroups(1);
      pass.end();
    }

    // Upload active local light tuples.
    const tuples = input.lights.activeLocalLightIds;
    if (tuples.length > 0) {
      const words = Uint32Array.from(tuples);
      command.writeBuffer(a.activeLocal, 0, words.buffer, 0, words.byteLength);
    }

    // Relight active & newly captured surface faces (Sun CSM/HDDA + Local + Directional + Multi-Bounce).
    const relightBuf = new ArrayBuffer(HDDA_RELIGHT_PARAMS_BYTES);
    const ru = new Uint32Array(relightBuf);
    const rf = new Float32Array(relightBuf);
    const relightFlags =
      Number(input.solarEnabled && physicalSun) |
      (Number(fullClear) << 1) |
      (Number(lightingChanged) << 2) |
      (Number(sequence > 0 && !fullClear) << 3);
    ru.set([sequence, tuples.length, relightFlags, HDDA_RELIGHT_BUDGET], 0);
    rf.set(
      [input.sunDirection[0]!, input.sunDirection[1]!, input.sunDirection[2]!, input.sunTanAngularRadius],
      4
    );
    const relightParams = command.allocateTransientBufferAndLoad(relightBuf, GPUBufferUsage.UNIFORM);

    const relightEntries: GPUBindGroupEntry[] = [
      b(0, relightParams),
      b(1, geometry.domain),
      b(2, a.relightQueue),
      b(3, geometry.coarseCells),
      b(4, a.materialCache),
      b(5, a.radiance),
      b(6, geometry.keys),
      b(7, geometry.regionData),
      b(8, geometry.microRecords),
      b(9, geometry.unresolvedBounds),
      b(10, input.lights.buffer_data),
      b(11, a.activeLocal),
      b(12, spatial),
      b(13, probeStates),
      b(14, worldProbes),
      ...(physicalSun ? [b(15, input.environment!.parameters)] : []),
      ...(hasCsm
        ? [
            b(16, input.sunShadow!.constants),
            t(17, input.sunShadow!.atlas),
            t(18, this.sunCompareSampler)
          ]
        : [])
    ];
    {
      const pass = command.beginComputePass({ label: "SurfaceCache/relight_faces" }, 417);
      pass.setPipeline(relightPipeline);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: relightPipeline.getBindGroupLayout(0),
          entries: relightEntries
        })
      );
      pass.dispatchWorkgroupsIndirect(a.relightArgs, 0);
      pass.end();
    }

    this.lastAllocationVersion = geometry.allocationVersion;
    this.lastGeometryGeneration = geometry.geometryGeneration;
    this.lastMaterialIdentity = matId;
    command.diagnostics?.hostFact("transport.hddaSourceBytes", a.byteLength);
    command.diagnostics?.hostFact("transport.hddaSourceFaceCapacity", a.coarseCapacity * 6);
    command.diagnostics?.hostFact("transport.hddaSourceRayCapacity", HDDA_CAPTURE_BUDGET);
    command.diagnostics?.hostFact("transport.hddaSourceDemandCapacity", HDDA_DEMAND_CAPACITY);
    return true;
  }

  destroy(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    const a = this.allocation;
    this.allocation = null;
    this.core = null;
    this.relightPrograms.clear();
    if (a) {
      this.release(a);
    }
  }

  async retire(): Promise<void> {
    const pending = this.pending;
    this.destroy();
    await pending?.catch(() => undefined);
    await this.retiring;
  }
}
