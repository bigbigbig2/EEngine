import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { GpuVramGovernor } from "../../gpu/GpuVramGovernor.js";
import type { WorldProbeLightingInput, WorldProbeTransport } from "./WorldProbeTransport.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import { GiGpuOwner } from "../gi/GiGpuOwner.js";
import {
  SCREEN_PROBE_FILTER_PARAMS_BYTES,
  SCREEN_PROBE_FILTER_WGSL,
  SCREEN_PROBE_HISTORY_BYTES,
  SCREEN_PROBE_OUTPUT_BYTES,
  SCREEN_PROBE_TILE,
  SCREEN_PROBE_TRACE_PARAMS_BYTES,
  screenProbeTraceWgsl
} from "../../shaders/transport/screen_probe_gather.js";

const traceCache = new WeakMap<GPUDevice, Map<string, Promise<GPUComputePipeline>>>();
const filterCache = new WeakMap<GPUDevice, Promise<GPUComputePipeline>>();

function compileTrace(device: GPUDevice, physicalSun: boolean, hasSunMask: boolean): Promise<GPUComputePipeline> {
  let map = traceCache.get(device);
  if (!map) {
    map = new Map();
    traceCache.set(device, map);
  }
  const key = `${Number(physicalSun)}/${Number(hasSunMask)}`;
  const existing = map.get(key);
  if (existing) {
    return existing;
  }
  const label = `ScreenProbe/place_and_trace(${key})`;
  const task = PipelineCompilationQueue.forDevice(device).run(
    () =>
      device.createComputePipelineAsync({
        label,
        layout: "auto",
        compute: {
          module: device.createShaderModule({ label, code: screenProbeTraceWgsl(physicalSun, hasSunMask) }),
          entryPoint: "place_and_trace"
        }
      }),
    label,
    PipelineCompilationPriority.Normal
  );
  map.set(key, task);
  void task.catch(() => map!.delete(key));
  return task;
}

function compileFilter(device: GPUDevice): Promise<GPUComputePipeline> {
  const existing = filterCache.get(device);
  if (existing) {
    return existing;
  }
  const label = "ScreenProbe/spatial_filter_and_project";
  const task = PipelineCompilationQueue.forDevice(device).run(
    () =>
      device.createComputePipelineAsync({
        label,
        layout: "auto",
        compute: {
          module: device.createShaderModule({ label, code: SCREEN_PROBE_FILTER_WGSL }),
          entryPoint: "spatial_filter_and_project"
        }
      }),
    label,
    PipelineCompilationPriority.Normal
  );
  filterCache.set(device, task);
  void task.catch(() => filterCache.delete(device));
  return task;
}

function viewAllocationBytes(probeCount: number): number {
  return probeCount * (SCREEN_PROBE_HISTORY_BYTES * 2 + SCREEN_PROBE_OUTPUT_BYTES);
}

class ScreenProbeAllocation extends GiGpuOwner {
  readonly histories: readonly [GPUBuffer, GPUBuffer];
  readonly output: GPUBuffer;
  readonly gx: number;
  readonly gy: number;
  readonly probeCount: number;

  constructor(
    device: GPUDevice,
    accounting: ResourceAccounting | undefined,
    readonly width: number,
    readonly height: number
  ) {
    const gx = Math.ceil(width / SCREEN_PROBE_TILE);
    const gy = Math.ceil(height / SCREEN_PROBE_TILE);
    const probeCount = gx * gy;
    super(device, "Transport/uniform 8x8 screen probe gather", viewAllocationBytes(probeCount), accounting);
    this.gx = gx;
    this.gy = gy;
    this.probeCount = probeCount;
    const S = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    try {
      this.histories = [
        this.allocate("screen probe history bank A", probeCount * SCREEN_PROBE_HISTORY_BYTES, S),
        this.allocate("screen probe history bank B", probeCount * SCREEN_PROBE_HISTORY_BYTES, S)
      ];
      this.output = this.allocate("filtered screen probe L1 and 4x4 hemi-oct output", probeCount * SCREEN_PROBE_OUTPUT_BYTES, S);
    } catch (error) {
      void this.retire();
      throw error;
    }
  }
}

export type PrimaryIncidentGatherInput = WorldProbeLightingInput & {
  readonly cameraPosition: readonly number[];
  readonly cameraCut?: boolean;
};

type Publication = Readonly<{
  allocation: ScreenProbeAllocation;
  index: 0 | 1;
  source: WorldProbeTransport;
  physical: string;
  lighting: string;
  geometryRevision: number;
  sequence: number;
  vp: Float32Array<ArrayBuffer>;
}>;
type PendingPublication = Publication & { readonly command: GPUCommandContext };

const b = (binding: number, buffer: GPUBuffer): GPUBindGroupEntry => ({ binding, resource: { buffer } });
const t = (binding: number, resource: GPUTextureView | GPUSampler): GPUBindGroupEntry => ({ binding, resource });

/**
 * View-owned uniform 8x8 Screen Probe Gather.
 * Eliminates the old 56 MB 16/8/4 adaptive hierarchy, representativeMap, and
 * Core8 local-ray fallback in favor of a lean 2-pass gather (~11 MB at 1080p).
 */
export class PrimaryIncidentGather {
  private tracePipelines = new Map<string, GPUComputePipeline>();
  private compilingTrace = new Map<string, Promise<void>>();
  private filterPipeline: GPUComputePipeline | null = null;
  private compilingFilter: Promise<void> | null = null;
  private allocation: ScreenProbeAllocation | null = null;
  private pending: Promise<void> | null = null;
  private retired: Promise<void> = Promise.resolve();
  private published: Publication | null = null;
  private encoding: PendingPublication | null = null;
  private failure: unknown = null;
  private stopped = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting,
    private readonly governor?: GpuVramGovernor,
    private readonly wakeup?: () => void
  ) {
    void device.lost.then(() => this.destroy());
  }

  get pendingWork(): Promise<void> | null {
    const firstTrace = this.compilingTrace.values().next().value as Promise<void> | undefined;
    return this.pending ?? this.compilingFilter ?? firstTrace ?? null;
  }

  diagnosticHandles(): Readonly<{
    output: GPUBuffer;
    history: GPUBuffer;
    gx: number;
    gy: number;
    probeCount: number;
    sequence: number;
  }> | null {
    const pub = this.published ?? this.encoding;
    const alloc = pub?.allocation ?? this.allocation;
    if (!alloc?.valid) {
      return null;
    }
    const idx = pub?.index ?? 0;
    return {
      output: alloc.output,
      history: alloc.histories[idx],
      gx: alloc.gx,
      gy: alloc.gy,
      probeCount: alloc.probeCount,
      sequence: pub?.sequence ?? 0
    };
  }
  get byteLength(): number {
    return this.allocation?.byteLength ?? 0;
  }
  get capacity(): number {
    return this.allocation?.probeCount ?? 0;
  }
  get phaseCapacity(): number {
    return 0;
  }
  get error(): unknown {
    return this.failure;
  }

  private release(a: ScreenProbeAllocation): void {
    this.retired = Promise.all([this.retired, a.retire()]).then(() => undefined);
    void this.retired.then(() => this.wakeup?.());
  }

  prepare(width: number, height: number, physicalSun = true, hasSunMask = true): boolean {
    if (this.stopped || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
      return false;
    }
    if (this.failure !== null) {
      throw this.failure;
    }
    if (!this.filterPipeline && !this.compilingFilter) {
      this.compilingFilter = compileFilter(this.device)
        .then(
          (p) => {
            if (!this.stopped) {
              this.filterPipeline = p;
            }
          },
          (e) => {
            this.failure = e;
          }
        )
        .finally(() => {
          this.compilingFilter = null;
          this.wakeup?.();
        });
    }
    const traceKey = `${Number(physicalSun)}/${Number(hasSunMask)}`;
    if (!this.tracePipelines.has(traceKey) && !this.compilingTrace.has(traceKey)) {
      const task = compileTrace(this.device, physicalSun, hasSunMask)
        .then(
          (p) => {
            if (!this.stopped) {
              this.tracePipelines.set(traceKey, p);
            }
          },
          (e) => {
            this.failure = e;
          }
        )
        .finally(() => {
          this.compilingTrace.delete(traceKey);
          this.wakeup?.();
        });
      this.compilingTrace.set(traceKey, task);
    }
    if (this.pending || this.encoding) {
      return false;
    }
    const old = this.allocation;
    if (!old?.valid || old.width !== width || old.height !== height) {
      const probeCount = Math.ceil(width / SCREEN_PROBE_TILE) * Math.ceil(height / SCREEN_PROBE_TILE);
      const bytes = viewAllocationBytes(probeCount);
      if (this.governor && bytes > this.governor.transportAvailableBytes + (old?.byteLength ?? 0)) {
        if (old?.valid) {
          this.allocation = null;
          this.published = null;
          this.release(old);
        }
        return false;
      }
      const create = async () => {
        await this.retired;
        return new ScreenProbeAllocation(this.device, this.accounting, width, height);
      };
      const task = this.governor ? this.governor.createTransportOwner(bytes, create) : create();
      this.pending = task
        .then(
          (next) => {
            if (this.stopped) {
              this.release(next);
              return;
            }
            this.allocation = next;
            this.published = null;
            if (old) {
              this.release(old);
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
      return false;
    }
    return !!this.filterPipeline && this.tracePipelines.has(traceKey);
  }

  encode(
    input: PrimaryIncidentGatherInput,
    source: WorldProbeTransport
  ): { field: GPUBuffer; fieldBytes: number } | undefined {
    const { command, width, height } = input;
    const physicalSun = input.environment !== null;
    const hasSunMask = physicalSun && input.sunMask !== undefined;
    if (
      this.stopped ||
      command.closed ||
      input.snapshot.command !== command ||
      input.viewProjection.length !== 16 ||
      input.inverseViewProjection.length !== 16 ||
      !this.prepare(width, height, physicalSun, hasSunMask)
    ) {
      return undefined;
    }
    const a = this.allocation!;
    const tracePso = this.tracePipelines.get(`${Number(physicalSun)}/${Number(hasSunMask)}`)!;
    const filterPso = this.filterPipeline!;
    if (this.encoding) {
      return undefined;
    }
    const sky = input.physical ? input.environment?.ibl : input.lights.authoredIbl;
    if (!sky) {
      return undefined;
    }

    const previous = this.published;
    const physical = source.physicalIdentity;
    const lighting = source.lightingIdentity;
    const geometryRevision = source.geometryRevision;
    const hasHistory =
      !!previous &&
      previous.allocation === a &&
      previous.source === source &&
      previous.physical === physical &&
      input.cameraCut !== true;
    const lightingChanged = hasHistory && previous!.lighting !== lighting;
    const geometryChanged = hasHistory && previous!.geometryRevision !== geometryRevision;
    const sequence = hasHistory ? ((previous!.sequence + 1) >>> 0) : 0;
    const index: 0 | 1 = previous?.index === 0 ? 1 : 0;
    const curHist = a.histories[index];
    const prevHist = a.histories[index === 0 ? 1 : 0];
    if (!hasHistory) {
      command.clearBuffer(prevHist);
    }

    a.observe(command);
    source.observe(command);

    const traceData = new ArrayBuffer(SCREEN_PROBE_TRACE_PARAMS_BYTES);
    const tf = new Float32Array(traceData);
    const tu = new Uint32Array(traceData);
    tf.set(input.viewProjection, 0);
    tf.set(input.inverseViewProjection, 16);
    tf.set(hasHistory ? previous!.vp : input.viewProjection, 32);
    tf.set([input.cameraPosition[0]!, input.cameraPosition[1]!, input.cameraPosition[2]!, 0.0], 48);
    // Column-major viewMatrix row 2 => linear viewDepth = -dot(viewRow2, vec4(worldPos, 1)).
    tf.set([input.viewMatrix[2]!, input.viewMatrix[6]!, input.viewMatrix[10]!, input.viewMatrix[14]!], 52);
    tf.set([input.sunDirection[0]!, input.sunDirection[1]!, input.sunDirection[2]!, 0.0], 56);
    const hasLocalLights = input.lights.activeLocalLightIds.length > 0;
    const flags =
      Number(hasHistory) |
      (Number(lightingChanged) << 1) |
      (Number(geometryChanged) << 2) |
      (Number(hasLocalLights) << 3) |
      (Number(input.solarEnabled && physicalSun) << 4);
    tu.set([width, height, input.frameIndex >>> 0, flags], 60);
    tu.set([a.gx, a.gy, sequence, 0], 64);
    const traceParams = command.allocateTransientBufferAndLoad(traceData, GPUBufferUsage.UNIFORM);

    const hdda = source.hddaGeometry;
    const traceEntries: GPUBindGroupEntry[] = [
      b(0, traceParams),
      t(1, input.depth),
      t(2, input.rt0),
      t(3, input.rt2),
      b(4, prevHist),
      b(5, curHist),
      b(6, source.spatial),
      b(7, source.states),
      b(8, source.field),
      b(9, hdda.domain),
      b(10, hdda.keys),
      b(11, hdda.regionData),
      b(12, hdda.microRecords),
      b(13, hdda.unresolvedBounds),
      b(14, hdda.coarseFaces),
      b(15, source.surfaceRadiance),
      t(16, sky.views.specular),
      t(17, sky.sampler),
      ...(physicalSun ? [b(18, input.environment!.parameters)] : []),
      ...(hasSunMask ? [t(19, input.sunMask!)] : [])
    ];
    const wgX = Math.ceil(a.gx / 8);
    const wgY = Math.ceil(a.gy / 8);

    {
      const pass = command.beginComputePass({ label: "PrimaryIncident/place_and_trace" }, 414);
      pass.setPipeline(tracePso);
      pass.setBindGroup(0, this.device.createBindGroup({ layout: tracePso.getBindGroupLayout(0), entries: traceEntries }));
      pass.dispatchWorkgroups(wgX, wgY);
      pass.end();
    }

    const filterData = new ArrayBuffer(SCREEN_PROBE_FILTER_PARAMS_BYTES);
    new Uint32Array(filterData).set([a.gx, a.gy, 0, 0, 0, 0, 0, 0]);
    const filterParams = command.allocateTransientBufferAndLoad(filterData, GPUBufferUsage.UNIFORM);
    {
      const pass = command.beginComputePass({ label: "PrimaryIncident/spatial_filter_and_project" }, 414);
      pass.setPipeline(filterPso);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: filterPso.getBindGroupLayout(0),
          entries: [b(0, filterParams), b(1, curHist), b(2, a.output)]
        })
      );
      pass.dispatchWorkgroups(wgX, wgY);
      pass.end();
    }

    const receipt: PendingPublication = {
      allocation: a,
      index,
      source,
      physical,
      lighting,
      geometryRevision,
      sequence,
      vp: Float32Array.from(input.viewProjection),
      command
    };
    this.encoding = receipt;
    command.observeSubmission({
      submitted: () => {
        if (this.encoding === receipt) {
          this.published = receipt;
          this.encoding = null;
        }
      },
      aborted: () => {
        if (this.encoding === receipt) {
          this.encoding = null;
        }
      },
      failed: () => {
        if (this.encoding === receipt) {
          this.published = null;
          this.encoding = null;
        }
      }
    });

    return {
      field: a.output,
      fieldBytes: a.probeCount * SCREEN_PROBE_OUTPUT_BYTES
    };
  }

  destroy(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    const a = this.allocation;
    this.allocation = null;
    this.published = null;
    this.encoding = null;
    if (a) {
      this.release(a);
    }
  }

  async retire(): Promise<void> {
    const task = this.pending;
    this.destroy();
    await task?.catch(() => undefined);
    await this.retired;
  }
}
