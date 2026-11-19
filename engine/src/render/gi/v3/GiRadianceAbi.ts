/** Packed scene-linear B is separate from convergence and direct initialization. */
export const GI_RADIANCE_ABI = Object.freeze({
  recordBytes: 32,
  surfaceBytes: 112,
  controlBytes: 64,
  frameBytes: 64,
  gatherRays: 3,
  counters: Object.freeze({
    fault: 0,
    initialized: 1,
    updated: 2,
    unknown: 3,
    gather: 4,
    shadow: 5,
    maximumAge: 6,
  }),
});

export const GI_RADIANCE_TYPES_WGSL = /* wgsl */ `
struct GiRadianceRecord {
  packed: vec2u,             // RGB half / confidence half
  epoch: u32,
  samples: u32,
  mean: f32,                // luminance mean of accepted target cohorts
  m2: f32,                  // Welford sum, f32 overflow rejects publication
  updated: u32,             // submitted update serial
  initialized: u32,         // direct/emissive Q is ready, distinct from convergence
}
struct GiRadianceSurface {
  position: vec4f,           // xyz / reconstruction error bound
  geometric: vec4f,          // xyz / valid
  shading: vec4f,            // xyz / side
  rho: vec4f,
  emission: vec4f,
  instance_identity: vec4u,
  geometry_identity: vec4u,
}
struct GiRadianceFrame {
  range: vec4u,              // begin, chunk size, active domain count, epoch
  update: vec4u,             // serial, phase (0 seed / 1 Jacobi), light index, window
  domain: vec4u,             // bank kind (0 ordinary / 1 exact), bank base, cells, sample sequence
  policy: vec4f,             // alpha floor, radiance scale, max query t, refresh bound
}
fn gi_radiance_unpack(record: GiRadianceRecord, scale: f32) -> vec3f {
  return vec3f(unpack2x16float(record.packed.x), unpack2x16float(record.packed.y).x) * scale;
}
fn gi_radiance_luminance(value: vec3f) -> f32 {
  return dot(value, vec3f(0.2126, 0.7152, 0.0722));
}
fn gi_radiance_encodable(value: vec3f, scale: f32) -> bool {
  return gi_query_finite(value) && all(value >= vec3f(0.0)) && all(value / scale <= vec3f(65504.0));
}
fn gi_radiance_pack(value: vec3f, confidence: f32, scale: f32) -> vec2u {
  return vec2u(pack2x16float(value.rg / scale), pack2x16float(vec2f(value.b / scale, confidence)));
}
`;
