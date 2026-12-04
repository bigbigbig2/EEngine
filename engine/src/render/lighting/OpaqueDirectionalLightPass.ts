import type { NativeSurfaceGeometry } from "../surface/NativeSurface.js";
import type { VsmFilterMode } from "../../gpu/GpuVsmFilterAbi.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import {
  OPAQUE_DIRECTIONAL_VIEW_BYTES,
  opaqueDirectionalLightWgsl
} from "../../shaders/opaque_directional_light.js";
import { cloudLayoutEntries } from "../environment/CloudResources.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import { PACKED_CAMERA_TYPE } from "../../shaders/packed_camera.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import { foliageWindConsumerLayoutEntries } from "../../shaders/foliage/foliage_wind.js";
import type { GlobalWindBindings } from "../foliage/GlobalWindField.js";

interface DirectionalPipeline {
  readonly layouts: readonly GPUBindGroupLayout[];
  readonly ready: Promise<void>;
  pipeline?: GPUComputePipeline;
}

const CAMERA_INVERSE_VIEW_PROJECTION_OFFSET = PACKED_CAMERA_TYPE.fields.find(
  (field) => field.name === "view_projection_matrix_inverse"
)!.offset;
const CAMERA_VIEW_PROJECTION_OFFSET = PACKED_CAMERA_TYPE.fields.find(
  (field) => field.name === "view_projection_matrix"
)!.offset;

const BASE_LIGHTING_BINDINGS = new Set([2, 8, 9, 10, 12, 14, 16]);
const CLOUD_LIGHTING_BINDINGS = new Set([2, 8, 9, 10, 12, 14, 16, 21, 22]);

export class OpaqueDirectionalLightPass {
  private readonly pipelines = new Map<string, DirectionalPipeline>();
  private readonly bindings = new GpuBindGroupCache();
  private sampler?: GPUSampler;
  private destroyed = false;

  constructor(private readonly device: GPUDevice) {}

  get solarSampler(): GPUSampler {
    if (this.destroyed) {
      throw new Error("Opaque directional owner is destroyed");
    }
    this.sampler ??= this.device.createSampler({
      label: "Opaque directional/original solar LUT",
      minFilter: "linear",
      magFilter: "linear"
    });
    return this.sampler;
  }

  prepare(filter: VsmFilterMode, clouds: boolean, wind = false, bendSss = false): Promise<void> {
    const key = `${filter}/${clouds}/${wind}/${bendSss}`;
    const previous = this.pipelines.get(key);
    if (previous) {
      return previous.ready;
    }
    if (this.destroyed) {
      throw new Error("Opaque directional owner is destroyed");
    }
    void this.solarSampler;
    const { layouts, source } = this.createPipelineResources(filter, clouds, wind, bendSss);
    const compileQueue = PipelineCompilationQueue.forDevice(this.device);
    const candidate: DirectionalPipeline = {
      layouts,
      ready: compileQueue
        .run(
          () =>
            this.device.createComputePipelineAsync({
              label: `Opaque directional/${key}`,
              layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
              compute: { module: this.device.createShaderModule({ code: source }), entryPoint: "main" }
            }),
          `Opaque directional/${key}`
        )
        .then((pipeline) => {
          candidate.pipeline = pipeline;
        })
    };
    this.pipelines.set(key, candidate);
    return candidate.ready;
  }

  private createPipelineResources(
    filter: VsmFilterMode,
    clouds: boolean,
    wind: boolean,
    bendSss: boolean
  ): { readonly layouts: GPUBindGroupLayout[]; readonly source: string } {
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: 4,
      buffer: { type: "read-only-storage" }
    });
    const uniform = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: 4,
      buffer: { type: "uniform" }
    });
    const groups: GPUBindGroupLayoutEntry[][] = [
      [
        uniform(0),
        read(1),
        read(2),
        read(4),
        { binding: 5, visibility: 4, texture: { sampleType: "uint" } },
        { binding: 7, visibility: 4, storageTexture: { format: "rgba16float", access: "write-only" } },
        read(11),
        read(12),
        read(13),
        read(14)
      ],
      [
        read(2),
        uniform(9),
        uniform(8),
        uniform(12),
        { binding: 10, visibility: 4, texture: { sampleType: "depth" } },
        { binding: 14, visibility: 4, texture: { sampleType: "float" } },
        { binding: 16, visibility: 4, sampler: { type: "non-filtering" } },
        { binding: 20, visibility: 4, sampler: { type: "filtering" } },
        ...(clouds ? cloudLayoutEntries(21, 4, true) : []),
        ...(bendSss ? [{ binding: 23, visibility: 4, texture: { sampleType: "unfilterable-float" as const } }] : [])
      ],
      ...(wind ? [foliageWindConsumerLayoutEntries(0, 1, 2, 4)] : [])
    ];
    const storage = groups.flat().filter((entry) => entry.buffer?.type === "read-only-storage").length;
    const sampled = groups.flat().filter((entry) => entry.texture).length;
    if (
      this.device.limits.maxStorageTexturesPerShaderStage < 1 ||
      storage > this.device.limits.maxStorageBuffersPerShaderStage ||
      sampled > this.device.limits.maxSampledTexturesPerShaderStage ||
      groups.some((group) => group.length > this.device.limits.maxBindingsPerBindGroup)
    ) {
      throw new RangeError("Opaque directional footprint exceeds negotiated device limits");
    }
    const layouts = groups.map((entries) => this.device.createBindGroupLayout({ entries }));
    const source = opaqueDirectionalLightWgsl(filter, clouds, wind, bendSss);
    return { layouts, source };
  }

  private ensurePipelineSync(filter: VsmFilterMode, clouds: boolean, wind: boolean, bendSss: boolean): DirectionalPipeline {
    const key = `${filter}/${clouds}/${wind}/${bendSss}`;
    const existing = this.pipelines.get(key);
    if (existing?.pipeline) {
      return existing;
    }
    void this.solarSampler;
    const { layouts, source } = this.createPipelineResources(filter, clouds, wind, bendSss);
    const pipeline = this.device.createComputePipeline({
      label: `Opaque directional/${key}`,
      layout: this.device.createPipelineLayout({ bindGroupLayouts: layouts }),
      compute: { module: this.device.createShaderModule({ code: source }), entryPoint: "main" }
    });
    const entry: DirectionalPipeline = {
      layouts,
      ready: Promise.resolve(),
      pipeline
    };
    this.pipelines.set(key, entry);
    return entry;
  }

  encode(
    encoder: GPUCommandEncoder,
    frame: {
      readonly filter: VsmFilterMode;
      readonly clouds: boolean;
      readonly windEnabled?: boolean;
      readonly settings: GPUBuffer;
      readonly camera: GPUBuffer;
      readonly geometry: NativeSurfaceGeometry;
      readonly visibility: GPUTexture;
      readonly output: GPUTexture;
      readonly lighting: readonly GPUBindGroupEntry[];
      readonly wind?: GlobalWindBindings;
      readonly bendSss?: GPUTexture;
    }
  ): void {
    const windEnabled = frame.windEnabled === true;
    const bendSssEnabled = frame.bendSss !== undefined;
    const key = `${frame.filter}/${frame.clouds}/${windEnabled}/${bendSssEnabled}`;
    let program = this.pipelines.get(key);
    if (!program?.pipeline && bendSssEnabled && !this.destroyed) {
      program = this.ensurePipelineSync(frame.filter, frame.clouds, windEnabled, true);
    }
    if (!program?.pipeline || this.destroyed) {
      throw new Error("Opaque directional pipeline must be admitted before frame encoding");
    }
    if (
      frame.output.format !== "rgba16float" ||
      frame.output.width !== frame.visibility.width ||
      frame.output.height !== frame.visibility.height ||
      frame.settings.size < OPAQUE_DIRECTIONAL_VIEW_BYTES ||
      (frame.output.usage & (GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING)) !==
        (GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING)
    ) {
      throw new RangeError("Opaque directional product must cover the complete full-rate visibility extent");
    }
    encoder.copyBufferToBuffer(
      frame.camera,
      CAMERA_INVERSE_VIEW_PROJECTION_OFFSET,
      frame.settings,
      32,
      64
    );
    if (windEnabled) {
      encoder.copyBufferToBuffer(
        frame.camera,
        CAMERA_VIEW_PROJECTION_OFFSET,
        frame.settings,
        96,
        64
      );
    }
    const geometry: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: frame.settings } },
      { binding: 1, resource: { buffer: frame.geometry.completion } },
      { binding: 2, resource: { buffer: frame.geometry.residentClusters } },
      { binding: 4, resource: { buffer: frame.geometry.instances } },
      { binding: 5, resource: createNativeTextureView(frame.visibility) },
      { binding: 7, resource: createNativeTextureView(frame.output) },
      { binding: 11, resource: { buffer: frame.geometry.banks[0] } },
      { binding: 12, resource: { buffer: frame.geometry.banks[1] } },
      { binding: 13, resource: { buffer: frame.geometry.banks[2] } },
      { binding: 14, resource: { buffer: frame.geometry.banks[3] } }
    ];
    const allowedBindings = frame.clouds ? CLOUD_LIGHTING_BINDINGS : BASE_LIGHTING_BINDINGS;
    const expectedCount = frame.clouds ? 10 : 8;
    const lighting: GPUBindGroupEntry[] = [];
    let seenMask = 0;
    for (let index = 0; index < frame.lighting.length; index++) {
      const entry = frame.lighting[index]!;
      if (allowedBindings.has(entry.binding)) {
        const bit = 1 << entry.binding;
        if ((seenMask & bit) !== 0) {
          throw new Error("Opaque directional bindings must exactly cover the original sampling inputs");
        }
        seenMask |= bit;
        lighting.push(entry);
      }
    }
    lighting.push({ binding: 20, resource: this.sampler! });
    if (bendSssEnabled) {
      lighting.push({ binding: 23, resource: createNativeTextureView(frame.bendSss!) });
    }
    if (lighting.length !== expectedCount + (bendSssEnabled ? 1 : 0)) {
      throw new Error("Opaque directional bindings must exactly cover the original sampling inputs");
    }
    const pass = beginNativeComputePass(encoder, 299, {
      label: "Opaque directional/position-only Sun and VSM"
    });
    pass.setPipeline(program.pipeline);
    pass.setBindGroup(0, this.bindings.create(this.device, { layout: program.layouts[0]!, entries: geometry }));
    pass.setBindGroup(1, this.bindings.create(this.device, { layout: program.layouts[1]!, entries: lighting }));
    if (windEnabled) {
      if (frame.wind === undefined) {
        throw new Error("Wind-enabled opaque directional pass requires GlobalWindField bindings");
      }
      const windEntries: GPUBindGroupEntry[] = [
        { binding: 0, resource: { buffer: frame.wind.uniformBuffer } },
        { binding: 1, resource: frame.wind.textureView },
        { binding: 2, resource: frame.wind.sampler }
      ];
      pass.setBindGroup(2, this.bindings.create(this.device, { layout: program.layouts[2]!, entries: windEntries }));
    }
    pass.dispatchWorkgroups(Math.ceil(frame.output.width / 8), Math.ceil(frame.output.height / 8));
    pass.end();
  }

  releaseFrameResources(): void {
    this.bindings.clear();
  }

  destroy(): void {
    this.destroyed = true;
    this.bindings.clear();
    this.pipelines.clear();
  }
}
