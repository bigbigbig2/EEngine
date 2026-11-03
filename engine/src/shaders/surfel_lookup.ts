/** Shared donor lookup weights. Caller provides immutable previous moments for
 * transport, current moments for screen resolve and the matching radial role. */
export function surfelLookupWgsl(cascades: number): string {
  return /* wgsl */ `
fn surfel_grid_word(at: u32) -> u32 {
  return surfel_grid[at];
}
fn surfel_radial_visibility(slot: u32, delta: vec3f, normal: vec3f, parity: u32, linear: bool,
                            parameters: vec4f) -> f32 {
  let distance = length(delta);
  if (distance <= 0.0001) {
    return 0.0;
  }
  let basis = getTangentBasis(normal);
  var hemisphere = transpose(basis) * (delta / distance);
  hemisphere.z = max(0.0, hemisphere.z);
  let uv = hemiOctSquareEncode(normalize(hemisphere));
  let base = SURFEL_RADIAL[parity] + slot * 64u;
  var m = vec4f(0.0);
  if (linear) {
    let p = clamp(uv, vec2f(0.0), vec2f(0.999)) * 4.0 - 0.5;
    let first = vec2i(floor(p));
    let fraction = fract(p);
    var total = 0.0;
    for (var y = 0i; y < 2i; y++) {
      for (var x = 0i; x < 2i; x++) {
        let coordinate = clamp(first + vec2i(x, y), vec2i(0), vec2i(3));
        let value = surfel_vec4(base + (u32(coordinate.y) * 4u + u32(coordinate.x)) * 4u);
        let weight =
            select(1.0 - fraction.x, fraction.x, x == 1i) * select(1.0 - fraction.y, fraction.y, y == 1i);
        if (value.w != 0.0) {
          m += value * weight;
          total += weight;
        }
      }
    }
    if (total < 1e-8) {
      m = vec4f(0.0);
    } else {
      m /= total;
    }
  } else {
    let coordinate = min(vec2u(clamp(uv, vec2f(0.0), vec2f(0.999)) * 4.0), vec2u(3));
    m = surfel_vec4(base + (coordinate.y * 4u + coordinate.x) * 4u);
  }
  return compute_surfel_depth_weight(m, distance, clamp(hemisphere.z, 0.0, 1.0), parameters.x, parameters.y,
                                     parameters.z, parameters.w);
}
var<private> surfel_lookup_count: u32;
var<private> surfel_lookup_best: u32;
var<private> surfel_lookup_visibility: f32;
var<private> surfel_lookup_rejected: f32;
fn surfel_lookup(position: vec3f, normal: vec3f, camera: vec3f, origin: vec3f, parity: u32, frame: u32,
                 screen: bool, parameters: vec4f) -> vec4f {
  surfel_lookup_count = 0u;
  surfel_lookup_best = 0xffffffffu;
  surfel_lookup_visibility = 1.0;
  surfel_lookup_rejected = 0.0;
  if (atomicLoad(&surfel_control[8]) != 0u) {
    return vec4f(0.0);
  }
  let cell = surfel_cell_at(position, origin, ${cascades}u);
  let begin = surfel_grid[cell];
  let count = min(surfel_grid[cell + 1u] - begin, select(32u, 64u, screen));
  surfel_lookup_count = count;
  var sum = vec3f(0.0);
  var weight_sum = 0.0;
  var best = 0.0;
  var best_slot = 0xffffffffu;
  for (var i = 0u; i < count; i++) {
    let slot = surfel_grid[${32768 * cascades + 1}u + begin + i];
    if (slot >= SURFEL_CAPACITY) {
      continue;
    }
    let n = surfel_normal(slot);
    let radius = surfel_radius(surfel_position(slot), camera) * 1.25;
    let delta = position - (surfel_position(slot) + n * radius_based_epsilon(radius));
    let distance = length(delta);
    let mahal = distance * (1.0 + abs(dot(delta, n)) * 2.0);
    var weight = smoothstep(radius, 0.0, mahal) * max(0.0, dot(n, normal));
    let moments = SURFEL_MOMENTS[parity] + slot * 12u;
    if (screen) {
      let age = frame - surfel_word(SURFEL_SPATIAL + slot * 8u + 3u);
      weight *= clamp(f32(age) / 4.0, 0.0, 1.0) * clamp(surfel_float(moments + 3u) / 32.0, 0.0, 1.0);
    }
    if (weight <= 0.0) {
      continue;
    }
    var radial_visibility = 1.0;
    if (surfel_radial_enabled() && (screen || weight > 0.02)) {
      radial_visibility = surfel_radial_visibility(slot, delta, n, parity, screen, parameters);
      surfel_lookup_rejected += weight * (1.0 - radial_visibility);
      weight *= radial_visibility;
      if (weight <= 0.0) {
        continue;
      }
    }
    let contribution = surfel_vec3(moments) * weight;
    let importance = select(length(contribution), weight, screen);
    if (importance > best) {
      best = importance;
      best_slot = slot;
      surfel_lookup_visibility = radial_visibility;
    }
    sum += contribution;
    weight_sum += weight;
  }
  if (best_slot != 0xffffffffu) {
    surfel_lookup_best = best_slot;
    if (screen) {
      let dominance = best / (weight_sum + 1e-5);
      if (dominance > 0.5) {
        surfel_touch(best_slot, u32(clamp(50.0 + dominance * 50.0, 0.0, 100.0)));
      }
      if (best > 0.05) {
        surfel_touch(best_slot, 2u);
      }
    } else if (best > 0.01) {
      surfel_touch(best_slot, u32(clamp(best * 50.0, 0.0, 50.0)));
    }
  }
  // Donor screen resolve attenuates tiny positive weights; only the secondary
  // bounce lookup rejects them. Sharing the rejection made grazing coverage pop.
  if (!screen && weight_sum < 1e-5) {
    return vec4f(0.0);
  }
  return vec4f(sum / max(1e-5, weight_sum), weight_sum);
}
`;
}
