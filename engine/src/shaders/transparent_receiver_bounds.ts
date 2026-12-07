import { RESIDENT_CLUSTER_WGSL } from "../gpu/ResidentClusterAbi.js";

/** Selected refs and immutable resident descriptors share the View generation.
 * Receivers consume each bounded window before the next window replaces it. */
export function transparentReceiverBoundsWgsl(firstBinding: number): string {
  return /* wgsl */ `
${RESIDENT_CLUSTER_WGSL}
@group(0) @binding(${firstBinding}) var<storage, read> receiver_metadata: array<u32>;
struct TransparentReceiverBounds { low: vec3f, high: vec3f }
fn transparent_receiver_bounds(work: ViewClusterRef, fallback_low: vec3f, fallback_high: vec3f) -> TransparentReceiverBounds {
  if work.descriptor_slot > 0u && work.descriptor_slot < receiver_metadata[0] {
    let c_meta = cold_cluster_meta_read(&receiver_metadata, work.descriptor_slot);
    if c_meta.generation != 0u {
      let cull = hot_cull_cluster_read(&receiver_metadata, work.descriptor_slot);
      return TransparentReceiverBounds(cull.bounds_min, cull.bounds_max);
    }
  }
  return TransparentReceiverBounds(fallback_low, fallback_high);
}
`;
}
