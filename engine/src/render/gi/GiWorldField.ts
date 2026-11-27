import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import type { PhysicalEnvironmentView } from "../environment/PhysicalEnvironmentRuntime.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { GI_SCENE_MATERIAL_BYTES } from "../../shaders/gi/gi_scene_material.js";
import { GI_MASK_CONTINUATION_WGSL, GI_WORLD_DIRECTIONS, GI_WORLD_FIELD_BYTES, GI_WORLD_FIELD_WORKGROUP, GI_WORLD_MOMENT_BYTES,
  GI_WORLD_HISTORY_CYCLES, GI_WORLD_LIGHTING_QUEUE, GI_WORLD_PLACEMENT_BYTES, GI_WORLD_PROBES, GI_WORLD_RAYS_PER_PROBE,
  GI_WORLD_EMITTER_ENABLED, GI_WORLD_EMITTER_FORCE_UNKNOWN, GI_WORLD_EMITTER_LANE_BYTES, GI_WORLD_EMITTER_LIST_BYTES,
  GI_WORLD_EMITTER_QUEUE, GI_WORLD_EMITTER_RAYS_PER_PROBE, giWorldFieldWgsl } from "../../shaders/gi/gi_world_field.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import { GiProbePublication } from "./GiProbePublication.js";
import type { GiSceneMaterials } from "./GiSceneMaterials.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";
import { GI_PROBE_CLEARANCE_BYTES } from "../../shaders/gi/gi_clearance.js";

/** Approved B1 revision: starting budget of 32 probes per frame (≈2.5 ms, one lattice cycle ≈64 frames). */
export const GI_WORLD_PROBES_PER_UPDATE = 32;
const MAX_SHORT_LINKS = 4096;
/** Lattice cycles per epoch that relocate probes and recertify their empty regions. */
const RELOCATION_CYCLES = 2;
/** Probe updates owed to one epoch: the long-run accumulation cap of 4 lattice cycles. */
const GI_WORLD_UPDATE_CAP = GI_WORLD_HISTORY_CYCLES * GI_WORLD_PROBES;
const STAGES = ["gi_generate_primary", "gi_relocate_probes", "gi_generate_lighting", "gi_resolve_lighting", "gi_integrate_world",
  "gi_continue_mask", "gi_resolve_mask", "gi_seed_world", "gi_build_emitters", "gi_generate_emitters", "gi_resolve_emitters"] as const;
type Stage = typeof STAGES[number];
const cache = new WeakMap<GPUDevice, Map<boolean, Promise<ReadonlyMap<Stage, GPUComputePipeline>>>>();

export interface GiWorldFieldInput {
  readonly serial: number;
  readonly epoch: number;
  readonly lattice: readonly [number, number, number, number];
  readonly sunDirection: readonly [number, number, number];
  readonly sunIrradiance: readonly [number, number, number];
  readonly environment: GPUTextureView;
  readonly physical: PhysicalEnvironmentView | null;
  readonly range: number;
  readonly distanceSteps: number;
  readonly sampleSequence?: number;
  readonly placement?: GPUBuffer;
  /** First update of an epoch that only recentred the lease (same lighting, environment and
   * materials): seed the field from the previous epoch's snapshot instead of starting cold. */
  readonly seed?: boolean;
  readonly feedback?: GPUBuffer;
  readonly timings?: (stage: string) => GPUComputePassTimestampWrites | undefined;
}

export class GiWorldField extends GiGpuOwner {
  readonly publication: GiProbePublication<{ field: GPUBuffer; moments: GPUBuffer; settings: GPUBuffer; clearance: GPUBuffer; placement: GPUBuffer }>;
  private readonly primary: GPUBuffer;
  private readonly hits: GPUBuffer;
  private readonly material: GPUBuffer;
  private readonly secondary: GPUBuffer;
  private readonly shadow: GPUBuffer;
  private readonly continuation: GPUBuffer;
  private readonly continuedHits: GPUBuffer;
  private readonly coverage: GPUBuffer;
  private readonly outgoing: GPUBuffer;
  /** Emitter list of the current epoch (GI_WORLD_EMITTER_LIST_BYTES), rebuilt on its first update. */
  private readonly emitters: GPUBuffer;
  /** Emitter queue E: K cone lanes per batch probe (rays, hits, materials, lane records). */
  private readonly emitterRays: GPUBuffer;
  private readonly emitterHits: GPUBuffer;
  private readonly emitterMaterial: GPUBuffer;
  private readonly emitterLanes: GPUBuffer;
  private nextProbe = 0;
  private updateEpoch = -1;
  private updateKey: string | null = null;
  private updateQuery: GiSceneQuery | null = null;
  private updateMaterials: GiSceneMaterials | null = null;
  private readonly traceCapacity: number;

  private constructor(device: GPUDevice, private readonly pipelines: ReadonlyMap<Stage, GPUComputePipeline>,
    readonly probesPerUpdate: number, accounting?: ResourceAccounting) {
    // 4-level 8³ clipmap with D + distance moments, two snapshot slots: ≈16 MiB at 64 probes/update.
    super(device, "GI/world field candidate", 24 * 1024 * 1024, accounting);
    this.traceCapacity = Math.max(MAX_SHORT_LINKS, this.lightingCapacity);
    try {
      const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC;
      this.primary = this.allocate("primary rays", this.primaryCapacity * GI_SCENE_RAY_BYTES, storage);
      this.hits = this.allocate("primary hits", this.primaryCapacity * GI_SCENE_HIT_BYTES, storage);
      this.material = this.allocate("hit material", this.primaryCapacity * GI_SCENE_MATERIAL_BYTES, storage | GPUBufferUsage.COPY_DST);
      this.secondary = this.allocate("lighting rays", this.lightingCapacity * GI_SCENE_RAY_BYTES, storage);
      this.shadow = this.allocate("lighting hits", this.lightingCapacity * GI_SCENE_HIT_BYTES, storage);
      this.continuation = this.allocate("coverage continuation rays", this.traceCapacity * GI_SCENE_RAY_BYTES, storage);
      this.continuedHits = this.allocate("coverage continuation hits", this.traceCapacity * GI_SCENE_HIT_BYTES, storage);
      this.coverage = this.allocate("coverage", this.traceCapacity * GI_SCENE_MATERIAL_BYTES, storage | GPUBufferUsage.COPY_DST);
      this.outgoing = this.allocate("outgoing radiance", this.primaryCapacity * 16, storage);
      this.emitters = this.allocate("emitter list", GI_WORLD_EMITTER_LIST_BYTES, storage | GPUBufferUsage.COPY_DST);
      this.emitterRays = this.allocate("emitter cone rays", this.emitterCapacity * GI_SCENE_RAY_BYTES, storage);
      this.emitterHits = this.allocate("emitter cone hits", this.emitterCapacity * GI_SCENE_HIT_BYTES, storage);
      this.emitterMaterial = this.allocate("emitter cone material", this.emitterCapacity * GI_SCENE_MATERIAL_BYTES,
        storage | GPUBufferUsage.COPY_DST);
      this.emitterLanes = this.allocate("emitter cone lanes", this.emitterCapacity * GI_WORLD_EMITTER_LANE_BYTES, storage);
      this.publication = new GiProbePublication([0, 1, 2].map(() => ({
        field: this.allocate("snapshot", GI_WORLD_FIELD_BYTES, storage | GPUBufferUsage.COPY_DST),
        moments: this.allocate("snapshot distance moments", GI_WORLD_MOMENT_BYTES, storage | GPUBufferUsage.COPY_DST),
        settings: this.allocate("snapshot settings", 80, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST),
        clearance: this.allocate("certified probe empty regions", GI_WORLD_PROBES * GI_PROBE_CLEARANCE_BYTES, storage | GPUBufferUsage.COPY_DST),
        placement: this.allocate("snapshot probe placement", GI_WORLD_PLACEMENT_BYTES, storage | GPUBufferUsage.COPY_DST),
      })), () => {});
      this.releases.push(() => this.publication.deviceLost());
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  get primaryCapacity(): number { return this.probesPerUpdate * GI_WORLD_RAYS_PER_PROBE; }
  get lightingCapacity(): number { return this.primaryCapacity * 2; }
  /** Emitter cone lanes per update: K per batch probe, admitted against E at creation. */
  get emitterCapacity(): number { return this.probesPerUpdate * GI_WORLD_EMITTER_RAYS_PER_PROBE; }
  /** Validation switches of the emitter cone strategy (GI_WORLD_EMITTER_* flags). */
  emitterFlags = GI_WORLD_EMITTER_ENABLED;
  /** Last update's emitter list: header vec4f (count, overflow, candidates, capacity). */
  get diagnosticEmitters(): GPUBuffer { return this.emitters; }
  /** Last batch's cone lane records (GI_WORLD_EMITTER_LANE_BYTES each). */
  get diagnosticEmitterLanes(): GPUBuffer { return this.emitterLanes; }

  get diagnosticPrimaryHits(): GPUBuffer { return this.hits; }

  get diagnosticPrimaryRays(): GPUBuffer { return this.primary; }

  /** Last batch's lighting rays: slot 2i is the sun ray and 2i + 1 the sky ray of primary ray i;
   * a zero direction means the slot was not traced. */
  get diagnosticLightingRays(): GPUBuffer { return this.secondary; }

  /** Last batch's lighting hits, slot for slot with diagnosticLightingRays. */
  get diagnosticLightingHits(): GPUBuffer { return this.shadow; }

  /** Probe updates still owed to the current epoch (0 once the accumulation cap is reached). */
  get pendingProbes(): number {
    return this.updateKey === null ? GI_WORLD_UPDATE_CAP : Math.max(0, GI_WORLD_UPDATE_CAP - this.nextProbe);
  }

  /** Whether `epoch` has reached its accumulation cap: the next update would encode nothing. */
  converged(epoch: number): boolean {
    return this.updateKey !== null && this.updateEpoch === epoch && this.nextProbe >= GI_WORLD_UPDATE_CAP;
  }

  static async create(device: GPUDevice, physical: boolean, accounting?: ResourceAccounting,
    probesPerUpdate = GI_WORLD_PROBES_PER_UPDATE): Promise<GiWorldField> {
    if (!Number.isSafeInteger(probesPerUpdate) || probesPerUpdate < 1 || GI_WORLD_PROBES % probesPerUpdate !== 0) {
      throw new RangeError("GI update batch must divide the admitted probe lattice");
    }
    // Each primary ray owns one sun and one sky slot, so the batch admits its own lighting rays.
    if (probesPerUpdate * GI_WORLD_RAYS_PER_PROBE * 2 > GI_WORLD_LIGHTING_QUEUE) {
      throw new RangeError("GI update batch exceeds the sun/sky lighting queue");
    }
    // K cone lanes per batch probe form the emitter queue E, admitted independently of Q.
    if (probesPerUpdate * GI_WORLD_EMITTER_RAYS_PER_PROBE > GI_WORLD_EMITTER_QUEUE) {
      throw new RangeError("GI update batch exceeds the emitter cone queue");
    }
    let profiles = cache.get(device);
    if (profiles === undefined) {
      profiles = new Map();
      cache.set(device, profiles);
    }
    let pending = profiles.get(physical);
    if (pending === undefined) {
      const field = device.createShaderModule({ label: "GI probe field", code: giWorldFieldWgsl(physical) });
      const mask = device.createShaderModule({ label: "GI MASK continuation", code: GI_MASK_CONTINUATION_WGSL });
      pending = Promise.all(STAGES.map(async (stage) => [stage, await PipelineCompilationQueue.forDevice(device).run(() =>
        device.createComputePipelineAsync({ label: stage, layout: "auto", compute: {
          module: stage === "gi_continue_mask" || stage === "gi_resolve_mask" ? mask : field,
          entryPoint: stage,
        } }), `GI/world field ${stage}`)] as const)).then((entries) => new Map(entries));
      profiles.set(physical, pending);
      void pending.catch(() => { profiles!.delete(physical); });
    }
    return new GiWorldField(device, await pending, probesPerUpdate, accounting);
  }

  update(command: GPUCommandContext, query: GiSceneQuery, materials: GiSceneMaterials, input: GiWorldFieldInput): boolean {
    const key = JSON.stringify([input.epoch, input.lattice, input.range, input.sunDirection, input.sunIrradiance, input.distanceSteps]);
    const previousKey = this.updateKey === key && this.updateQuery === query && this.updateMaterials === materials;
    if (!previousKey && input.epoch === this.updateEpoch) {
      throw new Error("GI transport input changes require a new World epoch");
    }
    if (previousKey && this.nextProbe >= GI_WORLD_UPDATE_CAP) {
      // Accumulation cap reached: a static epoch has no dirty work and encodes no World pass.
      return false;
    }
    // Updates wrap around the lattice; later cycles accumulate into the same epoch's field.
    const cycle = previousKey ? Math.floor(this.nextProbe / GI_WORLD_PROBES) : 0;
    const firstProbe = previousKey ? this.nextProbe % GI_WORLD_PROBES : 0;
    const carried = previousKey && this.nextProbe > 0;
    const previous = carried ? this.publication.read(input.serial, input.epoch, command) : null;
    if (carried && previous === null) {
      return false;
    }
    const seed = !carried && input.seed === true && input.placement === undefined
      ? this.publication.readLatest(input.serial, input.epoch, command)
      : null;
    const product = this.publication.write(input.serial, input.epoch, command);
    if (product === null) {
      return false;
    }
    this.observe(command);
    const words = new Uint32Array(20);
    new Float32Array(words.buffer).set([...input.lattice, ...input.sunDirection, input.range, ...input.sunIrradiance, 0]);
    words.set([((input.sampleSequence ?? input.serial) + cycle * 7919) >>> 0, input.epoch >>> 0, input.distanceSteps, firstProbe], 12);
    words[16] = this.probesPerUpdate;
    words[17] = this.emitterFlags;
    words[18] = query.instanceSource.count;
    command.uploadRegions([{ destination: product.settings, destinationOffset: 0, bytes: new Uint8Array(words.buffer) }]);
    if (previous !== null) {
      command.copyBufferToBuffer(previous.product.field, 0, product.field, 0, GI_WORLD_FIELD_BYTES);
      command.copyBufferToBuffer(previous.product.moments, 0, product.moments, 0, GI_WORLD_MOMENT_BYTES);
      command.copyBufferToBuffer(previous.product.clearance, 0, product.clearance, 0, product.clearance.size);
      command.copyBufferToBuffer(previous.product.placement, 0, product.placement, 0, GI_WORLD_PLACEMENT_BYTES);
    } else if (seed !== null) {
      // New lease generation: recentred lattice seeded from the previous snapshot (shared world
      // keys), certificate rebuilt on the last relocating cycle against the new generation.
      command.clearBuffer(product.clearance);
      this.encode(command, "gi_seed_world", GI_WORLD_PROBES * GI_WORLD_DIRECTIONS, [[0, product.settings],
        [7, product.field], [8, product.placement], [9, product.moments], [10, seed.product.settings],
        [11, seed.product.field], [12, seed.product.moments], [13, seed.product.placement]],
        undefined, input.timings?.("seed"));
    } else {
      command.clearBuffer(product.field);
      command.clearBuffer(product.moments);
      command.clearBuffer(product.clearance);
      if (input.placement === undefined) {
        command.clearBuffer(product.placement);
      } else {
        command.copyBufferToBuffer(input.placement, 0, product.placement, 0, GI_WORLD_PLACEMENT_BYTES);
      }
    }
    command.observeSubmission({
      submitted: () => {
        this.updateKey = key;
        this.updateEpoch = input.epoch;
        this.updateQuery = query;
        this.updateMaterials = materials;
        this.nextProbe = cycle * GI_WORLD_PROBES + firstProbe + this.probesPerUpdate;
      },
      aborted: () => {},
      failed: () => { this.updateKey = null; },
    });
    // One trace per batch: the published samples come from the current placement, and the same
    // hits relocate the probe for its next cycle (DDGI relocation uses the previous rays).
    this.encode(command, "gi_generate_primary", this.primaryCapacity, [[0, product.settings], [1, this.primary], [8, product.placement]],
      undefined, input.timings?.("gi_generate_primary"));
    this.trace(command, query, materials, this.primary, this.hits, this.primaryCapacity, input.timings, "primary");
    command.clearBuffer(this.material);
    materials.encode(command, this.hits, this.material, false, input.feedback, this.primaryCapacity, input.timings?.("material"));
    this.encodeEmitters(command, query, materials, product.settings, product.placement, input);
    this.encode(command, "gi_generate_lighting", this.primaryCapacity, [[0, product.settings], [1, this.primary],
      [2, this.hits], [3, this.material], [4, this.secondary], [7, product.field], [8, product.placement], [9, product.moments]],
      undefined, input.timings?.("gi_generate_lighting"));
    this.trace(command, query, materials, this.secondary, this.shadow, this.lightingCapacity, input.timings, "lighting");
    this.encode(command, "gi_resolve_lighting", this.primaryCapacity, [[0, product.settings], [1, this.primary], [2, this.hits],
      [3, this.material], [4, this.secondary], [5, this.shadow], [6, this.outgoing], [7, product.field], [8, product.placement],
      [9, product.moments], [14, this.emitters], [18, this.emitterLanes]], input, input.timings?.("gi_resolve_lighting"));
    this.encode(command, "gi_integrate_world", this.probesPerUpdate * GI_WORLD_DIRECTIONS,
      [[0, product.settings], [1, this.primary], [2, this.hits], [6, this.outgoing], [7, product.field], [9, product.moments],
        [15, this.emitterRays], [18, this.emitterLanes]],
      undefined, input.timings?.("gi_integrate_world"));
    // Placement and its empty-region certificate depend only on the probe's geometry, which is
    // fixed within an epoch (same query generation). Relocation converges in the first cycles;
    // later cycles keep the placement and certificate carried from the previous snapshot.
    if (cycle < RELOCATION_CYCLES) {
      // After integration (which read the samples at the old origin), before the certificate,
      // which must describe the placement the View will read.
      this.encode(command, "gi_relocate_probes", this.probesPerUpdate, [[0, product.settings], [1, this.primary], [2, this.hits],
        [8, product.placement]], undefined, input.timings?.("gi_relocate_probes"));
    }
    // Certified once per epoch, on the last relocating cycle: earlier placements are still moving
    // and would be overwritten. Until then the View uses Chebyshev visibility alone.
    if (cycle === RELOCATION_CYCLES - 1) {
      query.certifyProbeSpace(command, product.settings, product.placement, product.clearance, this.probesPerUpdate,
        input.timings?.("certificate"));
    }
    return true;
  }

  /**
   * Emitter cone strategy of one update (GI B1): rebuild the bounded emitter list from the query's
   * instances and the material emission bounds, generate K cone lanes per batch probe, trace them
   * through the same query, MASK continuation and material evaluation (VT feedback included), then
   * resolve each lane to its selected instance's Le, voiding a probe's strategy on any Unknown.
   */
  private encodeEmitters(command: GPUCommandContext, query: GiSceneQuery, materials: GiSceneMaterials,
    settings: GPUBuffer, placement: GPUBuffer, input: GiWorldFieldInput): void {
    const source = query.instanceSource;
    this.encode(command, "gi_build_emitters", 1, [[0, settings], [14, this.emitters], [19, source.bounds],
      [20, source.sourceSnapshot], [21, source.records], [22, materials.emissionBounds]],
      undefined, input.timings?.("gi_build_emitters"));
    this.encode(command, "gi_generate_emitters", this.probesPerUpdate, [[0, settings], [8, placement], [14, this.emitters],
      [15, this.emitterRays], [18, this.emitterLanes]], undefined, input.timings?.("gi_generate_emitters"));
    this.trace(command, query, materials, this.emitterRays, this.emitterHits, this.emitterCapacity, input.timings, "emitter");
    command.clearBuffer(this.emitterMaterial);
    materials.encode(command, this.emitterHits, this.emitterMaterial, false, input.feedback, this.emitterCapacity,
      input.timings?.("emitter material"));
    this.encode(command, "gi_resolve_emitters", this.probesPerUpdate, [[0, settings], [16, this.emitterHits],
      [17, this.emitterMaterial], [18, this.emitterLanes]], undefined, input.timings?.("gi_resolve_emitters"));
  }

  trace(command: GPUCommandContext, query: GiSceneQuery, materials: GiSceneMaterials, rays: GPUBuffer, hits: GPUBuffer, count: number,
    timings?: GiWorldFieldInput["timings"], stage = "link"): void {
    if (!Number.isSafeInteger(count) || count < 1 || count > this.traceCapacity ||
      rays.size < count * GI_SCENE_RAY_BYTES || hits.size < count * GI_SCENE_HIT_BYTES) {
      throw new RangeError("GI transport batch exceeds its admitted ray and continuation capacity");
    }
    this.observe(command);
    query.encode(command, rays, hits, count, 0, 0, timings?.(`${stage} query`));
    if (!materials.hasCoverage) {
      return;
    }
    const coverageBytes = count * GI_SCENE_MATERIAL_BYTES;
    command.clearBuffer(this.coverage, 0, coverageBytes);
    materials.encode(command, hits, this.coverage, true, undefined, count, timings?.(`${stage} coverage`));
    const continuedRays = count * GI_SCENE_RAY_BYTES;
    const continuedHits = count * GI_SCENE_HIT_BYTES;
    this.encode(command, "gi_continue_mask", count, [[0, rays, continuedRays], [1, hits, continuedHits], [2, this.coverage, coverageBytes],
      [3, this.continuation, continuedRays]], undefined, timings?.(`${stage} mask`));
    query.encode(command, this.continuation, this.continuedHits, count, 0, 0, timings?.(`${stage} continuation`));
    command.clearBuffer(this.coverage, 0, coverageBytes);
    materials.encode(command, this.continuedHits, this.coverage, true, undefined, count, timings?.(`${stage} second coverage`));
    this.encode(command, "gi_resolve_mask", count, [[1, hits, continuedHits], [2, this.coverage, coverageBytes],
      [3, this.continuation, continuedRays], [4, this.continuedHits, continuedHits]], undefined, timings?.(`${stage} mask`));
  }

  private encode(command: GPUCommandContext, stage: Stage, count: number,
    buffers: readonly (readonly [number, GPUBuffer, number?])[], environment?: GiWorldFieldInput,
    timestampWrites?: GPUComputePassTimestampWrites): void {
    const pipeline = this.pipelines.get(stage)!;
    const pass = command.gpu_encoder.beginComputePass({ label: stage, ...(timestampWrites === undefined ? {} : { timestampWrites }) });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries:
      buffers.map(([binding, buffer, size]) => ({ binding, resource: { buffer, size } })) }));
    if (environment !== undefined) {
      pass.setBindGroup(1, this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(1), entries: [] }));
      const physical = environment.physical;
      const entries = physical === null ? [{ binding: 2, resource: environment.environment }] : [
        { binding: 3, resource: { buffer: physical.parameters } },
        { binding: 4, resource: physical.luts.views.transmittance },
        { binding: 5, resource: physical.luts.views.scattering },
        { binding: 6, resource: physical.luts.views.higherOrderScattering },
        { binding: 7, resource: physical.luts.sampler },
      ];
      pass.setBindGroup(2, this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(2), entries }));
    }
    pass.dispatchWorkgroups(Math.ceil(count / GI_WORLD_FIELD_WORKGROUP));
    pass.end();
  }
}
