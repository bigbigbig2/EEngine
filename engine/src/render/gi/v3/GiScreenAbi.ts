export const GI_SCREEN_ABI = Object.freeze({
  guideBytes: 48,
  identityBytes: 64,
  probeBytes: 176,
  probeIdentityBytes: 64,
  rayBytes: 32,
  frameBytes: 352,
  spacing: 16,
  rays: 36,
  receiverHeaderBytes: 32,
  receiverTileBytes: 16,
  receiverCursorBytes: 16,
  workArgumentsBytes: 28,
  rayDispatchOffset: 4,
  projectDispatchOffset: 16,
  counters: Object.freeze({ receivers: 0, overflow: 1, numericFault: 2, rejectedCohorts: 3, scheduled: 4, deferred: 5 }),
});

export const GI_SCREEN_GUIDE_WGSL = /* wgsl */ `
struct GiScreenGuide {
  position: vec4f,       // world xyz, positive view depth; zero is invalid
  normals: vec4u,       // geometric oct, native shading oct, side, motion valid
  motion: vec4f,        // currentUV-previousUV, expected previous depth, surface footprint
}
struct GiScreenIdentity {
  instance: vec4u,      // Scene set, slot lifetime, local id, set generation
  geometry: vec4u,      // geometry slot, resident cluster, local primitive, side
  material: vec4u,      // material slot, value revision, signature, source flags
  product: vec4u,       // Product slot, geometry generation, dynamic revision, resident generation
}
fn gi_screen_pack_normal(n: vec3f) -> u32 {
  var p = n / (abs(n.x) + abs(n.y) + abs(n.z));
  if (p.z < 0.0) { p = vec3f((1.0 - abs(p.yx)) * select(vec2f(-1.0), vec2f(1.0), p.xy >= vec2f(0.0)), p.z); }
  return pack2x16snorm(p.xy);
}
fn gi_screen_normal(word: u32) -> vec3f {
  let e = unpack2x16snorm(word);
  var n = vec3f(e, 1.0 - abs(e.x) - abs(e.y));
  if (n.z < 0.0) { n = vec3f((1.0 - abs(n.yx)) * select(vec2f(-1.0), vec2f(1.0), n.xy >= vec2f(0.0)), n.z); }
  return normalize(n);
}
`;
