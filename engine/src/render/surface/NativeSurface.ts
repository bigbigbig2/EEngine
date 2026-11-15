import { beginNativeComputePass, beginNativeRenderPass } from "../../devtools/NativeScopes.js";
import { NATIVE_SURFACE_DEBUG_WORDS } from "../../debug/NativeSurfaceDebug.js";
import {
  PHYSICAL_LIGHTING_DIAGNOSTICS,
  type PhysicalLightingDiagnostic
} from "../environment/PhysicalEnvironmentState.js";
import { VSM_PROJECTION_CONSTANT_BYTES } from "../../gpu/GpuVsmProjectionAbi.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import { sssrReceiverBytes, type SssrLobeCount } from "../reflections/SssrAbi.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import type { ResourceHandle } from "../../gpu/ResourceAccounting.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import { recordNativeFact } from "../../devtools/NativeScopes.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import { NATIVE_SURFACE_SEED_WGSL } from "../../shaders/native_surface_seed.js";
import { NATIVE_SURFACE_RESOLVE_WGSL } from "../../shaders/native_surface_resolve.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { resolveGpuEncoder } from "../../framegraph/FrameGraph.js";
import type { GpuNativeMaterialPublication } from "../../gpu/GpuNativeMaterialPublication.js";
import { VIEW_GEOMETRY_CONTROL_OFFSETS } from "../../gpu/ViewGeometryAbi.js";
import {
  NATIVE_SURFACE_SETTINGS_BYTES
} from "../../shaders/native_surface.js";
import {
  NATIVE_TEMPORAL_SEED_VIEW_BYTES,
  FINAL_PIXEL_LIGHTING_RANGES_BYTES
} from "../../gpu/FinalPixelAbi.js";
import { PACKED_CAMERA_TYPE } from "../../shaders/packed_camera.js";
import { NativeExecutionBins } from "./NativeExecutionBins.js";
import { NativeExecutionTiles, type NativeExecutionTileFrame } from "./NativeExecutionTiles.js";
import { OpaqueDirectionalLightPass } from "../lighting/OpaqueDirectionalLightPass.js";
import type { AppearanceProgramDescriptor } from "../../gpu/AppearanceProgramRegistry.js";

export interface NativeSurfaceGeometry {
  readonly completion: GPUBuffer;
  readonly residentClusters: GPUBuffer;
  readonly instances: GPUBuffer;
  readonly banks: readonly [GPUBuffer, GPUBuffer, GPUBuffer, GPUBuffer];
}

export interface NativeSurfaceRoute {
  readonly programIndex: number;
  readonly bindingSet: number;
  readonly materialEntries: readonly GPUBindGroupEntry[];
  /** Validated dynamic/nonlocal inputs in native program input order; geometry slots are ignored. */
  readonly frameInputs: Float32Array<ArrayBuffer>;
  readonly unlit: boolean;
}

export interface NativeSurfaceFrame {
  readonly diagnostic?: { readonly mode: number; readonly source: number; readonly borders: boolean };
  readonly giDebug?: boolean;
  readonly virtualFeedback?: GPUBuffer;
  readonly reflections?: {
    readonly receivers: GPUBuffer;
    readonly maxAlpha: number;
    readonly lobeCount: SssrLobeCount;
  };
  readonly width: number;
  readonly height: number;
  readonly generation: number;
  /** Production queue generation is GPU-authored; no CPU control readback. */
  readonly generationSource?: GPUBuffer;
  readonly frameIndex: number;
  /** Selected lobe only; reuses the existing view uniform, not a sidecar. */
  readonly lightingDiagnostic?: PhysicalLightingDiagnostic;
  readonly cameraPosition: readonly [number, number, number];
  /** GPU radiometry product; COPY_SRC enables a 4-byte GPU copy into frame uniforms. */
  readonly preExposure: GPUBuffer;
  readonly viewMatrix: ArrayLike<number>;
  /** Current jittered GPU camera publication, copied into the Native uniform. */
  readonly camera: GPUBuffer;
  /** Optional FrameGraph-owned final HDR. Surface never destroys a borrowed output. */
  readonly output?: GPUTexture;
  readonly directional?: GPUTexture;
  readonly visibility: GPUTexture;
  readonly depth: GPUTexture;
  /** Optional provider-owned pre-exposed HDR initialization image. Default is black. */
  readonly background?: GPUTexture;
  readonly geometry: NativeSurfaceGeometry;
  readonly publication: GpuNativeMaterialPublication;
  /** Lighting group entries use native_surface.ts bindings 0..11, including real AO and VSM. */
  readonly lightingEntries: readonly GPUBindGroupEntry[];
  /** Unique (programIndex, bindingSet) resources, never one route per material instance. */
  readonly routes: readonly NativeSurfaceRoute[];
  /** Demanded Temporal input. Owned by the Aux owner, not by NativeSurface. */
  readonly reactive?: GPUTexture;
  /** Temporal owns production Seed outputs and successful-submit view roles. */
  readonly temporal?: {
    readonly seed: GPUTexture;
    readonly identity: GPUTexture;
    readonly viewBuffer: GPUBuffer;
  };
}

export interface NativeSurfaceGraphProducts {
  readonly hdr: ResourceId;
  /** Written resource version, suitable for the subsequent Temporal read. */
  readonly reactive?: ResourceId;
  readonly seed?: ResourceId;
  readonly identity?: ResourceId;
}

interface RouteState {
  readonly resolveView?: GPUBuffer;
  readonly lowPipeline?: GPUComputePipeline;
  readonly lowGroups?: readonly GPUBindGroup[];
  readonly resolveGroup?: GPUBindGroup;
  readonly pipeline: GPUComputePipeline;
  readonly groups: readonly GPUBindGroup[];
  readonly constants: GPUBuffer;
  readonly inputs: GPUBuffer;
  readonly feedback?: { readonly layout: GPUBindGroupLayout; readonly entries: readonly GPUBindGroupEntry[] };
}

interface ExtentState {
  readonly seedGroup?: GPUBindGroup;
  readonly geometry: NativeSurfaceGeometry;
  readonly visibility: GPUTexture;
  readonly directional?: GPUTexture;
  readonly directionalProfile?: NonNullable<AppearanceProgramDescriptor["opaqueDirectional"]>;
  readonly directionalLighting: readonly GPUBindGroupEntry[];
  readonly allocation: ExtentAllocation;
  readonly width: number;
  readonly height: number;
  readonly publication: GpuNativeMaterialPublication;
  readonly bins: NativeExecutionBins;
  readonly hdr: GPUTexture;
  readonly ownsHdr: boolean;
  readonly settings: GPUBuffer;
  readonly shadingView: GPUBuffer;
  readonly preExposure: GPUBuffer;
  readonly camera: GPUBuffer;
  readonly resources: GPUBuffer[];
  readonly generationSource?: GPUBuffer;
  readonly routes: RouteState[];
  readonly identity: readonly unknown[];
  readonly background: GPUTexture | undefined;
  readonly reactive: GPUTexture | undefined;
  readonly reflectionReceivers?: GPUBuffer;
  readonly reflectionBytes: number;
}

/** Storage depends on extent/code, while frame products are late-bound. References
 * include submitted binding snapshots until their actual completion fences. */
interface ExtentAllocation {
  readonly lowColor?: GPUTexture;
  readonly borrowedDirectional: boolean;
  readonly directionalSettings?: GPUBuffer;
  readonly ownedDirectional?: GPUTexture;
  readonly width: number;
  readonly height: number;
  readonly publication: GpuNativeMaterialPublication;
  readonly borrowedOutput: boolean;
  readonly bins: NativeExecutionBins;
  readonly settings: GPUBuffer;
  readonly shadingView: GPUBuffer;
  readonly resources: GPUBuffer[];
  readonly routeBuffers: ReadonlyArray<Readonly<{ constants: GPUBuffer; inputs: GPUBuffer; resolveView?: GPUBuffer }>>;
  readonly ownedHdr: GPUTexture | null;
  references: number;
}

/**
 * Native opaque production owner. It borrows
 * Geometry/material/Lighting resources, owns HDR/execution scratch and submits
 * nothing. RendererCore owns lifecycle; FrameProgram binds the macro products.
 * Publication readiness/commit is independent; aborting a frame cannot publish
 * a candidate or advance Temporal history. Stable resource identities reuse
 * pipelines, groups and scratch. Resize/rebind retires against the last fence.
 */
export class NativeSurface {
  private resolvePipeline?: PreparedComputePipeline;
  private readonly seedPipeline?: PreparedComputePipeline;
  private readonly bindGroups = new GpuBindGroupCache();
  readonly tiles: NativeExecutionTiles;
  readonly directional: OpaqueDirectionalLightPass;
  private directionalEncoded = false;
  get ready(): Promise<void> {
    return Promise.all([this.tiles.ready, this.seedPipeline?.prepare()]).then(() => undefined);
  }
  async preparePipelines(background: boolean, publication?: GpuNativeMaterialPublication): Promise<void> {
    await this.ready;
    if (publication) {
      await this.prepareDirectionalPipelines(publication);
    }
  }
  private async prepareDirectionalPipelines(publication: GpuNativeMaterialPublication): Promise<void> {
    if (publication.bins.some((bin) => bin.lowRate)) {
      this.resolvePipeline ??= new PreparedComputePipeline(this.device, {
        label: "NativeSurface/2x2 resolve",
        layout: "auto",
        compute: {
          module: this.device.createShaderModule({ code: NATIVE_SURFACE_RESOLVE_WGSL }),
          entryPoint: "main"
        }
      });
      await this.resolvePipeline.prepare();
    }
    for (const profile of publication.opaqueDirectionalProfiles) {
      await this.directional.prepare(profile.filter, profile.clouds);
    }
  }
  private neutralEntries: readonly GPUBindGroupEntry[] | null = null;
  private neutralEnvironmentEntries: readonly GPUBindGroupEntry[] | null = null;
  private neutralEnvironmentTexture: GPUTexture | null = null;
  private neutralSourceBuffers: readonly GPUBuffer[] | null = null;
  private neutralBuffers: readonly GPUBuffer[] = [];
  private neutralTextures: readonly GPUTexture[] = [];
  private state: ExtentState | null = null;
  private readonly roleStates: ExtentState[] = [];
  private preparedState: ExtentState | null = null;
  private prepared = false;
  private preparing = false;
  private prepareEpoch = 0;
  private encoded = false;
  private destroyed = false;
  private lastCompletion: Promise<void> = Promise.resolve();
  private readonly retired = new Map<ExtentState, number>();
  // Attachment changes replace bind groups, not the ordered GPU scratch queue.
  // References include submitted retired states until their exact fences settle.
  private readonly accountingHandles = new Map<GPUBuffer | GPUTexture, ResourceHandle>();

  constructor(
    private readonly device: GPUDevice,
    private readonly reactive = false,
    private readonly graphics?: GraphicsContext,
    /** Publish the HDR and Temporal seed/identity products used by reconstruction. */
    private readonly finalPixel = false,
    programs?: NativeSurface
  ) {
    if (finalPixel) {
      if (!reactive || device.limits.maxStorageTexturesPerShaderStage < 4 ||
          device.limits.maxStorageBuffersPerShaderStage < 8) {
        throw new RangeError("Exact HDR/Seed requires four storage textures and eight storage buffers");
      }
      this.seedPipeline = programs?.seedPipeline ?? new PreparedComputePipeline(device, {
        label: "NativeSurface/full pixel Seed",
        layout: "auto",
        compute: {
          module: device.createShaderModule({ code: NATIVE_SURFACE_SEED_WGSL }),
          entryPoint: "main"
        }
      });
    }
    this.tiles = new NativeExecutionTiles(device, finalPixel, graphics, programs?.tiles);
    this.directional = new OpaqueDirectionalLightPass(device);
    void device.lost.then(() => this.destroy());
  }

  get neutralLightingEntries(): readonly GPUBindGroupEntry[] {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate provider defaults after teardown");
    }
    if (this.neutralEntries !== null) {
      return this.neutralEntries;
    }
    const shadowConstants = this.device.createBuffer({
      label: "NativeSurface/disabled VSM constants",
      size: VSM_PROJECTION_CONSTANT_BYTES,
      usage: GPUBufferUsage.UNIFORM
    });
    const shadowVisibility = this.device.createTexture({
      label: "NativeSurface/disabled VSM atlas",
      size: [1, 1],
      format: "depth32float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT
    });
    const sampler = this.device.createSampler({ label: "NativeSurface/VSM point sampler" });
    this.neutralBuffers = [shadowConstants];
    this.neutralBuffers.forEach((buffer) => this.track(buffer, "buffer", buffer.size));
    this.track(shadowVisibility, "texture", 4);
    this.neutralTextures = [shadowVisibility];
    this.neutralEntries = [
      { binding: 8, resource: { buffer: shadowConstants } },
      { binding: 10, resource: createNativeTextureView(shadowVisibility) },
      { binding: 16, resource: sampler }
    ];
    return this.neutralEntries;
  }

  /** Absent environment radiance contributes exactly zero to every IBL lobe.
   * The same zero texel supplies diffuse/specular/DFG; no convolution is needed. */
  get absentEnvironmentSpecular(): GPUTexture {
    void this.absentEnvironmentEntries;
    return this.neutralEnvironmentTexture!;
  }
  get absentEnvironmentEntries(): readonly GPUBindGroupEntry[] {
    if (this.destroyed) {
      throw new Error("NativeSurface cannot allocate provider defaults after teardown");
    }
    if (this.neutralEnvironmentEntries !== null) {
      return this.neutralEnvironmentEntries;
    }
    const texture = this.device.createTexture({
      label: "NativeSurface/absent environment radiance",
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING
    });
    this.neutralEnvironmentTexture = texture;
    this.track(texture, "texture", 8);
    const view = createNativeTextureView(texture);
    const sampler = this.device.createSampler({
      label: "NativeSurface/absent environment sampler",
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge"
    });
    this.neutralEnvironmentEntries = [
      { binding: 5, resource: view },
      { binding: 6, resource: view },
      { binding: 7, resource: view },
      { binding: 15, resource: sampler }
    ];
    return this.neutralEnvironmentEntries;
  }

  get hdr(): GPUTexture {
    if (!this.prepared || this.preparedState === null) {
      throw new Error("NativeSurface has no prepared HDR product");
    }
    return this.preparedState.hdr;
  }

  get executionBins(): NativeExecutionBins {
    if (!this.prepared || this.preparedState === null) {
      throw new Error("NativeSurface has no prepared execution bins");
    }
    return this.preparedState.bins;
  }

  get allocatedBytes(): number {
    const allocations = new Set<ExtentAllocation>();
    if (this.state !== null) {
      allocations.add(this.state.allocation);
    }
    if (this.preparedState !== null) {
      allocations.add(this.preparedState.allocation);
    }
    for (const state of this.retired.keys()) {
      allocations.add(state.allocation);
    }
    let total =
      this.neutralBuffers.reduce((total, buffer) => total + buffer.size, 0) +
      (this.neutralSourceBuffers?.reduce((sum, buffer) => sum + buffer.size, 0) ?? 0) +
      (this.neutralEntries === null ? 0 : 4) +
      (this.neutralEnvironmentTexture === null ? 0 : 8);
    for (const allocation of allocations) {
      total += allocation.width * allocation.height * Number(allocation.ownedHdr !== null) * 8;
      total += allocation.ownedDirectional ? allocation.width * allocation.height * 16 : 0;
      total += allocation.lowColor ? Math.ceil(allocation.width / 2) * Math.ceil(allocation.height / 2) * 8 : 0;
      total += allocation.resources.reduce((bytes, buffer) => bytes + buffer.size, 0);
    }
    return total + this.tiles.allocatedBytes;
  }

  canPrepareFrame(): boolean {
    return !this.destroyed && !this.prepared && !this.preparing;
  }

  private sourceBindings(frame: NativeSurfaceFrame): NativeSurfaceFrame {
    // Final-Pixel Unlit still publishes a requested emissive source. An
    // Unlit-only scene has no lighting owner; bind a disabled source range.
    if (this.finalPixel && frame.lightingEntries.length === 0) {
      if (this.neutralSourceBuffers === null) {
        this.neutralSourceBuffers = [
          this.device.createBuffer({
            label: "NativeSurface/disabled source directory",
            size: 4,
            usage: GPUBufferUsage.STORAGE
          }),
          this.device.createBuffer({
            label: "NativeSurface/disabled source ranges",
            size: FINAL_PIXEL_LIGHTING_RANGES_BYTES,
            usage: GPUBufferUsage.UNIFORM
          })
        ];
        this.neutralSourceBuffers.forEach((buffer) => this.track(buffer, "buffer", buffer.size));
      }
      frame = {
        ...frame,
        lightingEntries: [
          { binding: 2, resource: { buffer: this.neutralSourceBuffers[0]! } },
          { binding: 9, resource: { buffer: this.neutralSourceBuffers[1]! } }
        ]
      };
    }
    return frame;
  }

  async prepareFrame(frame: NativeSurfaceFrame): Promise<void> {
    if (this.destroyed || this.prepared || this.preparing) {
      throw new Error("NativeSurface is stopped or already prepared");
    }
    frame = this.sourceBindings(frame);
    this.validate(frame);
    this.preparing = true;
    const epoch = ++this.prepareEpoch;
    try {
      await this.ready;
      await frame.publication.ready;
      await this.prepareDirectionalPipelines(frame.publication);
      await this.tiles.prepare(this.executionFrame(frame));
      if (this.destroyed || epoch !== this.prepareEpoch) {
        throw new Error("NativeSurface prepare was superseded");
      }
      this.preparing = false;
      this.prepareFrameNow(frame);
    } finally {
      this.preparing = false;
      if (!this.prepared) {
        this.tiles.abort();
      }
    }
  }

  private executionFrame(frame: NativeSurfaceFrame): NativeExecutionTileFrame {
    return {
      width: frame.width,
      height: frame.height,
      publication: frame.publication,
      visibility: frame.visibility,
      completion: frame.geometry.completion,
      instances: frame.geometry.instances,
      generation: frame.generation,
      generationSource: frame.generationSource
    };
  }

  /** Production has already admitted all PSOs; late-bound graph products need no await. */
  prepareFrameNow(frame: NativeSurfaceFrame): void {
    if (this.destroyed || this.prepared || this.preparing) {
      throw new Error("NativeSurface is stopped or already prepared");
    }
    frame = this.sourceBindings(frame);
    this.validate(frame);
    if (!this.tiles.prepared) {
      this.tiles.prepareNow(this.executionFrame(frame));
    }
    // Synchronous preparation consumes descriptors and uploads numeric values
    // before returning. No CPU descriptor is retained by a GPU consumer.
    this.preparing = true;
    const epoch = ++this.prepareEpoch;
    let candidate: ExtentState | null = null;
    try {
      if (this.destroyed || epoch !== this.prepareEpoch) {
        throw new Error("NativeSurface prepare was superseded");
      }
      const resourceIdentity = (entries: readonly GPUBindGroupEntry[]): unknown[] =>
        entries.flatMap((entry) => {
          const resource = entry.resource as GPUBufferBinding;
          return resource.buffer === undefined
            ? [entry.binding, entry.resource]
            : [entry.binding, resource.buffer, resource.offset ?? 0, resource.size ?? resource.buffer.size];
        });
      const identity: unknown[] = [
        frame.width,
        frame.height,
        frame.output,
        frame.directional,
        frame.reflections?.receivers,
        frame.publication,
        frame.visibility,
        frame.depth,
        frame.background,
        frame.reactive,
        frame.temporal?.seed,
        frame.temporal?.identity,
        frame.temporal?.viewBuffer,
        frame.preExposure,
        frame.camera,
        frame.generationSource,
        ...Object.values(frame.geometry).flat(),
        ...resourceIdentity(frame.lightingEntries),
        ...frame.routes.flatMap((route) => [
          route.programIndex,
          route.bindingSet,
          route.unlit,
          ...resourceIdentity(route.materialEntries)
        ])
      ];
      if (
        this.state === null ||
        this.state.identity.length !== identity.length ||
        this.state.identity.some((value, index) => value !== identity[index])
      ) {
        const cached = this.roleStates.find(
          (state) =>
            state.allocation === this.state?.allocation &&
            state.identity.length === identity.length &&
            state.identity.every((value, index) => value === identity[index])
        );
        if (cached) {
          cached.allocation.references++;
          candidate = cached;
        } else {
          this.validateProfiles(frame);
          candidate = this.createState(frame, identity);
        }
        if (this.destroyed || epoch !== this.prepareEpoch) {
          throw new Error("NativeSurface stopped during prepare");
        }
      }
      const state = candidate ?? this.state!;
      for (const route of state.routes) {
        if (route.feedback) {
          if (!frame.virtualFeedback) {
            throw new Error("VT Surface requires a live feedback binding");
          }
          (route.groups as GPUBindGroup[])[2] = this.bindGroups.create(this.device, {
            layout: route.feedback.layout,
            entries: [...route.feedback.entries, { binding: 1, resource: { buffer: frame.virtualFeedback } }]
          });
        }
      }
      const data = new ArrayBuffer(NATIVE_SURFACE_SETTINGS_BYTES);
      const words = new Uint32Array(data);
      const floats = new Float32Array(data);
      words[0] = Number(state.bins.plan.lowRate);
      words[1] = frame.publication.bins.length;
      words[NATIVE_SURFACE_DEBUG_WORDS.borders] = Number(frame.diagnostic?.borders ?? false);
      words[5] = Number(frame.giDebug ?? false);
      words[NATIVE_SURFACE_DEBUG_WORDS.mode] = frame.diagnostic?.mode ?? 0;
      words[NATIVE_SURFACE_DEBUG_WORDS.source] = frame.diagnostic?.source ?? 0xffffffff;
      words.set([frame.width, frame.height, frame.frameIndex, frame.generation], 8);
      floats.set([...frame.cameraPosition, 1], 12);
      for (let index = 0; index < 16; index++) {
        floats[16 + index] = frame.viewMatrix[index]!;
      }
      this.device.queue.writeBuffer(state.settings, 0, data);
      this.device.queue.writeBuffer(
        state.shadingView,
        0,
        new Uint32Array([
          frame.width,
          frame.height,
          frame.frameIndex,
          PHYSICAL_LIGHTING_DIAGNOSTICS[frame.lightingDiagnostic ?? "all"]
        ])
      );
      if (state.allocation.directionalSettings) {
        const directionalData = new ArrayBuffer(96);
        new Uint32Array(directionalData).set([
          frame.width, frame.height, frame.frameIndex,
          PHYSICAL_LIGHTING_DIAGNOSTICS[frame.lightingDiagnostic ?? "all"]
        ]);
        new Float32Array(directionalData).set(frame.cameraPosition, 4);
        this.device.queue.writeBuffer(state.allocation.directionalSettings, 0, directionalData);
      }
      state.routes.forEach((route, index) => {
        if (frame.reflections) {
          this.device.queue.writeBuffer(route.constants, 12, new Float32Array([frame.reflections.maxAlpha]));
        }
        this.device.queue.writeBuffer(route.constants, 4, new Uint32Array([0, 0]));
        const values = frame.routes[index]!.frameInputs;
        this.device.queue.writeBuffer(route.inputs, 0, values);
      });
      // Preparation owns a candidate. Only the submitted frame can replace the
      // active extent; abort/retry must leave the previous extent usable.
      this.preparedState = state;
      candidate = null;
      this.prepared = true;
      this.encoded = false;
      this.directionalEncoded = frame.directional !== undefined;
    } catch (error) {
      if (candidate !== null) {
        this.release(candidate);
      }
      throw error;
    } finally {
      this.preparing = false;
    }
  }

  private validate(frame: NativeSurfaceFrame): void {
    if (frame.directional && (
      frame.directional.format !== "rgba32float" || frame.directional.width !== frame.width ||
      frame.directional.height !== frame.height || frame.directional.depthOrArrayLayers !== 1 ||
      (frame.directional.usage & GPUTextureUsage.TEXTURE_BINDING) === 0
    )) {
      throw new RangeError("Native Surface directional product must cover the complete native extent");
    }
    if (frame.output !== undefined) {
      const required =
        GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT;
      if (
        frame.output.width !== frame.width ||
        frame.output.height !== frame.height ||
        frame.output.depthOrArrayLayers !== 1 ||
        frame.output.format !== "rgba16float" ||
        (frame.output.usage & required) !== required ||
        frame.output === frame.background
      ) {
        throw new RangeError(
          "NativeSurface HDR output requires the complete initialization/write profile and a distinct source"
        );
      }
    }
    if (this.reactive !== (frame.reactive !== undefined)) {
      throw new Error("NativeSurface demanded reactive profile must match its physical outputs");
    }
    if (this.finalPixel !== (frame.temporal !== undefined)) {
      throw new Error("Surface physical Seed profile must match its outputs");
    }
    if (frame.temporal) {
      if (
        frame.temporal.viewBuffer.size !== NATIVE_TEMPORAL_SEED_VIEW_BYTES ||
        (frame.temporal.viewBuffer.usage & GPUBufferUsage.UNIFORM) === 0 ||
        frame.temporal.seed.format !== "rgba32float" ||
        frame.temporal.identity.format !== "rgba32uint"
      ) {
        throw new RangeError("Final Pixel Seed violates its frozen ABI");
      }
      for (const texture of [frame.temporal.seed, frame.temporal.identity]) {
        if (
          texture.width !== frame.width ||
          texture.height !== frame.height ||
          texture.depthOrArrayLayers !== 1 ||
          (texture.usage & GPUTextureUsage.STORAGE_BINDING) === 0
        ) {
          throw new RangeError("Final Pixel Seed requires complete writable extent");
        }
      }
    }
    for (const dimension of [frame.width, frame.height]) {
      if (
        !Number.isSafeInteger(dimension) ||
        dimension < 1 ||
        dimension > this.device.limits.maxTextureDimension2D
      ) {
        throw new RangeError("NativeSurface extent exceeds negotiated limits");
      }
      if (Math.ceil(dimension / 8) > this.device.limits.maxComputeWorkgroupsPerDimension) {
        throw new RangeError("NativeSurface extent exceeds the background/dense dispatch limit");
      }
    }
    if (
      !Number.isSafeInteger(frame.generation) ||
      frame.generation < 1 ||
      frame.generation > 0xffffffff ||
      !Number.isSafeInteger(frame.frameIndex) ||
      frame.frameIndex < 0 ||
      frame.frameIndex > 0xffffffff
    ) {
      throw new RangeError("NativeSurface frame context must be complete u32 values");
    }
    if (
      frame.preExposure.size < 4 ||
      frame.camera.size < PACKED_CAMERA_TYPE.size ||
      (frame.camera.usage & GPUBufferUsage.COPY_SRC) === 0 ||
      (frame.preExposure.usage & GPUBufferUsage.COPY_SRC) === 0 ||
      frame.viewMatrix.length !== 16 ||
      ![...frame.cameraPosition, ...Array.from(frame.viewMatrix)].every((value) =>
        Number.isFinite(Math.fround(value))
      )
    ) {
      throw new RangeError("NativeSurface requires finite camera and a GPU pre-exposure product");
    }
    for (const image of [
      frame.visibility,
      frame.depth,
      ...(frame.background ? [frame.background] : []),
      ...(frame.reactive ? [frame.reactive] : [])
    ]) {
      if (image.width !== frame.width || image.height !== frame.height || image.depthOrArrayLayers !== 1) {
        throw new RangeError("Native Surface input products must share the render extent");
      }
    }
    if (
      frame.visibility.format !== "rg32uint" ||
      frame.depth.format !== "depth32float" ||
      (frame.background && frame.background.format !== "rgba16float") ||
      (frame.reactive && frame.reactive.format !== "rgba8unorm")
    ) {
      throw new RangeError("Native Surface winner/Aux formats violate their consumer contract");
    }
    for (const image of [frame.visibility, frame.depth]) {
      if ((image.usage & GPUTextureUsage.TEXTURE_BINDING) === 0) {
        throw new RangeError("NativeSurface sampled input products require TEXTURE_BINDING usage");
      }
    }
    if (frame.background && (frame.background.usage & GPUTextureUsage.COPY_SRC) === 0) {
      throw new RangeError("NativeSurface background initialization image requires COPY_SRC usage");
    }
    if (
      frame.reactive !== undefined &&
      (frame.reactive.usage &
        (GPUTextureUsage.STORAGE_BINDING | (this.finalPixel ? 0 : GPUTextureUsage.RENDER_ATTACHMENT))) !==
        (GPUTextureUsage.STORAGE_BINDING | (this.finalPixel ? 0 : GPUTextureUsage.RENDER_ATTACHMENT))
    ) {
      throw new RangeError(
        "NativeSurface reactive product requires STORAGE_BINDING and RENDER_ATTACHMENT usage"
      );
    }
    const geometry = frame.geometry;
    if (geometry.banks.length !== 4) {
      throw new Error("Virtual Geometry requires its complete heap and four-bank publication");
    }
    for (const buffer of [
      geometry.completion,
      geometry.residentClusters,
      geometry.instances,
      frame.publication.data,
      ...geometry.banks
    ]) {
      if (
        buffer.size < 4 ||
        buffer.size > Number(this.device.limits.maxStorageBufferBindingSize) ||
        (buffer.usage & GPUBufferUsage.STORAGE) === 0
      ) {
        throw new RangeError("NativeSurface borrowed GPU data requires STORAGE usage");
      }
    }
    const bins = frame.publication.bins;
    if (
      bins.length !== frame.routes.length ||
      bins.some(
        (bin, index) =>
          bin.programIndex !== frame.routes[index]!.programIndex ||
          bin.bindingSet !== frame.routes[index]!.bindingSet
      )
    ) {
      throw new Error("NativeSurface routes must cover the complete publication bins in order");
    }
    for (const route of frame.routes) {
      if (!route.frameInputs.every(Number.isFinite)) {
        throw new RangeError("Native frame inputs must contain finite values");
      }
    }
  }

  /** Verify the compiled physical profile before allocating an extent candidate. */
  private validateProfiles(frame: NativeSurfaceFrame): void {
    if (
      frame.reflections &&
      (!Number.isFinite(frame.reflections.maxAlpha) ||
        frame.reflections.maxAlpha <= 0 ||
        frame.reflections.maxAlpha > 1 ||
        frame.reflections.receivers.size <
          sssrReceiverBytes(frame.width * frame.height, frame.reflections.lobeCount) ||
        sssrReceiverBytes(frame.width * frame.height, frame.reflections.lobeCount) >
          this.device.limits.maxStorageBufferBindingSize ||
        (frame.reflections.receivers.usage & (GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)) !==
          (GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST))
    ) {
      throw new RangeError("Native reflection receiver requires the complete writable viewport");
    }
    const compact = frame.publication.bins.length > 1 || frame.publication.bins.some((bin) => bin.lowRate);
    const settingsBytes = NATIVE_SURFACE_SETTINGS_BYTES;
    if (
      settingsBytes > this.device.limits.maxUniformBufferBindingSize ||
      settingsBytes > Number(this.device.limits.maxBufferSize)
    ) {
      throw new RangeError("NativeSurface frame settings exceed negotiated uniform limits");
    }
    for (const route of frame.routes) {
      const descriptor = frame.publication.descriptor(route.programIndex);
      if (
        descriptor.groups.length !== 4 ||
        descriptor.workgroupSize !== 64 ||
        descriptor.entryPoint !== "main"
      ) {
        throw new Error("NativeSurface requires its complete four-group native shader profile");
      }
      const geometry = descriptor.groups[0]!;
      const lighting = descriptor.groups[1]!;
      const material = descriptor.groups[2]!;
      const geometryBindings = [
        0,
        1,
        2,
        4,
        5,
        7,
        ...(this.reactive ? [8] : []),
        ...(this.finalPixel ? [3, 6, 9] : []),
        11,
        12,
        13,
        14,
        ...(frame.reflections ? [15] : [])
      ];
      const usesVt = frame.publication.entries.some(
        (entry) => entry.programIndex === route.programIndex && entry.program.virtualTextures
      );
      const materialBindings = [0, 3, 4, ...(usesVt ? [1] : []), ...(compact ? [2] : [])];
      if (
        geometry.length !== geometryBindings.length ||
        geometryBindings.some((binding) => !geometry.some((entry) => entry.binding === binding)) ||
        material.length !== materialBindings.length ||
        materialBindings.some((binding) => !material.some((entry) => entry.binding === binding))
      ) {
        throw new Error(
          "NativeSurface dense/compact, reactive or Product shader profile is incompatible with its resources"
        );
      }
      if (lighting.every((entry) => entry.binding === 2 || entry.binding === 9) !== route.unlit) {
        throw new Error("NativeSurface Unlit route must match the compiled lighting profile");
      }
      for (const [group, bindings, type] of [
        [geometry, [0], "uniform"],
        [geometry, [1, 2, 4, 11, 12, 13, 14], "read-only-storage"],
        [geometry, frame.reflections ? [15] : [], "storage"],
        [material, [0, ...(compact ? [2] : [])], "read-only-storage"],
        [material, usesVt ? [1] : [], "storage"],
        [material, [3, 4], "uniform"]
      ] as const) {
        for (const binding of bindings) {
          if (group.find((entry) => entry.binding === binding)?.buffer?.type !== type) {
            throw new Error("NativeSurface native buffer access does not match its binding ABI");
          }
        }
      }
      if (
        geometry.find((entry) => entry.binding === 5)?.texture?.sampleType !== "uint" ||
        geometry.find((entry) => entry.binding === 7)?.storageTexture?.format !== "rgba16float" ||
        (this.reactive &&
          geometry.find((entry) => entry.binding === 8)?.storageTexture?.format !== "rgba8unorm") ||
        (this.finalPixel &&
          (geometry.find((entry) => entry.binding === 6)?.storageTexture?.format !== "rgba32float" ||
            geometry.find((entry) => entry.binding === 9)?.storageTexture?.format !== "rgba32uint"))
      ) {
        throw new Error("NativeSurface native image bindings do not match winner/HDR/reactive formats");
      }
      let storageBuffers = 0;
      let uniforms = 0;
      let sampled = 0;
      let storageTextures = 0;
      let samplers = 0;
      for (const group of descriptor.groups) {
        if (group.length > this.device.limits.maxBindingsPerBindGroup) {
          throw new RangeError("NativeSurface binding group exceeds negotiated limits");
        }
        for (const entry of group) {
          if (entry.buffer !== undefined) {
            if (entry.buffer.type === "uniform") {
              uniforms++;
            } else {
              storageBuffers++;
            }
          }
          if (entry.texture !== undefined) {
            sampled++;
          }
          if (entry.storageTexture !== undefined) {
            storageTextures++;
          }
          if (entry.sampler !== undefined) {
            samplers++;
          }
        }
      }
      if (
        descriptor.groups.length > this.device.limits.maxBindGroups ||
        storageBuffers > this.device.limits.maxStorageBuffersPerShaderStage ||
        uniforms > this.device.limits.maxUniformBuffersPerShaderStage ||
        sampled > this.device.limits.maxSampledTexturesPerShaderStage ||
        storageTextures > this.device.limits.maxStorageTexturesPerShaderStage ||
        samplers > this.device.limits.maxSamplersPerShaderStage
      ) {
        throw new RangeError("NativeSurface complete shader resources exceed negotiated limits");
      }
      const program = frame.publication.entries.find(
        (entry) => entry.programIndex === route.programIndex
      )!.program;
      const inputBytes = Math.max(16, program.inputCount * 16);
      let requiredInputs = 0;
      program.inputs.forEach((input, index) => {
        if (input.domain === "dynamic" || input.domain === "nonlocal") {
          requiredInputs = (index + 1) * 16;
        }
      });
      if (
        route.frameInputs.byteLength % 16 !== 0 ||
        route.frameInputs.byteLength < requiredInputs ||
        route.frameInputs.byteLength > inputBytes ||
        inputBytes > this.device.limits.maxUniformBufferBindingSize ||
        inputBytes > Number(this.device.limits.maxBufferSize)
      ) {
        throw new RangeError("NativeSurface frame inputs must cover the compiled dynamic input profile");
      }
      this.validateEntries(
        lighting.filter((entry) => entry.binding !== 4 && !(descriptor.opaqueDirectional && entry.binding === 13)),
        frame.lightingEntries.filter(
          (entry) => entry.binding !== 4 && entry.binding !== 13 && lighting.some((expected) => expected.binding === entry.binding)
        )
      );
      this.validateEntries(descriptor.groups[3]!, route.materialEntries);
    }
  }

  private validateEntries(
    layout: readonly GPUBindGroupLayoutEntry[],
    entries: readonly GPUBindGroupEntry[]
  ): void {
    if (
      entries.length !== layout.length ||
      new Set(entries.map((entry) => entry.binding)).size !== entries.length
    ) {
      throw new Error("NativeSurface binding resources must exactly cover their compiled profile");
    }
    for (const expected of layout) {
      const actual = entries.find((entry) => entry.binding === expected.binding);
      if (actual === undefined) {
        throw new Error("NativeSurface binding resources omit a compiled input");
      }
      if (expected.buffer !== undefined) {
        const resource = actual.resource as GPUBufferBinding;
        const uniform = expected.buffer.type === "uniform";
        const usage = uniform ? GPUBufferUsage.UNIFORM : GPUBufferUsage.STORAGE;
        const offset = resource.offset ?? 0;
        const size = resource.size ?? (resource.buffer?.size ?? 0) - offset;
        const alignment = uniform
          ? this.device.limits.minUniformBufferOffsetAlignment
          : this.device.limits.minStorageBufferOffsetAlignment;
        const limit = uniform
          ? this.device.limits.maxUniformBufferBindingSize
          : this.device.limits.maxStorageBufferBindingSize;
        if (
          resource.buffer === undefined ||
          (resource.buffer.usage & usage) === 0 ||
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          offset % alignment !== 0 ||
          !Number.isSafeInteger(size) ||
          size < Math.max(4, expected.buffer.minBindingSize ?? 0) ||
          size % 4 !== 0 ||
          size > Number(limit) ||
          offset + size > resource.buffer.size
        ) {
          throw new RangeError(
            "NativeSurface borrowed buffer binding violates its size, access or alignment profile"
          );
        }
      }
    }
  }

  private reusableAllocation(frame: NativeSurfaceFrame): ExtentAllocation | null {
    const allocation = this.state?.allocation;
    if (
      allocation !== undefined &&
      allocation.width === frame.width &&
      allocation.height === frame.height &&
      allocation.bins.plan.windowTiles[0] === Math.ceil(frame.width / 8) &&
      allocation.bins.plan.windowTiles[1] === Math.ceil(frame.height / 8) &&
      allocation.publication === frame.publication &&
      allocation.borrowedDirectional === (frame.directional !== undefined) &&
      allocation.borrowedOutput === (frame.output !== undefined)
    ) {
      return allocation;
    }
    return null;
  }

  private createState(frame: NativeSurfaceFrame, identity: readonly unknown[]): ExtentState {
    const previous = this.reusableAllocation(frame);
    const bins = this.tiles.bins;
    const resources: GPUBuffer[] = previous?.resources ?? [];
    let allocation: ExtentAllocation | null = previous;
    let hdr: GPUTexture | null = null;
    let ownedDirectional: GPUTexture | undefined;
    let lowColor = previous?.lowColor;
    const buffer = (size: number, values?: Uint32Array): GPUBuffer => {
      const result = this.device.createBuffer({
        label: "NativeSurface/frame uniforms",
        size,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
        mappedAtCreation: values !== undefined
      });
      resources.push(result);
      this.track(result, "buffer", size);
      if (values !== undefined) {
        new Uint32Array(result.getMappedRange()).set(values);
        result.unmap();
      }
      return result;
    };
    try {
      const settings =
        previous?.settings ??
        buffer(NATIVE_SURFACE_SETTINGS_BYTES);
      const shadingView = previous?.shadingView ?? buffer(16);
      const directionalProfile = frame.routes
        .map((route) => frame.publication.descriptor(route.programIndex).opaqueDirectional)
        .find((profile) => profile !== undefined);
      const directionalSettings = previous?.directionalSettings ?? (directionalProfile && !frame.directional ? buffer(96) : undefined);
      ownedDirectional = previous?.ownedDirectional;
      if (directionalProfile && !frame.directional && !ownedDirectional) {
        ownedDirectional = this.device.createTexture({
          label: "NativeSurface/opaque directional product",
          size: [frame.width, frame.height],
          format: "rgba32float",
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
        });
        this.track(ownedDirectional, "texture", frame.width * frame.height * 16);
      }
      const directional = frame.directional ?? ownedDirectional;
      hdr =
        previous?.ownedHdr ??
        frame.output ??
        this.device.createTexture({
          label: "NativeSurface/HDR",
          size: [frame.width, frame.height],
          format: "rgba16float",
          usage:
            GPUTextureUsage.STORAGE_BINDING |
            GPUTextureUsage.TEXTURE_BINDING |
            GPUTextureUsage.COPY_SRC |
            GPUTextureUsage.COPY_DST |
            GPUTextureUsage.RENDER_ATTACHMENT
        });
      if (previous === null && hdr !== frame.output) {
        this.track(hdr, "texture", frame.width * frame.height * 8);
      }
      if (!lowColor && bins.plan.lowRate) {
        lowColor = this.device.createTexture({
          label: "NativeSurface/LowRateColor",
          size: [Math.ceil(frame.width / 2), Math.ceil(frame.height / 2)],
          format: "rgba16float",
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING |
            GPUTextureUsage.RENDER_ATTACHMENT
        });
        this.track(lowColor, "texture", Math.ceil(frame.width / 2) * Math.ceil(frame.height / 2) * 8);
      }
      const geometryEntries: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: settings } },
        { binding: 1, resource: { buffer: frame.geometry.completion } },
        { binding: 2, resource: { buffer: frame.geometry.residentClusters } },
        { binding: 4, resource: { buffer: frame.geometry.instances } },
        { binding: 5, resource: createNativeTextureView(frame.visibility) },
        { binding: 7, resource: createNativeTextureView(hdr) }
      ];
      if (frame.reactive !== undefined) {
        geometryEntries.push({ binding: 8, resource: createNativeTextureView(frame.reactive) });
      }
      if (frame.temporal) {
        geometryEntries.push(
          { binding: 3, resource: { buffer: frame.temporal.viewBuffer } },
          { binding: 6, resource: createNativeTextureView(frame.temporal.seed) },
          { binding: 9, resource: createNativeTextureView(frame.temporal.identity) }
        );
      }
      frame.geometry.banks.forEach((bank, index) =>
        geometryEntries.push({ binding: 11 + index, resource: { buffer: bank } })
      );
      const seedGroup = frame.temporal
        ? this.bindGroups.create(this.device, {
            layout: this.seedPipeline!.requirePrepared().getBindGroupLayout(0),
            entries: [
              ...geometryEntries.filter((entry) => entry.binding !== 7),
              { binding: 15, resource: { buffer: frame.publication.data } }
            ]
          })
        : undefined;
      if (frame.reflections) {
        geometryEntries.push({
          binding: 15,
          resource: {
            buffer: frame.reflections.receivers,
            size: sssrReceiverBytes(frame.width * frame.height, frame.reflections.lobeCount)
          }
        });
      }
      const lightingEntries = [
        ...frame.lightingEntries.filter((entry) => entry.binding !== 4),
        { binding: 4, resource: { buffer: shadingView } },
        ...(directional ? [{ binding: 13, resource: createNativeTextureView(directional) }] : [])
      ];
      const routes: RouteState[] = [];
      frame.routes.forEach((route, bin) => {
        const pipeline = frame.publication.pipeline(route.programIndex);
        const descriptor = frame.publication.descriptor(route.programIndex);
        const constants =
          previous?.routeBuffers[bin]!.constants ?? buffer(16, new Uint32Array([bin, 0, 0, 0]));
        const program = frame.publication.entries.find(
          (entry) => entry.programIndex === route.programIndex
        )!.program;
        const inputs = previous?.routeBuffers[bin]!.inputs ?? buffer(Math.max(16, program.inputCount * 16));
        const entries: GPUBindGroupEntry[] = [
          { binding: 0, resource: { buffer: frame.publication.data } },
          { binding: 3, resource: { buffer: constants } },
          { binding: 4, resource: { buffer: inputs } }
        ];
        if (program.virtualTextures) {
          if (!frame.virtualFeedback) {
            throw new Error("Native VT program requires its frame feedback owner");
          }
          entries.push({ binding: 1, resource: { buffer: frame.virtualFeedback } });
        }
        if (bins.queue !== null) {
          entries.push({ binding: 2, resource: { buffer: bins.queue } });
        }
        const groups = [
          this.bindGroups.create(this.device, {
            layout: pipeline.layouts[0]!,
            entries: geometryEntries.filter((entry) => descriptor.groups[0]!.some((expected) => expected.binding === entry.binding))
          }),
          this.bindGroups.create(this.device, {
            layout: pipeline.layouts[1]!,
            entries: lightingEntries.filter((entry) =>
              descriptor.groups[1]!.some((expected) => expected.binding === entry.binding)
            )
          }),
          this.bindGroups.create(this.device, { layout: pipeline.layouts[2]!, entries }),
          this.bindGroups.create(this.device, {
            layout: pipeline.layouts[3]!,
            entries: route.materialEntries
          })
        ];
        let lowGroups: GPUBindGroup[] | undefined;
        let resolveGroup: GPUBindGroup | undefined;
        let resolveView: GPUBuffer | undefined;
        if (pipeline.lowRatePipeline) {
          lowGroups = [...groups];
          lowGroups[0] = this.bindGroups.create(this.device, {
            layout: pipeline.layouts[0]!,
            entries: geometryEntries
              .filter((entry) => descriptor.groups[0]!.some((expected) => expected.binding === entry.binding))
              .map((entry) => entry.binding === 7
                ? { binding: 7, resource: createNativeTextureView(lowColor!) }
                : entry)
          });
          // The existing route uniform begins with bin; resolve uses a separate
          // immutable extent/route record, allocated only with a real consumer.
          resolveView = previous?.routeBuffers[bin]?.resolveView ??
            buffer(16, new Uint32Array([frame.width, frame.height, bin, 0]));
          resolveGroup = this.bindGroups.create(this.device, {
            layout: this.resolvePipeline!.requirePrepared().getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: bins.queue! } },
              { binding: 1, resource: createNativeTextureView(lowColor!) },
              { binding: 2, resource: createNativeTextureView(hdr!) },
              { binding: 3, resource: { buffer: resolveView } }
            ]
          });
        }
        routes.push({
          lowPipeline: pipeline.lowRatePipeline,
          lowGroups,
          resolveGroup,
          resolveView,
          pipeline: pipeline.pipeline,
          groups,
          constants,
          inputs,
          ...(program.virtualTextures
            ? {
                feedback: {
                  layout: pipeline.layouts[2]!,
                  entries: entries.filter((entry) => entry.binding !== 1)
                }
              }
            : {})
        });
      });
      allocation ??= {
        lowColor,
        borrowedDirectional: frame.directional !== undefined,
        directionalSettings,
        ownedDirectional,
        width: frame.width,
        height: frame.height,
        publication: frame.publication,
        borrowedOutput: frame.output !== undefined,
        bins,
        settings,
        shadingView,
        resources,
        routeBuffers: routes.map(({ constants, inputs, resolveView }) => ({ constants, inputs, resolveView })),
        ownedHdr: frame.output === undefined ? hdr : null,
        references: 0
      };
      allocation.references++;
      return {
        seedGroup,
        geometry: frame.geometry,
        visibility: frame.visibility,
        directional,
        directionalProfile,
        directionalLighting: frame.lightingEntries,
        allocation,
        width: frame.width,
        height: frame.height,
        publication: frame.publication,
        bins,
        hdr,
        ownsHdr: frame.output === undefined,
        settings,
        shadingView,
        preExposure: frame.preExposure,
        camera: frame.camera,
        generationSource: frame.generationSource,
        resources,
        routes,
        identity,
        background: frame.background,
        reflectionReceivers: frame.reflections?.receivers,
        reflectionBytes: frame.reflections
          ? sssrReceiverBytes(frame.width * frame.height, frame.reflections.lobeCount)
          : 0,
        reactive: frame.reactive
      };
    } catch (error) {
      if (previous !== null) {
        throw error;
      }
      if (hdr !== frame.output) {
        if (hdr) {
          this.releaseResource(hdr);
        }
      }
      resources.forEach((resource) => this.releaseResource(resource));
      if (ownedDirectional) {
        this.releaseResource(ownedDirectional);
      }
      if (lowColor) {
        this.releaseResource(lowColor);
      }
      throw error;
    }
  }

  encodeDirectional(encoder: GPUCommandEncoder): void {
    const state = this.preparedState;
    if (!this.prepared || !state || this.directionalEncoded) {
      throw new Error("Opaque directional requires one encoding of a prepared frame");
    }
    if (state.directional && state.directionalProfile) {
      this.directional.encode(encoder, {
        ...state.directionalProfile,
        settings: state.allocation.directionalSettings!,
        camera: state.camera,
        geometry: state.geometry,
        materialPublication: state.publication.data,
        visibility: state.visibility,
        output: state.directional,
        lighting: state.directionalLighting
      });
    }
    this.directionalEncoded = true;
  }

  encode(encoder: GPUCommandEncoder): void {
    if (!this.prepared || this.encoded || this.preparedState === null) {
      throw new Error("NativeSurface requires one encoding of a prepared frame");
    }
    const state = this.preparedState;
    this.tiles.assertEncoded();
    if (state.directionalProfile && !this.directionalEncoded) {
      this.encodeDirectional(encoder);
    }
    if (state.reflectionReceivers) {
      encoder.clearBuffer(state.reflectionReceivers, 0, state.reflectionBytes);
    }
    encoder.copyBufferToBuffer(state.preExposure, 0, state.settings, 60, 4);
    encoder.copyBufferToBuffer(
      state.camera,
      PACKED_CAMERA_TYPE.fields.find((field) => field.name === "view_projection_matrix_inverse")!.offset,
      state.settings,
      144,
      64
    );
    if (state.generationSource !== undefined) {
      encoder.copyBufferToBuffer(
        state.generationSource,
        VIEW_GEOMETRY_CONTROL_OFFSETS.generation,
        state.settings,
        44,
        4
      );
    }
    const target = state.hdr;
    const attachments: GPURenderPassColorAttachment[] = [];
    if (state.background !== undefined) {
      encoder.copyTextureToTexture({ texture: state.background }, { texture: target }, [
        state.width,
        state.height
      ]);
    } else {
      attachments.push({
        view: createNativeTextureView(target),
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: 0, g: 0, b: 0, a: 1 }
      });
    }
    if (state.reactive !== undefined && !this.finalPixel) {
      attachments.push({
        view: createNativeTextureView(state.reactive),
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: 0, g: 0, b: 0, a: 0 }
      });
    }
    if (attachments.length !== 0) {
      const initialize = beginNativeRenderPass(encoder, 192, {
        label: "NativeSurface/HDR and Aux initialization",
        colorAttachments: attachments
      });
      initialize.end();
    }
    if (state.allocation.lowColor) {
      const initializeLow = beginNativeRenderPass(encoder, 192, {
        label: "NativeSurface/LowRateColor validity reset",
        colorAttachments: [{
          view: createNativeTextureView(state.allocation.lowColor),
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0, g: 0, b: 0, a: 0 }
        }]
      });
      initializeLow.end();
    }
    if (state.seedGroup) {
      const seedPass = beginNativeComputePass(encoder, 191, { label: "NativeSurface/full pixel Seed" });
      seedPass.setPipeline(this.seedPipeline!.requirePrepared());
      seedPass.setBindGroup(0, state.seedGroup);
      seedPass.dispatchWorkgroups(Math.ceil(state.width / 8), Math.ceil(state.height / 8));
      seedPass.end();
    }
    const pass = beginNativeComputePass(encoder, 193, { label: "NativeSurface/native winner shading" });
    for (const [bin, route] of state.routes.entries()) {
      pass.setPipeline(route.pipeline);
      route.groups.forEach((group, index) => pass.setBindGroup(index, group));
      if (state.bins.queue !== null) {
        pass.dispatchWorkgroupsIndirect(state.bins.queue, state.bins.indirectOffset(bin, 0));
      } else {
        pass.dispatchWorkgroups(Math.ceil(state.width / 8), Math.ceil(state.height / 8));
      }
    }
    pass.end();
    if (state.bins.plan.lowRate) {
      // Separate passes: the same HDR subresource is never bound for writing
      // alongside a LowRateColor read/write dependency in a single pass.
      const lowPass = beginNativeComputePass(encoder, 193, { label: "NativeSurface/2x2 material samples" });
      for (const [bin, route] of state.routes.entries()) {
        if (!route.lowPipeline) { continue; }
        lowPass.setPipeline(route.lowPipeline);
        route.lowGroups!.forEach((group, index) => lowPass.setBindGroup(index, group));
        lowPass.dispatchWorkgroupsIndirect(state.bins.queue!, state.bins.indirectOffset(bin, 0, true));
      }
      lowPass.end();
      const resolve = beginNativeComputePass(encoder, 304, { label: "NativeSurface/2x2 resolve" });
      resolve.setPipeline(this.resolvePipeline!.requirePrepared());
      for (const [bin, route] of state.routes.entries()) {
        if (!route.resolveGroup) { continue; }
        resolve.setBindGroup(0, route.resolveGroup);
        resolve.dispatchWorkgroupsIndirect(state.bins.queue!, state.bins.indirectOffset(bin, 0, true));
      }
      resolve.end();
    }
    this.encoded = true;
    recordNativeFact(encoder, "surface.programRoutes", state.routes.length);
    recordNativeFact(encoder, "surface.dispatchCommands", state.routes.length +
      state.routes.reduce((count, route) => count + (route.lowPipeline ? 2 : 0), 0));
  }

  /** Macro dependency seam; callers declare every upstream product, including provider writes. */
  addToGraph(
    graph: FrameGraph,
    dependencies: readonly ResourceId[],
    reactive?: ResourceId,
    temporal?: { seed: ResourceId; identity: ResourceId }
  ): NativeSurfaceGraphProducts {
    if (!this.prepared) {
      throw new Error("NativeSurface frame must be prepared before graph construction");
    }
    if (this.reactive !== (reactive !== undefined)) {
      throw new Error("NativeSurface graph must declare every demanded reactive output");
    }
    if (this.finalPixel !== (temporal !== undefined)) {
      throw new Error("Surface graph must declare both Seed and identity writers");
    }
    const state = this.preparedState;
    const hdr = graph.import_resource(
      "NativeSurface/HDR",
      { kind: "imported", domain: "internal-full" },
      this.hdr
    );
    const pass = graph.add("NativeSurface/native opaque", {}, (_data, _resources, context) => {
      const encoder = resolveGpuEncoder(context);
      if (encoder === undefined) {
        throw new Error("NativeSurface requires the frame's GPU command encoder");
      }
      if (this.preparedState !== state) {
        throw new Error("NativeSurface graph resources changed; rebuild the extent binding recipe");
      }
      this.tiles.encode(encoder);
      this.encode(encoder);
    });
    dependencies.forEach((resource) => pass.read(resource));
    const output = pass.write(hdr);
    const reactiveOutput = reactive === undefined ? undefined : pass.write(reactive);
    return Object.freeze({
      hdr: output,
      reactive: reactiveOutput,
      seed: temporal ? pass.write(temporal.seed) : undefined,
      identity: temporal ? pass.write(temporal.identity) : undefined
    });
  }

  commit(completion: Promise<void>): void {
    if (!this.prepared || !this.encoded || this.preparedState === null) {
      throw new Error("NativeSurface commit requires an encoded frame and its real submission fence");
    }
    const previous = this.state;
    this.tiles.commit(completion);
    this.state = this.preparedState;
    for (let index = this.roleStates.length - 1; index >= 0; index--) {
      if (this.roleStates[index]!.allocation !== this.state.allocation) {
        this.release(this.roleStates.splice(index, 1)[0]!);
      }
    }
    if (!this.roleStates.includes(this.state)) {
      this.state.allocation.references++;
      this.roleStates.push(this.state);
      if (this.roleStates.length > 8) {
        this.release(this.roleStates.shift()!);
      }
    }
    if (previous !== null && previous !== this.state) {
      this.retire(previous);
    }
    this.lastCompletion = completion;
    this.preparedState = null;
    this.prepared = false;
    this.encoded = false;
  }

  abort(): void {
    this.tiles.abort();
    if (this.preparing) {
      ++this.prepareEpoch;
      return;
    }
    if (!this.prepared) {
      return;
    }
    if (this.preparedState !== null && this.preparedState !== this.state) {
      this.release(this.preparedState);
    }
    this.preparedState = null;
    this.prepared = false;
    this.encoded = false;
  }

  invalidate(): void {
    if (this.prepared || this.preparing) {
      throw new Error("NativeSurface cannot invalidate an active frame");
    }
    // No Surface history/cache exists. Temporal/effect owners invalidate their own products.
  }

  /** Retire the unused scene working set after an empty replacement submits.
   * Pipelines remain reusable; prior snapshots retain bindings until last use. */
  releaseFrameResources(): void {
    if (this.prepared || this.preparing || this.destroyed) {
      throw new Error("NativeSurface release requires a live frame boundary");
    }
    this.bindGroups.clear();
    this.directional.releaseFrameResources();
    this.tiles.releaseFrameResources();
    for (const state of this.roleStates.splice(0)) {
      this.release(state);
    }
    if (this.state !== null) {
      const state = this.state;
      this.state = null;
      this.retire(state);
    }
  }

  private track(resource: GPUBuffer | GPUTexture, kind: "buffer" | "texture", bytes: number): void {
    const handle = this.graphics?.resource_accounting.created(
      { kind, category: "transient", owner: "NativeSurface", bytes, label: resource.label },
      resource
    );
    if (handle) {
      this.accountingHandles.set(resource, handle);
    }
  }

  private releaseResource(resource: GPUBuffer | GPUTexture): void {
    resource.destroy();
    const handle = this.accountingHandles.get(resource);
    if (handle) {
      this.graphics?.resource_accounting.destroyed(handle);
      this.accountingHandles.delete(resource);
    }
  }

  private release(state: ExtentState): void {
    const allocation = state.allocation;
    allocation.references--;
    if (allocation.references === 0) {
      if (allocation.ownedHdr !== null) {
        this.releaseResource(allocation.ownedHdr);
      }
      if (allocation.ownedDirectional) {
        this.releaseResource(allocation.ownedDirectional);
      }
      if (allocation.lowColor) {
        this.releaseResource(allocation.lowColor);
      }
      allocation.resources.forEach((resource) => this.releaseResource(resource));
    }
  }

  private retire(state: ExtentState): void {
    this.retired.set(state, (this.retired.get(state) ?? 0) + 1);
    const resources: (GPUBuffer | GPUTexture)[] = [...state.resources];
    if (state.ownsHdr) {
      resources.push(state.hdr);
    }
    if (state.allocation.ownedDirectional) {
      resources.push(state.allocation.ownedDirectional);
    }
    if (state.allocation.lowColor) {
      resources.push(state.allocation.lowColor);
    }
    for (const resource of this.state?.allocation === state.allocation ? [] : resources) {
      const handle = this.accountingHandles.get(resource);
      if (handle) {
        this.graphics?.resource_accounting.setRetired(handle, true);
      }
    }
    const complete = (): void => {
      const remaining = this.retired.get(state)! - 1;
      if (remaining === 0) {
        this.retired.delete(state);
      } else {
        this.retired.set(state, remaining);
      }
      this.release(state);
    };
    void this.lastCompletion.then(complete, complete);
  }

  destroy(): void {
    this.bindGroups.clear();
    this.tiles.destroy();
    this.directional.destroy();
    for (const state of this.roleStates.splice(0)) {
      this.release(state);
    }
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    const releaseNeutral = () => {
      this.neutralBuffers.forEach((buffer) => this.releaseResource(buffer));
      this.neutralTextures.forEach((texture) => this.releaseResource(texture));
      this.neutralBuffers = [];
      this.neutralTextures = [];
      this.neutralEntries = null;
      if (this.neutralEnvironmentTexture !== null) {
        this.releaseResource(this.neutralEnvironmentTexture);
        this.neutralEnvironmentTexture = null;
      }
      this.neutralEnvironmentEntries = null;
      this.neutralSourceBuffers?.forEach((buffer) => this.releaseResource(buffer));
      this.neutralSourceBuffers = null;
    };
    void this.lastCompletion.then(releaseNeutral, releaseNeutral);
    ++this.prepareEpoch;
    this.prepared = false;
    if (this.preparedState !== null && this.preparedState !== this.state) {
      this.release(this.preparedState);
    }
    this.preparedState = null;
    if (this.state !== null) {
      const state = this.state;
      this.state = null;
      this.retire(state);
    }
  }
}
