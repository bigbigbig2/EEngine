import { PACKED_CAMERA_TYPE } from "../packed_camera.js";
import { GI_SURFACE_CACHE_LOOKUP_WGSL } from "./gi_surface_cache.js";

/** Same actual current C1 receiver resolver in 241 and overflow-only 372. */
export const GI_RECEIVER_CURRENT_GEOMETRY_WGSL = /* wgsl */ `
fn gi_px_probe_full_px(probeTile: vec2i, pm: vec4f, tileU: u32, ext: vec2u) -> vec2f {
  let subCode = u32(max(i32(round(pm.a)) - 1, 0));
  let subPx = vec2u(subCode & 15u, (subCode >> 4u) & 15u);
  let pPx = min(vec2u(max(probeTile, vec2i(0))) * tileU + subPx, max(ext, vec2u(1u)) - vec2u(1u));
  return vec2f(pPx) + vec2f(0.5);
}

fn gi_px_reconstruct_probe_world_pos(pFullCenter: vec2f, pViewDepth: f32, ext: vec2u) -> vec3f {
  let uv = pFullCenter / max(vec2f(ext), vec2f(1.0));
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let h = gi_view_camera.projection_matrix_inverse * vec4f(ndc, 0.5, 1.0);
  let scale = pViewDepth / max(-h.z, 1e-6);
  let viewPos = vec3f(h.x * scale, h.y * scale, -pViewDepth);
  return (gi_view_camera.view_matrix_inverse * vec4f(viewPos, 1.0)).xyz;
}

fn gi_px_depth_to_revz(viewDepth: f32) -> f32 {
  let cz = -gi_view_camera.projection_matrix[2].z * viewDepth + gi_view_camera.projection_matrix[3].z;
  let cw = -gi_view_camera.projection_matrix[2].w * viewDepth + gi_view_camera.projection_matrix[3].w;
  return cz / max(cw, 1.0e-6);
}

`;
export const GI_RECEIVER_CURRENT_BODY_WGSL = /* wgsl */ `
      // Stage 1: C1 3x3 3D tangent-plane gather over 16x16 Screen Probes + quadratic-outlier-immune relief backup.
      let tileF = f32(tileU);
      let pCenter = clamp(vec2i(fullPx / tileU), vec2i(0), probeGrid - vec2i(1));
      let revertEnergyEdge = (gi_px_params.prevGrid.w & 2u) != 0u;
      let maxPlane = select(max(0.04, viewDepth * 0.013), max(0.06, viewDepth * 0.022), revertEnergyEdge);
      let useMidDepthBarrier = gi_px_params.prevGrid.z != 0u && !revertEnergyEdge;
      let curRevZ = select(0.0, gi_px_depth_to_revz(viewDepth), useMidDepthBarrier);
      let pyr0Dims = select(vec2i(1), vec2i(textureDimensions(gi_depth_pyramid, 0)), useMidDepthBarrier);
      let fullToPyr0 = vec2f(pyr0Dims) / max(vec2f(ext), vec2f(1.0));

      var cur_r = vec4f(0.0);
      var cur_g = vec4f(0.0);
      var cur_b = vec4f(0.0);
      var curSky = 0.0;
      var curConf = 0.0;
      var curHistNorm = 0.0;
      var curAllComplete = true;
      var curW = 0.0;

      var lumSum = 0.0;
      var lumSqSum = 0.0;
      var minTapL = 1e30;
      var maxTapL = 0.0;
      var statCnt = 0u;

      var relDc = vec3f(0.0);
      var relSky = 0.0;
      var relConf = 0.0;
      var relW = 0.0;

      var rimDc = vec3f(0.0);
      var rimSky = 0.0;
      var rimConf = 0.0;
      var rimW = 0.0;

      let revertRooflineEdge = (gi_px_params.prevGrid.w & 8u) != 0u;
      let tileReach = select(1.35, 1.32, revertEnergyEdge);
      let invTileReach = 1.0 / (tileF * tileReach);
      let invTileRel = 1.0 / (tileF * 1.95);
      let invTileF = 1.0 / tileF;

      for (var dy = -1; dy <= 1; dy++) {
        for (var dx = -1; dx <= 1; dx++) {
          let at = pCenter + vec2i(dx, dy);
          if any(at < vec2i(0)) || any(at >= probeGrid) { continue; }
          let lxy = at - wgProbeBase;
          let inProbeLds = useProbeLds && all(lxy >= vec2i(0)) && all(lxy < vec2i(4));
          var pm = vec4f(0.0);
          var raw0 = vec4u(0u);
          var raw1 = vec4u(0u);
          var pFullCenter = vec2f(0.0);
          var pWorldPos = vec3f(0.0);
          var pN = vec3f(0.0, 1.0, 0.0);
          var skyConf = vec2f(0.0);
          var relD = 0.0;
          var absDeltaPx = vec2f(0.0);
          var wRelSpat = 0.0;
          if inProbeLds {
            let pSlot = u32(lxy.y) * 4u + u32(lxy.x);
            pm = wg_p_meta[pSlot];
            if pm.a <= 0.0 || pm.b <= 0.0 { continue; }
            relD = abs(pm.b - viewDepth) / max(viewDepth, 0.1);
            if relD >= preFilterRel { continue; }
            let posFx = wg_p_pos_fx[pSlot];
            let normFy = wg_p_norm_fy[pSlot];
            pFullCenter = vec2f(posFx.w, normFy.w);
            absDeltaPx = abs(pFullCenter - fullCenter);
            let dRel = absDeltaPx * invTileRel;
            if any(dRel >= vec2f(1.0)) { continue; }
            let tr2 = vec2f(1.0) - dRel;
            let sr2 = tr2 * tr2 * (vec2f(3.0) - 2.0 * tr2);
            wRelSpat = sr2.x * sr2.y;
            raw0 = wg_p_sh0[pSlot];
            raw1 = wg_p_sh1[pSlot];
            skyConf = unpack2x16float(raw1.z);
            pWorldPos = posFx.xyz;
            pN = normFy.xyz;
          } else {
            pm = textureLoad(gi_probe_meta, at, 0);
            if pm.a <= 0.0 || pm.b <= 0.0 { continue; }
            relD = abs(pm.b - viewDepth) / max(viewDepth, 0.1);
            if relD >= preFilterRel { continue; }
            pFullCenter = gi_px_probe_full_px(at, pm, tileU, ext);
            absDeltaPx = abs(pFullCenter - fullCenter);
            let dRel = absDeltaPx * invTileRel;
            if any(dRel >= vec2f(1.0)) { continue; }
            let tr2 = vec2f(1.0) - dRel;
            let sr2 = tr2 * tr2 * (vec2f(3.0) - 2.0 * tr2);
            wRelSpat = sr2.x * sr2.y;
            raw1 = textureLoad(gi_probe_sh1, at, 0);
            skyConf = unpack2x16float(raw1.z);
            if skyConf.y <= 1e-4 { continue; }
            raw0 = textureLoad(gi_probe_sh0, at, 0);
            pN = gi_probe_oct_decode(pm.xy);
            pWorldPos = gi_px_reconstruct_probe_world_pos(pFullCenter, pm.b, ext);
          }
          let nDot = dot(pN, geoN);
          let deltaP = pWorldPos - worldPos;
          let planeDist = max(abs(dot(deltaP, geoN)), abs(dot(deltaP, pN)));
          let dTile = absDeltaPx * invTileReach;
          let effMaxRel = select(0.14, coplanarMaxRelS1, nDot >= 0.90);
          let canCoplanar = all(dTile < vec2f(1.0)) && nDot > 0.60 && relD < effMaxRel && planeDist < maxPlane;
          let isParallelStep = !revertEnergyEdge && nDot > 0.80 && planeDist > maxPlane * 1.25;
          let canRel = relD < effMaxRel && !isParallelStep && (
            (nDot > 0.35 && (revertEnergyEdge || planeDist <= max(0.14, viewDepth * 0.025))) ||
            (nDot > -0.25 && planeDist <= max(0.35, viewDepth * 0.06))
          );
          if !canCoplanar && !canRel {
            continue;
          }
          let maxDeltaPx = max(absDeltaPx.x, absDeltaPx.y);
          // M3 Roofline: single-load projective Reverse-Z foreground occluder barrier with exact linear planar
          // slopeSlack so 2x2/4x4 pyramid maxReverseZ never falsely rejects coplanar grazing box/pillar probes
          // while staying ~0 on flat walls behind 1 px pillars & 5 cm baffles.
          if useMidDepthBarrier && maxDeltaPx > 4.0 {
            let probeRevZ = gi_px_depth_to_revz(pm.b);
            let revBarrierMul = select(1.015, 1.008, nDot >= 0.92);
            let midFull = (fullCenter + pFullCenter) * 0.5;
            let revSlopePerPx = abs(curRevZ - probeRevZ) / max(length(pFullCenter - fullCenter), 1.0);
            let isCoplanarPair = nDot >= 0.90 && planeDist < maxPlane;
            if !revertRooflineEdge && maxDeltaPx > 14.0 && textureNumLevels(gi_depth_pyramid) > 1u {
              let pyr1Dims = vec2i(textureDimensions(gi_depth_pyramid, 1));
              let midPx1 = clamp(vec2i(midFull * (fullToPyr0 * 0.5)), vec2i(0), max(pyr1Dims - vec2i(1), vec2i(0)));
              let slopeSlack1 = select(0.0, 3.0 * revSlopePerPx, isCoplanarPair);
              if textureLoad(gi_depth_pyramid, midPx1, 1).y > ((curRevZ + probeRevZ) * 0.5 + slopeSlack1) * revBarrierMul {
                continue;
              }
            } else {
              let midPx0 = clamp(vec2i(midFull * fullToPyr0), vec2i(0), pyr0Dims - vec2i(1));
              let slopeSlack0 = select(0.0, 1.5 * revSlopePerPx, isCoplanarPair);
              if textureLoad(gi_depth_pyramid, midPx0, 0).y > ((curRevZ + probeRevZ) * 0.5 + slopeSlack0) * revBarrierMul {
                continue;
              }
              if revertRooflineEdge && maxDeltaPx > 12.0 {
                let q1Px = clamp(vec2i(mix(fullCenter, pFullCenter, 0.3333) * fullToPyr0), vec2i(0), pyr0Dims - vec2i(1));
                let q2Px = clamp(vec2i(mix(fullCenter, pFullCenter, 0.6667) * fullToPyr0), vec2i(0), pyr0Dims - vec2i(1));
                if textureLoad(gi_depth_pyramid, q1Px, 0).y > (mix(curRevZ, probeRevZ, 0.3333) + slopeSlack0) * revBarrierMul ||
                   textureLoad(gi_depth_pyramid, q2Px, 0).y > (mix(curRevZ, probeRevZ, 0.6667) + slopeSlack0) * revBarrierMul {
                  continue;
                }
              }
            }
          }
          let pr = vec4f(unpack2x16float(raw0.x), unpack2x16float(raw0.y));
          let pg = vec4f(unpack2x16float(raw0.z), unpack2x16float(raw0.w));
          let pb = vec4f(unpack2x16float(raw1.x), unpack2x16float(raw1.y));

          // Co-depth relief gather (unbiased geometry-only weight, no quadratic inv-luminance dark bias)
          // and emergency same-object-depth perpendicular rim fallback for <16 px lintels/bevels/slits.
          if canRel {
            let pDc = max(vec3f(pr.x, pg.x, pb.x), vec3f(0.0));
            let wRelD = smoothstep(0.14, 0.01, relD) * exp(-relD * 12.0);
            if nDot > 0.35 && (revertEnergyEdge || planeDist <= max(0.14, viewDepth * 0.025)) {
              let tRelN = saturate((nDot - 0.35) * (1.0 / 0.65));
              let wRelN = tRelN * tRelN;
              let wRelPlane = exp(-planeDist / max(maxPlane * 2.5, 0.12));
              let rw = wRelSpat * wRelD * wRelN * wRelPlane * max(skyConf.y, 0.05);
              relDc += pDc * rw;
              relSky += skyConf.x * (0.5 * rw);
              relConf += skyConf.y * rw;
              relW += rw;
            } else if nDot > -0.25 && planeDist <= max(0.35, viewDepth * 0.06) {
              let wRimPlane = exp(-planeDist / max(maxPlane * 4.0, 0.20));
              let rmw = wRelSpat * wRelD * wRimPlane * max(skyConf.y, 0.05);
              rimDc += pDc * rmw;
              rimSky += skyConf.x * (0.35 * rmw);
              rimConf += skyConf.y * rmw;
              rimW += rmw;
            }
          }

          if !canCoplanar { continue; }
          let t2 = vec2f(1.0) - dTile;
          let s2 = t2 * t2 * (vec2f(3.0) - 2.0 * t2);
          let dNorm = absDeltaPx * invTileF;
          // M3 geometry-adaptive localization: exact C1 Hermite partition-of-unity interpolation across flat
          // coplanar walls & floor/box creases (planeDist-only test so oblique moving walls never trigger a
          // relD cliff or 16x16 polka-dot grid), while keeping sharp 9.3:1 Gaussian localization on curved
          // surfaces, 15 px rib recesses, and louver gaps.
          let flatCoplanarTap = nDot >= 0.98 && planeDist <= maxPlane * 0.6;
          let wSpatM3 = select(
            (t2.x * t2.x) * (t2.y * t2.y) * exp(-1.8 * dot(dNorm, dNorm)),
            s2.x * s2.y,
            flatCoplanarTap
          );
          let wSpat = select(wSpatM3, s2.x * s2.y, revertEnergyEdge);
          let wPlane = smoothstep(maxPlane, maxPlane * 0.15, planeDist);
          let wDepth = smoothstep(effMaxRel, 0.015, relD);
          let tNorm = saturate((nDot - 0.60) * 2.5);
          let wNorm = tNorm * tNorm * tNorm;
          let geoQ = wSpat * wPlane * wDepth * wNorm;
          let w = geoQ * max(skyConf.y, 0.05);
          if w <= 1e-6 { continue; }

          let probeRh = unpack2x16float(raw1.w&0x7fff7fffu);
          curAllComplete=curAllComplete&&(raw1.w&0x80000000u)!=0u&&probeRh.y>=1.0;
          // Card H/M5 V3 exact first-order hemispherical-window dipole transport:
          // shifts the isotropic hemisphere carrier from neighbor normal pN to receiver geoN.
          // Flat wall (geoN == pN): exact 0 delta; curved sphere white furnace: exact 1.000 * L0.
          let dn = geoN - pN;
          cur_r += vec4f(pr.x, pr.yzw + (0.5 * pr.x) * dn) * w;
          cur_g += vec4f(pg.x, pg.yzw + (0.5 * pg.x) * dn) * w;
          cur_b += vec4f(pb.x, pb.yzw + (0.5 * pb.x) * dn) * w;
          curSky += skyConf.x * w;
          curConf += skyConf.y * w;
          curHistNorm += probeRh.y * w;
          curW += w;
          if geoQ >= 0.05 {
            let lum = dot(max(vec3f(pr.x, pg.x, pb.x), vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
            lumSum += lum;
            lumSqSum += lum * lum;
            minTapL = min(minTapL, lum);
            maxTapL = max(maxTapL, lum);
            statCnt += 1u;
          }
        }
      }

      let probeCover = smoothstep(0.0, select(0.004, 0.12, revertEnergyEdge), curW);
      var hasCur = curW > 1e-6;
      if hasCur {
        let inv = 1.0 / curW;
        cur_r *= inv;
        cur_g *= inv;
        cur_b *= inv;
        curSky *= inv;
        curConf *= inv;
        curHistNorm *= inv;
      }

      // Stage 1B: On-screen co-depth relief gather BEFORE any 3D SurfaceCache voxel fallback so thin
      // creases, arch seams, and corbels inherit clean screen-probe GI instead of through-wall voxels.
      if (!hasCur || probeCover < 0.65) && relW > 1e-9 {
        let invR = 1.0 / relW;
        let dc = relDc * invR;
        // M1 2026-12-11: dc is the neighbours' SH l0 (= mean hemisphere radiance / 2), not irradiance. Encode it as
        // the uniform-hemisphere SH (l0, l0 / 2 * n), which reconstructs to 2 l0 = irradiance / pi for both the
        // Geomerics and the exact-at-normal evaluation; the old (l0, 0) read back as l0, half the irradiance (and 0
        // under the exact evaluation). revert.gi-relief-dc (pixel params prevGrid.w bit 0) = old encoding.
        let reliefL1 = select(0.5 * geoN, vec3f(0.0), (gi_px_params.prevGrid.w & 1u) != 0u);
        let rr = vec4f(dc.r, dc.r * reliefL1);
        let rg = vec4f(dc.g, dc.g * reliefL1);
        let rb = vec4f(dc.b, dc.b * reliefL1);
        let rSky = relSky * invR;
        let rConf = clamp((relConf * invR) * 0.65, 0.25, 0.65);
        if !hasCur {
          cur_r = rr;
          cur_g = rg;
          cur_b = rb;
          curSky = rSky;
          curConf = rConf;
          hasCur = true;
        } else {
          let wRel = saturate((0.65 - probeCover) * (1.0 / 0.65));
          cur_r = mix(cur_r, rr, wRel);
          cur_g = mix(cur_g, rg, wRel);
          cur_b = mix(cur_b, rb, wRel);
          curSky = mix(curSky, rSky, wRel);
          curConf = max(curConf, rConf * wRel);
        }
      }

      // Stage 2: Read-only SurfaceCache last-resort blind-spot anchor strictly when BOTH coplanar
      // screen probes AND co-depth relief gather have zero coverage (!hasCur). Never overwrite or
      // spike-clamp probe-covered moving walls with coarse 0.25-0.50 m SurfaceCache voxels (which
      // project to 150-250 px cyan/black blobs and bleed exterior light through thin vaults/corbels).
      var usedWorldFallback = false;
      if !hasCur {
        var worldIrr = GiWorldIrradianceResult(vec3f(0.0), 0.0, false);
        // Never pull static-only SHaRC cells onto moving Plane-2 dynamic meshes (leaks background floor/wall).
        if !isDynReceiver {
          worldIrr = gi_world_irradiance(worldPos, geoN);
        }
        if worldIrr.ready {
          let wDc = worldIrr.diffuse * curScale;
          cur_r = vec4f(wDc.r * 0.5, wDc.r * 0.25 * geoN);
          cur_g = vec4f(wDc.g * 0.5, wDc.g * 0.25 * geoN);
          cur_b = vec4f(wDc.b * 0.5, wDc.b * 0.25 * geoN);
          curSky = 0.0;
          curConf = 0.45 * worldIrr.coverage;
          hasCur = true;
          usedWorldFallback = true;
        } else if rimW > 1e-6 {
          // Stage 2B last-resort co-depth perpendicular rim healer for <16 px lintels, bevels, and slits
          // when neither coplanar probes nor SurfaceCache have coverage (prevents 0.002 pure-black blocks).
          let invRm = 1.0 / rimW;
          let dc = rimDc * invRm;
          let rimL1 = select(0.5 * geoN, vec3f(0.0), (gi_px_params.prevGrid.w & 1u) != 0u);
          cur_r = vec4f(dc.r, dc.r * rimL1);
          cur_g = vec4f(dc.g, dc.g * rimL1);
          cur_b = vec4f(dc.b, dc.b * rimL1);
          curSky = rimSky * invRm;
          curConf = clamp((rimConf * invRm) * 0.45, 0.20, 0.45);
          hasCur = true;
        }
      }

`;
// Current-only spill uses direct immutable probe products. Remove the optional
// workgroup cache branch only; exact source fields, plane test and fallback stay.
function directCurrentBody():string {
 let s=GI_RECEIVER_CURRENT_BODY_WGSL;
 const a=s.indexOf("          let lxy = at - wgProbeBase;"),b=s.indexOf("          var pm =",a);
 if(a<0||b<0)throw new Error("GI current source LDS boundary changed");
 s=s.slice(0,a)+s.slice(b);
 const c=s.indexOf("          if inProbeLds {"),d=s.indexOf("          } else {",c),e=s.indexOf("          }\n          let nDot",d);
 if(c<0||d<0||e<0)throw new Error("GI current source direct body boundary changed");
 return s.slice(0,c)+s.slice(d+"          } else {\n".length,e)+s.slice(e+"          }\n".length);
}
// Production half-res spill resolver: immutable probe facts are shared per
// exact 8x8 half-resolution tile. Every participating receiver retains its
// independent plane/depth/visibility test and weights; only identical reads,
// oct decoding and world-position reconstruction are shared. The caller must
// invoke preload uniformly before any early return (or select direct mode).
const GI_RECEIVER_SPILL_PROBE_LDS_WGSL = /* wgsl */ `
var<workgroup> wg_p_meta: array<vec4f,16>;
var<workgroup> wg_p_sh0: array<vec4u,16>;
var<workgroup> wg_p_sh1: array<vec4u,16>;
var<workgroup> wg_p_pos_fx: array<vec4f,16>;
var<workgroup> wg_p_norm_fy: array<vec4f,16>;
var<workgroup> wg_p_spill_ready:u32;
fn gi_receiver_current_preload(wg:vec2u,lid:u32,spillGroup:bool){
  let tileU=max(gi_px_params.pixelGrid.w,1u);
  let ext=gi_px_params.dims.xy;
  let probeGrid=vec2i(gi_px_params.dims.zw);
  // One half-res 8x8 tile maps to one full-res 16x16 probe tile.
  // A future different lattice retains the direct source path.
  let eligible=spillGroup&&gi_px_params.pixelGrid.z==2u&&tileU==16u&&(gi_px_params.prevGrid.w&16u)==0u&&
    all(gi_px_params.pixelGrid.xy==((ext+vec2u(1u))>>vec2u(1u)));
  if lid==0u {wg_p_spill_ready=u32(eligible);}
  if eligible&&lid<9u{
    let local=vec2u(lid%3u,lid/3u);
    let slot=local.y*4u+local.x;
    let at=vec2i(wg)+vec2i(local)-vec2i(1);
    var pm=vec4f(0.0);var raw0=vec4u(0u);var raw1=vec4u(0u);
    var posFx=vec4f(0.0);var normFy=vec4f(0.0,1.0,0.0,0.0);
    if all(at>=vec2i(0))&&all(at<probeGrid){
      pm=textureLoad(gi_probe_meta,at,0);
      if pm.a>0.0&&pm.b>0.0{
        raw1=textureLoad(gi_probe_sh1,at,0);
        if unpack2x16float(raw1.z).y>1e-4{
          raw0=textureLoad(gi_probe_sh0,at,0);
          let center=gi_px_probe_full_px(at,pm,tileU,ext);
          let world=gi_px_reconstruct_probe_world_pos(center,pm.b,ext);
          posFx=vec4f(world,center.x);
          normFy=vec4f(gi_probe_oct_decode(pm.xy),center.y);
        }else{pm.a=0.0;}
      }
    }
    wg_p_meta[slot]=pm;wg_p_sh0[slot]=raw0;wg_p_sh1[slot]=raw1;
    wg_p_pos_fx[slot]=posFx;wg_p_norm_fy[slot]=normFy;
  }
  workgroupBarrier();
}
`;
export function giReceiverCurrentOnlyWgsl(sharedProbeFacts=false):string {
 return /* wgsl */ `
${GI_SURFACE_CACHE_LOOKUP_WGSL.replaceAll("@group(1)","@group(2)")}
${PACKED_CAMERA_TYPE.wgsl_declaration}
struct GiPixelDenoiseParams {
 dims:vec4u,pixelGrid:vec4u,flags:vec4u,prevGrid:vec4u,prevViewProjection:mat4x4f,exposureScale:vec4f,
}
@group(3) @binding(0) var<uniform> gi_px_params:GiPixelDenoiseParams;
@group(3) @binding(1) var<uniform> gi_view_camera:CommandEncoder;
@group(3) @binding(2) var gi_probe_sh0:texture_2d<u32>;
@group(3) @binding(3) var gi_probe_sh1:texture_2d<u32>;
@group(3) @binding(4) var gi_probe_meta:texture_2d<f32>;
@group(3) @binding(5) var gi_depth_pyramid:texture_2d<f32>;
${GI_RECEIVER_CURRENT_GEOMETRY_WGSL}
fn gi_probe_oct_decode(e:vec2f)->vec3f {return native_gi_oct_decode(e);}
${sharedProbeFacts?GI_RECEIVER_SPILL_PROBE_LDS_WGSL:""}
struct GiSpilledCurrent {r:vec4f,g:vec4f,b:vec4f,vis:vec4f,valid:f32,}
fn gi_spill_round4(v:vec4f)->vec4f {let q=clamp(v,vec4f(-65000.0),vec4f(65000.0));return vec4f(unpack2x16float(pack2x16float(q.xy)),unpack2x16float(pack2x16float(q.zw)));}
fn gi_receiver_current_only(fullPx:vec2u,worldPos:vec3f,viewDepth:f32,geoN:vec3f,isDynReceiver:bool)->GiSpilledCurrent {
 let ext=gi_px_params.dims.xy;
 let tileU=max(gi_px_params.pixelGrid.w,1u);
 let probeGrid=vec2i(gi_px_params.dims.zw);
 let fullCenter=vec2f(fullPx)+vec2f(.5);
 let toCamDelta=gi_view_camera.view_matrix_inverse[3].xyz-worldPos;
 let toCamLen=length(toCamDelta);
 let cosViewN=select(1.0,abs(dot(geoN,toCamDelta/toCamLen)),toCamLen>1e-5);
 let coplanarMaxRelS1=clamp(0.14/max(cosViewN,0.28),0.14,0.50);
 let preFilterRel=max(0.18,coplanarMaxRelS1);
 let curScale=clamp(select(1.0,gi_px_params.exposureScale.x,gi_px_params.exposureScale.x>0.0),1e-4,1e4);
 ${sharedProbeFacts?`let useProbeLds=wg_p_spill_ready!=0u;
 let wgProbeBase=vec2i(fullPx/tileU)-vec2i(1);
 ${GI_RECEIVER_CURRENT_BODY_WGSL}`:directCurrentBody()}
 if !hasCur {return GiSpilledCurrent(vec4f(0.0),vec4f(0.0),vec4f(0.0),vec4f(0.002,0.0,0.0,0.0),0.0);}
 // Same current-only history branch, exact existing half publication measure.
 let resp=gi_px_params.flags.y;
 let reactive=max(select(0.0,select(.45,.15,resp>=2u),resp!=0u),.40);
 let sc=unpack2x16float(pack2x16float(vec2f(clamp(curSky,0.0,1.0),clamp(curConf,0.0,1.0))));
 let rh=unpack2x16float(pack2x16float(vec2f(reactive,1.0/f32(max(gi_px_params.flags.z,1u)))));
 return GiSpilledCurrent(gi_spill_round4(cur_r/curScale),gi_spill_round4(cur_g/curScale),gi_spill_round4(cur_b/curScale),vec4f(sc.x,rh.x,rh.y,sc.y),select(0.0,1.0,sc.y>1e-4));
}
`;
}
