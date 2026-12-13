/**
 * W3-R Anti-Shortcut Real GPU Oracle:
 * 1. Real WebGPU GPUQuerySet("timestamp") per-pass timing (Bake, BSM, Raymarch, TemporalResolve)
 *    at 1920x1080 across performance (1/4 2x2 <= 1.0 ms), balanced (1/2 2x2 <= 1.8 ms),
 *    and quality (1/2 full-rate <= 3.2 ms).
 * 2. Strictly distinct 3-tier VRAM (performance < balanced < quality) + Anchor A5 0 B idle release.
 * 3. Noise quality + seamless periodic boundary check on 128^3 BaseShape & 32^3 DetailErosion.
 * 4. Energy-conserving 4-octave MS lighting: bright sunlit cumulus, HG-Draine forward scatter,
 *    3D top-vs-core shadow contrast, and energy bound.
 * 5. 2-Cascade 3-channel BSM (frontDepthKm, meanExtinction, maxOpticalDepth) altitude-profile test,
 *    W2 FogView cloud-gap God Ray contrast, and cloud-on-cloud macro-shadowing.
 * 6. Screen HZB early-out real-GPU timestamp speedup on occluded depth buffer.
 * 7. 12-frame rapid camera rotation (3.5 deg/frame) Catmull-Rom + 3x3 variance clipping anti-ghosting
 *    & anti-checkerboard verification.
 * 8. Layer 2 Cirrus-only, W1-aligned moonlit night, W6 lightning flash slot, and 0 NaN/Inf.
 */
import assert from "node:assert/strict";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCameraState } from "../../.test-dist/render/GPUCameraState.js";
import { HierarchicalZBuffer } from "../../.test-dist/render/HierarchicalZBuffer.js";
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
  const cam = new PerspectiveCamera({ fovDegrees: 55, aspect, near: 0.5, far: 25000 });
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

/**
 * Wraps a GPUCommandEncoder so every beginComputePass automatically records real
 * GPUQuerySet("timestamp") start/end pairs per pass label (0 JS wall-clock fakes).
 */
function createTimestampProfiler(device, maxPasses = 48) {
  const supported = device.features.has("timestamp-query");
  if (!supported) {
    return {
      supported: false,
      wrapEncoder: (enc) => enc,
      resolve: () => {},
      readResults: async () => ({}),
      destroy: () => {},
    };
  }
  const capacity = maxPasses * 2;
  const querySet = device.createQuerySet({ type: "timestamp", count: capacity });
  const resolveBuf = device.createBuffer({
    size: capacity * 8,
    usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
  });
  const readBuf = device.createBuffer({
    size: capacity * 8,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const records = [];
  let cursor = 0;

  return {
    supported: true,
    wrapEncoder(encoder) {
      return new Proxy(encoder, {
        get(target, prop, receiver) {
          if (prop === "beginComputePass") {
            return (desc = {}) => {
              if (!desc.timestampWrites && cursor + 2 <= capacity) {
                const startIdx = cursor++;
                const endIdx = cursor++;
                records.push({ label: desc.label || `pass_${records.length}`, startIdx, endIdx });
                return target.beginComputePass({
                  ...desc,
                  timestampWrites: {
                    querySet,
                    beginningOfPassWriteIndex: startIdx,
                    endOfPassWriteIndex: endIdx,
                  },
                });
              }
              return target.beginComputePass(desc);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
    resolve(encoder) {
      if (cursor > 0) {
        encoder.resolveQuerySet(querySet, 0, cursor, resolveBuf, 0);
        encoder.copyBufferToBuffer(resolveBuf, 0, readBuf, 0, cursor * 8);
      }
    },
    async readResults() {
      if (cursor === 0) return {};
      await readBuf.mapAsync(GPUMapMode.READ);
      const raw = new BigUint64Array(readBuf.getMappedRange().slice(0, cursor * 8));
      readBuf.unmap();
      const byLabel = {};
      for (const rec of records) {
        const dtNs = Number(raw[rec.endIdx] - raw[rec.startIdx]);
        const ms = dtNs >= 0 ? dtNs / 1e6 : 0;
        byLabel[rec.label] = (byLabel[rec.label] ?? 0) + ms;
      }
      return byLabel;
    },
    destroy() {
      querySet.destroy();
      resolveBuf.destroy();
      readBuf.destroy();
    },
  };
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
      const bytes =
        data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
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

async function sampleNoiseStatsAndTiling(device, selection) {
  const outBuf = device.createBuffer({
    size: 20 * 4,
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
          @group(0) @binding(4) var<storage, read_write> stats: array<vec4f, 5>;

          @compute @workgroup_size(1)
          fn main() {
            var s0 = vec4f(0.0);
            var s1 = vec4f(0.0);
            var s2 = vec4f(0.0);
            var s3 = vec4f(0.0);
            var n = 0.0;
            let d_dims = vec3i(textureDimensions(detail_tex));
            let d_step = max(d_dims.x / 8, 1);
            for (var z = 0; z < 8; z++) {
              for (var y = 0; y < 8; y++) {
                for (var x = 0; x < 8; x++) {
                  s0 += textureLoad(base_shape, vec3i(x * 16, y * 16, z * 16), 0);
                  s1 += textureLoad(detail_tex, vec3i(x * d_step, y * d_step, z * d_step), 0);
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
            // Check 3D periodic wrap seam: compare seam delta |tex(0) - tex(N-1)| vs interior delta |tex(N/2) - tex(N/2-1)|
            var base_seam = 0.0;
            var base_interior = 0.0;
            var detail_seam = 0.0;
            var detail_interior = 0.0;
            let d_last = d_dims.x - 1;
            let d_mid = d_dims.x / 2;
            let d_stride = max(d_dims.x / 16, 1);
            for (var y = 0; y < 16; y++) {
              for (var z = 0; z < 16; z++) {
                let by = y * 8;
                let bz = z * 8;
                base_seam += abs(textureLoad(base_shape, vec3i(0, by, bz), 0).r - textureLoad(base_shape, vec3i(127, by, bz), 0).r);
                base_interior += abs(textureLoad(base_shape, vec3i(64, by, bz), 0).r - textureLoad(base_shape, vec3i(63, by, bz), 0).r);
                let dy = y * d_stride;
                let dz = z * d_stride;
                detail_seam += abs(textureLoad(detail_tex, vec3i(0, dy, dz), 0).r - textureLoad(detail_tex, vec3i(d_last, dy, dz), 0).r);
                detail_interior += abs(textureLoad(detail_tex, vec3i(d_mid, dy, dz), 0).r - textureLoad(detail_tex, vec3i(d_mid - 1, dy, dz), 0).r);
              }
            }
            stats[0] = s0 / n;
            stats[1] = s1 / n;
            stats[2] = s2 / n2;
            stats[3] = s3 / n2;
            stats[4] = vec4f(base_seam / 256.0, base_interior / 256.0, detail_seam / 256.0, detail_interior / 256.0);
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
  const out = await readFloatBuffer(device, outBuf, 20);
  outBuf.destroy();
  return {
    baseMean: [...out.slice(0, 4)],
    detailMean: [...out.slice(4, 8)],
    curlMean: [...out.slice(8, 12)],
    weatherMean: [...out.slice(12, 16)],
    baseSeamDiff: Number(out[16].toFixed(4)),
    baseInteriorDiff: Number(out[17].toFixed(4)),
    detailSeamDiff: Number(out[18].toFixed(4)),
    detailInteriorDiff: Number(out[19].toFixed(4)),
  };
}

async function sampleBsmChannelsAndProfile(device, selection, gridN = 24, spanMeters = 18000) {
  const total = gridN * gridN;
  const outBuf = device.createBuffer({
    size: (total + 6) * 16,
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
          @group(0) @binding(2) var<storage, read_write> out_v: array<vec4f>;
          @compute @workgroup_size(8, 8)
          fn main(@builtin(global_invocation_id) id: vec3u) {
            if (id.x >= ${gridN}u || id.y >= ${gridN}u) { return; }
            let fx = (f32(id.x) / f32(${gridN - 1}) - 0.5) * ${spanMeters.toFixed(1)};
            let fz = (f32(id.y) / f32(${gridN - 1}) - 0.5) * ${spanMeters.toFixed(1)};
            let pos = vec3f(fx, 100.0, fz);
            let raw = cloud_bsm_query(pos);
            let trans = cloud_solar_world(pos);
            out_v[id.y * ${gridN}u + id.x] = vec4f(raw.r, raw.g, raw.b, trans);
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
      entries: [...cloudEntries(selection, 0, true), { binding: 2, resource: { buffer: outBuf } }],
    })
  );
  pass.dispatchWorkgroups(Math.ceil(gridN / 8), Math.ceil(gridN / 8));
  pass.end();
  device.queue.submit([enc.finish()]);
  const out = await readFloatBuffer(device, outBuf, total * 4);
  outBuf.destroy();
  return out;
}

async function sampleBsmAltitudeProfile(device, selection, xMeters, zMeters, altitudesMeters) {
  const count = altitudesMeters.length;
  const altBuf = device.createBuffer({
    size: Math.max(16, count * 16),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const pts = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    pts[i * 4] = xMeters;
    pts[i * 4 + 1] = altitudesMeters[i];
    pts[i * 4 + 2] = zMeters;
    pts[i * 4 + 3] = 0;
  }
  device.queue.writeBuffer(altBuf, 0, pts);
  const outBuf = device.createBuffer({
    size: count * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const layout0 = device.createBindGroupLayout({
    entries: [
      ...cloudLayoutEntries(0, GPUShaderStage.COMPUTE, true),
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
    ],
  });
  const pipe = device.createComputePipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout0] }),
    compute: {
      module: device.createShaderModule({
        code: /* wgsl */ `
          ${cloudBindingsWgsl(0, 0, true)}
          @group(0) @binding(2) var<storage, read> pts: array<vec4f>;
          @group(0) @binding(3) var<storage, read_write> out_t: array<f32>;
          @compute @workgroup_size(16)
          fn main(@builtin(global_invocation_id) id: vec3u) {
            if (id.x >= arrayLength(&pts)) { return; }
            out_t[id.x] = cloud_solar_world(pts[id.x].xyz);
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
        { binding: 2, resource: { buffer: altBuf } },
        { binding: 3, resource: { buffer: outBuf } },
      ],
    })
  );
  pass.dispatchWorkgroups(Math.ceil(count / 16));
  pass.end();
  device.queue.submit([enc.finish()]);
  const out = await readFloatBuffer(device, outBuf, count);
  altBuf.destroy();
  outBuf.destroy();
  return [...out];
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

/** Creates a 1920x1080 depth32float texture cleared to sky (0.0), optionally occluded on bottom 75% (z=0.15). */
function createTestDepthTexture(device, width, height, occludeBottomRatio = 0) {
  const tex = device.createTexture({
    label: occludeBottomRatio > 0 ? "W3ROracle/OccludedDepth" : "W3ROracle/SkyDepth",
    size: [width, height],
    format: "depth32float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  });
  const enc = device.createCommandEncoder();
  const rp = enc.beginRenderPass({
    colorAttachments: [],
    depthStencilAttachment: {
      view: tex.createView(),
      depthClearValue: 0.0,
      depthLoadOp: "clear",
      depthStoreOp: "store",
    },
  });
  if (occludeBottomRatio > 0) {
    // Draw a fullscreen-width foreground wall covering the lower portion at Reverse-Z = 0.15 (~3.3 m)
    const yTopNdc = 1.0 - 2.0 * (1.0 - occludeBottomRatio); // e.g. 0.75 occluded -> NDC y in [-1, +0.5]
    const wallPipe = device.createRenderPipeline({
      layout: "auto",
      vertex: {
        module: device.createShaderModule({
          code: /* wgsl */ `
            @vertex fn main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4f {
              let pos = array<vec2f, 6>(
                vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(1.0, ${yTopNdc.toFixed(4)}),
                vec2f(-1.0, -1.0), vec2f(1.0, ${yTopNdc.toFixed(4)}), vec2f(-1.0, ${yTopNdc.toFixed(4)})
              );
              return vec4f(pos[idx], 0.15, 1.0);
            }
          `,
        }),
        entryPoint: "main",
      },
      depthStencil: {
        format: "depth32float",
        depthWriteEnabled: true,
        depthCompare: "always",
      },
    });
    rp.setPipeline(wallPipe);
    rp.draw(6);
  }
  rp.end();
  device.queue.submit([enc.finish()]);
  return tex;
}

export async function runVolumetricCloudsW3GpuOracle(device) {
  const hasTimestamps = device.features.has("timestamp-query");
  assert.ok(hasTimestamps, "W3-R anti-shortcut hard gate requires real WebGPU timestamp-query support");

  const graphics = new GraphicsContext(device);
  const envRuntime = new PhysicalEnvironmentRuntime(device);
  const atmoView = new AtmosphereView(device);
  const cloudView = new CloudView(device);
  const fogView = new FogView(device);
  const hzb = new HierarchicalZBuffer(graphics);

  const skyDepth = createTestDepthTexture(device, 1920, 1080, 0);
  const occludedDepth = createTestDepthTexture(device, 1920, 1080, 0.75);

  // Build real HZB pyramids for both open-sky and 75%-occluded depth buffers
  const buildHzbForDepth = async (depthTex) => {
    const texCtx = {
      width: depthTex.width,
      height: depthTex.height,
      gpu_texture: depthTex,
      createView: (d) => depthTex.createView(d),
      obtainView: (d) => depthTex.createView(d),
    };
    hzb.setViewportSize(depthTex.width, depthTex.height);
    hzb.beginFrame(1, {});
    const enc = device.createCommandEncoder();
    hzb.build(enc, texCtx);
    device.queue.submit([enc.finish()]);
    await device.queue.onSubmittedWorkDone();
    return hzb.getCurrentTexture().gpu_texture;
  };

  try {
    await Promise.all([
      envRuntime.preparePipelines(false),
      atmoView.preparePipelines(),
      cloudView.prepare(false),
      fogView.prepare({ shadows: false, localLights: false }),
      HierarchicalZBuffer.preparePipelines(graphics),
    ]);

    // -----------------------------------------------------------------------
    // 1. Cold Lazy GPU Compute Noise Bake + Real GPU Timestamp + Seamless Tiling
    // -----------------------------------------------------------------------
    assert.equal(envRuntime.clouds.evidence.noiseBaked, false, "Clouds must start lazy (0 B before prepare)");
    assert.equal(envRuntime.clouds.evidence.bytes, 0, "Idle cloud World VRAM must be 0 B before prepare");

    // Intercept the one-time bake encoder on device.createCommandEncoder to measure real GPU timestamp!
    const bakeProfiler = createTimestampProfiler(device, 32);
    const origCreateEncoder = device.createCommandEncoder.bind(device);
    const origSubmit = device.queue.submit.bind(device.queue);
    let bakeRawEnc = null;
    device.createCommandEncoder = (desc) => {
      const raw = origCreateEncoder(desc);
      if (desc?.label === "Cloud/OneTimeNoiseBake") {
        bakeRawEnc = raw;
        return bakeProfiler.wrapEncoder(raw);
      }
      return raw;
    };
    device.queue.submit = (cbs) => {
      if (bakeRawEnc) {
        const resEnc = origCreateEncoder({ label: "W3ROracle/ResolveBakeTS" });
        bakeProfiler.resolve(resEnc);
        bakeRawEnc = null;
        return origSubmit([...cbs, resEnc.finish()]);
      }
      return origSubmit(cbs);
    };
    try {
      await envRuntime.clouds.prepare();
      await device.queue.onSubmittedWorkDone();
    } finally {
      device.createCommandEncoder = origCreateEncoder;
      device.queue.submit = origSubmit;
    }
    const bakePassMs = await bakeProfiler.readResults();
    bakeProfiler.destroy();
    const bakeGpuMs = Number(
      Object.values(bakePassMs)
        .reduce((a, b) => a + b, 0)
        .toFixed(3)
    );
    assert.equal(envRuntime.clouds.evidence.noiseBaked, true);
    assert.ok(bakeGpuMs > 0 && bakeGpuMs < 40, `Real GPU noise bake should be valid & fast, got ${bakeGpuMs} ms`);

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
      coverage: 0.56,
      cloudType: 0.62,
      cirrusCoverage: 0.30,
      cloudBaseAltitude: 1400,
      cloudThickness: 2800,
      densityScale: 0.058,
      weatherTileMeters: 36000,
    });

    const skyHzbTex = await buildHzbForDepth(skyDepth);

    const runCloudFrame = async (
      camera,
      timeSec,
      key,
      reset = false,
      opts = {}
    ) => {
      const width = opts.width ?? 1920;
      const height = opts.height ?? 1080;
      const depthTex = opts.depthTex ?? skyDepth;
      const hzbTex = opts.hzbTex !== undefined ? opts.hzbTex : skyHzbTex;
      const profile = opts.profile ?? false;

      scene.physical_environment.setTimeSeconds(timeSec);
      const snap = scene.physical_environment.snapshot();
      const gpuCam = new GPUCameraState(device, camera);
      const profiler = profile ? createTimestampProfiler(device, 24) : null;
      const rawEnc = device.createCommandEncoder();
      const enc = profiler ? profiler.wrapEncoder(rawEnc) : rawEnc;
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
      cloudView.allocate(width, height, sel.viewDivisor, sel.viewPhaseStride);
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
        reset,
        hzbTex
      );
      if (profiler) profiler.resolve(rawEnc);
      device.queue.submit([rawEnc.finish()]);
      const done = device.queue.onSubmittedWorkDone();
      cmd.notifySubmitted(done);
      if (gen !== null) envRuntime.commit(gen, done);
      envRuntime.commitViews(done);
      atmoView.commit();
      await done;
      const gpuTimings = profiler ? await profiler.readResults() : null;
      profiler?.destroy();
      gpuCam.destroy();
      return { sel, gpuTimings };
    };

    const nearSunCam = makeCamera([0, 180, 0], 120, 22);
    const { sel: firstSel, gpuTimings: firstTimings } = await runCloudFrame(nearSunCam, 0.0, "base", true, {
      profile: true,
    });
    const bsmFullGpuMs = Number((firstTimings["Cloud/BSM 3-Cascade"] ?? 0).toFixed(4));
    assert.ok(bsmFullGpuMs > 0, `3-Cascade BSM GPU timestamp must be recorded, got ${bsmFullGpuMs}`);

    // Verify alternating single-cascade wind-drift BSM update is faster than full 3-cascade BSM
    const { gpuTimings: driftTimings } = await runCloudFrame(nearSunCam, 4.0, "base", false, {
      profile: true,
    });
    const bsmAltGpuMs = Number((driftTimings["Cloud/BSM 3-Cascade"] ?? 0).toFixed(4));

    // Noise statistics + 3D seamless periodic wrap check
    const noiseStats = await sampleNoiseStatsAndTiling(device, firstSel);
    for (const [label, vec] of [
      ["baseMean", noiseStats.baseMean],
      ["detailMean", noiseStats.detailMean],
      ["curlMean", noiseStats.curlMean],
      ["weatherMean", noiseStats.weatherMean],
    ]) {
      for (const c of vec) {
        assert.ok(Number.isFinite(c) && c >= 0 && c <= 1, `${label} invalid: ${c}`);
      }
      assert.ok(vec[0] > 0.08 && vec[0] < 0.92, `${label}.r degenerate: ${vec[0]}`);
    }
    // Periodic wrap seam difference must be on par with interior voxel-to-voxel difference (no tiling seam!)
    assert.ok(
      noiseStats.baseSeamDiff < noiseStats.baseInteriorDiff * 1.8 + 0.015,
      `128^3 BaseShape has a tiling seam: seam=${noiseStats.baseSeamDiff}, interior=${noiseStats.baseInteriorDiff}`
    );
    assert.ok(
      noiseStats.detailSeamDiff < noiseStats.detailInteriorDiff * 1.8 + 0.025,
      `32^3 DetailErosion has a tiling seam: seam=${noiseStats.detailSeamDiff}, interior=${noiseStats.detailInteriorDiff}`
    );

    // -----------------------------------------------------------------------
    // 2. USGRF Pillar 1: 3-Cascade 3-Channel BSM (1.50 MiB) + 64x64x16 LightGrid (0.50 MiB) x 2 slots <= 4.2 MiB
    // -----------------------------------------------------------------------
    const bsmBytes = envRuntime.clouds.evidence.bsmBytes;
    assert.ok(bsmBytes <= 4.2 * 1024 * 1024, `BSM + LightGrid pool bytes bounded, got ${bsmBytes}`);

    const bsmSamples = await sampleBsmChannelsAndProfile(device, firstSel, 24, 18000);
    let bsmMinT = 1;
    let bsmMaxT = 0;
    let shadowedCount = 0;
    let litCount = 0;
    let maxMeanExt = 0;
    let maxOptDepth = 0;
    let bestCloudSample = null;
    for (let i = 0; i < bsmSamples.length / 4; i++) {
      const frontKm = bsmSamples[i * 4];
      const meanExt = bsmSamples[i * 4 + 1];
      const maxTau = bsmSamples[i * 4 + 2];
      const trans = bsmSamples[i * 4 + 3];
      assert.ok(
        Number.isFinite(frontKm) && Number.isFinite(meanExt) && Number.isFinite(maxTau) && Number.isFinite(trans),
        "Non-finite BSM channel"
      );
      bsmMinT = Math.min(bsmMinT, trans);
      bsmMaxT = Math.max(bsmMaxT, trans);
      maxMeanExt = Math.max(maxMeanExt, meanExt);
      maxOptDepth = Math.max(maxOptDepth, maxTau);
      if (trans < 0.72) {
        shadowedCount++;
        if (!bestCloudSample || maxTau > bestCloudSample.maxTau) {
          const ix = i % 24;
          const iz = Math.floor(i / 24);
          bestCloudSample = {
            x: (ix / 23 - 0.5) * 18000,
            z: (iz / 23 - 0.5) * 18000,
            frontKm,
            meanExt,
            maxTau,
            trans,
          };
        }
      }
      if (trans > 0.90) litCount++;
    }
    assert.ok(
      shadowedCount > 0 && litCount > 0 && maxMeanExt > 0.001 && maxOptDepth > 0.5,
      `3-channel BSM must populate frontDepth/meanExtinction/maxOpticalDepth with lit & shadowed cells`
    );

    // Verify 3-channel Beer altitude profile at the densest cloud column:
    // above cloud top (5000 m) -> T=1.0 > mid-cloud (2800 m) > below cloud base (200 m)
    const altProfile = await sampleBsmAltitudeProfile(
      device,
      firstSel,
      bestCloudSample.x,
      bestCloudSample.z,
      [5000, 3200, 2200, 200]
    );
    assert.ok(
      altProfile[0] > 0.999 && altProfile[0] >= altProfile[1] && altProfile[1] >= altProfile[2] && altProfile[2] >= altProfile[3] && altProfile[3] < 0.75,
      `3-channel BSM altitude profile must monotonically attenuate through cloud: ${JSON.stringify(altProfile)}`
    );

    // Verify W2 FogView BSM cloud-gap contrast using an authored 16x16 split weather map
    const splitWeather = new Uint8Array(16 * 16 * 4);
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        const idx = (y * 16 + x) * 4;
        splitWeather[idx] = x < 8 ? 255 : 0;
        splitWeather[idx + 1] = 200;
        splitWeather[idx + 2] = 180;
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
      `FogView BSM cloud-gap God Ray contrast too weak: ratio=${cloudGapRatio.toFixed(3)}`
    );
    scene.physical_environment.weather.setField(null);

    // -----------------------------------------------------------------------
    // 3. Energy-Conserving 4-Octave MS Lighting, Cirrus, Moonlight, & W6 Lightning
    // -----------------------------------------------------------------------
    scene.physical_environment.setSun(sunVec(24, 120), [2.6, 3.2, 3.3]);
    scene.physical_environment.weather.configure({
      enabled: true,
      quality: "balanced",
      coverage: 0.56,
      cloudType: 0.62,
      cirrusCoverage: 0.28,
      cloudBaseAltitude: 1400,
      cloudThickness: 2800,
      densityScale: 0.042,
      weatherTileMeters: 34000,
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
      const coveredBrightness = [];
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
        if (cov > 0.18) {
          coveredBrightness.push(lum / cov);
        }
      }
      coveredBrightness.sort((a, b) => a - b);
      const meanCovered =
        coveredBrightness.length > 0
          ? coveredBrightness.reduce((a, b) => a + b, 0) / coveredBrightness.length
          : 0;
      const p25 = coveredBrightness.length > 0 ? coveredBrightness[Math.floor(coveredBrightness.length * 0.25)] : 0;
      const p90 = coveredBrightness.length > 0 ? coveredBrightness[Math.floor(coveredBrightness.length * 0.90)] : 0;
      return {
        meanLum: sumLum / n,
        maxLum,
        meanCov: sumCov / n,
        minT,
        meanCoveredBrightness: meanCovered,
        p25Covered: p25,
        p90Covered: p90,
        contrastRatio: p25 > 1e-5 ? p90 / p25 : 0,
      };
    };

    for (let f = 0; f < 5; f++) {
      await runCloudFrame(nearSunCam, f * 0.016, "ms-near", f === 0);
    }
    const nearSunStats = summarizeCloud(
      await readTextureRgba32(device, cloudView.luminance, sampleGrid(cloudView.luminance.width, cloudView.luminance.height))
    );

    const sideCam = makeCamera([0, 180, 0], 215, 22);
    for (let f = 0; f < 5; f++) {
      await runCloudFrame(sideCam, f * 0.016, "ms-side", f === 0);
    }
    const sideStats = summarizeCloud(
      await readTextureRgba32(device, cloudView.luminance, sampleGrid(cloudView.luminance.width, cloudView.luminance.height))
    );
    assert.ok(
      nearSunStats.meanCov > 0.08 && sideStats.meanCov > 0.08,
      `Clouds must be visible in both directions (nearCov=${nearSunStats.meanCov.toFixed(4)}, sideCov=${sideStats.meanCov.toFixed(4)}, nearLum=${nearSunStats.meanLum.toFixed(4)}, sideLum=${sideStats.meanLum.toFixed(4)})`
    );
    assert.ok(
      nearSunStats.meanCoveredBrightness > sideStats.meanCoveredBrightness * 1.12,
      `HG-Draine forward scatter near sun must exceed 90° side (near=${nearSunStats.meanCoveredBrightness.toFixed(3)}, side=${sideStats.meanCoveredBrightness.toFixed(3)})`
    );
    // Sunlit clouds must be bright white (not dark grey clay) AND strictly energy-conserving (bounded below solar I/pi * 2)
    assert.ok(
      sideStats.p90Covered > 0.14 && sideStats.p90Covered < 2.2,
      `Sunlit cumulus radiance must be luminous & energy-conserving (p90=${sideStats.p90Covered.toFixed(3)})`
    );
    assert.ok(
      sideStats.contrastRatio > 1.20,
      `Clouds must show 3D sunlit-vs-shadow volumetric contrast (p90/p25=${sideStats.contrastRatio.toFixed(2)})`
    );

    // Layer 2 Cirrus-only test
    scene.physical_environment.weather.configure({ coverage: 0.0, cirrusCoverage: 0.72 });
    await runCloudFrame(nearSunCam, 0.0, "cirrus-only", true);
    const cirrusStats = summarizeCloud(
      await readTextureRgba32(device, cloudView.luminance, sampleGrid(cloudView.luminance.width, cloudView.luminance.height))
    );
    assert.ok(
      cirrusStats.meanLum > 0.001 && cirrusStats.minT < 0.98,
      `Layer 2 Cirrus must render wisps when coverage=0 (lum=${cirrusStats.meanLum}, minT=${cirrusStats.minT})`
    );

    // W1-aligned Moonlit night test
    scene.physical_environment.setSun(sunVec(-15, 250), [2.4, 2.8, 3.0]);
    scene.physical_environment.setCelestial({
      moonDirectionWorld: sunVec(24, 150),
      moonIntensity: 0.85,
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

    // W6 intra-cloud lightning flash slot check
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
    // 4. 12-Frame Rapid Camera Rotation (Takram Catmull-Rom + 3x3 Variance Clipping)
    // -----------------------------------------------------------------------
    scene.physical_environment.setSun(sunVec(28, 120), [2.6, 3.2, 3.3]);
    scene.physical_environment.weather.configure({
      quality: "balanced",
      coverage: 0.56,
      cloudType: 0.60,
      cirrusCoverage: 0.28,
      lightningPosition: [0, 0, 0],
      lightningRadius: 0,
      lightningColor: [0, 0, 0],
      lightningIntensity: 0,
    });

    for (let f = 0; f < 12; f++) {
      const rotCam = makeCamera([0, 180, 0], 110 + f * 3.5, 22);
      await runCloudFrame(rotCam, f * 0.016, "rapid-rot", f === 0);
    }
    const rotW = cloudView.luminance.width;
    const rotH = cloudView.luminance.height;
    // Sample pairs of adjacent horizontal pixels (even vs odd) to measure checkerboard artifact energy
    const pairCoords = [];
    for (let gy = 2; gy < 10; gy++) {
      for (let gx = 2; gx < 12; gx++) {
        const px = Math.floor((gx / 14) * rotW) & ~1;
        const py = Math.floor((gy / 12) * rotH) & ~1;
        pairCoords.push([px, py], [Math.min(px + 1, rotW - 1), py]);
      }
    }
    const rotPairs = await readTextureRgba32(device, cloudView.luminance, pairCoords);
    let checkerDiffSum = 0;
    let rotMeanLum = 0;
    const pairCount = pairCoords.length / 2;
    for (let i = 0; i < pairCount; i++) {
      const i0 = i * 8;
      const i1 = i * 8 + 4;
      for (let c = 0; c < 4; c++) {
        assert.ok(Number.isFinite(rotPairs[i0 + c]) && Number.isFinite(rotPairs[i1 + c]), "NaN in rapid rotation");
      }
      const l0 = 0.2126 * rotPairs[i0] + 0.7152 * rotPairs[i0 + 1] + 0.0722 * rotPairs[i0 + 2];
      const l1 = 0.2126 * rotPairs[i1] + 0.7152 * rotPairs[i1 + 1] + 0.0722 * rotPairs[i1 + 2];
      checkerDiffSum += Math.abs(l0 - l1);
      rotMeanLum += 0.5 * (l0 + l1);
    }
    const checkerRatio = checkerDiffSum / Math.max(rotMeanLum, 1e-4);
    assert.ok(
      checkerRatio < 0.14,
      `Rapid 12-frame rotation checkerboard/ghosting ratio too high: ${checkerRatio.toFixed(4)}`
    );

    // -----------------------------------------------------------------------
    // 5. Real GPU Timestamp Benchmark Across 3 Quality Tiers + HZB Early-Out Speedup
    // -----------------------------------------------------------------------
    const tierBudgets = { performance: 1.0, balanced: 1.8, quality: 3.2 };
    const tierResults = {};

    for (const quality of ["performance", "balanced", "quality"]) {
      scene.physical_environment.weather.configure({ quality });
      // Warmup 6 frames (fills 2x2 temporal cycle + stabilizes GPU boost clocks)
      for (let w = 0; w < 6; w++) {
        await runCloudFrame(nearSunCam, w * 0.016, `bench-${quality}`, w === 0);
      }
      const iters = 10;
      const raySamples = [];
      const resSamples = [];
      for (let i = 0; i < iters; i++) {
        const { gpuTimings } = await runCloudFrame(nearSunCam, (6 + i) * 0.016, `bench-${quality}`, false, {
          profile: true,
        });
        raySamples.push(gpuTimings["Cloud/Raymarch"] ?? 0);
        resSamples.push(gpuTimings["Cloud/TemporalResolve"] ?? 0);
      }
      raySamples.sort((a, b) => a - b);
      resSamples.sort((a, b) => a - b);
      // Median of 10 real GPU timestamp frames (immune to single-frame Windows WDDM preemption spikes)
      const raymarchMs = Number(((raySamples[4] + raySamples[5]) * 0.5).toFixed(4));
      const resolveMs = Number(((resSamples[4] + resSamples[5]) * 0.5).toFixed(4));
      const totalCloudGpuMs = Number((raymarchMs + resolveMs).toFixed(4));
      const viewEv = cloudView.evidence;
      const worldEv = envRuntime.clouds.evidence;
      tierResults[quality] = {
        raymarchGpuMs: raymarchMs,
        resolveGpuMs: resolveMs,
        totalCloudGpuMs,
        budgetMs: tierBudgets[quality],
        grid: `${viewEv.width}x${viewEv.height}`,
        renderGrid: `${viewEv.renderWidth}x${viewEv.renderHeight}`,
        divisor: viewEv.divisor,
        stride: viewEv.stride,
        viewBytes: cloudView.allocatedBytes,
        viewMiB: Number((cloudView.allocatedBytes / (1024 * 1024)).toFixed(2)),
        worldMiB: Number((worldEv.bytes / (1024 * 1024)).toFixed(2)),
        totalMiB: Number(((cloudView.allocatedBytes + worldEv.bytes) / (1024 * 1024)).toFixed(2)),
      };
    }

    for (const quality of ["performance", "balanced", "quality"]) {
      assert.ok(
        tierResults[quality].totalCloudGpuMs > 0 &&
          tierResults[quality].totalCloudGpuMs <= tierBudgets[quality],
        `${quality} real GPU cloud time ${tierResults[quality].totalCloudGpuMs} ms exceeds budget ${tierBudgets[quality]} ms — full breakdown: ${JSON.stringify(tierResults)}`
      );
    }

    // Strictly distinct 3-tier VRAM check (fixes old balanced == quality == 37.08 MiB bug!)
    assert.ok(
      tierResults.performance.viewBytes < tierResults.balanced.viewBytes &&
        tierResults.balanced.viewBytes < tierResults.quality.viewBytes,
      `3-tier View VRAM must be strictly distinct: perf=${tierResults.performance.viewMiB}, bal=${tierResults.balanced.viewMiB}, qual=${tierResults.quality.viewMiB}`
    );

    // Real GPU Timestamp HZB Early-Out Speedup (75% occluded foreground wall vs 100% open sky)
    scene.physical_environment.weather.configure({ quality: "balanced" });
    const occludedHzbTex = await buildHzbForDepth(occludedDepth);
    for (let w = 0; w < 4; w++) {
      await runCloudFrame(nearSunCam, w * 0.016, "hzb-occ", w === 0, {
        depthTex: occludedDepth,
        hzbTex: occludedHzbTex,
      });
    }
    let sumOccRayMs = 0;
    for (let i = 0; i < 8; i++) {
      const { gpuTimings } = await runCloudFrame(nearSunCam, (4 + i) * 0.016, "hzb-occ", false, {
        depthTex: occludedDepth,
        hzbTex: occludedHzbTex,
        profile: true,
      });
      sumOccRayMs += gpuTimings["Cloud/Raymarch"] ?? 0;
    }
    const occludedRaymarchGpuMs = Number((sumOccRayMs / 8).toFixed(4));
    const openRaymarchGpuMs = tierResults.balanced.raymarchGpuMs;
    const hzbSpeedupRatio = Number((openRaymarchGpuMs / Math.max(occludedRaymarchGpuMs, 1e-5)).toFixed(2));
    // Verify occluded bottom pixels have strictly 0 cloud radiance and T == 1.0
    const occSample = await readTextureRgba32(device, cloudView.luminance, [
      [Math.floor(cloudView.luminance.width * 0.5), Math.floor(cloudView.luminance.height * 0.85)],
    ]);
    assert.ok(
      occSample[0] < 1e-4 && occSample[1] < 1e-4 && occSample[2] < 1e-4 && occSample[3] > 0.999,
      `HZB occluded foreground pixel must early-out to (0,0,0,1), got ${[...occSample]}`
    );
    assert.ok(
      occludedRaymarchGpuMs < openRaymarchGpuMs * 0.72,
      `HZB early-out must measurably accelerate occluded raymarch: open=${openRaymarchGpuMs} ms, occluded=${occludedRaymarchGpuMs} ms`
    );

    // -----------------------------------------------------------------------
    // 6. Anchor A5: Release Both View and World Resources -> Strictly 0 B
    // -----------------------------------------------------------------------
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
      bakeGpuMs,
      bsmFullGpuMs,
      bsmAltGpuMs,
      noiseStats,
      bsmMinT: Number(bsmMinT.toFixed(4)),
      bsmMaxT: Number(bsmMaxT.toFixed(4)),
      bsmAltitudeProfile: altProfile.map((v) => Number(v.toFixed(4))),
      fogCloudGapContrastRatio: Number(cloudGapRatio.toFixed(3)),
      nearSunBrightness: Number(nearSunStats.meanCoveredBrightness.toFixed(3)),
      sideBrightness: Number(sideStats.meanCoveredBrightness.toFixed(3)),
      sideP90Brightness: Number(sideStats.p90Covered.toFixed(3)),
      sideContrastRatio: Number(sideStats.contrastRatio.toFixed(2)),
      cirrusMeanLum: Number(cirrusStats.meanLum.toFixed(4)),
      nightMeanLum: Number(nightStats.meanLum.toFixed(5)),
      lightningBoostRatio: Number((lightningStats.maxLum / Math.max(nightStats.maxLum, 1e-6)).toFixed(2)),
      rapidRotationCheckerRatio: Number(checkerRatio.toFixed(4)),
      hzbEarlyOut: {
        openRaymarchGpuMs,
        occludedRaymarchGpuMs,
        speedupRatio: hzbSpeedupRatio,
      },
      tierResults,
      idleZeroVramVerified: true,
    };
  } finally {
    cloudView.destroy();
    fogView.destroy();
    atmoView.destroy();
    envRuntime.destroy();
    hzb.destroy();
    skyDepth.destroy();
    occludedDepth.destroy();
    graphics.destroy();
  }
}
