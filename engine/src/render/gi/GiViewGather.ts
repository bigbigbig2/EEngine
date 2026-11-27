import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import { GI_SCENE_HIT_BYTES, GI_SCENE_RAY_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { GI_VIEW_GATHER_WGSL, GI_VIEW_QUERY_LIMIT } from "../../shaders/gi/gi_view_gather.js";
import { GI_VIEW_RECEIVER_BYTES, GI_VIEW_RECEIVER_WORKGROUP } from "../../shaders/gi/gi_view_receiver.js";
import type { NativeSurfaceGeometry } from "../surface/NativeSurface.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import type { GiSceneMaterials } from "./GiSceneMaterials.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";
import type { GiWorldField } from "./GiWorldField.js";

const stages = ["gi_choose_links", "gi_publish_view", "gi_publish_proven_view"] as const;
type Stage = typeof stages[number];
const caches = new WeakMap<GPUDevice, Promise<ReadonlyMap<Stage, GPUComputePipeline>>>();

export class GiViewGather extends GiGpuOwner {
  readonly diffuse: GPUTexture;
  readonly visibility: GPUTexture;
  readonly identity: GPUTexture;
  /** Diagnostics: packed finest / verdict level per tile (GI_VIEW_LEVEL_SHIFT). */
  readonly levels: GPUTexture;
  private readonly receivers: GPUBuffer;
  private readonly links: GPUBuffer;
  private readonly result: GPUBuffer;
  private readonly linked: GPUBuffer;
  private readonly sampling: GPUBuffer;
  private readonly empty: GPUBuffer;
  readonly width: number;
  readonly height: number;
  readonly linkCount: number;
  get diagnosticLinkHits(): GPUBuffer { return this.result; }

  private constructor(device: GPUDevice, private readonly pipelines: ReadonlyMap<Stage, GPUComputePipeline>,
    width: number, height: number, maximumLinks: number, accounting?: ResourceAccounting) {
    super(device, "GI/view candidate", 40 * 1024 * 1024, accounting);
    this.width = Math.ceil(width / 2);
    this.height = Math.ceil(height / 2);
    const tiles = this.width * this.height;
    this.linkCount = Math.max(1, Math.min(maximumLinks, tiles));
    try {
      this.receivers = this.allocate("short query receivers", this.linkCount * GI_VIEW_RECEIVER_BYTES, GPUBufferUsage.STORAGE);
      this.links = this.allocate("short query rays", this.linkCount * GI_SCENE_RAY_BYTES, GPUBufferUsage.STORAGE);
      this.result = this.allocate("short query hits", this.linkCount * GI_SCENE_HIT_BYTES, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
      this.linked = this.allocate("short query tile", this.linkCount * 8, GPUBufferUsage.STORAGE);
      this.sampling = this.allocate("selection", 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      this.empty = this.allocate("empty field placeholder", 80, GPUBufferUsage.UNIFORM | GPUBufferUsage.STORAGE);
      const texture = (name: string, format: GPUTextureFormat, bytes: number) => {
        const value = device.createTexture({ label: `GI/${name}`, size: [this.width, this.height], format,
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC });
        const handle = accounting?.created({ kind: "texture", category: "resident", owner: "GI/view candidate",
          label: value.label, bytes: tiles * bytes }, value);
        this.releases.push(() => { value.destroy(); if (handle !== undefined) accounting!.destroyed(handle); });
        return value;
      };
      this.diffuse = texture("world diffuse D", "rgba16float", 8);
      this.visibility = texture("world sky and validity", "rgba16float", 8);
      this.identity = texture("world current winner", "rg32uint", 8);
      this.levels = texture("world gather level", "r32uint", 4);
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  static async create(device: GPUDevice, width: number, height: number, maximumLinks = GI_VIEW_QUERY_LIMIT,
    accounting?: ResourceAccounting): Promise<GiViewGather> {
    let pending = caches.get(device);
    if (pending === undefined) {
      const gather = device.createShaderModule({ code: GI_VIEW_GATHER_WGSL });
      pending = Promise.all(stages.map(async (stage) => [stage, await PipelineCompilationQueue.forDevice(device).run(() =>
        device.createComputePipelineAsync({ label: stage, layout: "auto", compute: {
          module: gather, entryPoint: stage,
        } }), `GI/view gather ${stage}`)] as const)).then((entries) => new Map(entries));
      caches.set(device, pending);
      void pending.catch(() => { caches.delete(device); });
    }
    return new GiViewGather(device, await pending, width, height, maximumLinks, accounting);
  }

  encode(command: GPUCommandContext, source: { camera: GPUBuffer; geometry: NativeSurfaceGeometry; visibility: GPUTexture; depth: GPUTexture },
    world: GiWorldField, query: GiSceneQuery, materials: GiSceneMaterials, serial: number, epoch: number, allocation: number,
    reactive = false, sampleSequence = serial,
    timings?: (stage: string) => GPUComputePassTimestampWrites | undefined): boolean {
    this.observe(command);
    const snapshot = world.publication.read(serial, epoch, command);
    const width = Math.ceil(this.width / GI_VIEW_RECEIVER_WORKGROUP);
    const height = Math.ceil(this.height / GI_VIEW_RECEIVER_WORKGROUP);
    const outputs = [this.diffuse, this.visibility, this.identity].map((texture) => texture.createView());
    const targetIndices = [6, 7, 8];
    const count = Math.min(this.linkCount, allocation);
    const tiles = this.width * this.height;
    const settings = Uint32Array.of(tiles, sampleSequence % Math.ceil(tiles / Math.max(count, 1)), Number(reactive),
      snapshot === null ? 0 : Math.max(1, count));
    command.uploadRegions([{ destination: this.sampling, destinationOffset: 0, bytes: new Uint8Array(settings.buffer) }]);
    const geometry = [
      ...[source.camera, source.geometry.instances, source.geometry.residentClusters, ...source.geometry.banks]
        .map((buffer, binding) => ({ binding, resource: { buffer } })),
      { binding: 7, resource: source.visibility.createView() },
      { binding: 8, resource: source.depth.createView({ aspect: "depth-only" }) },
    ];
    const groups = Math.ceil(count / 32);
    const receiver = { binding: 1, resource: { buffer: this.receivers } };
    const probes = { binding: 2, resource: { buffer: snapshot?.product.field ?? this.empty } };
    const placement = { binding: 13, resource: { buffer: snapshot?.product.placement ?? this.empty } };
    const sampling = { binding: 9, resource: { buffer: this.sampling } };
    const fieldSettings = { binding: 0, resource: { buffer: snapshot?.product.settings ?? this.empty } };
    const outputEntries = outputs.map((resource, index) => ({ binding: targetIndices[index]!, resource }));
    this.pass(command, "gi_publish_proven_view", geometry, [fieldSettings, probes, placement, sampling, ...outputEntries,
      { binding: 10, resource: this.levels.createView() },
      { binding: 11, resource: { buffer: snapshot?.product.clearance ?? this.empty } },
      { binding: 14, resource: { buffer: snapshot?.product.moments ?? this.empty } }], width, height, timings?.("view gather"));
    if (snapshot === null) {
      return false;
    }
    world.observe(command);
    if (count === 0) {
      return true;
    }
    const linked = { binding: 4, resource: { buffer: this.linked, size: count * 8 } };
    this.pass(command, "gi_choose_links", geometry, [fieldSettings, receiver, probes, placement,
      { binding: 3, resource: { buffer: this.links, size: count * GI_SCENE_RAY_BYTES } }, linked, sampling,
      { binding: 12, resource: outputs[2]! }, { binding: 15, resource: outputs[1]! }], groups, 1,
      timings?.("view choose links"));
    world.trace(command, query, materials, this.links, this.result, count, timings, "view link");
    this.pass(command, "gi_publish_view", [], [receiver, probes, linked,
      { binding: 5, resource: { buffer: this.result, size: count * GI_SCENE_HIT_BYTES } },
      ...outputEntries, sampling], groups, 1, timings?.("view publish links"));
    return true;
  }

  private pass(command: GPUCommandContext, stage: Stage, geometry: readonly GPUBindGroupEntry[],
    entries: readonly GPUBindGroupEntry[], width: number, height = 1, timestampWrites?: GPUComputePassTimestampWrites): void {
    const pipeline = this.pipelines.get(stage)!;
    const pass = command.gpu_encoder.beginComputePass({ label: stage, ...(timestampWrites === undefined ? {} : { timestampWrites }) });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: geometry }));
    pass.setBindGroup(1, this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(1), entries }));
    pass.dispatchWorkgroups(width, height);
    pass.end();
  }
}
