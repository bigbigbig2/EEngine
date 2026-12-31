/**
 * Dedicated G2 screen-space HiZ raymarcher (`gi_screen_trace`) and depth-gradient
 * surface normal reconstruction (`gi_screen_surface_normal`).
 *
 * Kept intentionally separate from `sssr_intersect.ts::sssr_march` (design §3.3 &
 * G2 pre-work experiment B1):
 *   - Diffuse hemisphere rays have ~30-50% toward-camera rays (`direction.z > 0` in
 *     Reverse-Z). `sssr_march` only intersects `direction.z < 0` and immediately flags
 *     a foreground backface crossing as a valid hit.
 *   - `gi_screen_trace` (Strategy 2) clips rays against the near plane, tracks the
 *     unoccluded prefix `t_last_clear`, rejects all `direction.z > 0` foreground
 *     crossings, and hands off safely from `t_last_clear` to `gi_world_trace`
 *     (0 foreground backface false hits, 0 thin-wall tunneling on 1650 Ti Sponza).
 */

/** Raw and final codes are deliberately independent: raw hit may be rejected
 * by the real geometric/dynamic consumer. Only world queue entries carry this
 * compact audit word; screen hits retain their exact float distance ABI. */
export const GI_SCREEN_REASON = Object.freeze({hit:0,invalidProjection:1,offscreen:2,budget:3,selfExit:4,thicknessNear:5,thicknessFar:6,toward:7,noSurface:8,grazing:9,dynamic:10,nearClip:11,rangeEnd:12} as const);
export function decodeGiScreenMiss(word:number) {
  return {raw:word&255,final:(word>>>8)&255,steps:(word>>>16)&255,selfAdvance:word>>>24};
}
export const GI_SCREEN_TRACE_WGSL = /* wgsl */ `
struct GiScreenHit {
  hit: bool,
  hitPixel: vec2i,
  hitZ: f32,
  missReason: u32, // raw classifier; final qualification happens at consumer
  steps: u32,
  selfAdvance: u32,
  safeWorldOrigin: vec3f,
}

fn gi_screen_project(worldPos: vec3f, vp: mat4x4f) -> vec4f {
  let clip = vp * vec4f(worldPos, 1.0);
  if abs(clip.w) <= 1e-7 {
    return vec4f(0.0, 0.0, 0.0, -1.0);
  }
  let ndc = clip.xyz / clip.w;
  return vec4f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5, ndc.z, clip.w);
}

fn gi_screen_unproject(uv: vec2f, z: f32, invVP: mat4x4f) -> vec3f {
  let clip = invVP * vec4f(uv.x * 2.0 - 1.0, (1.0 - uv.y) * 2.0 - 1.0, z, 1.0);
  return clip.xyz / clip.w;
}

fn gi_screen_linear_depth(z: f32, invProj: mat4x4f) -> f32 {
  let cz = fma(invProj[2].z, z, invProj[3].z);
  let cw = fma(invProj[2].w, z, invProj[3].w);
  return abs(cz / cw);
}

fn gi_screen_depth_at_mip(
  cell: vec2i,
  mip: i32,
  fullDepth: texture_depth_2d,
  nearestDepth: texture_2d<f32>
) -> f32 {
  if mip == 0 {
    return textureLoad(fullDepth, cell, 0);
  }
  return textureLoad(nearestDepth, cell, mip - 1).y;
}

/** Reconstructs a world-space geometric surface normal from the 4-neighbour depth
 * gradient at a screen-space hit pixel (design §3.3), oriented to face the camera. */
fn gi_screen_surface_normal(
  px: vec2i,
  zCenter: f32,
  worldPos: vec3f,
  ext: vec2i,
  invVP: mat4x4f,
  cameraWorld: vec3f,
  fullDepth: texture_depth_2d
) -> vec3f {
  let pxR = min(px + vec2i(1, 0), ext - vec2i(1));
  let pxL = max(px - vec2i(1, 0), vec2i(0));
  let pxD = min(px + vec2i(0, 1), ext - vec2i(1));
  let pxU = max(px - vec2i(0, 1), vec2i(0));
  let zR = textureLoad(fullDepth, pxR, 0);
  let zL = textureLoad(fullDepth, pxL, 0);
  let zD = textureLoad(fullDepth, pxD, 0);
  let zU = textureLoad(fullDepth, pxU, 0);
  let useR = zR > 0.0 && (zL <= 0.0 || abs(zR - zCenter) <= abs(zCenter - zL));
  let useD = zD > 0.0 && (zU <= 0.0 || abs(zD - zCenter) <= abs(zCenter - zU));
  let hPx = select(pxL, pxR, useR);
  let vPx = select(pxU, pxD, useD);
  let hZ = select(zL, zR, useR);
  let vZ = select(zU, zD, useD);
  if hZ <= 0.0 || vZ <= 0.0 {
    return normalize(cameraWorld - worldPos);
  }
  let pH = gi_screen_unproject((vec2f(hPx) + 0.5) / vec2f(ext), hZ, invVP);
  let pV = gi_screen_unproject((vec2f(vPx) + 0.5) / vec2f(ext), vZ, invVP);
  var ddx = pH - worldPos;
  if !useR { ddx = -ddx; }
  var ddy = pV - worldPos;
  if !useD { ddy = -ddy; }
  var n = cross(ddy, ddx);
  if dot(n, n) < 1e-12 {
    return normalize(cameraWorld - worldPos);
  }
  n = normalize(n);
  if dot(n, cameraWorld - worldPos) < 0.0 {
    n = -n;
  }
  return n;
}

/** Hierarchical Reverse-Z screen trace (Strategy 2):
 * Returns a screen hit only when a front-facing surface within thickness tolerance is
 * confirmed; otherwise returns \`hit = false\` with \`safeWorldOrigin\` at \`t_last_clear\`
 * ready for \`gi_world_trace\` handoff. */
fn gi_screen_trace(
  worldOrigin: vec3f,
  worldDir: vec3f,
  maxDistance: f32,
  ext: vec2u,
  maxMip: i32,
  viewMatrix: mat4x4f,
  vpMatrix: mat4x4f,
  invVPMatrix: mat4x4f,
  invProjMatrix: mat4x4f,
  fullDepth: texture_depth_2d,
  nearestDepth: texture_2d<f32>,
  tightThickness: bool
) -> GiScreenHit {
  var hitFlag = false;
  var hitPixel = vec2i(-1);
  var hitZ = 0.0;
  var missReason = 1u;
  var steps = 0u;
  var selfAdvance = 0u;
  var safeWorldOrigin = worldOrigin;

  let viewOrigin = (viewMatrix * vec4f(worldOrigin, 1.0)).xyz;
  let viewDir = (viewMatrix * vec4f(worldDir, 0.0)).xyz;
  // Adaptive screen HiZ range (Wave 3): resolves 50-70% of hemisphere rays on-screen at 35-80 m
  // without needing WRC, eliminating far-aisle dark cliffs in Warehouse/Bistro.
  var endDist = min(maxDistance, max(16.0, abs(viewOrigin.z) * 0.65));
  var canMarch = true;
  if viewDir.z > 1e-5 {
    // Ray moves toward camera (view -Z is forward): clip before near plane.
    if viewOrigin.z >= -0.15 {
      canMarch = false;
    } else {
      endDist = min(endDist, (-0.08 - viewOrigin.z) / viewDir.z * 0.95);
      if endDist <= 0.1 {
        canMarch = false;
      }
    }
  }
  if !canMarch { missReason = 11u; }
  var lastClearScreenT = 0.0;
  var origin = vec3f(0.0);
  var direction = vec3f(0.0);
  if canMarch {
    let p0 = gi_screen_project(worldOrigin, vpMatrix);
    let p1 = gi_screen_project(worldOrigin + worldDir * endDist, vpMatrix);
    origin = p0.xyz;
    direction = p1.xyz - p0.xyz;
    if p0.w > 0.0 && p1.w > 0.0 &&
        all(origin.xy > vec2f(0.0)) && all(origin.xy < vec2f(1.0)) &&
        origin.z > 0.0 && origin.z < 1.0 && !all(abs(direction.xy) < vec2f(1e-7)) {
      let dims0 = vec2f(ext);
      let invDims0 = vec2f(1.0) / dims0;
      let hasDirX = abs(direction.x) > 1e-9;
      let hasDirY = abs(direction.y) > 1e-9;
      let hasDirZ = direction.z < -1e-9;
      let invDirX = select(0.0, 1.0 / direction.x, hasDirX);
      let invDirY = select(0.0, 1.0 / direction.y, hasDirY);
      let invDirZ = select(0.0, 1.0 / direction.z, hasDirZ);
      let floorOff = select(vec2f(1.0), vec2f(0.0), direction.xy < vec2f(0.0));
      let uvOff = (0.005 * invDims0) * select(vec2f(1.0), vec2f(-1.0), direction.xy < vec2f(0.0));
      let initPlane = (floor(origin.xy * dims0) + floorOff) * invDims0 + uvOff;
      var tInit = vec2f(1e30);
      if hasDirX { tInit.x = (initPlane.x - origin.x) * invDirX; }
      if hasDirY { tInit.y = (initPlane.y - origin.y) * invDirY; }
      var dist = max(min(tInit.x, tInit.y), 0.0);
      var pos = origin + direction * dist;
      var mip = select(0, min(1, maxMip), abs(viewOrigin.z) > 10.0);
      let towardCamera = direction.z > 0.0;
      let spanPx = max(abs(direction.x) * dims0.x, abs(direction.y) * dims0.y);
      let baseSteps = select(24u, 12u, towardCamera);
      let maxSteps = select(
        select(baseSteps, select(12u, 8u, towardCamera), maxDistance <= 1.2),
        0u,
        spanPx < 2.0
      );
      let nearestMip0Dims = textureDimensions(nearestDepth, 0);
      let invNearestMip0Dims = vec2f(1.0) / max(vec2f(nearestMip0Dims), vec2f(1.0));

      missReason = select(3u, 12u, spanPx < 2.0); // exhausted iteration count unless an explicit exit below
      for (var iter = 0u; iter < maxSteps; iter++) {
        if !all(pos.xy > vec2f(0.0)) || !all(pos.xy < vec2f(1.0)) ||
            pos.z <= 0.0 || pos.z >= 1.0 || dist >= 1.0 {
          missReason = select(2u, 12u, dist >= 1.0);
          break;
        }
        steps += 1u;
        let mipShift = u32(max(mip - 1, 0));
        let mipDims = select(max(nearestMip0Dims >> vec2u(mipShift), vec2u(1u)), ext, mip == 0);
        let mipDimsF = vec2f(mipDims);
        let invMipDimsF = select(min(invNearestMip0Dims * f32(1u << mipShift), vec2f(1.0)), invDims0, mip == 0);
        let cellF = pos.xy * mipDimsF;
        let cell = clamp(vec2i(cellF), vec2i(0), vec2i(mipDims) - vec2i(1));
        let surfZ = gi_screen_depth_at_mip(cell, mip, fullDepth, nearestDepth);
        let xyPlane = (floor(cellF) + floorOff) * invMipDimsF + uvOff;
        var inter = vec3f(1e30);
        if hasDirX { inter.x = (xyPlane.x - origin.x) * invDirX; }
        if hasDirY { inter.y = (xyPlane.y - origin.y) * invDirY; }
        if hasDirZ && surfZ > 0.0 {
          inter.z = (surfZ - origin.z) * invDirZ;
        }
        let nearest = min(min(inter.x, inter.y), inter.z);
        let above = surfZ < pos.z;
        let skipped = (bitcast<u32>(nearest) != bitcast<u32>(inter.z)) && above;
        if above {
          lastClearScreenT = dist;
          dist = nearest;
          pos = origin + direction * dist;
        }
        if skipped {
          mip = min(mip + 1, maxMip);
        } else {
          if mip == 0 {
            if towardCamera {
              // Moving toward camera and crossed a foreground pixel: never accept a single-depth
              // backface hit; hand off safely to SDF from t_last_clear.
              missReason = 7u;
              break;
            }
            let deltaPx = abs(pos.xy - origin.xy) * dims0;
            if surfZ > 0.0 && any(deltaPx >= vec2f(2.0)) {
              let linRay = gi_screen_linear_depth(pos.z, invProjMatrix);
              let linSurf = gi_screen_linear_depth(surfZ, invProjMatrix);
              let thickTol = select(max(0.15, 0.04 * linSurf), max(0.04, 0.015 * linSurf), tightThickness);
              if abs(linRay - linSurf) <= thickTol {
                hitFlag = true;
                hitPixel = cell;
                hitZ = surfZ;
                missReason = 0u;
                break;
              }
              missReason = select(5u, 6u, linRay > linSurf);
            } else if !any(deltaPx >= vec2f(2.0)) {
              // Still inside the 2-px self-intersection guard around origin: advance across this pixel
              // instead of prematurely aborting Screen HiZ on iteration 0.
              let stepT = min(inter.x, inter.y);
              if stepT > dist + 1e-6 && stepT < 1.0 {
                selfAdvance += 1u;
                dist = stepT;
                pos = origin + direction * dist;
                continue;
              }
              missReason = 4u;
            } else {
              missReason = 8u;
            }
            break;
          }
          mip--;
        }
      }
      if !hitFlag && lastClearScreenT > 0.0 {
        let pClear = gi_screen_unproject(
          clamp(origin.xy + direction.xy * lastClearScreenT, vec2f(0.001), vec2f(0.999)),
          clamp(origin.z + direction.z * lastClearScreenT, 1e-5, 0.9999),
          invVPMatrix
        );
        safeWorldOrigin = worldOrigin + worldDir * min(length(pClear - worldOrigin), endDist * 0.5);
      }
    }
  }
  return GiScreenHit(hitFlag, hitPixel, hitZ, missReason, steps, selfAdvance, safeWorldOrigin);
}
`;
