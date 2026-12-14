/**
 * Card I/M6 On-Demand Arbitrary-Triangle-Mesh Refractive Caustics Pass
 * (`Caustics/RefractivePhotonSplat`, Scope 384 + `Caustics/BilateralResolve`, Scope 385).
 *
 * Strictly `0 Pass / 0 B` when no shadow-casting refractive transmission (`transmission_factor > 0`)
 * exists in the scene or when solar illumination / `Merged-CWBVH-8` inline shadow query is inactive.
 * Zero primitive hardcoding: encloses all active refractive meshes in a tight world-space light grid
 * and traces 16,384 coherent photons through exact `Merged-CWBVH-8` triangle meshes.
 */
import { beginNativeComputePass } from "../../devtools/NativeScopes.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import { GpuBindGroupCache } from "../../gpu/GpuBindGroupResourceCache.js";
import {
  PipelineCompilationPriority,
  PipelineCompilationQueue
} from "../../gpu/PipelineCompilationQueue.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import {
  packRefractiveCausticsParams,
  REFRACTIVE_CAUSTICS_GRID_DIM,
  REFRACTIVE_CAUSTICS_PARAMS_BYTES,
  REFRACTIVE_CAUSTICS_RESOLVE_WGSL,
  refractiveCausticsSplatWgsl
} from "../../shaders/lighting/refractive_caustics.js";
import type { GiSceneQuery } from "../gi/GiSceneQuery.js";

const COMPUTE = 4;

export interface RefractiveCasterWorldBounds {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

export interface RefractiveCausticsEncodeInput {
  readonly command: GPUCommandContext;
  readonly width: number;
  readonly height: number;
  readonly viewProjection: Float32Array;
  readonly inverseViewProjection: Float32Array;
  readonly sunDirectionToLight: readonly [number, number, number];
  readonly sunIrradiance: readonly [number, number, number];
  readonly preExposure: number;
  readonly casterBounds: RefractiveCasterWorldBounds;
  readonly deferredRt0: GPUTexture;
  readonly sceneDepth: GPUTexture;
  readonly hdrIn: GPUTexture;
  readonly hdrOut: GPUTexture;
  readonly shadowQuery: GiSceneQuery;
  readonly gridDim?: number;
}

interface CausticsPipelines {
  readonly splatG0Layout: GPUBindGroupLayout;
  readonly splatG1Layout: GPUBindGroupLayout;
  readonly resolveLayout: GPUBindGroupLayout;
  readonly splatPipeline: GPUComputePipeline;
  readonly resolvePipeline: GPUComputePipeline;
}

function buildLightBasis(
  lightDirToScene: readonly [number, number, number]
): {
  readonly dir: readonly [number, number, number];
  readonly u: readonly [number, number, number];
  readonly v: readonly [number, number, number];
} {
  const len = Math.hypot(lightDirToScene[0], lightDirToScene[1], lightDirToScene[2]);
  const dz: [number, number, number] =
    len > 1e-8 ? [lightDirToScene[0] / len, lightDirToScene[1] / len, lightDirToScene[2] / len] : [0, -1, 0];
  const up: [number, number, number] = Math.abs(dz[1]) < 0.95 ? [0, 1, 0] : [1, 0, 0];
  const ux = up[1] * dz[2] - up[2] * dz[1];
  const uy = up[2] * dz[0] - up[0] * dz[2];
  const uz = up[0] * dz[1] - up[1] * dz[0];
  const uLen = Math.max(Math.hypot(ux, uy, uz), 1e-8);
  const u: [number, number, number] = [ux / uLen, uy / uLen, uz / uLen];
  const v: [number, number, number] = [
    dz[1] * u[2] - dz[2] * u[1],
    dz[2] * u[0] - dz[0] * u[2],
    dz[0] * u[1] - dz[1] * u[0]
  ];
  return { dir: dz, u, v };
}

export class RefractiveCausticsPass {
  private readonly bindGroups = new GpuBindGroupCache();
  private readonly tracked = new Map<GPUBuffer, ResourceHandle>();
  private readonly paramsData = new ArrayBuffer(REFRACTIVE_CAUSTICS_PARAMS_BYTES);

  private pipelineState: CausticsPipelines | null = null;
  private pipelineReady: Promise<void> | null = null;
  private accumBuf: GPUBuffer | null = null;
  private accumBytes = 0;
  private paramsBuf: GPUBuffer | null = null;
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly accounting?: ResourceAccounting
  ) {}

  get allocatedBytes(): number {
    return (this.accumBuf !== null ? this.accumBytes : 0) + (this.paramsBuf !== null ? REFRACTIVE_CAUSTICS_PARAMS_BYTES : 0);
  }

  private track(buf: GPUBuffer, bytes: number, label: string): void {
    if (this.accounting !== undefined) {
      this.tracked.set(
        buf,
        this.accounting.created({
          kind: "buffer",
          owner: "RefractiveCausticsPass",
          category: "transient",
          bytes,
          label
        })
      );
    }
  }

  private releaseTracked(buf: GPUBuffer | null, immediate = false): void {
    if (buf === null) {
      return;
    }
    const handle = this.tracked.get(buf);
    this.tracked.delete(buf);
    if (immediate) {
      buf.destroy();
      if (handle !== undefined) {
        this.accounting?.destroyed(handle);
      }
      return;
    }
    if (handle !== undefined) {
      this.accounting?.setState(handle, "retiring");
    }
    const finalize = (): void => {
      buf.destroy();
      if (handle !== undefined) {
        this.accounting?.destroyed(handle);
      }
    };
    const done = this.device.queue?.onSubmittedWorkDone?.();
    if (done !== undefined) {
      void done.then(finalize, finalize);
    } else {
      finalize();
    }
  }

  /** Strictly releases all GPU buffers (`0 B`) when no refractive casters are active. */
  releaseResources(immediate = false): void {
    if (this.accumBuf === null && this.paramsBuf === null) {
      return;
    }
    this.releaseTracked(this.accumBuf, immediate);
    this.releaseTracked(this.paramsBuf, immediate);
    this.accumBuf = null;
    this.accumBytes = 0;
    this.paramsBuf = null;
    this.bindGroups.clear();
  }

  private ensureResources(width: number, height: number): { readonly accumBuf: GPUBuffer; readonly paramsBuf: GPUBuffer } {
    const halfW = Math.max(1, (width + 1) >>> 1);
    const halfH = Math.max(1, (height + 1) >>> 1);
    const neededBytes = halfW * halfH * 12;
    if (this.accumBuf === null || this.accumBytes !== neededBytes) {
      this.releaseTracked(this.accumBuf, false);
      this.accumBuf = this.device.createBuffer({
        label: `RefractiveCaustics/accum ${halfW}x${halfH}`,
        size: neededBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      this.accumBytes = neededBytes;
      this.track(this.accumBuf, neededBytes, this.accumBuf.label);
      this.bindGroups.clear();
    }
    if (this.paramsBuf === null) {
      this.paramsBuf = this.device.createBuffer({
        label: "RefractiveCaustics/params",
        size: REFRACTIVE_CAUSTICS_PARAMS_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
      });
      this.track(this.paramsBuf, REFRACTIVE_CAUSTICS_PARAMS_BYTES, this.paramsBuf.label);
      this.bindGroups.clear();
    }
    return { accumBuf: this.accumBuf, paramsBuf: this.paramsBuf };
  }

  prepare(priority = PipelineCompilationPriority.Normal): Promise<void> {
    if (this.destroyed || this.device.limits.maxStorageBuffersPerShaderStage < 11) {
      return Promise.resolve();
    }
    if (this.pipelineReady !== null) {
      return this.pipelineReady;
    }
    const read = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: COMPUTE,
      buffer: { type: "read-only-storage" }
    });
    const splatG0Layout = this.device.createBindGroupLayout({
      label: "RefractiveCaustics/splat g0",
      entries: [
        { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 2, visibility: COMPUTE, buffer: { type: "storage" } }
      ]
    });
    const splatG1Layout = this.device.createBindGroupLayout({
      label: "RefractiveCaustics/splat g1-cwbvh8",
      entries: [
        read(0),
        read(1),
        read(2),
        read(3),
        read(4),
        read(5),
        read(6),
        read(7),
        read(8),
        { binding: 9, visibility: COMPUTE, buffer: { type: "uniform" } },
        read(10)
      ]
    });
    const resolveLayout = this.device.createBindGroupLayout({
      label: "RefractiveCaustics/resolve g0",
      entries: [
        { binding: 0, visibility: COMPUTE, buffer: { type: "uniform" } },
        { binding: 1, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 2, visibility: COMPUTE, texture: { sampleType: "depth" } },
        { binding: 3, visibility: COMPUTE, buffer: { type: "read-only-storage" } },
        { binding: 4, visibility: COMPUTE, texture: { sampleType: "unfilterable-float" } },
        { binding: 5, visibility: COMPUTE, storageTexture: { format: "rgba16float", access: "write-only" } }
      ]
    });

    this.pipelineReady = PipelineCompilationQueue.forDevice(this.device)
      .run(
        async () => {
          const splatMod = this.device.createShaderModule({
            label: "RefractiveCaustics/splat",
            code: refractiveCausticsSplatWgsl()
          });
          const resolveMod = this.device.createShaderModule({
            label: "RefractiveCaustics/resolve",
            code: REFRACTIVE_CAUSTICS_RESOLVE_WGSL
          });
          const [splatPipeline, resolvePipeline] = await Promise.all([
            this.device.createComputePipelineAsync({
              label: "Caustics/RefractivePhotonSplat",
              layout: this.device.createPipelineLayout({ bindGroupLayouts: [splatG0Layout, splatG1Layout] }),
              compute: { module: splatMod, entryPoint: "main" }
            }),
            this.device.createComputePipelineAsync({
              label: "Caustics/BilateralResolve",
              layout: this.device.createPipelineLayout({ bindGroupLayouts: [resolveLayout] }),
              compute: { module: resolveMod, entryPoint: "main" }
            })
          ]);
          return { splatG0Layout, splatG1Layout, resolveLayout, splatPipeline, resolvePipeline };
        },
        "RefractiveCaustics/pipelines",
        priority
      )
      .then((state) => {
        this.pipelineState = state;
      })
      .catch((error) => {
        this.pipelineReady = null;
        throw error;
      });
    return this.pipelineReady;
  }

  encode(input: RefractiveCausticsEncodeInput): boolean {
    if (
      this.destroyed ||
      this.device.limits.maxStorageBuffersPerShaderStage < 11 ||
      !input.shadowQuery.shadowInlineReady
    ) {
      return false;
    }
    if (this.pipelineState === null) {
      void this.prepare(PipelineCompilationPriority.Material).catch(() => undefined);
      return false;
    }
    const { min, max } = input.casterBounds;
    if (min[0] > max[0] || min[1] > max[1] || min[2] > max[2]) {
      return false;
    }

    const lightDirToScene: [number, number, number] = [
      -input.sunDirectionToLight[0],
      -input.sunDirectionToLight[1],
      -input.sunDirectionToLight[2]
    ];
    const basis = buildLightBasis(lightDirToScene);
    // Project the 8 corners of the refractive caster world AABB onto the light basis.
    let uMin = Infinity;
    let uMax = -Infinity;
    let vMin = Infinity;
    let vMax = -Infinity;
    let zMin = Infinity;
    let zMax = -Infinity;
    for (let cx = 0; cx < 2; cx++) {
      const px = cx === 0 ? min[0] : max[0];
      for (let cy = 0; cy < 2; cy++) {
        const py = cy === 0 ? min[1] : max[1];
        for (let cz = 0; cz < 2; cz++) {
          const pz = cz === 0 ? min[2] : max[2];
          const pu = px * basis.u[0] + py * basis.u[1] + pz * basis.u[2];
          const pv = px * basis.v[0] + py * basis.v[1] + pz * basis.v[2];
          const pzProj = px * basis.dir[0] + py * basis.dir[1] + pz * basis.dir[2];
          if (pu < uMin) {
            uMin = pu;
          }
          if (pu > uMax) {
            uMax = pu;
          }
          if (pv < vMin) {
            vMin = pv;
          }
          if (pv > vMax) {
            vMax = pv;
          }
          if (pzProj < zMin) {
            zMin = pzProj;
          }
          if (pzProj > zMax) {
            zMax = pzProj;
          }
        }
      }
    }
    const pad = 0.08;
    const spanU = Math.max(uMax - uMin + pad * 2, 0.1);
    const spanV = Math.max(vMax - vMin + pad * 2, 0.1);
    const uMid = 0.5 * (uMin + uMax);
    const vMid = 0.5 * (vMin + vMax);
    const zStart = zMin - 0.5;
    const maxTraceDistM = Math.max(zMax - zStart + 0.5, 2.0);
    const lightOrigin: [number, number, number] = [
      basis.u[0] * uMid + basis.v[0] * vMid + basis.dir[0] * zStart,
      basis.u[1] * uMid + basis.v[1] * vMid + basis.dir[1] * zStart,
      basis.u[2] * uMid + basis.v[2] * vMid + basis.dir[2] * zStart
    ];
    const gridDim = Math.max(16, (input.gridDim ?? REFRACTIVE_CAUSTICS_GRID_DIM) >>> 0);
    const cellAreaM2 = (spanU * spanV) / (gridDim * gridDim);

    const { accumBuf, paramsBuf } = this.ensureResources(input.width, input.height);
    const packed = packRefractiveCausticsParams(
      {
        viewProjection: input.viewProjection,
        inverseViewProjection: input.inverseViewProjection,
        lightOrigin,
        cellAreaM2,
        lightTangentU: basis.u,
        spanUM: spanU,
        lightTangentV: basis.v,
        spanVM: spanV,
        lightDirToScene: basis.dir,
        maxTraceDistM,
        sunIrradiance: input.sunIrradiance,
        preExposure: input.preExposure,
        width: input.width,
        height: input.height,
        gridDim
      },
      this.paramsData
    );
    this.device.queue.writeBuffer(paramsBuf, 0, packed);

    const g1 = input.shadowQuery.encodeInlineShadowGroup(input.command, this.pipelineState.splatG1Layout);
    if (g1 === null) {
      return false;
    }

    input.command.gpu_encoder.clearBuffer(accumBuf, 0, this.accumBytes);

    const splatG0 = this.bindGroups.create(this.device, {
      layout: this.pipelineState.splatG0Layout,
      entries: [
        { binding: 0, resource: { buffer: paramsBuf } },
        { binding: 1, resource: input.sceneDepth.createView({ aspect: "depth-only" }) },
        { binding: 2, resource: { buffer: accumBuf } }
      ]
    });
    const splatPass = beginNativeComputePass(input.command.gpu_encoder, 384, {
      label: "Caustics/RefractivePhotonSplat"
    });
    splatPass.setPipeline(this.pipelineState.splatPipeline);
    splatPass.setBindGroup(0, splatG0);
    splatPass.setBindGroup(1, g1);
    splatPass.dispatchWorkgroups(Math.ceil(gridDim / 8), Math.ceil(gridDim / 8));
    splatPass.end();

    const resolveG0 = this.bindGroups.create(this.device, {
      layout: this.pipelineState.resolveLayout,
      entries: [
        { binding: 0, resource: { buffer: paramsBuf } },
        { binding: 1, resource: input.deferredRt0.createView() },
        { binding: 2, resource: input.sceneDepth.createView({ aspect: "depth-only" }) },
        { binding: 3, resource: { buffer: accumBuf } },
        { binding: 4, resource: input.hdrIn.createView() },
        { binding: 5, resource: input.hdrOut.createView() }
      ]
    });
    const resolvePass = beginNativeComputePass(input.command.gpu_encoder, 385, {
      label: "Caustics/BilateralResolve"
    });
    resolvePass.setPipeline(this.pipelineState.resolvePipeline);
    resolvePass.setBindGroup(0, resolveG0);
    resolvePass.dispatchWorkgroups(Math.ceil(input.width / 8), Math.ceil(input.height / 8));
    resolvePass.end();

    return true;
  }

  destroy(): void {
    this.destroyed = true;
    this.releaseResources(true);
    this.pipelineState = null;
    this.pipelineReady = null;
    this.bindGroups.clear();
  }
}
