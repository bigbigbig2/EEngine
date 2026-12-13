import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import {
  estimateTextureBytes,
  type ResourceAccounting,
  type ResourceHandle
} from "../../gpu/ResourceAccounting.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import {
  CONTACT_AO_TILE_INTERIOR,
  CONTACT_AO_UNIFORM_BYTES,
  CONTACT_AO_WG_SIZE,
  contactAoOutputExtent,
  contactAoWgsl
} from "../../shaders/ao/contact_ao.js";
import { AO_PROFILES, type AmbientOcclusionMode } from "./AmbientOcclusionSettings.js";
import { buildXeGtaoHilbertLut, XE_GTAO_HILBERT_SIZE } from "./XeGtaoNoise.js";
import { packXeGtaoPreparation } from "./XeGtaoPreparationAbi.js";

export interface ContactAoFrameData {
  readonly projection: ArrayLike<number>;
  readonly viewMatrix: ArrayLike<number>;
  readonly radiusMeters: number;
  readonly farRadiusMeters?: number;
  readonly metersPerWorldUnit: number;
  readonly strength: number;
  readonly finalValuePower: number;
  readonly noiseIndex: number;
  readonly frameIndex: number;
  readonly deferredGbuf?: GPUTexture;
}

export interface ContactAoGraphInput {
  readonly width: number;
  readonly height: number;
  readonly mode: AmbientOcclusionMode;
  readonly depth: ResourceId;
  readonly depthPyramid: ResourceId;
  readonly deferredGbuf?: ResourceId;
  readonly frame: ContactAoFrameData;
}

export interface ContactAoProducts {
  readonly texture: ResourceId;
  readonly width: number;
  readonly height: number;
  readonly mode: AmbientOcclusionMode;
}

/**
 * Single-pass half-resolution Horizon Contact AO owner (`ContactAO/horizon & LDS bilateral`).
 *
 * Replaces the retired 6-pass `XeGtaoPreparationPass` + `XeGtaoMainPass` + `XeGtaoFilterPass`
 * + `XeGtaoTemporal` chain with 1 compute pass reading `deferred_gbuf` real mapped normals and
 * the shared `UnifiedDepthPyramid`, with zero persistent AO history memory.
 */
export class ContactAoPass {
  private readonly layouts = new Map<string, GPUBindGroupLayout>();
  private readonly pipelines = new Map<AmbientOcclusionMode, PreparedComputePipeline>();
  private readonly bindGroups = new GpuBindGroupCache();
  private readonly uniformData = new ArrayBuffer(CONTACT_AO_UNIFORM_BYTES);
  private readonly uniformBytes = new Uint8Array(this.uniformData);
  private readonly uniformF32 = new Float32Array(this.uniformData);
  private readonly uniformU32 = new Uint32Array(this.uniformData);
  private hilbertTexture: GPUTexture | null = null;
  private hilbertView: GPUTextureView | null = null;
  private dummyGbufTexture: GPUTexture | null = null;
  private dummyGbufView: GPUTextureView | null = null;
  private uniformBuffer: GPUBuffer | null = null;
  private readonly handles = new Map<GPUBuffer | GPUTexture, ResourceHandle>();
  private diagnosticCaptureTarget: GPUTexture | null = null;
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  private track(resource: GPUBuffer | GPUTexture, kind: "buffer" | "texture", bytes: number): void {
    if (this.accounting !== undefined) {
      this.handles.set(
        resource,
        this.accounting.created({ owner: "ContactAO", category: "resident", kind, bytes, label: resource.label }, resource)
      );
    }
  }

  private retireResource(resource: GPUBuffer | GPUTexture | null, fence?: Promise<unknown>): void {
    if (resource === null) {
      return;
    }
    const handle = this.handles.get(resource);
    this.handles.delete(resource);
    if (fence === undefined) {
      resource.destroy();
      if (handle !== undefined) {
        this.accounting?.destroyed(handle);
      }
      return;
    }
    if (handle !== undefined) {
      this.accounting?.setState(handle, "retiring");
    }
    const finalize = () => {
      resource.destroy();
      if (handle !== undefined) {
        this.accounting?.destroyed(handle);
      }
    };
    void fence.then(finalize, finalize);
  }

  /** Cold diagnostic one-shot copy of the next encoded AO texture (0 B / 0 Pass when unused). */
  armDiagnosticCapture(target: GPUTexture): void {
    this.diagnosticCaptureTarget = target;
  }

  clearDiagnosticCapture(): void {
    this.diagnosticCaptureTarget = null;
  }

  async preparePipelines(mode: AmbientOcclusionMode): Promise<void> {
    if (this.destroyed) {
      throw new Error("ContactAoPass is destroyed");
    }
    this.ensureStaticTextures();
    await this.getPipeline(mode).prepare();
  }

  private ensureStaticTextures(): void {
    if (this.hilbertTexture === null) {
      const lut = new Uint16Array(buildXeGtaoHilbertLut());
      const tex = this.device.createTexture({
        label: "ContactAO/hilbert LUT",
        size: [XE_GTAO_HILBERT_SIZE, XE_GTAO_HILBERT_SIZE],
        format: "r16uint",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
      });
      this.device.queue.writeTexture(
        { texture: tex },
        lut.buffer as ArrayBuffer,
        { bytesPerRow: XE_GTAO_HILBERT_SIZE * 2 },
        [XE_GTAO_HILBERT_SIZE, XE_GTAO_HILBERT_SIZE]
      );
      this.hilbertTexture = tex;
      this.hilbertView = createNativeTextureView(tex);
      this.track(
        tex,
        "texture",
        estimateTextureBytes({ format: "r16uint", width: XE_GTAO_HILBERT_SIZE, height: XE_GTAO_HILBERT_SIZE })
      );
    }
    if (this.dummyGbufTexture === null) {
      const dummy = this.device.createTexture({
        label: "ContactAO/dummy deferred RT2",
        size: [1, 1],
        format: "rg32uint",
        usage: GPUTextureUsage.TEXTURE_BINDING
      });
      this.dummyGbufTexture = dummy;
      this.dummyGbufView = createNativeTextureView(dummy);
      this.track(dummy, "texture", estimateTextureBytes({ format: "rg32uint", width: 1, height: 1 }));
    }
    if (this.uniformBuffer === null) {
      this.uniformBuffer = this.device.createBuffer({
        label: "ContactAO/uniforms",
        size: CONTACT_AO_UNIFORM_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.track(this.uniformBuffer, "buffer", CONTACT_AO_UNIFORM_BYTES);
    }
  }

  private getLayout(format: GPUTextureFormat): GPUBindGroupLayout {
    const existing = this.layouts.get(format);
    if (existing !== undefined) {
      return existing;
    }
    const layout = this.device.createBindGroupLayout({
      label: `ContactAO/layout/${format}`,
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          buffer: { type: "uniform", minBindingSize: CONTACT_AO_UNIFORM_BYTES }
        },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "depth" } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "unfilterable-float" } },
        {
          binding: 3,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: "uint", viewDimension: "2d" }
        },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "uint" } },
        {
          binding: 5,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { format, access: "write-only" }
        }
      ]
    });
    this.layouts.set(format, layout);
    return layout;
  }

  private getPipeline(mode: AmbientOcclusionMode): PreparedComputePipeline {
    const existing = this.pipelines.get(mode);
    if (existing !== undefined) {
      return existing;
    }
    const format = AO_PROFILES[mode].format;
    const layout = this.getLayout(format);
    const prepared = new PreparedComputePipeline(this.device, {
      label: `ContactAO/${mode}`,
      layout: this.device.createPipelineLayout({
        label: `ContactAO/pipeline-layout/${mode}`,
        bindGroupLayouts: [layout]
      }),
      compute: {
        module: this.device.createShaderModule({
          label: `ContactAO/shader/${mode}`,
          code: contactAoWgsl(mode)
        }),
        entryPoint: "main"
      }
    });
    this.pipelines.set(mode, prepared);
    return prepared;
  }

  addToGraph(graph: FrameGraph, input: ContactAoGraphInput): ContactAoProducts {
    this.ensureStaticTextures();
    const profile = AO_PROFILES[input.mode];
    const [outW, outH] = contactAoOutputExtent(input.width, input.height, input.mode);
    const tileStep = profile.filters > 0 ? CONTACT_AO_TILE_INTERIOR : CONTACT_AO_WG_SIZE;
    const groupsX = Math.ceil(outW / tileStep);
    const groupsY = Math.ceil(outH / tileStep);

    let outTexId = -1;
    const pass = graph.add(
      "ContactAO/horizon & LDS bilateral",
      { frame: input.frame },
      (data, resources, context) => {
        const command = context.encoder as GPUCommandContext;
        const f = data.frame;
        const prepBytes = new Uint8Array(
          packXeGtaoPreparation({
            width: input.width,
            height: input.height,
            projection: f.projection,
            radiusMeters: f.radiusMeters,
            farRadiusMeters: f.farRadiusMeters,
            metersPerWorldUnit: f.metersPerWorldUnit,
            strength: f.strength,
            finalValuePower: f.finalValuePower,
            // Live Hilbert blue-noise rotation index for spatio-temporal TAA convergence.
            noiseIndex: f.noiseIndex
          })
        );
        this.uniformBytes.set(prepBytes, 0);
        // Column-major camera viewMatrix 3x3 rotation (columns 0, 1, 2).
        this.uniformF32[24] = f.viewMatrix[0]!;
        this.uniformF32[25] = f.viewMatrix[1]!;
        this.uniformF32[26] = f.viewMatrix[2]!;
        this.uniformF32[27] = 0;
        this.uniformF32[28] = f.viewMatrix[4]!;
        this.uniformF32[29] = f.viewMatrix[5]!;
        this.uniformF32[30] = f.viewMatrix[6]!;
        this.uniformF32[31] = 0;
        this.uniformF32[32] = f.viewMatrix[8]!;
        this.uniformF32[33] = f.viewMatrix[9]!;
        this.uniformF32[34] = f.viewMatrix[10]!;
        this.uniformF32[35] = 0;

        const gbufTex =
          f.deferredGbuf ??
          (input.deferredGbuf !== undefined
            ? (() => {
                const res = resources.get(input.deferredGbuf) as GPUTexture & { gpu_texture?: GPUTexture };
                return res.gpu_texture ?? res;
              })()
            : undefined);
        const hasGbuf =
          gbufTex !== undefined &&
          gbufTex.width === input.width &&
          gbufTex.height === input.height &&
          gbufTex.format === "rg32uint";
        this.uniformU32[36] = outW >>> 0;
        this.uniformU32[37] = outH >>> 0;
        this.uniformU32[38] = f.frameIndex >>> 0;
        this.uniformU32[39] = hasGbuf ? 1 : 0;

        const uniformBuf = this.uniformBuffer!;
        command.writeBuffer(uniformBuf, 0, this.uniformData, 0, CONTACT_AO_UNIFORM_BYTES);

        const gbufView = hasGbuf
          ? createNativeTextureView(gbufTex!)
          : this.dummyGbufView!;

        const layout = this.getLayout(profile.format);
        const group = this.bindGroups.create(this.device, {
          layout,
          entries: [
            { binding: 0, resource: { buffer: uniformBuf } },
            { binding: 1, resource: resolveTextureView(resources.get(input.depth)) },
            { binding: 2, resource: resolveTextureView(resources.get(input.depthPyramid)) },
            { binding: 3, resource: gbufView },
            { binding: 4, resource: this.hilbertView! },
            { binding: 5, resource: resolveTextureView(resources.get(outTexId)) }
          ]
        });

        const compute = beginNativeComputePass(command, 359, {
          label: "ContactAO/horizon & LDS bilateral"
        });
        compute.setPipeline(this.getPipeline(input.mode).requirePrepared());
        compute.setBindGroup(0, group);
        compute.dispatchWorkgroups(groupsX, groupsY);
        compute.end();

        if (this.diagnosticCaptureTarget !== null) {
          const dst = this.diagnosticCaptureTarget;
          this.diagnosticCaptureTarget = null;
          const outRes = resources.get(outTexId) as GPUTexture & { gpu_texture?: GPUTexture };
          const src = outRes.gpu_texture ?? outRes;
          if (dst.width === src.width && dst.height === src.height && dst.format === src.format) {
            command.gpu_encoder.copyTextureToTexture(
              { texture: src },
              { texture: dst },
              [src.width, src.height, 1]
            );
          }
        }
      }
    );

    pass.read(input.depth);
    pass.read(input.depthPyramid);
    if (input.deferredGbuf !== undefined) {
      pass.read(input.deferredGbuf);
    }
    outTexId = pass.create("ContactAO/visibility", {
      kind: "transient_texture",
      width: outW,
      height: outH,
      format: profile.format,
      domain: profile.rate === 1 ? "internal-full" : "internal-half",
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });

    return {
      texture: outTexId,
      width: outW,
      height: outH,
      mode: input.mode
    };
  }

  releaseFrameResources(): void {
    this.bindGroups.clear();
  }

  /** Releases all GPU buffers/textures after the last reader fence so disabled AO holds 0 B. */
  release(fence: Promise<unknown> = Promise.resolve()): void {
    if (this.hilbertTexture === null && this.dummyGbufTexture === null && this.uniformBuffer === null) {
      return;
    }
    this.bindGroups.clear();
    this.retireResource(this.hilbertTexture, fence);
    this.hilbertTexture = null;
    this.hilbertView = null;
    this.retireResource(this.dummyGbufTexture, fence);
    this.dummyGbufTexture = null;
    this.dummyGbufView = null;
    this.retireResource(this.uniformBuffer, fence);
    this.uniformBuffer = null;
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.diagnosticCaptureTarget = null;
    this.bindGroups.clear();
    this.pipelines.clear();
    this.layouts.clear();
    this.retireResource(this.hilbertTexture);
    this.hilbertTexture = null;
    this.hilbertView = null;
    this.retireResource(this.dummyGbufTexture);
    this.dummyGbufTexture = null;
    this.dummyGbufView = null;
    this.retireResource(this.uniformBuffer);
    this.uniformBuffer = null;
  }
}
