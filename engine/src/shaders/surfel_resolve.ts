import type { SurfelGiPoolLayout } from "../render/gi/surfel/SurfelGiPool.js";
import { surfelGiPoolWgsl } from "../render/gi/surfel/SurfelGiPool.js";
import { surfelVisibilityWgsl } from "./surfel_visibility.js";
import { SURFEL_SAMPLING_WGSL } from "./surfel_sampling.js";
import { SURFEL_RADIAL_DEPTH_WGSL } from "./surfel_radial_depth.js";
import { SURFEL_GRID_MATH_WGSL } from "./surfel_grid.js";
import { surfelLookupWgsl } from "./surfel_lookup.js";

export function surfelResolveWgsl(layout: SurfelGiPoolLayout, cascades: number, product: boolean): string {
  return /* wgsl */ `
${surfelVisibilityWgsl(product)}
${surfelGiPoolWgsl(layout)}
@group(1) @binding(1) var<storage, read> surfel_grid: array<u32>;
@group(1) @binding(3) var surfel_diffuse: texture_storage_2d<rgba16float, write>;
${SURFEL_SAMPLING_WGSL}
${SURFEL_RADIAL_DEPTH_WGSL}
${SURFEL_GRID_MATH_WGSL}
fn surfel_radial_enabled() -> bool {
  return settings.camera_position_exposure.w != 0.0;
}
${surfelLookupWgsl(cascades)}
// Diagnostics are optional. Reduce locally instead of serializing millions of
// pixels on the same global histogram/count addresses.
var<workgroup> resolve_histogram: array<atomic<u32>, 65>;
var<workgroup> resolve_pixels: atomic<u32>;
var<workgroup> resolve_fetches: atomic<u32>;
var<workgroup> resolve_maximum: atomic<u32>;
fn resolve_diagnostics(valid: bool, count: u32, lane: u32) {
  if (settings.source_payload.z == 0u) {
    return;
  }
  atomicStore(&resolve_histogram[lane], 0u);
  if (lane == 0u) {
    atomicStore(&resolve_histogram[64], 0u);
    atomicStore(&resolve_pixels, 0u);
    atomicStore(&resolve_fetches, 0u);
    atomicStore(&resolve_maximum, 0u);
  }
  workgroupBarrier();
  if (valid) {
    atomicAdd(&resolve_histogram[count], 1u);
    atomicAdd(&resolve_pixels, 1u);
    atomicAdd(&resolve_fetches, count);
    atomicMax(&resolve_maximum, count);
  }
  workgroupBarrier();
  let bin_count = atomicLoad(&resolve_histogram[lane]);
  if (bin_count > 0u) {
    atomicAdd(&surfel_control[32u + lane], bin_count);
  }
  if (lane == 0u) {
    let last_count = atomicLoad(&resolve_histogram[64]);
    if (last_count > 0u) {
      atomicAdd(&surfel_control[96], last_count);
    }
    atomicAdd(&surfel_control[27], atomicLoad(&resolve_pixels));
    atomicAdd(&surfel_control[28], atomicLoad(&resolve_fetches));
    atomicMax(&surfel_control[29], atomicLoad(&resolve_maximum));
  }
}
@compute @workgroup_size(8, 8)
fn surfel_resolve(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  if (settings.source_payload.y >= 16u) {
    // Demand-only atlas, written directly into the existing debug product.
    // No atlas texture, readback or extra production dispatch is allocated.
    let tile = id.xy / 10u;
    let tile_index = tile.y * ((settings.dimensions.x + 9u) / 10u) + tile.x;
    var color = vec3f(0.0);
    if (tile_index < atomicLoad(&surfel_control[1])) {
      let slot = surfel_word(SURFEL_ACTIVE[settings.parity] + tile_index);
      let coordinate = id.xy % 10u;
      if (all(coordinate < vec2u(8u))) {
        if (settings.source_payload.y == 16u) {
          let energy = surfel_float(SURFEL_GUIDING + slot * 72u + coordinate.y * 8u + coordinate.x);
          var mass = 0.0;
          for (var row = 0u; row < 8u; row++) { mass += surfel_float(SURFEL_GUIDING + slot * 72u + 64u + row); }
          color = vec3f(energy / max(1e-8, mass) * 16.0);
        } else {
          let bin = (coordinate.y / 2u) * 4u + coordinate.x / 2u;
          let moment = surfel_vec4(SURFEL_RADIAL[settings.parity] + slot * 64u + bin * 4u);
          if (moment.w > 0.0) {
            color = vec3f(moment.x / (1.0 + moment.x));
          } else { color = vec3f(0.1, 0.25, 0.55); }
        }
      }
    }
    if (all(id.xy < settings.dimensions.xy)) { textureStore(surfel_diffuse, vec2i(id.xy), vec4f(color, 1.0)); }
    return;
  }
  let receiver = surfel_receiver(id.xy);
  var value = vec4f(0.0);
  if (receiver.valid) {
    value = surfel_lookup(receiver.position, receiver.normal, settings.camera_position_exposure.xyz,
                          surfel_grid_origin(settings.camera_position_exposure.xyz), settings.parity,
                          settings.frame, true, vec4f(1.2, 0.2, 0.25, 0.15));
    if (any(value.xyz > vec3f(65504.0)) ||
        !all((bitcast<vec3u>(value.xyz) & vec3u(0x7f800000u)) != vec3u(0x7f800000u))) {
      atomicOr(&surfel_control[8], 16u);
      value = vec4f(0.0);
    }
  }
  resolve_diagnostics(receiver.valid, surfel_lookup_count, lane);
  let debug = settings.source_payload.y;
  if (debug > 1u) {
    var color = vec3f(0.0);
    let slot = surfel_lookup_best;
    if (debug == 2u) {
      color = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), value.w > 0.0);
    } else if (debug == 13u) {
      let cascade =
          surfel_cascade(surfel_cascade_float(surfel_grid_coord(
                             receiver.position - surfel_grid_origin(settings.camera_position_exposure.xyz))),
                         ${cascades}u);
      color = 0.5 + 0.5 * cos(vec3f(0.0, 2.0, 4.0) + f32(cascade));
    } else if (debug == 14u) {
      color = vec3f(value.w / (1.0 + value.w));
    } else if (debug == 15u) {
      color = vec3f(f32(surfel_lookup_count) / 64.0);
    } else if (debug == 12u) {
      color = vec3f(surfel_lookup_rejected / (1.0 + surfel_lookup_rejected), 0.0, 0.0);
    } else if (slot != 0xffffffffu) {
      let moments = SURFEL_MOMENTS[settings.parity] + slot * 12u;
      switch debug {
        case 3u: {
          color = fract(abs(surfel_position(slot)) * 0.25);
        }
        case 4u: {
          color = surfel_normal(slot) * 0.5 + 0.5;
        }
        case 5u: {
          color = vec3f(surfel_radius(surfel_position(slot), settings.camera_position_exposure.xyz) / 4.0);
        }
        case 6u: {
          color = vec3f(f32(settings.frame - surfel_word(SURFEL_SPATIAL + slot * 8u + 3u)) / 500.0);
        }
        case 7u: {
          let variance = surfel_vec3(moments + 8u);
          color = variance / (1.0 + variance);
        }
        case 8u: {
          let inconsistency = surfel_float(moments + 11u);
          color = vec3f(inconsistency / (1.0 + inconsistency));
        }
        case 9u: {
          let bin = (id.y % 8u) * 8u + id.x % 8u;
          let energy = surfel_float(SURFEL_GUIDING + slot * 72u + bin);
          color = vec3f(energy / (0.01 + energy));
        }
        case 10u: {
          let bin = (id.y % 4u) * 4u + id.x % 4u;
          let depth = surfel_float(SURFEL_RADIAL[settings.parity] + slot * 64u + bin * 4u);
          color = vec3f(depth / (1.0 + depth));
        }
        case 11u: {
          color = vec3f(surfel_lookup_visibility);
        }
        default: {
        }
        }
    }
    if (!receiver.valid) {
      color = vec3f(0.0);
    }
    value = vec4f(color, 1.0);
  }
  if (all(id.xy < settings.dimensions.xy)) {
    textureStore(surfel_diffuse, vec2i(id.xy), vec4f(value.xyz, select(0.0, 1.0, value.w > 0.0)));
  }
}
`;
}
