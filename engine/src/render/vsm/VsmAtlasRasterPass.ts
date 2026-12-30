import { VSM_RESIDENCY_INDIRECT } from "../../gpu/GpuVsmAdmissionAbi.js";
import { VSM_DIRECTIONAL_RASTER_MAX_BYTES } from "../../gpu/GpuVsmGeometryAbi.js";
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
  VSM_SEED_DYNAMIC_SW_FROM_STATIC_WGSL
} from "../../shaders/vsm/vsm_atlas_raster.js";
import { VSM_PAGE_HZB_BUILD_WGSL } from "../../shaders/vsm/vsm_cull_aux.js";
import {
  resolveVsmEffectivePageBudget,
  VSM_WPO_INACTIVE_FRAME,
  type VsmFoliageWpoFrame
} from "../../shaders/vsm/vsm_foliage_wpo.js";
import type { VsmDirectionalFrameConstants } from "./VsmReceiverDemandPass.js";
import type { VsmResources } from "./VsmResources.js";
import { VSM_CONTENT_VERSION_WGSL } from "../../shaders/vsm/vsm_content_version.js";
import { VsmSamplingPublicationPass } from "./VsmSamplingPublicationPass.js";
import type { OctahedralImpostorPass } from "../foliage/OctahedralImpostorPass.js";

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
  readonly impostors?: OctahedralImpostorPass;
}
const CONSTANT_BYTES = VSM_ABI_BYTES;

function resolveRasterMode(wpo: VsmFoliageWpoFrame): VsmGeometryRasterMode {
  if (wpo.separateStaticDynamic) return "separated";
  return wpo.enabled ? "unified-wind" : "unified";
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
  uints.set([c.virtualPagesPerAxis, c.pageSize, c.border, c.atlasWidth], VSM_DIMENSIONS_WORD);
  uints.set([input.generation >>> 0, 0, c.atlasHeight >>> 0, sunSlots >>> 0], VSM_CONTROL_WORD);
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
      this.seedDynamicSwPipeline.prepare(),
      this.pageHzbPipeline.prepare(),
      this.commitPipeline.prepare(),
      this.contentPipeline.prepare(),
      this.samplingPublication.preparePipelines()
    ]);
  }

  private readonly samplingPublication: VsmSamplingPublicationPass;
  private nativePass: VsmGeometryRaster | null = null;
  private swOmmBuffer: GPUBuffer | null = null;
  private swOmmSource: Uint32Array<ArrayBuffer> | null = null;
  private readonly constants: GPUBuffer;
  private readonly commitConstants: GPUBuffer;
  private readonly seedSwParams: GPUBuffer;
  private readonly pageHzbConstants: GPUBuffer;
  private lastSeedSwStride = -1;
  private lastSeedSwCapacity = -1;
  private readonly clearLayout: GPUBindGroupLayoutDescriptor;
  private readonly seedDynamicSwLayout: GPUBindGroupLayoutDescriptor;
  private readonly pageHzbLayout: GPUBindGroupLayoutDescriptor;
  private readonly commitLayout: GPUBindGroupLayoutDescriptor;
  private readonly clearPipeline: PreparedRenderPipeline;
  private readonly staticClearPipeline: PreparedRenderPipeline;
  private readonly seedDynamicSwPipeline: PreparedComputePipeline;
  private readonly pageHzbPipeline: PreparedComputePipeline;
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
    this.seedSwParams = device.createBuffer({
      label: "VSM/seed dynamic sw params",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    graphics.resource_accounting.trackBuffer(this.seedSwParams, "VsmAtlasRasterPass", "resident");
    this.pageHzbConstants = device.createBuffer({
      label: "VSM/page HZB constants",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    graphics.resource_accounting.trackBuffer(this.pageHzbConstants, "VsmAtlasRasterPass", "resident");
    this.clearLayout = {
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } }
      ]
    };
    this.seedDynamicSwLayout = {
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth", viewDimension: "2d" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
      ]
    };
    this.pageHzbLayout = {
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth", viewDimension: "2d" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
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
    this.seedDynamicSwPipeline = new PreparedComputePipeline(device, {
      label: "VSM/single-pool merge static into dynamic sw",
      layout: device.createPipelineLayout({
        bindGroupLayouts: [device.createBindGroupLayout(this.seedDynamicSwLayout)]
      }),
      compute: {
        module: device.createShaderModule({
          label: "VSM/single-pool merge static into dynamic sw",
          code: VSM_SEED_DYNAMIC_SW_FROM_STATIC_WGSL
        }),
        entryPoint: "seed_dynamic_sw"
      }
    });
    this.pageHzbPipeline = new PreparedComputePipeline(device, {
      label: "VSM/build 8x8 conservative page HZB",
      layout: device.createPipelineLayout({
        bindGroupLayouts: [device.createBindGroupLayout(this.pageHzbLayout)]
      }),
      compute: {
        module: device.createShaderModule({
          label: "VSM/build 8x8 conservative page HZB",
          code: VSM_PAGE_HZB_BUILD_WGSL
        }),
        entryPoint: "build_page_hzb"
      }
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
      const nextOmmTable = runtime.swOmmTable ?? null;
      if (nextOmmTable !== this.swOmmSource) {
        if (this.swOmmBuffer !== null) {
          const oldBuf = this.swOmmBuffer;
          this.graphics.resource_accounting.destroyedPhysical(oldBuf);
          command.destroyAfterGpuDone(oldBuf);
          this.swOmmBuffer = null;
        }
        this.swOmmSource = nextOmmTable;
        if (nextOmmTable !== null && nextOmmTable.byteLength >= 16) {
          const buf = this.graphics.device.createBuffer({
            label: "VSM/SW-OMM N=3 instance table",
            size: nextOmmTable.byteLength,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
          });
          this.graphics.resource_accounting.trackBuffer(buf, "VsmAtlasRasterPass", "resident");
          command.writeBuffer(buf, 0, nextOmmTable.buffer, nextOmmTable.byteOffset, nextOmmTable.byteLength);
          this.swOmmBuffer = buf;
        }
      }
      let native = this.nativePass;
      const previous = native;
      if (
        native &&
        (native.input.geometry.completion !== queue ||
          native.input.workCapacity !== data.workCapacity ||
          native.input.bounds !== resolved.get(data.meshletBounds) ||
          native.input.publication !== scene.publication ||
          native.input.geometry.residentClusters !== geometry.residentClusters ||
          native.input.windOwner !== execution.globalWindOwner ||
          native.input.geometry.instances !== geometry.instances ||
          native.input.geometry.sourceInstances !== geometry.sourceInstances ||
          native.input.geometry.banks.length !== geometry.banks.length ||
          native.input.geometry.banks.some((bank, index) => bank !== geometry.banks[index]) ||
          native.input.allocation !== resolved.get(data.allocation) ||
          native.input.pageCapacity !== pageCapacity ||
          (native.input.mode ?? "unified") !== mode ||
          (native.input.swOmmBuffer ?? null) !== this.swOmmBuffer)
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
            maxBytes: VSM_DIRECTIONAL_RASTER_MAX_BYTES,
            mode,
            windOwner: execution.globalWindOwner,
            ...(this.swOmmBuffer !== null ? { swOmmBuffer: this.swOmmBuffer } : {})
          },
          previous ?? undefined
        );
        this.nativePass = native;
        if (previous) {
          command.destroyAfterGpuDone(previous);
        }
      }
      const allocationBuffer = resolved.get(data.allocation) as GPUBuffer;
      const atlasView = resolveTextureView(resolved.get(atlas));
      const clearGroup = this.graphics.bind_groups.obtain({
        layout: this.clearLayout,
        entries: [{ buffer: this.constants }, { buffer: allocationBuffer }]
      });
      const useSeedSw = mode === "separated" && native.swPlan.enabled;
      if (
        useSeedSw &&
        (this.lastSeedSwStride !== native.swPlan.layerStrideWords ||
          this.lastSeedSwCapacity !== native.swPlan.swPageCapacity)
      ) {
        this.lastSeedSwStride = native.swPlan.layerStrideWords;
        this.lastSeedSwCapacity = native.swPlan.swPageCapacity;
        command.writeBuffer(
          this.seedSwParams,
          0,
          new Uint32Array([
            native.swPlan.layerStrideWords,
            native.swPlan.swPageCapacity,
            native.swPlan.pageTexels,
            native.swPlan.pitch
          ]).buffer,
          0,
          16
        );
      }
      const seedGroup = useSeedSw
        ? this.graphics.bind_groups.obtain({
            layout: this.seedDynamicSwLayout,
            entries: [
              { buffer: this.constants },
              { buffer: allocationBuffer },
              atlasView,
              { buffer: native.swDepth },
              { buffer: this.seedSwParams },
              { buffer: resolved.get(status) as GPUBuffer }
            ]
          })
        : null;
      const separatedHooks =
        mode === "separated"
          ? {
              beginStaticRaster: () =>
                beginNativeRenderPass(command, 336, {
                  label: "VSM/static-layer page-confined raster",
                  colorAttachments: [],
                  depthStencilAttachment: {
                    view: atlasView,
                    depthLoadOp: "load",
                    depthStoreOp: "store"
                  }
                }),
              clearStatic: (pass: GPURenderPassEncoder, indirect: GPUBuffer) => {
                pass.setPipeline(this.staticClearPipeline.requirePrepared());
                pass.setBindGroup(0, clearGroup);
                pass.drawIndirect(indirect, native!.plan.chunkCount * 48);
              },
              mergeStaticIntoDynamicSw: (cmd: GPUCommandContext, indirect: GPUBuffer, offset: number) => {
                if (!seedGroup) {
                  return;
                }
                const seedPass = beginNativeComputePass(cmd, 206, {
                  label: "VSM/single-pool merge static into dynamic sw"
                });
                seedPass.setPipeline(this.seedDynamicSwPipeline.requirePrepared());
                seedPass.setBindGroup(0, seedGroup);
                seedPass.dispatchWorkgroupsIndirect(indirect, offset);
                seedPass.end();
              }
            }
          : undefined;
      const cullAuxBuffer = data.resources.vsmCullAux;
      const dirtyGate =
        data.resources.demandIndirect !== null
          ? { buffer: data.resources.demandIndirect, offsetBytes: VSM_RESIDENCY_INDIRECT.dirtyCommit }
          : undefined;
      execution.selectBatches(
        command,
        (first) => {
          data.publication.shadow.bounds.encode(
            command,
            data.frame.lightView,
            allocationBuffer,
            wpo,
            cullAuxBuffer
              ? {
                  buffer: cullAuxBuffer,
                  clipOriginExtent: data.frame.clipOriginExtent,
                  pagesPerAxis: data.resources.capabilities.virtualPagesPerAxis
                }
              : undefined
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
        },
        false,
        undefined,
        false,
        dirtyGate
      );
      const impostorAtlas = data.impostors ? this.graphics.impostorAtlas.bindings : null;
      if (data.impostors && impostorAtlas && data.publication.runtime.instanceCount > 0) {
        data.impostors.encodeVsmShadows(command.gpu_encoder, {
          vsmConstants: this.constants,
          allocation: allocationBuffer,
          sourceInstances: resolved.get(data.instances) as GPUBuffer,
          activeSlots: data.publication.runtime.activeSlots,
          instanceCount: data.publication.runtime.instanceCount,
          atlas: impostorAtlas,
          cameraPosition: data.cameraPosition,
          alphaTestedShadowMaxDistance: data.frame.settings?.alphaTestedShadowMaxDistance ?? 0,
          separatedStaticDynamic: mode === "separated",
          atlasDimension: data.resources.capabilities.atlasWidth,
          atlasHeight: data.resources.capabilities.atlasHeight,
          targetAtlasView: atlasView
        });
      }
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
    const dirtyIndirect = graph.import_resource(
      "VSM/selected dirty dispatch",
      { kind: "imported" },
      input.resources.demandIndirect!
    );
    for (const id of [
      currentConstants,
      input.allocation,
      dirtyIndirect,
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
    const commit = graph.add("VSM/commit complete dirty pages", input, (data, resolved, context) => {
      const command = context.encoder as GPUCommandContext;
      const wpo = data.wpo ?? VSM_WPO_INACTIVE_FRAME;
      const separate = wpo.separateStaticDynamic;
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
      const cullAux = data.resources.vsmCullAux;
      let hzbGroup: GPUBindGroup | null = null;
      let maxDirtyDispatch = 0;
      if (cullAux) {
        const cap = data.resources.capabilities;
        command.writeBuffer(
          this.pageHzbConstants,
          0,
          new Uint32Array([
            data.generation >>> 0,
            cap.atlasPagesPerAxis >>> 0,
            cap.cullAuxLayout.pageHzbOffsetWords >>> 0,
            cap.residentSlots >>> 0
          ]).buffer,
          0,
          16
        );
        hzbGroup = this.graphics.bind_groups.obtain({
          layout: this.pageHzbLayout,
          entries: [
            { buffer: this.pageHzbConstants },
            { buffer: resolved.get(data.allocation) as GPUBuffer },
            resolveTextureView(resolved.get(rasteredAtlas)),
            { buffer: cullAux },
            { buffer: resolved.get(rasterStatus) as GPUBuffer }
          ]
        });
        maxDirtyDispatch = resolveVsmEffectivePageBudget(
          cap.residentSlots,
          (data.frame.settings ?? VSM_DEFAULT_SETTINGS).dirtyPageBudget,
          separate
        );
      }
      const pass = beginNativeComputePass(command, 200, { label: "VSM/content commit" });
      pass.setPipeline(this.commitPipeline.requirePrepared());
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroupsIndirect(data.resources.demandIndirect!, VSM_RESIDENCY_INDIRECT.dirtyCommit);
      // Card H2 (VSM 2.0): incrementally refresh 8x8 conservative Min/Max PageHZB for newly committed slots.
      if (hzbGroup !== null) {
        pass.setPipeline(this.pageHzbPipeline.requirePrepared());
        pass.setBindGroup(0, hzbGroup);
        pass.dispatchWorkgroups(Math.max(1, maxDirtyDispatch), separate ? 2 : 1, 1);
      }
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
    if (this.swOmmBuffer !== null) {
      this.graphics.resource_accounting.destroyedPhysical(this.swOmmBuffer);
      this.swOmmBuffer.destroy();
      this.swOmmBuffer = null;
      this.swOmmSource = null;
    }
    for (const buffer of [this.constants, this.commitConstants, this.seedSwParams, this.pageHzbConstants]) {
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

  /** Releases transient raster work buffers when shadows are turned off (`0 Pass / 0 B`). */
  releaseForIdle(command: GPUCommandContext): void {
    if (this.nativePass !== null) {
      const previous = this.nativePass;
      this.nativePass = null;
      command.destroyAfterGpuDone(previous);
    }
    if (this.swOmmBuffer !== null) {
      const old = this.swOmmBuffer;
      this.swOmmBuffer = null;
      this.swOmmSource = null;
      this.graphics.resource_accounting.destroyedPhysical(old);
      command.destroyAfterGpuDone(old);
    }
  }
}
