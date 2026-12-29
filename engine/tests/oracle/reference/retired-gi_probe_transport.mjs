// Independent historical reference, originally engine/src/shaders/gi/gi_probe_transport.ts at 08495d88d.
// Exact ES2022 output of the former source; only module/asset paths relocated.
// MIT provenance: engine/src/shaders/gi/gi_watertight-LICENSE.txt (pmndrs/gi).
export const GI_PROBE_TRANSPORT_WGSL = /* wgsl */ `
const GI_TRANSPORT_UNKNOWN: u32 = 0u;
const GI_TRANSPORT_BLOCKED: u32 = 1u;
const GI_TRANSPORT_CLEAR: u32 = 2u;
const GI_TRANSPORT_RECIPROCAL_PI: f32 = 0.3183098861837907;

struct GiTransportSample {
  radiance: vec3f,
  valid: bool,
}

fn gi_hit_radiance(diffuse: vec3f, emission: vec3f, shadingNormal: vec3f,
  geometricNormal: vec3f, sunDirection: vec3f, sunIrradiance: vec3f,
  sunStatus: u32, skyIrradiance: vec3f, skyValid: bool) -> GiTransportSample {
  let cosine = select(0.0, max(dot(shadingNormal, sunDirection), 0.0), dot(geometricNormal, sunDirection) > 0.0);
  let sun = diffuse * sunIrradiance * cosine;
  let needsSun = any(sun > vec3f(0.0));
  let needsSky = any(diffuse > vec3f(0.0));
  if (needsSun && sunStatus == GI_TRANSPORT_UNKNOWN) || (needsSky && !skyValid) {
    return GiTransportSample(emission, false);
  }
  let solar = select(vec3f(0.0), sun, sunStatus == GI_TRANSPORT_CLEAR);
  let sky = select(vec3f(0.0), diffuse * skyIrradiance, skyValid);
  return GiTransportSample(emission + (solar + sky) * GI_TRANSPORT_RECIPROCAL_PI, true);
}

fn gi_probe_sign(value: vec2f) -> vec2f {
  return select(vec2f(-1.0), vec2f(1.0), value >= vec2f(0.0));
}

fn gi_probe_encode(direction: vec3f) -> vec2f {
  let projected = direction.xy / (abs(direction.x) + abs(direction.y) + abs(direction.z));
  if direction.z >= 0.0 {
    return projected;
  }
  return (1.0 - abs(projected.yx)) * gi_probe_sign(projected);
}

fn gi_probe_decode(coordinates: vec2f) -> vec3f {
  let z = 1.0 - abs(coordinates.x) - abs(coordinates.y);
  var xy = coordinates;
  if z < 0.0 {
    xy = (1.0 - abs(coordinates.yx)) * gi_probe_sign(coordinates);
  }
  return normalize(vec3f(xy, z));
}

struct GiProbeIntegral {
  radiance: vec3f,
  validWeight: f32,
  totalWeight: f32,
}

fn gi_probe_add(integral: GiProbeIntegral, outgoing: GiTransportSample,
  direction: vec3f, normal: vec3f, inversePdf: f32) -> GiProbeIntegral {
  let weight = max(dot(direction, normal), 0.0) * inversePdf * GI_TRANSPORT_RECIPROCAL_PI;
  var next = integral;
  next.totalWeight += weight;
  if outgoing.valid {
    next.radiance += outgoing.radiance * weight;
    next.validWeight += weight;
  }
  return next;
}

fn gi_probe_diffuse(integral: GiProbeIntegral, samples: u32) -> vec4f {
  if samples == 0u || integral.totalWeight <= 0.0 {
    return vec4f(0.0);
  }
  return vec4f(integral.radiance / f32(samples), clamp(integral.validWeight / integral.totalWeight, 0.0, 1.0));
}
`;
