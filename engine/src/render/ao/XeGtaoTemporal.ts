import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { FrameGraph } from "../../framegraph/FrameGraph.js";
import type { ResourceId } from "../../framegraph/ResourceHandle.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import { resolveTextureView } from "../RenderTargetViews.js";
import { XE_GTAO_TEMPORAL_WGSL } from "../../shaders/xegtao/xegtao_temporal.js";
import type { XeGtaoPreparedFields } from "./XeGtaoPreparationPass.js";
import type { XeGtaoMainProducts } from "./XeGtaoMainPass.js";
import { NATIVE_TEMPORAL_SEED_VIEW_BYTES } from "../../gpu/FinalPixelAbi.js";

const AO_TEMPORAL_VIEW_BYTES = 144;

interface History {
  width: number;
  height: number;
  signal: [GPUTexture, GPUTexture];
  guide: [GPUTexture, GPUTexture];
  identity: [GPUTexture, GPUTexture];
  handles: ResourceHandle[];
}
export type XeGtaoTemporalBinder = <T extends object>(
  name: string,
  resolve: (owner: XeGtaoTemporal) => T
) => T;

/** View-local low-rate scalar history. Publication is tied to the ordinary
 * frame command; no roles advance on abort, no private queue submission. */
export class XeGtaoTemporal {
  private readonly pipeline: PreparedComputePipeline;
  private readonly layout: GPUBindGroupLayout;
  private readonly constants: GPUBuffer;
  private readonly constantHandle?: ResourceHandle;
  private readonly bindGroups = new GpuBindGroupCache(8);
  private active: History | null = null;
  private fullExtent = "";
  private pendingExtent = "";
  private pending: History | null = null;
  private readIndex: 0 | 1 = 0;
  private valid = false;
  private preparedValid = false;
  private invalidation = 0;
  private fence: Promise<void> | null = null;
  private retired = 0;
  private stopped = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting,
    programs?: XeGtaoTemporal
  ) {
    if (
      device.limits.maxStorageTexturesPerShaderStage < 3 ||
      device.limits.maxSampledTexturesPerShaderStage < 6 ||
      device.limits.maxStorageBuffersPerShaderStage < 2
    ) {
      throw new RangeError(
        "AO temporal requires three storage textures, six sampled textures and two scene buffers"
      );
    }
    const sampled = (binding: number, sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: GPUShaderStage.COMPUTE,
      texture: { sampleType }
    });
    const storage = (binding: number, format: GPUTextureFormat): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: GPUShaderStage.COMPUTE,
      storageTexture: { access: "write-only", format }
    });
    this.layout =
      programs?.layout ??
      device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
          sampled(1, "float"),
          sampled(2, "uint"),
          sampled(3, "float"),
          sampled(4, "uint"),
          sampled(5, "uint"),
          sampled(6, "uint"),
          { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
          storage(10, "rgba16float"),
          storage(11, "rgba32uint"),
          storage(12, "rgba32uint"),
          { binding: 13, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform", minBindingSize: NATIVE_TEMPORAL_SEED_VIEW_BYTES } },
          { binding: 14, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } }
        ]
      });
    this.pipeline =
      programs?.pipeline ??
      new PreparedComputePipeline(device, {
        label: "XeGTAO/Temporal scalar",
        layout: device.createPipelineLayout({ bindGroupLayouts: [this.layout] }),
        compute: { module: device.createShaderModule({ code: XE_GTAO_TEMPORAL_WGSL }), entryPoint: "main" }
      });
    this.constants = device.createBuffer({
      label: "XeGTAO/temporal camera",
      size: AO_TEMPORAL_VIEW_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    });
    this.constantHandle = accounting?.created(
      { kind: "buffer", owner: "XeGtaoTemporal", category: "history", bytes: AO_TEMPORAL_VIEW_BYTES },
      this.constants
    );
  }
  async preparePipelines(): Promise<void> {
    await this.pipeline.prepare();
  }
  prepare(
    command: GPUCommandContext,
    width: number,
    height: number,
    reset: boolean,
    previousInverseProjection: ArrayLike<number>,
    previousInverseView: ArrayLike<number>
  ): void {
    if (this.pending || this.stopped) {
      throw new Error("AO temporal requires a live frame boundary");
    }
    const w = Math.ceil(width / 2),
      h = Math.ceil(height / 2);
    if (
      w > this.device.limits.maxTextureDimension2D ||
      h > this.device.limits.maxTextureDimension2D ||
      Math.ceil(w / 8) > this.device.limits.maxComputeWorkgroupsPerDimension ||
      Math.ceil(h / 8) > this.device.limits.maxComputeWorkgroupsPerDimension
    ) {
      throw new RangeError("AO history exceeds texture/dispatch capacity");
    }
    const extent = `${width}x${height}`;
    const reusable = this.active?.width === w && this.active.height === h && this.fullExtent === extent;
    this.pendingExtent = extent;
    this.pending = reusable ? this.active : this.allocate(w, h);
    this.preparedValid = reusable && this.valid && !reset;
    const bytes = new ArrayBuffer(AO_TEMPORAL_VIEW_BYTES);
    new Uint32Array(bytes)[0] = Number(this.preparedValid);
    const matrices = new Float32Array(bytes);
    matrices.set(previousInverseProjection, 4);
    matrices.set(previousInverseView, 20);
    command.writeBuffer(this.constants, 0, bytes, 0, AO_TEMPORAL_VIEW_BYTES);
    const epoch = this.invalidation;
    command.onFinished.addOne(() => {
      if (!this.pending) {
        return;
      }
      if (this.pending !== this.active) {
        this.retire(this.active, this.fence);
      }
      this.active = this.pending;
      this.fullExtent = this.pendingExtent;
      this.pending = null;
      this.readIndex = this.readIndex === 0 ? 1 : 0;
      this.valid = epoch === this.invalidation;
      this.fence = command.gpuDone;
    });
    command.onAborted.addOne(() => this.abort());
  }
  private allocate(width: number, height: number): History {
    const handles: ResourceHandle[] = [],
      textures: GPUTexture[] = [];
    const pair = (format: GPUTextureFormat, name: string, bpp: number): [GPUTexture, GPUTexture] => {
      const create = (index: number) => {
        const texture = this.device.createTexture({
          label: `XeGTAO/history ${name} ${index}`,
          size: [width, height],
          format,
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC
        });
        textures.push(texture);
        const handle = this.accounting?.created(
          {
            kind: "texture",
            owner: "XeGtaoTemporal",
            category: "history",
            bytes: width * height * bpp,
            label: texture.label
          },
          texture
        );
        if (handle !== undefined) {
          handles.push(handle);
        }
        return texture;
      };
      return [create(0), create(1)];
    };
    try {
      return {
        width,
        height,
        signal: pair("rgba16float", "signal", 8),
        guide: pair("rgba32uint", "guide", 16),
        identity: pair("rgba32uint", "lineage", 16),
        handles
      };
    } catch (error) {
      for (const texture of textures) {
        texture.destroy();
      }
      for (const handle of handles) {
        this.accounting?.destroyed(handle);
      }
      throw error;
    }
  }
  addToGraph(
    graph: FrameGraph,
    input: {
      prepared: XeGtaoPreparedFields;
      main: XeGtaoMainProducts;
      signal: ResourceId;
      visibility: ResourceId;
      instances: ResourceId;
      sourceInstances?: ResourceId;
      work: ResourceId;
      seedView: ResourceId;
    },
    bind: XeGtaoTemporalBinder
  ): ResourceId {
    const imported = (name: "signal" | "guide" | "identity", current: boolean) =>
      graph.import_resource(
        `XeGTAO/${current ? "current" : "previous"} ${name}`,
        { kind: "imported", domain: "internal-half" },
        bind(`${name}/${current}`, (owner) => {
          if (!owner.pending) {
            throw new Error("AO history role is not prepared");
          }
          return owner.pending[name][current ? 1 - owner.readIndex : owner.readIndex]!;
        })
      );
    const previous = [imported("signal", false), imported("guide", false), imported("identity", false)];
    const target = [imported("signal", true), imported("guide", true), imported("identity", true)];
    const constants = graph.import_resource(
      "XeGTAO/temporal camera",
      { kind: "imported" },
      bind("constants", (owner) => owner.constants)
    );
    let output = -1,
      guide = -1,
      identity = -1;
    const pass = graph.add("XeGTAO/Temporal scalar", {}, (_data, resources, context) => {
      const ids = [
        input.prepared.constants,
        input.signal,
        input.main.guide,
        ...previous,
        input.visibility,
        input.work,
        input.instances,
        constants,
        output,
        guide,
        identity,
        input.seedView,
        input.sourceInstances ?? input.instances
      ];
      const entries = ids.map((id, binding) => ({
        binding,
        resource:
          binding === 0 || (binding >= 7 && binding <= 9) || binding === 13 || binding === 14
            ? { buffer: resources.get(id) as GPUBuffer }
            : resolveTextureView(resources.get(id))
      }));
      const compute = beginNativeComputePass(context.encoder as GPUCommandContext, 244, {
        label: "XeGTAO/Temporal"
      });
      compute.setPipeline(this.pipeline.requirePrepared());
      compute.setBindGroup(0, this.bindGroups.create(this.device, { layout: this.layout, entries }));
      compute.dispatchWorkgroups(Math.ceil(input.main.workWidth / 8), Math.ceil(input.main.workHeight / 8));
      compute.end();
    });
    for (const id of [
      input.prepared.constants,
      input.signal,
      input.main.guide,
      ...previous,
      input.visibility,
      input.work,
      input.seedView,
      input.instances,
      ...(input.sourceInstances !== undefined ? [input.sourceInstances] : []),
      constants
    ]) {
      pass.read(id);
    }
    output = pass.write(target[0]!);
    guide = pass.write(target[1]!);
    identity = pass.write(target[2]!);
    pass.make_side_effect();
    return output;
  }
  invalidate(): void {
    this.valid = false;
    this.invalidation++;
  }
  abort(): void {
    if (this.pending !== this.active) {
      this.retire(this.pending, null);
    }
    this.pending = null;
  }
  releaseHistory(): void {
    this.abort();
    this.retire(this.active, this.fence);
    this.active = null;
    this.valid = false;
  }
  private retire(history: History | null, fence: Promise<void> | null): void {
    if (!history) {
      return;
    }
    const bytes = history.width * history.height * 80;
    for (const handle of history.handles) {
      this.accounting?.setRetired(handle, fence !== null);
    }
    const release = () => {
      for (const pair of [history.signal, history.guide, history.identity]) {
        for (const texture of pair) {
          texture.destroy();
        }
      }
      for (const handle of history.handles) {
        this.accounting?.destroyed(handle);
      }
      if (fence) {
        this.retired -= bytes;
      }
    };
    if (fence) {
      this.retired += bytes;
      void fence.then(release, release);
    } else {
      release();
    }
  }
  get allocatedBytes(): number {
    const bytes = (history: History | null) => (history ? history.width * history.height * 80 : 0);
    return bytes(this.active) + (this.pending !== this.active ? bytes(this.pending) : 0) + this.retired +
      (this.stopped ? 0 : AO_TEMPORAL_VIEW_BYTES);
  }
  evidence() {
    return {
      valid: this.valid,
      inputValid: this.preparedValid,
      readIndex: this.readIndex,
      allocatedBytes: this.allocatedBytes,
      retiredBytes: this.retired
    };
  }
  destroy(): void {
    if (this.stopped) {
      return;
    }
    this.releaseHistory();
    this.stopped = true;
    this.constants.destroy();
    if (this.constantHandle !== undefined) {
      this.accounting?.destroyed(this.constantHandle);
    }
  }
}
