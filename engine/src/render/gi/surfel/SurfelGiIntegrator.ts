import { PipelineCompilationQueue } from "../../../gpu/PipelineCompilationQueue.js";
import { cloudLayoutEntries, cloudEntries } from "../../environment/CloudResources.js";
import { beginNativeComputePass } from "../../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../../framegraph/GPUCommandContext.js";
import type { WorldRayScene } from "../../rayquery/WorldRayScene.js";
import type { WorldRayMaterialPlan } from "../../rayquery/WorldRayMaterial.js";
import { validateWorldRayBindings } from "../../rayquery/WorldRayBindings.js";
import { surfelIntegrateWgsl } from "../../../shaders/surfel_integrate.js";
import type { SurfelGiPool } from "./SurfelGiPool.js";
import type { SurfelGiGrid } from "./SurfelGiGrid.js";
import type { PhysicalEnvironmentView } from "../../environment/PhysicalEnvironmentRuntime.js";

export interface SurfelGiIntegrationFrame {
  readonly camera: readonly [number, number, number];
  readonly sunDirection: readonly [number, number, number];
  readonly sunIrradiance: readonly [number, number, number];
  readonly environmentScale: number;
  readonly directScale: number;
  readonly indirectScale: number;
  readonly environmentLod: number;
  readonly frame: number;
  readonly parity: 0 | 1;
  readonly previousParity: 0 | 1;
  readonly baseSamples: number;
  readonly guidingStrength?: number;
  readonly radialDepth?: boolean;
  readonly albedoBoost?: number;
}

export class SurfelGiIntegrator {
  private static readonly programs = new WeakMap<
    GPUDevice,
    Map<
      string,
      Promise<{
        pipeline: GPUComputePipeline;
        layouts: readonly GPUBindGroupLayout[];
      }>
    >
  >();
  private destroyed = false;
  private constructor(
    private readonly pool: SurfelGiPool,
    private readonly scene: WorldRayScene,
    private readonly pipeline: GPUComputePipeline,
    private readonly groups: readonly GPUBindGroup[],
    private readonly frame: GPUBuffer,
    private readonly stack: GPUBuffer,
  ) {
    pool.account(frame, "resident");
    pool.account(stack, "transient");
  }

  static async create(
    pool: SurfelGiPool,
    grid: SurfelGiGrid,
    scene: WorldRayScene,
    materials: WorldRayMaterialPlan,
    noise: GPUTextureView,
    environment: GPUTextureView,
    sampler: GPUSampler,
    feedback?: GPUBuffer,
    physical?: PhysicalEnvironmentView,
    diagnostics = true,
  ): Promise<SurfelGiIntegrator> {
    const device = pool.device;
    const storage = (binding: number, writable = false): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: writable ? "storage" : "read-only-storage" },
    });
    const traceBindings = [0, 1, 2, 3, 4, 6, 9, 10, 11, 12];
    const traceEntries = traceBindings.map((binding) => storage(binding, binding === 3));
    const cacheEntries: GPUBindGroupLayoutEntry[] = [
      storage(0, true),
      storage(1),
      storage(2, true),
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
    ];
    const lightEntries: GPUBindGroupLayoutEntry[] = [
      ...(physical?.clouds ? cloudLayoutEntries(8, 4, true) : []),
      ...(materials.virtualTextures ? [storage(1, true)] : []),
      {
        binding: 2,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: "float", viewDimension: "2d" },
      },
      {
        binding: 3,
        visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: "float", viewDimension: "2d" },
      },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" } },
      ...(physical === undefined
        ? []
        : [
            { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" as const } },
            { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: "float" as const } },
            { binding: 7, visibility: GPUShaderStage.COMPUTE, sampler: { type: "filtering" as const } },
          ]),
    ];
    if (materials.virtualTextures && feedback === undefined)
      throw new Error("Surfel GI requires the real VT feedback owner");
    validateWorldRayBindings(
      device.limits,
      [traceEntries, cacheEntries, lightEntries, materials.layoutEntries].map((entries) => ({ entries })),
    );
    const stackBytes = pool.layout.capacity * 136 * 4;
    if (device.limits.maxComputeWorkgroupStorageSize < 11264) {
      throw new RangeError("Surfel GI guiding and hot traversal stack require 11264B workgroup storage");
    }
    if (stackBytes > device.limits.maxStorageBufferBindingSize) {
      throw new RangeError(`Inline Surfel GI stack requires ${stackBytes} bytes in one binding`);
    }
    const frame = device.createBuffer({
      label: "SurfelGI/integration frame",
      size: 112,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    let stack: GPUBuffer | undefined;
    let retained = false;
    try {
      stack = device.createBuffer({
        label: "SurfelGI/inline traversal stack",
        size: stackBytes,
        usage: GPUBufferUsage.STORAGE,
      });
      // Hold the captured scene across asynchronous compilation, including frame
      // cancellation while no completed integrator owner exists yet.
      scene.retain();
      retained = true;
      const entries = [traceEntries, cacheEntries, lightEntries, materials.layoutEntries];
      const code = surfelIntegrateWgsl(
        pool.layout,
        grid.cascades,
        materials.source,
        materials.virtualTextures,
        physical !== undefined,
        diagnostics,
        !!physical?.clouds,
      );
      const key = JSON.stringify(entries) + code;
      let programs = this.programs.get(device);
      if (programs === undefined) {
        programs = new Map();
        this.programs.set(device, programs);
      }
      let program = programs.get(key);
      if (program === undefined) {
        program = (async () => {
          const layouts = entries.map((entries) => device.createBindGroupLayout({ entries }));
          const module = device.createShaderModule({ label: "SurfelGI/donor guided integration", code });
          const pipeline = await PipelineCompilationQueue.forDevice(device).run(() => device.createComputePipelineAsync({
            label: "SurfelGI/donor guided integration",
            layout: device.createPipelineLayout({ bindGroupLayouts: layouts }),
            compute: { module, entryPoint: "surfel_integrate" },
          }));
          return { pipeline, layouts };
        })();
        programs.set(key, program);
        // Only in-flight owners retain an evicted program; no unbounded scene PSOs.
        if (programs.size > 16) programs.delete(programs.keys().next().value!);
      }
      const { layouts, pipeline } = await program;
      const traceResources = [
        scene.arena,
        scene.top,
        scene.directory,
        stack,
        scene.instances,
        scene.coverage,
        ...scene.banks,
      ];
      const groups = [
        device.createBindGroup({
          layout: layouts[0]!,
          entries: traceResources.map((buffer, i) => ({ binding: traceBindings[i]!, resource: { buffer } })),
        }),
        device.createBindGroup({
          layout: layouts[1]!,
          entries: [pool.buffer, grid.buffer, pool.control, frame].map((buffer, binding) => ({
            binding,
            resource: { buffer },
          })),
        }),
        device.createBindGroup({
          layout: layouts[2]!,
          entries: [
            ...(physical?.clouds ? cloudEntries(physical.clouds, 8, true) : []),
            ...(materials.virtualTextures ? [{ binding: 1, resource: { buffer: feedback! } }] : []),
            { binding: 2, resource: noise },
            { binding: 3, resource: environment },
            { binding: 4, resource: sampler },
            ...(physical === undefined
              ? []
              : [
                  { binding: 5, resource: { buffer: physical.parameters } },
                  { binding: 6, resource: physical.luts.views.transmittance },
                  { binding: 7, resource: physical.luts.sampler },
                ]),
          ],
        }),
        device.createBindGroup({ layout: layouts[3]!, entries: materials.entries }),
      ];
      return new SurfelGiIntegrator(pool, scene, pipeline, groups, frame, stack);
    } catch (error) {
      frame.destroy();
      stack?.destroy();
      if (retained) scene.release();
      throw error;
    }
  }

  encode(command: GPUCommandContext, input: SurfelGiIntegrationFrame): void {
    if (!this.scene.valid) throw new Error("Surfel GI requires a complete encoded WorldRay scene");
    this.scene.observeUse(command);
    const bytes = new ArrayBuffer(112),
      f = new Float32Array(bytes),
      u = new Uint32Array(bytes);
    f.set(input.camera, 0);
    f.set(
      input.camera.map((v) => Math.floor(v / 0.2) * 0.2 + 0.001),
      4,
    );
    f.set(input.sunDirection, 8);
    f.set(input.sunIrradiance, 12);
    f.set([1.2, 0.2, 0.25, 0.15], 16);
    f.set([input.environmentScale, input.directScale, input.indirectScale, input.environmentLod], 20);
    u.set([input.previousParity, input.parity, input.frame, input.baseSamples], 24);
    f[3] = input.guidingStrength ?? 0.9;
    f[7] = Number(input.radialDepth ?? true);
    f[15] = input.albedoBoost ?? 1;
    command.uploadRegions([{ destination: this.frame, destinationOffset: 0, bytes: new Uint8Array(bytes) }]);
    command.clearBuffer(this.pool.control, 80, 432);
    const pass = beginNativeComputePass(command, 241, { label: "SurfelGI/integrate" });
    pass.setPipeline(this.pipeline);
    this.groups.forEach((group, i) => pass.setBindGroup(i, group));
    pass.dispatchWorkgroupsIndirect(this.pool.indirect, 16);
    pass.end();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.pool.release(this.frame);
    this.pool.release(this.stack);
    this.scene.release();
  }
}
