import { GI_SCENE_RAY_WGSL } from "./gi_scene_query.js";
import { GI_PROBE_TRANSPORT_WGSL } from "./gi_probe_transport.js";
import { GI_VIEW_WINNER_READER_WGSL, GI_VIEW_RECEIVER_WORKGROUP } from "./gi_view_receiver.js";
import { GI_WORLD_FIELD_SETTINGS_WGSL, GI_WORLD_PROBES } from "./gi_world_field.js";
import { GI_CLEARANCE_LOOKUP_WGSL, GI_PROBE_CLEARANCE_OCTANTS } from "./gi_clearance.js";

export const GI_VIEW_QUERY_LIMIT = 4096;
/** Corner Chebyshev visibility spread above which a gathered tile is high-risk (B1 revision §2). */
export const GI_VIEW_RISK_SPREAD = "0.5";
export const GI_VIEW_PLACEMENT_SIDE = 64;
export const GI_VIEW_PLACEMENT_COUNT = GI_VIEW_PLACEMENT_SIDE ** 2;
export const GI_VIEW_REJECTION = {
  noWinner: 0,
  outsideField: 1,
  unknownTransport: 2,
  wrongSide: 3,
  needsLink: 4,
  linkBlocked: 5,
  linkUnknown: 6,
  noPublication: 7,
} as const;

/**
 * View link segment and verdict (needs GI_SCENE_RAY_WGSL). The segment runs from a probe to
 * the receiver endpoint lifted by the receiver offset; rules.y = 4 is the any-opaque walk,
 * which returns the first opaque hit in traversal order, not the nearest.
 * Verdict: 0 clear, 1 blocked, 2 unknown.
 */
export const GI_VIEW_LINK_WGSL = /* wgsl */ `
fn gi_view_link_ray(probe: vec3f, endpoint: vec3f, offset: f32, distanceSteps: u32) -> GiSceneRay {
  let delta = endpoint - probe;
  let distance = length(delta);
  // The endpoint tolerance band [distance - 2 offset, distance] holds the receiver's own
  // surface. It is cut off the segment instead of filtered after the walk: the any-opaque
  // walk returns the first hit in traversal order, so a band hit found first would hide a
  // nearer blocker. Every hit left on the shortened segment is a real blocker.
  let far = max(distance - 2.0 * offset, 0.0);
  return GiSceneRay(vec4f(probe, 0.0), vec4f(delta / distance, far),
    vec4u(distanceSteps, 4u, bitcast<u32>(0.0001), 0u));
}

fn gi_view_link_status(hit: GiSceneHit) -> u32 {
  return hit.identity.x;
}
`;

/** Packed View gather level diagnostic (r32uint): bits 0-7 the finest level containing the
 * receiver, bits 8-15 the level the verdict was reached on; GI_WORLD_LEVELS means none. */
export const GI_VIEW_LEVEL_SHIFT = 8;

/**
 * Per-level View gather with coverage fallback (B1 "degrade by available coverage").
 * Needs GI_WORLD_FIELD_SETTINGS_WGSL, GI_PROBE_TRANSPORT_WGSL, GI_CLEARANCE_LOOKUP_WGSL and
 * module-scope field, probes, placement, clearance and moments declared by the consumer.
 */
export const GI_VIEW_LEVEL_GATHER_WGSL = /* wgsl */ `
struct GiViewLevelGather {
  radiance: vec3f,
  // Support share actually gathered (NativeSurface blends D with IBL by it).
  confidence: f32,
  // Nearest gathered probe bin index, 0xffffffff when nothing was gathered.
  found: u32,
  reason: u32,
  // Level the verdict was reached on, GI_FIELD_LEVELS when no level had a supported corner.
  level: u32,
  // Corner Chebyshev visibility spread (max - min) of the gathered corners.
  spread: f32,
}

fn gi_view_bin(normal: vec3f) -> u32 {
  let coord = vec2u(clamp((gi_probe_encode(normal) * 0.5 + 0.5) * f32(GI_FIELD_SIDE), vec2f(0.0), vec2f(f32(GI_FIELD_SIDE) - 0.001)));
  return coord.y * GI_FIELD_SIDE + coord.x;
}

fn gi_view_value(probe: u32, direction: vec3f) -> vec4f {
  let p = clamp((gi_probe_encode(direction) * 0.5 + 0.5) * f32(GI_FIELD_SIDE) - 0.5, vec2f(0.0), vec2f(f32(GI_FIELD_SIDE - 1u)));
  let a = min(vec2u(floor(p)), vec2u(GI_FIELD_SIDE - 2u));
  let f = p - vec2f(a);
  let base = probe * GI_FIELD_BINS;
  let v00 = probes[base + a.y * GI_FIELD_SIDE + a.x];
  let v10 = probes[base + a.y * GI_FIELD_SIDE + a.x + 1u];
  let v01 = probes[base + (a.y + 1u) * GI_FIELD_SIDE + a.x];
  let v11 = probes[base + (a.y + 1u) * GI_FIELD_SIDE + a.x + 1u];
  return mix(mix(v00, v10, f.x), mix(v01, v11, f.x), f.y);
}

fn gi_view_cell(point: vec3f, level: u32) -> vec3u {
  let grid = gi_level_grid(point, level, field.lattice);
  return vec3u(clamp(floor(grid), vec3f(0.0), vec3f(f32(GI_FIELD_GRID - 2u))));
}

fn gi_view_level_contains(point: vec3f, level: u32) -> bool {
  let grid = gi_level_grid(point, level, field.lattice);
  return all(grid >= vec3f(0.0)) && all(grid <= vec3f(f32(GI_FIELD_GRID - 1u)));
}

// Whether any of the 8 corners of the point's cell on this level carries support in this bin.
fn gi_view_level_supported(point: vec3f, level: u32, bin: u32) -> bool {
  let cell = gi_view_cell(point, level);
  for (var corner = 0u; corner < 8u; corner++) {
    let coord = cell + (vec3u(corner, corner >> 1u, corner >> 2u) & vec3u(1u));
    if probes[gi_probe_index(level, coord) * GI_FIELD_BINS + bin].w >= GI_FIELD_MIN_SUPPORT {
      return true;
    }
  }
  return false;
}

// Coverage fallback: the first level, from the finest one containing the point, with any
// supported corner in this bin. A level with support is final even when its corners are
// rejected (wrong side, occluded): coarser levels never override finer visibility evidence.
fn gi_view_decision_level(point: vec3f, finest: u32, bin: u32) -> u32 {
  for (var level = finest; level < GI_FIELD_LEVELS; level++) {
    if gi_view_level_contains(point, level) && gi_view_level_supported(point, level, bin) {
      return level;
    }
  }
  return GI_FIELD_LEVELS;
}

// Weighted gather on one level: every proven same-side corner contributes by trilinear weight
// times its bin's accumulated support. Visibility uses that level's own probes, clearance and
// distance moments, with bias and variance floor scaled by that level's spacing.
fn gi_view_gather_level(point: vec3f, normal: vec3f, endpoint: vec3f, level: u32, bin: u32) -> GiViewLevelGather {
  var result = GiViewLevelGather(vec3f(0.0), 0.0, 0xffffffffu, ${GI_VIEW_REJECTION.unknownTransport}u, level, 0.0);
  let spacing = gi_level_spacing(level, field.lattice);
  let cell = gi_view_cell(point, level);
  let grid = gi_level_grid(point, level, field.lattice);
  let fraction = clamp(grid - vec3f(cell), vec3f(0.0), vec3f(1.0));
  var best = 1.0e20;
  var weightSum = 0.0;
  var confidence = 0.0;
  var minVisible = 1.0;
  var maxVisible = 0.0;
  for (var corner = 0u; corner < 8u; corner++) {
    let offset = vec3u(corner, corner >> 1u, corner >> 2u) & vec3u(1u);
    let probe = gi_probe_index(level, cell + offset);
    let index = probe * GI_FIELD_BINS + bin;
    let support = min(probes[index].w, 1.0);
    if probes[index].w < GI_FIELD_MIN_SUPPORT {
      continue;
    }
    let delta = endpoint - gi_probe_origin(probe, field.lattice, placement[probe]);
    let distance = dot(delta, delta);
    if dot(delta, normal) >= 0.0 || distance <= 0.00000001 {
      result.reason = max(result.reason, ${GI_VIEW_REJECTION.wrongSide}u);
      continue;
    }
    result.reason = ${GI_VIEW_REJECTION.needsLink}u;
    let region = clearance[probe * ${GI_PROBE_CLEARANCE_OCTANTS}u + gi_clearance_octant(delta)];
    // Probabilistic visibility (DDGI Chebyshev, no floor): a certified empty region is full
    // visibility; otherwise the probe to receiver distance against its bin's distance moments.
    var visible = 1.0;
    if !gi_clearance_contains(region, delta) {
      // DDGI normal bias (0.25 x level spacing): the moment test uses a point lifted off the
      // receiver, so its own surface and adjacent faces do not self-occlude.
      let biased = delta + normal * (0.25 * spacing);
      let toReceiver = length(biased);
      let moment = moments[probe * GI_FIELD_BINS + gi_view_bin(biased / toReceiver)];
      if moment.z <= 0.0 {
        continue;
      }
      let variance = max(moment.y - moment.x * moment.x, 0.0001 * spacing);
      let excess = toReceiver - moment.x;
      visible = select(1.0, pow(saturate(variance / (variance + excess * excess)), 3.0), excess > 0.0);
    }
    minVisible = min(minVisible, visible);
    maxVisible = max(maxVisible, visible);
    if visible > 0.0 {
      let axes = select(vec3f(1.0) - fraction, fraction, offset == vec3u(1u));
      let trilinear = max(axes.x * axes.y * axes.z, 0.0001);
      let facing = (dot(-delta / sqrt(distance), normal) + 1.0) * 0.5;
      let w = trilinear * visible * visible * facing * facing;
      result.radiance += gi_view_value(probe, normal).rgb * w * support;
      weightSum += w * support;
      confidence += w;
      if distance < best {
        best = distance;
        result.found = index;
      }
    }
  }
  if result.found != 0xffffffffu {
    result.radiance = result.radiance / weightSum;
    result.confidence = saturate(weightSum / max(confidence, 0.0001));
    result.spread = maxVisible - minVisible;
  }
  return result;
}

// Receiver gather with coverage fallback; level = GI_FIELD_LEVELS and reason unknownTransport
// when no level containing the point has a supported corner in this bin.
fn gi_view_gather_receiver(point: vec3f, normal: vec3f, endpoint: vec3f, finest: u32) -> GiViewLevelGather {
  let bin = gi_view_bin(normal);
  let level = gi_view_decision_level(point, finest, bin);
  if level == GI_FIELD_LEVELS {
    return GiViewLevelGather(vec3f(0.0), 0.0, 0xffffffffu, ${GI_VIEW_REJECTION.unknownTransport}u, GI_FIELD_LEVELS, 0.0);
  }
  return gi_view_gather_level(point, normal, endpoint, level, bin);
}
`;

export const GI_VIEW_PLACEMENT_WGSL = /* wgsl */ `
${GI_VIEW_WINNER_READER_WGSL}
${GI_WORLD_FIELD_SETTINGS_WGSL}
const GI_PLACEMENT_SIDE = ${GI_VIEW_PLACEMENT_SIDE}u;
const GI_PLACEMENT_COUNT = ${GI_VIEW_PLACEMENT_COUNT}u;
@group(1) @binding(0) var<uniform> lattice: vec4f;
@group(1) @binding(1) var<storage, read_write> priorities: array<atomic<u32>>;
@group(1) @binding(2) var<storage, read_write> proposals: array<vec4f>;
@group(1) @binding(3) var<storage, read_write> result: array<vec4f>;

@compute @workgroup_size(32)
fn gi_clear_placement(@builtin(global_invocation_id) id: vec3u) {
  if id.x < arrayLength(&priorities) {
    atomicStore(&priorities[id.x], 0xffffffffu);
  }
}

@compute @workgroup_size(32)
fn gi_propose_placement(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= GI_PLACEMENT_COUNT {
    return;
  }
  let extent = (textureDimensions(gi_view_keys) + vec2u(1u)) / 2u;
  let sampleCell = vec2u(id.x % GI_PLACEMENT_SIDE, id.x / GI_PLACEMENT_SIDE);
  let tile = ((sampleCell * 2u + 1u) * extent) / (2u * GI_PLACEMENT_SIDE);
  let receiver = gi_view_tile(tile);
  if receiver.positionDepth.w == 0.0 {
    return;
  }
  let level = gi_field_level(receiver.positionDepth.xyz, lattice);
  if level == GI_FIELD_LEVELS {
    return;
  }
  let spacing = gi_level_spacing(level, lattice);
  let grid = gi_level_grid(receiver.positionDepth.xyz, level, lattice);
  let coord = vec3u(clamp(floor(grid + 0.5), vec3f(0.0), vec3f(f32(GI_FIELD_GRID - 1u))));
  let slot = gi_probe_index(level, coord);
  let anchor = receiver.positionDepth.xyz + receiver.normalPlane.xyz * min(0.2, spacing * 0.125);
  let fromGrid = (anchor - gi_probe_position(slot, lattice)) / spacing;
  let score = u32(min(dot(fromGrid, fromGrid) * 65536.0, 262143.0));
  proposals[id.x] = vec4f(anchor, 1.0);
  atomicMin(&priorities[slot], score * GI_PLACEMENT_COUNT + id.x);
}

@compute @workgroup_size(32)
fn gi_resolve_placement(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= ${GI_WORLD_PROBES}u {
    return;
  }
  let winner = atomicLoad(&priorities[id.x]);
  result[id.x] = vec4f(0.0);
  if winner != 0xffffffffu {
    result[id.x] = proposals[winner % GI_PLACEMENT_COUNT];
  }
}
`;

export const GI_VIEW_GATHER_WGSL = /* wgsl */ `
${GI_SCENE_RAY_WGSL}
${GI_VIEW_LINK_WGSL}
${GI_PROBE_TRANSPORT_WGSL}
${GI_VIEW_WINNER_READER_WGSL}
${GI_WORLD_FIELD_SETTINGS_WGSL}
${GI_CLEARANCE_LOOKUP_WGSL}
@group(1) @binding(0) var<uniform> field: GiFieldSettings;
@group(1) @binding(1) var<storage, read_write> linkedReceiver: array<GiViewReceiver>;
@group(1) @binding(2) var<storage, read> probes: array<vec4f>;
@group(1) @binding(3) var<storage, read_write> links: array<GiSceneRay>;
@group(1) @binding(4) var<storage, read_write> linkedProbe: array<vec2u>;
@group(1) @binding(5) var<storage, read> linkHits: array<GiSceneHit>;
@group(1) @binding(6) var outputDiffuse: texture_storage_2d<rgba16float, write>;
@group(1) @binding(7) var outputVisibility: texture_storage_2d<rgba16float, write>;
@group(1) @binding(8) var outputIdentity: texture_storage_2d<rg32uint, write>;
@group(1) @binding(9) var<uniform> sampling: vec4u;
@group(1) @binding(11) var<storage, read> clearance: array<vec4f>;
@group(1) @binding(12) var proven: texture_2d<u32>;
@group(1) @binding(15) var riskMask: texture_2d<f32>;
@group(1) @binding(13) var<storage, read> placement: array<vec4f>;
@group(1) @binding(14) var<storage, read> moments: array<vec4f>;
// Diagnostics: packed finest / verdict level per tile (GI_VIEW_LEVEL_SHIFT).
@group(1) @binding(10) var outputLevels: texture_storage_2d<r32uint, write>;

${GI_VIEW_LEVEL_GATHER_WGSL}

fn gi_view_store(receiver: GiViewReceiver, index: u32, pixel: vec2u) {
  gi_view_store_weighted(receiver, probes[index].rgb, min(probes[index].w, 1.0), pixel);
}

// visibility.a carries the gathered support share: NativeSurface mixes D with IBL by it, so
// missing support falls back to IBL instead of reading as black.
fn gi_view_store_weighted(receiver: GiViewReceiver, radiance: vec3f, confidence: f32, pixel: vec2u) {
  textureStore(outputDiffuse, pixel, vec4f(radiance, receiver.positionDepth.w));
  textureStore(outputVisibility, pixel, vec4f(1.0, f32(sampling.z != 0u), 0.0, confidence));
  textureStore(outputIdentity, pixel, vec4u(receiver.key, 0u, 0u));
}

fn gi_view_receiver_offset(receiver: GiViewReceiver) -> f32 {
  return clamp(receiver.positionDepth.w * 0.002, 0.0005, 0.02);
}

fn gi_view_reject(pixel: vec2u, reason: u32) {
  textureStore(outputIdentity, pixel, vec4u(0xffffffffu, reason, 0u, 0u));
}

@compute @workgroup_size(32)
fn gi_choose_links(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= arrayLength(&links) { return; }
  let count = sampling.x;
  var absent: GiSceneRay;
  links[id.x] = absent;
  linkedProbe[id.x] = vec2u(0xffffffffu);
  if id.x >= count { return; }
  let tile = (id.x * (count / sampling.w) + sampling.y) % count;
  let extent = textureDimensions(proven);
  let pixel = vec2u(tile % extent.x, tile / extent.x);
  let marked = textureLoad(proven, vec2i(pixel), 0);
  let risky = marked.x != 0xffffffffu && textureLoad(riskMask, vec2i(pixel), 0).b > 0.5;
  if marked.x != 0xffffffffu && !risky { return; }
  let receiver = gi_view_tile(pixel);
  if receiver.positionDepth.w == 0.0 { return; }
  let finest = gi_field_level(receiver.positionDepth.xyz, field.lattice);
  if finest == GI_FIELD_LEVELS { return; }
  let bin = gi_view_bin(receiver.normalPlane.xyz);
  // Same coverage fallback as the gather: a risky tile was published on this level, an
  // unpublished one links to the first level with a supported corner.
  let level = gi_view_decision_level(receiver.positionDepth.xyz, finest, bin);
  if level == GI_FIELD_LEVELS { return; }
  let cell = gi_view_cell(receiver.positionDepth.xyz, level);
  var best = 1.0e20;
  var found = 0xffffffffu;
  // Depth-reconstructed receivers carry ~1e-3 relative error; a 30 µm offset lets the short
  // segment hit the receiver's own surface. Offset and end tolerance scale with view depth.
  let endpoint = receiver.positionDepth.xyz + receiver.normalPlane.xyz * gi_view_receiver_offset(receiver);
  for (var corner = 0u; corner < 8u; corner++) {
    let coord = cell + (vec3u(corner, corner >> 1u, corner >> 2u) & vec3u(1u));
    let probe = gi_probe_index(level, coord);
    if probes[probe * GI_FIELD_BINS + bin].w < GI_FIELD_MIN_SUPPORT { continue; }
    let delta = endpoint - gi_probe_origin(probe, field.lattice, placement[probe]);
    let distance = length(delta);
    if distance > 0.0001 && distance < best && dot(delta, receiver.normalPlane.xyz) < 0.0 {
      found = probe;
      best = distance;
    }
  }
  if found == 0xffffffffu { return; }
  links[id.x] = gi_view_link_ray(gi_probe_origin(found, field.lattice, placement[found]), endpoint,
    gi_view_receiver_offset(receiver), field.sequence.z);
  linkedReceiver[id.x] = receiver;
  // High bit: a risky tile that already holds a probabilistic gather.
  linkedProbe[id.x] = vec2u(tile | select(0u, 0x80000000u, risky), found * GI_FIELD_BINS + bin);
}

@compute @workgroup_size(${GI_VIEW_RECEIVER_WORKGROUP}, ${GI_VIEW_RECEIVER_WORKGROUP})
fn gi_publish_proven_view(@builtin(global_invocation_id) id: vec3u) {
  let extent = textureDimensions(outputDiffuse);
  if any(id.xy >= extent) { return; }
  textureStore(outputDiffuse, id.xy, vec4f(0.0));
  textureStore(outputVisibility, id.xy, vec4f(1.0, 0.0, 0.0, 0.0));
  let noLevel = GI_FIELD_LEVELS | (GI_FIELD_LEVELS << ${GI_VIEW_LEVEL_SHIFT}u);
  textureStore(outputLevels, id.xy, vec4u(noLevel, 0u, 0u, 0u));
  if sampling.w == 0u {
    gi_view_reject(id.xy, ${GI_VIEW_REJECTION.noPublication}u);
    return;
  }
  let receiver = gi_view_tile(id.xy);
  if receiver.positionDepth.w == 0.0 {
    gi_view_reject(id.xy, ${GI_VIEW_REJECTION.noWinner}u);
    return;
  }
  let finest = gi_field_level(receiver.positionDepth.xyz, field.lattice);
  if finest == GI_FIELD_LEVELS {
    gi_view_reject(id.xy, ${GI_VIEW_REJECTION.outsideField}u);
    return;
  }
  let endpoint = receiver.positionDepth.xyz + receiver.normalPlane.xyz * gi_view_receiver_offset(receiver);
  // Coverage fallback: the finest level with a supported corner decides; confidence is the
  // support share gathered on that level, without extra per-level weighting.
  let gathered = gi_view_gather_receiver(receiver.positionDepth.xyz, receiver.normalPlane.xyz, endpoint, finest);
  textureStore(outputLevels, id.xy, vec4u(finest | (gathered.level << ${GI_VIEW_LEVEL_SHIFT}u), 0u, 0u, 0u));
  if gathered.found == 0xffffffffu {
    gi_view_reject(id.xy, gathered.reason);
    return;
  }
  gi_view_store_weighted(receiver, gathered.radiance, gathered.confidence, id.xy);
  // High-risk marking (approved B1 revision §2): corners split on Chebyshev visibility;
  // visibility.b = 1 flags the tile for a budgeted short segment.
  if gathered.spread > ${GI_VIEW_RISK_SPREAD} {
    textureStore(outputVisibility, id.xy, vec4f(1.0, f32(sampling.z != 0u), 1.0, gathered.confidence));
  }
}

@compute @workgroup_size(32)
fn gi_publish_view(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= arrayLength(&linkHits) { return; }
  let link = linkedProbe[id.x];
  if link.x == 0xffffffffu { return; }
  let width = textureDimensions(outputDiffuse).x;
  let risky = (link.x & 0x80000000u) != 0u;
  let tile = link.x & 0x7fffffffu;
  let pixel = vec2u(tile % width, tile / width);
  // The link segment already stops before the receiver's own tolerance band.
  let status = gi_view_link_status(linkHits[id.x]);
  if risky {
    // Risky tile already holds a probabilistic gather: a clear segment confirms it, a
    // proven blocker on its nearest corner rejects it (falls back to IBL), unknown keeps it.
    if status == 1u {
      textureStore(outputDiffuse, pixel, vec4f(0.0));
      textureStore(outputVisibility, pixel, vec4f(1.0, 0.0, 0.0, 0.0));
      gi_view_reject(pixel, ${GI_VIEW_REJECTION.linkBlocked}u);
    }
    return;
  }
  if status == 0u {
    gi_view_store(linkedReceiver[id.x], link.y, pixel);
  } else {
    gi_view_reject(pixel, select(${GI_VIEW_REJECTION.linkUnknown}u, ${GI_VIEW_REJECTION.linkBlocked}u, status == 1u));
  }
}
`;
