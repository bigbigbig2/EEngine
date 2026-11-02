import type { ScgiAllocationPlan } from "./ScgiCapacity.js";
import { scgiInfluenceLayout } from "./ScgiInfluenceLayout.js";
import { SCGI_VISIBILITY_WGSL } from "./ScgiVisibility.js";

/** Each query reads the complete surfel list of its containing influence cell.
 * The producer already expanded support into the receiver halo. No bins,
 * hashes or shortened identity tuples participate in reconstruction. */
export function scgiInfluenceQueryWgsl(plan: ScgiAllocationPlan): string {
  const layout = scgiInfluenceLayout(plan.profile);
  const word = (name: string) => plan.support.ranges[name]!.offset / 4;
  return /* wgsl */ `
fn scgi_influence_range(position: vec3f, scale: f32, cascade: u32, origin: vec3i, wide: bool) -> vec3u {
  if (support_index[2u] != 0u) {
    return vec3u(0u);
  }
  let relative = vec3i(floor(position / scale)) - origin + vec3i(2);
  if (any(relative < vec3i(0)) || any(relative >= vec3i(${layout.resolution}))) {
    return vec3u(0u);
  }
  let wide_tier = wide && ${layout.tiers === 2};
  let cell = select(0u, ${layout.cells}u, wide_tier) + cascade * ${layout.resolution ** 3}u +
    u32((relative.x * ${layout.resolution} + relative.y) * ${layout.resolution} + relative.z);
  let count = support_index[${word("counts")}u + cell];
  let offset = support_index[${word("offsets")}u + cell];
  let base = select(${word("narrow")}u, ${word("wide")}u, wide_tier);
  return vec3u(base + offset, count, 0u);
}
`;
}

/** Output and immutable continuation use separate numeric roles. */
export function scgiVisibilityQueryWgsl(
  plan: ScgiAllocationPlan,
  previous: boolean,
  includeMath = true
): string {
  const base = (previous ? plan.numeric : plan.world).ranges.visibility!.offset / 4;
  const load = (at: string) => (previous ? `bitcast<f32>(previous[${at}])` : `bitcast<f32>(world[${at}])`);
  return /* wgsl */ `
${includeMath ? SCGI_VISIBILITY_WGSL : ""}
fn scgi_support_visibility(slot: u32, normal: vec3f, delta: vec3f, scale: f32) -> f32 {
  let distance = length(delta);
  if (distance <= scale * 1e-5) {
    return 1.0;
  }
  let coordinate = scgi_visibility_uv(normal, delta / distance);
  let lower = vec2u(floor(coordinate));
  let fraction = fract(coordinate);
  var moments = vec2f(0.0);
  for (var corner = 0u; corner < 4u; corner++) {
    let step = vec2u(corner & 1u, corner >> 1u);
    let pixel = min(lower + step, vec2u(3u));
    let weights = select(vec2f(1.0) - fraction, fraction, step != vec2u(0u));
    let at = ${base}u + (slot * 16u + pixel.y * 4u + pixel.x) * 2u;
    moments += vec2f(${load("at")}, ${load("at + 1u")}) * (weights.x * weights.y);
  }
  return scgi_moment_weight(moments, distance / (scale * 2.0));
}
`;
}
