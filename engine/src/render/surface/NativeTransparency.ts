import { createNativeTextureView } from "../../gpu/GPUTextureDescriptors.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { GpuNativeMaterialPublication } from "../../gpu/GpuNativeMaterialPublication.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { NativeSurfaceGeometry } from "./NativeSurface.js";
import type { ViewGeometryExecution } from "../ViewGeometryExecution.js";
import { VIEW_GEOMETRY_BIN_WORDS } from "../../gpu/ViewGeometryAbi.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import { beginNativeRenderPass, recordNativeFact } from "../../devtools/NativeScopes.js";
import type { ResourceHandle } from "../../gpu/ResourceAccounting.js";
import { NATIVE_OIT_LAYER_COUNT } from "../../shaders/native_transparency.js";
import { PreparedComputePipeline } from "../../gpu/PreparedPipeline.js";

export interface NativeTransparencyFrame {
  readonly geometry: NativeSurfaceGeometry;
  readonly publication: GpuNativeMaterialPublication;
  readonly capacity: number;
  readonly execution: ViewGeometryExecution;
  readonly camera: GPUBuffer;
  readonly preExposure: GPUBuffer;
  readonly frameIndex: number;
  readonly lightingDiagnostic: number;
  readonly worldToUnit: number;
  readonly depth: GPUTexture;
  readonly accumulation: GPUTexture;
  readonly reveal: GPUTexture;
  readonly nearColor: GPUTexture;
  readonly layers: GPUBuffer;
  readonly temporal?: {
    readonly receiver: GPUTexture;
    readonly depth: GPUTexture;
    readonly view: Uint8Array<ArrayBuffer>;
  };
  readonly lightingEntries: readonly GPUBindGroupEntry[];
  readonly virtualFeedback?: GPUBuffer;
}
interface Allocation {
  readonly geometry: NativeSurfaceGeometry;
  readonly publication: GpuNativeMaterialPublication;
  readonly view: GPUBuffer;
  readonly parameters: GPUBuffer;
  readonly shadingView: GPUBuffer;
  readonly routes: readonly GPUBuffer[];
  readonly inputs: readonly GPUBuffer[];
  readonly handles: readonly ResourceHandle[];
}

/** One native forward owner per View. Borrows exact resident geometry and the
 * bounded indexed packet from ViewGeometryExecution. All windows insert their
 * near layers before any window shades; each packet is consumed before reuse.
 * Commands scale with program/binding bins and the bounded packet windows. */
export class NativeTransparency {
  private state: Allocation | null = null;
  private readonly groups = new GpuBindGroupCache();
  private lastFence: Promise<void> = Promise.resolve();
  private readonly retired = new Set<Allocation>();
  private stopped = false;

  readonly airSampler: GPUSampler;
  private readonly clearLayers: PreparedComputePipeline;
  constructor(private readonly graphics: GraphicsContext) {
    this.airSampler = graphics.samplers.obtain({ minFilter: "linear", magFilter: "linear" });
    const layout = graphics.device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: 4, buffer: { type: "storage" } }]
    });
    this.clearLayers = new PreparedComputePipeline(graphics.device, {
      layout: graphics.device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      compute: {
        entryPoint: "main",
        module: graphics.device.createShaderModule({
          code: `
@group(0) @binding(0) var<storage, read_write> layers: array<u32>;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) id: vec3u) {
  let index = id.y * 65535u * 256u + id.x;
  if index < arrayLength(&layers) { layers[index] = 0xffffffffu; }
}`
        })
      }
    });
  }

  async preparePipelines(): Promise<void> {
    await this.clearLayers.prepare();
  }

  encode(command: GPUCommandContext, frame: NativeTransparencyFrame): void {
    if (this.stopped || command.closed || frame.publication.transparentRoutes.length === 0) {
      throw new Error("Native transparency requires a live complete forward publication");
    }
    const device = this.graphics.device;
    if (
      !Number.isFinite(frame.worldToUnit) ||
      frame.worldToUnit <= 0 ||
      frame.accumulation.format !== "rgba32float" ||
      frame.reveal.format !== "r32float" ||
      frame.nearColor.format !== "rgba16float" ||
      frame.nearColor.width !== frame.depth.width ||
      frame.nearColor.height !== frame.depth.height ||
      frame.layers.size < frame.depth.width * frame.depth.height * NATIVE_OIT_LAYER_COUNT * 4 ||
      frame.depth.format !== "depth32float" ||
      frame.accumulation.width !== frame.depth.width ||
      frame.accumulation.height !== frame.depth.height ||
      frame.reveal.width !== frame.depth.width ||
      frame.reveal.height !== frame.depth.height
    ) {
      throw new RangeError("Native transparency requires matched FP32 targets, depth and world scale");
    }
    if (frame.temporal && (
      frame.temporal.receiver.format !== "rgba32float" ||
      frame.temporal.depth.format !== "depth32float" ||
      frame.temporal.receiver.width !== frame.depth.width ||
      frame.temporal.receiver.height !== frame.depth.height ||
      frame.temporal.depth.width !== frame.depth.width ||
      frame.temporal.depth.height !== frame.depth.height
    )) {
      throw new RangeError("Native transparent receiver requires matched motion/depth domains");
    }
    if (
      frame.publication.transparentRoutes.some((route) => route.program.virtualTextures) &&
      !frame.virtualFeedback
    ) {
      throw new Error("Native transparency requires the shared frame VT feedback writer");
    }
    const previous = this.state;
    if (
      !previous ||
      previous.publication !== frame.publication ||
      previous.geometry.completion !== frame.geometry.completion ||
      previous.geometry.residentClusters !== frame.geometry.residentClusters ||
      previous.geometry.instances !== frame.geometry.instances ||
      previous.geometry.banks.some((bank, index) => bank !== frame.geometry.banks[index])
    ) {
      this.state = this.allocate(frame);
      if (previous) {
        this.retired.add(previous);
        void this.lastFence.then(() => this.release(previous));
      }
      this.groups.clear();
    }
    const state = this.state!;
    const encoder = command.gpu_encoder;
    command.onFinished.addOne(() => {
      this.lastFence = command.gpuDone;
    });
    command.writeBuffer(
      state.parameters,
      0,
      new Float32Array([1, frame.worldToUnit, frame.frameIndex, frame.lightingDiagnostic]).buffer,
      0,
      16
    );
    command.writeBuffer(
      state.shadingView,
      0,
      new Uint32Array([frame.depth.width, frame.depth.height, frame.frameIndex, frame.lightingDiagnostic])
        .buffer,
      0,
      16
    );
    encoder.copyBufferToBuffer(frame.preExposure, 0, state.parameters, 0, 4);
    encoder.copyBufferToBuffer(frame.camera, 384, state.view, 0, 64);
    encoder.copyBufferToBuffer(frame.camera, 128, state.view, 64, 64);
    encoder.copyBufferToBuffer(frame.camera, 240, state.view, 128, 12);
    const temporalView = frame.temporal
      ? command.allocateTransientBufferAndLoad(frame.temporal.view.buffer, GPUBufferUsage.UNIFORM)
      : undefined;
    const clear = encoder.beginComputePass({ label: "Transparency/clear bounded layers" });
    const clearPipeline = this.clearLayers.requirePrepared();
    clear.setPipeline(clearPipeline);
    clear.setBindGroup(
      0,
      this.groups.create(device, {
        layout: clearPipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: frame.layers } }]
      })
    );
    const groups = Math.ceil(frame.layers.size / 4 / 256);
    clear.dispatchWorkgroups(Math.min(groups, 65535), Math.ceil(groups / 65535));
    clear.end();
    let indirectDraws = 0;
    const phases = frame.temporal ? ["insert", "shade", "temporal"] : ["insert", "shade"];
    for (const phase of phases) {
      const insertion = phase === "insert";
      const temporal = phase === "temporal";
      frame.execution.encodePackets(command, (first) => {
        const pass = beginNativeRenderPass(command, 287, {
          label: temporal ? "Transparency/temporal receiver" : insertion ? "Transparency/near layer insertion" : "Transparency/native layered shading",
          ...(temporal
            ? {
                colorAttachments: [{
                  view: createNativeTextureView(frame.temporal!.receiver),
                  loadOp: first ? ("clear" as const) : ("load" as const),
                  storeOp: "store" as const,
                  clearValue: [0, 0, 0, 0]
                }]
              }
            : insertion
            ? {
                colorAttachments: [
                  {
                    view: createNativeTextureView(frame.nearColor),
                    loadOp: first ? ("clear" as const) : ("load" as const),
                    storeOp: "discard" as const,
                    clearValue: [0, 0, 0, 0]
                  }
                ]
              }
            : {
                colorAttachments: [
                  {
                    view: createNativeTextureView(frame.accumulation),
                    loadOp: first ? "clear" : "load",
                    storeOp: "store",
                    clearValue: [0, 0, 0, 0]
                  },
                  {
                    view: createNativeTextureView(frame.reveal),
                    loadOp: first ? "clear" : "load",
                    storeOp: "store",
                    clearValue: [1, 1, 1, 1]
                  },
                  {
                    view: createNativeTextureView(frame.nearColor),
                    loadOp: first ? "clear" : "load",
                    storeOp: "store",
                    clearValue: [0, 0, 0, 0]
                  }
                ]
              }),
          depthStencilAttachment: temporal
            ? {
                view: createNativeTextureView(frame.temporal!.depth),
                depthLoadOp: first ? "clear" : "load",
                depthStoreOp: "store",
                depthClearValue: 0
              }
            : { view: createNativeTextureView(frame.depth), depthReadOnly: true }
        });
        for (const [bin, route] of frame.publication.transparentRoutes.entries()) {
          const compiled = temporal ? frame.publication.temporalPipeline(bin) : insertion
            ? frame.publication.insertionPipeline(bin)
            : frame.publication.forwardPipeline(bin);
          const lightingEntries = [
            ...frame.lightingEntries,
            { binding: 4, resource: { buffer: state.shadingView } }
          ];
          const descriptor = temporal ? route.temporal : insertion ? route.insertion : route.descriptor;
          const lighting = descriptor.groups[1]!.map((layout) => {
            const entry = lightingEntries.find((entry) => entry.binding === layout.binding);
            if (!entry) {
              throw new Error(`Native transparency missing lighting binding ${layout.binding}`);
            }
            return entry;
          });
          pass.setBindGroup(
            1,
            this.groups.create(device, { layout: compiled.layouts[1]!, entries: lighting })
          );
          pass.setBindGroup(
            2,
            this.groups.create(device, {
              layout: compiled.layouts[2]!,
              entries: [
                { binding: 0, resource: { buffer: frame.publication.data } },
                { binding: 5, resource: { buffer: frame.publication.transparentDirectory } },
                { binding: 4, resource: { buffer: state.inputs[bin]! } },
                ...(route.program.virtualTextures
                  ? [{ binding: 1, resource: { buffer: frame.virtualFeedback! } }]
                  : [])
              ]
            })
          );
          pass.setBindGroup(
            3,
            this.groups.create(device, { layout: compiled.layouts[3]!, entries: route.materialEntries })
          );
          for (let partition = 0; partition < 2; partition++) {
            pass.setPipeline(compiled.pipelines[partition & 1]!);
            const geometry = frame.geometry;
            const packetBin = bin * 2 + partition;
            const entries: GPUBindGroupEntry[] = [
              { binding: 0, resource: { buffer: frame.execution.payload } },
              { binding: 1, resource: { buffer: geometry.completion } },
              { binding: 2, resource: { buffer: geometry.residentClusters } },
              { binding: 3, resource: { buffer: geometry.instances } },
              { binding: 4, resource: { buffer: state.view } },
              { binding: 5, resource: { buffer: state.routes[packetBin]! } },
              { binding: 6, resource: { buffer: frame.execution.packetControl } },
              ...geometry.banks.map((buffer, bank) => ({ binding: 7 + bank, resource: { buffer } })),
              { binding: 13, resource: createNativeTextureView(frame.depth) },
              { binding: 14, resource: { buffer: state.parameters } },
              { binding: 15, resource: { buffer: frame.layers } },
              ...(temporal ? [{ binding: 16, resource: { buffer: temporalView! } }] : [])
            ];
            pass.setBindGroup(0, this.groups.create(device, { layout: compiled.layouts[0]!, entries }));
            pass.setIndexBuffer(
              frame.execution.payload,
              "uint32",
              frame.execution.capacity.indexWord * 4,
              frame.execution.capacity.triangleCapacity * 12
            );
            pass.drawIndexedIndirect(
              frame.execution.packetControl,
              (16 + packetBin * VIEW_GEOMETRY_BIN_WORDS + 6) * 4
            );
            indirectDraws++;
          }
        }
        pass.end();
      });
    }
    recordNativeFact(encoder, "transparency.routes", frame.publication.transparentRoutes.length);
    recordNativeFact(encoder, "transparency.indirectDraws", indirectDraws);
    recordNativeFact(
      encoder,
      "transparency.attachmentBytes",
      frame.depth.width * frame.depth.height * (28 + NATIVE_OIT_LAYER_COUNT * 4 + (frame.temporal ? 20 : 0))
    );
  }

  private allocate(frame: NativeTransparencyFrame): Allocation {
    const device = this.graphics.device;
    const handles: ResourceHandle[] = [];
    const buffers: GPUBuffer[] = [];
    const make = (values: ArrayBufferView<ArrayBuffer>): GPUBuffer => {
      const buffer = device.createBuffer({
        label: "Transparency/view and route",
        size: values.byteLength,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        mappedAtCreation: true
      });
      new Uint8Array(buffer.getMappedRange()).set(
        new Uint8Array(values.buffer, values.byteOffset, values.byteLength)
      );
      buffer.unmap();
      buffers.push(buffer);
      handles.push(
        this.graphics.resource_accounting.created(
          {
            kind: "buffer",
            category: "transient",
            owner: "NativeTransparency",
            bytes: buffer.size,
            label: buffer.label
          },
          buffer
        )
      );
      return buffer;
    };
    const geometry = frame.geometry;

    try {
      const view = new Uint32Array(40);
      view.set([frame.execution.capacity.indexWord, frame.execution.capacity.primitiveWord, 0, 0], 36);
      return {
        geometry,
        publication: frame.publication,
        view: make(view),
        parameters: make(new Float32Array(4)),
        shadingView: make(new Uint32Array(4)),
        routes: frame.publication.transparentRoutes.flatMap((_route, bin) =>
          [0, 1].map((side) => make(new Uint32Array([bin, bin * 2 + side, 0, 0])))
        ),
        inputs: frame.publication.transparentRoutes.map((route) =>
          make(new Float32Array(Math.max(1, route.program.inputCount) * 4))
        ),
        handles
      };
    } catch (error) {
      buffers.forEach((buffer) => buffer.destroy());
      handles.forEach((handle) => this.graphics.resource_accounting.destroyed(handle));
      throw error;
    }
  }

  private release(state: Allocation): void {
    if (this.retired.has(state) || this.state === state) {
      // Geometry resources retire with their View owner.
    } else {
      return;
    }
    [state.view, state.parameters, state.shadingView, ...state.routes, ...state.inputs].forEach((buffer) =>
      buffer.destroy()
    );
    state.handles.forEach((handle) => this.graphics.resource_accounting.destroyed(handle));
    this.retired.delete(state);
  }

  releaseFrameResources(completion: Promise<void>): void {
    const state = this.state;
    if (!state) {
      return;
    }
    this.state = null;
    this.groups.clear();
    this.retired.add(state);
    void completion.then(() => this.release(state));
  }

  destroy(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.groups.clear();
    if (this.state) {
      this.release(this.state);
      this.state = null;
    }
    for (const state of this.retired) {
      this.release(state);
    }
  }
}
