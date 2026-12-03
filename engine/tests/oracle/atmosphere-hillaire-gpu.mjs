import assert from "node:assert/strict";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCameraState } from "../../.test-dist/render/GPUCameraState.js";
import { AtmosphereView } from "../../.test-dist/render/environment/AtmosphereView.js";
import { PhysicalEnvironmentRuntime } from "../../.test-dist/render/environment/PhysicalEnvironmentRuntime.js";
import {
  DEFAULT_ATMOSPHERE_OPTICAL_PROFILE,
  PhysicalEnvironmentInput,
} from "../../.test-dist/render/environment/PhysicalEnvironmentState.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../../.test-dist/shaders/atmosphere/runtime.js";
import { atmosphereCelestialWgsl } from "../../.test-dist/shaders/atmosphere/celestial.js";

const PI = Math.PI;
const SKY_RADIANCE_TO_LUMINANCE = [114974.916437, 71305.954816, 65310.548555];
const ATMOSPHERE_LUMINANCE_SCALE = 0.000013207021769386792;
const LUNAR_BASE_SCALE = 0.05;
const LUNAR_SPECTRUM_TINT = [0.88, 0.95, 1.08];

function raySphereNearest(r, mu, sphereRadius) {
  const b = r * mu;
  const c = r * r - sphereRadius * sphereRadius;
  const d = b * b - c;
  if (d < 0) return -1;
  const s = Math.sqrt(d);
  const t0 = -b - s;
  if (t0 >= 0) return t0;
  const t1 = -b + s;
  return t1 >= 0 ? t1 : -1;
}

function rayAtmosphereExit(r, mu, bottomR, topR) {
  const hitGround = r * r * (mu * mu - 1) + bottomR * bottomR >= 0 && mu < 0;
  if (hitGround) {
    return Math.max(0, -r * mu - Math.sqrt(Math.max(0, r * r * (mu * mu - 1) + bottomR * bottomR)));
  }
  return Math.max(0, -r * mu + Math.sqrt(Math.max(0, r * r * (mu * mu - 1) + topR * topR)));
}

function sampleMedium(altitudeKm, opt) {
  const h = Math.max(0, altitudeKm);
  const rayD = Math.exp(-h / opt.rayleighScaleHeightKm);
  const mieD = Math.exp(-h / opt.mieScaleHeightKm);
  const ozoneD = Math.max(0, Math.min(1, 1 - Math.abs(h - 25.0) / 15.0));
  const rayS = opt.rayleighScattering.map((v) => v * rayD);
  const mieS = opt.mieScattering.map((v) => v * mieD);
  const mieE = opt.mieExtinction.map((v) => v * mieD);
  const ozA = opt.ozoneAbsorption.map((v) => v * ozoneD);
  const extinction = [0, 1, 2].map((c) => rayS[c] + mieE[c] + ozA[c]);
  return { rayS, mieS, extinction };
}

/** Independent double-precision CPU Beer-Lambert transmittance integral to TOA. */
function cpuTransmittanceToTop(radiusKm, mu, opt, steps = 256) {
  const dist = Math.max(
    0,
    -radiusKm * mu + Math.sqrt(Math.max(0, radiusKm * radiusKm * (mu * mu - 1) + opt.topRadiusKm * opt.topRadiusKm))
  );
  const dt = dist / steps;
  const od = [0, 0, 0];
  for (let i = 0; i < steps; i++) {
    const t = (i + 0.5) * dt;
    const ri = Math.sqrt(radiusKm * radiusKm + t * t + 2 * radiusKm * mu * t);
    const med = sampleMedium(ri - opt.bottomRadiusKm, opt);
    for (let c = 0; c < 3; c++) od[c] += med.extinction[c] * dt;
  }
  return od.map((v) => Math.exp(-v));
}

function rayleighPhase(cosTheta) {
  return (3 / (16 * PI)) * (1 + cosTheta * cosTheta);
}

function cornetteShanksMiePhase(g, cosTheta) {
  const g2 = g * g;
  const num = 3 * (1 - g2) * (1 + cosTheta * cosTheta);
  const denom = 8 * PI * (2 + g2) * Math.pow(Math.max(1e-5, 1 + g2 - 2 * g * cosTheta), 1.5);
  return num / denom;
}

/**
 * Independent double-precision CPU single-scattering + multi-scattering-bounded sky reference.
 * Multi-scattering is sampled from GPU MultiScattering table values passed in OR approximated analytically
 * only for single-scatter baseline comparison; here we compute exact double-precision single-scattering
 * plus isotropic multi-scattering using the exact same Hillaire geometric-series energy equation on CPU.
 */
function cpuMultiScatterAt(altitudeKm, sunCos, opt) {
  // 64-direction Fibonacci sphere quadrature (exact CPU twin of Hillaire MultiScattering pass).
  const r = opt.bottomRadiusKm + Math.max(0.001, altitudeKm);
  const lum = [0, 0, 0];
  const fms = [0, 0, 0];
  const nDirs = 64;
  const goldenAngle = PI * (3 - Math.sqrt(5));
  const sunDir = [Math.sqrt(Math.max(0, 1 - sunCos * sunCos)), sunCos, 0];
  for (let i = 0; i < nDirs; i++) {
    const y = 1 - ((i + 0.5) * 2) / nDirs;
    const rad = Math.sqrt(Math.max(0, 1 - y * y));
    const phi = goldenAngle * i;
    const dir = [Math.cos(phi) * rad, y, Math.sin(phi) * rad];
    const mu = dir[1];
    const hitGround = raySphereNearest(r, mu, opt.bottomRadiusKm) >= 0;
    const tMax = rayAtmosphereExit(r, mu, opt.bottomRadiusKm, opt.topRadiusKm);
    const steps = 20;
    const dt = tMax / steps;
    const throughput = [1, 1, 1];
    const l2 = [0, 0, 0];
    const f2 = [0, 0, 0];
    for (let s = 0; s < steps; s++) {
      const t = (s + 0.5) * dt;
      const px = dir[0] * t;
      const py = r + dir[1] * t;
      const pz = dir[2] * t;
      const ri = Math.hypot(px, py, pz);
      const med = sampleMedium(ri - opt.bottomRadiusKm, opt);
      const scatter = [0, 1, 2].map((c) => med.rayS[c] + med.mieS[c]);
      const upx = px / ri;
      const upy = py / ri;
      const upz = pz / ri;
      const muSun = upx * sunDir[0] + upy * sunDir[1] + upz * sunDir[2];
      const groundOccluded = raySphereNearest(ri, muSun, opt.bottomRadiusKm) >= 0;
      const transSun = groundOccluded ? [0, 0, 0] : cpuTransmittanceToTop(ri, muSun, opt, 32);
      const sampleT = med.extinction.map((e) => Math.exp(-e * dt));
      for (let c = 0; c < 3; c++) {
        const sc = scatter[c];
        const e = Math.max(med.extinction[c], 1e-7);
        const sInt = (sc - sc * sampleT[c]) / e;
        f2[c] += throughput[c] * sInt;
        const msIn = sc * (1 / (4 * PI)) * transSun[c];
        const lInt = (msIn - msIn * sampleT[c]) / e;
        l2[c] += throughput[c] * lInt;
        throughput[c] *= sampleT[c];
      }
    }
    if (hitGround) {
      const px = dir[0] * tMax;
      const py = r + dir[1] * tMax;
      const pz = dir[2] * tMax;
      const ri = Math.hypot(px, py, pz);
      const muSun = (px * sunDir[0] + py * sunDir[1] + pz * sunDir[2]) / ri;
      if (muSun > 0) {
        const transSun = cpuTransmittanceToTop(ri, muSun, opt, 32);
        for (let c = 0; c < 3; c++) {
          l2[c] += throughput[c] * transSun[c] * muSun * (opt.groundAlbedo[c] / PI);
        }
      }
    }
    for (let c = 0; c < 3; c++) {
      lum[c] += l2[c] / nDirs;
      fms[c] += f2[c] / nDirs;
    }
  }
  return [0, 1, 2].map((c) => lum[c] / Math.max(1 - fms[c], 1e-4));
}

/** Independent double-precision CPU sky radiance reference along a view ray (matching Hillaire 2020 luminance units). */
function buildCpuMultiScatterTable(opt) {
  const nAlt = 8;
  const nMu = 12;
  const table = Array.from({ length: nAlt }, (_, ia) => {
    const altKm = (ia / (nAlt - 1)) * (opt.topRadiusKm - opt.bottomRadiusKm);
    return Array.from({ length: nMu }, (_, im) => {
      const sunCos = -1 + (2 * im) / (nMu - 1);
      return cpuMultiScatterAt(altKm, sunCos, opt);
    });
  });
  return (altKm, sunCos) => {
    const u = Math.max(0, Math.min(1, (sunCos + 1) * 0.5)) * (nMu - 1);
    const v = Math.max(0, Math.min(1, altKm / (opt.topRadiusKm - opt.bottomRadiusKm))) * (nAlt - 1);
    const i0 = Math.min(nMu - 2, Math.floor(u));
    const j0 = Math.min(nAlt - 2, Math.floor(v));
    const fu = u - i0;
    const fv = v - j0;
    const out = [0, 0, 0];
    for (let c = 0; c < 3; c++) {
      const a = table[j0][i0][c] * (1 - fu) + table[j0][i0 + 1][c] * fu;
      const b = table[j0 + 1][i0][c] * (1 - fu) + table[j0 + 1][i0 + 1][c] * fu;
      out[c] = a * (1 - fv) + b * fv;
    }
    return out;
  };
}

function cpuSkyRadiance(altitudeKm, viewDir, sunDir, sunIrradiance, opt, getMs, steps = 96) {
  const r0 = opt.bottomRadiusKm + Math.max(0.001, altitudeKm);
  const muView = viewDir[1];
  const tMax = rayAtmosphereExit(r0, muView, opt.bottomRadiusKm, opt.topRadiusKm);
  if (tMax <= 0) return [0, 0, 0];
  const cosTheta = viewDir[0] * sunDir[0] + viewDir[1] * sunDir[1] + viewDir[2] * sunDir[2];
  const rPhase = rayleighPhase(cosTheta);
  const mPhase = cornetteShanksMiePhase(opt.miePhaseG, cosTheta);
  const throughput = [1, 1, 1];
  const L = [0, 0, 0];
  const dt = tMax / steps;
  for (let i = 0; i < steps; i++) {
    const t = (i + 0.5) * dt;
    const px = viewDir[0] * t;
    const py = r0 + viewDir[1] * t;
    const pz = viewDir[2] * t;
    const ri = Math.hypot(px, py, pz);
    const alt = Math.max(0, ri - opt.bottomRadiusKm);
    const med = sampleMedium(alt, opt);
    const muSun = (px * sunDir[0] + py * sunDir[1] + pz * sunDir[2]) / ri;
    const occluded = raySphereNearest(ri, muSun, opt.bottomRadiusKm) >= 0;
    const transSun = occluded ? [0, 0, 0] : cpuTransmittanceToTop(ri, muSun, opt, 48);
    const ms = getMs(alt, muSun);
    const sampleT = med.extinction.map((e) => Math.exp(-e * dt));
    for (let c = 0; c < 3; c++) {
      const s =
        (med.rayS[c] * rPhase + med.mieS[c] * mPhase) * transSun[c] +
        (med.rayS[c] + med.mieS[c]) * ms[c];
      const e = Math.max(med.extinction[c], 1e-7);
      const sInt = (s - s * sampleT[c]) / e;
      L[c] += throughput[c] * sInt;
      throughput[c] *= sampleT[c];
    }
  }
  return [0, 1, 2].map(
    (c) => L[c] * sunIrradiance[c] * SKY_RADIANCE_TO_LUMINANCE[c] * ATMOSPHERE_LUMINANCE_SCALE
  );
}

/** Independent double-precision CPU segment integral for AerialPerspective validation (0..32 km). */
function cpuAerialSegment(altitudeKm, viewDir, distKm, sunDir, sunIrradiance, opt, getMs, steps = 96) {
  const r0 = opt.bottomRadiusKm + Math.max(0.001, altitudeKm);
  const cosTheta = viewDir[0] * sunDir[0] + viewDir[1] * sunDir[1] + viewDir[2] * sunDir[2];
  const rPhase = rayleighPhase(cosTheta);
  const mPhase = cornetteShanksMiePhase(opt.miePhaseG, cosTheta);
  const throughput = [1, 1, 1];
  const L = [0, 0, 0];
  const dt = distKm / steps;
  for (let i = 0; i < steps; i++) {
    const t = (i + 0.5) * dt;
    const px = viewDir[0] * t;
    const py = r0 + viewDir[1] * t;
    const pz = viewDir[2] * t;
    const ri = Math.hypot(px, py, pz);
    const alt = Math.max(0, ri - opt.bottomRadiusKm);
    const med = sampleMedium(alt, opt);
    const muSun = (px * sunDir[0] + py * sunDir[1] + pz * sunDir[2]) / ri;
    const occluded = raySphereNearest(ri, muSun, opt.bottomRadiusKm) >= 0;
    const transSun = occluded ? [0, 0, 0] : cpuTransmittanceToTop(ri, muSun, opt, 48);
    const ms = getMs(alt, muSun);
    const sampleT = med.extinction.map((e) => Math.exp(-e * dt));
    for (let c = 0; c < 3; c++) {
      const s =
        (med.rayS[c] * rPhase + med.mieS[c] * mPhase) * transSun[c] +
        (med.rayS[c] + med.mieS[c]) * ms[c];
      const e = Math.max(med.extinction[c], 1e-7);
      const sInt = (s - s * sampleT[c]) / e;
      L[c] += throughput[c] * sInt;
      throughput[c] *= sampleT[c];
    }
  }
  return {
    inscattering: [0, 1, 2].map(
      (c) => L[c] * sunIrradiance[c] * SKY_RADIANCE_TO_LUMINANCE[c] * ATMOSPHERE_LUMINANCE_SCALE
    ),
    meanTransmittance: (throughput[0] + throughput[1] + throughput[2]) / 3,
  };
}

function norm3(v) {
  const len = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / len, v[1] / len, v[2] / len];
}

function sunFromElevationDeg(deg, azimuthDeg = 0) {
  const el = (deg * PI) / 180;
  const az = (azimuthDeg * PI) / 180;
  return norm3([Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)]);
}

function luminance(rgb) {
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

function relErrVec3(gpu, cpu) {
  const denom = Math.max(luminance(cpu), 1e-4);
  const diff = Math.abs(luminance(gpu) - luminance(cpu));
  return diff / denom;
}

function relErrChannelMax(gpu, cpu) {
  let maxErr = 0;
  for (let c = 0; c < 3; c++) {
    const denom = Math.max(Math.abs(cpu[c]), 1e-4);
    maxErr = Math.max(maxErr, Math.abs(gpu[c] - cpu[c]) / denom);
  }
  return maxErr;
}

/**
 * W1 Hard-Gate GPU Oracle:
 * 1) CPU double-precision numerical integration vs GPU Hillaire Transmittance + SkyView + AerialPerspective (4 optical cases)
 * 2) Negative controls (solarEnabled=false zero output, high haze & high ozone monotonic shifts)
 * 3) Smooth day-night transition continuity (+5 deg -> 0 -> -6 -> -15 deg) with lunar/airglow/stars and zero artificial halo
 * 4) Multi-View AtmosphereView altitude isolation (2m sea level vs 4000m mountain, zero cross-talk)
 * 5) GPU timestamp measurements for full 4-LUT, dynamic sun-only 2-LUT, View LUTs, and steady-state 0-dispatch
 */
export async function runAtmosphereHillaireGpuOracle(device) {
  const graphics = new GraphicsContext(device);
  const env = new PhysicalEnvironmentRuntime(device);
  const viewGround = new AtmosphereView(device);
  const viewMountain = new AtmosphereView(device);
  const hasTimestamp = device.features.has("timestamp-query");
  const queries = hasTimestamp ? device.createQuerySet({ type: "timestamp", count: 64 }) : null;
  const queryResolve = hasTimestamp
    ? device.createBuffer({ size: 64 * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
    : null;
  const queryRead = hasTimestamp
    ? device.createBuffer({ size: 64 * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    : null;

  await Promise.all([env.preparePipelines(false), viewGround.preparePipelines(), viewMountain.preparePipelines()]);

  // Shared GPU probe shader calling exact production ATMOSPHERE_RUNTIME_WGSL + ATMOSPHERE_CELESTIAL_WGSL helpers.
  const probeModule = device.createShaderModule({
    code: `${ATMOSPHERE_RUNTIME_WGSL}\n${atmosphereCelestialWgsl(true)}
struct ProbeInput {
  world_pos_and_dist: vec4f,
  direction_and_mode: vec4f,
  uv_and_depth: vec4f,
};
@group(0) @binding(0) var<uniform> environment: PhysicalEnvironmentParameters;
@group(0) @binding(1) var trans_lut: texture_2d<f32>;
@group(0) @binding(2) var sky_view_lut: texture_2d<f32>;
@group(0) @binding(3) var aerial_lut: texture_3d<f32>;
@group(0) @binding(4) var lut_sampler: sampler;
@group(0) @binding(5) var<storage, read> probes: array<ProbeInput>;
@group(0) @binding(6) var<storage, read_write> results: array<vec4f>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let idx = id.x;
  if (idx >= arrayLength(&probes)) { return; }
  let p = probes[idx];
  let mode = u32(p.direction_and_mode.w + 0.5);
  let dir = normalize(p.direction_and_mode.xyz);
  let planet = atmosphere_world_to_planet_radius(
    p.world_pos_and_dist.xyz,
    environment.world_to_unit,
    environment.bottom_radius
  );
  if (mode == 0u) {
    // Transmittance to TOA at (radius = bottom + alt_km, mu = dir.y)
    let r = environment.bottom_radius + max(p.world_pos_and_dist.w, 0.0);
    let uv = atmosphere_transmittance_uv_radii(r, dir.y, environment.bottom_radius, environment.top_radius);
    let t = textureSampleLevel(trans_lut, lut_sampler, uv, 0.0).rgb;
    results[idx] = vec4f(t, 1.0);
  } else if (mode == 1u) {
    // SkyView LUT sky radiance
    let sky = atmosphere_sky_radiance_lut(planet, dir, environment, trans_lut, sky_view_lut, lut_sampler);
    results[idx] = vec4f(sky, 1.0);
  } else if (mode == 2u) {
    // Direct ground sun+moon irradiance
    let irr = atmosphere_sun_irradiance(p.world_pos_and_dist.xyz, environment, trans_lut, lut_sampler);
    results[idx] = vec4f(irr, 1.0);
  } else if (mode == 3u) {
    // AerialPerspective lookup at (screen_uv, distance_km along forward -Z ray)
    let end_planet = planet + dir * p.uv_and_depth.z;
    let aerial = atmosphere_aerial_lookup(
      p.uv_and_depth.xy,
      planet,
      end_planet,
      environment,
      trans_lut,
      aerial_lut,
      lut_sampler
    );
    let mean_t = (aerial.transmittance.r + aerial.transmittance.g + aerial.transmittance.b) / 3.0;
    results[idx] = vec4f(aerial.inscattering, mean_t);
  } else if (mode == 4u) {
    // Celestial disk + stars check (p.uv_and_depth.w carries time_seconds)
    let eps = 0.0005;
    let tangent = normalize(cross(select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(dir.y) > 0.9), dir));
    let bitangent = cross(dir, tangent);
    let rx = normalize(dir + tangent * eps);
    let ry = normalize(dir + bitangent * eps);
    let moon = atmosphere_moon_disk_radiance(dir, normalize(environment.moon_direction_world), normalize(environment.sun_direction_world), environment.moon_intensity, rx, ry);
    let stars = atmosphere_starfield_radiance(dir, environment.star_intensity, vec3f(1.0), p.uv_and_depth.w);
    results[idx] = vec4f(moon + stars, 1.0);
  } else {
    // Pure starfield probe at time = p.uv_and_depth.w
    let stars = atmosphere_starfield_radiance(dir, environment.star_intensity, vec3f(1.0), p.uv_and_depth.w);
    results[idx] = vec4f(stars, 1.0);
  }
}`,
  });
  const probePipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module: probeModule, entryPoint: "main" },
  });

  // Real EEngine reverse-Z PerspectiveCamera + GPUCameraState inverse view-projection.
  const cam = new PerspectiveCamera({ fov: 60, aspect: 16 / 9, near: 0.1 });
  const gpuCam = new GPUCameraState(device, cam);
  const updateCameraInvVP = (command, cameraPos) => {
    cam.position.set(cameraPos[0], cameraPos[1], cameraPos[2]);
    cam.lookAt({ x: cameraPos[0], y: cameraPos[1], z: cameraPos[2] - 100 });
    cam.update();
    gpuCam.update(command);
    return gpuCam.view_projection_matrix_inverse;
  };

  async function evaluateProbes(view, probeList) {
    const count = probeList.length;
    const inBuf = device.createBuffer({
      size: count * 48,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const outBuf = device.createBuffer({
      size: count * 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const readBuf = device.createBuffer({
      size: count * 16,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const packed = new Float32Array(count * 12);
    for (let i = 0; i < count; i++) {
      const p = probeList[i];
      packed.set(p.worldPos ?? [0, 50, 0], i * 12);
      packed[i * 12 + 3] = p.altKm ?? 0.05;
      packed.set(p.dir ?? [0, 1, 0], i * 12 + 4);
      packed[i * 12 + 7] = p.mode;
      packed.set(p.uv ?? [0.5, 0.5], i * 12 + 8);
      packed[i * 12 + 10] = p.distKm ?? 5.0;
      packed[i * 12 + 11] = p.timeSec ?? 0.0;
    }
    device.queue.writeBuffer(inBuf, 0, packed);
    const enc = device.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(probePipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: probePipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: env.parameters } },
          { binding: 1, resource: env.luts.views.transmittance },
          { binding: 2, resource: view.skyView },
          { binding: 3, resource: view.aerialPerspective },
          { binding: 4, resource: env.luts.sampler },
          { binding: 5, resource: { buffer: inBuf } },
          { binding: 6, resource: { buffer: outBuf } },
        ],
      })
    );
    pass.dispatchWorkgroups(Math.ceil(count / 64));
    pass.end();
    enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, count * 16);
    device.queue.submit([enc.finish()]);
    await readBuf.mapAsync(GPUMapMode.READ);
    const raw = new Float32Array(readBuf.getMappedRange().slice(0));
    readBuf.unmap();
    inBuf.destroy();
    outBuf.destroy();
    readBuf.destroy();
    const rows = [];
    for (let i = 0; i < count; i++) {
      const row = [raw[i * 4], raw[i * 4 + 1], raw[i * 4 + 2], raw[i * 4 + 3]];
      assert.ok(row.every(Number.isFinite), `Non-finite GPU output at probe ${i}: ${row}`);
      rows.push(row);
    }
    return rows;
  }

  async function submitFrame(input, viewsToEncode, measureTiming = false) {
    const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const snapshot = input.snapshot();
    const labels = [];
    let observedEncoder = command.gpu_encoder;
    if (measureTiming && hasTimestamp) {
      const base = command.gpu_encoder;
      observedEncoder = {
        beginComputePass(desc) {
          const slot = labels.length;
          labels.push(desc?.label ?? `pass-${slot}`);
          return base.beginComputePass({
            ...desc,
            timestampWrites: {
              querySet: queries,
              beginningOfPassWriteIndex: slot * 2,
              endOfPassWriteIndex: slot * 2 + 1,
            },
          });
        },
        copyBufferToBuffer: (...a) => base.copyBufferToBuffer(...a),
      };
    }
    const gen = env.record(observedEncoder, snapshot, (buf, data) =>
      command.writeBuffer(buf, 0, data, 0, data.byteLength)
    );
    const wrappedCommand = {
      gpu_encoder: observedEncoder,
      writeBuffer: (b, off, data, dOff, len) => command.writeBuffer(b, off, data, dOff, len),
    };
    for (const v of viewsToEncode) {
      const invVP = updateCameraInvVP(command, v.cameraPos);
      v.view.encode(wrappedCommand, {
        parameters: env.parameters,
        luts: env.luts,
        snapshot,
        cameraPosition: v.cameraPos,
        inverseViewProjection: invVP,
        environmentGeneration: env.queryGeneration,
      });
    }
    if (measureTiming && hasTimestamp && labels.length > 0) {
      command.gpu_encoder.resolveQuerySet(queries, 0, labels.length * 2, queryResolve, 0);
      command.gpu_encoder.copyBufferToBuffer(queryResolve, 0, queryRead, 0, labels.length * 16);
    }
    command.finish();
    await command.gpuDone;
    if (gen !== null) env.commit(gen, command.gpuDone);
    for (const v of viewsToEncode) v.view.commit();

    const timings = {};
    let totalMs = 0;
    if (measureTiming && hasTimestamp && labels.length > 0) {
      await queryRead.mapAsync(GPUMapMode.READ);
      const ticks = new BigUint64Array(queryRead.getMappedRange());
      for (let i = 0; i < labels.length; i++) {
        const ms = Number(ticks[i * 2 + 1] - ticks[i * 2]) / 1e6;
        timings[labels[i]] = Number(ms.toFixed(4));
        totalMs += ms;
      }
      queryRead.unmap();
    }
    return { labels, timings, totalMs: Number(totalMs.toFixed(4)) };
  }

  try {
    // 1. Four optical cases vs CPU double-precision reference + GPU timestamp measurements.
    const opticalCases = [
      {
        name: "noon-clear",
        sunElevDeg: 65,
        optical: { ...DEFAULT_ATMOSPHERE_OPTICAL_PROFILE },
      },
      {
        name: "sunset-low",
        sunElevDeg: 3,
        optical: { ...DEFAULT_ATMOSPHERE_OPTICAL_PROFILE },
      },
      {
        name: "high-haze",
        sunElevDeg: 30,
        optical: {
          ...DEFAULT_ATMOSPHERE_OPTICAL_PROFILE,
          mieScattering: [0.016, 0.016, 0.016],
          mieExtinction: [0.018, 0.018, 0.018],
          miePhaseG: 0.85,
        },
      },
      {
        name: "high-ozone",
        sunElevDeg: 10,
        optical: {
          ...DEFAULT_ATMOSPHERE_OPTICAL_PROFILE,
          ozoneAbsorption: [0.00195, 0.005643, 0.000255],
        },
      },
    ];

    const input = new PhysicalEnvironmentInput();
    const caseReports = [];
    let timingFullBuild = null;
    let timingSunOnly = null;
    let timingSteadyState = null;

    for (let cIdx = 0; cIdx < opticalCases.length; cIdx++) {
      const cfg = opticalCases[cIdx];
      const sunDir = sunFromElevationDeg(cfg.sunElevDeg, 15);
      input.setSun(sunDir, [1.474, 1.8504, 1.91198]);
      input.setOpticalProfile(cfg.optical);
      const timing = await submitFrame(input, [{ view: viewGround, cameraPos: [0, 50, 0] }], cIdx === 0);
      if (cIdx === 0) {
        timingFullBuild = timing;
        // Warm up GPU clocks for 3 steady frames, then take median of 5 steady-state GPU timestamp runs.
        for (let w = 0; w < 3; w++) {
          await submitFrame(input, [{ view: viewGround, cameraPos: [0, 50, 0] }], false);
        }
        const steadyRuns = [];
        for (let s = 0; s < 5; s++) {
          steadyRuns.push(await submitFrame(input, [{ view: viewGround, cameraPos: [0, 50, 0] }], true));
        }
        steadyRuns.sort((a, b) => a.totalMs - b.totalMs);
        timingSteadyState = steadyRuns[2];
        assert.equal(
          timingSteadyState.labels.filter((l) => l.startsWith("Atmosphere/")).length,
          0,
          "Steady-state frame must dispatch 0 World LUT passes"
        );
        // Measure sun-only dynamic update (median of 5 runs: WorldSkyView + SkyIrradiance + View passes).
        const sunRuns = [];
        for (let s = 0; s < 5; s++) {
          input.setSun(sunFromElevationDeg(64.5 - s * 0.25, 15), [1.474, 1.8504, 1.91198]);
          sunRuns.push(await submitFrame(input, [{ view: viewGround, cameraPos: [0, 50, 0] }], true));
        }
        sunRuns.sort((a, b) => a.totalMs - b.totalMs);
        timingSunOnly = sunRuns[2];
        assert.deepEqual(
          timingSunOnly.labels.filter((l) => l.startsWith("Atmosphere/")),
          ["Atmosphere/WorldSkyView", "Atmosphere/SkyIrradiance"]
        );
        // Restore exact case 0 sun direction for optical accuracy comparison.
        input.setSun(sunDir, [1.474, 1.8504, 1.91198]);
        await submitFrame(input, [{ view: viewGround, cameraPos: [0, 50, 0] }], false);
      }

      const transTests = [
        { altKm: 0.05, mu: 1.0 },
        { altKm: 0.05, mu: 0.5 },
        { altKm: 0.05, mu: 0.15 },
        { altKm: 3.0, mu: 0.35 },
      ];
      const skyDirs = [
        { label: "zenith", dir: [0, 1, 0] },
        { label: "mid-forward", dir: norm3([sunDir[0] * 0.6, 0.75, sunDir[2] * 0.6 + 0.2]) },
        { label: "mid-side", dir: norm3([0.5, 0.6, 0.62]) },
        { label: "anti-solar", dir: norm3([-sunDir[0], 0.5, -sunDir[2]]) },
        { label: "low-horizon", dir: norm3([0.0, 0.12, 0.9927]) },
      ];

      const probeList = [
        ...transTests.map((t) => ({
          mode: 0,
          altKm: t.altKm,
          dir: [Math.sqrt(Math.max(0, 1 - t.mu * t.mu)), t.mu, 0],
        })),
        ...skyDirs.map((s) => ({ mode: 1, worldPos: [0, 50, 0], dir: s.dir })),
        { mode: 2, worldPos: [0, 50, 0], dir: [0, 1, 0] },
        { mode: 3, worldPos: [0, 50, 0], dir: [0, 0, -1], uv: [0.5, 0.5], distKm: 5.0 },
        { mode: 3, worldPos: [0, 50, 0], dir: [0, 0, -1], uv: [0.5, 0.5], distKm: 15.0 },
      ];

      const gpuOut = await evaluateProbes(viewGround, probeList);
      let maxTransRelErr = 0;
      for (let i = 0; i < transTests.length; i++) {
        const t = transTests[i];
        const cpuT = cpuTransmittanceToTop(cfg.optical.bottomRadiusKm + t.altKm, t.mu, cfg.optical, 256);
        const err = relErrChannelMax(gpuOut[i], cpuT);
        maxTransRelErr = Math.max(maxTransRelErr, err);
      }

      const getMs = buildCpuMultiScatterTable(cfg.optical);
      const skyErrors = [];
      let maxSkyRelErr = 0;
      for (let i = 0; i < skyDirs.length; i++) {
        const s = skyDirs[i];
        const gpuSky = gpuOut[transTests.length + i].slice(0, 3);
        const cpuSky = cpuSkyRadiance(0.05, s.dir, sunDir, [1.474, 1.8504, 1.91198], cfg.optical, getMs, 96);
        const err = relErrVec3(gpuSky, cpuSky);
        maxSkyRelErr = Math.max(maxSkyRelErr, err);
        skyErrors.push({
          label: s.label,
          gpuLum: Number(luminance(gpuSky).toFixed(5)),
          cpuLum: Number(luminance(cpuSky).toFixed(5)),
          relErr: Number(err.toFixed(4)),
        });
      }

      const sunIrr = gpuOut[transTests.length + skyDirs.length].slice(0, 3);
      const aerial5 = gpuOut[transTests.length + skyDirs.length + 1];
      const aerial15 = gpuOut[transTests.length + skyDirs.length + 2];

      // Aerial perspective transmittance must decrease monotonically with distance, and in-scattering must be positive & grow.
      assert.ok(aerial5[3] > 0 && aerial5[3] <= 1.001, `${cfg.name}: aerial5 transmittance out of range: ${aerial5[3]}`);
      assert.ok(aerial15[3] < aerial5[3], `${cfg.name}: aerial transmittance must decrease with distance`);
      assert.ok(
        luminance(aerial5.slice(0, 3)) > 1e-4,
        `${cfg.name}: aerial 5km in-scattering must be strictly positive, got ${aerial5}`
      );
      assert.ok(
        luminance(aerial15.slice(0, 3)) > luminance(aerial5.slice(0, 3)) * 1.4,
        `${cfg.name}: aerial 15km in-scattering must grow over 5km: 15km=${aerial15} vs 5km=${aerial5}`
      );
      assert.ok(maxTransRelErr < 0.01, `${cfg.name}: Transmittance LUT max rel error too high: ${maxTransRelErr}`);
      assert.ok(maxSkyRelErr < 0.025, `${cfg.name}: SkyView LUT max rel error too high: ${maxSkyRelErr}`);

      caseReports.push({
        name: cfg.name,
        maxTransRelErr: Number(maxTransRelErr.toFixed(5)),
        maxSkyRelErr: Number(maxSkyRelErr.toFixed(5)),
        sunIrradiance: sunIrr.map((v) => Number(v.toFixed(4))),
        aerial5km: aerial5.map((v) => Number(v.toFixed(5))),
        aerial15km: aerial15.map((v) => Number(v.toFixed(5))),
        skyErrors,
      });
    }

    // Cross-case physical monotonicity checks (negative controls for hardcoded/static LUTs):
    // High haze must attenuate ground sun compared to clear at equal sun angle; verify ozone & haze distinct.
    const clearMidSun = sunFromElevationDeg(30, 15);
    input.setSun(clearMidSun, [1.474, 1.8504, 1.91198]);
    input.setOpticalProfile(DEFAULT_ATMOSPHERE_OPTICAL_PROFILE);
    await submitFrame(input, [{ view: viewGround, cameraPos: [0, 50, 0] }], false);
    const clear30 = await evaluateProbes(viewGround, [
      { mode: 2, worldPos: [0, 50, 0], dir: [0, 1, 0] },
      { mode: 1, worldPos: [0, 50, 0], dir: norm3([clearMidSun[0] + 0.08, clearMidSun[1] + 0.05, clearMidSun[2]]) },
    ]);
    input.setOpticalProfile(opticalCases[2].optical);
    await submitFrame(input, [{ view: viewGround, cameraPos: [0, 50, 0] }], false);
    const hazy30 = await evaluateProbes(viewGround, [
      { mode: 2, worldPos: [0, 50, 0], dir: [0, 1, 0] },
      { mode: 1, worldPos: [0, 50, 0], dir: norm3([clearMidSun[0] + 0.08, clearMidSun[1] + 0.05, clearMidSun[2]]) },
    ]);
    // Expected Beer-Lambert attenuation at 30 deg sun (airmass ~2, H_mie=1.2km, delta_ext=0.01356/km): exp(-0.0312) ~= 0.969.
    assert.ok(
      luminance(hazy30[0]) < luminance(clear30[0]) * 0.98,
      `High haze must attenuate direct sun: hazy=${luminance(hazy30[0])} vs clear=${luminance(clear30[0])}`
    );
    assert.ok(
      luminance(hazy30[1]) > luminance(clear30[1]) * 1.15,
      `High haze must increase near-sun Mie forward scatter: hazy=${luminance(hazy30[1])} vs clear=${luminance(clear30[1])}`
    );

    // 2. Negative control: solarEnabled=false with zero moon/airglow -> strictly zero sun & sky radiance.
    input.setOpticalProfile(DEFAULT_ATMOSPHERE_OPTICAL_PROFILE);
    input.setSolarEnabled(false);
    input.setCelestial({ moonIntensity: 0, nightAirglow: [0, 0, 0], starIntensity: 0, lightningSkyFlash: 0 });
    await submitFrame(input, [{ view: viewGround, cameraPos: [0, 50, 0] }], false);
    const disabledOut = await evaluateProbes(viewGround, [
      { mode: 1, worldPos: [0, 50, 0], dir: [0, 1, 0] },
      { mode: 2, worldPos: [0, 50, 0], dir: [0, 1, 0] },
    ]);
    assert.ok(luminance(disabledOut[0]) < 1e-6, `solarDisabled sky must be 0, got ${disabledOut[0]}`);
    assert.ok(luminance(disabledOut[1]) < 1e-6, `solarDisabled sun must be 0, got ${disabledOut[1]}`);

    // 3. Day-night continuity scan (+5 -> 0 -> -6 -> -15 deg) with lunar/airglow/stars and zero artificial 22-deg halo.
    input.setSolarEnabled(true);
    const elevations = [5, 2, 0.5, 0, -1, -3, -6, -10, -15];
    const dayNightTrace = [];
    const moonDir = sunFromElevationDeg(42, 200);
    for (const deg of elevations) {
      const sunDir = sunFromElevationDeg(deg, 0);
      const nightFactor = Math.max(0, Math.min(1, (-deg - 1) / 10));
      input.setSun(sunDir, [1.474, 1.8504, 1.91198]);
      input.setCelestial({
        moonDirectionWorld: moonDir,
        moonIntensity: 0.25,
        nightAirglow: [0.000025, 0.00004, 0.000075],
        starIntensity: nightFactor,
        lightningSkyFlash: 0,
      });
      await submitFrame(input, [{ view: viewGround, cameraPos: [0, 50, 0] }], false);
      const sample = await evaluateProbes(viewGround, [
        { mode: 1, worldPos: [0, 50, 0], dir: [0, 1, 0] },
        { mode: 1, worldPos: [0, 50, 0], dir: norm3([0, 0.15, 0.9886]) },
        { mode: 4, worldPos: [0, 50, 0], dir: moonDir },
      ]);
      dayNightTrace.push({
        sunElevDeg: deg,
        zenithLum: Number(luminance(sample[0]).toFixed(6)),
        horizonLum: Number(luminance(sample[1]).toFixed(6)),
        moonDiskLum: Number(luminance(sample[2]).toFixed(5)),
      });
    }
    // Monotonic non-increasing sky brightness from +5 deg down to -15 deg (allow tiny 1e-4 noise floor near airglow).
    for (let i = 1; i < dayNightTrace.length; i++) {
      assert.ok(
        dayNightTrace[i].zenithLum <= dayNightTrace[i - 1].zenithLum + 2e-4,
        `Day-night zenith spike at ${dayNightTrace[i].sunElevDeg} deg: ${dayNightTrace[i].zenithLum} > ${dayNightTrace[i - 1].zenithLum}`
      );
    }
    const nightEnd = dayNightTrace[dayNightTrace.length - 1];
    assert.ok(nightEnd.zenithLum > 2e-5, `Night sky at -15 deg should have non-zero airglow/moon scatter: ${nightEnd.zenithLum}`);
    assert.ok(
      nightEnd.zenithLum < dayNightTrace[0].zenithLum * 0.15,
      `Moonlit night sky must be < 15% of +5 deg twilight: night=${nightEnd.zenithLum}, twilight5=${dayNightTrace[0].zenithLum}, trace=${JSON.stringify(dayNightTrace)}`
    );
    assert.ok(nightEnd.moonDiskLum > 0.05, `Moon disk must be visible at night: ${nightEnd.moonDiskLum}`);

    // Verify no artificial 22-deg solar halo ring bump: angular profile around sun (10..35 deg) is monotonically decreasing.
    const sunNoon = sunFromElevationDeg(55, 0);
    input.setSun(sunNoon, [1.474, 1.8504, 1.91198]);
    input.setCelestial({ moonIntensity: 0, nightAirglow: [0, 0, 0], starIntensity: 0, lightningSkyFlash: 0 });
    await submitFrame(input, [{ view: viewGround, cameraPos: [0, 50, 0] }], false);
    const haloAngles = [10, 16, 20, 22, 24, 28, 35];
    const haloSamples = await evaluateProbes(
      viewGround,
      haloAngles.map((deg) => ({
        mode: 1,
        worldPos: [0, 50, 0],
        dir: sunFromElevationDeg(55, deg),
      }))
    );
    const haloLums = haloSamples.map((s) => luminance(s));
    for (let i = 1; i < haloLums.length; i++) {
      assert.ok(
        haloLums[i] <= haloLums[i - 1] + 5e-4,
        `Unexpected ring bump at ${haloAngles[i]} deg: ${haloLums[i]} > ${haloLums[i - 1]}`
      );
    }

    // 4. Multi-View AtmosphereView altitude isolation (2m vs 4000m mountain, zero cross-talk).
    await submitFrame(
      input,
      [
        { view: viewGround, cameraPos: [0, 2, 0] },
        { view: viewMountain, cameraPos: [0, 4000, 0] },
      ],
      false
    );
    const groundSky = (await evaluateProbes(viewGround, [{ mode: 1, worldPos: [0, 2, 0], dir: [0, 1, 0] }]))[0];
    const mountainSky = (await evaluateProbes(viewMountain, [{ mode: 1, worldPos: [0, 4000, 0], dir: [0, 1, 0] }]))[0];
    assert.ok(
      luminance(mountainSky) < luminance(groundSky) * 0.85,
      `4000m mountain zenith sky must be darker than sea level: mountain=${luminance(mountainSky)} vs ground=${luminance(groundSky)}`
    );

    // 5. W1-R Hard Gate A: Near-field AerialPerspective (50 m / 150 m / 300 m / 500 m / 2 km)
    // vs double-precision CPU segment integral (<= 3% error, strict monotonicity).
    const nearSunDir = sunFromElevationDeg(65, 15);
    const nearSunIrr = [1.474, 1.8504, 1.91198];
    input.setOpticalProfile(DEFAULT_ATMOSPHERE_OPTICAL_PROFILE);
    input.setSolarEnabled(true);
    input.setSun(nearSunDir, nearSunIrr);
    input.setCelestial({ moonIntensity: 0, nightAirglow: [0, 0, 0], starIntensity: 0, lightningSkyFlash: 0 });
    await submitFrame(input, [{ view: viewGround, cameraPos: [0, 50, 0] }], false);
    const nearDistancesKm = [0.05, 0.15, 0.3, 0.5, 2.0];
    const nearGpu = await evaluateProbes(
      viewGround,
      nearDistancesKm.map((distKm) => ({
        mode: 3,
        worldPos: [0, 50, 0],
        dir: [0, 0, -1],
        uv: [0.5, 0.5],
        distKm,
      }))
    );
    const defaultMs = buildCpuMultiScatterTable(DEFAULT_ATMOSPHERE_OPTICAL_PROFILE);
    const nearAerialReport = [];
    let maxNearAerialRelErr = 0;
    for (let i = 0; i < nearDistancesKm.length; i++) {
      const distKm = nearDistancesKm[i];
      const gpuRow = nearGpu[i];
      const cpuSeg = cpuAerialSegment(
        0.05,
        [0, 0, -1],
        distKm,
        nearSunDir,
        nearSunIrr,
        DEFAULT_ATMOSPHERE_OPTICAL_PROFILE,
        defaultMs,
        96
      );
      const gpuLum = luminance(gpuRow.slice(0, 3));
      const cpuLum = luminance(cpuSeg.inscattering);
      const relErr = Math.abs(gpuLum - cpuLum) / Math.max(cpuLum, 1e-6);
      maxNearAerialRelErr = Math.max(maxNearAerialRelErr, relErr);
      nearAerialReport.push({
        distMeters: Math.round(distKm * 1000),
        gpuLum: Number(gpuLum.toFixed(6)),
        cpuLum: Number(cpuLum.toFixed(6)),
        relErr: Number(relErr.toFixed(4)),
        gpuTrans: Number(gpuRow[3].toFixed(5)),
        cpuTrans: Number(cpuSeg.meanTransmittance.toFixed(5)),
      });
      assert.ok(
        relErr <= 0.03,
        `Near-field AerialPerspective ${distKm * 1000}m relErr=${relErr} > 3% (gpu=${gpuLum}, cpu=${cpuLum})`
      );
      if (i > 0) {
        assert.ok(
          gpuLum > nearAerialReport[i - 1].gpuLum,
          `Near-field AerialPerspective inscattering must grow monotonically at ${distKm * 1000}m`
        );
        assert.ok(
          gpuRow[3] < nearGpu[i - 1][3],
          `Near-field AerialPerspective transmittance must decrease monotonically at ${distKm * 1000}m`
        );
      }
    }

    // 6. W1-R Hard Gate B: Physical Lunar Sky Scattering vs double-precision CPU Hillaire reference (<= 5%),
    // including independent azimuth, Mie aureole around moon, and Earth-shadow horizon cutoff.
    const lunarIrradiance = nearSunIrr.map((v, c) => v * LUNAR_SPECTRUM_TINT[c] * LUNAR_BASE_SCALE);
    const moonHighDir = sunFromElevationDeg(35, 195);
    const moonLowDir = sunFromElevationDeg(4, 210);
    const moonBelowDir = sunFromElevationDeg(-15, 200);
    input.setSolarEnabled(false);
    input.setSun(sunFromElevationDeg(-30, 0), nearSunIrr);
    const lunarCases = [
      { name: "moon-35deg", moonDir: moonHighDir },
      { name: "moon-4deg-horizon", moonDir: moonLowDir },
    ];
    const lunarReports = [];
    let maxLunarRelErr = 0;
    for (const lc of lunarCases) {
      input.setCelestial({
        moonDirectionWorld: lc.moonDir,
        moonIntensity: 1.0,
        nightAirglow: [0, 0, 0],
        starIntensity: 0,
        lightningSkyFlash: 0,
      });
      await submitFrame(input, [{ view: viewGround, cameraPos: [0, 50, 0] }], false);
      const dirs = [
        { label: "zenith", dir: [0, 1, 0] },
        {
          label: "near-moon-aureole",
          dir: norm3([lc.moonDir[0] + 0.08, Math.max(lc.moonDir[1] + 0.08, 0.12), lc.moonDir[2]]),
        },
        { label: "mid-side", dir: norm3([0.65, 0.55, 0.52]) },
        {
          label: "anti-lunar-horizon",
          dir: norm3([-lc.moonDir[0], 0.18, -lc.moonDir[2]]),
        },
      ];
      const gpuLunar = await evaluateProbes(
        viewGround,
        dirs.map((d) => ({ mode: 1, worldPos: [0, 50, 0], dir: d.dir }))
      );
      const dirReports = [];
      for (let i = 0; i < dirs.length; i++) {
        const gpuRgb = gpuLunar[i].slice(0, 3);
        const cpuRgb = cpuSkyRadiance(
          0.05,
          dirs[i].dir,
          lc.moonDir,
          lunarIrradiance,
          DEFAULT_ATMOSPHERE_OPTICAL_PROFILE,
          defaultMs,
          96
        );
        const gpuLum = luminance(gpuRgb);
        const cpuLum = luminance(cpuRgb);
        const err = Math.abs(gpuLum - cpuLum) / Math.max(cpuLum, 1e-6);
        maxLunarRelErr = Math.max(maxLunarRelErr, err);
        dirReports.push({
          label: dirs[i].label,
          gpuLum: Number(gpuLum.toFixed(6)),
          cpuLum: Number(cpuLum.toFixed(6)),
          relErr: Number(err.toFixed(4)),
        });
        assert.ok(
          err <= 0.05,
          `${lc.name}/${dirs[i].label}: lunar sky relErr=${err} > 5% (gpu=${gpuLum}, cpu=${cpuLum})`
        );
      }
      assert.ok(
        dirReports[1].gpuLum > dirReports[2].gpuLum * 1.35,
        `${lc.name}: near-moon physical Mie aureole must exceed side sky (${dirReports[1].gpuLum} vs ${dirReports[2].gpuLum})`
      );
      lunarReports.push({ name: lc.name, directions: dirReports });
    }
    // Deep below-horizon moon (-15 deg) must be occluded by Earth shadow.
    input.setCelestial({
      moonDirectionWorld: moonBelowDir,
      moonIntensity: 1.0,
      nightAirglow: [0, 0, 0],
      starIntensity: 0,
      lightningSkyFlash: 0,
    });
    await submitFrame(input, [{ view: viewGround, cameraPos: [0, 50, 0] }], false);
    const moonBelowSky = (await evaluateProbes(viewGround, [{ mode: 1, worldPos: [0, 50, 0], dir: [0, 1, 0] }]))[0];
    assert.ok(
      luminance(moonBelowSky) < 1e-5,
      `Moon at -15 deg below horizon must be Earth-shadowed, got ${luminance(moonBelowSky)}`
    );

    // 7. W1-R Hard Gate C: Starfield 3x3 scintillation across time & lunar phase contrast.
    input.setSolarEnabled(true);
    input.setSun(sunFromElevationDeg(-25, 40), nearSunIrr);
    input.setCelestial({
      moonDirectionWorld: moonHighDir,
      moonIntensity: 1.0,
      nightAirglow: [0, 0, 0],
      starIntensity: 2.0,
      lightningSkyFlash: 0,
    });
    await submitFrame(input, [{ view: viewGround, cameraPos: [0, 50, 0] }], false);
    const starDirs = [];
    for (let j = 0; j < 96; j++) {
      for (let i = 0; i < 96; i++) {
        const az = 0.2 + i * 0.0014;
        const el = 0.25 + j * 0.0014;
        starDirs.push(norm3([Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)]));
      }
    }
    const starsT0 = await evaluateProbes(
      viewGround,
      starDirs.map((dir) => ({ mode: 5, worldPos: [0, 50, 0], dir, timeSec: 0.0 }))
    );
    const starsT1 = await evaluateProbes(
      viewGround,
      starDirs.map((dir) => ({ mode: 5, worldPos: [0, 50, 0], dir, timeSec: 1.7 }))
    );
    let maxStarLum = 0;
    let maxTwinkleDelta = 0;
    for (let i = 0; i < starDirs.length; i++) {
      const l0 = luminance(starsT0[i]);
      const l1 = luminance(starsT1[i]);
      maxStarLum = Math.max(maxStarLum, l0, l1);
      maxTwinkleDelta = Math.max(maxTwinkleDelta, Math.abs(l1 - l0));
    }
    assert.ok(maxStarLum > 1e-4, `Starfield patch must contain visible stars, max=${maxStarLum}`);
    assert.ok(maxTwinkleDelta > maxStarLum * 0.05, `Starfield scintillation must vary over time: delta=${maxTwinkleDelta}, max=${maxStarLum}`);

    // Real GPU timestamp budget check (warmed steady-state <= 0.08 ms, dynamic sun <= 0.35 ms).
    if (hasTimestamp) {
      assert.ok(
        timingSteadyState.totalMs <= 0.08,
        `Steady-state AtmosphereView GPU time ${timingSteadyState.totalMs} ms exceeds 0.08 ms budget`
      );
      assert.ok(
        timingSunOnly.totalMs <= 0.35,
        `Dynamic sun-only Atmosphere GPU time ${timingSunOnly.totalMs} ms exceeds 0.35 ms budget`
      );
    }

    return {
      cases: caseReports,
      nearFieldAerial: {
        maxRelErr: Number(maxNearAerialRelErr.toFixed(4)),
        samples: nearAerialReport,
      },
      lunarScattering: {
        maxRelErr: Number(maxLunarRelErr.toFixed(4)),
        belowHorizonZenithLum: Number(luminance(moonBelowSky).toFixed(7)),
        cases: lunarReports,
      },
      celestialChecks: {
        starPatchMaxLum: Number(maxStarLum.toFixed(6)),
        starMaxTwinkleDelta: Number(maxTwinkleDelta.toFixed(6)),
      },
      negativeControls: {
        hazyDirectAttenuationRatio: Number((luminance(hazy30[0]) / luminance(clear30[0])).toFixed(4)),
        hazyForwardScatterGain: Number((luminance(hazy30[1]) / luminance(clear30[1])).toFixed(4)),
        solarDisabledZenithLum: Number(luminance(disabledOut[0]).toFixed(7)),
      },
      dayNightTrace,
      haloFreeProfile: haloAngles.map((deg, i) => ({ angleDeg: deg, lum: Number(haloLums[i].toFixed(5)) })),
      multiViewIsolation: {
        ground2mZenithLum: Number(luminance(groundSky).toFixed(5)),
        mountain4000mZenithLum: Number(luminance(mountainSky).toFixed(5)),
      },
      timings: {
        hasTimestamp,
        full4LutBuild: timingFullBuild,
        dynamicSunOnly2Lut: timingSunOnly,
        steadyStateZeroWorldLut: timingSteadyState,
      },
    };
  } finally {
    gpuCam.destroy();
    viewGround.destroy();
    viewMountain.destroy();
    env.destroy();
    queries?.destroy();
    queryResolve?.destroy();
    queryRead?.destroy();
    graphics.destroy();
  }
}
