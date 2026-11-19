import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting } from "../../../gpu/ResourceAccounting.js";
import type { FrameGraph } from "../../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../../framegraph/ResourceHandle.js";
import { geometryQueryPipelines } from "../../../gpu/GeometryQueryPipelines.js";
import { validateWorldRayBindings } from "../../rayquery/WorldRayBindings.js";
import { GiQueryResources, giQueryRoundStorage, type GiQueryBatch } from "./GiHybridQuery.js";
import { GiScreenGuide, type GiGuideCamera } from "./GiScreenGuide.js";
import { GiRadianceSolver } from "./GiRadianceSolver.js";
import { giScreenWgsl, GI_SCREEN_DEPTH_WGSL } from "../../../shaders/gi_screen.js";
import { GI_SCREEN_ABI as ABI } from "./GiScreenAbi.js";
import { GI_QUERY_ABI } from "./GiQueryAbi.js";
import { cloudEntries, cloudLayoutEntries } from "../../environment/CloudResources.js";

export interface GiViewFrame {
  readonly camera: GiGuideCamera;
  readonly viewProjection: ArrayLike<number>;
  readonly near: number;
  readonly cameraEpoch: number;
  readonly seconds: number;
  readonly reset?: boolean;
}
export interface GiViewSettings {
  readonly maximumBytes: number;
  readonly batchProbes: number;
  readonly querySteps: number;
  readonly queryRounds: number;
}
const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  buffer: { type: "uniform" },
});
const storage = (binding: number, write = false): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  buffer: { type: write ? "storage" : "read-only-storage" },
});
const sampled = (binding: number, depth = false): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  texture: { sampleType: depth ? "depth" : "unfilterable-float" },
});
const output = (binding: number, format: GPUTextureFormat): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  storageTexture: { access: "write-only", format },
});

/** View-owned complete probe/receiver domain. One bounded supplement cohort
 * advances a GPU cursor through current receiver pixels on each submission.
 * World B is read-only. No submit, current readback or dependence on final HDR. */
export class GiView extends GiQueryResources {
  readonly diffuse: readonly [GPUTexture, GPUTexture];
  readonly outgoing: readonly [GPUBuffer, GPUBuffer];
  readonly nearest: GPUTexture;
  readonly receiverQueue: GPUBuffer;
  private readonly receiverTiles: GPUBuffer;
  private readonly receiverCursor: GPUBuffer;
  readonly probes: readonly [GPUBuffer, GPUBuffer];
  readonly traced: GPUBuffer;
  readonly rayInput: GPUBuffer;
  private readonly frame: GPUBuffer;
  private readonly arguments: GPUBuffer;
  private readonly probeIdentities: GPUBuffer;
  private readonly samples: GPUBuffer;
  private readonly rawDiffuse: GPUTexture;
  private readonly textures: GPUTexture[] = [];
  private readonly pipelines = new Map<string, GPUComputePipeline>();
  private readonly groups = new Map<string, readonly GPUBindGroup[][]>();
  private depthGroups: readonly GPUBindGroup[] = [];
  private batch!: GiQueryBatch;
  private parity: 0 | 1 = 0;
  private serial = 0;
  private previous: GiViewFrame | null = null;
  private pending: GPUCommandContext | null = null;
  private stopping = false;
  private retirement: Promise<void> | null = null;
  private readonly width: number;
  private readonly height: number;
  readonly probeCount: number;
  private get receiverTileCount(): number {
    return Math.ceil(this.width / 8) * Math.ceil(this.height / 8);
  }
  get allocatedBytes(): number {
    return this.byteLength + (this.batch?.byteLength ?? 0);
  }
  get readIndex(): 0 | 1 {
    return this.parity;
  }
  get submittedFrames(): number {
    return this.serial;
  }
  get output(): GPUTexture {
    return this.diffuse[this.pending ? ((1 - this.parity) as 0 | 1) : this.parity];
  }
  get outgoingCandidate(): GPUBuffer {
    return this.outgoing[(1 - this.parity) as 0 | 1];
  }

  private constructor(
    readonly guide: GiScreenGuide,
    readonly solver: GiRadianceSolver,
    readonly depth: GPUTexture,
    readonly settings: GiViewSettings,
    accounting?: ResourceAccounting,
  ) {
    super(guide.device, settings.maximumBytes, accounting);
    this.width = guide.width;
    this.height = guide.height;
    this.probeCount = Math.ceil(this.width / 16) * Math.ceil(this.height / 16);
    try {
      this.releases.push(solver.retain());
      this.releases.push(guide.attachView());
      this.arguments = this.allocate(
        ABI.workArgumentsBytes,
        GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_SRC,
      );
      this.frame = this.allocate(ABI.frameBytes, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      this.probes = [
        this.allocate(this.probeCount * ABI.probeBytes),
        this.allocate(this.probeCount * ABI.probeBytes),
      ];
      this.probeIdentities = this.allocate(this.probeCount * ABI.probeIdentityBytes);
      this.traced = this.allocate(settings.batchProbes * 36 * ABI.rayBytes);
      this.rayInput = this.allocate(settings.batchProbes * 36 * 80);
      this.samples = this.allocate(settings.batchProbes * 36 * 16);
      this.receiverQueue = this.allocate(ABI.receiverHeaderBytes + Math.min(settings.batchProbes, this.width * this.height) * 4);
      this.receiverTiles = this.allocate(this.receiverTileCount * ABI.receiverTileBytes);
      this.receiverCursor = this.allocate(ABI.receiverCursorBytes);
      this.outgoing = [
        this.allocate(this.width * this.height * 16),
        this.allocate(this.width * this.height * 16),
      ];
      const texture = (
        label: string,
        width: number,
        height: number,
        format: GPUTextureFormat,
        mips = 1,
      ): GPUTexture => {
        let bytes = 0;
        for (let mip = 0; mip < mips; mip++) {
          bytes += Math.max(1, width >> mip) * Math.max(1, height >> mip) * (format === "r32float" ? 4 : 8);
        }
        const result = this.device.createTexture({
          label,
          size: [width, height],
          format,
          mipLevelCount: mips,
          usage:
            GPUTextureUsage.STORAGE_BINDING |
            GPUTextureUsage.TEXTURE_BINDING |
            GPUTextureUsage.COPY_SRC |
            GPUTextureUsage.COPY_DST,
        });
        this.textures.push(result);
        this.externalBytes += bytes;
        const handle = accounting?.created({ kind: "texture", owner: "GI V3/M5 View", bytes }, result);
        this.releases.push(() => {
          result.destroy();
          if (handle) {
            accounting!.destroyed(handle);
          }
        });
        return result;
      };
      this.diffuse = [
        texture("GI V3/M5 D previous", this.width, this.height, "rgba16float"),
        texture("GI V3/M5 D candidate", this.width, this.height, "rgba16float"),
      ];
      this.rawDiffuse = texture("GI V3/M5 reconstructed D", this.width, this.height, "rgba16float");
      const potWidth = 2 ** Math.ceil(Math.log2(this.width)),
        potHeight = 2 ** Math.ceil(Math.log2(this.height));
      this.nearest = texture(
        "GI V3/M5 exact nearest padded pyramid",
        potWidth,
        potHeight,
        "r32float",
        Math.floor(Math.log2(Math.max(potWidth, potHeight))) + 1,
      );
    } catch (error) {
      this.destroy();
      throw error;
    }
  }
  static async create(input: {
    guide: GiScreenGuide;
    solver: GiRadianceSolver;
    depth: GPUTexture;
    settings: GiViewSettings;
    accounting?: ResourceAccounting;
  }): Promise<GiView> {
    const { guide, solver, settings } = input;
    const pixels = guide.width * guide.height;
    const probes = Math.ceil(guide.width / 16) * Math.ceil(guide.height / 16);
    const potWidth = 2 ** Math.ceil(Math.log2(guide.width)),
      potHeight = 2 ** Math.ceil(Math.log2(guide.height));
    let pyramidTexels = 0;
    for (let w = potWidth, h = potHeight; ; w = Math.max(1, w >> 1), h = Math.max(1, h >> 1)) {
      pyramidTexels += w * h;
      if (w === 1 && h === 1) {
        break;
      }
    }
    const auxiliary = solver.query.windows.reduce(
      (sum, entry) => sum + entry.store.hybridBindingCount * 224,
      0,
    );
    const bytes =
      pixels * (16 * 2 + 24) +
      Math.min(settings.batchProbes, pixels) * 4 +
      Math.ceil(guide.width / 8) * Math.ceil(guide.height / 8) * ABI.receiverTileBytes + ABI.receiverCursorBytes +
      probes * (176 * 2 + 64) +
      settings.batchProbes * 36 * 128 +
      pyramidTexels * 4 +
      ABI.frameBytes + ABI.receiverHeaderBytes + ABI.workArgumentsBytes + GI_QUERY_ABI.batchFixedBytes +
      giQueryRoundStorage(settings.queryRounds, guide.device.limits.minUniformBufferOffsetAlignment).bytes +
      settings.batchProbes * 36 * 144 +
      auxiliary;
    if (
      input.depth.width !== guide.width ||
      input.depth.height !== guide.height ||
      input.depth.format !== "depth32float" ||
      guide.device !== solver.device ||
      settings.batchProbes * 36 > guide.device.limits.maxComputeWorkgroupsPerDimension * 64 ||
      settings.batchProbes * 36 * 128 > guide.device.limits.maxStorageBufferBindingSize ||
      !Number.isSafeInteger(bytes) ||
      !guide.valid ||
      !solver.valid ||
      ![settings.maximumBytes, settings.batchProbes, settings.querySteps, settings.queryRounds].every(
        (v) => Number.isSafeInteger(v) && v > 0,
      ) ||
      bytes > settings.maximumBytes ||
      potWidth > guide.device.limits.maxTextureDimension2D ||
      potHeight > guide.device.limits.maxTextureDimension2D ||
      pixels * 64 > guide.device.limits.maxStorageBufferBindingSize
    ) {
      throw new RangeError("GI View complete probe/history/receiver capacity rejected before allocation");
    }
    const result = new GiView(guide, solver, input.depth, Object.freeze({ ...settings }), input.accounting);
    try {
      await result.prepare(input.accounting);
      if (!result.valid) {
        throw new Error("GI View lost while preparing");
      }
      return result;
    } catch (error) {
      await result.retire();
      throw error;
    }
  }
  private async prepare(accounting?: ResourceAccounting): Promise<void> {
    const { device, solver } = this;
    this.batch = await solver.query.prepareBatch(
      this.rayInput,
      {
        rayCount: this.settings.batchProbes * 36,
        queueCapacity: this.settings.batchProbes * 36,
        stepsPerRound: this.settings.querySteps,
        rounds: this.settings.queryRounds,
        epoch: { ...solver.epoch, camera: 1 },
        maximumBytes: this.settings.maximumBytes,
      },
      accounting,
    );
    const all: GPUBindGroupLayoutEntry[] = [
      uniform(0),
      ...Array.from({ length: 12 }, (_, i) => storage(i + 1, [5, 7, 9, 11, 12].includes(i + 1))),
      sampled(13),
      output(14, "rgba16float"),
      storage(15),
      sampled(16),
      storage(17),
      storage(18),
      storage(19, true),
      sampled(20),
      storage(21, true),
      storage(22, true),
      storage(23, true),
    ];
    const uses: Record<string, number[]> = {
      work_arguments: [0, 12, 21],
      receiver_arguments: [0, 12, 21, 22, 23],
      select_receivers: [0, 12, 22, 23],
      generate: [0, 1, 2, 3, 4, 5, 7, 12, 15, 16, 17, 18, 19],
      misses: [0, 6, 7, 17, 19],
      world_hits: [0, 6, 7, 17],
      screen_history: [0, 6, 7, 19],
      project: [0, 1, 2, 7, 9, 11, 12, 14],
      spatial_filter: [0, 1, 8, 9, 10],
      reconstruct: [0, 1, 2, 8, 10, 12, 14, 22],
      temporal: [0, 1, 2, 3, 4, 13, 14, 17, 20],
    };
    const physical = solver.lighting.physical;
    const environmentLayout: GPUBindGroupLayoutEntry[] = [
      sampled(2),
      ...(physical
        ? [
            uniform(3),
            ...[4, 5, 6].map((binding) => ({
              binding,
              visibility: GPUShaderStage.COMPUTE,
              texture: {
                sampleType: "float" as const,
                viewDimension: binding === 4 ? ("2d" as const) : ("3d" as const),
              },
            })),
            { binding: 7, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" as const } },
          ]
        : []),
      ...(physical?.clouds ? cloudLayoutEntries(8, GPUShaderStage.COMPUTE) : []),
    ];
    const captured = solver.environmentCapture;
    const environmentEntries: GPUBindGroupEntry[] = [
      { binding: 2, resource: solver.lighting.environment },
      ...(physical
        ? [
            { binding: 3, resource: { buffer: captured.parameters! } },
            { binding: 4, resource: physical.luts.views.transmittance },
            { binding: 5, resource: physical.luts.views.scattering },
            { binding: 6, resource: physical.luts.views.higherOrderScattering },
            { binding: 7, resource: physical.luts.sampler },
          ]
        : []),
      ...(physical?.clouds ? cloudEntries({ ...physical.clouds, parameters: captured.clouds! }, 8) : []),
    ];
    const code = giScreenWgsl(!!physical, !!physical?.clouds);
    const hitLayout = [uniform(0), storage(1), storage(2), sampled(6)];
    for (const name of Object.keys(uses)) {
      const entries = all.filter((e) => uses[name]!.includes(e.binding));
      const second = name === "world_hits" ? hitLayout.filter((e) => e.binding !== 6) : [];
      validateWorldRayBindings(device.limits, [
        { entries },
        { entries: second },
        { entries: name === "misses" ? environmentLayout : [] },
      ]);
      const pipeline = await geometryQueryPipelines(device).prepare({
        label: `GI V3/M5 ${name}`,
        layout: {
          bindGroupLayouts: [
            { entries },
            { entries: second },
            { entries: name === "misses" ? environmentLayout : [] },
          ],
        },
        compute: { module: { label: "GI V3/M5 probe", code }, entryPoint: name },
      });
      this.pipelines.set(name, pipeline);
      const variants: GPUBindGroup[][] = [];
      for (let worldParity = 0; worldParity < 2; worldParity++) {
        for (let parity = 0; parity < 2; parity++) {
          for (let filter = 0; filter < 2; filter++) {
            for (let mode = 0; mode < 2; mode++) {
              const resources: (GPUBuffer | GPUTextureView)[] = [
                this.frame,
                this.guide.guides[1 - parity]!,
                this.guide.identities[1 - parity]!,
                this.guide.guides[parity]!,
                this.guide.identities[parity]!,
                this.rayInput,
                this.batch.states,
                this.traced,
                this.probes[filter]!,
                this.probes[1 - filter]!,
                this.probeIdentities,
                this.probeIdentities,
                this.receiverQueue,
                this.diffuse[parity]!.createView(),
                (name === "temporal" ? this.diffuse[1 - parity]! : this.rawDiffuse).createView(),
                this.outgoing[parity]!,
                this.nearest.createView(),
                solver.publications[worldParity]!,
                solver.query.sceneBounds,
                this.samples,
                this.rawDiffuse.createView(),
                this.arguments,
                this.receiverTiles,
                this.receiverCursor,
              ];
              const first = device.createBindGroup({
                label: `GI V3/M5 ${name}`,
                layout: pipeline.getBindGroupLayout(0),
                entries: entries.map((e) => ({
                  binding: e.binding,
                  resource: e.buffer
                    ? { buffer: resources[e.binding] as GPUBuffer }
                    : (resources[e.binding] as GPUTextureView),
                })),
              });
              if (name === "world_hits") {
                for (const domain of solver.domains) {
                  variants.push([
                    first,
                    device.createBindGroup({
                      label: "GI V3/M5 hit radiance",
                      layout: pipeline.getBindGroupLayout(1),
                      entries: [
                        { binding: 0, resource: { buffer: domain.address } },
                        { binding: 1, resource: { buffer: domain.values[worldParity]! } },
                        { binding: 2, resource: { buffer: solver.query.windows[domain.window]!.store.data } },
                      ],
                    }),
                  ]);
                }
              } else {
                variants.push([
                  first,
                  device.createBindGroup({
                    label: "GI V3/M5 empty domain",
                    layout: pipeline.getBindGroupLayout(1),
                    entries: [],
                  }),
                ]);
              }
            }
          }
        }
      }
      const environmentGroup = device.createBindGroup({
        label: "GI V3/M5 captured sky",
        layout: pipeline.getBindGroupLayout(2),
        entries: name === "misses" ? environmentEntries : [],
      });
      for (const variant of variants) {
        variant.push(environmentGroup);
      }
      this.groups.set(name, variants);
    }
    for (const name of ["initial", "reduce"]) {
      const entries =
        name === "initial" ? [sampled(0, true), output(1, "r32float")] : [output(1, "r32float"), sampled(2)];
      const pipeline = await geometryQueryPipelines(device).prepare({
        label: `GI V3/M5 nearest ${name}`,
        layout: { bindGroupLayouts: [{ entries }] },
        compute: { module: { code: GI_SCREEN_DEPTH_WGSL }, entryPoint: name },
      });
      this.pipelines.set(name, pipeline);
      const begin = name === "initial" ? 0 : 1,
        end = name === "initial" ? 1 : this.nearest.mipLevelCount;
      for (let mip = begin; mip < end; mip++) {
        this.depthGroups = [
          ...this.depthGroups,
          device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
              { binding: 1, resource: this.nearest.createView({ baseMipLevel: mip, mipLevelCount: 1 }) },
              name === "initial"
                ? { binding: 0, resource: this.depth.createView() }
                : {
                    binding: 2,
                    resource: this.nearest.createView({ baseMipLevel: mip - 1, mipLevelCount: 1 }),
                  },
            ],
          }),
        ];
      }
    }
  }
  encode(
    command: GPUCommandContext,
    input: GiViewFrame,
    timing?: { readonly querySet: GPUQuerySet; readonly first: number },
  ): GPUTexture {
    if (this.pending === command) {
      return this.output;
    }
    if (this.pending || this.stopping || !this.valid) {
      throw new Error("GI View requires one live frame transaction");
    }
    if (
      !Number.isInteger(input.cameraEpoch) ||
      input.cameraEpoch < 1 ||
      input.cameraEpoch >= 0xffffffff ||
      this.serial >= 0xfffffffe ||
      !Number.isFinite(input.near) ||
      input.near <= 0 ||
      !Number.isFinite(input.seconds) ||
      input.seconds <= 0 ||
      [
        input.camera.view,
        input.camera.projection,
        input.camera.inverseViewProjection,
        input.viewProjection,
      ].some(
        (matrix) => matrix.length !== 16 || !Array.from(matrix).every((v) => Number.isFinite(Math.fround(v))),
      )
    ) {
      throw new RangeError("GI View requires finite captured camera and frame epochs");
    }
    if (
      timing &&
      (!this.device.features.has("timestamp-query") ||
        !Number.isInteger(timing.first) ||
        timing.first < 0 ||
        timing.first + 1 >= timing.querySet.count)
    ) {
      throw new RangeError("GI View timing requires a negotiated disjoint pair");
    }
    const world = this.solver.acquirePublished(command);
    if (world.parity !== this.solver.publishedParity) {
      throw new Error("GI View radiance capture changed");
    }
    this.observe(command);
    this.pending = command;
    command.observeSubmission({
      submitted: () => {},
      aborted: () => {
        this.pending = null;
      },
      failed: () => {
        this.pending = null;
        this.poisoned = true;
      },
    });
    const history = this.previous !== null && !input.reset && this.previous.cameraEpoch === input.cameraEpoch;
    if (timing) {
      command.gpu_encoder
        .beginComputePass({
          label: "GI V3/M5 View begin",
          timestampWrites: { querySet: timing.querySet, beginningOfPassWriteIndex: timing.first },
        })
        .end();
    }
    this.guide.encode(command, this.parity === 0 ? 1 : 0, input.camera, history ? this.previous!.camera : undefined);
    command.clearBuffer(this.outgoingCandidate);
    command.clearBuffer(this.receiverQueue, 0, ABI.receiverHeaderBytes);
    if (!history) {
      command.clearBuffer(this.receiverCursor);
    }
    for (let mip = 0; mip < this.nearest.mipLevelCount; mip++) {
      const pass = command.gpu_encoder.beginComputePass({ label: "GI V3/M5 nearest pyramid" });
      pass.setPipeline(this.pipelines.get(mip === 0 ? "initial" : "reduce")!);
      pass.setBindGroup(0, this.depthGroups[mip]!);
      pass.dispatchWorkgroups(
        Math.ceil(Math.max(1, this.nearest.width >> mip) / 8),
        Math.ceil(Math.max(1, this.nearest.height >> mip) / 8),
      );
      pass.end();
    }
    const upload = (begin: number, count: number, mode: number, filter = 1) => {
      const bytes = new ArrayBuffer(ABI.frameBytes),
        u = new Uint32Array(bytes),
        f = new Float32Array(bytes);
      u.set([
        this.width,
        this.height,
        Math.ceil(this.width / 16),
        Math.ceil(this.height / 16),
        begin,
        count,
        mode,
        this.serial,
      ]);
      u.set(
        [
          this.solver.query.source.generation,
          this.solver.query.source.materialRevision,
          world.epoch.light,
          world.epoch.environment,
        ],
        8,
      );
      f.set([input.near, world.scale, Number(history), input.seconds], 12);
      f.set([...input.camera.position, 0], 16);
      f.set(Array.from(input.viewProjection), 20);
      f.set(Array.from(this.previous?.viewProjection ?? input.viewProjection), 36);
      f.set(Array.from(input.camera.inverseViewProjection), 52);
      f.set(Array.from(this.previous?.camera.view ?? input.camera.view), 68);
      u.set([filter, input.cameraEpoch, 0, 0], 84);
      command.uploadRegions([
        { destination: this.frame, destinationOffset: 0, bytes: new Uint8Array(bytes) },
      ]);
    };
    const run = (name: string, filter = 0, mode = 0, domain?: number) => {
      const pass = command.gpu_encoder.beginComputePass({ label: `GI V3/M5 ${name}` });
      pass.setPipeline(this.pipelines.get(name)!);
      let at = world.parity * 8 + this.parity * 4 + filter * 2 + mode;
      if (name === "world_hits") {
        at = at * this.solver.domains.length + (domain ?? 0);
      }
      this.groups.get(name)![at]!.forEach((group, i) => pass.setBindGroup(i, group));
      if (name === "spatial_filter") {
        pass.dispatchWorkgroups(
          Math.ceil(Math.ceil(this.width / 16) / 8),
          Math.ceil(Math.ceil(this.height / 16) / 8),
        );
      } else if (name === "reconstruct" || name === "temporal") {
        pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8));
      } else if (name === "work_arguments" || name === "receiver_arguments") {
        pass.dispatchWorkgroups(1);
      } else {
        pass.dispatchWorkgroupsIndirect(this.arguments,
          name === "project" || name === "select_receivers" ? ABI.projectDispatchOffset : ABI.rayDispatchOffset);
      }
      pass.end();
    };
    const cohort = (mode: number) => {
        run(mode === 0 ? "work_arguments" : "receiver_arguments", 0, mode);
        if (mode !== 0) {
          run("select_receivers", 0, mode);
        }
        run("generate", 0, mode);
        this.batch.encodeScreen(command, input.cameraEpoch, {
          count: this.arguments,
          indirect: this.arguments,
          rayOffset: ABI.rayDispatchOffset,
        });
        run("misses", 0, mode);
        for (let domain = 0; domain < this.solver.domains.length; domain++) {
          run("world_hits", 0, mode, domain);
        }
        run("screen_history", 0, mode);
        run("project", 1, mode);
    };
    for (let begin = 0; begin < this.probeCount; begin += this.settings.batchProbes) {
      upload(begin, Math.min(this.settings.batchProbes, this.probeCount - begin), 0);
      cohort(0);
    }
    upload(0, this.settings.batchProbes, 0, 1);
    run("spatial_filter", 0);
    upload(0, this.settings.batchProbes, 0, 2);
    run("spatial_filter", 1);
    run("reconstruct", 0);
    upload(0, Math.min(this.settings.batchProbes, this.width * this.height), 1);
    cohort(1);
    upload(0, this.settings.batchProbes, 0);
    run("temporal");
    if (timing) {
      command.gpu_encoder
        .beginComputePass({
          label: "GI V3/M5 View end",
          timestampWrites: { querySet: timing.querySet, endOfPassWriteIndex: timing.first + 1 },
        })
        .end();
    }
    command.observeSubmission({
      submitted: () => {
        this.parity = (1 - this.parity) as 0 | 1;
        this.serial++;
        this.previous = {
          ...input,
          camera: {
            ...input.camera,
            view: Float32Array.from(input.camera.view),
            projection: Float32Array.from(input.camera.projection),
            inverseViewProjection: Float32Array.from(input.camera.inverseViewProjection),
            position: [...input.camera.position],
          },
          viewProjection: Float32Array.from(input.viewProjection),
        };
        this.pending = null;
      },
      aborted: () => {
        this.pending = null;
      },
      failed: () => {
        this.pending = null;
        this.poisoned = true;
      },
    });
    return this.output;
  }
  addToGraph(
    graph: FrameGraph,
    command: GPUCommandContext,
    input: GiViewFrame,
    dependencies: {
      readonly visibility: ResourceId;
      readonly depth: ResourceId;
      readonly transforms: ResourceId;
      readonly world: readonly ResourceId[];
    },
  ): { readonly diffuse: ResourceId; readonly outgoing: ResourceId } {
    const pass = graph.add("GI V3/View guide, nearest, probe and history", {}, () => {
      this.encode(command, input);
    });
    for (const resource of [
      dependencies.visibility,
      dependencies.depth,
      dependencies.transforms,
      ...dependencies.world,
    ]) {
      pass.read(resource);
    }
    const imported = (name: string, resource: unknown) =>
      graph.import_resource(`GI V3/${name}`, { kind: "imported", domain: "internal-full" }, resource);
    for (const resource of [
      this.guide.guides[this.parity],
      this.guide.identities[this.parity],
      this.diffuse[this.parity],
      this.outgoing[this.parity],
    ]) {
      pass.read(imported("previous submitted history", resource));
    }
    for (const resource of [
      this.guide.guides[1 - this.parity],
      this.guide.identities[1 - this.parity],
      this.nearest,
      ...this.probes,
      this.receiverQueue,
      this.rawDiffuse,
    ]) {
      pass.write(imported("View candidate product", resource));
    }
    const diffuse = pass.write(imported("indirect diffuse", this.diffuse[1 - this.parity]));
    // Initialized here, then written by NativeSurface after its D read. Returned
    // version is the ordering dependency for that single existing material pass.
    const outgoing = pass.write(imported("next diffuse outgoing", this.outgoing[1 - this.parity]));
    pass.make_side_effect();
    return { diffuse, outgoing };
  }
  override retire(): Promise<void> {
    if (!this.retirement) {
      this.stopping = true;
      if (this.pending && !this.pending.closed) {
        this.pending.abort(new Error("GI View retired"));
      }
      this.retirement = Promise.resolve(this.batch?.retire()).then(() => super.retire());
    }
    return this.retirement;
  }
}
