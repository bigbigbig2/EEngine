import { GPU_INSTANCE_FLAGS as F } from "../../gpu/GpuInstanceAbi.js";

/** Private actual solid dielectric path state. No binding or allocation
 * for ordinary paths. Each stack boundary is the physical world volume
 * identity `(instanceOrdinal, volumeTag, productSlot, geometryGeneration)` in
 * the current lease:
 *   - Certified connected closed 2-manifold shell: bit 31 = 0, volumeTag >= 1
 *     (`volumeBaseId + (componentId - 1)` from MediumBoundsOwner certificates),
 *     decoupled from surface material slot so multi-material shells enter and
 *     exit cleanly while disjoint shells in one instance stay distinct.
 *   - Topologically invalid / open / non-manifold / non-solid proxy: resolves
 *     to `vec4u(0u)` and fails closed (`event.valid = false` -> pending).
 *   - Uncertified complex fallback: bit 31 = 1 (`0x80000000 | materialSlot`),
 *     strictly bounded to isolated single-volume `vacuum (depth=0) -> solid
 *     (depth=1) -> vacuum (depth=0)` transitions. Multi-volume nesting,
 *     multi-material shell exits, and interior camera spawns on uncertified
 *     identities are explicitly rejected (`valid = false` -> pending). */
export const GI_SECONDARY_MEDIUM_DEPTH = 4;
export const GI_SECONDARY_MEDIUM_BYTES = 16 + 32 * GI_SECONDARY_MEDIUM_DEPTH;
export const GI_MEDIUM_IDENTITY_VERSION = 3;
export const GI_MEDIUM_UNCERTIFIED_VOLUME_BIT = 0x80000000;
export const GI_MEDIUM_CERT_HEADER_VEC4S = 4;
export const GI_MEDIUM_CERT_FLAG_ALL_CONVEX = 1;
export const GI_MEDIUM_CERT_FLAG_HAS_COMPONENT_TABLE = 2;
export const GI_MEDIUM_CERT_FLAG_INVALID_TOPOLOGY = 4;
export const GI_MEDIUM_CERT_FLAG_PENDING_TOPOLOGY = 8;
export const GI_MEDIUM_NEST_TABLE_MAGIC = 0x4e455354;

const DISALLOWED_SOLID_INSTANCE_FLAGS =
  (F.AlphaTested |
    F.WindAnimated |
    F.GeometryPending |
    F.HasImpostor |
    F.ImpostorProxyFollower |
    F.ForceImpostor) >>>
  0;

export const GI_SECONDARY_MEDIUM_WGSL = /* wgsl */ `
const GI_MEDIUM_MAX_DEPTH: u32 = ${GI_SECONDARY_MEDIUM_DEPTH}u;
const GI_MEDIUM_UNCERTIFIED_VOLUME_BIT: u32 = ${GI_MEDIUM_UNCERTIFIED_VOLUME_BIT}u;
const GI_MEDIUM_CERT_HEADER_VEC4S: u32 = ${GI_MEDIUM_CERT_HEADER_VEC4S}u;
const GI_MEDIUM_CERT_FLAG_ALL_CONVEX: u32 = ${GI_MEDIUM_CERT_FLAG_ALL_CONVEX}u;
const GI_MEDIUM_CERT_FLAG_HAS_COMPONENT_TABLE: u32 = ${GI_MEDIUM_CERT_FLAG_HAS_COMPONENT_TABLE}u;
const GI_MEDIUM_CERT_FLAG_INVALID_TOPOLOGY: u32 = ${GI_MEDIUM_CERT_FLAG_INVALID_TOPOLOGY}u;
const GI_MEDIUM_CERT_FLAG_PENDING_TOPOLOGY: u32 = ${GI_MEDIUM_CERT_FLAG_PENDING_TOPOLOGY}u;
const GI_MEDIUM_NEST_TABLE_MAGIC: u32 = ${GI_MEDIUM_NEST_TABLE_MAGIC}u;
const GI_MEDIUM_DISALLOWED_INSTANCE_FLAGS: u32 = ${DISALLOWED_SOLID_INSTANCE_FLAGS}u;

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
  volumeTag: u32,
  product: u32,
  generation: u32
) -> vec4u {
  return vec4u(ordinal, volumeTag, product, generation);
}

fn gi_medium_uncertified_volume_tag(materialSlot: u32) -> u32 {
  return GI_MEDIUM_UNCERTIFIED_VOLUME_BIT | (materialSlot & 0x7fffffffu);
}

fn gi_medium_is_uncertified_tag(volumeTag: u32) -> bool {
  return volumeTag != 0u && (volumeTag & GI_MEDIUM_UNCERTIFIED_VOLUME_BIT) != 0u;
}

fn gi_medium_has_uncertified_entry(m: GiPathMedium) -> bool {
  let depth = min(m.header.x, GI_MEDIUM_MAX_DEPTH);
  for (var i = 0u; i < depth; i++) {
    if (gi_medium_is_uncertified_tag(m.boundaries[i].identity.y)) {
      return true;
    }
  }
  return false;
}

fn gi_medium_cert_component(
  boundsPtr: ptr<storage, array<vec4f>, read>,
  compBase: u32,
  compWords: u32,
  srcPrim: u32
) -> u32 {
  let vecIndex = srcPrim >> 4u;
  if (vecIndex >= compWords || compBase + vecIndex >= arrayLength(boundsPtr)) {
    return 0u;
  }
  let packed = bitcast<vec4u>((*boundsPtr)[compBase + vecIndex]);
  let word = packed[(srcPrim >> 2u) & 3u];
  return (word >> ((srcPrim & 3u) * 8u)) & 0xffu;
}

// Resolves a hit's physical volume identity from published certified solid
// shells when available. Proven open/non-manifold/invalid topology or
// non-solid dynamic/cutout/proxy instances return vec4u(0u) (rejected).
// Uncertified isolated static solids receive bit 31 = 1 and are restricted by
// gi_medium_valid / gi_medium_interface to depth <= 1 non-nested transitions.
// The current AABB row owns its actual certified shell address. Its two
// previously-unused padding words replace per-hit walks over variable records.
// Older isolated control publications may still use the original unindexed
// representation; no current production owner emits that form.
fn gi_medium_cert_for_hit(hit:GiSceneHit,boundsPtr:ptr<storage,array<vec4f>,read>,lease:u32)->vec2u{
 let total=arrayLength(boundsPtr);if total==0u{return vec2u(0u);}
 let h=bitcast<vec4u>((*boundsPtr)[0]);
 if h.y!=1u||h.z!=lease||h.w==0u||h.x>(total-1u)/2u{return vec2u(0u);}
 let first=1u+h.x*2u;
 let indexed=h.x>0u&&(bitcast<u32>((*boundsPtr)[1].w)&0x80000000u)!=0u;
 if indexed{
   if hit.identity.y>=0x7fffffffu{return vec2u(0u);}
   let key=hit.identity.y|0x80000000u;
   for(var b=0u;b<h.x;b++){
     if bitcast<u32>((*boundsPtr)[1u+2u*b].w)!=key{continue;}
     let at=bitcast<u32>((*boundsPtr)[2u+2u*b].w);
     if at==0u{return vec2u(0u);}
     if at<first||at>total||total-at<GI_MEDIUM_CERT_HEADER_VEC4S{return vec2u(0xffffffffu,0u);}
     let id=bitcast<vec4u>((*boundsPtr)[at]);let desc=bitcast<vec4u>((*boundsPtr)[at+1u]);
     if id.x==hit.identity.y&&id.z==hit.geometry.x&&id.w==hit.geometry.y&&desc.w==b{return vec2u(at,b+1u);}
     return vec2u(0xffffffffu,0u);
   }
   return vec2u(0u);
 }
 var at=first;
 for(var j=0u;j<h.w;j++){
   if at>total||total-at<GI_MEDIUM_CERT_HEADER_VEC4S{return vec2u(0u);}
   let id=bitcast<vec4u>((*boundsPtr)[at]);let desc=bitcast<vec4u>((*boundsPtr)[at+1u]);let v=bitcast<vec4u>((*boundsPtr)[at+3u]);
   let body=desc.y+v.w;if body>total-at-GI_MEDIUM_CERT_HEADER_VEC4S{return vec2u(0u);}
   if id.x==hit.identity.y&&id.z==hit.geometry.x&&id.w==hit.geometry.y{return vec2u(at,desc.w+1u);}
   at+=GI_MEDIUM_CERT_HEADER_VEC4S+body;
 }
 return vec2u(0u);
}
fn gi_medium_resolve_identity(hit:GiSceneHit,boundsPtr:ptr<storage,array<vec4f>,read>,lease:u32)->vec4u{
 if (hit.identity.w&GI_MEDIUM_DISALLOWED_INSTANCE_FLAGS)!=0u{return vec4u(0u);}
 let at=gi_medium_cert_for_hit(hit,boundsPtr,lease).x;
 if at==0xffffffffu{return vec4u(0u);}
 if at!=0u{
   let desc=bitcast<vec4u>((*boundsPtr)[at+1u]);let v=bitcast<vec4u>((*boundsPtr)[at+3u]);
   if (v.z&(GI_MEDIUM_CERT_FLAG_INVALID_TOPOLOGY|GI_MEDIUM_CERT_FLAG_PENDING_TOPOLOGY))!=0u||v.x==0u||(v.x&GI_MEDIUM_UNCERTIFIED_VOLUME_BIT)!=0u||v.y==0u{return vec4u(0u);}
   let total=arrayLength(boundsPtr);let body=desc.y+v.w;if body>total-at-GI_MEDIUM_CERT_HEADER_VEC4S{return vec4u(0u);}
   if v.y==1u{return gi_medium_volume_identity(hit.identity.y,v.x,hit.geometry.x,hit.geometry.y);}
   if (v.z&GI_MEDIUM_CERT_FLAG_HAS_COMPONENT_TABLE)!=0u&&hit.geometry.z<desc.z{
     let comp=gi_medium_cert_component(boundsPtr,at+GI_MEDIUM_CERT_HEADER_VEC4S+desc.y,v.w,hit.geometry.z);
     if comp>=1u&&comp<=v.y{return gi_medium_volume_identity(hit.identity.y,v.x+comp-1u,hit.geometry.x,hit.geometry.y);}
   }
   return vec4u(0u);
 }
 return gi_medium_volume_identity(hit.identity.y,gi_medium_uncertified_volume_tag(hit.identity.z),hit.geometry.x,hit.geometry.y);
}
// Exact support exclusion for strict straight NEE, not an approximation to
// refracted lighting. A ray on the inside of a certified closed shell cannot
// reach an exterior emitter without crossing that same shell. The actual
// reflected/transmitted continuation remains the owner of those paths.
fn gi_medium_shell_exterior(hit:GiSceneHit,volume:vec4u,endpoint:vec3f,infinite:bool,boundsPtr:ptr<storage,array<vec4f>,read>,lease:u32)->bool{
 if volume.y==0u||gi_medium_is_uncertified_tag(volume.y){return false;}
 let cert=gi_medium_cert_for_hit(hit,boundsPtr,lease);if cert.x==0u||cert.x==0xffffffffu||cert.y==0u{return false;}
 let h=bitcast<vec4u>((*boundsPtr)[0]);if cert.y>h.x{return false;}
 if infinite{return true;}
 let b=1u+2u*(cert.y-1u);let lo=(*boundsPtr)[b].xyz;let hi=(*boundsPtr)[b+1u].xyz;
 return any(endpoint<lo)||any(endpoint>hi);
}

fn gi_medium_valid(m: GiPathMedium, lease: u32) -> bool {
  if (m.header.z != 1u || m.header.x > GI_MEDIUM_MAX_DEPTH || (m.header.x > 0u && m.header.y != lease)) {
    return false;
  }
  let etaScale = bitcast<f32>(m.header.w);
  if (!(etaScale > 0.0 && etaScale <= 3.402823466e38)) {
    return false;
  }
  var hasUncertified = false;
  for (var i = 0u; i < m.header.x; i++) {
    if (m.boundaries[i].identity.y == 0u) {
      return false;
    }
    if (gi_medium_is_uncertified_tag(m.boundaries[i].identity.y)) {
      hasUncertified = true;
    }
    let q = m.boundaries[i].optics;
    if (!fgi_rgb_valid(q.rgb) || !(q.w >= 1.0 && q.w < 100.0)) {
      return false;
    }
  }
  if (hasUncertified && m.header.x > 1u) {
    return false;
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
  if (depth == 0u || depth > GI_MEDIUM_MAX_DEPTH || targetId.y == 0u) {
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
  thin: bool,
  volumeIdentity: vec4u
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
  if (volumeIdentity.y == 0u) {
    return GiMediumInterface(etaI, etaI, false, false, false);
  }
  let depth = m.header.x;
  let hitUncertified = gi_medium_is_uncertified_tag(volumeIdentity.y);
  let stackHasUncertified = gi_medium_has_uncertified_entry(m);
  if (entering) {
    if (depth >= GI_MEDIUM_MAX_DEPTH) {
      return GiMediumInterface(etaI, etaI, true, false, false);
    }
    // Uncertified complex medium boundaries cannot participate in nested or
    // overlapping multi-volume stacks: neither entering while depth > 0 nor
    // hosting an inner volume while an uncertified boundary is active.
    if ((hitUncertified && depth > 0u) || stackHasUncertified) {
      return GiMediumInterface(etaI, etaI, true, false, false);
    }
    return GiMediumInterface(etaI, eta, true, false, true);
  }
  if ((hitUncertified || stackHasUncertified) && depth != 1u) {
    return GiMediumInterface(etaI, etaI, false, false, false);
  }
  // Without a true actual pair, a back face is not evidence of camera-inside
  // or slab thickness. An explicitly authenticated volume stack entry is required.
  let matchIndex = gi_medium_find_entry(m, volumeIdentity, eta);
  if (matchIndex < 0) {
    return GiMediumInterface(etaI, etaI, false, false, false);
  }
  let idx = u32(matchIndex);
  if (idx < depth - 1u) {
    // Coincident or nested outer-volume exit while still inside an active inner
    // certified volume: surrounding medium remains the active top boundary.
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
  lease: u32,
  volumeIdentity: vec4u
) -> bool {
  if (!event.valid) {
    return false;
  }
  if (!changesMedium || event.thin) {
    return true;
  }
  if (volumeIdentity.y == 0u) {
    return false;
  }
  var m = *inoutState;
  if (!gi_medium_valid(m, lease)) {
    return false;
  }
  let depth = m.header.x;
  let hitUncertified = gi_medium_is_uncertified_tag(volumeIdentity.y);
  let stackHasUncertified = gi_medium_has_uncertified_entry(m);
  if (event.entering) {
    if (depth >= GI_MEDIUM_MAX_DEPTH || (hitUncertified && depth > 0u) || stackHasUncertified) {
      return false;
    }
    m.boundaries[depth] = GiMediumBoundary(volumeIdentity, vec4f(tail.specular.rgb, event.etaT));
    m.header.x = depth + 1u;
    m.header.y = lease;
  } else {
    if ((hitUncertified || stackHasUncertified) && depth != 1u) {
      return false;
    }
    let matchIndex = gi_medium_find_entry(m, volumeIdentity, tail.specular.w);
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
