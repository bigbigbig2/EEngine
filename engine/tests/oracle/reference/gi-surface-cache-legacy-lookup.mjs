// Historical independent anonymous Surface Cache reflection queries. Isolated from production at 004b38596.
// Exact original function bodies; compose with the existing shared storage/lookup ABI and helpers.
import {GPU_INSTANCE_FLAGS} from "../../../.test-dist/gpu/GpuInstanceAbi.js";
import {GI_SURFACE_CACHE_LOOKUP_WGSL,giSurfaceCacheOwnerWgsl} from "../../../.test-dist/shaders/gi/gi_surface_cache.js";

export const GI_SURFACE_CACHE_LEGACY_QUERY_WGSL=/*wgsl*/`
fn gi_surface_cache_source_matches(slot:u32, identity:vec4u, geometry:vec4u, leaseSerial:u32)->bool {
  let b=gi_surface_cache_source_base(slot);
  if identity.x!=1u||(identity.w&${GPU_INSTANCE_FLAGS.WindAnimated}u)!=0u||leaseSerial==0u||slot>=GI_SURFACE_CACHE_CAPACITY||b+6u>=arrayLength(&gi_surface_cache_geometry){return false;}
  let life=atomicLoad(&gi_surface_cache_life[slot]);
  if ((life>>16u)&3u)!=GI_SURFACE_CACHE_STATE_READY||(life&GI_SURFACE_CACHE_DIRTY_DEBT_BIT)!=0u{return false;}
  return gi_surface_cache_key_is_live(atomicLoad(&gi_surface_cache_keys[slot])) &&
    gi_surface_cache_geometry[b]==leaseSerial &&
    gi_surface_cache_geometry[b+1u]==identity.y &&
    gi_surface_cache_geometry[b+2u]==identity.z &&
    gi_surface_cache_geometry[b+3u]==geometry.x &&
    gi_surface_cache_geometry[b+4u]==geometry.y &&
    gi_surface_cache_geometry[b+5u]==geometry.z &&
    gi_surface_cache_geometry[b+6u]==geometry.w;
}

/** Deterministic ±0.5 cell jitter strictly in the surface tangent plane (zero normal
 * displacement) so planar surfaces break up grid seams without ever pushing a sample
 * across a 10 cm thin wall onto the opposite face (design §3.2). */
fn gi_surface_cache_tangent_jitter(p: vec3f, n: vec3f, s: f32) -> vec3f {
  let nLen = length(n);
  if nLen <= 1e-5 { return p; }
  let nn = n / nLen;
  let up = select(vec3f(0.0, 0.0, 1.0), vec3f(1.0, 0.0, 0.0), abs(nn.z) > 0.999);
  let t = normalize(cross(up, nn));
  let b = cross(nn, t);
  let sub = vec3i(floor(p / max(s * 0.125, 1e-4)));
  let h0 = gi_surface_cache_mix32(bitcast<u32>(sub.x) ^ (bitcast<u32>(sub.y) * 0x9e3779b1u) ^ (bitcast<u32>(sub.z) * 0x85ebca77u));
  let h1 = gi_surface_cache_mix32(h0 ^ 0xc2b2ae3du);
  let jx = (f32(h0 & 0xffffu) * (1.0 / 65535.0) - 0.5) * (s * 0.25);
  let jy = (f32(h1 & 0xffffu) * (1.0 / 65535.0) - 0.5) * (s * 0.25);
  return p + t * jx + b * jy;
}

fn gi_surface_cache_bounce_albedo(material: GiSurfaceCacheMaterialValue) -> vec3f {
  return gi_surface_cache_eval_albedos(material).bounce;
}

fn gi_surface_cache_direct_bounce_albedo(material: GiSurfaceCacheMaterialValue) -> vec3f {
  return gi_surface_cache_eval_albedos(material).directBounce;
}

fn gi_world_radiance_bounce(p: vec3f, n: vec3f, create: u32) -> GiWorldRadianceResult {
  return gi_world_radiance_core(p, n, create, GI_SURFACE_CACHE_QUERIED_BIT);
}

/** Looks up the cell at (p, n), creating it on a miss. Call only with a point on the surface
 * (gi_world_hit_surface for SDF hits). */
fn gi_world_radiance(p: vec3f, n: vec3f) -> GiWorldRadianceResult {
  return gi_world_radiance_ex(p, n, 1u);
}

/** Read-only variant for snap-back retries (R4a): never creates a cell. */
fn gi_world_radiance_lookup(p: vec3f, n: vec3f) -> GiWorldRadianceResult {
  return gi_world_radiance_ex(p, n, 0u);
}

/** Pure read-only lookup with zero atomic writes to life/keys and zero access to indirect w2..w3.
 * Used by event-driven step-burst bounce tracing so w0..w1 reads are 100% race-free against w2..w3 staging. */
fn gi_world_radiance_readonly(p: vec3f, n: vec3f) -> GiWorldRadianceResult {
  var result: GiWorldRadianceResult;
  result.Lo = vec3f(0.0);
  result.ready = false;
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let baseLod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  let baseAxis = gi_surface_cache_axis(n);
  var readySlot = gi_surface_cache_find_ready_readonly_at_lod(p, baseAxis, baseLod);
  if readySlot < 0 && baseLod < 4u {
    readySlot = gi_surface_cache_find_ready_readonly_at_lod(p, baseAxis, baseLod + 1u);
  }
  if readySlot < 0 && baseLod > 0u {
    readySlot = gi_surface_cache_find_ready_readonly_at_lod(p, baseAxis, baseLod - 1u);
  }
  if readySlot < 0 {
    return result;
  }
  let slot = u32(readySlot);
  let geometry = gi_surface_cache_read_geometry(slot);
  result.Lo = gi_surface_cache_eval_slot_radiance(slot, geometry.normal);
  result.ready = true;
  return result;
}

fn gi_surface_cache_compose_pos(nAxis: u32, pn: f32, pu: f32, pv: f32) -> vec3f {
  if nAxis == 0u {
    return vec3f(pn, pu, pv);
  }
  if nAxis == 1u {
    return vec3f(pu, pn, pv);
  }
  return vec3f(pu, pv, pn);
}

fn gi_world_radiance_bilinear(p: vec3f, n: vec3f) -> GiWorldRadianceResult {
  return gi_world_radiance_bilinear_ex(p, n, 1u);
}

fn gi_world_radiance_probe_bilinear_lookup(
  p: vec3f,
  n: vec3f,
  viewDir: vec3f,
  coneRoughness: f32
) -> GiWorldRadianceResult {
  let bil = gi_world_radiance_probe_bilinear_only(p, n, viewDir, coneRoughness);
  if bil.ready {
    return bil;
  }
  return gi_world_radiance_probe_ex(p, n, viewDir, coneRoughness, 0u);
}

/** Directional sun specular lookup for GI screen-probe PrevLitHistory hits
 * (where sample.rgb * viewIndependent already stripped camera specular and kept only diffuse + emission).
 * Early-outs in ~6 scalar ops for shadowed, back-facing, or off-lobe hits; births a SurfaceCache cell
 * only on sunlit specular-aligned hits so glossy dielectrics & clearcoats carry true directional bounce. */
fn gi_world_sun_spec_readonly(
  p: vec3f,
  n: vec3f,
  viewDir: vec3f,
  coneRoughness: f32
) -> vec3f {
  let sunIrr = gi_surface_cache_world.sunIrradiance.xyz;
  if !(max(sunIrr.x, max(sunIrr.y, sunIrr.z)) > 1.0e-4) {
    return vec3f(0.0);
  }
  let nLen2 = dot(n, n);
  if !(nLen2 > 0.5) {
    return vec3f(0.0);
  }
  let hitN = n * inverseSqrt(nLen2);
  if dot(hitN, viewDir) <= 1.0e-3 {
    return vec3f(0.0);
  }
  let sunDir = gi_surface_cache_world.sunDirection.xyz;
  if dot(hitN, sunDir) <= 0.01 {
    return vec3f(0.0);
  }
  let hCheck = sunDir + viewDir;
  let hCheckLen2 = dot(hCheck, hCheck);
  if !(hCheckLen2 > 1.0e-8) || dot(hitN, hCheck * inverseSqrt(hCheckLen2)) < 0.18 {
    return vec3f(0.0);
  }
  let axis = gi_surface_cache_axis(hitN);
  let nAxis = min(axis >> 1u, 2u);
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let lod = u32(floor(clamp(log2(ratio), 0.0, 4.0)));
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let posCell = p / s;
  let posN = select(select(posCell.z, posCell.y, nAxis == 1u), posCell.x, nAxis == 0u);
  let n0 = i32(floor(posN));
  let nAlt = n0 + select(1, -1, (posN - f32(n0)) < 0.5);
  let baseCell = vec3i(floor(posCell));
  var slot = gi_surface_cache_find_ready_readonly_cell(baseCell, axis, lod);
  if slot < 0 {
    let altCell = select(
      select(vec3i(baseCell.x, baseCell.y, nAlt), vec3i(baseCell.x, nAlt, baseCell.z), nAxis == 1u),
      vec3i(nAlt, baseCell.y, baseCell.z),
      nAxis == 0u
    );
    slot = gi_surface_cache_find_ready_readonly_cell(altCell, axis, lod);
  }
  if slot < 0 && lod < 4u {
    slot = gi_surface_cache_find_ready_readonly_at_lod(p, axis, lod + 1u);
  }
  if slot < 0 && lod > 0u {
    slot = gi_surface_cache_find_ready_readonly_at_lod(p, axis, lod - 1u);
  }
  if slot >= 0 {
    let uSlot = u32(slot);
    let lifeWord = atomicLoad(&gi_surface_cache_life[uSlot]);
    if (lifeWord & GI_SURFACE_CACHE_QUERIED_BIT) == 0u {
      atomicOr(&gi_surface_cache_life[uSlot], GI_SURFACE_CACHE_QUERIED_BIT | GI_SURFACE_CACHE_DIRECT_BIT);
    }
    let geom = gi_surface_cache_read_geometry(uSlot);
    if dot(geom.normal, hitN) >= 0.35 && abs(dot(geom.position - p, geom.normal)) <= max(0.55 * s, 0.16) {
      let vis=gi_surface_cache_sun_spec_visibility(hitN,geom,gi_surface_cache_unpack_sun(gi_surface_cache_sun[uSlot]).x);
      if !(vis>1.0e-3){return vec3f(0.0);}
      return gi_surface_cache_eval_sun_spec(gi_surface_cache_read_material(uSlot),hitN,viewDir,coneRoughness,vis);
    }
  } else {
    let born = gi_surface_cache_lookup_or_create(p, hitN, false);
    if born.found && born.created {
      atomicOr(&gi_surface_cache_life[born.slot], GI_SURFACE_CACHE_DIRECT_BIT);
    }
  }
  return vec3f(0.0);
}

/** Looks up a READY cell by integer coordinates and touches QUERIED_BIT only when not yet set this frame
 * (keeps reflection bilinear/cone neighbor cells alive across GI_SURFACE_CACHE_LIFE without redundant atomics). */
fn gi_surface_cache_find_ready_touch_cell(cell: vec3i, axis: u32, lod: u32) -> i32 {
  let seed = gi_surface_cache_seed(cell, axis, lod);
  let checksum = gi_surface_cache_checksum(seed);
  let primary = seed % GI_SC_PRECISE_CAPACITY;
  for (var probe = 0u; probe < 8u; probe++) {
    let slot = GI_SC_ATLAS_SLOTS+(primary + probe) % GI_SC_PRECISE_CAPACITY;
    let existing = atomicLoad(&gi_surface_cache_keys[slot]);
    if existing == GI_SURFACE_CACHE_KEY_EMPTY {
      return -1;
    }
    if existing == checksum && gi_surface_cache_identity_matches(slot, cell, axis, lod) {
      let lifeWord = atomicLoad(&gi_surface_cache_life[slot]);
      let state = (lifeWord >> 16u) & 3u;
      if state == GI_SURFACE_CACHE_STATE_READY {
        if (lifeWord & GI_SURFACE_CACHE_QUERIED_BIT) == 0u {
          atomicOr(&gi_surface_cache_life[slot], GI_SURFACE_CACHE_QUERIED_BIT);
        }
        return i32(slot);
      }
      return -1;
    }
  }
  return -1;
}

fn gi_surface_cache_eval_slot_directional(
  slot: u32,
  geometry:GiSurfaceCacheGeometry,
  viewDir: vec3f,
  coneRoughness: f32
) -> vec3f {
  let normal=geometry.normal;
  let material = gi_surface_cache_read_material(slot);
  let indirect = gi_surface_cache_read_indirect(slot);
  let localIrr = gi_surface_cache_read_local(slot);
  let sun = gi_surface_cache_unpack_sun(gi_surface_cache_sun[slot]);
  let sunDir = gi_surface_cache_world.sunDirection.xyz;
  let ndotl = max(dot(normal, sunDir), 0.0);
  if material.baseDisabled {
    let sunIrr=gi_surface_cache_world.sunIrradiance.xyz*(sun.x*ndotl);
    return max(material.emission+material.albedo*(sunIrr+localIrr.xyz+indirect.xyz)/GI_SURFACE_CACHE_PI,vec3f(0.0));
  }
  if material.independentKind!=0u {
    let sunIrr=gi_surface_cache_world.sunIrradiance.xyz*(sun.x*ndotl);
    let modal=material.albedo+material.f0*material.independentEnergy;
    // Only the aggregate incoming product is isotropic; direct sun retains
    // its true direction through the actual source response above.
    return material.emission+(material.albedo*sunIrr+modal*(localIrr.xyz+indirect.xyz))/GI_SURFACE_CACHE_PI+
      gi_surface_cache_eval_sun_spec(material,normal,viewDir,coneRoughness,gi_surface_cache_sun_spec_visibility(normal,geometry,sun.x));
  }
  let ndotv = clamp(dot(normal, viewDir), 0.001, 1.0);
  let om = 1.0 - ndotv;
  let om2 = om * om;
  let schlick = om2 * om2 * om;
  let gloss = (1.0 - material.roughness) * (1.0 - material.roughness);
  let gSchlick = gloss * schlick;
  // Exact white-furnace identity for any dielectric F0 <= 0.04 (including water 0.0204 & coated base 0.0) and metals:
  // (1 - m)*(1 - fdEnv) + fEnv == 1.0 identically for all m, r, ndotv.
  let diffF0 = min(material.f0, vec3f(0.04));
  let fdEnv = diffF0 + (vec3f(1.0) - diffF0) * gSchlick;
  let fEnv = material.f0 + (vec3f(1.0) - material.f0) * gSchlick;

  let sunIrr = gi_surface_cache_world.sunIrradiance.xyz * (sun.x * ndotl);
  let loDiff = (material.albedo * ((1.0 - fdEnv) / GI_SURFACE_CACHE_PI)) * (sunIrr + localIrr.xyz + indirect.xyz);
  let locSpecScale = (1.0 + 0.85 * gloss * smoothstep(0.08, 0.55, ndotv)) * (1.0 / GI_SURFACE_CACHE_PI);
  let loIndSpec = fEnv * (indirect.xyz * (1.0 / GI_SURFACE_CACHE_PI) + localIrr.xyz * locSpecScale);
  let sunSpec=gi_surface_cache_eval_sun_spec(material,normal,viewDir,coneRoughness,gi_surface_cache_sun_spec_visibility(normal,geometry,sun.x));
  return max(material.emission + loDiff + loIndSpec + sunSpec, vec3f(0.0));
}

/** M4 (§7.3 A, 2026-12-11): C1 Hermite-smoothed tangent-plane 2x2 directional SurfaceCache sample at lod with:
 * 1) normal-axis straddle union ({n0, n_alt} weighted continuously by 1 - plane_d / (0.45 * s)) so flat walls
 *    sitting near an integer multiple of s (e.g. z = -4.24 m vs -4.25 m = -17 * 0.25 = -34 * 0.125 in gi-lab S2)
 *    never split into two disjoint hash slices with razor-sharp contour step edges;
 * 2) per-corner adjacent-LOD fallback across the 6.0 m / 12.0 m LOD spheres so corners straddling an LOD shell
 *    never drop out of the bilinear sum;
 * 3) view-dependent dielectric/metallic/clearcoat exitant radiance (exact 1.0 * L0 white-furnace conservation). */
fn gi_world_radiance_lod_smooth(
  p: vec3f,
  n: vec3f,
  viewDir: vec3f,
  coneRoughness: f32,
  axis: u32,
  lod: u32,
  coarseHit: bool
) -> vec4f {
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let posCell = p / s;
  let nAxis = axis >> 1u;
  let pN = select(select(p.z, p.y, nAxis == 1u), p.x, nAxis == 0u);
  let posN = select(select(posCell.z, posCell.y, nAxis == 1u), posCell.x, nAxis == 0u);
  let n0 = i32(floor(posN));
  let fnFrac = posN - f32(n0);
  let nAlt = n0 + select(1, -1, fnFrac < 0.5);
  // Coarse 0.50 m World-SDF hits (7.35..12 m from camera, where SurfaceCache is still at LOD 0 s = 0.125 m)
  // carry 0.15-0.45 m stand-off along +n; scan +-3 normal slices with a 0.58 m plane gate so snapped wall cells
  // (e.g. atrium sunlit south brick wall & east green wall) are never dropped across slice boundaries, and always
  // probe both {n0, nAlt} on fine hits so exact integer planes (y = 0.0 floor, z = +-5.0 walls) never straddle-miss.
  let planeTol = select(0.48 * s, max(0.48 * s, 0.58), coarseHit);
  let nsCount = select(2u, 3u, coarseHit);

  let uF = select(posCell.x, posCell.y, nAxis == 0u) - 0.5;
  let vF = select(posCell.z, posCell.y, nAxis == 2u) - 0.5;
  let u0 = i32(floor(uF));
  let v0 = i32(floor(vF));
  let lu = uF - f32(u0);
  let lv = vF - f32(v0);
  // C1 Hermite smoothstep weights remove piecewise-linear derivative Mach bands across 0.125-0.25 m cells.
  let fu = lu * lu * (3.0 - 2.0 * lu);
  let fv = lv * lv * (3.0 - 2.0 * lv);

  var accDirect = vec3f(0.0);
  var accAlb = vec3f(0.0);
  var wSum = 0.0;
  var indSum = vec3f(0.0);
  var indW = 0.0;
  // Single flat corner loop (instead of nested dv/du) prevents 4x-16x compiler unroll bloat
  // while remaining mathematically identical to C1 Hermite 2x2 tangent-plane interpolation.
  // Separate high-frequency (emission, direct sun, local, sunSpec, albedo) from low-frequency
  // pre-albedo incident E_ind so sharp LOD-0 mirrors stay razor-sharp on edges/textures while
  // averaging coplanar multi-bounce E_ind across 8 cells (~120 rays, zero GI world cache mutation).
  for (var corner = 0u; corner < 4u; corner++) {
    let du = i32(corner & 1u);
    let dv = i32(corner >> 1u);
    let bw = select(1.0 - fu, fu, du == 1) * select(1.0 - fv, fv, dv == 1);
    if bw <= 1e-4 {
      continue;
    }
    var cornerDirect = vec3f(0.0);
    var cornerAlb = vec3f(0.0);
    var cornerW = 0.0;
    var cornerWarm = 0.0;
    for (var ns = 0u; ns < nsCount; ns++) {
      let cn = select(select(n0, nAlt, ns == 1u), n0 + i32(ns) - 1, coarseHit);
      let c = gi_surface_cache_compose_cell(nAxis, cn, u0 + du, v0 + dv);
      let slot = gi_surface_cache_find_ready_touch_cell(c, axis, lod);
      if slot >= 0 {
        let geom = gi_surface_cache_read_geometry(u32(slot));
        let planeD = abs(dot(geom.position - p, n));
        if dot(geom.normal, n) >= 0.75 && planeD <= planeTol {
          let uSlot = u32(slot);
          let mat = gi_surface_cache_read_material(uSlot);
          let ind = gi_surface_cache_read_indirect(uSlot);
          let loc = gi_surface_cache_read_local(uSlot);
          let sun = gi_surface_cache_unpack_sun(gi_surface_cache_sun[uSlot]);
          let ndotl = max(dot(geom.normal, gi_surface_cache_world.sunDirection.xyz), 0.0);
          let matAlb = gi_surface_cache_eval_albedos(mat);
          let albOverPi = matAlb.bounce * (1.0 / GI_SURFACE_CACHE_PI);
          let dirAlbOverPi = matAlb.directBounce * (1.0 / GI_SURFACE_CACHE_PI);
          let revertEnergySmooth = (bitcast<u32>(gi_surface_cache_world.sunDirection.w) & 1u) != 0u;
          // M3: when explicit GGX sunSpec is active (coneRoughness > 0), use diffuse albedo for sun so
          // directBounce's eSpec*r^4 is not double-counted with gi_surface_cache_eval_slot_sun_spec.
          let sunAlbOverPi = select(
            select(dirAlbOverPi, matAlb.diffDirect * (1.0 / GI_SURFACE_CACHE_PI), coneRoughness > 0.0),
            dirAlbOverPi,
            revertEnergySmooth
          );
          let dirLo = max(
            mat.emission +
              select(sunAlbOverPi,matAlb.diffDirect/GI_SURFACE_CACHE_PI,mat.independentKind!=0u) * (gi_surface_cache_world.sunIrradiance.xyz * sun.x * ndotl) +
              dirAlbOverPi * loc.xyz +
              gi_surface_cache_eval_sun_spec(mat,geom.normal,viewDir,coneRoughness,gi_surface_cache_sun_spec_visibility(geom.normal,geom,sun.x)),
            vec3f(0.0)
          );
          let coldZero = ind.w < 0.5 && max(dirLo.x, max(dirLo.y, dirLo.z)) < 1.0e-5;
          let nw = max(1.0 - planeD / (planeTol + 0.02 * s), 0.05) * select(1.0, 0.005, coldZero);
          cornerDirect += dirLo * nw;
          cornerAlb += albOverPi * nw;
          cornerW += nw;
          cornerWarm = max(cornerWarm, select(1.0, 0.005, coldZero));
          if ind.w >= 0.5 {
            let iw = max(1.0 - planeD / (planeTol + 0.02 * s), 0.1);
            indSum += max(ind.xyz, vec3f(0.0)) * iw;
            indW += iw;
          }
        }
      }
    }
    if cornerW <= 1e-5 {
      // Corner straddled an LOD shell (e.g. 6.0 m / 12.0 m): check adjacent +-1 LOD at the corner world point.
      let pCorner = gi_surface_cache_compose_pos(
        nAxis,
        pN,
        (f32(u0 + du) + 0.5) * s,
        (f32(v0 + dv) + 0.5) * s
      );
      var altSlot = -1;
      var altLod = lod;
      if lod < 4u {
        altLod = lod + 1u;
        altSlot = gi_surface_cache_find_ready_at_lod(pCorner, axis, altLod);
      }
      if altSlot < 0 && lod > 0u {
        altLod = lod - 1u;
        altSlot = gi_surface_cache_find_ready_at_lod(pCorner, axis, altLod);
      }
      if altSlot >= 0 {
        let altS = GI_SURFACE_CACHE_S0 * exp2(f32(altLod));
        let geom = gi_surface_cache_read_geometry(u32(altSlot));
        let altTol = max(0.50 * max(s, altS), select(0.0, 0.58, coarseHit));
        if dot(geom.normal, n) >= 0.75 && abs(dot(geom.position - p, n)) <= altTol {
          let uAlt = u32(altSlot);
          let mat = gi_surface_cache_read_material(uAlt);
          let ind = gi_surface_cache_read_indirect(uAlt);
          let loc = gi_surface_cache_read_local(uAlt);
          let sun = gi_surface_cache_unpack_sun(gi_surface_cache_sun[uAlt]);
          let ndotl = max(dot(geom.normal, gi_surface_cache_world.sunDirection.xyz), 0.0);
          let matAlb = gi_surface_cache_eval_albedos(mat);
          let albOverPi = matAlb.bounce * (1.0 / GI_SURFACE_CACHE_PI);
          let dirAlbOverPi = matAlb.directBounce * (1.0 / GI_SURFACE_CACHE_PI);
          let revertEnergyAlt = (bitcast<u32>(gi_surface_cache_world.sunDirection.w) & 1u) != 0u;
          let sunAlbOverPi = select(
            select(dirAlbOverPi, matAlb.diffDirect * (1.0 / GI_SURFACE_CACHE_PI), coneRoughness > 0.0),
            dirAlbOverPi,
            revertEnergyAlt
          );
          let dirLo = max(
            mat.emission +
              select(sunAlbOverPi,matAlb.diffDirect/GI_SURFACE_CACHE_PI,mat.independentKind!=0u) * (gi_surface_cache_world.sunIrradiance.xyz * sun.x * ndotl) +
              dirAlbOverPi * loc.xyz +
              gi_surface_cache_eval_sun_spec(mat,geom.normal,viewDir,coneRoughness,gi_surface_cache_sun_spec_visibility(geom.normal,geom,sun.x)),
            vec3f(0.0)
          );
          let coldZero = ind.w < 0.5 && max(dirLo.x, max(dirLo.y, dirLo.z)) < 1.0e-5;
          cornerDirect = dirLo;
          cornerAlb = albOverPi;
          cornerW = 1.0;
          cornerWarm = select(1.0, 0.005, coldZero);
          if ind.w >= 0.5 {
            indSum += max(ind.xyz, vec3f(0.0));
            indW += 1.0;
          }
        }
      }
    }
    if cornerW > 1e-5 {
      let effBw = bw * cornerWarm;
      accDirect += (cornerDirect / cornerW) * effBw;
      accAlb += (cornerAlb / cornerW) * effBw;
      wSum += effBw;
    }
  }
  if wSum > 1e-4 {
    // Sharp LOD-0 mirror reflection hits (r < 0.14; rougher surfaces already get 5x5 LDS filtering):
    // expand pre-albedo E_ind averaging across 4 outer cardinal coplanar cells (+-2 = 0.625 m span,
    // 8 independent cells total = ~120 rays) via read-only single-slice lookups (strict dot(n)>=0.92,
    // planeD<=0.25*s), eliminating 4-ray MC checkerboard variance on chrome spheres at < 0.04 ms.
    if lod == 0u && !coarseHit && coneRoughness < 0.14 {
      let strictPlane = 0.25 * s;
      let uc = i32(floor(select(posCell.x, posCell.y, nAxis == 0u)));
      let vc = i32(floor(select(posCell.z, posCell.y, nAxis == 2u)));
      for (var r = 0u; r < 4u; r++) {
        let du = select(0, select(-2, 2, r == 0u), r < 2u);
        let dv = select(select(-2, 2, r == 2u), 0, r < 2u);
        let rSlot = gi_surface_cache_find_ready_readonly_cell(
          gi_surface_cache_compose_cell(nAxis, n0, uc + du, vc + dv),
          axis,
          0u
        );
        if rSlot >= 0 {
          let rInd = gi_surface_cache_read_indirect(u32(rSlot));
          if rInd.w >= 0.5 {
            let rGeom = gi_surface_cache_read_geometry(u32(rSlot));
            if dot(rGeom.normal, n) >= 0.92 && abs(dot(rGeom.position - p, n)) <= strictPlane {
              indSum += max(rInd.xyz, vec3f(0.0)) * 0.85;
              indW += 0.85;
            }
          }
        }
      }
    }
    let indAvg = select(vec3f(0.0), indSum / indW, indW > 1e-4);
    let totalLo = max(accDirect / wSum + (accAlb / wSum) * indAvg, vec3f(0.0));
    return vec4f(totalLo, wSum);
  }
  return vec4f(0.0);
}

/** M4 (§7.3 A, 2026-12-11): Hit-distance & GGX-cone-footprint-aware continuous trilinear directional SurfaceCache lookup.
 * Computes a continuous float LOD lodF = log2(max(distance / D0, cone_radius / (0.85 * S0))) and C1-blends across
 * adjacent clipmap shells via a single loop-hosted call site (eliminating 4x compiler inline ISA bloat). */
fn gi_world_radiance_cone_ex(
  p: vec3f,
  n: vec3f,
  viewDir: vec3f,
  coneRoughness: f32,
  cone_radius: f32,
  create: u32
) -> GiWorldRadianceResult {
  let coarseHit = create == 2u;
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let distRatio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let baseLod = u32(floor(clamp(log2(distRatio), 0.0, 4.0)));
  let coneRatio = max(cone_radius / max(0.85 * GI_SURFACE_CACHE_S0, 1.0e-3), 1.0);
  let lodF = clamp(log2(max(distRatio, coneRatio)), 0.0, 3.999);
  let lod0 = u32(floor(lodF));
  let lodT = smoothstep(0.12, 0.88, fract(lodF));
  let axis = gi_surface_cache_axis(n);

  var sample = vec4f(0.0);
  // Single textual call site to gi_world_radiance_lod_smooth cuts compiled ISA size ~4x (fits L1 I-Cache)
  // while executing the exact same primary (lod0), trilinear (lod0+1), and baseLod/coarse fallback sequence.
  for (var qPass = 0u; qPass < 3u; qPass++) {
    var qLod = lod0;
    var qCoarse = coarseHit;
    if qPass == 1u {
      if !(lod0 < 4u && (lodT > 1.0e-3 || sample.w < 0.35)) {
        continue;
      }
      qLod = lod0 + 1u;
    } else if qPass == 2u {
      if sample.w < 0.35 && lod0 != baseLod {
        qLod = baseLod;
      } else if sample.w <= 1.0e-4 && coarseHit && baseLod < 4u {
        qLod = baseLod + 1u;
        qCoarse = true;
      } else {
        break;
      }
    }
    let res = gi_world_radiance_lod_smooth(p, n, viewDir, coneRoughness, axis, qLod, qCoarse);
    if qPass == 0u {
      sample = res;
    } else if qPass == 1u {
      if sample.w > 1.0e-4 && res.w > 1.0e-4 {
        let wBlend = clamp((lodT * res.w) / max((1.0 - lodT) * sample.w + lodT * res.w, 1.0e-5), 0.0, 1.0);
        sample = vec4f(mix(sample.xyz, res.xyz, wBlend), max(sample.w, res.w));
      } else if res.w > sample.w {
        sample = res;
      }
    } else if res.w > sample.w {
      sample = res;
    }
  }
  if sample.w >= 0.85 || (create == 0u && sample.w >= 0.35) {
    return GiWorldRadianceResult(sample.xyz, true);
  }
  let center = gi_world_radiance_ex(p, n, create);
  if sample.w > 1e-4 {
    return GiWorldRadianceResult(sample.xyz, true);
  }
  var centerSlot = gi_surface_cache_find_ready_at_lod(p, axis, baseLod);
  if centerSlot < 0 && baseLod < 4u {
    centerSlot = gi_surface_cache_find_ready_at_lod(p, axis, baseLod + 1u);
  }
  if centerSlot < 0 && baseLod > 0u {
    centerSlot = gi_surface_cache_find_ready_at_lod(p, axis, baseLod - 1u);
  }
  if centerSlot >= 0 {
    let cGeom = gi_surface_cache_read_geometry(u32(centerSlot));
    return GiWorldRadianceResult(
      gi_surface_cache_eval_slot_directional(u32(centerSlot), cGeom, viewDir, coneRoughness),
      true
    );
  }
  return center;
}

/** M4 (§7.3 A, 2026-12-11): View-dependent secondary sun-glint excess (L_sun_spec(hit -> reflector) -
 * L_sun_spec(hit -> camera)) for off-screen world hits reprojected to PrevLitHistory. Pure read-only
 * single-cell lookup ({n0, nAlt} + lod +-1 fallback, zero 2x2 unroll bloat, zero atomicOr contention). */
fn gi_world_sun_spec_delta_at_axis(
  p: vec3f,
  reflViewDir: vec3f,
  camViewDir: vec3f,
  coneRoughness: f32,
  axis: u32,
  coarseHit: bool
) -> vec3f {
  let sunIrr = gi_surface_cache_world.sunIrradiance.xyz;
  if !(max(sunIrr.x, max(sunIrr.y, sunIrr.z)) > 1.0e-4) {
    return vec3f(0.0);
  }
  let nAxis = min(axis >> 1u, 2u);
  let signF = select(-1.0, 1.0, (axis & 1u) == 0u);
  let axisN = select(
    select(vec3f(0.0, 0.0, signF), vec3f(0.0, signF, 0.0), nAxis == 1u),
    vec3f(signF, 0.0, 0.0),
    nAxis == 0u
  );
  if dot(axisN, gi_surface_cache_world.sunDirection.xyz) <= 0.01 {
    return vec3f(0.0);
  }
  let hCheck = gi_surface_cache_world.sunDirection.xyz + reflViewDir;
  let hCheckLen2 = dot(hCheck, hCheck);
  if !(hCheckLen2 > 1.0e-8) || dot(axisN, hCheck * inverseSqrt(hCheckLen2)) < 0.18 {
    return vec3f(0.0);
  }
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let lod = u32(floor(clamp(log2(ratio), 0.0, 4.0)));
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let posCell = p / s;
  let posN = select(select(posCell.z, posCell.y, nAxis == 1u), posCell.x, nAxis == 0u);
  let n0 = i32(floor(posN));
  let nAlt = n0 + select(1, -1, (posN - f32(n0)) < 0.5);
  let baseCell = vec3i(floor(posCell));
  let planeTol = select(max(0.48 * s, 0.16), max(0.48 * s, 0.58), coarseHit);

  var slot = gi_surface_cache_find_ready_readonly_cell(baseCell, axis, lod);
  if slot < 0 {
    let altCell = select(
      select(vec3i(baseCell.x, baseCell.y, nAlt), vec3i(baseCell.x, nAlt, baseCell.z), nAxis == 1u),
      vec3i(nAlt, baseCell.y, baseCell.z),
      nAxis == 0u
    );
    slot = gi_surface_cache_find_ready_readonly_cell(altCell, axis, lod);
  }
  if slot < 0 && lod < 4u {
    slot = gi_surface_cache_find_ready_readonly_at_lod(p, axis, lod + 1u);
  }
  if slot < 0 && lod > 0u {
    slot = gi_surface_cache_find_ready_readonly_at_lod(p, axis, lod - 1u);
  }
  if slot >= 0 {
    let geom = gi_surface_cache_read_geometry(u32(slot));
    if dot(geom.normal, axisN) >= 0.45 && abs(dot(geom.position - p, geom.normal)) <= max(planeTol, 0.50 * s * 2.0) {
      let uSlot=u32(slot);let material=gi_surface_cache_read_material(uSlot);
      let sun=gi_surface_cache_unpack_sun(gi_surface_cache_sun[uSlot]).x;
      let vis=gi_surface_cache_sun_spec_visibility(geom.normal,geom,sun);
      let sRefl=gi_surface_cache_eval_sun_spec(material,geom.normal,reflViewDir,coneRoughness,vis);
      let sCam=gi_surface_cache_eval_sun_spec(material,geom.normal,camViewDir,0.04,vis);
      return max(sRefl - sCam, vec3f(0.0));
    }
  }
  return vec3f(0.0);
}

/**
 * Plane-checked, integer-slice straddle-safe single-LOD indirect radiance (D = E_ind / PI) for exact
 * CWBVH-8 Hit Lighting:
 *   - When expandRing is true (primary LOD 0..2), evaluates a single-loop 4x4 separable C1 quartic
 *     coplanar kernel w1(du)*w1(dv) with w1(t) = max(1 - t^2/4, 0)^2 over (u0-1..u0+2, v0-1..v0+2).
 *     Because w1(+-2) = 0 and w1'(+-2) = 0, cells enter and leave the 4x4 stencil with exact C1
 *     continuity (zero visible SHaRC cell grid boundaries) while averaging up to 16 independent cells
 *     (~300-500 bounce rays) under strict coplanar guards (dot >= 0.88, d <= 0.35 * s) so 90-deg
 *     wall corners and thin doorway jambs never bleed.
 *   - Fallback passes (expandRing == false) keep the lean 2x2 C1-Hermite bilinear stencil on the same
 *     single textual lookup call site (minimal ISA & VGPR footprint).
 *   - Straddle-safe {n0, nAlt} checks n0 first and short-circuits when converged (ind.w >= 4.0),
 *     eliminating integer-plane mottling without doubling steady-state hash reads.
 */
fn gi_world_indirect_radiance_at_lod_checked(
  p: vec3f,
  n: vec3f,
  axis: u32,
  lod: u32,
  minDot: f32,
  planeFrac: f32,
  expandRing: bool,
  allowKeepAlive: bool
) -> vec4f {
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let posCell = p / s;
  let nAxis = axis >> 1u;
  let posN = select(select(posCell.z, posCell.y, nAxis == 1u), posCell.x, nAxis == 0u);
  let n0 = i32(floor(posN));
  let nAlt = n0 + select(1, -1, (posN - f32(n0)) < 0.5);
  let planeTol = planeFrac * s;
  let ringDot = max(minDot, 0.88);
  let ringTol = min(planeTol, 0.35 * s);

  let px = select(posCell.x, posCell.y, nAxis == 0u);
  let py = select(posCell.z, posCell.y, nAxis == 2u);
  // On LOD 0 (s = 0.125 m), sample the 4x4 C1 quartic kernel on a continuous 2-cell (0.25 m) macro grid
  // so E_ind averages across a full 1.0 m coplanar disk (~320-640 bounce rays) with exact C1 continuity
  // (w1(+-2) = 0, w1'(+-2) = 0 -> zero cell grid boundaries) and the exact same 16-tap cost.
  let strideI = select(1, 2, expandRing && lod == 0u);
  let strideF = f32(strideI);
  let pxG = px / strideF;
  let pyG = py / strideF;
  let uF = pxG - 0.5;
  let vF = pyG - 0.5;
  let u0 = i32(floor(uF));
  let v0 = i32(floor(vF));
  let lu = uF - f32(u0);
  let lv = vF - f32(v0);
  let fu = lu * lu * (3.0 - 2.0 * lu);
  let fv = lv * lv * (3.0 - 2.0 * lv);

  var acc = vec3f(0.0);
  var wSum = 0.0;
  var coreW = 0.0;
  let lo = select(0, -1, expandRing);
  let hi = select(1, 2, expandRing);
  for (var oy = lo; oy <= hi; oy++) {
    let gv = v0 + oy;
    let dv = (f32(gv) + 0.5) - pyG;
    let tv = max(1.0 - dv * dv * 0.25, 0.0);
    let wv = tv * tv;
    let inCoreY = oy >= 0 && oy <= 1;
    let by = select(1.0 - fv, fv, oy == 1);
    let cv = gv * strideI;
    for (var ox = lo; ox <= hi; ox++) {
      let gu = u0 + ox;
      let isCore = inCoreY && ox >= 0 && ox <= 1;
      var bw: f32;
      if (expandRing) {
        let du = (f32(gu) + 0.5) - pxG;
        let tu = max(1.0 - du * du * 0.25, 0.0);
        bw = (tu * tu) * wv;
      } else {
        bw = select(1.0 - fu, fu, ox == 1) * by;
      }
      if (bw <= 1.0e-4) {
        continue;
      }
      let cu = gu * strideI;
      let cellMinDot = select(ringDot, minDot, isCore);
      let cellPlaneTol = select(ringTol, planeTol, isCore);
      var bestInd = vec4f(0.0);
      var bestPlaneD = cellPlaneTol;
      let maxProbe = select(2u, 4u, strideI == 2);
      for (var ns = 0u; ns < maxProbe; ns++) {
        if (ns >= 2u && bestInd.w >= 0.5) {
          break;
        }
        let cn = select(n0, nAlt, (ns & 1u) == 1u);
        let altShift = select(0, 1, ns >= 2u);
        let cand = gi_surface_cache_find_ready_readonly_cell(
          gi_surface_cache_compose_cell(nAxis, cn, cu + altShift, cv + altShift),
          axis,
          lod
        );
        if (cand >= 0) {
          let uSlot = u32(cand);
          let geom = gi_surface_cache_read_geometry(uSlot);
          let d = abs(dot(geom.position - p, n));
          if (dot(geom.normal, n) >= cellMinDot && d <= cellPlaneTol) {
            let ind = gi_surface_cache_read_indirect(uSlot);
            if (isCore && allowKeepAlive) {
              // Keep live with QUERIED_BIT; only escalate cold cells (ind.w < 4) to DIRECT_BIT so
              // off-screen walls never flood Tier-1 with thousands of already-warm cells.
              let lifeWord = atomicLoad(&gi_surface_cache_life[uSlot]);
              let wantBits = select(
                GI_SURFACE_CACHE_QUERIED_BIT,
                GI_SURFACE_CACHE_QUERIED_BIT | GI_SURFACE_CACHE_DIRECT_BIT,
                ind.w < 4.0
              );
              if ((lifeWord & wantBits) != wantBits) {
                atomicOr(&gi_surface_cache_life[uSlot], wantBits);
              }
            }
            if (ind.w >= 0.5 && ind.w > bestInd.w) {
              bestInd = ind;
              bestPlaneD = d;
              if (bestInd.w >= 12.0) {
                break;
              }
            }
          }
        }
      }
      if (bestInd.w >= 0.5) {
        // Weight mature converged cells (~12+ rays) 33:1 over 1-ray newborn straddle cells so exact
        // integer-boundary walls (x = -6.0, y = 5.0, z = -5.0) never mottle when one slice is fresher.
        let convW = max(saturate(bestInd.w * 0.08), 0.03);
        let nw = bw * convW * max(1.0 - bestPlaneD / (cellPlaneTol + 0.02 * s), 0.1);
        acc += max(bestInd.xyz, vec3f(0.0)) * nw;
        wSum += nw;
        if (isCore) {
          coreW += select(1.0 - fu, fu, ox == 1) * by;
        }
      }
    }
  }
  if (wSum > 1.0e-4) {
    return vec4f(acc / wSum, clamp(coreW, 0.0, 1.0));
  }
  return vec4f(0.0);
}

fn gi_world_indirect_radiance_readonly(p: vec3f, n: vec3f, allowRing: bool, allowBirth: bool) -> GiWorldIrradianceResult {
  var result: GiWorldIrradianceResult;
  result.diffuse = vec3f(0.0);
  result.coverage = 0.0;
  result.ready = false;
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let lod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  let axis = gi_surface_cache_axis(n);
  var sampled = vec4f(0.0);
  // Single textual call site cuts compiled ISA 4x (fits L1 I-Cache & prevents VGPR inflation).
  for (var qPass = 0u; qPass < 4u; qPass++) {
    var qLod = lod;
    var qDot = 0.75;
    var qPlane = 0.48;
    var qRing = false;
    var qKeep = false;
    if (qPass == 0u) {
      qRing = allowRing && lod <= 2u;
      qKeep = allowBirth;
    } else if (qPass == 1u) {
      if (sampled.w >= 0.25 || lod >= 4u) {
        continue;
      }
      qLod = lod + 1u;
      qDot = 0.72;
      qPlane = 0.55;
    } else if (qPass == 2u) {
      if (sampled.w >= 0.25 || lod == 0u) {
        continue;
      }
      qLod = lod - 1u;
      qDot = 0.72;
      qPlane = 0.55;
    } else {
      if (sampled.w >= 0.15) {
        break;
      }
      // Same-axis beveled corner fallback: SDF rounds 90-deg room corners by ~0.08 m; same signed axis
      // prevents thin-wall bleed while eliminating black corner creases.
      qDot = 0.45;
      qPlane = 0.90;
    }
    let res = gi_world_indirect_radiance_at_lod_checked(p, n, axis, qLod, qDot, qPlane, qRing, qKeep);
    if (res.w > sampled.w) {
      sampled = res;
    }
  }
  if allowBirth && sampled.w < 0.05 {
    let loc = gi_surface_cache_lookup_or_create(p, n, false);
    if loc.found {
      atomicOr(&gi_surface_cache_life[loc.slot], GI_SURFACE_CACHE_QUERIED_BIT | GI_SURFACE_CACHE_DIRECT_BIT);
    }
  }
  if sampled.w < 1.0e-4 {
    return result;
  }
  result.diffuse = sampled.xyz * (1.0 / GI_SURFACE_CACHE_PI);
  result.coverage = sampled.w;
  result.ready = true;
  return result;
}

/**
 * M4 slim read-only world indirect + sun-visibility lookup for Reflection ShadeWorld:
 *  - Exact C1 Hermite 2x2 macro-lattice filter (strideI = 2 -> 0.25 m macro grid on LOD 0 -> 0.50 m disk,
 *    ONLY 4 taps vs 9/16 -> ~0.16 ms/chunk, ZERO cell boundaries, 4x denser macro-lattice convergence!).
 *  - Checks nAlt ONLY when n0 misses or has ind.w < 4.0 (0 extra probes in steady state).
 *  - Reads BOTH indirect irradiance and sun visibility from the exact same probed slot (0 extra sun_vis queries).
 *  - Smooth 2x2 bilinear coarse-LOD fallback on miss. Exact 1.000000 White-Furnace identity.
 */
fn gi_world_indirect_radiance_fast(p: vec3f, n: vec3f, allowBirth: bool) -> vec4f {
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let lod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  let axis = gi_surface_cache_axis(n);
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let posCell = p / s;
  let nAxis = axis >> 1u;
  let posN = select(select(posCell.z, posCell.y, nAxis == 1u), posCell.x, nAxis == 0u);
  let n0 = i32(floor(posN));
  let nAlt = n0 + select(1, -1, (posN - f32(n0)) < 0.5);
  let planeTol = 0.48 * s;
  let px = select(posCell.x, posCell.y, nAxis == 0u);
  let py = select(posCell.z, posCell.y, nAxis == 2u);
  let strideI = select(1, 2, lod == 0u);
  let strideF = f32(strideI);
  let pxG = px / strideF;
  let pyG = py / strideF;
  let uF = pxG - 0.5;
  let vF = pyG - 0.5;
  let u0 = i32(floor(uF));
  let v0 = i32(floor(vF));
  let lu = clamp(uF - f32(u0), 0.0, 1.0);
  let lv = clamp(vF - f32(v0), 0.0, 1.0);
  let fu = lu * lu * (3.0 - 2.0 * lu);
  let fv = lv * lv * (3.0 - 2.0 * lv);
  let uMid = i32(floor(pxG));
  let vMid = i32(floor(pyG));

  var acc = vec3f(0.0);
  var sunAcc = 0.0;
  var wSum = 0.0;
  var centerFound = false;
  var used:array<u32,4>;var usedCount=0u;
  for (var oy = 0; oy <= 1; oy++) {
    let gv = v0 + oy;
    let wy = select(1.0 - fv, fv, oy == 1);
    let cv = gv * strideI;
    for (var ox = 0; ox <= 1; ox++) {
      let gu = u0 + ox;
      let bw = select(1.0 - fu, fu, ox == 1) * wy;
      if (bw <= 1.0e-4) {
        continue;
      }
      let cu = gu * strideI;
      let isCenter = (gu == uMid && gv == vMid);
      var bestInd = vec4f(0.0);
      var bestSun = 0.0;
      var bestD = planeTol;
      var bestSlot = 0u;
      for (var ns = 0u; ns < 2u; ns++) {
        let cn = select(n0, nAlt, ns == 1u);
        let cand = gi_surface_cache_find_ready_readonly_cell(
          gi_surface_cache_compose_cell(nAxis, cn, cu, cv),
          axis,
          lod
        );
        if (cand >= 0) {
          let uSlot = u32(cand);
          let geom = gi_surface_cache_read_geometry(uSlot);
          let d = abs(dot(geom.position - p, n));
          if (dot(geom.normal, n) >= 0.75 && d <= planeTol) {
            let ind = gi_surface_cache_read_indirect(uSlot);
            if (ind.w >= 0.5 && ind.w > bestInd.w) {
              bestInd = ind;
              bestSun = gi_surface_cache_unpack_sun(gi_surface_cache_sun[uSlot]).x;
              bestD = d;
              bestSlot = uSlot;
              if (bestInd.w >= 4.0) {
                break;
              }
            }
          }
        }
      }
      if (bestInd.w >= 0.5) {
        if (isCenter) {
          centerFound = true;
          if (allowBirth) {
            let lifeWord = atomicLoad(&gi_surface_cache_life[bestSlot]);
            let wantBits = select(
              GI_SURFACE_CACHE_QUERIED_BIT,
              GI_SURFACE_CACHE_QUERIED_BIT | GI_SURFACE_CACHE_DIRECT_BIT,
              bestInd.w < 6.0
            );
            if ((lifeWord & wantBits) != wantBits) {
              atomicOr(&gi_surface_cache_life[bestSlot], wantBits);
            }
          }
        }
        // Gentle convergence weight (max 1.54:1 instead of 33:1) eliminates circular halo rings around warm macro cells!
        let convW = mix(0.65, 1.0, saturate(bestInd.w * 0.12));
        let nw = bw * convW * max(1.0 - bestD / (planeTol + 0.02 * s), 0.15);
        if nw>0.0{used[usedCount]=bestSlot;usedCount++;}
        acc += max(bestInd.xyz, vec3f(0.0)) * nw;
        sunAcc += bestSun * nw;
        wSum += nw;
      }
    }
  }
  if (allowBirth && !centerFound) {
    // Birth the exact macro-lattice cell so off-screen walls populate all 4 C1 taps 4x denser!
    let cU = (f32(uMid * strideI) + 0.5) * s;
    let cV = (f32(vMid * strideI) + 0.5) * s;
    let pMacro = select(
      select(vec3f(cU, cV, p.z), vec3f(cU, p.y, cV), nAxis == 1u),
      vec3f(p.x, cU, cV),
      nAxis == 0u
    );
    let loc = gi_surface_cache_lookup_or_create(pMacro, n, false);
    if (loc.found) {
      atomicOr(&gi_surface_cache_life[loc.slot], GI_SURFACE_CACHE_QUERIED_BIT | GI_SURFACE_CACHE_DIRECT_BIT);
    }
  }
  if (wSum > 1.0e-4) {
    for(var i=0u;i<usedCount;i++){gi_sc_mark_actual_slot(used[i],GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);}
    let invW = 1.0 / wSum;
    return vec4f(acc * (invW * (1.0 / GI_SURFACE_CACHE_PI)), saturate(sunAcc * invW));
  }
  // Exact-cell fallback for thin <0.25m odd-indexed objects before coarse LOD.
  if (strideI == 2) {
    let exactCand = gi_surface_cache_find_ready_readonly_cell(vec3i(floor(posCell)), axis, lod);
    if (exactCand >= 0) {
      let uSlot = u32(exactCand);
      let ind = gi_surface_cache_read_indirect(uSlot);
      if (ind.w >= 0.5) {
        gi_sc_mark_actual_slot(uSlot,GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);
        return vec4f(max(ind.xyz, vec3f(0.0)) * (1.0 / GI_SURFACE_CACHE_PI), gi_surface_cache_unpack_sun(gi_surface_cache_sun[uSlot]).x);
      }
    }
  }
  // Smooth 2x2 bilinear coarse-LOD fallback on miss (eliminates blocky 1-cell coarse squares!).
  let fbLod = min(lod + 1u, 4u);
  let fbS = GI_SURFACE_CACHE_S0 * exp2(f32(fbLod));
  let fbPos = p / fbS;
  let fbN = i32(floor(select(select(fbPos.z, fbPos.y, nAxis == 1u), fbPos.x, nAxis == 0u)));
  let fbPx = select(fbPos.x, fbPos.y, nAxis == 0u);
  let fbPy = select(fbPos.z, fbPos.y, nAxis == 2u);
  let fbU0 = i32(floor(fbPx - 0.5));
  let fbV0 = i32(floor(fbPy - 0.5));
  let fbFu = clamp(fbPx - 0.5 - f32(fbU0), 0.0, 1.0);
  let fbFv = clamp(fbPy - 0.5 - f32(fbV0), 0.0, 1.0);
  var fbAcc = vec3f(0.0);
  var fbSun = 0.0;
  var fbW = 0.0;
  usedCount=0u;
  for (var oy = 0; oy <= 1; oy++) {
    let by = select(1.0 - fbFv, fbFv, oy == 1);
    for (var ox = 0; ox <= 1; ox++) {
      let w = select(1.0 - fbFu, fbFu, ox == 1) * by;
      let fbSlot = gi_surface_cache_find_ready_readonly_cell(
        gi_surface_cache_compose_cell(nAxis, fbN, fbU0 + ox, fbV0 + oy),
        axis,
        fbLod
      );
      if (fbSlot >= 0) {
        let uSlot = u32(fbSlot);
        let geom = gi_surface_cache_read_geometry(uSlot);
        let ind = gi_surface_cache_read_indirect(uSlot);
        if (dot(geom.normal, n) >= 0.55 && ind.w >= 0.5) {
          if w>0.0{used[usedCount]=uSlot;usedCount++;}
          fbAcc += max(ind.xyz, vec3f(0.0)) * w;
          fbSun += gi_surface_cache_unpack_sun(gi_surface_cache_sun[uSlot]).x * w;
          fbW += w;
        }
      }
    }
  }
  if (allowBirth) {
    let loc = gi_surface_cache_lookup_or_create(p, n, false);
    if (loc.found) {
      atomicOr(&gi_surface_cache_life[loc.slot], GI_SURFACE_CACHE_QUERIED_BIT | GI_SURFACE_CACHE_DIRECT_BIT);
    }
  }
  if (fbW > 1.0e-4) {
    for(var i=0u;i<usedCount;i++){gi_sc_mark_actual_slot(used[i],GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);}
    let invFb = 1.0 / fbW;
    return vec4f(fbAcc * (invFb * (1.0 / GI_SURFACE_CACHE_PI)), saturate(fbSun * invFb));
  }
  return vec4f(0.0, 0.0, 0.0, -1.0);
}

/** Fast smooth 2x2 macro-lattice SHaRC diffuse indirect + local direct irradiance lookup for 2nd/3rd mirror bounce terminal hits.
 *  When includeLocal == true, folds gi_surface_cache_read_local(slot) from the exact same probed slot (0 extra hash probes)
 *  so local-lit interiors (RectArea/Spot/Point) retain full 2nd-bounce specular energy! */
fn gi_world_indirect_radiance_1tap_ex(p: vec3f, n: vec3f, includeLocal: bool) -> vec4f {
 return gi_world_indirect_radiance_1tap_ex_demand(p,n,includeLocal,false);
}

fn gi_world_indirect_radiance_1tap_ex_demand(p:vec3f,n:vec3f,includeLocal:bool,markDemand:bool)->vec4f{
  let distance = length(p - gi_surface_cache_world.referenceCamera.xyz);
  let ratio = max(distance, GI_SURFACE_CACHE_D0) / GI_SURFACE_CACHE_D0;
  let lod = u32(clamp(floor(log2(ratio)), 0.0, 4.0));
  let axis = gi_surface_cache_axis(n);
  let s = GI_SURFACE_CACHE_S0 * exp2(f32(lod));
  let posCell = p / s;
  let nAxis = axis >> 1u;
  let n0 = i32(floor(select(select(posCell.z, posCell.y, nAxis == 1u), posCell.x, nAxis == 0u)));
  let strideI = select(1, 2, lod == 0u);
  let pxG = select(posCell.x, posCell.y, nAxis == 0u) / f32(strideI);
  let pyG = select(posCell.z, posCell.y, nAxis == 2u) / f32(strideI);
  let u0 = i32(floor(pxG - 0.5));
  let v0 = i32(floor(pyG - 0.5));
  let fu = clamp(pxG - 0.5 - f32(u0), 0.0, 1.0);
  let fv = clamp(pyG - 0.5 - f32(v0), 0.0, 1.0);
  var acc = vec3f(0.0);
  var wSum = 0.0;
  var used:array<u32,4>;var usedCount=0u;
  for (var oy = 0; oy <= 1; oy++) {
    let wy = select(1.0 - fv, fv, oy == 1);
    let cv = (v0 + oy) * strideI;
    for (var ox = 0; ox <= 1; ox++) {
      let w = select(1.0 - fu, fu, ox == 1) * wy;
      let cu = (u0 + ox) * strideI;
      let cand = gi_surface_cache_find_ready_readonly_cell(
        gi_surface_cache_compose_cell(nAxis, n0, cu, cv),
        axis,
        lod
      );
      if (cand >= 0) {
        let uSlot = u32(cand);
        let ind = gi_surface_cache_read_indirect(uSlot);
        if (ind.w >= 0.5) {
          let cw = w * max(saturate(ind.w * 0.1), 0.05);
          var irr = max(ind.xyz, vec3f(0.0));
          if (includeLocal) {
            irr += max(gi_surface_cache_read_local(uSlot).xyz, vec3f(0.0));
          }
          if markDemand&&cw>0.0{used[usedCount]=uSlot;usedCount++;}
          acc += irr * cw;
          wSum += cw;
        }
      }
    }
  }
  if (wSum > 1.0e-4) {
    for(var i=0u;i<usedCount;i++){gi_sc_mark_actual_slot(used[i],GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);}
    return vec4f(acc * ((1.0 / wSum) * (1.0 / GI_SURFACE_CACHE_PI)), 1.0);
  }
  let cand = gi_surface_cache_find_ready_readonly_cell(vec3i(floor(posCell)), axis, lod);
  if (cand >= 0) {
    let uSlot = u32(cand);
    let ind = gi_surface_cache_read_indirect(uSlot);
    if (ind.w >= 0.5) {
      var irr = max(ind.xyz, vec3f(0.0));
      if (includeLocal) {
        irr += max(gi_surface_cache_read_local(uSlot).xyz, vec3f(0.0));
      }
      if markDemand{gi_sc_mark_actual_slot(uSlot,GI_SURFACE_CACHE_QUERIED_BIT|GI_SURFACE_CACHE_DIRECT_BIT);}
      return vec4f(irr * (1.0 / GI_SURFACE_CACHE_PI), 1.0);
    }
  }
  return vec4f(0.0, 0.0, 0.0, -1.0);
}

fn gi_world_indirect_radiance_1tap(p: vec3f, n: vec3f) -> vec4f {
  return gi_world_indirect_radiance_1tap_ex(p, n, false);
}
`;

export const GI_SURFACE_CACHE_LEGACY_OWNER_HELPERS_WGSL=/*wgsl*/`
fn gi_surface_cache_hash2(seed: u32) -> vec2f {
  let a = gi_surface_cache_mix32(seed);
  let b = gi_surface_cache_mix32(seed ^ 0x9e3779b9u);
  return vec2f(f32(a) * (1.0 / 4294967295.0), f32(b) * (1.0 / 4294967295.0));
}

fn gi_surface_cache_cosine_sample(normal: vec3f, xi: vec2f) -> vec3f {
  let r = sqrt(xi.x);
  let phi = 2.0 * GI_SURFACE_CACHE_PI * xi.y;
  let localZ = sqrt(max(0.0, 1.0 - xi.x));
  let up = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(normal.z) < 0.999);
  let tangent = normalize(cross(up, normal));
  let bitangent = cross(normal, tangent);
  return normalize(r * cos(phi) * tangent + r * sin(phi) * bitangent + localZ * normal);
}
`;

export const GI_SURFACE_CACHE_LEGACY_LOOKUP_WGSL=GI_SURFACE_CACHE_LOOKUP_WGSL+"\n"+GI_SURFACE_CACHE_LEGACY_QUERY_WGSL;
export function giLegacySurfaceCacheOwnerWgsl(...args){return giSurfaceCacheOwnerWgsl(...args)+"\n"+GI_SURFACE_CACHE_LEGACY_QUERY_WGSL+"\n"+GI_SURFACE_CACHE_LEGACY_OWNER_HELPERS_WGSL;}
