import { ScgiSupport } from "./ScgiSupport.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ScgiAllocationPlan } from "./ScgiCapacity.js";
import { scgiInteger } from "./ScgiCapacity.js";
import type { ScgiFrameTransaction } from "./ScgiRuntime.js";
import { scgiFilterWgsl } from "../../shaders/scgi_filter.js";
import { SCGI_FILTER_COUNT } from "./ScgiFiltering.js";

export interface ScgiFilterSettings {
  readonly frame: number;
  readonly geometryEpoch: number;
  /** Explicit algorithm/representation revision. Spatial/post/radius changes
   * are additionally detected from submitted configuration, never on abort. */
  readonly filterEpoch: number;
  readonly spatial: boolean;
  readonly post: boolean;
  readonly spatialRadius: number;
  readonly normalCosine: number;
  readonly planeDistanceScale: number;
  readonly shortHysteresis: number;
  readonly longHysteresis: number;
  readonly driftScale: number;
  readonly maximumAge: number;
  readonly invalidDecay: number;
  readonly revisionDecay: number;
}

const ENTRIES = [
  "observe",
  "qualify",
  "integrate",
  "spatial",
  "post",
  "publish",
  "lookup",
  "touch",
  "export_numeric"
] as const;

/** Borrowed bank/scratch/anchor/field ownership; no persistent GPU allocations,
 * no submit and no readback. The real raw producer must precede this owner.
 * Configuration and filter reset serial advance only with the frame submit. */
export class ScgiFilter {
  private readonly encoded = new WeakSet<ScgiFrameTransaction>();
  private committedConfiguration = "";
  private committedSerial = 0;
  private readonly bindingCache: Array<{ buffers: readonly GPUBuffer[]; group: GPUBindGroup }> = [];
  private parameterData = new ArrayBuffer(0);

  private constructor(
    private readonly device: GPUDevice,
    readonly plan: ScgiAllocationPlan,
    private readonly layout: GPUBindGroupLayout,
    private readonly pipelines: Readonly<Record<(typeof ENTRIES)[number], GPUComputePipeline>>,
    private readonly support: ScgiSupport
  ) {}

  /** Same physical shader layout, independent mutable encoding/history bookkeeping. */
  forPlan(plan: ScgiAllocationPlan): ScgiFilter {
    if (JSON.stringify(plan) !== JSON.stringify(this.plan)) {
      throw new Error("SCGI program layout mismatch");
    }
    return new ScgiFilter(this.device, plan, this.layout, this.pipelines, this.support.forPlan(plan));
  }

  static async create(device: GPUDevice, plan: ScgiAllocationPlan): Promise<ScgiFilter> {
    if (
      device.limits.maxStorageBuffersPerShaderStage < 8 ||
      device.limits.maxUniformBuffersPerShaderStage < 1 ||
      device.limits.maxUniformBufferBindingSize < 96 ||
      device.limits.maxComputeInvocationsPerWorkgroup < 64 ||
      device.limits.maxComputeWorkgroupSizeX < 64 ||
      Math.ceil(Math.max(plan.profile.patches, Math.min(plan.halfPixels, plan.pixelsPerSegment)) / 64) >
        device.limits.maxComputeWorkgroupsPerDimension
    ) {
      throw new RangeError("SCGI filter exceeds admitted binding/work domain");
    }
    const layout = device.createBindGroupLayout({
      label: "SCGI/filter owners",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
      ]
    });
    const module = device.createShaderModule({
      label: "SCGI/A0 A1 A2 and directional field",
      code: scgiFilterWgsl(plan)
    });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
    const queue = PipelineCompilationQueue.forDevice(device);
    const pipelines = {} as Record<(typeof ENTRIES)[number], GPUComputePipeline>;
    for (const entryPoint of ENTRIES) {
      pipelines[entryPoint] = await queue.run(() =>
        device.createComputePipelineAsync({
          label: `SCGI/filter/${entryPoint}`,
          layout: pipelineLayout,
          compute: { module, entryPoint }
        })
      );
    }
    return new ScgiFilter(device, plan, layout, pipelines, await ScgiSupport.create(device, plan));
  }

  get cost() {
    const p = this.plan.profile;
    return Object.freeze({
      privateBytes: 0,
      borrowedControlBytes: 64 + p.patches * 4,
      borrowedValidityBytes: p.patches * 4,
      a1Bytes: p.patches * 48,
      persistentA0A2Bytes: p.patches * 96,
      previousA0RoleBytes: this.plan.numeric.bytes * 2,
      fieldHistoryBytes: this.plan.screenHistoryBytes,
      baseDispatches: 8,
      supportIndexBytes: this.plan.support.bytes,
      supportIndexBuilds: 1,
      lookupDispatches: this.plan.screen.length,
      immutableParameterBytesPerEncode: this.plan.screen.length * 96,
      maximumCachedRoleGroups: this.plan.screen.length * 4,
      access:
        "A0/stats sequential, A1 and field complete influence-list gathers, A2 sequential; no output-resolution allocation"
    });
  }

  estimateCost(settings: ScgiFilterSettings) {
    return {
      ...this.cost,
      maximumSpatialCandidates: settings.spatial ? this.plan.profile.patches ** 2 : 0,
      maximumFieldCells: this.plan.halfPixels * this.plan.profile.cascades,
      maximumFieldCandidates: this.plan.halfPixels * this.plan.profile.patches,
      note: "Complete cell influence lists; worst-case all surfels overlap, never a fixed per-cell truncated tail"
    };
  }

  encode(transaction: ScgiFrameTransaction, settings: ScgiFilterSettings): void {
    if (
      transaction.state !== "encoded" ||
      transaction.command.device !== this.device ||
      transaction.workset.plan !== this.plan ||
      !transaction.publication.estimateComplete ||
      !transaction.publication.cacheComplete ||
      transaction.publication.receiverSnapshot?.valid !== true ||
      this.encoded.has(transaction)
    ) {
      throw new Error("SCGI filter requires one complete raw/cache publication exactly once");
    }
    for (const key of ["frame", "geometryEpoch", "filterEpoch", "maximumAge"] as const) {
      scgiInteger(settings[key], `filter ${key}`);
    }
    for (const key of ["shortHysteresis", "longHysteresis", "invalidDecay", "revisionDecay"] as const) {
      if (!Number.isFinite(settings[key]) || settings[key] < 0 || settings[key] >= 1) {
        throw new RangeError(`Invalid SCGI ${key}`);
      }
    }
    for (const key of ["spatialRadius", "planeDistanceScale", "driftScale"] as const) {
      if (!Number.isFinite(Math.fround(settings[key])) || settings[key] <= 0) {
        throw new RangeError(`Invalid SCGI ${key}`);
      }
    }
    if (settings.spatial && settings.spatialRadius > this.plan.profile.spatialRadius) {
      throw new RangeError("SCGI filter radius exceeds its complete influence allocation");
    }
    if (settings.spatialRadius > 2) {
      throw new RangeError("SCGI spatial radius exceeds its complete two-cell neighborhood");
    }
    if (!Number.isFinite(settings.normalCosine) || settings.normalCosine < -1 || settings.normalCosine > 1) {
      throw new RangeError("Invalid SCGI normal cosine");
    }
    const configuration = JSON.stringify([
      settings.filterEpoch,
      settings.spatial,
      settings.post,
      settings.spatialRadius,
      settings.normalCosine,
      settings.planeDistanceScale,
      settings.shortHysteresis,
      settings.longHysteresis,
      settings.driftScale
    ]);
    const changed = configuration !== this.committedConfiguration;
    const serial = this.committedSerial + Number(changed);
    scgiInteger(serial, "filter configuration serial");
    const { command, publication } = transaction;
    this.encoded.add(transaction);
    command.observeSubmission({
      submitted: () => {
        this.committedConfiguration = configuration;
        this.committedSerial = serial;
      },
      aborted: () => {},
      failed: () => {}
    });
    const world = publication.world.buffer;
    const scratch = publication.privateScratch.buffer;
    const range = this.plan.scratch.ranges.filterControl!;
    command.clearBuffer(scratch, range.offset, range.bytes);
    // Storage control has a separate aligned binding, never aliases the bound
    // scratch read/write range in a dispatch. Bind scratch only before control.
    const parameterBytes = this.plan.screen.length * 96;
    if (this.parameterData.byteLength !== parameterBytes) {
      this.parameterData = new ArrayBuffer(parameterBytes);
    }
    const supportIndex = publication.supportIndex.buffer;
    const parameterRange = this.plan.support.ranges.filterSettings!;
    for (let segment = 0; segment < this.plan.screen.length; segment++) {
      const u = new Uint32Array(this.parameterData, segment * 96, 24);
      const f = new Float32Array(this.parameterData, segment * 96, 24);
      u.fill(0);
      u.set([
        settings.frame,
        Number(settings.spatial),
        Number(settings.post),
        serial,
        0,
        0,
        SCGI_FILTER_COUNT,
        settings.maximumAge
      ]);
      f.set(
        [
          settings.shortHysteresis,
          settings.longHysteresis,
          0,
          settings.driftScale,
          settings.spatialRadius,
          0,
          settings.normalCosine,
          settings.planeDistanceScale,
          settings.invalidDecay,
          settings.revisionDecay,
          0
        ],
        8
      );
      u[19] = Number(publication.previousNumeric !== null);
      u[20] = settings.geometryEpoch;
      u[21] = Number(changed);
      u[22] = segment * this.plan.pixelsPerSegment;
      u[23] = publication.anchors[segment]!.plan.ranges.anchors!.count;
    }
    const slab = command.allocateTransientBufferAndLoad(this.parameterData, GPUBufferUsage.COPY_SRC);
    let currentSegment = -1;
    const dispatch = (entry: (typeof ENTRIES)[number], segment: number, count: number) => {
      if (currentSegment !== segment) {
        command.copyBufferToBuffer(slab, segment * 96, supportIndex, parameterRange.offset, 96);
        currentSegment = segment;
      }
      const buffers = [
        world,
        scratch,
        supportIndex,
        publication.anchors[segment]!.buffer,
        publication.candidateWorldField.segments[segment]!.buffer,
        publication.candidateNumeric.buffer,
        publication.receiverSnapshot!.buffer
      ];
      let binding = this.bindingCache.find((item) =>
        item.buffers.every((buffer, index) => buffer === buffers[index])
      );
      if (binding === undefined) {
        binding = {
          buffers,
          group: this.device.createBindGroup({
            layout: this.layout,
            entries: [
              { binding: 0, resource: { buffer: world } },
              { binding: 1, resource: { buffer: scratch, offset: 0, size: range.offset } },
              { binding: 2, resource: { buffer: supportIndex, offset: parameterRange.offset, size: 96 } },
              { binding: 3, resource: { buffer: scratch, offset: range.offset, size: range.bytes } },
              { binding: 4, resource: { buffer: buffers[3]! } },
              { binding: 5, resource: { buffer: buffers[4]! } },
              { binding: 6, resource: { buffer: buffers[5]! } },
              { binding: 7, resource: { buffer: buffers[6]! } },
              {
                binding: 8,
                resource: { buffer: supportIndex, size: this.plan.support.ranges.filterSettings!.offset }
              }
            ]
          })
        };
        const maximumGroups = this.plan.screen.length * 4;
        if (this.bindingCache.length === maximumGroups) {
          this.bindingCache.shift();
        }
        this.bindingCache.push(binding);
      }
      const pass = beginNativeComputePass(command, 146, { label: `SCGI/filter/${entry}` });
      pass.setPipeline(this.pipelines[entry]);
      pass.setBindGroup(0, binding.group);
      pass.dispatchWorkgroups(entry === "publish" ? 1 : Math.ceil(count / 64));
      pass.end();
    };
    if (transaction.worldWriter) {
      dispatch("qualify", 0, this.plan.profile.patches);
      dispatch("integrate", 0, this.plan.profile.updates);
      this.support.encode(transaction);
      dispatch("spatial", 0, this.plan.profile.patches);
      dispatch("post", 0, this.plan.profile.patches);
      dispatch("publish", 0, 1);
    } else {
      // A1 is private scratch; recompute the same deterministic reconstruction
      // when post filtering is disabled, without integrating A0 or advancing A2.
      this.support.encode(transaction);
      if (!settings.post) {
        dispatch("spatial", 0, this.plan.profile.patches);
      }
      dispatch("observe", 0, this.plan.profile.patches);
    }
    for (let segment = 0; segment < publication.anchors.length; segment++) {
      dispatch("lookup", segment, publication.anchors[segment]!.plan.ranges.anchors!.count);
    }
    if (transaction.worldWriter) {
      dispatch("touch", 0, this.plan.profile.patches);
      dispatch("export_numeric", 0, Math.max(64, this.plan.profile.patches));
    }
    publication.filteredComplete = true;
    // Scale is carried by each GPU field's flags and header58; CPU metadata
    // stays1 and must never be used in place of scgi_field_scale.
    transaction.markFieldComplete(1);
  }
}
