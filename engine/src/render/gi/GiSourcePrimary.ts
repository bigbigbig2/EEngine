import { GI_SCENE_RAY_BYTES, giCompactFactArenaLayout } from "../../shaders/gi/gi_scene_query.js";
import { giMissingLeafFeedbackWgsl } from "../../shaders/gi/gi_missing_leaf_feedback.js";
import { giSurfaceCacheSplitCwbvh8TraceWgsl } from "../../shaders/gi/gi_surface_cache_cwbvh8.js";
import { PipelineCompilationQueue } from "../../gpu/PipelineCompilationQueue.js";
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GiSceneQuery } from "./GiSceneQuery.js";

export interface GiSourcePrimaryScratchBudget {
  readonly ceiling: number;
  readonly currentBytes: number;
  readonly underPressure: boolean;
}

export function giSourcePrimaryScratchLayout(
  capacity: number,
  limits: Pick<GPUSupportedLimits, "minStorageBufferOffsetAlignment" | "maxBufferSize" | "maxStorageBufferBindingSize">,
  budget?: GiSourcePrimaryScratchBudget | null
) {
  const layout = giCompactFactArenaLayout(capacity, limits.minStorageBufferOffsetAlignment);
  const rayBytes = capacity * GI_SCENE_RAY_BYTES;
  const bytes = rayBytes + layout.bytes;
  if (Math.max(rayBytes, layout.bytes) > Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize)) {
    return null;
  }
  if (budget && (budget.underPressure || budget.currentBytes + bytes > budget.ceiling)) {
    return null;
  }
  return { layout, rayBytes, bytes };
}

export type GiSourcePrimaryDomain = "world";

export interface GiSourcePrimaryPipelines {
  readonly follow: GPUComputePipeline;
  readonly g0: GPUBindGroupLayout;
  readonly core: GPUBindGroupLayout;
  readonly currentField: boolean;
  readonly emptyResidual?: GPUBuffer;
}

type Task = { ready: GiSourcePrimaryPipelines | null; failed: boolean };
const tasks = new WeakMap<GPUDevice, Map<string, Task>>();
const emptyRoutes = new WeakMap<GPUDevice, GPUBuffer>();

export function giPrimaryResidualDummy(device: GPUDevice): GPUBuffer {
  let buffer = emptyRoutes.get(device);
  if (!buffer) {
    buffer = device.createBuffer({
      label: "GI original un-compacted domain",
      size: 16,
      usage: GPUBufferUsage.STORAGE,
    });
    emptyRoutes.set(device, buffer);
  }
  return buffer;
}

export function prepareGiSourcePrimaryPipelines(
  device: GPUDevice,
  domain: GiSourcePrimaryDomain,
  currentField = false
): GiSourcePrimaryPipelines | null {
  const key = domain + (currentField ? "/field" : "");
  let map = tasks.get(device);
  if (!map) {
    map = new Map();
    tasks.set(device, map);
  }
  let task = map.get(key);
  if (task) {
    return task.ready;
  }
  task = { ready: null, failed: false };
  map.set(key, task);
  const queue = PipelineCompilationQueue.forDevice(device);
  const C = GPUShaderStage.COMPUTE;
  const ro = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: C, buffer: { type: "read-only-storage" } });
  const rw = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: C, buffer: { type: "storage" } });
  const uniform = (binding: number): GPUBindGroupLayoutEntry => ({ binding, visibility: C, buffer: { type: "uniform" } });
  const g0 = device.createBindGroupLayout({
    label: "GI current primary follow-up " + domain,
    entries: [ro(0), ro(1), ro(2), rw(3), ro(4), uniform(5), rw(6), rw(8), ...(currentField ? [ro(9)] : [])],
  });
  const core = device.createBindGroupLayout({
    label: "GI current primary Core8 follow-up",
    entries: [ro(0), ro(1), ro(2), ro(3), uniform(4)],
  });
  const code = giSurfaceCacheSplitCwbvh8TraceWgsl(null, false, true, currentField);
  const followLayout = device.createPipelineLayout({ bindGroupLayouts: [g0, core] });
  const owned = task;
  void queue
    .run(
      () =>
        device.createComputePipelineAsync({
          label: "GI canonical actual inline raw source " + domain,
          layout: followLayout,
          compute: {
            module: device.createShaderModule({ code: giMissingLeafFeedbackWgsl(code, false) }),
            entryPoint: "gi_sc_split_cwbvh8_trace",
          },
        }),
      "GI canonical actual inline raw source " + domain
    )
    .then(
      (follow) => {
        const emptyResidual = currentField ? giPrimaryResidualDummy(device) : undefined;
        owned.ready = { follow, g0, core, currentField, emptyResidual };
      },
      (error) => {
        owned.failed = true;
        console.error("GI canonical primary compile failed " + key, error);
      }
    );
  return null;
}

export function giSourcePrimaryReady(
  device: GPUDevice,
  command: GPUCommandContext,
  query: GiSceneQuery,
  domain: GiSourcePrimaryDomain,
  currentField = false
): GiSourcePrimaryPipelines | null {
  if (
    !query.hasTriangleCache ||
    query.hasWindGeometry ||
    query.hasMissingSubtrees ||
    query.hasAlphaTestedGeometry ||
    !query.hasQualifiedZeroAlphaGeometry(command)
  ) {
    return null;
  }
  if (!query.compactFactTraceReady(false, false, true)) {
    void query.prepareCompactFactTrace(false, false, true).catch(() => undefined);
  }
  return prepareGiSourcePrimaryPipelines(device, domain, currentField);
}
