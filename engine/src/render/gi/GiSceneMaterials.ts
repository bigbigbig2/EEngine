import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GpuNativeMaterialScene } from "../../gpu/GpuNativeMaterialScene.js";
import type { NativeMaterialBindings } from "../../gpu/NativeMaterialBindings.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting } from "../../gpu/ResourceAccounting.js";
import { GI_MATERIAL_QUEUE_WGSL, GI_SCENE_MATERIAL_BYTES, GI_SCENE_MATERIAL_WORKGROUP, giSceneMaterialWgsl } from "../../shaders/gi/gi_scene_material.js";
import { GI_SCENE_HIT_BYTES } from "../../shaders/gi/gi_scene_query.js";
import { GiGpuOwner } from "./GiGpuOwner.js";

type Source = ReturnType<GpuNativeMaterialScene["buildGiMaterialSources"]>[number];
type Lease = ReturnType<GpuNativeMaterialScene["retainGiResources"]>;
type Route = { readonly bindings: NativeMaterialBindings; readonly bindingSet: number; readonly bases: Uint32Array<ArrayBuffer> };
type Pass = { readonly pipeline: GPUComputePipeline; readonly resources: GPUBindGroup; readonly settings: GPUBuffer; readonly bases: GPUBuffer; readonly virtual: boolean };
const MAX_ROUTES = 128;
const classPipelines = new WeakMap<GPUDevice, Promise<readonly [GPUComputePipeline, GPUComputePipeline]>>();
const evaluatorPipelines = new WeakMap<GPUDevice, Map<string, Promise<GPUComputePipeline>>>();

export class GiSceneMaterials extends GiGpuOwner {
  private readonly constants: GPUBuffer;
  private readonly directory: GPUBuffer;
  private readonly queue: GPUBuffer;
  private readonly counters: GPUBuffer;
  private readonly indirect: GPUBuffer;
  private readonly settings: readonly [GPUBuffer, GPUBuffer];
  private readonly passes: readonly [readonly Pass[], readonly Pass[]];
  readonly virtual: boolean;
  get hasCoverage(): boolean { return this.passes[1].length !== 0; }

  private constructor(device: GPUDevice, readonly lease: Lease, private readonly classify: GPUComputePipeline, private readonly finalize: GPUComputePipeline,
    routes: readonly [readonly Route[], readonly Route[]], pipelines: readonly [readonly GPUComputePipeline[], readonly GPUComputePipeline[]],
    constants: Float32Array<ArrayBuffer>, directory: Uint32Array<ArrayBuffer>,
    private readonly capacity: number,
    maximumBytes: number, accounting?: ResourceAccounting) {
    super(device, "GI/native hit", maximumBytes, accounting);
    this.releases.push(lease.release);
    try {
      const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
      const maxRoutes = Math.max(1, routes[0].length, routes[1].length);
      this.constants = this.allocate("constants", constants.byteLength, storage);
      this.directory = this.allocate("route directory", directory.byteLength, storage);
      this.queue = this.allocate("bounded hit IDs", maxRoutes * capacity * 4, GPUBufferUsage.STORAGE);
      this.counters = this.allocate("route counters", maxRoutes * 16, storage);
      this.indirect = this.allocate("indirect arguments", maxRoutes * 16, GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE);
      this.settings = [0, 1].map((phase) => {
        const settings = this.allocate("classifier settings", 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
        device.queue.writeBuffer(settings, 0, Uint32Array.of(routes[phase]!.length, capacity, capacity, phase));
        return settings;
      }) as [GPUBuffer, GPUBuffer];
      this.passes = [0, 1].map((phase) => routes[phase]!.map((route, index) => {
        const pipeline = pipelines[phase]![index]!;
        const settings = this.allocate("route settings", 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
        const bases = this.allocate("material offsets", route.bases.byteLength, storage);
        device.queue.writeBuffer(settings, 0, Uint32Array.of(index, capacity, 0, 0));
        device.queue.writeBuffer(bases, 0, route.bases);
        const resources = device.createBindGroup({
          layout: pipeline.getBindGroupLayout(1), entries: route.bindings.entries,
        });
        return { pipeline, settings, bases, resources, virtual: route.bindings.program.virtualTextures === true };
      })) as [Pass[], Pass[]];
      this.virtual = routes[0].some((route) => route.bindings.program.virtualTextures === true);
      device.queue.writeBuffer(this.constants, 0, constants);
      device.queue.writeBuffer(this.directory, 0, directory);
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  static async create(device: GPUDevice, lease: Lease, sources: readonly Source[], capacity: number,
    maximumBytes: number, accounting?: ResourceAccounting): Promise<GiSceneMaterials> {
    let classifier = classPipelines.get(device);
    if (classifier === undefined) {
      const compile = PipelineCompilationQueue.forDevice(device);
      const module = device.createShaderModule({ code: GI_MATERIAL_QUEUE_WGSL });
      classifier = Promise.all([
        compile.run(() => device.createComputePipelineAsync({ label: "GI material classify", layout: "auto",
          compute: { module, entryPoint: "gi_classify_material" } })),
        compile.run(() => device.createComputePipelineAsync({ label: "GI material finalize", layout: "auto",
          compute: { module, entryPoint: "gi_finalize_material" } })),
      ]);
      classPipelines.set(device, classifier);
      void classifier.catch(() => { classPipelines.delete(device); });
    }
    const count = lease.publication.materialSlotCount;
    const directory = new Uint32Array(Math.max(1, count) * 2);
    const routes: [Route[], Route[]] = [[], []];
    const values: Float32Array<ArrayBuffer>[] = [];
    let words = 0;
    for (const source of sources) {
      if (source.slot >= count) {
        throw new RangeError("GI material has no Native directory slot");
      }
      // CPU admission only (G1 retired the GPU emission table with its sole reader; G3e may restore it).
      if (!(source.emissionBound >= 0) || !Number.isFinite(source.emissionBound)) {
        throw new RangeError("GI material emission bound must be finite and non-negative");
      }
      for (const phase of [0, 1] as const) {
        const bindings = phase === 0 ? source.material : source.coverage;
        const constants = phase === 0 ? source.materialConstants : source.coverageConstants;
        if (bindings === null || constants === null) {
          continue;
        }
        let route = routes[phase].find((candidate) => candidate.bindingSet === source.bindingSet &&
          candidate.bindings.program.key === bindings.program.key && candidate.bindings.entries.length === bindings.entries.length &&
          candidate.bindings.entries.every((entry, index) => entry.resource === bindings.entries[index]!.resource));
        if (route === undefined) {
          if (routes[phase].length >= MAX_ROUTES) {
            continue;
          }
          route = { bindings, bindingSet: source.bindingSet, bases: new Uint32Array(Math.max(1, count)) };
          routes[phase].push(route);
        }
        directory[source.slot * 2 + phase] = routes[phase].indexOf(route) + 1;
        route.bases[source.slot] = words;
        values.push(constants);
        words += constants.length;
      }
    }
    const constants = new Float32Array(Math.max(1, words));
    let offset = 0;
    for (const value of values) {
      constants.set(value, offset);
      offset += value.length;
    }
    let cached = evaluatorPipelines.get(device);
    if (cached === undefined) {
      cached = new Map();
      evaluatorPipelines.set(device, cached);
    }
    const pending = [0, 1].map((phase) => Promise.all(routes[phase]!.map(({ bindings }) => {
      const key = `${phase}/${bindings.program.key}`;
      let pipeline = cached!.get(key);
      if (pipeline === undefined) {
        pipeline = PipelineCompilationQueue.forDevice(device).run(() => {
          const visibility = GPUShaderStage.COMPUTE;
          const groups = [device.createBindGroupLayout({ entries: Array.from({ length: 7 }, (_, binding) => ({
            binding, visibility, buffer: { type: binding === 6 ? "uniform" : binding === 5 ? "storage" : "read-only-storage" },
          })) }), device.createBindGroupLayout({ entries: bindings.layoutEntries })];
          if (bindings.program.virtualTextures) {
            groups.push(device.createBindGroupLayout({ entries: [{ binding: 1, visibility, buffer: { type: "storage" } }] }));
          }
          return device.createComputePipelineAsync({
            label: "GI native hit route", layout: device.createPipelineLayout({ bindGroupLayouts: groups }), compute: {
              module: device.createShaderModule({ code: giSceneMaterialWgsl(bindings.program, phase === 1) }), entryPoint: "gi_evaluate_material",
            },
          });
        }, "GI native hit route");
        cached!.set(key, pipeline);
        void pipeline.catch(() => { cached!.delete(key); });
      }
      return pipeline;
    })));
    const [[classify, finalize], shading, coverage] = await Promise.all([classifier, pending[0]!, pending[1]!]);
    return new GiSceneMaterials(device, lease, classify, finalize, routes, [shading, coverage], constants, directory, capacity,
      maximumBytes, accounting);
  }

  encode(command: GPUCommandContext, hits: GPUBuffer, output: GPUBuffer, coverage: boolean, feedback?: GPUBuffer,
    count = hits.size / GI_SCENE_HIT_BYTES, timestampWrites?: GPUComputePassTimestampWrites,
    indirectDispatch?: GPUBuffer, indirectOffset = 0): void {
    this.observe(command);
    const phase = Number(coverage) as 0 | 1;
    if (count === 0 || this.passes[phase].length === 0) {
      return;
    }
    if (!Number.isSafeInteger(count) || count < 0 || count > this.capacity ||
      count * GI_SCENE_HIT_BYTES > hits.size || count * GI_SCENE_MATERIAL_BYTES > output.size) {
      throw new RangeError("GI material batch exceeds its query and route capacity");
    }
    command.clearBuffer(this.counters);
    const hitRange = { buffer: hits, size: count * GI_SCENE_HIT_BYTES };
    const classifyGroup = this.device.createBindGroup({ layout: this.classify.getBindGroupLayout(0), entries:
      [hitRange, { buffer: this.directory }, { buffer: this.queue }, { buffer: this.counters }, { buffer: this.settings[phase] }]
        .map((resource, binding) => ({ binding, resource })) });
    const classify = timestampWrites === undefined
      ? command.beginComputePass({ label: "GI classify hit routes" }, 324)
      : command.gpu_encoder.beginComputePass({ label: "GI classify hit routes" });
    classify.setPipeline(this.classify);
    classify.setBindGroup(0, classifyGroup);
    if (indirectDispatch !== undefined) {
      classify.dispatchWorkgroupsIndirect(indirectDispatch, indirectOffset);
    } else {
      classify.dispatchWorkgroups(Math.ceil(count / GI_SCENE_MATERIAL_WORKGROUP));
    }
    classify.setPipeline(this.finalize);
    classify.setBindGroup(0, this.device.createBindGroup({ layout: this.finalize.getBindGroupLayout(0), entries: [
      { binding: 3, resource: { buffer: this.counters } },
      { binding: 4, resource: { buffer: this.settings[phase] } },
      { binding: 5, resource: { buffer: this.indirect } },
    ] }));
    classify.dispatchWorkgroups(Math.ceil(this.passes[phase].length / GI_SCENE_MATERIAL_WORKGROUP));
    classify.end();
    const evaluate = timestampWrites === undefined
      ? command.beginComputePass({ label: "GI native hit evaluation" }, 324)
      : command.gpu_encoder.beginComputePass({ label: "GI native hit evaluation", timestampWrites });
    for (const [index, route] of this.passes[phase].entries()) {
      evaluate.setPipeline(route.pipeline);
      evaluate.setBindGroup(0, this.device.createBindGroup({ layout: route.pipeline.getBindGroupLayout(0), entries:
        [hitRange, { buffer: this.queue }, { buffer: this.counters }, { buffer: route.bases }, { buffer: this.constants },
          { buffer: output, size: count * GI_SCENE_MATERIAL_BYTES }, { buffer: route.settings }]
          .map((resource, binding) => ({ binding, resource })) }));
      evaluate.setBindGroup(1, route.resources);
      if (route.virtual) {
        if (feedback === undefined) {
          throw new Error("GI VT material evaluation requires its query feedback buffer");
        }
        evaluate.setBindGroup(2, this.device.createBindGroup({ layout: route.pipeline.getBindGroupLayout(2),
          entries: [{ binding: 1, resource: { buffer: feedback } }] }));
      }
      evaluate.dispatchWorkgroupsIndirect(this.indirect, index * 16);
    }
    evaluate.end();
  }
}
