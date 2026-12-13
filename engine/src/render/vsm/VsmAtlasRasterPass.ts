import { VSM_RESIDENCY_INDIRECT } from "../../gpu/GpuVsmAdmissionAbi.js";
import { beginNativeRenderPass, beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { VSM_DEFAULT_SETTINGS } from "./VsmSettings.js";
import {
  VSM_DIMENSIONS_WORD,
  VSM_CONTROL_WORD,
  VSM_CASTER_BOUNDS_BYTE_OFFSET,
  VSM_PCSS_PROJECTION_WORD,
  VSM_PROJECTION_CONSTANT_BYTES as VSM_ABI_BYTES
} from "../../gpu/GpuVsmProjectionAbi.js";
import { PreparedComputePipeline, PreparedRenderPipeline } from "../../gpu/PreparedPipeline.js";
import { VSM_PAGE_COMMIT_WGSL } from "../../shaders/vsm/vsm_page_commit.js";
import { packVsmProjection, VSM_DEPTH_RANGE_BYTE_OFFSET, VSM_DEPTH_RANGE_BYTES } from "./VsmProjection.js";
import { VsmGeometryRaster, type VsmGeometryRasterMode } from "./VsmGeometryRaster.js";
import { nativeWinnerGeometry } from "../ResidentWinnerGeometry.js";
import type { PreparedShadowGeometry } from "../ShadowGeometryWork.js";
import type { GeometryPageStreamingRuntimeV1 } from "../../gpu/GeometryPageStreamingRuntime.js";
import type { GpuAssetBindings } from "../../gpu/GpuAssetStore.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { GpuRenderWorldRuntime } from "../../gpu/GpuRenderWorld.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import {
  VSM_ATLAS_PAGE_CLEAR_WGSL,
  VSM_ATLAS_STATIC_PAGE_CLEAR_WGSL,
  VSM_ATLAS_RESTORE_STATIC_WGSL,
  VSM_ATLAS_RESTORE_STATIC_SW_WGSL
} from "../../shaders/vsm/vsm_atlas_raster.js";
import {
  resolveVsmEffectivePageBudget,
  VSM_WPO_INACTIVE_FRAME,
  type VsmFoliageWpoFrame
} from "../../shaders/vsm/vsm_foliage_wpo.js";
import type { VsmDirectionalFrameConstants } from "./VsmReceiverDemandPass.js";
import type { VsmResources } from "./VsmResources.js";
import { VSM_CONTENT_VERSION_WGSL } from "../../shaders/vsm/vsm_content_version.js";
import { VsmSamplingPublicationPass } from "./VsmSamplingPublicationPass.js";

export interface VsmAtlasRasterInputs {
  readonly meshletWork: ResourceId;
  readonly meshletBounds: ResourceId;
  readonly workCapacity: number;
  readonly resources: VsmResources;
  readonly frame: VsmDirectionalFrameConstants;
  readonly depthRange: ResourceId;
  readonly generation: number;
  readonly publication: Readonly<{
    runtime: GpuRenderWorldRuntime;
    assets: GpuAssetBindings;
    shadow: PreparedShadowGeometry;
    streaming?: GeometryPageStreamingRuntimeV1;
    demandFrame?: number;
    demandContext?: object;
  }>;
  readonly camera: ResourceId;
  readonly cameraPosition: readonly [number, number, number];
  readonly viewMatrix: ArrayLike<number>;
  readonly clipFromWorld: ArrayLike<number>;
  readonly frameInstances: ResourceId;
  /** Foundation metadata/header only; VSM never consumes main prepared clips. */
  readonly frameGeometry?: ResourceId;
  readonly pageTable: ResourceId;
  readonly allocation: ResourceId;
  readonly metaTable: ResourceId;
  readonly contentVersion: ResourceId;
  readonly samplingConstants: ResourceId;
  readonly samplingTarget?: { readonly resource: ResourceId; readonly offset: number; readonly size: number };
  readonly instances: ResourceId;
  readonly meshlets: ResourceId;
  readonly meshletVertices: ResourceId;
  readonly meshletTriangles: ResourceId;
  readonly vertexData: ResourceId;
  readonly geometries: ResourceId;
  readonly materials: ResourceId;
  readonly productHeap?: ResourceId;
  readonly productBanks?: readonly ResourceId[];
  readonly windField?: ResourceId;
  readonly wpo?: VsmFoliageWpoFrame;
}
const CONSTANT_BYTES = VSM_ABI_BYTES;

function resolveRasterMode(wpo: VsmFoliageWpoFrame): VsmGeometryRasterMode {
  if (!wpo.enabled) return "unified";
  return wpo.separateStaticDynamic ? "separated" : "unified-wind";
}

function packConstants(input: VsmAtlasRasterInputs): ArrayBuffer {
  const data = packVsmProjection(input.frame);
  const uints = new Uint32Array(data);
  const floats = new Float32Array(data);
  const c = input.resources.capabilities;
  const wpo = input.wpo ?? VSM_WPO_INACTIVE_FRAME;
  const mode = resolveRasterMode(wpo);
  const baseBins = (input.publication.runtime.nativeMaterials?.publication.rasterClasses.length ?? 1) * 2;
  const sunSlots = input.resources.activeSunSlots;
  uints.set([c.virtualPagesPerAxis, c.pageSize, c.border, c.atlasDimension], VSM_DIMENSIONS_WORD);
  uints.set([input.generation >>> 0, 0, 0, sunSlots >>> 0], VSM_CONTROL_WORD);
  floats.set(
    wpo.enabled ? [wpo.origin[0], wpo.origin[1], wpo.origin[2], wpo.disableDistance] : [0, 0, 0, 0],
    VSM_CASTER_BOUNDS_BYTE_OFFSET / 4
  );
  floats.set(
    [wpo.fadeRatio, wpo.enabled ? wpo.maxDisplacement : 0, mode === "separated" ? 1 : 0, baseBins],
    VSM_PCSS_PROJECTION_WORD
  );
  return data;
}

/** Dirty-slot clear -> shared Geometry/triangle-page raster -> complete publication. */
export class VsmAtlasRasterPass {
  async preparePipelines(): Promise<void> {
    await Promise.all([
      this.clearPipeline.prepare(),
      this.staticClearPipeline.prepare(),
      this.restoreStaticAlwaysPipeline.prepare(),
      this.restoreStaticGreaterPipeline.prepare(),
      this.restoreStaticSwAlwaysPipeline.prepare(),
      this.restoreStaticSwGreaterPipeline.prepare(),
      this.commitPipeline.prepare(),
      this.contentPipeline.prepare(),
      this.samplingPublication.preparePipelines()
    ]);
  }

  private readonly samplingPublication: VsmSamplingPublicationPass;
  private nativePass: VsmGeometryRaster | null = null;
  private readonly constants: GPUBuffer;
  private readonly commitConstants: GPUBuffer;
  private readonly restoreSwParams: GPUBuffer;
  private lastRestoreSwStride = -1;
  private lastRestoreSwCapacity = -1;
  private readonly clearLayout: GPUBindGroupLayoutDescriptor;
  private readonly restoreStaticLayout: GPUBindGroupLayoutDescriptor;
  private readonly restoreStaticSwLayout: GPUBindGroupLayoutDescriptor;
  private readonly commitLayout: GPUBindGroupLayoutDescriptor;
  private readonly clearPipeline: PreparedRenderPipeline;
  private readonly staticClearPipeline: PreparedRenderPipeline;
  private readonly restoreStaticAlwaysPipeline: PreparedRenderPipeline;
  private readonly restoreStaticGreaterPipeline: PreparedRenderPipeline;
  private readonly restoreStaticSwAlwaysPipeline: PreparedRenderPipeline;
  private readonly restoreStaticSwGreaterPipeline: PreparedRenderPipeline;
  private readonly commitPipeline: PreparedComputePipeline;
  private readonly contentPipeline: PreparedComputePipeline;
  private readonly contentLayout: GPUBindGroupLayoutDescriptor;
  constructor(private readonly graphics: GraphicsContext) {
    const device = graphics.device;
    this.samplingPublication = new VsmSamplingPublicationPass(device);
    this.constants = device.createBuffer({
      label: "VSM/atlas constants",
      size: CONSTANT_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    graphics.resource_accounting.trackBuffer(this.constants, "VsmAtlasRasterPass", "resident");
    this.commitConstants = device.createBuffer({
      label: "VSM/content commit constants",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    graphics.resource_accounting.trackBuffer(this.commitConstants, "VsmAtlasRasterPass", "resident");
    this.restoreSwParams = device.createBuffer({
      label: "VSM/restore static sw params",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    graphics.resource_accounting.trackBuffer(this.restoreSwParams, "VsmAtlasRasterPass", "resident");
    this.clearLayout = {
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } }
      ]
    };
    this.restoreStaticLayout = {
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
        {
          binding: 2,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: "depth", viewDimension: "2d" }
        }
      ]
    };
    this.restoreStaticSwLayout = {
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: "uniform" }
        },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
        {
          binding: 2,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: "depth", viewDimension: "2d" }
        },
        {
          binding: 3,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: { type: "read-only-storage" }
        },
        {
          binding: 4,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { type: "uniform" }
        }
      ]
    };
    const clearGroupLayout = device.createBindGroupLayout(this.clearLayout);
    const clearPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [clearGroupLayout] });
    const module = device.createShaderModule({
      label: "VSM/dirty-slot clear",
      code: VSM_ATLAS_PAGE_CLEAR_WGSL
    });
    this.clearPipeline = new PreparedRenderPipeline(device, {
      label: "VSM/dirty-slot clear",
      layout: clearPipelineLayout,
      vertex: { module, entryPoint: "clear_page" },
      fragment: { module, entryPoint: "clear_depth", targets: [] },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" }
    });
    const staticClearModule = device.createShaderModule({
      label: "VSM/static-dirty-slot clear",
      code: VSM_ATLAS_STATIC_PAGE_CLEAR_WGSL
    });
    this.staticClearPipeline = new PreparedRenderPipeline(device, {
      label: "VSM/static-dirty-slot clear",
      layout: clearPipelineLayout,
      vertex: { module: staticClearModule, entryPoint: "clear_page" },
      fragment: { module: staticClearModule, entryPoint: "clear_depth", targets: [] },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" }
    });
    const restoreLayout = device.createPipelineLayout({
      bindGroupLayouts: [device.createBindGroupLayout(this.restoreStaticLayout)]
    });
    const restoreModule = device.createShaderModule({
      label: "VSM/restore-static-depth",
      code: VSM_ATLAS_RESTORE_STATIC_WGSL
    });
    this.restoreStaticAlwaysPipeline = new PreparedRenderPipeline(device, {
      label: "VSM/restore-static-depth/always",
      layout: restoreLayout,
      vertex: { module: restoreModule, entryPoint: "restore_page" },
      fragment: { module: restoreModule, entryPoint: "restore_depth", targets: [] },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" }
    });
    this.restoreStaticGreaterPipeline = new PreparedRenderPipeline(device, {
      label: "VSM/restore-static-depth/greater",
      layout: restoreLayout,
      vertex: { module: restoreModule, entryPoint: "restore_page" },
      fragment: { module: restoreModule, entryPoint: "restore_depth", targets: [] },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "greater" }
    });
    const restoreSwLayout = device.createPipelineLayout({
      bindGroupLayouts: [device.createBindGroupLayout(this.restoreStaticSwLayout)]
    });
    const restoreSwModule = device.createShaderModule({
      label: "VSM/restore-static-depth-sw",
      code: VSM_ATLAS_RESTORE_STATIC_SW_WGSL
    });
    this.restoreStaticSwAlwaysPipeline = new PreparedRenderPipeline(device, {
      label: "VSM/restore-static-depth-sw/always",
      layout: restoreSwLayout,
      vertex: { module: restoreSwModule, entryPoint: "restore_page" },
      fragment: { module: restoreSwModule, entryPoint: "restore_depth", targets: [] },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" }
    });
    this.restoreStaticSwGreaterPipeline = new PreparedRenderPipeline(device, {
      label: "VSM/restore-static-depth-sw/greater",
      layout: restoreSwLayout,
      vertex: { module: restoreSwModule, entryPoint: "restore_page" },
      fragment: { module: restoreSwModule, entryPoint: "restore_depth", targets: [] },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "greater" }
    });
    this.commitLayout = {
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        ...[2, 3, 5, 7].map((binding) => ({
          binding,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "storage" as GPUBufferBindingType }
        }))
      ]
    };
    this.commitPipeline = new PreparedComputePipeline(device, {
      label: "VSM/dirty content commit",
      layout: device.createPipelineLayout({
        bindGroupLayouts: [device.createBindGroupLayout(this.commitLayout)]
      }),
      compute: { module: device.createShaderModule({ code: VSM_PAGE_COMMIT_WGSL }), entryPoint: "main" }
    });
    this.contentLayout = {
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
      ]
    };
    this.contentPipeline = new PreparedComputePipeline(device, {
      label: "VSM/content version publication",
      layout: device.createPipelineLayout({
        bindGroupLayouts: [device.createBindGroupLayout(this.contentLayout)]
      }),
      compute: {
        module: device.createShaderModule({ code: VSM_CONTENT_VERSION_WGSL }),
        entryPoint: "publish_vsm_content_version"
      }
    });
  }
  addToGraph(
    graph: FrameGraph,
    input: VsmAtlasRasterInputs
  ): {
    readonly atlasDepth: ResourceId;
    readonly pageTable: ResourceId;
    readonly metaTable: ResourceId;
    readonly contentVersion: ResourceId;
    readonly samplingDescriptors: ResourceId;
  } {
    if (!input.resources.atlasDepth || !input.resources.rasterStatus)
      throw new Error("VSM raster resources are absent");
    const constants = graph.import_resource(
      "VSM/atlas constants",
      { kind: "imported", label: "VSM atlas constants" },
      this.constants
    );
    const atlas = graph.import_resource(
      "VSM/depth atlas",
      { kind: "imported", label: "VSM depth atlas" },
      input.resources.atlasDepth
    );
    const pageTable = input.pageTable;
    const mutation = graph.import_resource(
      "VSM/commit descriptor mutations",
      { kind: "imported" },
      input.resources.getBuffer("descriptorMutations")!
    );
    const status = graph.import_resource(
      "VSM/raster completion and work",
      { kind: "imported" },
      input.resources.rasterStatus!
    );
    const update = graph.add("VSM/update atlas constants", input, (data, _resolved, context) => {
      (context.encoder as GPUCommandContext).writeBuffer(
        this.constants,
        0,
        packConstants(data),
        0,
        CONSTANT_BYTES
      );
      (context.encoder as GPUCommandContext).copyBufferToBuffer(
        _resolved.get(data.depthRange) as GPUBuffer,
        0,
        this.constants,
        VSM_DEPTH_RANGE_BYTE_OFFSET,
        VSM_DEPTH_RANGE_BYTES
      );
    });
    update.read(input.depthRange);
    const currentConstants = update.write(constants);
    const raster = graph.add("VSM/partitioned compiled caster raster", input, (data, resolved, context) => {
      const command = context.encoder as GPUCommandContext,
        runtime = data.publication.runtime,
        scene = runtime.nativeMaterials!;
      const queue = resolved.get(data.meshletWork) as GPUBuffer;
      const execution = data.publication.shadow.execution;
      const geometry = nativeWinnerGeometry(execution, runtime);
      const wpo = data.wpo ?? VSM_WPO_INACTIVE_FRAME;
      const mode = resolveRasterMode(wpo);
      const pageCapacity = resolveVsmEffectivePageBudget(
        data.resources.capabilities.residentSlots,
        (data.frame.settings ?? VSM_DEFAULT_SETTINGS).dirtyPageBudget,
        mode === "separated"
      );
      let native = this.nativePass;
      const previous = native;
      if (
        native &&
        (native.input.geometry.completion !== queue ||
          native.input.workCapacity !== data.workCapacity ||
          native.input.bounds !== resolved.get(data.meshletBounds) ||
          native.input.publication !== scene.publication ||
          native.input.geometry.residentClusters !== geometry.residentClusters ||
          native.input.geometry.instances !== geometry.instances ||
          native.input.geometry.sourceInstances !== geometry.sourceInstances ||
          native.input.geometry.banks.length !== geometry.banks.length ||
          native.input.geometry.banks.some((bank, index) => bank !== geometry.banks[index]) ||
          native.input.allocation !== resolved.get(data.allocation) ||
          native.input.pageCapacity !== pageCapacity ||
          (native.input.mode ?? "unified") !== mode)
      ) {
        native = null;
      }
      if (!native) {
        native = new VsmGeometryRaster(
          this.graphics,
          {
            geometry,
            publication: scene.publication,
            constants: this.constants,
            allocation: resolved.get(data.allocation) as GPUBuffer,
            bounds: resolved.get(data.meshletBounds) as GPUBuffer,
            status: resolved.get(status) as GPUBuffer,
            workCapacity: data.workCapacity,
            pageCapacity,
            maxBytes: (data.resources.capabilities.atlasDimension === 8192 ? 64 : 48) * 1024 * 1024,
            mode
          },
          previous ?? undefined
        );
        this.nativePass = native;
        if (previous) {
          command.destroyAfterGpuDone(previous);
        }
      }
      const allocationBuffer = resolved.get(data.allocation) as GPUBuffer;
      const clearGroup = this.graphics.bind_groups.obtain({
        layout: this.clearLayout,
        entries: [{ buffer: this.constants }, { buffer: allocationBuffer }]
      });
      const staticAtlas = mode === "separated" ? data.resources.ensureStaticAtlas() : null;
      const useRestoreSw = staticAtlas !== null && native.swPlan.enabled;
      if (
        useRestoreSw &&
        (this.lastRestoreSwStride !== native.swPlan.layerStrideWords ||
          this.lastRestoreSwCapacity !== native.swPlan.swPageCapacity)
      ) {
        this.lastRestoreSwStride = native.swPlan.layerStrideWords;
        this.lastRestoreSwCapacity = native.swPlan.swPageCapacity;
        command.writeBuffer(
          this.restoreSwParams,
          0,
          new Uint32Array([native.swPlan.layerStrideWords, native.swPlan.swPageCapacity, 0, 0]).buffer,
          0,
          16
        );
      }
      const restoreGroup = staticAtlas
        ? useRestoreSw
          ? this.graphics.bind_groups.obtain({
              layout: this.restoreStaticSwLayout,
              entries: [
                { buffer: this.constants },
                { buffer: allocationBuffer },
                staticAtlas.view,
                { buffer: native.swDepth },
                { buffer: this.restoreSwParams }
              ]
            })
          : this.graphics.bind_groups.obtain({
              layout: this.restoreStaticLayout,
              entries: [{ buffer: this.constants }, { buffer: allocationBuffer }, staticAtlas.view]
            })
        : null;
      const separatedHooks =
        staticAtlas && restoreGroup
          ? {
              beginStaticRaster: () =>
                beginNativeRenderPass(command, 336, {
                  label: "VSM/static-layer page-confined raster",
                  colorAttachments: [],
                  depthStencilAttachment: {
                    view: staticAtlas.view,
                    depthLoadOp: "load",
                    depthStoreOp: "store"
                  }
                }),
              clearStatic: (pass: GPURenderPassEncoder, indirect: GPUBuffer) => {
                pass.setPipeline(this.staticClearPipeline.requirePrepared());
                pass.setBindGroup(0, clearGroup);
                pass.drawIndirect(indirect, native!.plan.chunkCount * 48);
              },
              restoreStaticAlways: (pass: GPURenderPassEncoder, indirect: GPUBuffer) => {
                pass.setPipeline(
                  (useRestoreSw
                    ? this.restoreStaticSwAlwaysPipeline
                    : this.restoreStaticAlwaysPipeline
                  ).requirePrepared()
                );
                pass.setBindGroup(0, restoreGroup);
                pass.drawIndirect(indirect, native!.plan.chunkCount * 48);
              },
              restoreStaticGreater: (pass: GPURenderPassEncoder, indirect: GPUBuffer) => {
                pass.setPipeline(
                  (useRestoreSw
                    ? this.restoreStaticSwGreaterPipeline
                    : this.restoreStaticGreaterPipeline
                  ).requirePrepared()
                );
                pass.setBindGroup(0, restoreGroup);
                pass.drawIndirect(indirect, native!.plan.chunkCount * 48);
              }
            }
          : undefined;
      execution.selectBatches(command, (first) => {
        data.publication.shadow.bounds.encode(
          command,
          data.frame.lightView,
          allocationBuffer,
          wpo
        );
        native!.encode(
          command,
          resolved.get(data.camera) as GPUBuffer,
          () =>
            beginNativeRenderPass(command, 199, {
              label: "VSM/page-confined triangle raster",
              colorAttachments: [],
              depthStencilAttachment: {
                view: resolveTextureView(resolved.get(atlas)),
                depthLoadOp: "load",
                depthStoreOp: "store"
              }
            }),
          (pass, indirect) => {
            pass.setPipeline(this.clearPipeline.requirePrepared());
            pass.setBindGroup(0, clearGroup);
            pass.drawIndirect(indirect, native!.plan.chunkCount * 48);
          },
          first,
          separatedHooks,
          true
        );
      });
      if (data.publication.streaming) {
        const frame = data.publication.demandFrame;
        if (frame === undefined) throw new Error("Shadow demand requires a frame epoch");
        execution.demand.encode(command.gpu_encoder, frame);
        data.publication.streaming.encodeShadowDemandReadback(
          command,
          execution.feedback,
          frame,
          data.publication.demandContext
        );
        data.publication.streaming.encodeWorkStatusReadback(
          command,
          execution.refs,
          frame,
          true,
          data.publication.demandContext
        );
      }
      command.diagnostics?.geometryViewProduced(execution.refs, "shadow");
    });
    for (const id of [
      currentConstants,
      input.allocation,
      input.meshletWork,
      input.meshletBounds,
      pageTable,
      input.instances,
      input.meshlets,
      input.meshletVertices,
      input.meshletTriangles,
      input.vertexData,
      input.geometries,
      input.materials,
      input.frameInstances,
      ...(input.frameGeometry === undefined ? [] : [input.frameGeometry]),
      input.camera,
      ...(input.productHeap === undefined ? [] : [input.productHeap]),
      ...(input.productBanks ?? []),
      ...(input.windField === undefined ? [] : [input.windField])
    ])
      raster.read(id);
    const rasteredAtlas = raster.write(atlas);
    const rasterStatus = raster.write(status);
    raster.make_side_effect();
    const commitConstants = graph.import_resource(
      "VSM/content commit constants",
      { kind: "imported", label: "VSM content commit constants" },
      this.commitConstants
    );
    const dirtyIndirect = graph.import_resource(
      "VSM/selected dirty dispatch",
      { kind: "imported" },
      input.resources.demandIndirect!
    );
    const commit = graph.add("VSM/commit complete dirty pages", input, (data, resolved, context) => {
      const command = context.encoder as GPUCommandContext;
      const wpo = data.wpo ?? VSM_WPO_INACTIVE_FRAME;
      const separate = wpo.enabled && wpo.separateStaticDynamic;
      const packedAxis = (data.resources.capabilities.atlasPagesPerAxis & 0xffff) | (separate ? 0x10000 : 0);
      command.writeBuffer(
        this.commitConstants,
        0,
        new Uint32Array([
          data.generation,
          data.frame.projectionEpoch,
          data.frame.namespace,
          packedAxis
        ]).buffer,
        0,
        16
      );
      const group = this.graphics.bind_groups.obtain({
        layout: this.commitLayout,
        entries: [
          { buffer: this.commitConstants },
          { buffer: resolved.get(rasterStatus) as GPUBuffer },
          { buffer: resolved.get(pageTable) as GPUBuffer },
          { buffer: resolved.get(data.metaTable) as GPUBuffer },
          { buffer: resolved.get(data.contentVersion) as GPUBuffer },
          { buffer: resolved.get(data.allocation) as GPUBuffer },
          { buffer: resolved.get(committedMutations) as GPUBuffer }
        ]
      });
      const pass = beginNativeComputePass(command, 200, { label: "VSM/content commit" });
      pass.setPipeline(this.commitPipeline.requirePrepared());
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroupsIndirect(data.resources.demandIndirect!, VSM_RESIDENCY_INDIRECT.dirtyCommit);
      pass.end();
      // Publication amplification denominator inputs, read after the residency
      // pass wrote this frame's selection: word 0 is the dirty candidate count,
      // word 1 the bounded complete-page selection.
      const allocationBuffer = resolved.get(data.allocation) as GPUBuffer;
      command.diagnostics?.copyCounter("vsmDirtyPagesDirty", allocationBuffer, 0);
      command.diagnostics?.copyCounter("vsmDirtyPagesSelected", allocationBuffer, 4);
      if (data.resources.overflowCounters) {
        command.diagnostics?.copyCounter("vsmDirtyPagesPending", data.resources.overflowCounters, 28);
      }
    });
    const committedMutations = commit.write(mutation);
    commit.read(rasterStatus);
    commit.read(rasteredAtlas);
    commit.read(commitConstants);
    const publishedPageTable = commit.write(pageTable),
      publishedMetaTable = commit.write(input.metaTable);
    const dirtyContent = commit.write(input.contentVersion);
    commit.read(input.allocation);
    commit.read(dirtyIndirect);
    commit.make_side_effect();
    commit.dependsOn(raster);
    const publishContent = graph.add(
      "VSM/publish sampled content version",
      { contentVersion: dirtyContent },
      (data, resolved, context) => {
        const command = context.encoder as GPUCommandContext;
        const group = this.graphics.bind_groups.obtain({
          layout: this.contentLayout,
          entries: [
            { buffer: this.commitConstants },
            { buffer: resolved.get(data.contentVersion) as GPUBuffer }
          ]
        });
        const pass = beginNativeComputePass(command, 201, { label: "VSM/publish sampled content version" });
        pass.setPipeline(this.contentPipeline.requirePrepared());
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(1);
        pass.end();
      }
    );
    publishContent.read(dirtyContent);
    publishContent.read(publishedPageTable);
    publishContent.read(publishedMetaTable);
    publishContent.read(rasteredAtlas);
    publishContent.dependsOn(commit);
    const contentVersion = publishContent.write(dirtyContent);
    const samplingDescriptors = this.samplingPublication.addToGraph(graph, {
      resources: input.resources,
      mutations: committedMutations,
      pages: input.resources.capabilities.virtualPagesPerAxis,
      levels: input.resources.capabilities.clipLevels,
      constants: input.samplingConstants,
      pageTable: publishedPageTable,
      contentVersion,
      target: input.samplingTarget
    });
    return {
      samplingDescriptors,
      atlasDepth: rasteredAtlas,
      pageTable: publishedPageTable,
      metaTable: publishedMetaTable,
      contentVersion
    };
  }
  destroy(): void {
    this.samplingPublication.destroy();
    this.nativePass?.destroy();
    this.nativePass = null;
    for (const buffer of [this.constants, this.commitConstants, this.restoreSwParams]) {
      this.graphics.resource_accounting.destroyedPhysical(buffer);
      buffer.destroy();
    }
  }

  /** Borrowed Scene source/publication is retained only through its last GPU fence. */
  release(runtime: GpuRenderWorldRuntime, command: GPUCommandContext): void {
    const publication = runtime.nativeMaterials?.publication;
    if (this.nativePass && this.nativePass.input.publication === publication) {
      const previous = this.nativePass;
      this.nativePass = null;
      command.destroyAfterGpuDone(previous);
    }
  }
}
