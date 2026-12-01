import assert from "node:assert/strict";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCameraState } from "../../.test-dist/render/GPUCameraState.js";
import { GPUDatabase } from "../../.test-dist/gpu/GPUDatabase.js";
import { GPULightCollection } from "../../.test-dist/gpu/LightDatabase.js";
import { LocalLightWorkGenerator, localLightPublication } from "../../.test-dist/render/lighting/LocalLightWorkGenerator.js";
import { AtmosphereView } from "../../.test-dist/render/environment/AtmosphereView.js";
import { PhysicalEnvironmentRuntime } from "../../.test-dist/render/environment/PhysicalEnvironmentRuntime.js";
import { DEFAULT_ATMOSPHERE_OPTICAL_PROFILE } from "../../.test-dist/render/environment/PhysicalEnvironmentState.js";
import { FogView, froxelVolumeSetBytes } from "../../.test-dist/render/environment/FogView.js";
import { LightShaftsPass } from "../../.test-dist/render/environment/LightShaftsPass.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { PointLight } from "../../.test-dist/light/PointLight.js";
import { ATMOSPHERE_RUNTIME_WGSL } from "../../.test-dist/shaders/atmosphere/runtime.js";
import { FOG_TYPES_AND_SAMPLING_WGSL } from "../../.test-dist/shaders/atmosphere/height_fog.js";
import { GLOBAL_WIND_TYPES_WGSL } from "../../.test-dist/shaders/atmosphere/wind.js";
import { VSM_MAX_CLIP_LEVELS } from "../../.test-dist/gpu/GpuVsmProjectionAbi.js";

const PI = Math.PI;

function cpuHgPhase(g, cosTheta) {
  const g2 = g * g;
  const denom = Math.max(1 + g2 - 2 * g * cosTheta, 1e-5);
  return (1 - g2) / (4 * PI * denom * Math.sqrt(denom));
}

function cpuDrainePhase(g, alpha, cosTheta) {
  const g2 = g * g;
  const denom = Math.max(1 + g2 - 2 * g * cosTheta, 1e-5);
  const num = (1 - g2) * (1 + alpha * cosTheta * cosTheta);
  const norm = 1 + (alpha * (1 + 2 * g2)) / 3;
  return num / (4 * PI * denom * Math.sqrt(denom) * Math.max(norm, 1e-5));
}

function cpuHgDrainePhase(cosTheta, g) {
  const clampedG = Math.max(-0.98, Math.min(0.98, g));
  const t = Math.max(0, Math.min(1, (clampedG - 0.2) / 0.35));
  const blendRegime = t * t * (3 - 2 * t);
  if (blendRegime <= 0) {
    return cpuHgPhase(clampedG, cosTheta);
  }
  const d = Math.max(5, Math.min(50, 5 + ((clampedG - 0.55) / 0.37) * 25));
  const gHg = Math.exp(-0.0990567 / Math.max(d - 1.67154, 0.5));
  const gD = Math.exp(-2.20679 / (d + 3.91029) - 0.428934);
  const alpha = Math.exp(3.62489 - 8.29288 / (d + 5.52825));
  const wD = Math.exp(-0.599085 / (d - 0.641583) - 0.665888);
  const mie = cpuHgPhase(gHg, cosTheta) * (1 - wD) + cpuDrainePhase(gD, alpha, cosTheta) * wD;
  return cpuHgPhase(clampedG, cosTheta) * (1 - blendRegime) + mie * blendRegime;
}

function sunVec(elevDeg, azimDeg = 0) {
  const el = (elevDeg * PI) / 180;
  const az = (azimDeg * PI) / 180;
  return [Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)];
}

function setSunAngle(scene, elevDeg, azimDeg = 0) {
  scene.physical_environment.setSun(sunVec(elevDeg, azimDeg), [1.474, 1.8504, 1.91198]);
}

function makeCamera(pos, yawDeg = 0, pitchDeg = 0) {
  const cam = new PerspectiveCamera({ fov: 60, aspect: 16 / 9, near: 0.5, far: 5000 });
  cam.position.set(pos[0], pos[1], pos[2]);
  const yaw = (yawDeg * PI) / 180;
  const pitch = (pitchDeg * PI) / 180;
  const fx = -Math.sin(yaw) * Math.cos(pitch);
  const fy = Math.sin(pitch);
  const fz = -Math.cos(yaw) * Math.cos(pitch);
  cam.lookAt({ x: pos[0] + fx * 100, y: pos[1] + fy * 100, z: pos[2] + fz * 100 });
  cam.update();
  return cam;
}

function makeBoxMatrix(cx, cy, cz, sx, sy, sz) {
  const m = new Float32Array(16);
  m[0] = sx;
  m[5] = sy;
  m[10] = sz;
  m[12] = cx;
  m[13] = cy;
  m[14] = cz;
  m[15] = 1;
  return m;
}

async function readFloatBuffer(device, srcBuffer, floatCount) {
  const byteSize = floatCount * 4;
  const staging = device.createBuffer({
    size: byteSize,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const enc = device.createCommandEncoder();
  enc.copyBufferToBuffer(srcBuffer, 0, staging, 0, byteSize);
  device.queue.submit([enc.finish()]);
  await staging.mapAsync(GPUMapMode.READ);
  const out = new Float32Array(staging.getMappedRange().slice(0));
  staging.unmap();
  staging.destroy();
  return out;
}

function makeFakeCommand(device, encoder) {
  return {
    device,
    gpu_encoder: encoder,
    writeBuffer(buffer, offset, data, dataOffset = 0, size = undefined) {
      device.queue.writeBuffer(buffer, offset, data, dataOffset, size);
    },
  };
}

function median(arr) {
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/**
 * W2 Hard-Gate Real-GPU Oracle:
 * 1) Uniform-medium Froxel 3D integration vs exact analytic Beer-Lambert (< 2% rel error)
 * 2) Distance seam 295 m / 300 m / 305 m zero double-counting & smooth continuity (Anchor A3)
 * 3) VSM shadow occluder light-shaft contrast (lit vs shadowed behind occluder)
 * 4) Dual-layer analytic exponential height fog positive/negative controls + dy = 0 zero-singularity check
 * 5) Local ParticipatingMediaVolume + local PointLight scattering
 * 6) GlobalWindField GPU gust sampling & smooth monotonic advection
 * 7) Fog + LightShafts OFF -> 0 Pass / 0 VRAM + LightShafts radial crepuscular ray check
 * 8) Dual-View isolation (performance 13.5 MiB vs balanced 21.1 MiB, independent outputs)
 * 9) Real GPU timestamps (GlobalWind/GustBake, FogView/InjectAndScatter, FogView/Integrate, LightShafts)
 */
export async function runVolumetricFogW2GpuOracle(device) {
  const graphics = new GraphicsContext(device);
  const envRuntime = new PhysicalEnvironmentRuntime(device);
  const atmosView = new AtmosphereView(device);
  const fogView = new FogView(device);
  const lightShafts = new LightShaftsPass(device);
  const hasTimestamp = device.features.has("timestamp-query");

  const checks = [];
  const metrics = {};
  const record = (name, ok, detail) => {
    checks.push({ name, ok, detail });
    assert.ok(ok, `W2 gate failed [${name}]: ${JSON.stringify(detail)}`);
  };

  try {
    await Promise.all([
      envRuntime.preparePipelines(false),
      atmosView.preparePipelines(),
      fogView.prepare({ shadows: false, localLights: false }),
      fogView.prepare({ shadows: true, localLights: false }),
      fogView.prepare({ shadows: false, localLights: true }),
      lightShafts.preparePipelines(),
    ]);

    // -------------------------------------------------------------------------
    // Shared probe compute pipeline for sampling fog_sample_froxel,
    // fog_evaluate_unified, fog_eval_analytic_height, aerial LUT, and wind.
    // -------------------------------------------------------------------------
    const probeShader = device.createShaderModule({
      code: /* wgsl */ `
${ATMOSPHERE_RUNTIME_WGSL}
${GLOBAL_WIND_TYPES_WGSL}
${FOG_TYPES_AND_SAMPLING_WGSL}

struct ProbeQuery {
  // xyz: ray_dir, w: distance_m
  dir_dist: vec4f,
  // xyz: origin_world, w: mode (0=froxel, 1=unified, 2=analytic, 3=aerial, 4=wind)
  origin_mode: vec4f,
  // xy: screen_uv, zw: reserved
  uv_pad: vec4f,
};

@group(0) @binding(0) var<uniform> fog: FogParameters;
@group(0) @binding(1) var<uniform> environment: PhysicalEnvironmentParameters;
@group(0) @binding(2) var<uniform> wind: GlobalWindParameters;
@group(0) @binding(3) var fog_integrated: texture_3d<f32>;
@group(0) @binding(4) var trans_lut: texture_2d<f32>;
@group(0) @binding(5) var sky_irr_lut: texture_2d<f32>;
@group(0) @binding(6) var aerial_lut: texture_3d<f32>;
@group(0) @binding(7) var gust_tex: texture_2d<f32>;
@group(0) @binding(8) var linear_sampler: sampler;
@group(0) @binding(9) var repeat_sampler: sampler;
@group(0) @binding(10) var<storage, read> queries: array<ProbeQuery>;
@group(0) @binding(11) var<storage, read_write> results: array<vec4f>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let idx = id.x;
  if (idx >= arrayLength(&queries)) {
    return;
  }
  let q = queries[idx];
  let ray_dir = normalize(q.dir_dist.xyz);
  let dist_m = q.dir_dist.w;
  let origin = q.origin_mode.xyz;
  let mode = u32(q.origin_mode.w + 0.5);
  let uv = q.uv_pad.xy;

  if (mode == 0u) {
    let f = fog_sample_froxel(uv, dist_m, fog, fog_integrated, linear_sampler);
    results[idx * 2u] = vec4f(f.inscattering, f.transmittance.x);
    results[idx * 2u + 1u] = vec4f(f.transmittance, dist_m);
  } else if (mode == 1u) {
    let f = fog_evaluate_unified(uv, origin, ray_dir, dist_m, dist_m, false, fog, environment, fog_integrated, trans_lut, sky_irr_lut, linear_sampler);
    results[idx * 2u] = vec4f(f.inscattering, f.transmittance.x);
    results[idx * 2u + 1u] = vec4f(f.transmittance, dist_m);
  } else if (mode == 2u) {
    let f = fog_eval_analytic_height(origin, ray_dir, 0.0, dist_m, fog, environment, trans_lut, sky_irr_lut, linear_sampler);
    results[idx * 2u] = vec4f(f.inscattering, f.transmittance.x);
    results[idx * 2u + 1u] = vec4f(f.transmittance, dist_m);
  } else if (mode == 3u) {
    let sun_irr = atmosphere_sun_irradiance(origin, environment, trans_lut, linear_sampler);
    let start_km = atmosphere_world_to_planet_radius(origin, environment.world_to_unit, environment.bottom_radius);
    let end_km = atmosphere_world_to_planet_radius(origin + ray_dir * dist_m, environment.world_to_unit, environment.bottom_radius);
    let aerial = atmosphere_aerial_lookup(uv, start_km, end_km, environment, trans_lut, aerial_lut, linear_sampler);
    results[idx * 2u] = vec4f(sun_irr, aerial.transmittance.x);
    results[idx * 2u + 1u] = vec4f(aerial.inscattering, aerial.transmittance.x);
  } else {
    let w = wind_sample_world(origin, wind, gust_tex, repeat_sampler);
    let adv = wind_advect_xz(origin.xz, wind, 1.0);
    results[idx * 2u] = vec4f(w, 0.0);
    results[idx * 2u + 1u] = vec4f(adv, 0.0, 0.0);
  }
}
`,
    });
    const probePipe = await device.createComputePipelineAsync({
      label: "W2Oracle/Probe",
      layout: "auto",
      compute: { module: probeShader, entryPoint: "main" },
    });

    async function runProbes(fogOwner, envView, queriesList) {
      const count = queriesList.length;
      const qData = new Float32Array(count * 12);
      for (let i = 0; i < count; i++) {
        const q = queriesList[i];
        qData.set(q.dir, i * 12 + 0);
        qData[i * 12 + 3] = q.dist;
        qData.set(q.origin, i * 12 + 4);
        qData[i * 12 + 7] = q.mode;
        qData[i * 12 + 8] = q.uv[0];
        qData[i * 12 + 9] = q.uv[1];
      }
      const qBuf = device.createBuffer({
        size: qData.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      const rBuf = device.createBuffer({
        size: count * 2 * 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
      });
      device.queue.writeBuffer(qBuf, 0, qData);
      const bg = device.createBindGroup({
        layout: probePipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: fogOwner.parameters } },
          { binding: 1, resource: { buffer: envView.parameters } },
          { binding: 2, resource: { buffer: envView.wind.uniform } },
          { binding: 3, resource: fogOwner.integratedView },
          { binding: 4, resource: envView.luts.views.transmittance },
          { binding: 5, resource: envView.luts.views.irradiance },
          { binding: 6, resource: envView.atmosphereView.aerialPerspective },
          { binding: 7, resource: envView.wind.gustView },
          { binding: 8, resource: envView.luts.sampler },
          { binding: 9, resource: envView.wind.sampler },
          { binding: 10, resource: { buffer: qBuf } },
          { binding: 11, resource: { buffer: rBuf } },
        ],
      });
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(probePipe);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(Math.ceil(count / 64));
      pass.end();
      device.queue.submit([enc.finish()]);
      const raw = await readFloatBuffer(device, rBuf, count * 8);
      qBuf.destroy();
      rBuf.destroy();
      const out = [];
      for (let i = 0; i < count; i++) {
        out.push({
          a: [raw[i * 8 + 0], raw[i * 8 + 1], raw[i * 8 + 2], raw[i * 8 + 3]],
          b: [raw[i * 8 + 4], raw[i * 8 + 5], raw[i * 8 + 6], raw[i * 8 + 7]],
        });
      }
      return out;
    }

    // Helper to stage and encode atmosphere + fog for a scene & camera.
    function encodeEnvAndFog(scene, camera, fogOwner, opts = {}) {
      const gpuCam = new GPUCameraState(device, camera);
      const enc = device.createCommandEncoder();
      const cmd = makeFakeCommand(device, enc);
      gpuCam.update(cmd);

      const baseSnap = scene.physical_environment.snapshot();
      const froxelActive = scene.volumetrics.enabled && scene.volumetrics.heightFog.froxelEnabled;
      const desiredAerialStart = froxelActive ? scene.volumetrics.heightFog.froxelMaxDistance * 0.001 : 0.0;
      const snap = {
        ...baseSnap,
        mediaEnabled: scene.volumetrics.enabled,
        optical: { ...DEFAULT_ATMOSPHERE_OPTICAL_PROFILE, aerialStartDistanceKm: desiredAerialStart },
      };

      const gen = envRuntime.record(enc, snap, (buf, data) => device.queue.writeBuffer(buf, 0, data));
      const view = envRuntime.selectView(
        cmd,
        snap,
        [camera.position.x, camera.position.y, camera.position.z],
        false,
        undefined,
        false,
        atmosView,
        gpuCam.view_projection_matrix_inverse
      );
      atmosView.encode(cmd, {
        parameters: envRuntime.parameters,
        luts: envRuntime.luts,
        snapshot: snap,
        cameraPosition: [camera.position.x, camera.position.y, camera.position.z],
        inverseViewProjection: gpuCam.view_projection_matrix_inverse,
        environmentGeneration: envRuntime.queryGeneration,
      });

      const fogFrame = fogOwner.stage(cmd, scene, camera, opts.localLightWork ?? null, undefined, {
        viewProjection: gpuCam.viewProjectionMatrix,
        inverseViewProjection: gpuCam.view_projection_matrix_inverse,
        frameIndex: opts.frameIndex ?? 0,
        resetHistory: opts.resetHistory ?? true,
      });
      if (fogFrame.enabled && fogFrame.froxelEnabled) {
        fogOwner.encode(cmd, fogFrame, view, opts.localLightWork ?? null, opts.vsm);
      }

      device.queue.submit([enc.finish()]);
      if (gen !== null) {
        envRuntime.commit(gen, Promise.resolve());
      }
      envRuntime.commitViews(Promise.resolve());
      atmosView.commit();
      fogOwner.commit(Promise.resolve());
      gpuCam.destroy();
      return { view, fogFrame };
    }

    // =========================================================================
    // GATE 1: Uniform-medium Froxel 3D integration vs exact analytic Beer-Lambert (< 2%)
    // =========================================================================
    {
      const scene = new Scene();
      setSunAngle(scene, 35, 25);
      scene.physical_environment.solarEnabled = true;
      scene.volumetrics.configureHeight({
        enabled: true,
        froxelEnabled: true,
        froxelQuality: "balanced",
        froxelNear: 0.5,
        froxelMaxDistance: 300.0,
        scattering: [0.008, 0.008, 0.008],
        extinction: [0.01, 0.01, 0.01],
        baseHeight: 0.0,
        heightFalloff: 0.0, // Uniform medium for exact closed-form Beer-Lambert verification
        secondDensity: 0.0,
        noiseStrength: 0.0,
        temporalBlend: 0.0, // Deterministic single-frame integration
        skyContribution: 0.0,
        solarLighting: true,
        shadows: false,
        localLighting: false,
        g: 0.65,
      });
      const cam = makeCamera([0, 10, 0], 0, 0);
      const { view } = encodeEnvAndFog(scene, cam, fogView, { resetHistory: true });

      const distances = [10, 25, 50, 100, 150, 200, 250, 290];
      const queries = [
        { origin: [0, 10, 0], dir: [0, 0, -1], dist: 100, mode: 3, uv: [0.5, 0.5] }, // fetch GPU sun_irr
        ...distances.map((d) => ({ origin: [0, 10, 0], dir: [0, 0, -1], dist: d, mode: 0, uv: [0.5, 0.5] })),
      ];
      const res = await runProbes(fogView, view, queries);
      const sunIrr = res[0].a.slice(0, 3);
      const sunDir = scene.physical_environment.snapshot().sunDirectionWorld;
      const cosTheta = -sunDir[2]; // view_dir = (0, 0, -1)
      const phase = cpuHgDrainePhase(cosTheta, 0.65);

      let maxTransRelErr = 0;
      let maxInScatRelErr = 0;
      const samples = [];
      for (let i = 0; i < distances.length; i++) {
        const d = distances[i];
        const gpuL = res[i + 1].a.slice(0, 3);
        const gpuT = res[i + 1].b[0];
        const exactT = Math.exp(-0.01 * d);
        const exactL = sunIrr.map((s) => (0.008 / 0.01) * s * phase * (1 - exactT));
        const tErr = Math.abs(gpuT - exactT) / Math.max(exactT, 1e-4);
        const lErr =
          Math.abs(gpuL[0] - exactL[0]) / Math.max(exactL[0], 1e-4);
        maxTransRelErr = Math.max(maxTransRelErr, tErr);
        maxInScatRelErr = Math.max(maxInScatRelErr, lErr);
        samples.push({ d, gpuT: +gpuT.toFixed(5), exactT: +exactT.toFixed(5), tErr: +(tErr * 100).toFixed(3), lErr: +(lErr * 100).toFixed(3) });
      }
      metrics.froxelBeerLambert = {
        maxTransRelErrPct: +(maxTransRelErr * 100).toFixed(3),
        maxInScatRelErrPct: +(maxInScatRelErr * 100).toFixed(3),
        samples,
      };
      record(
        "gate1_froxel_beer_lambert_lt_2pct",
        maxTransRelErr < 0.02 && maxInScatRelErr < 0.02,
        metrics.froxelBeerLambert
      );

      // =========================================================================
      // GATE 2: 300 m Distance Seam Zero Double-Counting & Smooth Continuity (Anchor A3)
      // =========================================================================
      const seamDists = [295, 299.9, 300.0, 300.1, 305, 500];
      const seamQueries = [
        ...seamDists.map((d) => ({ origin: [0, 10, 0], dir: [0, 0, -1], dist: d, mode: 1, uv: [0.5, 0.5] })),
        { origin: [0, 10, 0], dir: [0, 0, -1], dist: 295, mode: 3, uv: [0.5, 0.5] }, // aerial at 295m must be 0
        { origin: [0, 10, 0], dir: [0, 0, -1], dist: 3000, mode: 3, uv: [0.5, 0.5] }, // aerial at 3000m must be > 0
      ];
      const seamRes = await runProbes(fogView, view, seamQueries);
      const tVals = seamDists.map((_, i) => seamRes[i].b[0]);
      const lVals = seamDists.map((_, i) => seamRes[i].a[0]);
      const monotonicT = tVals[0] > tVals[1] && tVals[1] >= tVals[2] - 1e-4 && tVals[2] >= tVals[3] - 1e-4 && tVals[3] > tVals[4] && tVals[4] > tVals[5];
      const seamJumpT = Math.abs(tVals[3] - tVals[1]);
      const seamJumpL = Math.abs(lVals[3] - lVals[1]) / Math.max(lVals[1], 1e-4);
      const aerialAt295 = seamRes[seamDists.length].b; // rgba: rgb=inscat, a=transmittance
      const aerialAt3000 = seamRes[seamDists.length + 1].b;
      const zeroDoubleCountAerial295 =
        aerialAt295[0] + aerialAt295[1] + aerialAt295[2] < 1e-5 && Math.abs(aerialAt295[3] - 1.0) < 1e-4;
      const aerialActiveAt3000 = aerialAt3000[0] + aerialAt3000[1] + aerialAt3000[2] > 1e-4;
      metrics.seam300m = {
        distances: seamDists,
        transmittance: tVals.map((v) => +v.toFixed(5)),
        inScatteringR: lVals.map((v) => +v.toFixed(5)),
        seamJumpT: +seamJumpT.toFixed(5),
        seamJumpLRel: +seamJumpL.toFixed(5),
        aerial295: aerialAt295.map((v) => +v.toFixed(5)),
        aerial3000: aerialAt3000.map((v) => +v.toFixed(5)),
      };
      record(
        "gate2_300m_seam_continuity_and_zero_double_count",
        monotonicT && seamJumpT < 0.02 && seamJumpL < 0.03 && zeroDoubleCountAerial295 && aerialActiveAt3000,
        metrics.seam300m
      );
    }

    // =========================================================================
    // GATE 3: VSM Shadow Occluder Volumetric Light-Shaft Contrast
    // =========================================================================
    {
      const scene = new Scene();
      setSunAngle(scene, 45, 0);
      scene.physical_environment.solarEnabled = true;
      scene.volumetrics.configureHeight({
        enabled: true,
        froxelEnabled: true,
        froxelQuality: "balanced",
        froxelNear: 0.5,
        froxelMaxDistance: 300.0,
        scattering: [0.015, 0.015, 0.015],
        extinction: [0.018, 0.018, 0.018],
        heightFalloff: 0.0,
        noiseStrength: 0.0,
        temporalBlend: 0.0,
        skyContribution: 0.0,
        solarLighting: true,
        shadows: true,
        localLighting: false,
      });

      // Construct a synthetic 1-clip VSM atlas (128x128 depth32float) where the left half (light.x < 0)
      // has an occluder at depth 0.15 (casting volumetric shadow), and right half (light.x > 0) is open (depth 1.0).
      const pageSize = 128;
      const atlasTex = device.createTexture({
        label: "W2Oracle/SyntheticVsmAtlas",
        size: [pageSize, pageSize, 1],
        format: "depth32float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      // Render left half at Reverse-Z depth z = 0.95 (occluder closer to light: stored > reference => shadowed),
      // while right half stays cleared to 0.0 (open sky / lit).
      const depthRenderPipe = await device.createRenderPipelineAsync({
        layout: "auto",
        vertex: {
          module: device.createShaderModule({
            code: /* wgsl */ `
@vertex fn vs(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4f {
  var pos = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(0.0, -1.0), vec2f(0.0, 1.0),
    vec2f(-1.0, -1.0), vec2f(0.0, 1.0), vec2f(-1.0, 1.0)
  );
  return vec4f(pos[vid], 0.95, 1.0);
}`,
          }),
          entryPoint: "vs",
        },
        depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" },
      });
      {
        const enc = device.createCommandEncoder();
        const rp = enc.beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: {
            view: atlasTex.createView(),
            depthClearValue: 0.0,
            depthLoadOp: "clear",
            depthStoreOp: "store",
          },
        });
        rp.setPipeline(depthRenderPipe);
        rp.draw(6);
        rp.end();
        device.queue.submit([enc.finish()]);
      }

      // Pack VsmSamplingConstants:
      // light_view = identity (light.x = world.x, light.y = world.y, light.z = world.z)
      // clip 0 origin = (0, 0), extent = 200, pages = 1 -> single world page (0,0) covering x,y in [0, 200].
      // Camera sits at (100, 100, 0) looking along -Z so left half of screen has x < 100 (shadowed z=0.95),
      // right half has x > 100 (lit z=0.0).
      // depth_range = (minZ=-200, maxZ=200, invRange=1/400, valid=1.0) -> at z=-60, ref = 0.65 < 0.95!
      const vsmConstBytes = 64 + VSM_MAX_CLIP_LEVELS * 16 + 10 * 16;
      const vsmConstBuf = device.createBuffer({
        size: vsmConstBytes,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const vsmData = new ArrayBuffer(vsmConstBytes);
      const vf32 = new Float32Array(vsmData);
      const vu32 = new Uint32Array(vsmData);
      // Identity light_view
      vf32[0] = 1;
      vf32[5] = 1;
      vf32[10] = 1;
      vf32[15] = 1;
      // clip_origin_extent[0]: origin=(0, 0), extent=200
      const clipBase = 16;
      vf32[clipBase + 0] = 0;
      vf32[clipBase + 1] = 0;
      vf32[clipBase + 2] = 200;
      vf32[clipBase + 3] = 0;
      const tailBase = clipBase + VSM_MAX_CLIP_LEVELS * 4;
      // dimensions: pages=1, pageSize=128, border=0, atlasPages=1
      vu32[tailBase + 0] = 1;
      vu32[tailBase + 1] = pageSize;
      vu32[tailBase + 2] = 0;
      vu32[tailBase + 3] = 1;
      // control: clipLevels=1, generation=1, filterMode=0 (point), temporal=0
      vu32[tailBase + 4] = 1;
      vu32[tailBase + 5] = 1;
      vu32[tailBase + 6] = 0;
      vu32[tailBase + 7] = 0;
      // filter_params: angular_bias=0, depth_bias=0, transition=0, light_size=0
      vf32[tailBase + 8] = 0;
      vf32[tailBase + 9] = 0;
      vf32[tailBase + 10] = 0;
      vf32[tailBase + 11] = 0;
      // depth_range: min=-200, max=200, inv=1/400, valid=1
      vf32[tailBase + 12] = -200;
      vf32[tailBase + 13] = 200;
      vf32[tailBase + 14] = 1 / 400;
      vf32[tailBase + 15] = 1.0;
      // selector: camera=(100,100,0), distMult=1.0
      vf32[tailBase + 20] = 100;
      vf32[tailBase + 21] = 100;
      vf32[tailBase + 22] = 0;
      vf32[tailBase + 23] = 1.0;
      device.queue.writeBuffer(vsmConstBuf, 0, vsmData);

      // 5 descriptors (1 fine + 2x2 coarse): slot=(0,0), status=VSM_QUERY_FINE (0), reserved=0
      const descBuf = device.createBuffer({
        size: 16 * 8,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(descBuf, 0, new Uint32Array(32));
      const vsmSampler = device.createSampler({ minFilter: "nearest", magFilter: "nearest" });

      const cam = makeCamera([100, 100, 0], 0, 0);
      const { view } = encodeEnvAndFog(scene, cam, fogView, {
        resetHistory: true,
        vsm: {
          constants: vsmConstBuf,
          descriptors: { buffer: descBuf, offset: 0, size: 16 * 8 },
          atlas: atlasTex.createView(),
          sampler: vsmSampler,
        },
      });
      // Probe left (uv.x=0.25 -> world x < 100, shadowed) vs right (uv.x=0.75 -> world x > 100, lit) at d=60m.
      const res = await runProbes(fogView, view, [
        { origin: [100, 100, 0], dir: [-0.3, 0, -0.95], dist: 60, mode: 0, uv: [0.25, 0.5] },
        { origin: [100, 100, 0], dir: [0.3, 0, -0.95], dist: 60, mode: 0, uv: [0.75, 0.5] },
      ]);
      const shadowLum = res[0].a[0] + res[0].a[1] + res[0].a[2];
      const litLum = res[1].a[0] + res[1].a[1] + res[1].a[2];
      const contrastRatio = litLum / Math.max(shadowLum, 1e-6);
      metrics.vsmVolumetricShadow = {
        shadowedLum: +shadowLum.toFixed(6),
        litLum: +litLum.toFixed(6),
        contrastRatio: +contrastRatio.toFixed(2),
      };
      record("gate3_vsm_volumetric_shadow_contrast", litLum > 0.005 && contrastRatio > 5.0, metrics.vsmVolumetricShadow);
      atlasTex.destroy();
      vsmConstBuf.destroy();
      descBuf.destroy();
    }

    // =========================================================================
    // GATE 4: Dual-Layer Analytic Exponential Height Fog + dy=0 Zero Singularity
    // =========================================================================
    {
      const sceneOff = new Scene();
      setSunAngle(sceneOff, 30, 0);
      sceneOff.volumetrics.configureHeight({
        enabled: true,
        froxelEnabled: false,
        scattering: [0.001, 0.001, 0.001],
        extinction: [0.0012, 0.0012, 0.0012],
        baseHeight: 0.0,
        heightFalloff: 0.01,
        secondDensity: 0.0,
        secondBaseHeight: 0.0,
        secondHeightFalloff: 0.2,
        skyContribution: 0.5,
      });
      const cam = makeCamera([0, 2, 0], 0, 0);
      const { view: viewOff } = encodeEnvAndFog(sceneOff, cam, fogView);
      const resOff = await runProbes(fogView, viewOff, [
        { origin: [0, 2, 0], dir: [0, 0, -1], dist: 500, mode: 2, uv: [0.5, 0.5] }, // exact horizontal dy=0
        { origin: [0, 2, 0], dir: [0, 0.5, -0.8660254], dist: 500, mode: 2, uv: [0.5, 0.5] }, // looking up
      ]);

      // Exact analytic check for horizontal dy=0 at y=2, base=0, falloff=0.01, ext=0.0012, dist=500:
      const expectedHorizT = Math.exp(-0.0012 * Math.exp(-2 * 0.01) * 500);
      const gpuHorizT = resOff[0].b[0];
      const horizRelErr = Math.abs(gpuHorizT - expectedHorizT) / expectedHorizT;
      const horizFinite = Number.isFinite(gpuHorizT) && Number.isFinite(resOff[0].a[0]);
      const upVsHoriz = resOff[1].b[0] > gpuHorizT; // Looking up enters thinner air -> higher transmittance

      const sceneValley = new Scene();
      setSunAngle(sceneValley, 30, 0);
      sceneValley.volumetrics.configureHeight({
        enabled: true,
        froxelEnabled: false,
        scattering: [0.001, 0.001, 0.001],
        extinction: [0.0012, 0.0012, 0.0012],
        baseHeight: 0.0,
        heightFalloff: 0.01,
        secondDensity: 8.0, // Strong valley ground mist layer
        secondBaseHeight: 0.0,
        secondHeightFalloff: 0.15,
        skyContribution: 0.5,
      });
      const { view: viewValley } = encodeEnvAndFog(sceneValley, cam, fogView);
      const resValley = await runProbes(fogView, viewValley, [
        { origin: [0, 2, 0], dir: [0, 0, -1], dist: 500, mode: 2, uv: [0.5, 0.5] },
      ]);
      const valleyT = resValley[0].b[0];
      metrics.dualLayerAnalytic = {
        expectedHorizT: +expectedHorizT.toFixed(6),
        gpuHorizT: +gpuHorizT.toFixed(6),
        horizRelErrPct: +(horizRelErr * 100).toFixed(4),
        upTransmittance: +resOff[1].b[0].toFixed(6),
        valleyTransmittance: +valleyT.toFixed(6),
      };
      record(
        "gate4_dual_layer_analytic_and_dy0_stability",
        horizFinite && horizRelErr < 0.001 && upVsHoriz && valleyT < gpuHorizT * 0.5,
        metrics.dualLayerAnalytic
      );
    }

    // =========================================================================
    // GATE 5: Local ParticipatingMediaVolume + Local PointLight Scattering
    // =========================================================================
    {
      const scene = new Scene();
      scene.physical_environment.solarEnabled = false;
      scene.volumetrics.configureHeight({
        enabled: false,
        froxelEnabled: true,
        froxelQuality: "balanced",
        froxelNear: 0.5,
        froxelMaxDistance: 300.0,
        scattering: [0, 0, 0],
        extinction: [0, 0, 0],
        solarLighting: false,
        shadows: false,
        localLighting: true,
        skyContribution: 0.0,
        temporalBlend: 0.0,
        noiseStrength: 0.0,
      });
      // Add a dense 20x20x20 local fog volume centered at (0, 5, -30)
      scene.volumetrics.add({
        particle_spec: {
          scattering: [0.08, 0.07, 0.06],
          extinction: [0.09, 0.08, 0.07],
          radius: 0.0, // box [-0.5, 0.5]^3 scaled to 20x20x20
          g: 0.3,
        },
        transform: { matrix: makeBoxMatrix(0, 5, -30, 20, 20, 20) },
        fade_distance: 0.1,
        density: 1.0,
      });
      // Add a bright warm point light inside the local fog volume at (0, 5, -30)
      const light = new PointLight();
      light.position.set(0, 5, -30);
      light.color.set(1.0, 0.65, 0.3);
      light.intensity = 5000.0;
      light.distance = 40.0;
      scene.add(light);
      scene.updateMatrices();

      const cam = makeCamera([0, 5, 0], 0, 0);
      await GPUDatabase.preparePipelines(graphics);
      const lightCol = new GPULightCollection(graphics, scene.lights);
      const localWorkGen = new LocalLightWorkGenerator(device, 1, graphics);
      await localWorkGen.ready;
      const gpuCam = new GPUCameraState(device, cam);

      const cmd = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      gpuCam.update(cmd);
      lightCol.update(cmd, false, false);
      const pub = localLightPublication(lightCol);
      const localWork = localWorkGen.prepare({
        publication: pub,
        view: {
          width: 1280,
          height: 720,
          near: cam.near,
          far: cam.far,
          depthConversion: [0, cam.near],
          projection: [gpuCam.projectionMatrix[0], gpuCam.projectionMatrix[5], 0, 0],
          view: cam.viewMatrix,
        },
        frameIndex: 0,
        deviceEpoch: 1,
        mode: 1,
        media: false,
      });
      localWorkGen.encode(cmd, localWork);
      cmd.finish();
      await cmd.gpuDone;

      const { view } = encodeEnvAndFog(scene, cam, fogView, { localLightWork: localWork, resetHistory: true });
      const res = await runProbes(fogView, view, [
        { origin: [0, 5, 0], dir: [0, 0, -1], dist: 60, mode: 0, uv: [0.5, 0.5] }, // center hits volume + point light
        { origin: [0, 5, 0], dir: [0.7, 0, -0.714], dist: 60, mode: 0, uv: [0.95, 0.5] }, // edge misses volume
      ]);
      const hitLum = res[0].a[0] + res[0].a[1] + res[0].a[2];
      const missLum = res[1].a[0] + res[1].a[1] + res[1].a[2];
      const hitT = res[0].b[0];
      const missT = res[1].b[0];
      metrics.localVolumeAndPointLight = {
        hitRgb: res[0].a.slice(0, 3).map((v) => +v.toFixed(4)),
        hitTransmittance: +hitT.toFixed(4),
        missLum: +missLum.toFixed(6),
        missTransmittance: +missT.toFixed(4),
      };
      record(
        "gate5_local_media_volume_and_point_light",
        hitLum > 0.05 && hitT < 0.5 && missLum < 1e-4 && missT > 0.99,
        metrics.localVolumeAndPointLight
      );
      gpuCam.destroy();
      localWorkGen.destroy();
      lightCol.destroy();
    }

    // =========================================================================
    // GATE 6: GlobalWindField GPU Gust Sampling & Monotonic Advection
    // =========================================================================
    {
      const scene = new Scene();
      scene.physical_environment.setWind({ direction: [1, 0], speedMetersPerSecond: 12.0, gustStrength: 0.4, gustFrequencyHz: 0.2 });
      scene.physical_environment.timeSeconds = 10.0;
      const cam = makeCamera([0, 5, 0], 0, 0);
      const { view: viewT0 } = encodeEnvAndFog(scene, cam, fogView);
      const wQueries = Array.from({ length: 16 }, (_, i) => ({
        origin: [i * 19.0, 4.0, i * 11.0],
        dir: [0, 0, -1],
        dist: 10,
        mode: 4,
        uv: [0.5, 0.5],
      }));
      const resT0 = await runProbes(fogView, viewT0, wQueries);

      scene.physical_environment.timeSeconds = 12.0; // +2s at 12 m/s => +24 m advection
      const { view: viewT1 } = encodeEnvAndFog(scene, cam, fogView);
      const resT1 = await runProbes(fogView, viewT1, [wQueries[0]]);

      const speeds = resT0.map((r) => Math.hypot(r.a[0], r.a[1], r.a[2]));
      const meanSpeed = speeds.reduce((a, b) => a + b, 0) / speeds.length;
      const variance = speeds.reduce((a, b) => a + (b - meanSpeed) ** 2, 0) / speeds.length;
      const advDeltaX = resT0[0].b[0] - resT1[0].b[0]; // wind_advect_xz subtracts advect_offset
      metrics.globalWind = {
        meanSpeed: +meanSpeed.toFixed(4),
        gustStdDev: +Math.sqrt(variance).toFixed(4),
        advectDeltaX2s: +advDeltaX.toFixed(4),
        expectedDeltaX2s: 24.0,
      };
      record(
        "gate6_global_wind_gust_and_monotonic_advection",
        Math.sqrt(variance) > 0.05 && Math.abs(advDeltaX - 24.0) < 0.05 && Number.isFinite(meanSpeed),
        metrics.globalWind
      );
    }

    // =========================================================================
    // GATE 7: Fog + LightShafts OFF -> 0 Pass / 0 VRAM + LightShafts Crepuscular Rays
    // =========================================================================
    {
      const idleFog = new FogView(device);
      const idleShafts = new LightShaftsPass(device);
      const sceneOff = new Scene();
      const cam = makeCamera([0, 5, 0], 0, 0);
      encodeEnvAndFog(sceneOff, cam, idleFog);
      const idleFogBytes = idleFog.allocatedFroxelBytes;
      const idleShaftsBytes = idleShafts.allocatedBytes;
      idleFog.destroy();
      idleShafts.destroy();

      // Now test active LightShaftsPass on a synthetic 320x180 depth buffer:
      // upper half = sky (z=0.0 under Reverse-Z), lower half = mountain silhouette (z=0.5),
      // sun projected near screen center (0.5, 0.35).
      const depthW = 320;
      const depthH = 180;
      const depthTex = device.createTexture({
        size: [depthW, depthH, 1],
        format: "depth32float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      const mountainPipe = await device.createRenderPipelineAsync({
        layout: "auto",
        vertex: {
          module: device.createShaderModule({
            code: /* wgsl */ `
@vertex fn vs(@builtin(vertex_index) vid: u32) -> @builtin(position) vec4f {
  // Lower half NDC y in [-1, 0] -> screen bottom half is mountain occluder (z=0.5).
  var pos = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(1.0, 0.0),
    vec2f(-1.0, -1.0), vec2f(1.0, 0.0), vec2f(-1.0, 0.0)
  );
  return vec4f(pos[vid], 0.5, 1.0);
}`,
          }),
          entryPoint: "vs",
        },
        depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" },
      });
      {
        const enc = device.createCommandEncoder();
        const rp = enc.beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: {
            view: depthTex.createView(),
            depthClearValue: 0.0, // Reverse-Z sky = 0.0
            depthLoadOp: "clear",
            depthStoreOp: "store",
          },
        });
        rp.setPipeline(mountainPipe);
        rp.draw(6);
        rp.end();
        device.queue.submit([enc.finish()]);
      }

      const sceneShafts = new Scene();
      setSunAngle(sceneShafts, 15, 180); // Sun straight ahead along -Z, elevated 15 deg
      sceneShafts.volumetrics.configureLightShafts({ enabled: true, intensity: 1.0, decay: 0.95, density: 0.9, weight: 0.35 });
      const gpuCam = new GPUCameraState(device, cam);
      const enc = device.createCommandEncoder();
      const cmd = makeFakeCommand(device, enc);
      gpuCam.update(cmd);
      const outView = lightShafts.encode(cmd, {
        settings: sceneShafts.volumetrics.lightShafts,
        environment: sceneShafts.physical_environment.snapshot(),
        viewProjection: gpuCam.viewProjectionMatrix,
        cameraPosition: [0, 5, 0],
        cameraForward: [0, 0, -1],
        sceneDepth: depthTex.createView(),
        internalWidth: depthW,
        internalHeight: depthH,
        frameIndex: 0,
      });
      // Read back shafts output texel just below the mountain horizon (should receive radial streaks from sky above!)
      const qW = Math.ceil(depthW / 4);
      const qH = Math.ceil(depthH / 4);
      const readPipe = await device.createComputePipelineAsync({
        layout: "auto",
        compute: {
          module: device.createShaderModule({
            code: /* wgsl */ `
@group(0) @binding(0) var tex: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> out: array<vec4f>;
@compute @workgroup_size(1) fn main() {
  let d = textureDimensions(tex);
  out[0] = textureLoad(tex, vec2i(i32(d.x / 2u), i32(d.y / 3u)), 0); // sky near sun
  out[1] = textureLoad(tex, vec2i(i32(d.x / 2u), i32(d.y * 6u / 10u)), 0); // below mountain edge (radial ray)
}`,
          }),
          entryPoint: "main",
        },
      });
      const rBuf = device.createBuffer({ size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      const rBg = device.createBindGroup({
        layout: readPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: outView },
          { binding: 1, resource: { buffer: rBuf } },
        ],
      });
      const rp2 = enc.beginComputePass();
      rp2.setPipeline(readPipe);
      rp2.setBindGroup(0, rBg);
      rp2.dispatchWorkgroups(1);
      rp2.end();
      device.queue.submit([enc.finish()]);
      const shaftVals = await readFloatBuffer(device, rBuf, 8);
      const skyShaftLum = shaftVals[0] + shaftVals[1] + shaftVals[2];
      const radialBelowHorizonLum = shaftVals[4] + shaftVals[5] + shaftVals[6];
      const activeShaftBytes = lightShafts.allocatedBytes;

      // Test backlight fade (camera looking away from sun -> 0 output)
      const camBack = makeCamera([0, 5, 0], 180, 0);
      const gpuCamBack = new GPUCameraState(device, camBack);
      const enc2 = device.createCommandEncoder();
      const cmd2 = makeFakeCommand(device, enc2);
      gpuCamBack.update(cmd2);
      const backView = lightShafts.encode(cmd2, {
        settings: sceneShafts.volumetrics.lightShafts,
        environment: sceneShafts.physical_environment.snapshot(),
        viewProjection: gpuCamBack.viewProjectionMatrix,
        cameraPosition: [0, 5, 0],
        cameraForward: [0, 0, 1],
        sceneDepth: depthTex.createView(),
        internalWidth: depthW,
        internalHeight: depthH,
        frameIndex: 1,
      });
      const rBg2 = device.createBindGroup({
        layout: readPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: backView },
          { binding: 1, resource: { buffer: rBuf } },
        ],
      });
      const rp3 = enc2.beginComputePass();
      rp3.setPipeline(readPipe);
      rp3.setBindGroup(0, rBg2);
      rp3.dispatchWorkgroups(1);
      rp3.end();
      device.queue.submit([enc2.finish()]);
      const backVals = await readFloatBuffer(device, rBuf, 8);
      const backLum = backVals[0] + backVals[1] + backVals[2];

      lightShafts.releaseTextures();
      const releasedShaftBytes = lightShafts.allocatedBytes;

      metrics.idleAndLightShafts = {
        idleFogBytes,
        idleShaftsBytes,
        activeShaftBytes,
        releasedShaftBytes,
        skyShaftLum: +skyShaftLum.toFixed(5),
        radialBelowHorizonLum: +radialBelowHorizonLum.toFixed(5),
        backlitLum: +backLum.toFixed(6),
      };
      record(
        "gate7_zero_vram_idle_and_light_shafts_crepuscular",
        idleFogBytes === 0 &&
          idleShaftsBytes === 0 &&
          releasedShaftBytes === 0 &&
          skyShaftLum > 0.01 &&
          radialBelowHorizonLum > 0.002 &&
          backLum < 1e-5,
        metrics.idleAndLightShafts
      );
      rBuf.destroy();
      depthTex.destroy();
      gpuCam.destroy();
      gpuCamBack.destroy();
    }

    // =========================================================================
    // GATE 8: Dual-View Isolation (performance 13.5 MiB vs balanced 21.1 MiB)
    // =========================================================================
    {
      const viewA = new FogView(device);
      const viewB = new FogView(device);
      await Promise.all([
        viewA.prepare({ shadows: false, localLights: false }),
        viewB.prepare({ shadows: false, localLights: false }),
      ]);
      const sceneA = new Scene();
      sceneA.volumetrics.configureHeight({
        enabled: true,
        froxelEnabled: true,
        froxelQuality: "performance",
        scattering: [0.002, 0.002, 0.002],
        extinction: [0.002, 0.002, 0.002],
        heightFalloff: 0.0,
        temporalBlend: 0.0,
        noiseStrength: 0.0,
      });
      const sceneB = new Scene();
      sceneB.volumetrics.configureHeight({
        enabled: true,
        froxelEnabled: true,
        froxelQuality: "balanced",
        scattering: [0.02, 0.02, 0.02],
        extinction: [0.02, 0.02, 0.02],
        heightFalloff: 0.0,
        temporalBlend: 0.0,
        noiseStrength: 0.0,
      });
      const cam = makeCamera([0, 5, 0], 0, 0);
      const { view: envA } = encodeEnvAndFog(sceneA, cam, viewA);
      const { view: envB } = encodeEnvAndFog(sceneB, cam, viewB);

      const bytesA = viewA.allocatedFroxelBytes;
      const bytesB = viewB.allocatedFroxelBytes;
      const [probeA, probeB] = await Promise.all([
        runProbes(viewA, envA, [{ origin: [0, 5, 0], dir: [0, 0, -1], dist: 100, mode: 0, uv: [0.5, 0.5] }]),
        runProbes(viewB, envB, [{ origin: [0, 5, 0], dir: [0, 0, -1], dist: 100, mode: 0, uv: [0.5, 0.5] }]),
      ]);
      const tA = probeA[0].b[0];
      const tB = probeB[0].b[0];
      metrics.dualViewIsolation = {
        viewAPerformanceMiB: +(bytesA / (1024 * 1024)).toFixed(2),
        viewBBalancedMiB: +(bytesB / (1024 * 1024)).toFixed(2),
        transmittanceA: +tA.toFixed(4),
        transmittanceB: +tB.toFixed(4),
      };
      record(
        "gate8_dual_view_isolation_and_tier_vram",
        bytesA === froxelVolumeSetBytes("performance") &&
          bytesB === froxelVolumeSetBytes("balanced") &&
          tA > 0.75 &&
          tB < 0.25,
        metrics.dualViewIsolation
      );
      viewA.destroy();
      viewB.destroy();
    }

    // =========================================================================
    // GATE 9: Real GPU Timestamps (Froxel 160x90x64 + LightShafts 1080p->480x270)
    // =========================================================================
    {
      const scene = new Scene();
      setSunAngle(scene, 20, 180);
      scene.volumetrics.configureHeight({
        enabled: true,
        froxelEnabled: true,
        froxelQuality: "balanced",
        scattering: [0.006, 0.006, 0.006],
        extinction: [0.008, 0.008, 0.008],
        noiseStrength: 0.3,
        temporalBlend: 0.9,
      });
      scene.volumetrics.configureLightShafts({ enabled: true, intensity: 0.6 });
      const cam = makeCamera([0, 5, 0], 0, 0);
      const gpuCam = new GPUCameraState(device, cam);

      const depth1080 = device.createTexture({
        size: [1920, 1080, 1],
        format: "depth32float",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      {
        const enc = device.createCommandEncoder();
        const rp = enc.beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: {
            view: depth1080.createView(),
            depthClearValue: 0.0,
            depthLoadOp: "clear",
            depthStoreOp: "store",
          },
        });
        rp.end();
        device.queue.submit([enc.finish()]);
      }

      const froxelTimesMs = [];
      const shaftsTimesMs = [];
      if (hasTimestamp) {
        const qs = device.createQuerySet({ type: "timestamp", count: 8 });
        const qResolve = device.createBuffer({ size: 64, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
        const qRead = device.createBuffer({ size: 64, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });

        // Warmup 1 frame
        encodeEnvAndFog(scene, cam, fogView, { frameIndex: 0, resetHistory: true });

        for (let iter = 0; iter < 5; iter++) {
          const enc = device.createCommandEncoder();
          const cmd = makeFakeCommand(device, enc);
          gpuCam.update(cmd);
          const snap = scene.physical_environment.snapshot();
          const gen = envRuntime.record(enc, snap, (b, d) => device.queue.writeBuffer(b, 0, d));
          const view = envRuntime.selectView(cmd, snap, [0, 5, 0], false, undefined, false, atmosView, gpuCam.view_projection_matrix_inverse);
          const fogFrame = fogView.stage(cmd, scene, cam, null, undefined, {
            viewProjection: gpuCam.viewProjectionMatrix,
            inverseViewProjection: gpuCam.view_projection_matrix_inverse,
            frameIndex: iter + 1,
            resetHistory: false,
          });

          // Bracket FogView 2 passes with timestamp writes via minimal compute markers
          const markerPipe = await device.createComputePipelineAsync({
            layout: "auto",
            compute: { module: device.createShaderModule({ code: "@compute @workgroup_size(1) fn main() {}" }), entryPoint: "main" },
          });
          const stamp = (idx) => {
            const p = enc.beginComputePass({
              timestampWrites: { querySet: qs, beginningOfPassWriteIndex: idx },
            });
            p.setPipeline(markerPipe);
            p.dispatchWorkgroups(1);
            p.end();
          };
          stamp(0);
          fogView.encode(cmd, fogFrame, view, null, undefined);
          stamp(1);
          lightShafts.encode(cmd, {
            settings: scene.volumetrics.lightShafts,
            environment: snap,
            viewProjection: gpuCam.viewProjectionMatrix,
            cameraPosition: [0, 5, 0],
            cameraForward: [0, 0, -1],
            sceneDepth: depth1080.createView(),
            internalWidth: 1920,
            internalHeight: 1080,
            frameIndex: iter + 1,
          });
          stamp(2);

          enc.resolveQuerySet(qs, 0, 4, qResolve, 0);
          enc.copyBufferToBuffer(qResolve, 0, qRead, 0, 32);
          device.queue.submit([enc.finish()]);
          if (gen !== null) {
            envRuntime.commit(gen, Promise.resolve());
          }
          envRuntime.commitViews(Promise.resolve());
          fogView.commit(Promise.resolve());

          await qRead.mapAsync(GPUMapMode.READ);
          const ts = new BigUint64Array(qRead.getMappedRange().slice(0));
          qRead.unmap();
          froxelTimesMs.push(Number(ts[1] - ts[0]) / 1e6);
          shaftsTimesMs.push(Number(ts[2] - ts[1]) / 1e6);
        }
        qs.destroy();
        qResolve.destroy();
        qRead.destroy();
      }

      const froxelMedianMs = median(froxelTimesMs);
      const shaftsMedianMs = median(shaftsTimesMs);
      metrics.gpuTimestampsMs = {
        timestampSupported: hasTimestamp,
        froxelBalanced160x90x64MedianMs: +froxelMedianMs.toFixed(4),
        lightShafts1080pQuarterMedianMs: +shaftsMedianMs.toFixed(4),
        froxelSamplesMs: froxelTimesMs.map((v) => +v.toFixed(4)),
        shaftsSamplesMs: shaftsTimesMs.map((v) => +v.toFixed(4)),
      };
      record(
        "gate9_gpu_timestamps_within_budget",
        !hasTimestamp || (froxelMedianMs > 0 && froxelMedianMs < 4.0 && shaftsMedianMs < 2.0),
        metrics.gpuTimestampsMs
      );
      depth1080.destroy();
      gpuCam.destroy();
    }

    return {
      name: "volumetric-fog-w2",
      ok: checks.every((c) => c.ok),
      checks,
      metrics,
    };
  } finally {
    lightShafts.destroy();
    fogView.destroy();
    atmosView.destroy();
    envRuntime.destroy();
  }
}
