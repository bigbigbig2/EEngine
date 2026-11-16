import { nativePublicationAccessors } from "../gpu/NativePublicationAbi.js";
import { FINAL_PIXEL_DIRECTORY_WGSL } from "../gpu/FinalPixelAbi.js";
import { NATIVE_MATERIAL_RECIPE_FEATURE } from "../material/NativeMaterialRecipe.js";
import { NATIVE_SURFACE_SETTINGS_WGSL } from "./native_surface.js";
import { NATIVE_SURFACE_SETUP_WGSL } from "./native_surface_frontend.js";
import { NATIVE_RESOLVED_POSITION_WGSL } from "./native_resolved_position.js";
import { nativeTemporalSeedWgsl } from "./native_temporal_seed.js";

/** Full pixel domain when material work is sparse; otherwise only unassigned
 * pixels, with assigned Exact pixels fused into their material invocation.
 * Sparse mode keeps exact triangle recovery against the original motion oracle.
 * No material evaluate, texture samples, history reads, atomics or barriers.
 * Eight read-only storage buffers; three storage textures; 8x8 workgroups. */
export const NATIVE_SURFACE_SEED_WGSL = /* wgsl */ `
${NATIVE_SURFACE_SETUP_WGSL}
${NATIVE_SURFACE_SETTINGS_WGSL}
${FINAL_PIXEL_DIRECTORY_WGSL}
${NATIVE_RESOLVED_POSITION_WGSL.replace("resolved: GeometryResolved", "resolved: NativeGeometrySetup")}
${nativeTemporalSeedWgsl(0, 6, 8, 9)}
@group(0) @binding(0) var<uniform> settings: NativeSurfaceSettings;
@group(0) @binding(1) var<storage, read> geometry_frame: ViewClusterQueueRead;
@group(0) @binding(2) var<storage, read> source_heap: array<u32>;
@group(0) @binding(3) var<uniform> temporal_view: NativeTemporalSeedView;
@group(0) @binding(4) var<storage, read> frame_instances: array<EEngineFrameInstanceRecord>;
@group(0) @binding(5) var visibility: texture_2d<u32>;
@group(0) @binding(11) var<storage, read> product_bank_0: array<u32>;
@group(0) @binding(12) var<storage, read> product_bank_1: array<u32>;
@group(0) @binding(13) var<storage, read> product_bank_2: array<u32>;
@group(0) @binding(14) var<storage, read> product_bank_3: array<u32>;
@group(0) @binding(15) var<storage, read> native_publication: array<u32>;
${nativePublicationAccessors("native_publication")}
fn seed_view() -> NativeTemporalSeedView {
  return temporal_view;
}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let pixel = id.xy;
  if (any(pixel >= settings.dimensions.xy)) {
    return;
  }
  let key = textureLoad(visibility, vec2i(pixel), 0).xy;
  if (all(key == EENGINE_VISIBILITY_KEY_EMPTY)) {
    seed_unassigned(pixel, true);
    return;
  }
  let decoded = eengine_visibility_key_decode(key);
  // Exact mode: classification and Native material own every assigned pixel.
  // Do not recover their triangle twice. This stage owns only unassigned pixels.
  if (settings.source.x == 0u) {
    if (decoded.valid != 0u && settings.dimensions.w != 0u &&
        geometry_frame.control.generation == settings.dimensions.w &&
        geometry_frame.control.status == 0u && decoded.instance_slot < arrayLength(&frame_instances)) {
      let instance = frame_instances[decoded.instance_slot];
      if (instance.generation == settings.dimensions.w && instance.source.material_handle < native_material_count()) {
        let entry = native_material_entry(instance.source.material_handle);
        if (entry.program_index != 0xffffffffu && entry.execution_bin < settings.source.y) {
          return;
        }
      }
    }
    seed_unassigned(pixel, false);
    return;
  }
  if (settings.dimensions.w == 0u ||
      geometry_frame.control.generation != settings.dimensions.w ||
      geometry_frame.control.status != 0u || !geometry_key_in_range(decoded)) {
    seed_unassigned(pixel, false);
    return;
  }
  let instance = frame_instances[decoded.instance_slot];
  let work = geometry_resolve_work(decoded, instance);
  if (instance.generation != settings.dimensions.w ||
      work.material_slot_or_range >= native_material_count()) {
    seed_unassigned(pixel, false);
    return;
  }
  let entry = native_material_entry(work.material_slot_or_range);
  if (entry.program_index == 0xffffffffu) {
    seed_unassigned(pixel, false);
    return;
  }
  let setup = native_geometry_setup(decoded, work, instance);
  let interpolation = winner_interpolate(setup.coefficients,
    vec2f(pixel) + vec2f(0.5), vec2f(settings.dimensions.xy));
  if ((interpolation.flags & WINNER_VALUE_VALID) == 0u) {
    seed_unassigned(pixel, false);
    return;
  }
  let position = native_resolved_position(setup, pixel);
  let mask = (entry.recipe.y & ${NATIVE_MATERIAL_RECIPE_FEATURE.Mask}u) != 0u;
  let hashed = (entry.recipe.y & ${NATIVE_MATERIAL_RECIPE_FEATURE.Hashed}u) != 0u;
  let coverage = select(select(0.0, 1.0, mask), 0.5, hashed);
  seed_surface(pixel, position, settings.view_matrix, instance.source, work, entry, coverage);
}
`;
