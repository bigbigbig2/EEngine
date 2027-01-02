import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { GpuVramGovernor } from "../../gpu/GpuVramGovernor.js";
import type { GPULightCollection } from "../../gpu/LightDatabase.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import type { WorldSceneQuerySnapshot } from "../WorldSceneQuery.js";
import { PipelineCompilationPriority, PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import { GiGpuOwner } from "../gi/GiGpuOwner.js";
import { WorldProbeSpatial } from "./WorldProbeSpatial.js";
import type { HddaWorldGeometry } from "./HddaWorldGeometry.js";
import { HddaSurfaceCache, type SurfaceCaptureRequest } from "./HddaSurfaceCache.js";
import { WORLD_PROBE_LIMIT } from "../../shaders/transport/world_probe_spatial.js";
import {
  WORLD_PROBE_COMPACT_WGSL,
  WORLD_PROBE_RECORD_BYTES,
  WORLD_PROBE_UPDATE_PARAMS_BYTES,
  WORLD_PROBE_UPDATE_WGSL
} from "../../shaders/transport/world_probe_field.js";
import { HDDA_CAPTURE_BUDGET, HDDA_DEMAND_CAPACITY } from "../../shaders/transport/hdda_surface_cache.js";

export interface WorldProbeLightingInput {
  readonly command: GPUCommandContext;
  readonly snapshot: WorldSceneQuerySnapshot;
  readonly lights: GPULightCollection;
  readonly environment: PhysicalEnvironmentView | null;
  readonly physical: boolean;
  readonly solarEnabled: boolean;
  readonly sunDirection: readonly number[];
  readonly sunCosHalfAngle: number;
  readonly sunTanAngularRadius: number;
  readonly viewMatrix: ArrayLike<number>;
  readonly viewProjection: ArrayLike<number>;
  readonly inverseViewProjection: ArrayLike<number>;
  readonly physicalEpoch: Readonly<{
    casterRevision: number;
    materialIdentity: number;
    materialRevision: number;
    environmentRevision: number;
    sunRevision: number;
    movingBounds: Readonly<{ min: readonly number[]; max: readonly number[] }> | null;
    hasMovingInstances: boolean;
  }>;
  readonly textureMappingGeneration: number;
  readonly frameIndex: number;
  readonly width: number;
  readonly height: number;
  readonly depth: GPUTextureView;
  readonly visibility: GPUTextureView;
  readonly rt0: GPUTextureView;
  readonly rt1: GPUTextureView;
  readonly rt2: GPUTextureView;
  readonly closurePool: GPUBuffer;
  readonly sunMask?: GPUTextureView;
  readonly hzb?: GPUTextureView;
  readonly sunShadow?: Readonly<{ constants: GPUBuffer; atlas: GPUTextureView }>;
}

type Programs = Readonly<{
  compact: GPUComputePipeline;
  finalizeArgs: GPUComputePipeline;
  update: GPUComputePipeline;
}>;

const programsByDevice = new WeakMap<GPUDevice, Promise<Programs>>();

function compilePrograms(device: GPUDevice): Promise<Programs> {
  const prior = programsByDevice.get(device);
  if (prior) {
    return prior;
  }
  const queue = PipelineCompilationQueue.forDevice(device);
  const compactMod = device.createShaderModule({ label: "WorldProbes/compact", code: WORLD_PROBE_COMPACT_WGSL });
  const updateMod = device.createShaderModule({ label: "WorldProbes/update", code: WORLD_PROBE_UPDATE_WGSL });
  const make = (label: string, module: GPUShaderModule, entryPoint: string) =>
    queue.run(
      () =>
        device.createComputePipelineAsync({
          label: `WorldProbes/${label}`,
          layout: "auto",
          compute: { module, entryPoint }
        }),
      `WorldProbes/${label}`,
      PipelineCompilationPriority.Normal
    );
  const task = Promise.all([
    make("compact", compactMod, "compact"),
    make("finalize_args", compactMod, "finalize_args"),
    make("update", updateMod, "main")
  ]).then(([compact, finalizeArgs, update]) => ({ compact, finalizeArgs, update }));
  programsByDevice.set(device, task);
  void task.catch(() => programsByDevice.delete(device));
  return task;
}

const CAP = WORLD_PROBE_LIMIT;
const FIELD_BYTES = CAP * WORLD_PROBE_RECORD_BYTES;
const ACTIVE_LIST_BYTES = (4 + CAP) * 4;
const ACTIVE_ARGS_BYTES = 16;
const TOTAL_BYTES = FIELD_BYTES + ACTIVE_LIST_BYTES + ACTIVE_ARGS_BYTES;

class WorldProbeAllocation extends GiGpuOwner {
  readonly field: GPUBuffer;
  readonly activeProbes: GPUBuffer;
  readonly activeArgs: GPUBuffer;

  constructor(device: GPUDevice, accounting?: ResourceAccounting) {
    super(device, "Transport/non-negative octahedral world radiance cache", TOTAL_BYTES, accounting);
    const S = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    try {
      this.field = this.allocate("6x6 octahedral radiance, Chebyshev depth, hit-cache and L1 SH", FIELD_BYTES, S);
      this.activeProbes = this.allocate("compact active placed world probe indices", ACTIVE_LIST_BYTES, S);
      this.activeArgs = this.allocate("active world probe indirect dispatch", ACTIVE_ARGS_BYTES, S | GPUBufferUsage.INDIRECT);
    } catch (e) {
      void this.retire();
      throw e;
    }
  }
}

type Publication = Readonly<{
  allocation: WorldProbeAllocation;
  frame: number;
  physical: string;
  lighting: string;
  geometryRevision: number;
  casterRevision: number;
  sequence: number;
}>;
type PendingPublication = Publication & { readonly command: GPUCommandContext };

function physicalIdentity(input: WorldProbeLightingInput, layout: number): string {
  const s = input.snapshot;
  const e = input.physicalEpoch;
  const m = s.fullMaterials;
  return [layout, e.materialIdentity, e.materialRevision, m?.identity ?? 0, m?.revision ?? 0, m?.contentRevision ?? 0].join("/");
}

function lightingIdentity(input: WorldProbeLightingInput): string {
  const e = input.physicalEpoch;
  return [
    input.lights.publicationRevision,
    input.physical ? 0 : input.lights.authoredIbl.publicationRevision,
    e.environmentRevision,
    e.sunRevision,
    Number(input.physical),
    Number(input.solarEnabled),
    ...input.sunDirection,
    input.sunCosHalfAngle,
    input.sunTanAngularRadius
  ].join("/");
}

const b = (binding: number, buffer: GPUBuffer): GPUBindGroupEntry => ({ binding, resource: { buffer } });
const t = (binding: number, resource: GPUTextureView | GPUSampler): GPUBindGroupEntry => ({ binding, resource });

/**
 * Scene-owned Non-Negative Octahedral World Radiance Cache.
 * Owns `WorldProbeSpatial` (sparse region corners + `HddaWorldGeometry`) and
 * `HddaSurfaceCache` (one-time Native material cache + fast CSM/HDDA relighting).
 * Zero Core8 rays are fired for ordinary GI.
 */
export class WorldProbeTransport {
  private readonly geometry: WorldProbeSpatial;
  private readonly surfaces: HddaSurfaceCache;
  private allocation: WorldProbeAllocation | null = null;
  private psos: Programs | null = null;
  private compile: Promise<void> | null = null;
  private pending: Promise<void> | null = null;
  private retiring: Promise<void> = Promise.resolve();
  private published: Publication | null = null;
  private encoding: PendingPublication | null = null;
  private stopped = false;
  private failure: unknown = null;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting,
    private readonly governor?: GpuVramGovernor,
    private readonly wakeup?: () => void
  ) {
    this.geometry = new WorldProbeSpatial(device, accounting, governor, wakeup);
    this.surfaces = new HddaSurfaceCache(device, accounting, governor, wakeup);
    void device.lost.then(() => this.destroy());
  }

  private require(): WorldProbeAllocation {
    if (!this.allocation?.valid) {
      throw new Error("World radiance cache unavailable");
    }
    return this.allocation;
  }

  get capacity(): number {
    return CAP;
  }
  get captureBudget(): number {
    return HDDA_CAPTURE_BUDGET;
  }
  get spatial(): GPUBuffer {
    return this.geometry.spatial;
  }
  get states(): GPUBuffer {
    return this.geometry.states;
  }
  get hddaGeometry() {
    return this.geometry.hdda;
  }
  get surfaceRadiance(): GPUBuffer {
    return this.surfaces.radiance;
  }
  get field(): GPUBuffer {
    return this.require().field;
  }
  get physicalIdentity(): string {
    return (this.encoding ?? this.published)?.physical ?? "";
  }
  get lightingIdentity(): string {
    return (this.encoding ?? this.published)?.lighting ?? "";
  }
  get geometryRevision(): number {
    return (this.encoding ?? this.published)?.geometryRevision ?? -1;
  }
  get usageEpoch(): number {
    return ((this.encoding ?? this.published)?.sequence ?? 0) + 1;
  }
  get byteLength(): number {
    return (this.allocation?.byteLength ?? 0) + this.geometry.byteLength + this.surfaces.byteLength;
  }
  get pendingWork(): Promise<void> | null {
    return this.pending ?? this.compile ?? this.geometry.pendingWork ?? this.surfaces.pendingWork;
  }

  diagnosticHandles(): Readonly<{
    field: GPUBuffer;
    spatial: GPUBuffer;
    states: GPUBuffer;
    capacity: number;
    surfaces: ReturnType<HddaSurfaceCache["diagnosticHandles"]>;
    hdda: Readonly<{
      domain: GPUBuffer;
      keys: GPUBuffer;
      regionData: GPUBuffer;
      microRecords: GPUBuffer;
      coarseCells: GPUBuffer;
      coarseFaces: GPUBuffer;
      coarseCapacity: number;
      hashCapacity: number;
      evidence: HddaWorldGeometry["evidence"];
    }> | null;
  }> | null {
    const alloc = this.allocation;
    if (!alloc?.valid) {
      return null;
    }
    const h = this.geometry.hdda;
    let hdda: Readonly<{
      domain: GPUBuffer;
      keys: GPUBuffer;
      regionData: GPUBuffer;
      microRecords: GPUBuffer;
      coarseCells: GPUBuffer;
      coarseFaces: GPUBuffer;
      coarseCapacity: number;
      hashCapacity: number;
      evidence: HddaWorldGeometry["evidence"];
    }> | null = null;
    try {
      hdda = {
        domain: h.domain,
        keys: h.keys,
        regionData: h.regionData,
        microRecords: h.microRecords,
        coarseCells: h.coarseCells,
        coarseFaces: h.coarseFaces,
        coarseCapacity: h.coarseCapacity,
        hashCapacity: h.hashCapacity,
        evidence: h.evidence
      };
    } catch {
      hdda = null;
    }
    try {
      return {
        field: alloc.field,
        spatial: this.geometry.spatial,
        states: this.geometry.states,
        capacity: CAP,
        surfaces: this.surfaces.diagnosticHandles(),
        hdda
      };
    } catch {
      return null;
    }
  }

  private release(a: WorldProbeAllocation): void {
    this.retiring = Promise.all([this.retiring, a.retire()]).then(() => undefined);
    void this.retiring.then(() => this.wakeup?.());
  }

  prepare(snapshot: WorldSceneQuerySnapshot, localLightCount: number, physicalSun: boolean, hasCsm: boolean): boolean {
    if (this.stopped || !snapshot.generation || !snapshot.query || !snapshot.epochsConsistent) {
      return false;
    }
    if (this.geometry.error) {
      throw this.geometry.error;
    }
    if (this.surfaces.error) {
      throw this.surfaces.error;
    }
    if (this.failure) {
      throw this.failure;
    }
    if (!this.psos && !this.compile) {
      this.compile = compilePrograms(this.device)
        .then((p) => {
          if (!this.stopped) {
            this.psos = p;
          }
        })
        .finally(() => {
          this.compile = null;
        });
      void this.compile.then(
        () => this.wakeup?.(),
        (e) => {
          this.failure = e;
          this.wakeup?.();
        }
      );
    }
    const geometryReady = this.geometry.prepare(snapshot);
    const surfaceReady = geometryReady && this.surfaces.prepare(this.geometry.hdda, localLightCount, physicalSun, hasCsm);
    if (!this.allocation?.valid) {
      if (!this.pending && !this.encoding) {
        if (this.governor && TOTAL_BYTES > this.governor.transportAvailableBytes) {
          return false;
        }
        const create = async () => {
          await this.retiring;
          return new WorldProbeAllocation(this.device, this.accounting);
        };
        const task = this.governor ? this.governor.createTransportOwner(TOTAL_BYTES, create) : create();
        this.pending = task.then((next) => {
          if (this.stopped) {
            this.release(next);
            return;
          }
          const prev = this.allocation;
          this.allocation = next;
          this.published = null;
          if (prev) {
            this.release(prev);
          }
        });
        void this.pending.then(
          () => {
            this.pending = null;
            this.wakeup?.();
          },
          (e) => {
            this.pending = null;
            this.failure = e;
            this.wakeup?.();
          }
        );
      }
      return false;
    }
    return geometryReady && surfaceReady && !!this.psos;
  }

  observe(command: GPUCommandContext): void {
    this.require().observe(command);
    this.geometry.observe(command);
    this.surfaces.observe(command);
  }

  encode(
    input: WorldProbeLightingInput,
    captureSpan: number,
    runMaterialCapture: (req: SurfaceCaptureRequest) => void
  ): { field: GPUBuffer } | undefined {
    const { command, snapshot } = input;
    const physicalSun = input.environment !== null;
    const hasCsm = physicalSun && input.sunShadow !== undefined;
    if (
      command.closed ||
      snapshot.command !== command ||
      !this.prepare(snapshot, input.lights.activeLocalLightIds.length, physicalSun, hasCsm) ||
      !snapshot.generation ||
      !this.psos
    ) {
      return undefined;
    }
    if (this.encoding && this.encoding.command !== command) {
      return undefined;
    }
    const a = this.require();
    const p = this.psos;
    const frame = snapshot.frameSerial;
    const lighting = lightingIdentity(input);
    const geometryRevision = snapshot.epochs.geometryRevision;
    const previous = this.encoding ?? this.published;
    this.observe(command);
    if (previous?.frame === frame && previous.allocation === a) {
      return { field: a.field };
    }
    if (this.encoding) {
      return undefined;
    }
    if (!this.geometry.encode(command, snapshot, input.physicalEpoch, input.frameIndex)) {
      return undefined;
    }

    const physical = physicalIdentity(input, this.geometry.layoutGeneration);
    const reset = !previous || previous.allocation !== a || previous.physical !== physical;
    const changedLighting = !!previous && previous.lighting !== lighting;
    const changedGeometry =
      !!previous &&
      (previous.geometryRevision !== geometryRevision ||
        previous.casterRevision !== input.physicalEpoch.casterRevision);
    const sequence = reset ? 0 : ((previous!.sequence + 1) >>> 0);

    if (reset) {
      command.clearBuffer(a.field);
    }

    // 1. Update persistent Surface Material & Radiance Cache (captures missing faces
    //    once via Native VM, then relights with CSM + HDDA + previous-frame probes).
    const surfaceOk = this.surfaces.encode(
      input,
      this.geometry.hdda,
      this.geometry.spatial,
      this.geometry.states,
      a.field,
      sequence,
      reset,
      changedLighting,
      captureSpan,
      runMaterialCapture
    );
    if (!surfaceOk) {
      return undefined;
    }

    // 2. Build shared update parameters & compact scheduled active world probes.
    const sky = input.physical ? input.environment!.ibl! : input.lights.authoredIbl;
    const updBuf = new ArrayBuffer(WORLD_PROBE_UPDATE_PARAMS_BYTES);
    const uu = new Uint32Array(updBuf);
    const uf = new Float32Array(updBuf);
    const flags = Number(reset) | (Number(changedLighting) << 1) | (Number(changedGeometry) << 2);
    uu.set([sequence, flags, HDDA_DEMAND_CAPACITY, 0], 0);
    uf.set([128.0, 0.0, 0.0, 0.0], 4);
    const updParams = command.allocateTransientBufferAndLoad(updBuf, GPUBufferUsage.UNIFORM);

    command.clearBuffer(a.activeProbes, 0, 16);
    {
      const pass = command.beginComputePass({ label: "WorldProbes/compact" }, 417);
      pass.setPipeline(p.compact);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: p.compact.getBindGroupLayout(0),
          entries: [
            b(0, this.geometry.spatial),
            b(1, this.geometry.states),
            b(2, a.activeProbes),
            b(4, updParams)
          ]
        })
      );
      pass.dispatchWorkgroups(Math.ceil(CAP / 64));
      pass.end();
    }
    {
      const pass = command.beginComputePass({ label: "WorldProbes/finalize_args" }, 417);
      pass.setPipeline(p.finalizeArgs);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: p.finalizeArgs.getBindGroupLayout(0),
          entries: [b(2, a.activeProbes), b(3, a.activeArgs)]
        })
      );
      pass.dispatchWorkgroups(1);
      pass.end();
    }

    // 3. Single-pass 6x6 octahedral update (hit-cache + staggered HDDA + L1 reduction).

    {
      const hdda = this.geometry.hdda;
      const pass = command.beginComputePass({ label: "WorldProbes/update_octahedral_and_l1" }, 417);
      pass.setPipeline(p.update);
      pass.setBindGroup(
        0,
        this.device.createBindGroup({
          layout: p.update.getBindGroupLayout(0),
          entries: [
            b(0, updParams),
            b(1, hdda.domain),
            b(2, a.activeProbes),
            b(3, this.geometry.states),
            b(4, a.field),
            b(5, hdda.keys),
            b(6, hdda.regionData),
            b(7, hdda.microRecords),
            b(8, hdda.unresolvedBounds),
            b(9, hdda.coarseFaces),
            b(10, this.surfaces.radiance),
            b(11, this.surfaces.demandMarks),
            b(12, this.surfaces.demandQueue),
            t(13, sky.views.specular),
            t(14, sky.sampler)
          ]
        })
      );
      pass.dispatchWorkgroupsIndirect(a.activeArgs, 0);
      pass.end();
    }

    const receipt: PendingPublication = {
      allocation: a,
      frame,
      physical,
      lighting,
      geometryRevision,
      casterRevision: input.physicalEpoch.casterRevision,
      sequence,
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
    command.diagnostics?.hostFact("transport.worldProbeCapacity", CAP);
    command.diagnostics?.hostFact("transport.worldProbeRayCapacity", CAP * 36);
    command.diagnostics?.hostFact("transport.worldProbeSpatialBytes", this.geometry.byteLength);
    command.diagnostics?.hostFact("transport.worldProbeLightingBytes", a.byteLength);
    return { field: a.field };
  }

  destroy(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.geometry.destroy();
    this.surfaces.destroy();
    const a = this.allocation;
    this.allocation = null;
    this.encoding = null;
    this.published = null;
    if (a) {
      this.release(a);
    }
  }

  async retire(): Promise<void> {
    const pending = this.pending;
    this.destroy();
    await pending?.catch(() => undefined);
    await Promise.all([this.retiring, this.geometry.retire(), this.surfaces.retire()]);
  }
}
