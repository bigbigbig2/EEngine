import { SURFACE_AUDIT_BIN_CAPACITY } from "../../../engine/src/devtools/SurfaceAuditMetrics.ts";

// Historical census schema belongs to this explicit diagnostic, never the
// restored production metric catalog. Raw M0 artifacts retain these offsets.
export const BPP_CENSUS_WORD_OFFSET = 367;
export const BPP_CENSUS_FIELDS = [
  "bppValidQuads",
  "bppPartialQuads",
  "bppIdentityBoundaryQuads",
  "bppMaskQuads",
  "bppDynamicQuads",
  "bppMotionQuads",
  "bppReceiverUnknownQuads",
  "bppNormalRoughnessQuads",
  "bppRadianceBoundaryQuads",
  "bppCandidateQuads",
  "bppGeometryUpperQuads",
  ...Array.from({ length: SURFACE_AUDIT_BIN_CAPACITY }, (_, bin) => `bppCandidateBin${bin}Quads`),
  ...Array.from({ length: SURFACE_AUDIT_BIN_CAPACITY }, (_, bin) => `bppUpperBin${bin}Quads`)
];

// Local diagnostic, not a Software VRS implementation. No material evaluator,
// texture/VT lookup, production queue or current-frame CPU decision is added.
export function bppMaterialFlags(publication) {
  const result = new Uint32Array(Math.max(1, publication.materialSlotCount));
  for (const entry of publication.entries) {
    const program = entry.program;
    result[entry.materialSlot] = Number(
      program.frequencies.includes("dynamic") ||
        program.inputs.some((input) => ["dynamic", "nonlocal", "view"].includes(input.domain))
    );
  }
  return result;
}

const word = (name) => BPP_CENSUS_WORD_OFFSET + BPP_CENSUS_FIELDS.indexOf(name);
const candidateStart = word("bppCandidateBin0Quads");
const upperStart = word("bppUpperBin0Quads");
export const BPP_QUAD_CENSUS_WGSL = /* wgsl */ `
@group(0) @binding(4) var bpp_identity: texture_2d<u32>;
@group(0) @binding(5) var bpp_seed: texture_2d<f32>;
@group(0) @binding(6) var bpp_response: texture_2d<f32>;
@group(0) @binding(7) var bpp_hdr: texture_2d<f32>;
@group(0) @binding(8) var<storage, read> bpp_receivers: array<u32>;
@group(0) @binding(9) var<storage, read> bpp_recipes: array<u32>;

// Each even/even lane owns one native quad. No barrier follows an early return.
// Upper requires the SAME full VisibilityKey, so it intentionally excludes
// cross-triangle candidates. It is not a mathematical upper for all future VRS.
fn bpp_quad_census(pixel: vec2u, lane: u32) {
  if ((pixel.x & 1u) != 0u || (pixel.y & 1u) != 0u) { return; }
  let size = textureDimensions(visibility);
  if (any(pixel >= size)) { return; }
  let lanes = array<u32, 4>(lane, lane + 1u, lane + 8u, lane + 9u);
  var visible = 0u;
  for (var i = 0u; i < 4u; i++) {
    if (bins[lanes[i]] != 0xffffffffu) { visible++; }
  }
  if (visible == 0u) { return; }
  if (visible != 4u || any(pixel + vec2u(1u) >= size)) {
    atomicAdd(&stats[${word("bppPartialQuads")}], 1u);
    return;
  }
  atomicAdd(&stats[${word("bppValidQuads")}], 1u);
  let identity = textureLoad(bpp_identity, vec2i(pixel), 0);
  var same = identity.x != 0u && identity.x != 0xffffffffu;
  for (var i = 0u; i < 4u; i++) {
    let p = pixel + vec2u(i & 1u, i >> 1u);
    same = same && all(keys[lanes[i]] == keys[lane]) && bins[lanes[i]] == bins[lane] &&
      all(textureLoad(bpp_identity, vec2i(p), 0) == identity);
  }
  if (!same) {
    atomicAdd(&stats[${word("bppIdentityBoundaryQuads")}], 1u);
    return;
  }
  atomicAdd(&stats[${word("bppGeometryUpperQuads")}], 1u);
  atomicAdd(&stats[${upperStart}u + bins[lane]], 1u);
  var masked = false;
  var moving = false;
  var low_depth = 3.402823466e38;
  var high_depth = 0.0;
  for (var i = 0u; i < 4u; i++) {
    let p = pixel + vec2u(i & 1u, i >> 1u);
    let response = textureLoad(bpp_response, vec2i(p), 0);
    let seed = textureLoad(bpp_seed, vec2i(p), 0);
    masked = masked || response.z > 0.25;
    moving = moving || response.y < 0.5 || any(abs(seed.xy * vec2f(size)) > vec2f(1.0));
    low_depth = min(low_depth, seed.w);
    high_depth = max(high_depth, seed.w);
  }
  if (masked) {
    atomicAdd(&stats[${word("bppMaskQuads")}], 1u); return;
  }
  let decoded = eengine_visibility_key_decode(keys[lane]);
  let material = instances[decoded.instance_slot].source.material_handle;
  if (material >= arrayLength(&bpp_recipes) || bpp_recipes[material] != 0u) {
    atomicAdd(&stats[${word("bppDynamicQuads")}], 1u); return;
  }
  if (moving || low_depth <= 0.0 || high_depth - low_depth > low_depth * 0.01) {
    atomicAdd(&stats[${word("bppMotionQuads")}], 1u); return;
  }
  let pixels = size.x * size.y;
  if (arrayLength(&bpp_receivers) < pixels * 7u) {
    atomicAdd(&stats[${word("bppReceiverUnknownQuads")}], 1u); return;
  }
  let first_pixel = pixel.y * size.x + pixel.x;
  let lobes = select(1u, 2u, arrayLength(&bpp_receivers) >= pixels * 9u);
  let first = pixels + (max(bpp_receivers[first_pixel], 1u) - 1u) * (4u + 2u * lobes);
  let n0 = vec4f(unpack2x16float(bpp_receivers[first]), unpack2x16float(bpp_receivers[first + 1u]));
  var compatible = n0.w >= 0.25 && dot(n0.xyz, n0.xyz) > 0.5;
  var low_luma = 3.402823466e38;
  var high_luma = 0.0;
  // Inspect BOTH lobes when present. Alpha here is GGX alpha, not perceptual roughness.
  let flag_base = (lobes + 1u) * 2u;
  for (var i = 0u; i < 4u; i++) {
    let p = pixel + vec2u(i & 1u, i >> 1u);
    let at = pixels + (max(bpp_receivers[p.y * size.x + p.x], 1u) - 1u) * (4u + 2u * lobes);
    let flags = u32(unpack2x16float(bpp_receivers[flag_base + at + 1u]).y);
    let n = vec4f(unpack2x16float(bpp_receivers[at]), unpack2x16float(bpp_receivers[at + 1u]));
    compatible = compatible && (flags & 1u) != 0u && n.w >= 0.25 &&
      abs(n.w - n0.w) <= 0.05 && dot(n.xyz, n0.xyz) >= 0.98;
    if (lobes == 2u && (flags & 4u) != 0u) {
      let coat = unpack2x16float(bpp_receivers[at + 3u]);
      compatible = compatible && coat.y >= 0.25;
    }
    let rgb = textureLoad(bpp_hdr, vec2i(p), 0).xyz;
    let luma = dot(rgb, vec3f(0.2627, 0.6780, 0.0593));
    low_luma = min(low_luma, luma);
    high_luma = max(high_luma, luma);
  }
  if (!compatible) {
    atomicAdd(&stats[${word("bppNormalRoughnessQuads")}], 1u); return;
  }
  if (high_luma - low_luma > max(0.001, high_luma * 0.1)) {
    atomicAdd(&stats[${word("bppRadianceBoundaryQuads")}], 1u); return;
  }
  atomicAdd(&stats[${word("bppCandidateQuads")}], 1u);
  atomicAdd(&stats[${candidateStart}u + bins[lane]], 1u);
}
`;

export const BPP_CENSUS_PROFILE = Object.freeze({
  version: 1,
  routeCapacity: SURFACE_AUDIT_BIN_CAPACITY,
  minimumGgxAlpha: 0.25,
  maximumAlphaDifference: 0.05,
  minimumNormalDot: 0.98,
  maximumMotionPixels: 1,
  maximumRelativeDepthRange: 0.01,
  maximumRelativeLuminanceRange: 0.1,
  vtSpatialValidity: "unavailable; candidate is not a VT residency proof",
  status: "diagnostic current-image heuristic; M1 must classify before shading"
});
