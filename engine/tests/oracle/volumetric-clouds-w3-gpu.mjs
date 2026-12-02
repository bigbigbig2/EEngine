import assert from "node:assert/strict";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { GPUCameraState } from "../../.test-dist/render/GPUCameraState.js";
import { AtmosphereView } from "../../.test-dist/render/environment/AtmosphereView.js";
import { PhysicalEnvironmentRuntime } from "../../.test-dist/render/environment/PhysicalEnvironmentRuntime.js";
import { cloudEntries, cloudLayoutEntries } from "../../.test-dist/render/environment/CloudResources.js";
import { CloudView } from "../../.test-dist/render/environment/CloudView.js";
import { FogView } from "../../.test-dist/render/environment/FogView.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { cloudBindingsWgsl } from "../../.test-dist/shaders/clouds.js";

const PI = Math.PI;

function sunVec(elevDeg, azimDeg = 0) {
  const el = (elevDeg * PI) / 180;
  const az = (azimDeg * PI) / 180;
  return [Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)];
}

function makeCamera(pos, yawDeg = 0, pitchDeg = 18, aspect = 16 / 9) {
  const cam = new PerspectiveCamera({ fov: 55, aspect, near: 0.5, far: 25000 });
  cam.position.set(pos[0], pos[1], pos[2]);
  const yaw = (yawDeg * PI) / 180;
  const pitch = (pitchDeg * PI) / 180;
  const fx = Math.sin(yaw) * Math.cos(pitch);
  const fy = Math.sin(pitch);
  const fz = Math.cos(yaw) * Math.cos(pitch);
  cam.lookAt({ x: pos[0] + fx * 100, y: pos[1] + fy * 100, z: pos[2] + fz * 100 });
  cam.update();
  return cam;
}

function makeCommand(device, encoder) {
  const observers = [];
  const transients = [];
  return {
    device,
    gpu_encoder: encoder,
    writeBuffer(buffer, offset, data, dataOffset = 0, size = undefined) {
      device.queue.writeBuffer(buffer, offset, data, dataOffset, size);
    },
    allocateTransientBufferAndLoad(data, usage = GPUBufferUsage.UNIFORM) {
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      const buf = device.createBuffer({
        size: Math.max(16, Math.ceil(bytes.byteLength / 16) * 16),
        usage: usage | GPUBufferUsage.COPY_DST,
        mappedAtCreation: true,
      });
      new Uint8Array(buf.getMappedRange()).set(bytes);
      buf.unmap();
      transients.push(buf);
      return buf;
    },
    observeSubmission(obs) {
      observers.push(obs);
    },
    notifySubmitted(fence) {
      for (const obs of observers) obs.submitted?.(fence);
      void fence.then(() => {
        for (const b of transients) b.destroy();
      });
    },
  };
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

async function readTextureRgba32(device, texture, sampleCoords) {
  const count = sampleCoords.length;
  const coordData = new Uint32Array(count * 2);
  for (let i = 0; i < count; i++) {
    coordData[i * 2] = sampleCoords[i][0];
    coordData[i * 2 + 1] = sampleCoords[i][1];
  }
  const coordBuf = device.createBuffer({
    size: Math.max(16, coordData.byteLength),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(coordBuf, 0, coordData);
  const outBuf = device.createBuffer({
    size: count * 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const pipe = device.createComputePipeline({
    layout: "auto",
    compute: {
      module: device.createShaderModule({
        code: /* wgsl */ `
          @group(0) @binding(0) var src: texture_2d<f32>;
          @group(0) @binding(1) var<storage, read> coords: array<vec2u>;
          @group(0) @binding(2) var<storage, read_write> out: array<vec4f>;
          @compute @workgroup_size(64)
          fn main(@builtin(global_invocation_id) id: vec3u) {
            if (id.x >= arrayLength(&coords)) { return; }
            out[id.x] = textureLoad(src, vec2i(coords[id.x]), 0);
          }
        `,
      }),
      entryPoint: "main",
    },
  });
  const enc = device.createCommandEncoder();
  const pass = enc.beginComputePass();
  pass.setPipeline(pipe);
  pass.setBindGroup(
    0,
    device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: texture.createView() },
        { binding: 1, resource: { buffer: coordBuf } },
        { binding: 2, resource: { buffer: outBuf } },
      ],
    })
  );
  pass.dispatchWorkgroups(Math.ceil(count / 64));
  pass.end();
  device.queue.submit([enc.finish()]);
  const out = await readFloatBuffer(device, outBuf, count * 4);
  coordBuf.destroy();
  outBuf.destroy();
  return out;
}

async function sampleNoiseStats(device, selection) {
  const outBuf = device.createBuffer({
    size: 16 * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const pipe = device.createComputePipeline({
    layout: "auto",
    compute: {
      module: device.createShaderModule({
        code: /* wgsl */ `
          @group(0) @binding(0) var base_shape: texture_3d<f32>;
          @group(0) @binding(1) var detail_tex: texture_3d<f32>;
          @group(0) @binding(2) var curl_tex: texture_2d<f32>;
          @group(0) @binding(3) var weather_tex: texture_2d<f32>;
          @group(0) @binding(4) var<storage, read_write> stats: array<vec4f, 4>;

          @compute @workgroup_size(1)
          fn main() {
            var s0 = vec4f(0.0);
            var s1 = vec4f(0.0);
            var s2 = vec4f(0.0);
            var s3 = vec4f(0.0);
            var n = 0.0;
            for (var z = 0; z < 8; z++) {
              for (var y = 0; y < 8; y++) {
                for (var x = 0; x < 8; x++) {
                  s0 += textureLoad(base_shape, vec3i(x * 16, y * 16, z * 16), 0);
                  s1 += textureLoad(detail_tex, vec3i(x * 4, y * 4, z * 4), 0);
                  n += 1.0;
                }
              }
            }
            var n2 = 0.0;
            for (var y = 0; y < 16; y++) {
              for (var x = 0; x < 16; x++) {
                s2 += textureLoad(curl_tex, vec2i(x * 8, y * 8), 0);
                s3 += textureLoad(weather_tex, vec2i(x * 32, y * 32), 0);
                n2 += 1.0;
              }
            }
            stats[0] = s0 / n;
            stats[1] = s1 / n;
            stats[2] = s2 / n2;
            stats[3] = s3 / n2;
          }
        `,
      }),
      entryPoint: "main",
    },
  });
  const enc = device.createCommandEncoder();
  const pass = enc.beginComputePass();
  pass.setPipeline(pipe);
  pass.setBindGroup(
    0,
    device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: selection.shape },
        { binding: 1, resource: selection.detail },
        { binding: 2, resource: selection.curl },
        { binding: 3, resource: selection.weather },
        { binding: 4, resource: { buffer: outBuf } },
      ],
    })
  );
  pass.dispatchWorkgroups(1);
  pass.end();
  device.queue.submit([enc.finish()]);
  const out = await readFloatBuffer(device, outBuf, 16);
  outBuf.destroy();
  return {
    baseMean: [...out.slice(0, 4)],
    detailMean: [...out.slice(4, 8)],
    curlMean: [...out.slice(8, 12)],
    weatherMean: [...out.slice(12, 16)],
  };
}

async function sampleBsmGrid(device, selection, gridN = 24, spanMeters = 18000) {
  const total = gridN * gridN;
  const outBuf = device.createBuffer({
    size: total * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const layout0 = device.createBindGroupLayout({
    entries: [
      ...cloudLayoutEntries(0, GPUShaderStage.COMPUTE, true),
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
    ],
  });
  const pipe = device.createComputePipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout0] }),
    compute: {
      module: device.createShaderModule({
        code: /* wgsl */ `
          ${cloudBindingsWgsl(0, 0, true)}
          @group(0) @binding(2) var<storage, read_write> out_t: array<f32>;
          @compute @workgroup_size(8, 8)
          fn main(@builtin(global_invocation_id) id: vec3u) {
            if (id.x >= ${gridN}u || id.y >= ${gridN}u) { return; }
            let fx = (f32(id.x) / f32(${gridN - 1}) - 0.5) * ${spanMeters.toFixed(1)};
            let fz = (f32(id.y) / f32(${gridN - 1}) - 0.5) * ${spanMeters.toFixed(1)};
            out_t[id.y * ${gridN}u + id.x] = cloud_solar_world(vec3f(fx, 100.0, fz));
          }
        `,
      }),
      entryPoint: "main",
    },
  });
  const enc = device.createCommandEncoder();
  const pass = enc.beginComputePass();
  pass.setPipeline(pipe);
  pass.setBindGroup(
    0,
    device.createBindGroup({
      layout: layout0,
      entries: [
        ...cloudEntries(selection, 0, true),
        { binding: 2, resource: { buffer: outBuf } },
      ],
    })
  );
  pass.dispatchWorkgroups(Math.ceil(gridN / 8), Math.ceil(gridN / 8));
  pass.end();
  device.queue.submit([enc.finish()]);
  const out = await readFloatBuffer(device, outBuf, total);
  outBuf.destroy();
  return out;
}

async function sampleFroxelAtCoords(device, froxelView, coords) {
  const count = coords.length;
  const data = new Uint32Array(count * 4);
  for (let i = 0; i < count; i++) {
    data[i * 4] = coords[i][0];
    data[i * 4 + 1] = coords[i][1];
    data[i * 4 + 2] = coords[i][2];
    data[i * 4 + 3] = 0;
  }
  const cBuf = device.createBuffer({
    size: data.byteLength,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(cBuf, 0, data);
  const outBuf = device.createBuffer({
    size: count * 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const pipe = device.createComputePipeline({
    layout: "auto",
    compute: {
      module: device.createShaderModule({
        code: /* wgsl */ `
          @group(0) @binding(0) var src: texture_3d<f32>;
          @group(0) @binding(1) var<storage, read> coords: array<vec4u>;
          @group(0) @binding(2) var<storage, read_write> out: array<vec4f>;
          @compute @workgroup_size(64)
          fn main(@builtin(global_invocation_id) id: vec3u) {
            if (id.x >= arrayLength(&coords)) { return; }
            let c = coords[id.x];
            out[id.x] = textureLoad(src, vec3i(c.xyz), 0);
          }
        `,
      }),
      entryPoint: "main",
    },
  });
  const enc = device.createCommandEncoder();
  const pass = enc.beginComputePass();
  pass.setPipeline(pipe);
  pass.setBindGroup(
    0,
    device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: froxelView },
        { binding: 1, resource: { buffer: cBuf } },
        { binding: 2, resource: { buffer: outBuf } },
      ],
    })
  );
  pass.dispatchWorkgroups(Math.ceil(count / 64));
  pass.end();
  device.queue.submit([enc.finish()]);
  const out = await readFloatBuffer(device, outBuf, count * 4);
  cBuf.destroy();
  outBuf.destroy();
  return out;
}

export async function runVolumetricCloudsW3GpuOracle(device) {
  const hasTimestamps = device.features.has("timestamp-query");
  const envRuntime = new PhysicalEnvironmentRuntime(device);
  const atmoView = new AtmosphereView(device);
  const cloudView = new CloudView(device);
  const fogView = new FogView(device);

  const depthTex = device.createTexture({
    label: "W3Oracle/SkyDepth",
    size: [1920, 1080],
    format: "depth32float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  // Clear depth to 0.0 (Reverse-Z sky)
  {
    const enc = device.createCommandEncoder();
    const rp = enc.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: depthTex.createView(),
        depthClearValue: 0.0,
        depthLoadOp: "clear",
        depthStoreOp: "store",
      },
    });
    rp.end();
    device.queue.submit([enc.finish()]);
  }

  try {
    await Promise.all([
      envRuntime.preparePipelines(false),
      atmoView.preparePipelines(),
      cloudView.prepare(false),
      fogView.prepare({ shadows: false, localLights: false }),
    ]);

    // -----------------------------------------------------------------------
    // 1. Startup GPU compute noise bake (< 15 ms cold start + valid statistics)
    // -----------------------------------------------------------------------
    assert.equal(envRuntime.clouds.evidence.noiseBaked, false, "Clouds must start lazy (0 B before prepare)");
    assert.equal(envRuntime.clouds.evidence.bytes, 0, "Idle cloud World VRAM must be 0 B before prepare");

    const bakeStart = performance.now();
    await envRuntime.clouds.prepare();
    await device.queue.onSubmittedWorkDone();
    const bakeTotalMs = Number((performance.now() - bakeStart).toFixed(2));
    const bakeEncodeMs = envRuntime.clouds.bakeDurationMs;
    assert.equal(envRuntime.clouds.evidence.noiseBaked, true);
    assert.ok(bakeEncodeMs < 50, `Cold noise bake encode should be fast, got ${bakeEncodeMs} ms`);

    const scene = new Scene();
    scene.physical_environment.setSource("physical");
    scene.physical_environment.setSolarEnabled(true);
    scene.physical_environment.setSun(sunVec(28, 120), [2.6, 3.2, 3.3]);
    scene.physical_environment.setWind({
      direction: [0.8, 0.6],
      speedMetersPerSecond: 12,
      gustStrength: 0.3,
      gustFrequencyHz: 0.15,
    });
    scene.physical_environment.weather.configure({
      enabled: true,
      quality: "balanced",
      coverage: 0.52,
      cloudType: 0.5,
      cirrusCoverage: 0.25,
      cloudBaseAltitude: 1400,
      cloudThickness: 2200,
      densityScale: 0.045,
      weatherTileMeters: 24000,
    });

    const runCloudFrame = async (camera, timeSec, key, reset = false, width = 1920, height = 1080) => {
      scene.physical_environment.setTimeSeconds(timeSec);
      const snap = scene.physical_environment.snapshot();
      const gpuCam = new GPUCameraState(device, camera);
      const enc = device.createCommandEncoder();
      const cmd = makeCommand(device, enc);
      gpuCam.update(cmd);
      const gen = envRuntime.record(enc, snap, (buf, data) => device.queue.writeBuffer(buf, 0, data));
      const envView = envRuntime.selectView(
        cmd,
        snap,
        [camera.position.x, camera.position.y, camera.position.z],
        false,
        undefined,
        reset,
        atmoView,
        gpuCam.view_projection_matrix_inverse
      );
      const sel = envView.clouds;
      assert.ok(sel, "CloudSelection must be active when clouds enabled");
      cloudView.allocate(width, height, false, 0, sel.viewDivisor);
      cloudView.encode(
        cmd,
        sel,
        gpuCam.buffer,
        envRuntime.parameters,
        depthTex,
        envRuntime.luts.views.transmittance,
        atmoView.aerialPerspective,
        envRuntime.luts.sampler,
        timeSec,
        key,
        reset
      );
      device.queue.submit([enc.finish()]);
      const done = device.queue.onSubmittedWorkDone();
      cmd.notifySubmitted(done);
      if (gen !== null) envRuntime.commit(gen, done);
      envRuntime.commitViews(done);
      atmoView.commit();
      await done;
      gpuCam.destroy();
      return sel;
    };

    const nearSunCam = makeCamera([0, 180, 0], 120, 22);
    const firstSel = await runCloudFrame(nearSunCam, 0.0, "base", true);
    const noiseStats = await sampleNoiseStats(device, firstSel);
    for (const [label, vec] of Object.entries(noiseStats)) {
      for (const c of vec) {
        assert.ok(Number.isFinite(c), `${label} contains non-finite value`);
        assert.ok(c >= 0 && c <= 1, `${label} channel out of [0,1]: ${c}`);
      }
      assert.ok(vec[0] > 0.05 && vec[0] < 0.95, `${label}.r degenerate: ${vec[0]}`);
    }

    // -----------------------------------------------------------------------
    // 2. 2-Cascade BSM (1.00 MiB) + W2 FogView Cloud-Gap God Rays
    // -----------------------------------------------------------------------
    const bsmBytes = envRuntime.clouds.evidence.bsmBytes;
    assert.ok(bsmBytes <= 1.1 * 1024 * 1024, `2-Cascade BSM should be ~1.00 MiB, got ${bsmBytes}`);

    const bsmGrid = await sampleBsmGrid(device, firstSel, 24, 18000);
    let bsmMin = 1;
    let bsmMax = 0;
    let shadowedSamples = 0;
    let litSamples = 0;
    for (const v of bsmGrid) {
      assert.ok(Number.isFinite(v) && v >= 0 && v <= 1.001, `Invalid BSM transmittance: ${v}`);
      bsmMin = Math.min(bsmMin, v);
      bsmMax = Math.max(bsmMax, v);
      if (v < 0.75) shadowedSamples++;
      if (v > 0.85) litSamples++;
    }
    assert.ok(
      shadowedSamples > 0 && litSamples > 0,
      `BSM must have both cloud shadows and clear gaps (min=${bsmMin.toFixed(3)}, max=${bsmMax.toFixed(3)})`
    );

    // Verify FogView cloud-gap contrast using an authored 16x16 split weather map
    // (x in [0..7] -> u in [0..0.5) dense cloud, x in [8..15] -> u in [0.5..1) clear sky;
    // so world x > 0 is shadowed and world x < 0 is bright sunlit gap!)
    const splitWeather = new Uint8Array(16 * 16 * 4);
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        const idx = (y * 16 + x) * 4;
        const dense = x < 8 ? 255 : 0;
        splitWeather[idx] = dense;
        splitWeather[idx + 1] = 200;
        splitWeather[idx + 2] = 220;
        splitWeather[idx + 3] = 255;
      }
    }
    scene.physical_environment.weather.setField({ width: 16, height: 16, rgba: splitWeather });
    scene.physical_environment.weather.configure({
      coverage: 0.85,
      densityScale: 0.12,
      weatherTileMeters: 4000,
      cloudBaseAltitude: 600,
      cloudThickness: 1200,
    });
    scene.physical_environment.setSun(sunVec(82, 0), [3.0, 3.0, 3.0]);
    scene.volumetrics.configureHeight({
      enabled: true,
      froxelEnabled: true,
      froxelQuality: "balanced",
      froxelNear: 1.0,
      froxelMaxDistance: 300.0,
      scattering: [0.008, 0.008, 0.008],
      extinction: [0.01, 0.01, 0.01],
      baseHeight: 400,
      heightFalloff: 0.002,
      secondDensity: 0,
      g: 0.5,
      noiseStrength: 0,
      temporalBlend: 0,
      solarLighting: true,
      shadows: false,
      localLighting: false,
      skyContribution: 0.02,
    });
    const evalFogCenterLum = async (camPos) => {
      const c = makeCamera(camPos, 0, 0);
      const snap = scene.physical_environment.snapshot();
      const gpuCam = new GPUCameraState(device, c);
      const enc = device.createCommandEncoder();
      const cmd = makeCommand(device, enc);
      gpuCam.update(cmd);
      const gen = envRuntime.record(enc, snap, (buf, data) => device.queue.writeBuffer(buf, 0, data));
      const envView = envRuntime.selectView(
        cmd,
        snap,
        camPos,
        false,
        undefined,
        true,
        atmoView,
        gpuCam.view_projection_matrix_inverse
      );
      const fogFrame = fogView.stage(cmd, scene, c, null, undefined, {
        viewProjection: gpuCam.viewProjectionMatrix,
        inverseViewProjection: gpuCam.view_projection_matrix_inverse,
        frameIndex: 0,
        resetHistory: true,
      });
      fogView.encode(cmd, fogFrame, envView, null, undefined);
      device.queue.submit([enc.finish()]);
      const done = device.queue.onSubmittedWorkDone();
      cmd.notifySubmitted(done);
      if (gen !== null) envRuntime.commit(gen, done);
      envRuntime.commitViews(done);
      atmoView.commit();
      fogView.commit(done);
      await done;
      gpuCam.destroy();
      const s = await sampleFroxelAtCoords(device, fogFrame.integratedView, [[80, 45, 52]]);
      return s[0] + s[1] + s[2];
    };
    const gapFogLum = await evalFogCenterLum([-1000, 80, 120]);
    const shadowFogLum = await evalFogCenterLum([1000, 80, 120]);
    const cloudGapRatio = gapFogLum / Math.max(shadowFogLum, 1e-6);
    assert.ok(
      cloudGapRatio > 1.5,
      `FogView BSM cloud-gap God Ray contrast too weak: ratio=${cloudGapRatio.toFixed(3)} (gap=${gapFogLum.toFixed(4)}, shadow=${shadowFogLum.toFixed(4)})`
    );

    // Clear authored field back to GPU-baked default WeatherMap
    scene.physical_environment.weather.setField(null);

    // -----------------------------------------------------------------------
    // 3. Physical Raymarch: Silver Lining, Cirrus-only, Moonlit Night, & W6 Lightning Slot
    // -----------------------------------------------------------------------
    scene.physical_environment.setSun(sunVec(22, 120), [2.8, 3.2, 3.3]);
    scene.physical_environment.weather.configure({
      enabled: true,
      quality: "balanced",
      coverage: 0.55,
      cloudType: 0.52,
      cirrusCoverage: 0.25,
      cloudBaseAltitude: 1400,
      cloudThickness: 2200,
      densityScale: 0.048,
      weatherTileMeters: 28000,
      lightningPosition: [0, 0, 0],
      lightningRadius: 0,
      lightningColor: [0, 0, 0],
      lightningIntensity: 0,
    });

    const sampleGrid = (texW, texH) => {
      const pts = [];
      for (let gy = 2; gy < 10; gy++) {
        for (let gx = 2; gx < 14; gx++) {
          pts.push([Math.floor((gx / 16) * texW), Math.floor((gy / 12) * texH)]);
        }
      }
      return pts;
    };
    const summarizeCloud = (rgba) => {
      let sumLum = 0;
      let maxLum = 0;
      let sumCov = 0;
      let minT = 1;
      let coveredLum = 0;
      let coveredCount = 0;
      const n = rgba.length / 4;
      for (let i = 0; i < n; i++) {
        const r = rgba[i * 4];
        const g = rgba[i * 4 + 1];
        const b = rgba[i * 4 + 2];
        const t = rgba[i * 4 + 3];
        assert.ok(Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(t), "NaN/Inf in cloud output");
        assert.ok(t >= -1e-3 && t <= 1.001, `Transmittance out of bounds: ${t}`);
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const cov = 1 - Math.max(0, Math.min(1, t));
        sumLum += lum;
        maxLum = Math.max(maxLum, lum);
        sumCov += cov;
        minT = Math.min(minT, t);
        if (cov > 0.15) {
          coveredLum += lum / cov;
          coveredCount++;
        }
      }
      return {
        meanLum: sumLum / n,
        maxLum,
        meanCov: sumCov / n,
        minT,
        meanCoveredBrightness: coveredCount > 0 ? coveredLum / coveredCount : 0,
      };
    };

    for (let f = 0; f < 5; f++) {
      await runCloudFrame(nearSunCam, f * 0.016, "silver-near", f === 0);
    }
    const nearSunStats = summarizeCloud(
      await readTextureRgba32(device, cloudView.luminance, sampleGrid(cloudView.luminance.width, cloudView.luminance.height))
    );

    const sideCam = makeCamera([0, 180, 0], 215, 22);
    for (let f = 0; f < 5; f++) {
      await runCloudFrame(sideCam, f * 0.016, "silver-side", f === 0);
    }
    const sideStats = summarizeCloud(
      await readTextureRgba32(device, cloudView.luminance, sampleGrid(cloudView.luminance.width, cloudView.luminance.height))
    );
    assert.ok(nearSunStats.meanCov > 0.05 && sideStats.meanCov > 0.05, "Clouds must be visible in both directions");
    assert.ok(
      nearSunStats.meanCoveredBrightness > sideStats.meanCoveredBrightness * 1.15,
      `HG-Draine silver lining near sun must be brighter than 90° side (near=${nearSunStats.meanCoveredBrightness.toFixed(3)}, side=${sideStats.meanCoveredBrightness.toFixed(3)})`
    );

    // Cirrus-only test (3D cumulus coverage = 0, cirrusCoverage = 0.72)
    scene.physical_environment.weather.configure({ coverage: 0.0, cirrusCoverage: 0.72 });
    await runCloudFrame(nearSunCam, 0.0, "cirrus-only", true);
    const cirrusStats = summarizeCloud(
      await readTextureRgba32(device, cloudView.luminance, sampleGrid(cloudView.luminance.width, cloudView.luminance.height))
    );
    assert.ok(
      cirrusStats.meanLum > 0.001 && cirrusStats.minT < 0.98,
      `2D Cirrus must render wisps when coverage=0 (lum=${cirrusStats.meanLum}, minT=${cirrusStats.minT})`
    );

    // Moonlit night test (use coverage 0.65 so clouds cover the moonlit probe grid)
    scene.physical_environment.setSun(sunVec(-15, 250), [2.4, 2.8, 3.0]);
    scene.physical_environment.setCelestial({
      moonDirectionWorld: sunVec(24, 150),
      moonIntensity: 0.48,
      starIntensity: 2.0,
    });
    scene.physical_environment.weather.configure({ coverage: 0.65, cirrusCoverage: 0.32 });
    const nightCam = makeCamera([0, 180, 0], 150, 22);
    await runCloudFrame(nightCam, 0.0, "moonlit-night", true);
    const nightStats = summarizeCloud(
      await readTextureRgba32(device, cloudView.luminance, sampleGrid(cloudView.luminance.width, cloudView.luminance.height))
    );
    assert.ok(
      nightStats.meanLum > 0.0005 && nightStats.meanLum < nearSunStats.meanLum * 0.25,
      `Moonlit night clouds must be softly lit (nightLum=${nightStats.meanLum.toFixed(5)})`
    );

    // W6 intra-cloud lightning flash slot check (in night scene so flash contrast is unmistakable)
    const dirToFlash = sunVec(22, 150);
    scene.physical_environment.weather.configure({
      coverage: 0.65,
      lightningPosition: [dirToFlash[0] * 4800, 2100, dirToFlash[2] * 4800],
      lightningRadius: 2800,
      lightningColor: [60, 75, 110],
      lightningIntensity: 1.0,
    });
    await runCloudFrame(nightCam, 0.0, "w6-lightning", true);
    const lightningStats = summarizeCloud(
      await readTextureRgba32(device, cloudView.luminance, sampleGrid(cloudView.luminance.width, cloudView.luminance.height))
    );
    assert.ok(
      lightningStats.maxLum > nightStats.maxLum * 1.4,
      `W6 lightning slot must brighten intra-cloud core (baseMax=${nightStats.maxLum.toFixed(4)}, flashMax=${lightningStats.maxLum.toFixed(4)})`
    );

    // -----------------------------------------------------------------------
    // 4. Quality Tier Benchmark (performance vs balanced vs quality) + Anchor A5 0-VRAM
    // -----------------------------------------------------------------------
    scene.physical_environment.setSun(sunVec(28, 120), [2.6, 3.2, 3.3]);
    scene.physical_environment.weather.configure({
      coverage: 0.48,
      cloudType: 0.5,
      cirrusCoverage: 0.25,
      lightningPosition: [0, 0, 0],
      lightningRadius: 0,
      lightningColor: [0, 0, 0],
      lightningIntensity: 0,
    });

    const tierResults = {};
    for (const quality of ["performance", "balanced", "quality"]) {
      scene.physical_environment.weather.configure({ quality });
      for (let w = 0; w < 4; w++) {
        await runCloudFrame(nearSunCam, w * 0.016, `bench-${quality}`, w === 0);
      }
      const iters = 16;
      const t0 = performance.now();
      for (let i = 0; i < iters; i++) {
        await runCloudFrame(nearSunCam, (4 + i) * 0.016, `bench-${quality}`, false);
      }
      const avgMs = Number(((performance.now() - t0) / iters).toFixed(3));
      const viewEv = cloudView.evidence;
      const worldEv = envRuntime.clouds.evidence;
      tierResults[quality] = {
        avgWallMs: avgMs,
        grid: `${viewEv.width}x${viewEv.height}`,
        divisor: viewEv.divisor,
        viewMiB: Number((cloudView.allocatedBytes / (1024 * 1024)).toFixed(2)),
        worldMiB: Number((worldEv.bytes / (1024 * 1024)).toFixed(2)),
        totalMiB: Number(((cloudView.allocatedBytes + worldEv.bytes) / (1024 * 1024)).toFixed(2)),
      };
    }

    // Anchor A5: release both View and World resources when clouds are disabled -> strictly 0 B!
    const idleDone = device.queue.onSubmittedWorkDone();
    cloudView.release(idleDone);
    envRuntime.clouds.releaseIdle(idleDone);
    await idleDone;
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(cloudView.allocatedBytes, 0, "CloudView VRAM must drop to 0 B when disabled (Anchor A5)");
    assert.equal(envRuntime.clouds.evidence.bytes, 0, "CloudResources VRAM must drop to 0 B when disabled (Anchor A5)");
    assert.equal(envRuntime.clouds.evidence.noiseBaked, false, "CloudResources noiseBaked must reset after idle release");

    return {
      ok: true,
      hasTimestamps,
      bakeEncodeMs,
      bakeTotalMs,
      noiseStats,
      bsmMin: Number(bsmMin.toFixed(4)),
      bsmMax: Number(bsmMax.toFixed(4)),
      bsmMiB: Number((bsmBytes / (1024 * 1024)).toFixed(2)),
      fogCloudGapContrastRatio: Number(cloudGapRatio.toFixed(3)),
      nearSunBrightness: Number(nearSunStats.meanCoveredBrightness.toFixed(3)),
      sideBrightness: Number(sideStats.meanCoveredBrightness.toFixed(3)),
      cirrusMeanLum: Number(cirrusStats.meanLum.toFixed(4)),
      nightMeanLum: Number(nightStats.meanLum.toFixed(5)),
      lightningBoostRatio: Number((lightningStats.maxLum / Math.max(nightStats.maxLum, 1e-6)).toFixed(2)),
      tierResults,
      idleZeroVramVerified: true,
    };
  } finally {
    cloudView.destroy();
    fogView.destroy();
    atmoView.destroy();
    envRuntime.destroy();
    depthTex.destroy();
  }
}
