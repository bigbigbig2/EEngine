import { RESIDENT_CLUSTER_WGSL } from "../gpu/ResidentClusterAbi.js";

/** Selected refs and immutable resident descriptors share the View generation.
 * Receivers consume each bounded window before the next window replaces it. */
export function transparentReceiverBoundsWgsl(firstBinding: number): string {
  return /* wgsl */ `
${RESIDENT_CLUSTER_WGSL}
@group(0) @binding(${firstBinding}) var<storage, read> receiver_metadata: array<u32>;
struct TransparentReceiverBounds { low: vec3f, high: vec3f }
fn transparent_receiver_bounds(work: ViewClusterRef, instance: EEngineInstanceRecord) -> TransparentReceiverBounds {
  if work.descriptor_slot > 0u && work.descriptor_slot * RESIDENT_CLUSTER_WORDS + RESIDENT_CLUSTER_WORDS <= arrayLength(&receiver_metadata) {
    let cluster = resident_cluster_read(&receiver_metadata, work.descriptor_slot);
    if cluster.generation != 0u {
      return TransparentReceiverBounds(cluster.bounds_min, cluster.bounds_max);
    }
  }
  return TransparentReceiverBounds(instance.bounds_min.xyz, instance.bounds_max.xyz);
}
`;
}
