import { VIRTUAL_GEOMETRY_PRODUCT_WGSL } from "./virtual_geometry_product.js";
import { GPU_MESHLET_RECORD_SCHEMA } from "../gpu/GpuGeometryAbi.js";

/** Reuses Shadow Geometry's complete generation-checked Product header lookup.
 * No new bounds buffer: two real consumers read the compact source metadata. */
export function transparentReceiverBoundsWgsl(firstBinding: number): string {
  return /* wgsl */ `
${VIRTUAL_GEOMETRY_PRODUCT_WGSL}
@group(0) @binding(${firstBinding}) var<storage, read> receiver_metadata: array<u32>;
@group(0) @binding(${firstBinding + 1}) var<storage, read> product_heap: array<u32>;
${Array.from({ length: 4 }, (_, bank) => `@group(0) @binding(${firstBinding + 2 + bank}) var<storage, read> product_bank_${bank}: array<u32>;`).join("\n")}
@group(0) @binding(${firstBinding + 6}) var<uniform> receiver_source: vec4u;
fn shadow_product_bounds(work: EEngineMeshletRasterWork, instance: EEngineInstanceRecord) -> EEngineVirtualMeshletHeaderV1 {
  let asset = eengine_geometry_product_resolve_asset_v1(&product_heap, work.geometry_slot,
    eengine_instance_geometry_generation(instance));
  let group = eengine_virtual_group_v1(&product_heap, asset, work.meshlet_slot >> 7u);
  let location = eengine_geometry_product_lookup_page_heap_v1(&product_heap, asset, group.page_id);
  if !asset.valid || !group.valid || !location.valid {
    return eengine_virtual_invalid_meshlet_header_v1();
  }
${Array.from(
  { length: 4 },
  (_, bank) => `  if location.bank_index == ${bank}u {
    let header = eengine_virtual_group_header_v1(&product_bank_${bank}, location, group);
    if !header.valid || header.vertex_format_id >= asset.vertex_format_count {
      return eengine_virtual_invalid_meshlet_header_v1();
    }
    return eengine_virtual_meshlet_header_v1(&product_bank_${bank}, location, group, header, work.meshlet_slot & 127u);
  }`,
).join("\n")}
  return eengine_virtual_invalid_meshlet_header_v1();
}
struct TransparentReceiverBounds { low: vec3f, high: vec3f }
fn transparent_receiver_bounds(work: EEngineMeshletRasterWork, instance: EEngineInstanceRecord) -> TransparentReceiverBounds {
  if eengine_instance_virtual_geometry(instance) {
    let meshlet = shadow_product_bounds(work, instance);
    if meshlet.valid { return TransparentReceiverBounds(meshlet.bounds_min, meshlet.bounds_max); }
    // Source lifetime/capacity diagnostics remain work-owner responsibility.
    // Invalid lookup is fail-open for receiver demand, never omit lighting.
    return TransparentReceiverBounds(instance.bounds_min.xyz, instance.bounds_max.xyz);
  }
  let at = receiver_source.x + work.meshlet_slot * ${GPU_MESHLET_RECORD_SCHEMA.stride / 4}u;
  let low = at + ${GPU_MESHLET_RECORD_SCHEMA.offsets.bounds_min! / 4}u;
  let high = at + ${GPU_MESHLET_RECORD_SCHEMA.offsets.bounds_max! / 4}u;
  if at + ${GPU_MESHLET_RECORD_SCHEMA.stride / 4}u <= arrayLength(&receiver_metadata) {
    return TransparentReceiverBounds(bitcast<vec3f>(vec3u(receiver_metadata[low], receiver_metadata[low + 1u], receiver_metadata[low + 2u])),
      bitcast<vec3f>(vec3u(receiver_metadata[high], receiver_metadata[high + 1u], receiver_metadata[high + 2u])));
  }
  return TransparentReceiverBounds(instance.bounds_min.xyz, instance.bounds_max.xyz);
}
`;
}
