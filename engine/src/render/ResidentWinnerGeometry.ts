import type { GpuRenderWorldRuntime } from "../gpu/GpuRenderWorld.js";
import type { ViewGeometryExecution } from "./ViewGeometryExecution.js";
import type { NativeSurfaceGeometry } from "./surface/NativeSurface.js";

/** One frozen resident source snapshot for all final-pixel consumers. No
 * candidate table, packet directory or copied frame vertex arena is borrowed. */
export function nativeWinnerGeometry(execution: ViewGeometryExecution,
  runtime: GpuRenderWorldRuntime): NativeSurfaceGeometry {
  const product = runtime.virtualGeometry;
  if (!product) throw new Error("Winner consumers require the admitted G5 source");
  return {
    completion: execution.refs,
    residentClusters: execution.resident,
    instances: execution.instances,
    banks: product.banks as readonly [GPUBuffer, GPUBuffer, GPUBuffer, GPUBuffer]
  };
}
