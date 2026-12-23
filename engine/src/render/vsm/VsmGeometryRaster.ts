import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type {
  CachedComputePipelineDescriptor,
  CachedRenderPipelineDescriptor
} from "../../gpu/GPUDescriptorCaches.js";
import type { GpuNativeMaterialPublication } from "../../gpu/GpuNativeMaterialPublication.js";
import type { NativeSurfaceGeometry } from "../surface/NativeSurface.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import {
  VSM_BORDER,
  VSM_PAGE_SIZE,
  VSM_PROJECTION_CONSTANT_BYTES
} from "../../gpu/GpuVsmProjectionAbi.js";
import {
  planVsmCompactGeometryChunks,
  planVsmSwRasterCapacity,
  VSM_ATTRIBUTE_OPAQUE_SW_BIT,
  type VsmSwRasterPlan
} from "../../gpu/GpuVsmGeometryAbi.js";
import { vsmSourcePrepareWgsl, vsmTriangleStreamWgsl } from "../../shaders/vsm/vsm_geometry.js";
import { worldHotInstanceGeneration } from "../../gpu/GpuFrameInstanceAbi.js";
import { activeGeometryBankCount } from "../../gpu/GeometryProductBytePool.js";
import { VSM_ATLAS_SW_FLUSH_WGSL } from "../../shaders/vsm/vsm_atlas_raster.js";
import {
  vsmCoverageAttributes,
  vsmAttributeLayout,
  vsmPreparedRasterShader
} from "../../shaders/vsm/vsm_prepared_raster.js";
import { foliageWindConsumerLayoutEntries } from "../../shaders/foliage/foliage_wind.js";
import { resolveVsmEffectivePageBudget } from "../../shaders/vsm/vsm_foliage_wpo.js";
import type { ResourceHandle } from "../../gpu/ResourceAccounting.js";

export type VsmGeometryRasterMode = "unified" | "unified-wind" | "separated";

const storage = (binding: number, type: GPUBufferBindingType): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  buffer: { type }
});
const uniform = (binding: number, size: number): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  buffer: { type: "uniform", minBindingSize: size }
});

export function vsmGeometryProfile(
  publication: GpuNativeMaterialPublication,
  clipDistances: boolean,
  pageWords: number,
  mode: VsmGeometryRasterMode = "unified",
  bankCount = 4
) {
  const coverageFlags = publication.rasterClasses.map((route) =>
    vsmCoverageAttributes(route.program, route.hashed)
  );
  const flags = publication.rasterClasses.map(
    (route, index) =>
      (coverageFlags[index]! | (route.program === null ? VSM_ATTRIBUTE_OPAQUE_SW_BIT : 0)) >>> 0
  );
  const attributes = vsmAttributeLayout(coverageFlags.reduce((all, mask) => all | mask, 0));
  const streamWind = mode !== "unified";
  const sourceBankBindings = Array.from({ length: bankCount }, (_, i) => 9 + i);
  const streamBankBindings = Array.from({ length: bankCount }, (_, i) => 11 + i);
  const sourceLayouts = [
    {
      entries: [
        uniform(0, 64),
        ...[1, 2, 3, ...sourceBankBindings].map((binding) => storage(binding, "read-only-storage")),
        storage(13, "storage"),
        storage(14, "read-only-storage"),
        storage(15, "storage"),
        uniform(16, VSM_PROJECTION_CONSTANT_BYTES)
      ]
    },
    {
      entries: [
        storage(0, "read-only-storage"),
        storage(1, "read-only-storage"),
        storage(2, "read-only-storage"),
        storage(3, "storage")
      ]
    }
  ];
  const streamLayouts = [
    {
      entries: [
        uniform(0, 64),
        uniform(1, VSM_PROJECTION_CONSTANT_BYTES),
        ...[2, 4, 9, 10, ...streamBankBindings].map((binding) => storage(binding, "read-only-storage")),
        ...[3, 5, 6, 7, 8].map((binding) => storage(binding, "storage"))
      ]
    },
    { entries: [storage(0, "storage")] }
  ];
  // Lean Group 0 for emit_triangles (omits unused bindings 2 & 8 so adding sw_omm_buf stays at 14 <= 15 storage bindings).
  const emitGroup0Layout = {
    entries: [
      uniform(0, 64),
      uniform(1, VSM_PROJECTION_CONSTANT_BYTES),
      ...[4, 9, 10, ...streamBankBindings].map((binding) => storage(binding, "read-only-storage")),
      ...[3, 5, 6, 7].map((binding) => storage(binding, "storage"))
    ]
  };
  const swStorageEntry = storage(5, "storage");
  const swOmmEntry = storage(7, "read-only-storage");
  const emitGroup1Entries = streamWind
    ? [
        ...foliageWindConsumerLayoutEntries(2, 3, 4, GPUShaderStage.COMPUTE),
        swStorageEntry,
        storage(6, "read-only-storage"),
        swOmmEntry
      ]
    : [swStorageEntry, swOmmEntry];
  const clearSwGroup1Entries = [swStorageEntry];
  const sourceCode = vsmSourcePrepareWgsl(attributes, pageWords, bankCount);
  const streamCode = vsmTriangleStreamWgsl(
    attributes.vectors,
    pageWords,
    clipDistances,
    streamWind,
    bankCount
  );
  const compute = (entryPoint: string): CachedComputePipelineDescriptor => ({
    label: `VSM geometry/${entryPoint}${streamWind ? "/wind" : ""}`,
    layout: {
      bindGroupLayouts:
        entryPoint === "prepare_source"
          ? sourceLayouts
          : [
              entryPoint === "emit_triangles" ? emitGroup0Layout : streamLayouts[0]!,
              entryPoint === "emit_triangles"
                ? { entries: emitGroup1Entries }
                : entryPoint === "clear_sw_depth"
                  ? { entries: clearSwGroup1Entries }
                  : entryPoint === "build_bins" || entryPoint === "prefix_bins"
                    ? { entries: [storage(1, "storage")] }
                    : { entries: [...streamLayouts[1]!.entries, storage(1, "storage")] }
            ]
    },
    compute: { module: { code: entryPoint === "prepare_source" ? sourceCode : streamCode }, entryPoint }
  });
  const swFlushLayout = {
    entries: [
      {
        binding: 0,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { type: "uniform" as const, minBindingSize: VSM_PROJECTION_CONSTANT_BYTES }
      },
      {
        binding: 1,
        visibility: GPUShaderStage.VERTEX,
        buffer: { type: "read-only-storage" as const }
      },
      {
        binding: 2,
        visibility: GPUShaderStage.FRAGMENT,
        buffer: { type: "read-only-storage" as const }
      },
      {
        binding: 3,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: { type: "uniform" as const, minBindingSize: 16 }
      },
      {
        binding: 4,
        visibility: GPUShaderStage.VERTEX,
        buffer: { type: "read-only-storage" as const }
      }
    ]
  };
  const swFlush = (depthCompare: "always" | "greater"): CachedRenderPipelineDescriptor => ({
    label: `VSM/sw-depth-flush/${depthCompare}`,
    layout: { bindGroupLayouts: [swFlushLayout] },
    vertex: { module: { code: VSM_ATLAS_SW_FLUSH_WGSL }, entryPoint: "flush_sw_page" },
    fragment: { module: { code: VSM_ATLAS_SW_FLUSH_WGSL }, entryPoint: "flush_sw_depth", targets: [] },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare }
  });
  const buildRaster = (windEnabled: boolean) =>
    publication.rasterClasses.flatMap((route) => {
      const shader = vsmPreparedRasterShader(
        route.program,
        route.layoutEntries,
        attributes,
        pageWords,
        clipDistances,
        route.hashed,
        windEnabled,
        bankCount
      );
      return (["back", "none"] as const).map(
        (cullMode): CachedRenderPipelineDescriptor => ({
          label: `VSM/prepared triangle-page raster${windEnabled ? "/wind" : ""}`,
          layout: { bindGroupLayouts: shader.groups.map((entries) => ({ entries })) },
          vertex: { module: { code: shader.source }, entryPoint: shader.vertexEntryPoint },
          ...(route.program
            ? {
                fragment: {
                  module: { code: shader.source },
                  entryPoint: shader.fragmentEntryPoint,
                  targets: []
                }
              }
            : {}),
          primitive: { topology: "triangle-list", frontFace: "ccw", cullMode },
          depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "greater" }
        })
      );
    });
  const raster =
    mode === "separated"
      ? [...buildRaster(false), ...buildRaster(true)]
      : buildRaster(mode === "unified-wind");
  return { flags, attributes, compute, swFlush, raster };
}

export async function prepareVsmGeometryProfile(
  graphics: GraphicsContext,
  publication: GpuNativeMaterialPublication,
  pageCapacity = 64,
  includeWindModes = false,
  residentSlots = pageCapacity,
  activeMode?: VsmGeometryRasterMode,
  bankCount = activeGeometryBankCount(graphics.device)
): Promise<void> {
  const clipDistances = graphics.device.features.has("clip-distances");
  const jobs: Promise<unknown>[] = [];
  const enqueue = (mode: VsmGeometryRasterMode, cap: number) => {
    const profile = vsmGeometryProfile(
      publication,
      clipDistances,
      Math.ceil(cap / 32),
      mode,
      bankCount
    );
    jobs.push(
      ...[
        "prepare_source",
        "begin_frame",
        "clear_sw_depth",
        "emit_triangles",
        "prefix_bins",
        "build_bins"
      ].map((entry) => graphics.compute_pipelines.prepare(profile.compute(entry))),
      graphics.render_pipelines.prepare(profile.swFlush("always")),
      graphics.render_pipelines.prepare(profile.swFlush("greater")),
      ...profile.raster.map((descriptor) => graphics.render_pipelines.prepare(descriptor))
    );
  };
  if (activeMode !== undefined) {
    const cap =
      activeMode === "separated"
        ? resolveVsmEffectivePageBudget(Math.max(residentSlots, pageCapacity), pageCapacity, true)
        : pageCapacity;
    enqueue(activeMode, cap);
  } else {
    enqueue("unified", pageCapacity);
    if (includeWindModes) {
      enqueue("unified-wind", pageCapacity);
      enqueue("separated", resolveVsmEffectivePageBudget(Math.max(residentSlots, pageCapacity), pageCapacity, true));
    }
  }
  await Promise.all(jobs);
}

interface SharedVsmScratch {
  readonly key: string;
  readonly buffers: GPUBuffer[];
  readonly handles: ResourceHandle[];
  references: number;
  bytes: number;
}

/** One bounded scratch set reused by source chunks, all pages and native bins.
 * Clear once -> every source chunk -> commit once, in the ordinary encoder.
 * The capacity-derived empty indirect/encoding tax is explicit, never hidden by
 * a readback or a partially published page. */
export class VsmGeometryRaster {
  private readonly buffers: GPUBuffer[] = [];
  private readonly handles: ResourceHandle[] = [];
  private readonly rasterBundles: readonly (readonly GPURenderBundle[])[];
  private readonly staticRasterBundles: readonly (readonly GPURenderBundle[])[] | null;
  private readonly dynamicRasterBundles: readonly (readonly GPURenderBundle[])[] | null;
  private readonly mode: VsmGeometryRasterMode;
  private readonly compute: ReadonlyMap<string, GPUComputePipeline>;
  private readonly swFlushAlwaysPipeline: GPURenderPipeline | null;
  private readonly swFlushGreaterPipeline: GPURenderPipeline | null;
  private readonly swFlushAlwaysGroup: GPUBindGroup | null;
  private readonly swFlushGreaterGroup: GPUBindGroup | null;
  private readonly swFlushDynAlwaysGroup: GPUBindGroup | null;
  private readonly swFlushDynGreaterGroup: GPUBindGroup | null;
  private readonly swClearGroup: GPUBindGroup;
  private readonly sourceGroups: readonly GPUBindGroup[];
  private readonly streamGroups: readonly GPUBindGroup[];
  private readonly emitStreamGroups: readonly GPUBindGroup[];
  private readonly sourceAttributes: GPUBindGroup;
  private readonly dispatchGroup: GPUBindGroup;
  private readonly binGroup: GPUBindGroup;
  private readonly passiveGroup: GPUBindGroup;
  private readonly coverageView: GPUBuffer;
  readonly swDepth: GPUBuffer;
  readonly swPlan: VsmSwRasterPlan;
  readonly indirect: GPUBuffer;
  readonly draws: GPUBuffer;
  readonly plan: ReturnType<typeof planVsmCompactGeometryChunks>;
  readonly allocatedBytes: number;
  private destroyed = false;
  private scratch: SharedVsmScratch | undefined;

  constructor(
    private readonly graphics: GraphicsContext,
    readonly input: Readonly<{
      geometry: NativeSurfaceGeometry;
      publication: GpuNativeMaterialPublication;
      constants: GPUBuffer;
      allocation: GPUBuffer;
      bounds: GPUBuffer;
      status: GPUBuffer;
      workCapacity: number;
      pageCapacity: number;
      maxBytes: number;
      mode?: VsmGeometryRasterMode;
      swOmmBuffer?: GPUBuffer;
    }>,
    reuse?: VsmGeometryRaster
  ) {
    const device = graphics.device;
    const mode: VsmGeometryRasterMode = input.mode ?? "unified";
    this.mode = mode;
    const profile = vsmGeometryProfile(
      input.publication,
      device.features.has("clip-distances"),
      Math.ceil(input.pageCapacity / 32),
      mode,
      input.geometry.banks.length
    );
    const baseBins = input.publication.rasterClasses.length * 2;
    const bins = mode === "separated" ? baseBins * 2 : baseBins;
    const alignment = device.limits.minUniformBufferOffsetAlignment;
    const maxGrid = device.limits.maxComputeWorkgroupsPerDimension;
    const gridStride = Math.min(maxGrid, 4096);
    const statesBytes = Math.ceil((bins * 5) / 4) * 16 + 16;
    const baseFixedBytes =
      statesBytes +
      Math.max(16, profile.flags.length * 4) +
      80 +
      profile.raster.reduce(
        (bytes, _route, bin) =>
          bytes +
          16 +
          (input.publication.rasterClasses[Math.floor((bin % baseBins) / 2)]!.program
            ? Math.max(16, input.publication.rasterClasses[Math.floor((bin % baseBins) / 2)]!.frameInputs.byteLength)
            : 0),
        0
      );
    const swFlushParamsBytes = alignment * 4;
    const swMaxBudget = Math.floor(
      Math.max(0, input.maxBytes - baseFixedBytes - swFlushParamsBytes - 8192) * 0.5
    );
    const swPlan = planVsmSwRasterCapacity(
      input.pageCapacity,
      VSM_PAGE_SIZE,
      VSM_BORDER,
      mode === "separated",
      swMaxBudget,
      device.limits.maxStorageBufferBindingSize
    );
    this.swPlan = swPlan;
    const fixedBytes =
      baseFixedBytes + swPlan.bufferBytes + (swPlan.enabled ? swFlushParamsBytes : 0);
    let settingsBytes = alignment;
    let plan;
    const maxSourcesPerChunk = Math.min(input.workCapacity, 524288, gridStride * maxGrid);
    for (;;) {
      plan = planVsmCompactGeometryChunks(
        input.workCapacity,
        input.pageCapacity,
        input.maxBytes - fixedBytes - settingsBytes,
        profile.attributes.vectors,
        bins,
        maxSourcesPerChunk
      );
      const required = plan.chunkCount * (alignment + (bins + 3) * 16) + 32;
      if (required <= settingsBytes) {
        break;
      }
      settingsBytes = required;
    }
    this.plan = plan;
    if (
      Math.ceil(plan.chunkSize / gridStride) > maxGrid ||
      bins > maxGrid ||
      device.limits.maxStorageBuffersPerShaderStage < 15 ||
      [plan.sourceBytes, plan.streamBytes, plan.indexBytes, swPlan.bufferBytes].some(
        (bytes) => bytes > device.limits.maxStorageBufferBindingSize || bytes > device.limits.maxBufferSize
      ) ||
      settingsBytes > device.limits.maxBufferSize
    ) {
      throw new RangeError("VSM shared geometry exceeds negotiated source/bin/dispatch limits");
    }
    const scratchKey = `${plan.sourceBytes}/${plan.streamBytes}/${plan.indexBytes}/${bins}/${plan.chunkCount}/${swPlan.bufferBytes}`;
    const previous = reuse?.scratch;
    this.scratch =
      previous?.key === scratchKey && !reuse?.destroyed
        ? previous
        : { key: scratchKey, buffers: [], handles: [], references: 0, bytes: 0 };
    this.scratch.references++;
    let scratchIndex = 0;
    try {
      const buffer = (
        label: string,
        size: number,
        usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        data?: ArrayBufferView<ArrayBuffer>,
        shared = false
      ) => {
        const existing = shared ? this.scratch!.buffers[scratchIndex++] : undefined;
        if (existing) {
          return existing;
        }
        if (
          size > device.limits.maxBufferSize ||
          ((usage & GPUBufferUsage.STORAGE) !== 0 && size > device.limits.maxStorageBufferBindingSize)
        ) {
          throw new RangeError(`VSM ${label} exceeds device limits`);
        }
        const result = device.createBuffer({
          label: `VSM/${label}`,
          size: Math.max(16, size),
          usage,
          mappedAtCreation: data !== undefined
        });
        if (data) {
          new Uint8Array(result.getMappedRange()).set(
            new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          );
          result.unmap();
        }
        const handle = graphics.resource_accounting.created(
          {
            kind: "buffer",
            category: "transient",
            owner: "VsmGeometryRaster",
            bytes: result.size,
            label: result.label
          },
          result
        );
        if (shared) {
          this.scratch!.buffers.push(result);
          this.scratch!.handles.push(handle);
          this.scratch!.bytes += result.size;
        } else {
          this.buffers.push(result);
          this.handles.push(handle);
        }
        return result;
      };
      const prepared = buffer(
        "resident source headers",
        this.plan.sourceBytes,
        undefined,
        undefined,
        true
      );
      const records = buffer("source-page support", this.plan.streamBytes, undefined, undefined, true);
      const indices = buffer("triangle bin indices", this.plan.indexBytes, undefined, undefined, true);
      const states = buffer("triangle bin counts and prefixes", statesBytes, undefined, undefined, true);
      this.swDepth = buffer(
        "sw raster depth pages",
        swPlan.bufferBytes,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        undefined,
        true
      );
      this.indirect = buffer(
        "chunk dispatch and clear indirect",
        this.plan.chunkCount * 48 + 32,
        GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
        undefined,
        true
      );
      this.draws = buffer(
        "bin draw indirect",
        this.plan.chunkCount * bins * 16,
        GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
        undefined,
        true
      );
      const attributeFlags = buffer(
        "active coverage dependencies",
        profile.flags.length * 4,
        GPUBufferUsage.STORAGE,
        new Uint32Array(profile.flags)
      );
      this.coverageView = buffer("coverage camera", 80, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      const instanceGeneration = worldHotInstanceGeneration(input.geometry.instances);
      const chunkData = new Uint32Array((this.plan.chunkCount * alignment) / 4);
      for (let chunk = 0; chunk < this.plan.chunkCount; chunk++) {
        const word = (chunk * alignment) / 4;
        chunkData.set(
          [chunk * this.plan.chunkSize, this.plan.chunkSize, input.pageCapacity, this.plan.pageWords],
          word
        );
        chunkData.set(
          [swPlan.swPageCapacity, swPlan.pageTexels, swPlan.pitch, swPlan.layerStrideWords],
          word + 4
        );
        chunkData[word + 8] = instanceGeneration;
        chunkData.set(
          [bins, input.workCapacity, gridStride, this.plan.chunkCount],
          word + 12
        );
      }
      const chunks = buffer(
        "immutable chunk settings",
        chunkData.byteLength,
        GPUBufferUsage.UNIFORM,
        chunkData
      );
      const entries = (buffers: readonly (readonly [number, GPUBuffer])[]) =>
        buffers.map(([binding, value]) => ({ binding, resource: { buffer: value } }));
      const makeGroup = (layout: GPUBindGroupLayout, bindings: GPUBindGroupEntry[]) =>
        device.createBindGroup({ layout, entries: bindings });
      this.compute = new Map(
        [
          "prepare_source",
          "begin_frame",
          "clear_sw_depth",
          "emit_triangles",
          "prefix_bins",
          "build_bins"
        ].map((entry) => [entry, graphics.compute_pipelines.requirePrepared(profile.compute(entry))])
      );
      const sourcePipeline = this.compute.get("prepare_source")!;
      const streamPipeline = this.compute.get("begin_frame")!;
      this.sourceAttributes = makeGroup(
        sourcePipeline.getBindGroupLayout(1),
        entries([
          [0, attributeFlags],
          [1, input.bounds],
          [2, input.allocation],
          [3, records]
        ])
      );
      this.dispatchGroup = makeGroup(
        streamPipeline.getBindGroupLayout(1),
        entries([
          [0, this.indirect],
          [1, this.draws]
        ])
      );
      this.binGroup = makeGroup(
        this.compute.get("build_bins")!.getBindGroupLayout(1),
        entries([[1, this.draws]])
      );
      this.swClearGroup = makeGroup(
        this.compute.get("clear_sw_depth")!.getBindGroupLayout(1),
        entries([[5, this.swDepth]])
      );
      const windBindings = mode === "unified" ? null : graphics.globalWind.bindings;
      const swOmmBuf =
        input.swOmmBuffer ?? buffer("sw omm empty", 16, GPUBufferUsage.STORAGE, new Uint32Array([0, 0, 0, 0]));
      this.passiveGroup = makeGroup(
        this.compute.get("emit_triangles")!.getBindGroupLayout(1),
        windBindings
          ? [
              { binding: 2, resource: { buffer: windBindings.uniformBuffer } },
              { binding: 3, resource: windBindings.textureView },
              { binding: 4, resource: windBindings.sampler },
              { binding: 5, resource: { buffer: this.swDepth } },
              { binding: 6, resource: { buffer: input.geometry.sourceInstances! } },
              { binding: 7, resource: { buffer: swOmmBuf } }
            ]
          : [
              { binding: 5, resource: { buffer: this.swDepth } },
              { binding: 7, resource: { buffer: swOmmBuf } }
            ]
      );
      if (swPlan.enabled) {
        const skipDynamicOnly = mode === "separated" ? 1 : 0;
        const flushParamWords = new Uint32Array(swFlushParamsBytes / 4);
        flushParamWords.set([0, swPlan.swPageCapacity, skipDynamicOnly, 0], 0);
        flushParamWords.set([0, swPlan.swPageCapacity, skipDynamicOnly, 1], alignment / 4);
        flushParamWords.set([swPlan.layerStrideWords, swPlan.swPageCapacity, 0, 0], (alignment * 2) / 4);
        flushParamWords.set([swPlan.layerStrideWords, swPlan.swPageCapacity, 0, 1], (alignment * 3) / 4);
        const flushParamsBuffer = buffer(
          "sw flush parameters",
          flushParamWords.byteLength,
          GPUBufferUsage.UNIFORM,
          flushParamWords
        );
        const alwaysPipeline = graphics.render_pipelines.requirePrepared(profile.swFlush("always"));
        const greaterPipeline = graphics.render_pipelines.requirePrepared(profile.swFlush("greater"));
        this.swFlushAlwaysPipeline = alwaysPipeline;
        this.swFlushGreaterPipeline = greaterPipeline;
        this.swFlushAlwaysGroup = makeGroup(alwaysPipeline.getBindGroupLayout(0), [
          { binding: 0, resource: { buffer: input.constants } },
          { binding: 1, resource: { buffer: input.allocation } },
          { binding: 2, resource: { buffer: this.swDepth } },
          { binding: 3, resource: { buffer: flushParamsBuffer, offset: 0, size: 16 } },
          { binding: 4, resource: { buffer: input.status } }
        ]);
        this.swFlushGreaterGroup = makeGroup(greaterPipeline.getBindGroupLayout(0), [
          { binding: 0, resource: { buffer: input.constants } },
          { binding: 1, resource: { buffer: input.allocation } },
          { binding: 2, resource: { buffer: this.swDepth } },
          { binding: 3, resource: { buffer: flushParamsBuffer, offset: alignment, size: 16 } },
          { binding: 4, resource: { buffer: input.status } }
        ]);
        this.swFlushDynAlwaysGroup =
          mode === "separated"
            ? makeGroup(alwaysPipeline.getBindGroupLayout(0), [
                { binding: 0, resource: { buffer: input.constants } },
                { binding: 1, resource: { buffer: input.allocation } },
                { binding: 2, resource: { buffer: this.swDepth } },
                { binding: 3, resource: { buffer: flushParamsBuffer, offset: alignment * 2, size: 16 } },
                { binding: 4, resource: { buffer: input.status } }
              ])
            : null;
        this.swFlushDynGreaterGroup =
          mode === "separated"
            ? makeGroup(greaterPipeline.getBindGroupLayout(0), [
                { binding: 0, resource: { buffer: input.constants } },
                { binding: 1, resource: { buffer: input.allocation } },
                { binding: 2, resource: { buffer: this.swDepth } },
                { binding: 3, resource: { buffer: flushParamsBuffer, offset: alignment * 3, size: 16 } },
                { binding: 4, resource: { buffer: input.status } }
              ])
            : null;
      } else {
        this.swFlushAlwaysPipeline = null;
        this.swFlushGreaterPipeline = null;
        this.swFlushAlwaysGroup = null;
        this.swFlushGreaterGroup = null;
        this.swFlushDynAlwaysGroup = null;
        this.swFlushDynGreaterGroup = null;
      }
      this.sourceGroups = Array.from({ length: this.plan.chunkCount }, (_, chunk) =>
        makeGroup(sourcePipeline.getBindGroupLayout(0), [
          { binding: 0, resource: { buffer: chunks, offset: chunk * alignment, size: 64 } },
          ...entries([
            [1, input.geometry.instances],
            [2, input.geometry.completion],
            [3, input.geometry.residentClusters],
            ...input.geometry.banks.map((bank, i) => [9 + i, bank] as const),
            [13, prepared],
            [14, input.publication.rasterDirectory],
            [15, input.status],
            [16, input.constants]
          ])
        ])
      );
      this.streamGroups = Array.from({ length: this.plan.chunkCount }, (_, chunk) =>
        makeGroup(streamPipeline.getBindGroupLayout(0), [
          { binding: 0, resource: { buffer: chunks, offset: chunk * alignment, size: 64 } },
          ...entries([
            [1, input.constants],
            [2, input.geometry.completion],
            [3, prepared],
            [4, input.allocation],
            [5, input.status],
            [6, records],
            [7, states],
            [8, indices],
            [9, input.geometry.instances],
            [10, input.geometry.residentClusters],
            ...input.geometry.banks.map((bank, index) => [11 + index, bank] as const)
          ])
        ])
      );
      const emitPipeline = this.compute.get("emit_triangles")!;
      this.emitStreamGroups = Array.from({ length: this.plan.chunkCount }, (_, chunk) =>
        makeGroup(emitPipeline.getBindGroupLayout(0), [
          { binding: 0, resource: { buffer: chunks, offset: chunk * alignment, size: 64 } },
          ...entries([
            [1, input.constants],
            [3, prepared],
            [4, input.allocation],
            [5, input.status],
            [6, records],
            [7, states],
            [9, input.geometry.instances],
            [10, input.geometry.residentClusters],
            ...input.geometry.banks.map((bank, index) => [11 + index, bank] as const)
          ])
        ])
      );
      const rasterGroups = profile.raster.map((descriptor, bin) => {
        const pipeline = graphics.render_pipelines.requirePrepared(descriptor);
        const route = input.publication.rasterClasses[Math.floor((bin % baseBins) / 2)]!;
        const binWind = mode === "unified-wind" || (mode === "separated" && bin >= baseBins);
        const routeBuffer = buffer("raster bin", 16, GPUBufferUsage.UNIFORM, new Uint32Array([bin, 0, 0, 0]));
        const group0Entries: GPUBindGroupEntry[] = [
          ...entries([
            [0, prepared],
            [1, records],
            [2, indices],
            [3, states],
            [4, input.allocation],
            [5, input.constants],
            [6, routeBuffer],
            [7, input.geometry.instances],
            [8, input.geometry.residentClusters],
            ...input.geometry.banks.map((bank, index) => [9 + index, bank] as const)
          ])
        ];
        if (binWind) {
          const wind = graphics.globalWind.bindings;
          group0Entries.push(
            { binding: 13, resource: { buffer: wind.uniformBuffer } },
            { binding: 14, resource: wind.textureView },
            { binding: 15, resource: wind.sampler }
          );
        }
        if (binWind || route.hashed) {
          group0Entries.push({ binding: 16, resource: { buffer: input.geometry.sourceInstances! } });
        }
        const group0 = makeGroup(pipeline.getBindGroupLayout(0), group0Entries);
        const frameInputs = route.program
          ? buffer(
              "coverage frame inputs",
              Math.max(16, route.frameInputs.byteLength),
              GPUBufferUsage.UNIFORM,
              route.frameInputs
            )
          : null;
        const group1 = makeGroup(
          pipeline.getBindGroupLayout(1),
          frameInputs
            ? entries([
                [0, input.publication.rasterConstants],
                [1, input.publication.rasterDirectory],
                [2, frameInputs],
                [3, this.coverageView]
              ])
            : []
        );
        const group2 = makeGroup(pipeline.getBindGroupLayout(2), [...route.materialEntries]);
        return { pipeline, group0, group1, group2 };
      });
      const makeBundle = (chunk: number, firstBin: number, endBin: number, label: string): readonly GPURenderBundle[] => {
        const bundle = device.createRenderBundleEncoder({
          label,
          colorFormats: [],
          depthStencilFormat: "depth32float"
        });
        for (let bin = firstBin; bin < endBin; bin++) {
          const { pipeline, group0, group1, group2 } = rasterGroups[bin]!;
          bundle.setPipeline(pipeline);
          bundle.setBindGroup(0, group0);
          bundle.setBindGroup(1, group1);
          bundle.setBindGroup(2, group2);
          bundle.drawIndirect(this.draws, (chunk * bins + bin) * 16);
        }
        return [bundle.finish()];
      };
      if (mode === "separated") {
        this.rasterBundles = [];
        this.staticRasterBundles = Array.from({ length: this.plan.chunkCount }, (_, chunk) =>
          makeBundle(chunk, 0, baseBins, "VSM/static-layer bin commands")
        );
        this.dynamicRasterBundles = Array.from({ length: this.plan.chunkCount }, (_, chunk) =>
          makeBundle(chunk, baseBins, bins, "VSM/dynamic-wpo bin commands")
        );
      } else {
        this.rasterBundles = Array.from({ length: this.plan.chunkCount }, (_, chunk) =>
          makeBundle(chunk, 0, bins, "VSM/native bin commands")
        );
        this.staticRasterBundles = null;
        this.dynamicRasterBundles = null;
      }
      this.allocatedBytes = this.scratch.bytes + this.buffers.reduce((total, value) => total + value.size, 0);
      if (this.allocatedBytes > input.maxBytes) {
        throw new RangeError("VSM source/bin/scratch total exceeds its explicit budget");
      }
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  private encodeSwFlush(pass: GPURenderPassEncoder, always: boolean, dynamicComposite = false): void {
    const pipeline = always ? this.swFlushAlwaysPipeline : this.swFlushGreaterPipeline;
    const group = dynamicComposite
      ? always
        ? this.swFlushDynAlwaysGroup
        : this.swFlushDynGreaterGroup
      : always
        ? this.swFlushAlwaysGroup
        : this.swFlushGreaterGroup;
    if (!pipeline || !group) {
      return;
    }
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.drawIndirect(this.indirect, this.plan.chunkCount * 48);
  }

  encode(
    command: GPUCommandContext,
    camera: GPUBuffer,
    beginRaster: () => GPURenderPassEncoder,
    clear: (pass: GPURenderPassEncoder, indirect: GPUBuffer) => void,
    firstBatch = true,
    separated?: Readonly<{
      beginStaticRaster: () => GPURenderPassEncoder;
      clearStatic: (pass: GPURenderPassEncoder, indirect: GPUBuffer) => void;
      mergeStaticIntoDynamicSw: (command: GPUCommandContext) => void;
    }>,
    replaceClearWithSwFlush = false
  ): void {
    if (this.destroyed) {
      throw new Error("VSM geometry raster is destroyed");
    }
    if (this.mode === "separated" && !separated) {
      throw new Error("Separated VSM geometry raster requires static/dynamic pass hooks");
    }
    if (firstBatch) command.clearBuffer(this.input.status);
    command.copyBufferToBuffer(camera, 128, this.coverageView, 0, 64);
    command.copyBufferToBuffer(camera, 240, this.coverageView, 64, 12);
    let computePass = beginNativeComputePass(command, 205, {
      label: "VSM/source and triangle/page scheduling"
    });
    const dispatch = (entry: string, chunk: number, indirectOffset?: number) => {
      const pass = computePass;
      pass.setPipeline(this.compute.get(entry)!);
      pass.setBindGroup(
        0,
        entry === "prepare_source"
          ? this.sourceGroups[chunk]!
          : entry === "emit_triangles"
            ? this.emitStreamGroups[chunk]!
            : this.streamGroups[chunk]!
      );
      pass.setBindGroup(
        1,
        entry === "prepare_source"
          ? this.sourceAttributes
          : entry === "emit_triangles"
            ? this.passiveGroup
            : entry === "clear_sw_depth"
              ? this.swClearGroup
              : entry === "build_bins" || entry === "prefix_bins"
                ? this.binGroup
                : this.dispatchGroup
      );
      if (indirectOffset === undefined) {
        pass.dispatchWorkgroups(1);
      } else {
        pass.dispatchWorkgroupsIndirect(this.indirect, chunk * 48 + indirectOffset);
      }
    };
    dispatch("begin_frame", 0);
    if (firstBatch && this.swPlan.enabled) {
      dispatch("clear_sw_depth", 0, this.plan.chunkCount * 48 + 16);
    }
    computePass.end();
    for (let chunk = 0; chunk < this.plan.chunkCount; chunk++) {
      computePass = beginNativeComputePass(command, 206, {
        label: "VSM/prepare source and triangle-page stream"
      });
      dispatch("prepare_source", chunk, 0);
      dispatch("emit_triangles", chunk, 16);
      dispatch("prefix_bins", chunk, 32);
      dispatch("build_bins", chunk, 32);
      computePass.end();
      if (this.mode === "separated" && separated) {
        const staticPass = separated.beginStaticRaster();
        if (this.swPlan.enabled) {
          this.encodeSwFlush(staticPass, firstBatch && chunk === 0, false);
        } else if (firstBatch && chunk === 0) {
          separated.clearStatic(staticPass, this.indirect);
        }
        staticPass.executeBundles(this.staticRasterBundles![chunk]!);
        staticPass.end();
        // Single-pool VSM 2.0: read cached static slots from atlasDepth, merge dynamic SW depth,
        // then flush & rasterize dynamic WPO bundles into paired composite_slots in the SAME atlasDepth.
        if (this.swPlan.enabled) {
          separated.mergeStaticIntoDynamicSw(command);
        }
        const composedPass = beginRaster();
        if (this.swPlan.enabled) {
          this.encodeSwFlush(composedPass, firstBatch && chunk === 0, true);
        }
        composedPass.executeBundles(this.dynamicRasterBundles![chunk]!);
        composedPass.end();
      } else {
        const pass = beginRaster();
        if (firstBatch && chunk === 0) {
          if (this.swPlan.enabled && replaceClearWithSwFlush) {
            this.encodeSwFlush(pass, true);
          } else {
            clear(pass, this.indirect);
            if (this.swPlan.enabled) {
              this.encodeSwFlush(pass, false);
            }
          }
        } else if (this.swPlan.enabled) {
          this.encodeSwFlush(pass, false);
        }
        pass.executeBundles(this.rasterBundles[chunk]!);
        pass.end();
      }
    }
    // No submit, map, per-page encoder loop or CPU-visible work selection.
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.buffers.forEach((buffer) => buffer.destroy());
    this.handles.forEach((handle) => this.graphics.resource_accounting.destroyed(handle));
    if (this.scratch && --this.scratch.references === 0) {
      this.scratch.buffers.forEach((buffer) => buffer.destroy());
      this.scratch.handles.forEach((handle) => this.graphics.resource_accounting.destroyed(handle));
    }
  }
}
