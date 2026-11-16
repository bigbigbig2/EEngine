import { nativeExecutionClassifyWgsl } from "./native_execution_bins.js";
import { VSM_RECEIVER_DEMAND_WGSL } from "./vsm_receiver_demand.js";
import { GPU_VISIBILITY_KEY_WGSL } from "../gpu/GpuVisibilityKeyAbi.js";
import { GPU_INSTANCE_RECORD_WGSL } from "../gpu/GpuInstanceAbi.js";

export function vsmExecutionTilesWgsl(): string {
  const classify = nativeExecutionClassifyWgsl(true);
  const receiverEnd = VSM_RECEIVER_DEMAND_WGSL.indexOf("@compute @workgroup_size(8, 8, 1)");
  if (receiverEnd < 0 || !classify.includes("  let result = winner_bin(pixel, key);") ||
    !VSM_RECEIVER_DEMAND_WGSL.includes("fn receiver_pages(id: vec3u) -> vec2u {") ||
    !VSM_RECEIVER_DEMAND_WGSL.includes("  let key = textureLoad(visibility_key, pixel, 0).xy;")) {
    throw new Error("VSM receiver/Tile composition requires the complete matching producer entries");
  }
  const bins = classify
    .replace(GPU_VISIBILITY_KEY_WGSL, "")
    .replace(GPU_INSTANCE_RECORD_WGSL, "")
    .replaceAll("@group(0)", "@group(1)")
    .replaceAll(/\bworld_instance_(\w+)\b/g, "bin_world_instance_$1")
    .replaceAll(/\bworld_facts\b/g, "bin_world_facts")
    .replaceAll(/\bview_instance_(\w+)\b/g, "bin_view_instance_$1")
    .replaceAll(/\binstances\b/g, "bin_instances")
    .replaceAll(/\bvisibility\b/g, "bin_visibility")
    .replace(
      "  let result = winner_bin(pixel, key);",
      `  let pair = receiver_pages_from_key(vec3u(pixel, 0u), key);
  record_receiver_footprint(vec3u(pixel, 0u), pair);
  publish_receiver_pages(pair, lane);
  let result = winner_bin(pixel, key);`
    );
  const receiver = VSM_RECEIVER_DEMAND_WGSL.slice(0, receiverEnd)
    .replace("fn receiver_pages(id: vec3u) -> vec2u {", "fn receiver_pages_from_key(id: vec3u, key: vec2u) -> vec2u {")
    .replace("  let key = textureLoad(visibility_key, pixel, 0).xy;", "");
  return `${receiver}\n${bins}`;
}
