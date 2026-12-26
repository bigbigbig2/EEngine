/** Private actual solid dielectric path state. No binding or allocation
 * for ordinary paths. Each stack boundary is the physical world volume
 * identity `(instanceOrdinal, volumeId, productSlot, geometryGeneration)` in
 * the current lease, decoupled from surface material slot so multi-material
 * closed solids with consistent bulk optics enter and exit cleanly. */
export const GI_SECONDARY_MEDIUM_DEPTH = 4;
export const GI_SECONDARY_MEDIUM_BYTES = 16 + 32 * GI_SECONDARY_MEDIUM_DEPTH;
export const GI_MEDIUM_IDENTITY_VERSION = 2;
export const GI_MEDIUM_DEFAULT_VOLUME_ID = 0;

export const GI_SECONDARY_MEDIUM_WGSL = /* wgsl */ `
const GI_MEDIUM_MAX_DEPTH: u32 = ${GI_SECONDARY_MEDIUM_DEPTH}u;
const GI_MEDIUM_DEFAULT_VOLUME_ID: u32 = ${GI_MEDIUM_DEFAULT_VOLUME_ID}u;

struct GiMediumBoundary {
  identity: vec4u,
  optics: vec4f,
}

struct GiPathMedium {
  header: vec4u,
  boundaries: array<GiMediumBoundary, ${GI_SECONDARY_MEDIUM_DEPTH}>,
}

struct GiMediumInterface {
  etaI: f32,
  etaT: f32,
  entering: bool,
  thin: bool,
  valid: bool,
}

fn gi_medium_vacuum(lease: u32) -> GiPathMedium {
  var m: GiPathMedium;
  m.header = vec4u(0u, lease, 1u, bitcast<u32>(1.0));
  return m;
}

fn gi_medium_volume_identity(
  ordinal: u32,
  volumeId: u32,
  product: u32,
  generation: u32
) -> vec4u {
  return vec4u(ordinal, volumeId, product, generation);
}

fn gi_medium_identity(hit: GiSceneHit) -> vec4u {
  return gi_medium_volume_identity(
    hit.identity.y,
    GI_MEDIUM_DEFAULT_VOLUME_ID,
    hit.geometry.x,
    hit.geometry.y
  );
}

fn gi_medium_valid(m: GiPathMedium, lease: u32) -> bool {
  if (m.header.z != 1u || m.header.x > GI_MEDIUM_MAX_DEPTH || (m.header.x > 0u && m.header.y != lease)) {
    return false;
  }
  let etaScale = bitcast<f32>(m.header.w);
  if (!(etaScale > 0.0 && etaScale <= 3.402823466e38)) {
    return false;
  }
  for (var i = 0u; i < m.header.x; i++) {
    let q = m.boundaries[i].optics;
    if (!fgi_rgb_valid(q.rgb) || !(q.w >= 1.0 && q.w < 100.0)) {
      return false;
    }
  }
  return true;
}

fn gi_medium_eta(m: GiPathMedium) -> f32 {
  if (m.header.x == 0u || m.header.x > GI_MEDIUM_MAX_DEPTH) {
    return 1.0;
  }
  return m.boundaries[m.header.x - 1u].optics.w;
}

fn gi_medium_find_entry(m: GiPathMedium, targetId: vec4u, eta: f32) -> i32 {
  let depth = m.header.x;
  if (depth == 0u || depth > GI_MEDIUM_MAX_DEPTH) {
    return -1;
  }
  for (var step = 0u; step < depth; step++) {
    let idx = depth - 1u - step;
    if (
      all(m.boundaries[idx].identity == targetId) &&
      abs(m.boundaries[idx].optics.w - eta) <= 1.0e-5 * eta
    ) {
      return i32(idx);
    }
  }
  return -1;
}

fn gi_medium_beer(m: GiPathMedium, distance: f32, lease: u32) -> vec4f {
  if (!gi_medium_valid(m, lease) || !(distance >= 0.0 && distance < 1.0e20)) {
    return vec4f(0.0);
  }
  if (m.header.x == 0u) {
    return vec4f(1.0);
  }
  let sigma = m.boundaries[m.header.x - 1u].optics.rgb;
  // Multiplication may overflow positive optical depth, which has a known
  // zero exponential. No arbitrary optical-depth or thickness floor.
  let tr = exp(-sigma * distance);
  return vec4f(tr, 1.0);
}

fn gi_medium_interface(
  m: GiPathMedium,
  hit: GiSceneHit,
  tail: GiSecondaryMaterial,
  lease: u32,
  thin: bool
) -> GiMediumInterface {
  let etaI = gi_medium_eta(m);
  let eta = tail.specular.w;
  if (
    !gi_medium_valid(m, lease) ||
    hit.identity.x != 1u ||
    hit.attributes.geometric.w == 0.0 ||
    !(eta >= 1.0 && eta < 100.0) ||
    !fgi_rgb_valid(tail.specular.rgb)
  ) {
    return GiMediumInterface(etaI, etaI, false, thin, false);
  }
  let entering = hit.surface.w != 0.0;
  if (thin) {
    return GiMediumInterface(etaI, eta, entering, true, true);
  }
  let depth = m.header.x;
  if (entering) {
    if (depth >= GI_MEDIUM_MAX_DEPTH) {
      return GiMediumInterface(etaI, etaI, true, false, false);
    }
    return GiMediumInterface(etaI, eta, true, false, true);
  }
  // Without a true actual pair, a back face is not evidence of camera-inside
  // or slab thickness. An explicitly authenticated volume stack entry is required.
  let matchIndex = gi_medium_find_entry(m, gi_medium_identity(hit), eta);
  if (matchIndex < 0) {
    return GiMediumInterface(etaI, etaI, false, false, false);
  }
  let idx = u32(matchIndex);
  if (idx < depth - 1u) {
    // Coincident or nested outer-volume exit while still inside an active inner
    // volume: surrounding medium remains the active top boundary (index-matched).
    return GiMediumInterface(etaI, etaI, false, false, true);
  }
  var etaT = 1.0;
  if (depth > 1u) {
    etaT = m.boundaries[depth - 2u].optics.w;
  }
  return GiMediumInterface(etaI, etaT, false, false, true);
}

fn gi_medium_transition(
  inoutState: ptr<function, GiPathMedium>,
  hit: GiSceneHit,
  tail: GiSecondaryMaterial,
  event: GiMediumInterface,
  changesMedium: bool,
  lease: u32
) -> bool {
  if (!event.valid) {
    return false;
  }
  if (!changesMedium || event.thin) {
    return true;
  }
  var m = *inoutState;
  if (!gi_medium_valid(m, lease)) {
    return false;
  }
  let depth = m.header.x;
  let targetId = gi_medium_identity(hit);
  if (event.entering) {
    if (depth >= GI_MEDIUM_MAX_DEPTH) {
      return false;
    }
    m.boundaries[depth] = GiMediumBoundary(targetId, vec4f(tail.specular.rgb, event.etaT));
    m.header.x = depth + 1u;
    m.header.y = lease;
  } else {
    let matchIndex = gi_medium_find_entry(m, targetId, tail.specular.w);
    if (matchIndex < 0) {
      return false;
    }
    let idx = u32(matchIndex);
    for (var k = idx; k + 1u < depth; k++) {
      m.boundaries[k] = m.boundaries[k + 1u];
    }
    var zero: GiMediumBoundary;
    m.boundaries[depth - 1u] = zero;
    m.header.x = depth - 1u;
  }
  // Roulette importance bookkeeping only. Physical radiance throughput uses
  // the actual BSDF radiance eta factor; do not multiply this scale into Lo.
  let ratio = event.etaT / event.etaI;
  let importance = bitcast<f32>(m.header.w) * ratio * ratio;
  if (!(importance > 0.0 && importance <= 3.402823466e38)) {
    return false;
  }
  m.header.w = bitcast<u32>(importance);
  *inoutState = m;
  return true;
}
`;

