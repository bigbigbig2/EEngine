import { blocks } from "./webgiya-pinned-wgsl.mjs";

// The upstream TSL storage wrappers expose .value. Keep that facade so the
// extracted WGSL bodies remain unchanged. Radial readers use the previous
// publication; only update_surfel_depth2 addresses the next half (race fix).
export function pinnedSurfelWgsl(capacity, includeIntegrator = false) {
  const names = [
    "consts",
    "radiusBasedEpsilon",
    "getTangentBasis",
    "sampleCosineHemisphereLocal",
    "hemiOctSquareEncode",
    "hemiOctSquareDecode",
    "slgSafeU01",
    "hemiOctJacobian",
    "pdfSLG",
    "slgGetLobeAxisLocal",
    "msmeHelpers",
    "slgSampleLobeIndex",
    "slgUpdateFromSample",
    "sampleGuidedDirection",
    "slgGetTotalMass",
    "gridHelpers",
    "reduceLightBleeding",
    "surfel_depth_base_index",
    "compute_surfel_depth_weight",
    "linear_sample_radial_depth",
    "point_sample_radial_depth",
    "surfelRadialDepthOcclusion",
    "point_sample_radial_depth_rw",
    "surfelRadialDepthOcclusionRW",
    "lookupSurfelGI"
  ];
  if (includeIntegrator)
    names.push(
      "envEquirectUV",
      "sampleEnvEquirectClamped",
      "sampleDiffuseArray",
      "blueNoise4",
      "colorHelpers",
      "update_surfel_depth2",
      "integrator"
    );
  return `
struct SurfelPacked { posb: vec4f, normal: vec3f, age: i32, }
struct SurfelMoments { irradiance: vec4f, msmeData0: vec4f, msmeData1: vec4f, guiding: vec4f, hit: vec4f, }
struct DonorSurfels { value: array<SurfelPacked>, }
struct DonorMoments { value: array<SurfelMoments>, }
struct DonorGuiding { value: array<f32>, }
struct DonorDepth { value: array<vec4f>, }
struct DonorTouched { value: array<atomic<i32>>, }
struct DonorGrid { value: array<i32>, }
@group(1) @binding(0) var<storage, read> surfels: DonorSurfels;
@group(1) @binding(1) var<storage, read_write> moments: DonorMoments;
@group(1) @binding(2) var<storage, read_write> guidingBuffer: DonorGuiding;
@group(1) @binding(3) var<storage, read_write> surfelDepth: DonorDepth;
@group(1) @binding(4) var<storage, read_write> touched: DonorTouched;
@group(1) @binding(5) var<storage, read> offsetsAndList: DonorGrid;
${names
  .map((name) => {
    let text = blocks[name];
    if (name === "update_surfel_depth2") {
      text = text.replace(
        "let base = surfel_depth_base_index(surfelIndex);",
        `let base = surfel_depth_base_index(surfelIndex) + ${capacity * 16}u;`
      );
    }
    // WGSL has no void type; TSL removes this spelling when emitting WGSL.
    return text.replaceAll("-> void", "");
  })
  .join("\n")}
`;
}

// Literal translation of the pinned TSL resolveIrradiance + normalize/touch
// statements in surfelGIResolvePass.ts (source hash is in source.json).
// This is a reference translation, NOT an extracted upstream WGSL block.
export const PINNED_SCREEN_LOOKUP_WGSL = /* wgsl */ `
fn pinned_screen_lookup(position: vec3f, normal: vec3f, camera: vec3f,
                        origin: vec3f, frame: u32) -> vec4f {
  let c4 = surfel_grid_coord_to_c4(surfel_pos_to_grid_coord(position - origin));
  let cell = surfel_grid_c4_to_hash(c4);
  let start = offsetsAndList.value[cell];
  let end = offsetsAndList.value[cell + 1u];
  var light = vec3f(0.0);
  var total = 0.0;
  var best = 0.0;
  var bestSid = 0;
  for (var i = 0; i < min(end - start, 64); i++) {
    let sid = offsetsAndList.value[OFFSETS_AND_LIST_START + start + i];
    if (sid < 0) { continue; }
    let s = surfels.value[u32(sid)];
    let m = moments.value[u32(sid)].irradiance;
    let radius = surfel_radius_for_pos(s.posb.xyz - camera) * SURFEL_RADIUS_OVERSCALE;
    let delta = position - (s.posb.xyz + s.normal * radius_based_epsilon(radius));
    let distance = length(delta);
    let mahal = distance * (1.0 + abs(dot(delta, s.normal)) * SURFEL_NORMAL_DIRECTION_SQUISH);
    var weight = smoothstep(radius, 0.0, mahal) * max(0.0, dot(s.normal, normal));
    weight *= clamp((f32(frame) - s.posb.w) / 4.0, 0.0, 1.0) * clamp(m.w / 32.0, 0.0, 1.0);
    if (weight > 0.0) {
      weight *= surfel_radial_occlusion(u32(sid), delta / max(1e-6, distance), s.normal,
        distance, normal, radius, delta, vec4f(1.2, 0.2, 0.25, 0.15));
    }
    if (weight > best) { best = weight; bestSid = sid; }
    light += m.xyz * weight;
    total += weight;
  }
  let dominance = best / (total + 1e-5);
  if (bestSid >= 0 && dominance > 0.5) {
    atomicMax(&touched.value[bestSid], clamp(i32(50.0 + dominance * 50.0), 0, 100));
  }
  if (bestSid >= 0 && best > 0.05) { atomicMax(&touched.value[bestSid], 2); }
  return vec4f(light / max(1e-5, total), total);
}
`;
