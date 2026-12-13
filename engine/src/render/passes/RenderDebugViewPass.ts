import type { AmbientOcclusionConsumer } from "../ao/AmbientOcclusionSettings.js";
import { nativeSurfaceDebugMode } from "../../debug/NativeSurfaceDebug.js";
/** 将统一的 Render Debug View 覆盖写入主管线最终 HDR 输入。 */

import type { RenderDebugView } from "../../debug/RenderDebugView.js";
import { RenderDebugView as RenderDebugViewValue } from "../../debug/RenderDebugView.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { CachedRenderPipelineDescriptor } from "../../gpu/GPUDescriptorCaches.js";
import {
  GPU_SHADING_SURFACE_LITE_PROFILE,
  type GpuShadingSurfaceLiteProfile,
  gpuShadingSurfaceNormalPipelineConstants
} from "../../gpu/GpuComputeMaterialAbi.js";
import { GPU_VISIBILITY_DEBUG_SETTINGS_SIZE } from "../../gpu/GpuVisibilityDebugResolve.js";
import {
  NATIVE_TEMPORAL_IDENTITY_FORMAT,
  NATIVE_TEMPORAL_SEED_VIEW_BYTES
} from "../../gpu/FinalPixelAbi.js";
import { GPU_INSTANCE_RECORD_STRIDE } from "../../gpu/GpuInstanceAbi.js";
import type { PackedVisibilityDebugSource } from "./PackedVisibilityPass.js";
import type { XeGtaoPreparedFields } from "../ao/XeGtaoPreparationPass.js";
import type { XeGtaoMainProducts } from "../ao/XeGtaoMainPass.js";
import {
  DEPTH_DEBUG_WGSL,
  ambientOcclusionDebugWgsl,
  xeGtaoIntermediateDebugWgsl,
  MESHLET_ID_DEBUG_WGSL,
  PACKED_VISIBILITY_DEBUG_RESOLVE_WGSL,
  RENDER_DEBUG_VIEW_FORMAT,
  SURFACE_AO_DEBUG_WGSL,
  SURFACE_COLOR_DEBUG_WGSL,
  SURFACE_EMISSIVE_DEBUG_WGSL,
  SURFACE_FLAGS_DEBUG_WGSL,
  NATIVE_TEMPORAL_MASK_DEBUG_WGSL,
  SURFACE_NORMAL_DEBUG_WGSL,
  SURFACE_PBR_DEBUG_WGSL,
  VELOCITY_DEBUG_WGSL,
  VISIBILITY_KEY_DEBUG_WGSL,
  LINEAR_HDR_DEBUG_WGSL,
  nativeSurfaceDebugWgsl
} from "../../shaders/render_debug_view.js";
import { resolveTextureView } from "../RenderTargetViews.js";

export type RenderDebugViewResources = {
  nativeSurface?: ResourceId;
  visibilityKey: ResourceId;
  packedVisibility: PackedVisibilityDebugSource | null;
  depth: ResourceId;
  ambientOcclusion: ResourceId | null;
  aoConsumer?: AmbientOcclusionConsumer;
  aoIntermediates?: {
    prepared: XeGtaoPreparedFields;
    main: XeGtaoMainProducts;
    visibility: { spatial: ResourceId; temporal: ResourceId };
  };
  velocity: ResourceId | null;
  identity?: ResourceId | null;
  seedView?: ResourceId | null;
  instanceRevs?: ResourceId | null;
  sourceInstances?: ResourceId | null;
  gPbr: ResourceId | null;
  gNormal: ResourceId | null;
  gAlbedo: ResourceId | null;
  gEmissive: ResourceId | null;
  surfaceFlags: ResourceId | null;
  temporalMask: ResourceId | null;
  indirectDiffuse: ResourceId | null;
  indirectSpecular: ResourceId | null;
  linearHdr: ResourceId | null;
};

export class RenderDebugViewPass {
  private readonly nativeSurfacePipelines = new Map<number, CachedRenderPipelineDescriptor>();
  async preparePipelines(
    view: RenderDebugView,
    ambientOcclusion: boolean,
    aoConsumer: AmbientOcclusionConsumer = "scalar"
  ): Promise<void> {
    await this.graphics.render_pipelines.prepare(
      this.selectPipeline(view, ambientOcclusion, true, aoConsumer)
    );
  }

  private selectPipeline(
    view: RenderDebugView,
    ambientOcclusion: boolean,
    packed: boolean,
    aoConsumer: AmbientOcclusionConsumer = "scalar"
  ): CachedRenderPipelineDescriptor {
    const nativeMode = nativeSurfaceDebugMode(view);
    if (nativeMode !== 0) {
      let pipeline = this.nativeSurfacePipelines.get(nativeMode);
      if (!pipeline) {
        pipeline = createPipeline(`Render debug/Native Surface ${nativeMode}`, nativeSurfaceDebugWgsl(nativeMode), [floatTextureEntry(0), depthTextureEntry(1), uniformEntry(2)]);
        this.nativeSurfacePipelines.set(nativeMode, pipeline);
      }
      return pipeline;
    }
    if (aoConsumer !== "directional" && ambientOcclusion && this.scalarAoPipelines.has(view)) {
      return this.scalarAoPipelines.get(view)!;
    }
    const pipeline =
      view === RenderDebugViewValue.AmbientOcclusion && !ambientOcclusion
        ? this.inactiveAmbientOcclusionPipeline
        : view === RenderDebugViewValue.MeshletId && packed
          ? this.meshletIdPipeline
          : packed &&
              (view === RenderDebugViewValue.VisibilityKey || view === RenderDebugViewValue.MaterialId)
            ? this.packedVisibilityPipeline
            : this.pipelines.get(view);
    if (!pipeline) {
      throw new Error(`RenderDebugViewPass cannot render '${view}'`);
    }
    return pipeline;
  }
  private readonly scalarAoPipelines = new Map<RenderDebugView, CachedRenderPipelineDescriptor>();
  private readonly pipelines: ReadonlyMap<RenderDebugView, CachedRenderPipelineDescriptor>;
  private readonly packedVisibilityPipeline: CachedRenderPipelineDescriptor;
  private readonly meshletIdPipeline: CachedRenderPipelineDescriptor;
  private readonly inactiveAmbientOcclusionPipeline: CachedRenderPipelineDescriptor;
  private dummyIdentity?: GPUTexture;
  private dummySeedView?: GPUBuffer;
  private dummyInstanceRevs?: GPUBuffer;
  private dummySourceInstances?: GPUBuffer;

  constructor(
    private readonly graphics: GraphicsContext,
    surfaceProfile: GpuShadingSurfaceLiteProfile = GPU_SHADING_SURFACE_LITE_PROFILE
  ) {
    if (graphics.device === null) {
      throw new Error("RenderDebugViewPass: GraphicsContext has no device");
    }
    this.scalarAoPipelines.set(
      RenderDebugViewValue.AmbientOcclusion,
      createPipeline("Render debug/Scalar AO", ambientOcclusionDebugWgsl(true, false), [
        floatTextureEntry(0),
        depthTextureEntry(1),
        uniformEntry(2)
      ])
    );
    for (const { view, mode, mip } of aoDiagnosticModes) {
      this.scalarAoPipelines.set(
        view,
        createPipeline(`Render debug/V3 scalar ${view}`, xeGtaoIntermediateDebugWgsl(mode, mip, false), [
          mode === "normal" || mode === "edges" ? uintTextureEntry(0) : floatTextureEntry(0),
          depthTextureEntry(1),
          uniformEntry(2)
        ])
      );
    }
    this.pipelines = new Map([
      ...aoDiagnosticModes.map(
        ({ view, mode, mip }) =>
          [
            view,
            createPipeline(`Render debug/${view}`, xeGtaoIntermediateDebugWgsl(mode, mip), [
              mode === "normal" || mode === "raw" || mode === "edges"
                ? uintTextureEntry(0)
                : floatTextureEntry(0),
              depthTextureEntry(1),
              uniformEntry(2)
            ])
          ] as [RenderDebugView, CachedRenderPipelineDescriptor]
      ),
      [
        RenderDebugViewValue.AmbientOcclusion,
        createPipeline("Render debug/Screen AO", ambientOcclusionDebugWgsl(true), [
          uintTextureEntry(0),
          depthTextureEntry(1),
          uniformEntry(2)
        ])
      ],
      [
        RenderDebugViewValue.VisibilityKey,
        createPipeline(
          "Render debug/Visibility key",
          VISIBILITY_KEY_DEBUG_WGSL,
          [uintTextureEntry(0), uintTextureEntry(1), uniformEntry(2)],
          surfaceProfile
        )
      ],
      [
        RenderDebugViewValue.Depth,
        createPipeline(
          "Render debug/Reverse-Z depth",
          DEPTH_DEBUG_WGSL,
          [depthTextureEntry(0), uniformEntry(1)],
          surfaceProfile
        )
      ],
      [
        RenderDebugViewValue.Velocity,
        createPipeline(
          "Render debug/Velocity",
          VELOCITY_DEBUG_WGSL,
          [
            uintTextureEntry(0),
            floatTextureEntry(1),
            depthTextureEntry(2),
            uniformEntry(3),
            uintTextureEntry(4),
            uniformEntry(5, NATIVE_TEMPORAL_SEED_VIEW_BYTES),
            storageBufferEntry(6),
            storageBufferEntry(7)
          ],
          surfaceProfile
        )
      ],
      [
        RenderDebugViewValue.BaseColor,
        createPipeline(
          "Render debug/Base color",
          SURFACE_COLOR_DEBUG_WGSL,
          [floatTextureEntry(0), uintTextureEntry(1), depthTextureEntry(2), uniformEntry(3)],
          surfaceProfile
        )
      ],
      [
        RenderDebugViewValue.ShadingNormal,
        createPipeline(
          "Render debug/Shading normal",
          SURFACE_NORMAL_DEBUG_WGSL,
          [uintTextureEntry(0), uintTextureEntry(1), depthTextureEntry(2), uniformEntry(3)],
          surfaceProfile
        )
      ],
      [
        RenderDebugViewValue.Metallic,
        createPipeline(
          "Render debug/Metallic",
          SURFACE_PBR_DEBUG_WGSL,
          [
            uintTextureEntry(0),
            uintTextureEntry(1),
            depthTextureEntry(2),
            uniformEntry(3),
            uniformEntry(4, 16)
          ],
          surfaceProfile
        )
      ],
      [
        RenderDebugViewValue.Roughness,
        createPipeline(
          "Render debug/Roughness",
          SURFACE_PBR_DEBUG_WGSL,
          [
            uintTextureEntry(0),
            uintTextureEntry(1),
            depthTextureEntry(2),
            uniformEntry(3),
            uniformEntry(4, 16)
          ],
          surfaceProfile
        )
      ],
      [
        RenderDebugViewValue.Occlusion,
        createPipeline(
          "Render debug/Occlusion",
          SURFACE_AO_DEBUG_WGSL,
          [floatTextureEntry(0), uintTextureEntry(1), depthTextureEntry(2), uniformEntry(3)],
          surfaceProfile
        )
      ],
      [
        RenderDebugViewValue.Emissive,
        createPipeline(
          "Render debug/Emissive",
          SURFACE_EMISSIVE_DEBUG_WGSL,
          [uintTextureEntry(0), uintTextureEntry(1), depthTextureEntry(2), uniformEntry(3)],
          surfaceProfile
        )
      ],
      [
        RenderDebugViewValue.MaterialId,
        createPipeline(
          "Render debug/Material ID",
          SURFACE_FLAGS_DEBUG_WGSL,
          [uintTextureEntry(0), depthTextureEntry(1), uniformEntry(2), uniformEntry(3, 16)],
          surfaceProfile
        )
      ],
      [
        RenderDebugViewValue.HistoryValidity,
        createPipeline(
          "Render debug/History validity",
          NATIVE_TEMPORAL_MASK_DEBUG_WGSL,
          [floatTextureEntry(0), depthTextureEntry(1), uniformEntry(2), uniformEntry(3, 16)],
          surfaceProfile
        )
      ],
      [
        RenderDebugViewValue.Reactive,
        createPipeline(
          "Render debug/Reactive",
          NATIVE_TEMPORAL_MASK_DEBUG_WGSL,
          [floatTextureEntry(0), depthTextureEntry(1), uniformEntry(2), uniformEntry(3, 16)],
          surfaceProfile
        )
      ],
      [
        RenderDebugViewValue.IndirectDiffuse,
        createPipeline("Render debug/Diffuse IBL", LINEAR_HDR_DEBUG_WGSL, [
          floatTextureEntry(0),
          uniformEntry(1)
        ])
      ],
      [
        RenderDebugViewValue.IndirectSpecular,
        createPipeline("Render debug/Specular IBL", LINEAR_HDR_DEBUG_WGSL, [
          floatTextureEntry(0),
          uniformEntry(1)
        ])
      ],
      [
        RenderDebugViewValue.LinearHdr,
        createPipeline("Render debug/Linear HDR", LINEAR_HDR_DEBUG_WGSL, [
          floatTextureEntry(0),
          uniformEntry(1)
        ])
      ]
    ]);
    this.packedVisibilityPipeline = createPipeline(
      "Render debug/Packed Visibility resolve",
      PACKED_VISIBILITY_DEBUG_RESOLVE_WGSL,
      [
        uintTextureEntry(0),
        storageBufferEntry(1),
        storageBufferEntry(2),
        uniformEntry(3, GPU_VISIBILITY_DEBUG_SETTINGS_SIZE),
        storageBufferEntry(4), storageBufferEntry(5)
      ],
      surfaceProfile
    );
    this.meshletIdPipeline = createPipeline(
      "Render debug/Meshlet ID",
      MESHLET_ID_DEBUG_WGSL,
      [uintTextureEntry(0), storageBufferEntry(1), uniformEntry(2, 16)],
      surfaceProfile
    );
    this.inactiveAmbientOcclusionPipeline = createPipeline(
      "Render debug/Screen AO inactive",
      ambientOcclusionDebugWgsl(false),
      [depthTextureEntry(0), uniformEntry(1)]
    );
  }

  addToGraph(
    graph: FrameGraph,
    view: RenderDebugView,
    resources: RenderDebugViewResources,
    outputWidth: number,
    outputHeight: number
  ): ResourceId {
    const packedVisibility =
      (view === RenderDebugViewValue.VisibilityKey ||
        view === RenderDebugViewValue.MeshletId ||
        view === RenderDebugViewValue.MaterialId) &&
      resources.packedVisibility !== null
        ? resources.packedVisibility
        : null;
    if (view === RenderDebugViewValue.MeshletId && packedVisibility === null) {
      throw new Error("Meshlet ID debug view requires Packed Visibility work");
    }
    const pipeline = this.selectPipeline(
      view,
      resources.ambientOcclusion !== null,
      packedVisibility !== null,
      resources.aoConsumer
    );
    if (pipeline === undefined) {
      throw new Error(`RenderDebugViewPass cannot render '${view}'`);
    }
    const inputIds = inputResourceIds(view, resources, packedVisibility !== null);
    let output = -1;
    const builder = graph.add(
      `Render debug/${view}`,
      {
        outputWidth,
        outputHeight,
        packedVisibility,
        packedMaterialOnly: view === RenderDebugViewValue.MaterialId,
        meshletId: view === RenderDebugViewValue.MeshletId
      },
      (data, resolved, context) => {
        const command = requireGPUCommandContext(context.encoder);
        const lookup = data.packedVisibility?.resolve() ?? null;
        const settings = command.allocateTransientBufferAndLoad(
          new Uint32Array(
            data.meshletId || lookup === null
              ? [data.outputWidth, data.outputHeight, 0, 0]
              : [
                  data.outputWidth,
                  data.outputHeight,
                  lookup.meshletRecordCount,
                  lookup.instanceCount,
                  lookup.geometryRecordCount,
                  lookup.materialCapacity,
                  data.packedMaterialOnly ? 1 : 0,
                  0
                ]
          ).buffer,
          GPUBufferUsage.UNIFORM
        );
        const bindings: GPUBindingResource[] = inputIds.map((id) => resolveTextureView(resolved.get(id)));
        if (data.meshletId && lookup !== null) {
          bindings.push({ buffer: lookup.residentClusters });
        } else if (lookup !== null) {
          bindings.push({ buffer: lookup.residentClusters }, { buffer: lookup.materials });
        }
        bindings.push({ buffer: settings });
        if (view === RenderDebugViewValue.Velocity) {
          const dummies = this.obtainVelocityDummies();
          bindings.push(
            resources.identity != null ? resolveTextureView(resolved.get(resources.identity)) : dummies.identityView,
            {
              buffer:
                resources.seedView != null ? (resolved.get(resources.seedView) as GPUBuffer) : dummies.seedView,
              size: NATIVE_TEMPORAL_SEED_VIEW_BYTES
            },
            {
              buffer:
                resources.instanceRevs != null
                  ? (resolved.get(resources.instanceRevs) as GPUBuffer)
                  : dummies.instanceRevs
            },
            {
              buffer:
                resources.sourceInstances != null
                  ? (resolved.get(resources.sourceInstances) as GPUBuffer)
                  : dummies.sourceInstances
            }
          );
        }
        if (lookup && !data.meshletId) bindings.push({ buffer: lookup.instances }, { buffer: lookup.meshletWork });
        const mode = nativeSurfaceDebugMode(view) === 0 ? debugMode(view) : null;
        if (mode !== null) {
          const modeBuffer = command.allocateTransientBufferAndLoad(
            new Uint32Array([mode, 0, 0, 0]).buffer,
            GPUBufferUsage.UNIFORM
          );
          bindings.push({ buffer: modeBuffer });
        }
        const pass = command.constructRenderPass(
          {
            prepared: true,
            label: `Render debug/${view}`,
            pipeline,
            bindings: [bindings],
            colorAttachments: [
              {
                view: resolveTextureView(resolved.get(output)),
                clearValue: { r: 0, g: 0, b: 0, a: 1 },
                loadOp: "clear",
                storeOp: "store"
              }
            ]
          },
          222
        );
        pass.draw(3, 1, 0, 0);
        pass.end();
      }
    );
    for (const input of inputIds) builder.read(input);
    if (view === RenderDebugViewValue.Velocity) {
      if (resources.identity != null) builder.read(resources.identity);
      if (resources.seedView != null) builder.read(resources.seedView);
      if (resources.instanceRevs != null) builder.read(resources.instanceRevs);
      if (resources.sourceInstances != null) builder.read(resources.sourceInstances);
    }
    output = builder.create(`Render debug/${view} output`, {
      kind: "transient_texture",
      label: `Render debug/${view} rgba16float`,
      width: outputWidth,
      height: outputHeight,
      format: RENDER_DEBUG_VIEW_FORMAT,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT
    });
    return output;
  }

  private obtainVelocityDummies(): {
    identityView: GPUTextureView;
    seedView: GPUBuffer;
    instanceRevs: GPUBuffer;
    sourceInstances: GPUBuffer;
  } {
    const device = this.graphics.device!;
    if (!this.dummyIdentity) {
      this.dummyIdentity = device.createTexture({
        label: "RenderDebugView/dummy identity",
        size: [1, 1],
        format: NATIVE_TEMPORAL_IDENTITY_FORMAT,
        usage: GPUTextureUsage.TEXTURE_BINDING
      });
      this.graphics.resource_accounting.trackTexture(this.dummyIdentity, 4, "RenderDebugViewPass", "profiler");
      this.dummySeedView = device.createBuffer({
        label: "RenderDebugView/dummy seed view",
        size: NATIVE_TEMPORAL_SEED_VIEW_BYTES,
        usage: GPUBufferUsage.UNIFORM
      });
      this.graphics.resource_accounting.trackBuffer(this.dummySeedView, "RenderDebugViewPass", "profiler");
      this.dummyInstanceRevs = device.createBuffer({
        label: "RenderDebugView/dummy instance revs",
        size: 16,
        usage: GPUBufferUsage.STORAGE
      });
      this.graphics.resource_accounting.trackBuffer(this.dummyInstanceRevs, "RenderDebugViewPass", "profiler");
      this.dummySourceInstances = device.createBuffer({
        label: "RenderDebugView/dummy source instances",
        size: GPU_INSTANCE_RECORD_STRIDE,
        usage: GPUBufferUsage.STORAGE
      });
      this.graphics.resource_accounting.trackBuffer(this.dummySourceInstances, "RenderDebugViewPass", "profiler");
    }
    return {
      identityView: this.dummyIdentity.createView(),
      seedView: this.dummySeedView!,
      instanceRevs: this.dummyInstanceRevs!,
      sourceInstances: this.dummySourceInstances!
    };
  }

  destroy(): void {
    for (const res of [
      this.dummyIdentity,
      this.dummySeedView,
      this.dummyInstanceRevs,
      this.dummySourceInstances
    ]) {
      this.graphics.resource_accounting.destroyedPhysical(res);
      res?.destroy();
    }
    this.dummyIdentity = undefined;
    this.dummySeedView = undefined;
    this.dummyInstanceRevs = undefined;
    this.dummySourceInstances = undefined;
  }
}

function inputResourceIds(
  view: RenderDebugView,
  resources: RenderDebugViewResources,
  packedVisibility: boolean
): ResourceId[] {
  if (nativeSurfaceDebugMode(view) !== 0) {
    if (resources.nativeSurface === undefined) throw new Error("Native debug requires the real opaque Surface output");
    return [resources.nativeSurface, resources.depth];
  }
  const diagnostic = aoDiagnosticModes.find((entry) => entry.view === view);
  if (diagnostic) {
    const products = resources.aoIntermediates;
    if (!products) {
      throw new Error(`RenderDebugViewPass '${view}' requires enabled XeGTAO`);
    }
    const source =
      view === RenderDebugViewValue.AoSpatial
        ? products.visibility.spatial
        : view === RenderDebugViewValue.AoTemporal
          ? products.visibility.temporal
          : diagnostic.mode === "raw"
            ? products.main.rawAo
            : diagnostic.mode === "edges"
              ? products.main.guide
              : diagnostic.mode === "normal"
                ? products.main.guide
                : products.prepared.viewDepth;
    return [source, resources.depth];
  }
  switch (view) {
    case RenderDebugViewValue.VisibilityKey:
    case RenderDebugViewValue.MeshletId:
      return [resources.visibilityKey];
    case RenderDebugViewValue.MaterialId:
      return packedVisibility ? [resources.visibilityKey] : [resources.visibilityKey, resources.depth];
    case RenderDebugViewValue.Depth:
      return [resources.depth];
    case RenderDebugViewValue.AmbientOcclusion:
      return resources.ambientOcclusion === null
        ? [resources.depth]
        : [resources.ambientOcclusion, resources.depth];
    case RenderDebugViewValue.Velocity:
      if (resources.velocity === null) {
        throw new Error("RenderDebugViewPass requires a velocity resource");
      }
      return [resources.velocity, requireOptionalTexture(view, resources.temporalMask), resources.depth];
    case RenderDebugViewValue.BaseColor:
    case RenderDebugViewValue.Occlusion:
      return [
        requireOptionalTexture(view, resources.gAlbedo),
        requireSurfaceMetadata(view, resources),
        resources.depth
      ];
    case RenderDebugViewValue.ShadingNormal:
      return [
        requireOptionalTexture(view, resources.gNormal),
        requireSurfaceMetadata(view, resources),
        resources.depth
      ];
    case RenderDebugViewValue.Metallic:
    case RenderDebugViewValue.Roughness:
      return [
        requireOptionalTexture(view, resources.gPbr),
        requireSurfaceMetadata(view, resources),
        resources.depth
      ];
    case RenderDebugViewValue.Emissive:
      return [
        requireOptionalTexture(view, resources.gEmissive),
        requireSurfaceMetadata(view, resources),
        resources.depth
      ];
    case RenderDebugViewValue.HistoryValidity:
    case RenderDebugViewValue.Reactive:
      return [requireOptionalTexture(view, resources.temporalMask), resources.depth];
    case RenderDebugViewValue.IndirectDiffuse:
      return [requireOptionalTexture(view, resources.indirectDiffuse)];
    case RenderDebugViewValue.IndirectSpecular:
      return [requireOptionalTexture(view, resources.indirectSpecular)];
    case RenderDebugViewValue.LinearHdr:
      return [requireOptionalTexture(view, resources.linearHdr)];
    default:
      throw new Error(`RenderDebugViewPass has no resource contract for '${view}'`);
  }
}

const aoDiagnosticModes: readonly {
  view: RenderDebugView;
  mode: "raw" | "edges" | "normal" | "depth";
  mip: number;
}[] = [
  { view: RenderDebugViewValue.AoSpatial, mode: "raw", mip: 0 },
  { view: RenderDebugViewValue.AoTemporal, mode: "raw", mip: 0 },
  { view: RenderDebugViewValue.AoRaw, mode: "raw", mip: 0 },
  { view: RenderDebugViewValue.AoEdges, mode: "edges", mip: 0 },
  { view: RenderDebugViewValue.AoNormal, mode: "normal", mip: 0 },
  { view: RenderDebugViewValue.AoViewDepth, mode: "depth", mip: 0 },
  { view: RenderDebugViewValue.AoDepthMip1, mode: "depth", mip: 1 },
  { view: RenderDebugViewValue.AoDepthMip2, mode: "depth", mip: 2 },
  { view: RenderDebugViewValue.AoDepthMip3, mode: "depth", mip: 3 },
  { view: RenderDebugViewValue.AoDepthMip4, mode: "depth", mip: 4 }
];

function requireOptionalTexture(view: RenderDebugView, resource: ResourceId | null): ResourceId {
  if (resource === null) throw new Error(`RenderDebugViewPass requires '${view}' producer output`);
  return resource;
}

function createPipeline(
  label: string,
  code: string,
  entries: GPUBindGroupLayoutEntry[],
  surfaceProfile?: GpuShadingSurfaceLiteProfile
): CachedRenderPipelineDescriptor {
  const module = { label, code };
  const constants = code.includes("EENGINE_SURFACE_NORMAL_MAX_VALUE")
    ? gpuShadingSurfaceNormalPipelineConstants(
        surfaceProfile?.normalEncoding ?? GPU_SHADING_SURFACE_LITE_PROFILE.normalEncoding
      )
    : undefined;
  return {
    label,
    layout: {
      label: `${label} layout`,
      bindGroupLayouts: [{ label: `${label} group0`, entries }]
    },
    vertex: { module, entryPoint: "vs_main" },
    fragment: {
      module,
      entryPoint: "fs_main",
      ...(constants === undefined ? {} : { constants }),
      targets: [{ format: RENDER_DEBUG_VIEW_FORMAT }]
    },
    primitive: { topology: "triangle-list", cullMode: "none" }
  };
}

function uintTextureEntry(binding: number): GPUBindGroupLayoutEntry {
  return {
    binding,
    visibility: GPUShaderStage.FRAGMENT,
    texture: { sampleType: "uint", viewDimension: "2d" }
  };
}

function floatTextureEntry(binding: number): GPUBindGroupLayoutEntry {
  return {
    binding,
    visibility: GPUShaderStage.FRAGMENT,
    texture: { sampleType: "unfilterable-float", viewDimension: "2d" }
  };
}

function depthTextureEntry(binding: number): GPUBindGroupLayoutEntry {
  return {
    binding,
    visibility: GPUShaderStage.FRAGMENT,
    texture: { sampleType: "depth", viewDimension: "2d" }
  };
}

function uniformEntry(binding: number, minBindingSize?: number): GPUBindGroupLayoutEntry {
  return {
    binding,
    visibility: GPUShaderStage.FRAGMENT,
    buffer: { type: "uniform", minBindingSize }
  };
}

function debugMode(view: RenderDebugView): number | null {
  switch (view) {
    case RenderDebugViewValue.Metallic:
      return 0;
    case RenderDebugViewValue.Roughness:
    case RenderDebugViewValue.HistoryValidity:
      return 1;
    case RenderDebugViewValue.Reactive:
      return 2;
    default:
      return null;
  }
}

function requireSurfaceMetadata(view: RenderDebugView, resources: RenderDebugViewResources): ResourceId {
  if (resources.surfaceFlags === null) {
    throw new Error(`RenderDebugViewPass requires '${view}' SurfaceLite metadata`);
  }
  return resources.surfaceFlags;
}

function storageBufferEntry(binding: number): GPUBindGroupLayoutEntry {
  return {
    binding,
    visibility: GPUShaderStage.FRAGMENT,
    buffer: { type: "read-only-storage" }
  };
}

function requireGPUCommandContext(value: unknown): GPUCommandContext {
  if (
    value &&
    typeof value === "object" &&
    "isGPUCommandContext" in value &&
    (value as { isGPUCommandContext?: unknown }).isGPUCommandContext === true &&
    "constructRenderPass" in value
  ) {
    return value as GPUCommandContext;
  }
  throw new Error("RenderDebugViewPass requires GPUCommandContext");
}
