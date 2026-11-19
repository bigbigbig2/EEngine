export const WEATHER_ENDPOINT_FORMAT = "rgba32uint" as const;

export const WEATHER_ENDPOINT_ABI_WGSL = /* wgsl */ `
fn weather_endpoint_pack(luminance: vec3f, transmittance: vec3f) -> vec4u {
  let transmission = vec3u(round(clamp(transmittance, vec3f(0.0), vec3f(1.0)) * 1023.0));
  let packed = transmission.x | (transmission.y << 10u) | (transmission.z << 20u);
  return vec4u(bitcast<vec3u>(luminance), packed);
}
fn weather_endpoint_luminance(endpoint: vec4u) -> vec3f {
  return bitcast<vec3f>(endpoint.xyz);
}
fn weather_endpoint_transmittance(endpoint: vec4u) -> vec3f {
  let packed = endpoint.w;
  return vec3f(vec3u(packed, packed >> 10u, packed >> 20u) & vec3u(1023u)) / 1023.0;
}
`;
