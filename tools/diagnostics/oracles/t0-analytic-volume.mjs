// T0 analytic & numerical float64 truth oracle for participating media, volumetric fog, god-rays (light shafts),
// physical atmosphere single-scattering, and surface-weather effective-PBR sync with Blender Cycles.
//
// Why this exists:
// Mesh-only T1 Cycles exports (`exportSceneForCycles`) cover opaque/transmissive triangle surfaces, while volumetric
// fog, light shafts, clouds, and procedural surface wetness live outside static triangle meshes. This module provides:
//   1. Closed-form analytic slab truth (`analyticUniformVolumeBeam`) for exact self-calibration;
//   2. IEEE-754 float64 ray-marching physical truth (`integrateVolumeRay`, `analyticVolumeImage`) with exact triangle
//      BVH shadow-shaft occlusion, Beer-Lambert transmittance, and Rayleigh / Henyey-Greenstein / dual-lobe phase
//      functions (independent of engine Froxel / LUT / temporal reprojection approximations);
//   3. Deterministic 3D volume grid export (`exportVolumeGridForCycles`) + wet-surface effective-PBR material mapping
//      (`effectiveWetSurfaceMaterial`) so Blender Cycles `Principled Volume` / `Principled BSDF` hard-syncs 1:1.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { occluded } from "../lib/bvh.mjs";

const FOUR_PI = 4 * Math.PI;

/** Isotropic phase function: 1 / (4 pi). */
export function phaseIsotropic() {
  return 1 / FOUR_PI;
}

/** Rayleigh molecular scattering phase function: 3 / (16 pi) * (1 + cos^2 theta). */
export function phaseRayleigh(cosTheta) {
  return (3 / (16 * Math.PI)) * (1 + cosTheta * cosTheta);
}

/** Henyey-Greenstein aerosol/fog phase function: (1 - g^2) / (4 pi * (1 + g^2 - 2 g cosTheta)^(3/2)). */
export function phaseHenyeyGreenstein(cosTheta, g = 0) {
  if (Math.abs(g) < 1e-7) return 1 / FOUR_PI;
  const g2 = g * g;
  const denom = Math.max(1e-12, 1 + g2 - 2 * g * cosTheta);
  return (1 - g2) / (FOUR_PI * denom * Math.sqrt(denom));
}

/** Cornette-Shanks physical aerosol phase function (reduces to Rayleigh at g = 0). */
export function phaseCornetteShanks(cosTheta, g = 0) {
  const g2 = g * g;
  const num = 3 * (1 - g2) * (1 + cosTheta * cosTheta);
  const den = 2 * (2 + g2) * Math.pow(Math.max(1e-12, 1 + g2 - 2 * g * cosTheta), 1.5);
  return num / (FOUR_PI * den);
}

/** Evaluate a phase descriptor `{ kind: "isotropic"|"rayleigh"|"hg"|"cornette-shanks"|"dual-hg", g?, g2?, weight2? }`. */
export function evaluatePhase(cosTheta, phase = { kind: "hg", g: 0 }) {
  const kind = phase?.kind ?? "hg";
  if (kind === "isotropic") return phaseIsotropic();
  if (kind === "rayleigh") return phaseRayleigh(cosTheta);
  if (kind === "cornette-shanks") return phaseCornetteShanks(cosTheta, phase.g ?? 0);
  if (kind === "dual-hg") {
    const w2 = phase.weight2 ?? 0.25;
    return (1 - w2) * phaseHenyeyGreenstein(cosTheta, phase.g ?? 0.75) + w2 * phaseHenyeyGreenstein(cosTheta, phase.g2 ?? -0.3);
  }
  return phaseHenyeyGreenstein(cosTheta, phase?.g ?? 0);
}

/**
 * Exact closed-form analytic solution for a homogeneous unoccluded medium slab of thickness `distance`:
 *   T = exp(-sigma_t * d)
 *   L_in = sigma_s * p(cosTheta) * E_sun * (1 - exp(-sigma_t * d)) / sigma_t   (or sigma_s * p * E_sun * d as sigma_t -> 0)
 *   L_out = T * L_bg + L_in
 */
export function analyticUniformVolumeBeam({
  distance,
  sigmaS, // [r, g, b] scattering coefficient (m^-1)
  sigmaA = [0, 0, 0], // [r, g, b] absorption coefficient (m^-1)
  sunIrradiance = [1, 1, 1],
  backgroundRadiance = [0, 0, 0],
  cosTheta = 0,
  phase = { kind: "hg", g: 0 },
  ambientIrradiance = [0, 0, 0] // isotropic ambient sky irradiance integrated over 4pi -> * (1 / 4pi) * 4pi = ambientRadiance
}) {
  const p = evaluatePhase(cosTheta, phase);
  const transmittance = [0, 0, 0];
  const inScattering = [0, 0, 0];
  const radiance = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const st = Math.max(0, sigmaS[c] + (sigmaA[c] ?? 0));
    const T = Math.exp(-st * distance);
    const integ = st > 1e-10 ? (1 - T) / st : distance * (1 - 0.5 * st * distance);
    const source = sigmaS[c] * (p * sunIrradiance[c] + (ambientIrradiance[c] ?? 0) / FOUR_PI);
    const Lin = source * integ;
    transmittance[c] = T;
    inScattering[c] = Lin;
    radiance[c] = T * (backgroundRadiance[c] ?? 0) + Lin;
  }
  return { transmittance, inScattering, radiance };
}

/** Standard exponential height fog medium builder: rho(y) = baseDensity * exp(-max(0, y - baseHeight) / falloffHeight). */
export function exponentialHeightFogMedium({
  baseDensity = 0.02,
  baseHeight = 0,
  falloffHeight = 15,
  albedo = [0.9, 0.92, 0.95], // single-scattering albedo = sigma_s / sigma_t
  emission = [0, 0, 0]
} = {}) {
  const invH = 1 / Math.max(falloffHeight, 1e-6);
  return (x, y, z) => {
    const rho = baseDensity * Math.exp(-Math.max(0, y - baseHeight) * invH);
    return {
      sigmaS: [rho * albedo[0], rho * albedo[1], rho * albedo[2]],
      sigmaT: [rho, rho, rho],
      emission
    };
  };
}

/** Trilinearly sample a 3D float density grid `{ bounds: [minX,minY,minZ,maxX,maxY,maxZ], dims: [nx,ny,nz], density, sigmaS, sigmaT }`. */
export function grid3DMedium(grid) {
  const [x0, y0, z0, x1, y1, z1] = grid.bounds;
  const [nx, ny, nz] = grid.dims;
  const baseSigmaT = grid.sigmaT ?? [1, 1, 1];
  const albedo = grid.albedo ?? [0.9, 0.9, 0.9];
  const data = grid.density;
  return (x, y, z) => {
    if (x < x0 || y < y0 || z < z0 || x > x1 || y > y1 || z > z1) {
      return { sigmaS: [0, 0, 0], sigmaT: [0, 0, 0], emission: [0, 0, 0] };
    }
    const fx = Math.max(0, Math.min(nx - 1, ((x - x0) / Math.max(x1 - x0, 1e-9)) * nx - 0.5));
    const fy = Math.max(0, Math.min(ny - 1, ((y - y0) / Math.max(y1 - y0, 1e-9)) * ny - 0.5));
    const fz = Math.max(0, Math.min(nz - 1, ((z - z0) / Math.max(z1 - z0, 1e-9)) * nz - 0.5));
    const ix = Math.floor(fx), iy = Math.floor(fy), iz = Math.floor(fz);
    const ix1 = Math.min(nx - 1, ix + 1), iy1 = Math.min(ny - 1, iy + 1), iz1 = Math.min(nz - 1, iz + 1);
    const wx = fx - ix, wy = fy - iy, wz = fz - iz;
    const at = (a, b, c) => data[(c * ny + b) * nx + a];
    const c00 = at(ix, iy, iz) * (1 - wx) + at(ix1, iy, iz) * wx;
    const c10 = at(ix, iy1, iz) * (1 - wx) + at(ix1, iy1, iz) * wx;
    const c01 = at(ix, iy, iz1) * (1 - wx) + at(ix1, iy, iz1) * wx;
    const c11 = at(ix, iy1, iz1) * (1 - wx) + at(ix1, iy1, iz1) * wx;
    const c0 = c00 * (1 - wy) + c10 * wy;
    const c1 = c01 * (1 - wy) + c11 * wy;
    const rho = Math.max(0, c0 * (1 - wz) + c1 * wz);
    const st = [rho * baseSigmaT[0], rho * baseSigmaT[1], rho * baseSigmaT[2]];
    const ss = [st[0] * albedo[0], st[1] * albedo[1], st[2] * albedo[2]];
    return { sigmaS: ss, sigmaT: st, emission: [0, 0, 0] };
  };
}

/**
 * Float64 numerical physical integrator along a camera ray `origin + t * dir` for `t in [tNear, tFar]`.
 * Uses exact exponential step integration within each segment so uniform segments stay exact to machine precision
 * at ANY step count, and evaluates exact BVH triangle occlusion + optional sun-ray self-extinction for light shafts.
 */
export function integrateVolumeRay({
  origin,
  dir, // unit ray direction from camera into scene
  tNear = 0,
  tFar,
  medium, // (x, y, z) => { sigmaS:[r,g,b], sigmaT:[r,g,b], emission?:[r,g,b] }
  sunDirection = [0, 1, 0], // unit vector TOWARDS the sun
  sunIrradiance = [1, 1, 1],
  ambientIrradiance = [0, 0, 0],
  backgroundRadiance = [0, 0, 0],
  phase = { kind: "hg", g: 0.6 },
  bvh = null,
  shadowRayMaxDistance = 500,
  sunSelfExtinctionSteps = 0,
  sunSelfExtinctionDistance = 40,
  steps = 256
}) {
  const span = Math.max(0, tFar - tNear);
  if (span <= 0) {
    return {
      transmittance: [1, 1, 1],
      inScattering: [0, 0, 0],
      radiance: [...backgroundRadiance]
    };
  }
  const dt = span / steps;
  // Scattering angle theta between incoming light direction (-sunDirection -> scatter point -> -dir to camera):
  // Standard forward scattering: photon travels in direction `-sunDirection` and scatters into `-dir` (towards eye),
  // so cosTheta = dot(-sunDirection, -dir) = dot(sunDirection, dir).
  const cosTheta = dir[0] * sunDirection[0] + dir[1] * sunDirection[1] + dir[2] * sunDirection[2];
  const pVal = evaluatePhase(cosTheta, phase);

  let Tr = 1, Tg = 1, Tb = 1;
  let Lr = 0, Lg = 0, Lb = 0;

  for (let s = 0; s < steps; s++) {
    const t = tNear + (s + 0.5) * dt;
    const px = origin[0] + dir[0] * t;
    const py = origin[1] + dir[1] * t;
    const pz = origin[2] + dir[2] * t;
    const m = medium(px, py, pz);
    const st0 = Math.max(0, m.sigmaT[0]), st1 = Math.max(0, m.sigmaT[1]), st2 = Math.max(0, m.sigmaT[2]);
    if (st0 + st1 + st2 <= 1e-14 && !(m.emission && (m.emission[0] + m.emission[1] + m.emission[2] > 0))) continue;

    let sunVis = 1;
    if (bvh && occluded(bvh, px, py, pz, sunDirection[0], sunDirection[1], sunDirection[2], 1e-4, shadowRayMaxDistance)) {
      sunVis = 0;
    }
    let sunTrans = [1, 1, 1];
    if (sunVis > 0 && sunSelfExtinctionSteps > 0) {
      const sdt = sunSelfExtinctionDistance / sunSelfExtinctionSteps;
      let tau0 = 0, tau1 = 0, tau2 = 0;
      for (let k = 0; k < sunSelfExtinctionSteps; k++) {
        const u = (k + 0.5) * sdt;
        const sm = medium(px + sunDirection[0] * u, py + sunDirection[1] * u, pz + sunDirection[2] * u);
        tau0 += Math.max(0, sm.sigmaT[0]) * sdt;
        tau1 += Math.max(0, sm.sigmaT[1]) * sdt;
        tau2 += Math.max(0, sm.sigmaT[2]) * sdt;
      }
      sunTrans = [Math.exp(-tau0), Math.exp(-tau1), Math.exp(-tau2)];
    }

    const stepT0 = Math.exp(-st0 * dt), stepT1 = Math.exp(-st1 * dt), stepT2 = Math.exp(-st2 * dt);
    const int0 = st0 > 1e-10 ? (1 - stepT0) / st0 : dt;
    const int1 = st1 > 1e-10 ? (1 - stepT1) / st1 : dt;
    const int2 = st2 > 1e-10 ? (1 - stepT2) / st2 : dt;

    const em = m.emission ?? [0, 0, 0];
    const src0 = m.sigmaS[0] * (sunVis * sunTrans[0] * pVal * sunIrradiance[0] + ambientIrradiance[0] / FOUR_PI) + em[0];
    const src1 = m.sigmaS[1] * (sunVis * sunTrans[1] * pVal * sunIrradiance[1] + ambientIrradiance[1] / FOUR_PI) + em[1];
    const src2 = m.sigmaS[2] * (sunVis * sunTrans[2] * pVal * sunIrradiance[2] + ambientIrradiance[2] / FOUR_PI) + em[2];

    Lr += Tr * src0 * int0;
    Lg += Tg * src1 * int1;
    Lb += Tb * src2 * int2;

    Tr *= stepT0;
    Tg *= stepT1;
    Tb *= stepT2;
    if (Tr < 1e-7 && Tg < 1e-7 && Tb < 1e-7) break;
  }

  return {
    transmittance: [Tr, Tg, Tb],
    inScattering: [Lr, Lg, Lb],
    radiance: [
      Tr * backgroundRadiance[0] + Lr,
      Tg * backgroundRadiance[1] + Lg,
      Tb * backgroundRadiance[2] + Lb
    ]
  };
}

/**
 * Evaluate per-pixel volumetric truth over an image or sparse pixel mask given reconstructed surface world positions
 * (or camera rays + maxDist for sky pixels) and opaque surface radiance `surfaceHdr` (3 floats/px).
 */
export function analyticVolumeImage({
  width,
  height,
  cameraPosition,
  rayDirections, // Float32Array(width * height * 3) unit vectors
  rayDistances, // Float32Array(width * height) linear hit distances (or maxRayDistance on sky)
  surfaceHdr = null,
  evalMask = null,
  maxRayDistance = 200,
  options = {}
}) {
  const n = width * height;
  const radiance = new Float32Array(n * 3);
  const transmittance = new Float32Array(n * 3);
  const inScattering = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    if (evalMask && !evalMask[i]) continue;
    const dir = [rayDirections[i * 3], rayDirections[i * 3 + 1], rayDirections[i * 3 + 2]];
    const rawD = rayDistances[i];
    const tFar = rawD > 0 && Number.isFinite(rawD) ? Math.min(rawD, maxRayDistance) : maxRayDistance;
    const bg = surfaceHdr ? [surfaceHdr[i * 3], surfaceHdr[i * 3 + 1], surfaceHdr[i * 3 + 2]] : [0, 0, 0];
    const r = integrateVolumeRay({ ...options, origin: cameraPosition, dir, tNear: 0, tFar, backgroundRadiance: bg });
    for (let c = 0; c < 3; c++) {
      transmittance[i * 3 + c] = r.transmittance[c];
      inScattering[i * 3 + c] = r.inScattering[c];
      radiance[i * 3 + c] = r.radiance[c];
    }
  }
  return { radiance, transmittance, inScattering };
}

/**
 * Export any engine volumetric medium over a world-space AABB into a deterministic 3D float32 grid + JSON descriptor
 * (`eengine-t1-volume-grid-v1`) so Blender Cycles `Principled Volume` renders the identical heterogeneous medium.
 */
export function exportVolumeGridForCycles(outDir, {
  bounds, // [minX, minY, minZ, maxX, maxY, maxZ] in engine world coordinates (Y-up)
  dims = [64, 32, 64],
  medium,
  anisotropy = 0.6,
  albedo = [0.9, 0.92, 0.95]
}) {
  const [x0, y0, z0, x1, y1, z1] = bounds;
  const [nx, ny, nz] = dims;
  const density = new Float32Array(nx * ny * nz);
  let maxDensity = 0;
  for (let iz = 0; iz < nz; iz++) {
    const z = z0 + ((iz + 0.5) / nz) * (z1 - z0);
    for (let iy = 0; iy < ny; iy++) {
      const y = y0 + ((iy + 0.5) / ny) * (y1 - y0);
      for (let ix = 0; ix < nx; ix++) {
        const x = x0 + ((ix + 0.5) / nx) * (x1 - x0);
        const m = medium(x, y, z);
        const rho = (m.sigmaT[0] + m.sigmaT[1] + m.sigmaT[2]) / 3;
        density[(iz * ny + iy) * nx + ix] = rho;
        if (rho > maxDensity) maxDensity = rho;
      }
    }
  }
  const binFile = "volume_density.f32";
  if (outDir) {
    writeFileSync(join(outDir, binFile), Buffer.from(density.buffer));
  }
  const meta = {
    protocol: "eengine-t1-volume-grid-v1",
    coordinateSystem: "engine-world-yup",
    blenderTransformHint: "engine (x, y, z) -> Blender (x, -z, y)",
    bounds,
    dims,
    densityFile: binFile,
    maxDensity,
    albedo,
    anisotropy
  };
  if (outDir) {
    writeFileSync(join(outDir, "volume.json"), JSON.stringify(meta, null, 2));
  }
  return { meta, density };
}

/**
 * Physical effective-PBR transform for dynamic surface wetness / rain water film so Cycles `Principled BSDF`
 * reproduces procedural engine weather overlays 1:1 without manual texture baking:
 * - Porous dielectric base color darkens via internal reflection inside water-filled pores (`porosity` in [0, 1]);
 * - Smooth water film (`IOR = 1.333`) adds a physical clearcoat layer and interpolates micro-roughness down.
 */
export function effectiveWetSurfaceMaterial(baseMaterial, { wetness = 0, porosity = 0.55, filmRoughness = 0.06 } = {}) {
  const w = Math.max(0, Math.min(1, wetness));
  const metal = baseMaterial.metallic ?? 0;
  // Conductors do not absorb water into pores; dielectrics darken proportionally to porosity & wetness.
  const poreDarken = 1 - (1 - metal) * Math.max(0, Math.min(1, porosity)) * 0.65 * w;
  const baseColor = (baseMaterial.baseColor ?? [1, 1, 1]).map((c) => c * poreDarken);
  const baseRough = baseMaterial.roughness ?? 0.5;
  const roughness = baseRough * (1 - 0.5 * w) + filmRoughness * (0.5 * w);
  const clearcoat = Math.max(baseMaterial.clearcoat ?? 0, w);
  const clearcoatRoughness = w > 0.01
    ? (baseMaterial.clearcoatRoughness ?? filmRoughness) * (1 - w) + filmRoughness * w
    : (baseMaterial.clearcoatRoughness ?? 0);
  return {
    ...baseMaterial,
    baseColor,
    roughness,
    clearcoat,
    clearcoatRoughness
  };
}
