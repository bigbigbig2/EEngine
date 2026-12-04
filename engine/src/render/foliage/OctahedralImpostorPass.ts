import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { VsmFilterMode } from "../../gpu/GpuVsmFilterAbi.js";
import { NATIVE_TEMPORAL_SEED_FORMAT } from "../../gpu/FinalPixelAbi.js";
import { beginNativeComputePass, beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import { PHYSICAL_ATMOSPHERE_UNIFORM_BYTES } from "../environment/PhysicalEnvironmentState.js";
import {
  IMPOSTOR_PREPARE_INDIRECT_WGSL,
  IMPOSTOR_VIEW_EXPOSURE_OFFSET,
  IMPOSTOR_VIEW_UNIFORM_BYTES,
  IMPOSTOR_VISIBILITY_RASTER_WGSL,
  octahedralImpostorShadeWgsl
} from "../../shaders/foliage/octahedral_impostor.js";
import type { OctahedralImpostorAtlasBindings } from "./OctahedralImpostorAtlas.js";

const SCOPE_IMPOSTOR_VIS_RASTER = 329;
const SCOPE_IMPOSTOR_PREPARE = 330;
const SCOPE_IMPOSTOR_DEFERRED_SHADE = 331;

export interface ImpostorPrepareIndirectInputs {
  readonly visibleImpostors: GPUBuffer;
  readonly indirectArgs: GPUBuffer;
  readonly nextBitmap: GPUBuffer;
  readonly maxInstances: number;
  readonly bitmapWords: number;
}

export interface ImpostorRenderInputs {
  readonly width: number;
  readonly height: number;
  readonly viewMatrix: ArrayLike<number>;
  readonly projectionMatrix: ArrayLike<number>;
  readonly viewProjection: ArrayLike<number>;
  readonly inverseViewProjection: ArrayLike<number>;
  readonly previousView: ArrayLike<number>;
  readonly previousProjection: ArrayLike<number>;
  readonly cameraPosition: readonly [number, number, number];
  readonly hasPreviousCamera: boolean;
  readonly frameIndex: number;
  readonly worldToUnit: number;
  readonly preExposure: GPUBuffer;
  readonly sourceInstances: GPUBuffer;
  readonly visibleImpostors: GPUBuffer;
  readonly indirectArgs: GPUBuffer;
  readonly atlas: OctahedralImpostorAtlasBindings;
  readonly lightingEntries: readonly GPUBindGroupEntry[];
  readonly hasLights: boolean;
  readonly physicalSun: boolean;
  readonly vsmFilter: VsmFilterMode | null;
  readonly visibilityTarget: GPUTexture;
  readonly depthTarget: GPUTexture;
  readonly colorTarget: GPUTexture;
  readonly temporal?: {
    readonly seedTarget: GPUTexture;
    readonly responseTarget: GPUTexture;
    readonly identityTarget: GPUTexture;
  };
  readonly alphaCutoff?: number;
  readonly depthParallaxScale?: number;
  readonly mipBias?: number;
}

interface ShadePipelineVariant {
  readonly pipeline: GPUComputePipeline;
  readonly group0Layout: GPUBindGroupLayout;
  readonly group1Layout: GPUBindGroupLayout;
  readonly group2Layout: GPUBindGroupLayout;
  readonly requiredLightingBindings: ReadonlySet<number>;
}

/**
 * Lazy GPU pass owner for M2 Visibility-Buffer Octahedral Impostors:
 * - Scope 330: GPU indirect draw args + 1-bit hysteresis bitmap prepare.
 * - Scope 329: Single drawIndexedIndirect Visibility Raster (r32uint 4 B/sample + reverse-Z depth).
 * - Scope 331: 1x Deferred Compute Shade (0 overdraw on VSM 13-tap, IBL, Filament SSS,
 *   TemporalSeed, and direct identity write; 4/4 storage textures, 5/8 storage buffers).
 *
 * Allocates 0 GPU bytes until invoked on a scene with active impostors (V5 zero-tax).
 */
export class OctahedralImpostorPass {
  private readonly handles: ResourceHandle[] = [];
  private destroyed = false;

  // Scope 330: indirect prepare + hysteresis bitmap stamp
  private prepareUbo: GPUBuffer | undefined;
  private prepareLayout: GPUBindGroupLayout | undefined;
  private writeArgsPipe: GPUComputePipeline | undefined;
  private stampBitmapPipe: GPUComputePipeline | undefined;

  // Scope 329: visibility raster (single fixed pipeline)
  private indexBuffer: GPUBuffer | undefined;
  private viewUbo: GPUBuffer | undefined;
  private readonly viewCpu = new Float32Array(IMPOSTOR_VIEW_UNIFORM_BYTES / 4);
  private visGroup0Layout: GPUBindGroupLayout | undefined;
  private visGroup1Layout: GPUBindGroupLayout | undefined;
  private visPipeline: GPURenderPipeline | undefined;

  // Scope 331: 1x deferred compute shade variants
  private readonly shadeVariants = new Map<string, ShadePipelineVariant>();

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  encodePrepareIndirect(encoder: GPUCommandEncoder, inputs: ImpostorPrepareIndirectInputs): void {
    if (this.destroyed) {
      throw new Error("OctahedralImpostorPass is destroyed");
    }
    this.ensurePrepareResources();
    const prepData = new Uint32Array([
      inputs.maxInstances >>> 0,
      inputs.bitmapWords >>> 0,
      0,
      0
    ]);
    this.device.queue.writeBuffer(this.prepareUbo!, 0, prepData);
    encoder.clearBuffer(inputs.nextBitmap, 0, inputs.bitmapWords * 4);

    const bg = this.device.createBindGroup({
      label: "OctahedralImpostorPass/prepareBg",
      layout: this.prepareLayout!,
      entries: [
        { binding: 0, resource: { buffer: this.prepareUbo! } },
        { binding: 1, resource: { buffer: inputs.visibleImpostors } },
        { binding: 2, resource: { buffer: inputs.indirectArgs } },
        { binding: 3, resource: { buffer: inputs.nextBitmap } }
      ]
    });

    const pass = beginNativeComputePass(encoder, SCOPE_IMPOSTOR_PREPARE, {
      label: "Foliage/impostor indirect prepare"
    });
    pass.setBindGroup(0, bg);
    pass.setPipeline(this.writeArgsPipe!);
    pass.dispatchWorkgroups(1, 1, 1);

    const stampGroups = Math.max(1, Math.ceil(inputs.maxInstances / 64));
    pass.setPipeline(this.stampBitmapPipe!);
    pass.dispatchWorkgroups(stampGroups, 1, 1);
    pass.end();
  }

  /**
   * Executes Scope 329 (Visibility Raster into r32uint + reverse-Z depth) immediately
   * followed by Scope 331 (1x Deferred Compute Shade directly into HDR, seed, response, identity).
   */
  encodeRender(encoder: GPUCommandEncoder, inputs: ImpostorRenderInputs): void {
    if (this.destroyed) {
      throw new Error("OctahedralImpostorPass is destroyed");
    }
    this.ensureVisibilityResources();
    const useVsm = inputs.vsmFilter !== null && inputs.physicalSun;
    const temporal = inputs.temporal !== undefined;
    const variant = this.getOrCreateShadeVariant(
      useVsm ? inputs.vsmFilter : null,
      temporal,
      inputs.physicalSun,
      inputs.hasLights
    );

    // Pack 432-byte ImpostorViewUniform (6 mat4x4f + 3 vec4f).
    const f = this.viewCpu;
    f.set(inputs.viewMatrix, 0);
    f.set(inputs.projectionMatrix, 16);
    f.set(inputs.viewProjection, 32);
    f.set(inputs.inverseViewProjection, 48);
    f.set(inputs.previousView, 64);
    f.set(inputs.previousProjection, 80);
    f[96] = inputs.cameraPosition[0];
    f[97] = inputs.cameraPosition[1];
    f[98] = inputs.cameraPosition[2];
    f[99] = 1.0; // Overwritten on GPU by copyBufferToBuffer from inputs.preExposure
    f[100] = inputs.width;
    f[101] = inputs.height;
    f[102] = inputs.alphaCutoff ?? 0.0;
    f[103] = inputs.depthParallaxScale ?? 1.0;
    f[104] = inputs.worldToUnit;
    f[105] = inputs.frameIndex;
    f[106] = inputs.hasPreviousCamera ? 1.0 : 0.0;
    f[107] = inputs.mipBias ?? 0.0;

    this.device.queue.writeBuffer(this.viewUbo!, 0, f.buffer, f.byteOffset, f.byteLength);
    encoder.copyBufferToBuffer(
      inputs.preExposure,
      0,
      this.viewUbo!,
      IMPOSTOR_VIEW_EXPOSURE_OFFSET,
      4
    );

    // -----------------------------------------------------------------------
    // Pass 1 (Scope 329): Visibility Raster (r32uint 4 B/px + reverse-Z depth)
    // -----------------------------------------------------------------------
    const visView = inputs.visibilityTarget.createView();
    const depthView = inputs.depthTarget.createView();
    const visG0 = this.device.createBindGroup({
      label: "OctahedralImpostorPass/visG0",
      layout: this.visGroup0Layout!,
      entries: [
        { binding: 0, resource: { buffer: this.viewUbo! } },
        { binding: 1, resource: { buffer: inputs.sourceInstances } },
        { binding: 2, resource: { buffer: inputs.visibleImpostors } },
        { binding: 3, resource: { buffer: inputs.atlas.geometryToLayerBuffer } },
        { binding: 4, resource: { buffer: inputs.atlas.metaBuffer } }
      ]
    });
    const visG1 = this.device.createBindGroup({
      label: "OctahedralImpostorPass/visG1",
      layout: this.visGroup1Layout!,
      entries: [
        { binding: 0, resource: inputs.atlas.albedoAlphaView },
        { binding: 1, resource: inputs.atlas.normalDepthView },
        { binding: 2, resource: inputs.atlas.sampler }
      ]
    });
    const visPass = beginNativeRenderPass(encoder, SCOPE_IMPOSTOR_VIS_RASTER, {
      label: "Foliage/octahedral impostors",
      colorAttachments: [
        {
          view: visView,
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0, g: 0, b: 0, a: 0 }
        }
      ],
      depthStencilAttachment: {
        view: depthView,
        depthLoadOp: "load",
        depthStoreOp: "store"
      }
    });
    visPass.setViewport(0, 0, inputs.width, inputs.height, 0, 1);
    visPass.setScissorRect(0, 0, inputs.width, inputs.height);
    visPass.setPipeline(this.visPipeline!);
    visPass.setBindGroup(0, visG0);
    visPass.setBindGroup(1, visG1);
    visPass.setIndexBuffer(this.indexBuffer!, "uint16");
    visPass.drawIndexedIndirect(inputs.indirectArgs, 0);
    visPass.end();

    // -----------------------------------------------------------------------
    // Pass 2 (Scope 331): 1x Deferred Compute Shade (0 overdraw, 0 re-march)
    // -----------------------------------------------------------------------
    const shadeG0 = this.device.createBindGroup({
      label: "OctahedralImpostorPass/shadeG0",
      layout: variant.group0Layout,
      entries: [
        { binding: 0, resource: { buffer: this.viewUbo! } },
        { binding: 1, resource: { buffer: inputs.sourceInstances } },
        { binding: 2, resource: { buffer: inputs.atlas.geometryToLayerBuffer } },
        { binding: 3, resource: { buffer: inputs.atlas.metaBuffer } },
        { binding: 4, resource: visView },
        { binding: 5, resource: depthView }
      ]
    });

    const filteredLighting: GPUBindGroupEntry[] = [];
    for (const entry of inputs.lightingEntries) {
      if (variant.requiredLightingBindings.has(entry.binding)) {
        filteredLighting.push(entry);
      }
    }
    const shadeG1 = this.device.createBindGroup({
      label: "OctahedralImpostorPass/shadeG1",
      layout: variant.group1Layout,
      entries: filteredLighting
    });

    const g2Entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: inputs.atlas.albedoAlphaView },
      { binding: 1, resource: inputs.atlas.normalDepthView },
      { binding: 2, resource: inputs.atlas.ormSssView },
      { binding: 3, resource: inputs.atlas.sampler },
      { binding: 4, resource: inputs.colorTarget.createView() },
      { binding: 8, resource: inputs.atlas.canopyVisView }
    ];
    if (inputs.temporal) {
      g2Entries.push(
        { binding: 5, resource: inputs.temporal.seedTarget.createView() },
        { binding: 6, resource: inputs.temporal.responseTarget.createView() },
        { binding: 7, resource: inputs.temporal.identityTarget.createView() }
      );
    }
    const shadeG2 = this.device.createBindGroup({
      label: "OctahedralImpostorPass/shadeG2",
      layout: variant.group2Layout,
      entries: g2Entries
    });

    const shadePass = beginNativeComputePass(encoder, SCOPE_IMPOSTOR_DEFERRED_SHADE, {
      label: "Foliage/impostor deferred shade"
    });
    shadePass.setPipeline(variant.pipeline);
    shadePass.setBindGroup(0, shadeG0);
    shadePass.setBindGroup(1, shadeG1);
    shadePass.setBindGroup(2, shadeG2);
    shadePass.dispatchWorkgroups(Math.ceil(inputs.width / 8), Math.ceil(inputs.height / 8), 1);
    shadePass.end();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.prepareUbo?.destroy();
    this.indexBuffer?.destroy();
    this.viewUbo?.destroy();
    for (const h of this.handles) {
      this.accounting?.destroyed(h);
    }
    this.handles.length = 0;
    this.shadeVariants.clear();
    this.prepareUbo = undefined;
    this.indexBuffer = undefined;
    this.viewUbo = undefined;
    this.prepareLayout = undefined;
    this.writeArgsPipe = undefined;
    this.stampBitmapPipe = undefined;
    this.visGroup0Layout = undefined;
    this.visGroup1Layout = undefined;
    this.visPipeline = undefined;
  }

  private ensurePrepareResources(): void {
    if (this.writeArgsPipe !== undefined) return;
    this.prepareUbo = this.device.createBuffer({
      label: "OctahedralImpostorPass/prepareUbo",
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    const h = this.accounting?.created(
      {
        kind: "buffer",
        category: "resident",
        owner: "OctahedralImpostorPass",
        bytes: 16,
        label: "OctahedralImpostorPass/prepareUbo"
      },
      this.prepareUbo
    );
    if (h) this.handles.push(h);

    this.prepareLayout = this.device.createBindGroupLayout({
      label: "OctahedralImpostorPass/prepareBgl",
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: 16 } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
      ]
    });
    const layout = this.device.createPipelineLayout({
      label: "OctahedralImpostorPass/prepareLayout",
      bindGroupLayouts: [this.prepareLayout]
    });
    const mod = this.device.createShaderModule({
      label: "OctahedralImpostorPass/prepareShader",
      code: IMPOSTOR_PREPARE_INDIRECT_WGSL
    });
    this.writeArgsPipe = this.device.createComputePipeline({
      label: "OctahedralImpostorPass/writeArgs",
      layout,
      compute: { module: mod, entryPoint: "write_args" }
    });
    this.stampBitmapPipe = this.device.createComputePipeline({
      label: "OctahedralImpostorPass/stampBitmap",
      layout,
      compute: { module: mod, entryPoint: "stamp_bitmap" }
    });
  }

  private ensureVisibilityResources(): void {
    if (this.visPipeline !== undefined) return;
    // 6-triangle fan for the 8-vertex circumscribed regular octagon (36 bytes, 4-byte aligned).
    const indices = new Uint16Array([
      0, 1, 2,
      0, 2, 3,
      0, 3, 4,
      0, 4, 5,
      0, 5, 6,
      0, 6, 7
    ]);
    this.indexBuffer = this.device.createBuffer({
      label: "OctahedralImpostorPass/octagonIndices",
      size: indices.byteLength,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST
    });
    this.device.queue.writeBuffer(this.indexBuffer, 0, indices);
    const hIdx = this.accounting?.created(
      {
        kind: "buffer",
        category: "resident",
        owner: "OctahedralImpostorPass",
        bytes: indices.byteLength,
        label: "OctahedralImpostorPass/octagonIndices"
      },
      this.indexBuffer
    );
    if (hIdx) this.handles.push(hIdx);

    this.viewUbo = this.device.createBuffer({
      label: "OctahedralImpostorPass/viewUniform",
      size: IMPOSTOR_VIEW_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    const hUbo = this.accounting?.created(
      {
        kind: "buffer",
        category: "resident",
        owner: "OctahedralImpostorPass",
        bytes: IMPOSTOR_VIEW_UNIFORM_BYTES,
        label: "OctahedralImpostorPass/viewUniform"
      },
      this.viewUbo
    );
    if (hUbo) this.handles.push(hUbo);

    const VF = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    const V = GPUShaderStage.VERTEX;
    const F = GPUShaderStage.FRAGMENT;
    this.visGroup0Layout = this.device.createBindGroupLayout({
      label: "OctahedralImpostorPass/visG0Layout",
      entries: [
        { binding: 0, visibility: VF, buffer: { type: "uniform", minBindingSize: IMPOSTOR_VIEW_UNIFORM_BYTES } },
        { binding: 1, visibility: V, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: V, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: V, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: VF, buffer: { type: "read-only-storage" } }
      ]
    });
    this.visGroup1Layout = this.device.createBindGroupLayout({
      label: "OctahedralImpostorPass/visG1Layout",
      entries: [
        { binding: 0, visibility: F, texture: { sampleType: "float", viewDimension: "2d-array" } },
        { binding: 1, visibility: F, texture: { sampleType: "float", viewDimension: "2d-array" } },
        { binding: 2, visibility: F, sampler: { type: "filtering" } }
      ]
    });
    const visLayout = this.device.createPipelineLayout({
      label: "OctahedralImpostorPass/visLayout",
      bindGroupLayouts: [this.visGroup0Layout, this.visGroup1Layout]
    });
    const visMod = this.device.createShaderModule({
      label: "OctahedralImpostorPass/visShader",
      code: IMPOSTOR_VISIBILITY_RASTER_WGSL
    });
    this.visPipeline = this.device.createRenderPipeline({
      label: "OctahedralImpostorPass/visPipe",
      layout: visLayout,
      vertex: { module: visMod, entryPoint: "vs_impostor_vis" },
      fragment: {
        module: visMod,
        entryPoint: "fs_impostor_vis",
        targets: [{ format: "r32uint" }]
      },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: {
        format: "depth32float",
        depthWriteEnabled: true,
        depthCompare: "greater"
      }
    });
  }

  private getOrCreateShadeVariant(
    vsmFilter: VsmFilterMode | null,
    temporal: boolean,
    physicalSun: boolean,
    hasLights: boolean
  ): ShadePipelineVariant {
    const key = `${vsmFilter ?? "none"}/${temporal ? 1 : 0}/${physicalSun ? 1 : 0}/${hasLights ? 1 : 0}`;
    const existing = this.shadeVariants.get(key);
    if (existing) return existing;

    const C = GPUShaderStage.COMPUTE;
    const group0Layout = this.device.createBindGroupLayout({
      label: `OctahedralImpostorPass/shadeG0-${key}`,
      entries: [
        { binding: 0, visibility: C, buffer: { type: "uniform", minBindingSize: IMPOSTOR_VIEW_UNIFORM_BYTES } },
        { binding: 1, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 2, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 3, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: C, texture: { sampleType: "uint" } },
        { binding: 5, visibility: C, texture: { sampleType: "depth" } }
      ]
    });

    const g1Entries: GPUBindGroupLayoutEntry[] = [
      { binding: 5, visibility: C, texture: { sampleType: "float" } },
      { binding: 6, visibility: C, texture: { sampleType: "float" } },
      { binding: 7, visibility: C, texture: { sampleType: "float" } },
      { binding: 15, visibility: C, sampler: { type: "filtering" } }
    ];
    if (hasLights) {
      g1Entries.push({ binding: 0, visibility: C, buffer: { type: "read-only-storage" } });
    }
    if (vsmFilter !== null) {
      g1Entries.push(
        { binding: 2, visibility: C, buffer: { type: "read-only-storage" } },
        { binding: 8, visibility: C, buffer: { type: "uniform" } },
        { binding: 9, visibility: C, buffer: { type: "uniform" } },
        { binding: 10, visibility: C, texture: { sampleType: "depth" } },
        { binding: 16, visibility: C, sampler: { type: "non-filtering" } }
      );
    }
    if (physicalSun) {
      g1Entries.push(
        { binding: 12, visibility: C, buffer: { type: "uniform", minBindingSize: PHYSICAL_ATMOSPHERE_UNIFORM_BYTES } },
        { binding: 14, visibility: C, texture: { sampleType: "float" } },
        { binding: 20, visibility: C, sampler: { type: "filtering" } }
      );
    }
    const requiredLightingBindings = new Set(g1Entries.map((e) => e.binding));
    const group1Layout = this.device.createBindGroupLayout({
      label: `OctahedralImpostorPass/shadeG1-${key}`,
      entries: g1Entries
    });

    const g2Entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: C, texture: { sampleType: "float", viewDimension: "2d-array" } },
      { binding: 1, visibility: C, texture: { sampleType: "float", viewDimension: "2d-array" } },
      { binding: 2, visibility: C, texture: { sampleType: "float", viewDimension: "2d-array" } },
      { binding: 3, visibility: C, sampler: { type: "filtering" } },
      { binding: 4, visibility: C, storageTexture: { access: "write-only", format: "rgba16float" } },
      { binding: 8, visibility: C, texture: { sampleType: "float", viewDimension: "2d-array" } }
    ];
    if (temporal) {
      g2Entries.push(
        { binding: 5, visibility: C, storageTexture: { access: "write-only", format: NATIVE_TEMPORAL_SEED_FORMAT } },
        { binding: 6, visibility: C, storageTexture: { access: "write-only", format: "rgba8unorm" } },
        { binding: 7, visibility: C, storageTexture: { access: "write-only", format: "rgba32uint" } }
      );
    }
    const group2Layout = this.device.createBindGroupLayout({
      label: `OctahedralImpostorPass/shadeG2-${key}`,
      entries: g2Entries
    });

    const layout = this.device.createPipelineLayout({
      label: `OctahedralImpostorPass/shadeLayout-${key}`,
      bindGroupLayouts: [group0Layout, group1Layout, group2Layout]
    });
    const code = octahedralImpostorShadeWgsl({ vsmFilter, temporal, physicalSun, hasLights });
    const mod = this.device.createShaderModule({
      label: `OctahedralImpostorPass/shadeShader-${key}`,
      code
    });
    const pipeline = this.device.createComputePipeline({
      label: `OctahedralImpostorPass/shadePipe-${key}`,
      layout,
      compute: { module: mod, entryPoint: "cs_impostor_shade" }
    });

    const variant: ShadePipelineVariant = {
      pipeline,
      group0Layout,
      group1Layout,
      group2Layout,
      requiredLightingBindings
    };
    this.shadeVariants.set(key, variant);
    return variant;
  }
}
