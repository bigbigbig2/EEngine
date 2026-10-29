import assert from "node:assert/strict";
import { PhysicalSkyPass } from "../../.test-dist/render/passes/PhysicalSkyPass.js";
import { PACKED_CAMERA_TYPE } from "../../.test-dist/shaders/packed_camera.js";
import { decodeFloat16, encodeFloat16 } from "../../.test-dist/core/Float16.js";

/** Actual production pass and descriptor; analytic constant LUTs isolate the
 * solar source from scattering. CPU reference follows pinned SunNode/SkyNode,
 * independently using pixel rays, angular distance and scalar derivatives. */
export async function runPhysicalSunDiskGpuOracle(device) {
  const width = 128;
  const height = 128;
  const tangent = Math.tan(0.02);
  const radius = 0.004675;
  const threshold = 2 * (1 - Math.cos(radius));
  const irradiance = [1.474, 1.8504, 1.91198];
  const conversion = [98242.786222, 69954.398112, 66475.012354];
  const toWorking = (c) => [
    0.627404 * c[0] + 0.329282 * c[1] + 0.0433136 * c[2],
    0.069097 * c[0] + 0.91954 * c[1] + 0.0113612 * c[2],
    0.0163916 * c[0] + 0.0880132 * c[1] + 0.895595 * c[2],
  ];
  const source = toWorking(irradiance.map((v, i) =>
    v / (Math.PI * radius * radius) * conversion[i] * 0.000013207021769386792));
  const resources = [];
  const buffer = (size, usage) => {
    const value = device.createBuffer({ size, usage });
    resources.push(value);
    return value;
  };
  const texture = (descriptor) => {
    const value = device.createTexture(descriptor);
    resources.push(value);
    return value;
  };
  const camera = buffer(PACKED_CAMERA_TYPE.size, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const environment = buffer(64, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
  const exposure = buffer(16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  const hdr = texture({ size: [width, height], format: "rgba16float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  const depth = texture({ size: [width, height], format: "depth32float",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
  const trans = texture({ size: [256, 64], format: "rgba16float",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  const scattering = texture({ size: [256, 128, 32], dimension: "3d", format: "rgba16float",
    usage: GPUTextureUsage.TEXTURE_BINDING });
  const higher = texture({ size: [256, 128, 32], dimension: "3d", format: "rgba16float",
    usage: GPUTextureUsage.TEXTURE_BINDING });
  const transValues = new Uint16Array(256 * 64 * 4);
  for (let i = 0; i < transValues.length; i += 4) {
    transValues.set([encodeFloat16(0.5), encodeFloat16(0.25), encodeFloat16(0.125), 0x3c00], i);
  }
  device.queue.writeTexture({ texture: trans }, transValues, { bytesPerRow: 256 * 8 }, [256, 64]);
  const readback = buffer(width * height * 8, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
  const sampler = device.createSampler({ minFilter: "linear", magFilter: "linear" });
  let descriptor;
  let pipeline;
  const graphics = {
    render_pipelines: {
      async prepare(value) {
        descriptor = value;
        const layouts = value.layout.bindGroupLayouts.map((v) => device.createBindGroupLayout(v));
        pipeline = await device.createRenderPipelineAsync({
          ...value,
          layout: device.createPipelineLayout({ bindGroupLayouts: layouts }),
          vertex: { ...value.vertex, module: device.createShaderModule(value.vertex.module) },
          fragment: { ...value.fragment, module: device.createShaderModule(value.fragment.module) },
        });
      },
      requirePrepared(value) {
        assert.equal(value, descriptor);
        return pipeline;
      },
    },
    samplers: { obtain: () => sampler },
    setPipelineBindings(pass, value, groups) {
      assert.equal(value, descriptor);
      groups.forEach((entries, index) => pass.setBindGroup(index, device.createBindGroup({
        layout: pipeline.getBindGroupLayout(index),
        entries: entries.map((resource, binding) => ({ binding, resource })),
      })));
    },
  };
  const owner = new PhysicalSkyPass(graphics);
  const bindings = { hdr, depth, camera, transmittance: trans, scattering,
    higherOrder: higher, environment, preExposure: exposure };
  let encode;
  const graph = {
    add(_name, data, callback) {
      encode = (encoder) => callback(data, { get: (id) => id }, { gpu_encoder: encoder });
      return { write: (id) => id, read() {} };
    },
  };
  const normalize = (v) => {
    const length = Math.hypot(...v);
    return v.map((c) => c / length);
  };
  const rayAt = (x, y) => normalize([
    ((x + 0.5) / width * 2 - 1) * tangent,
    1,
    (1 - (y + 0.5) / height * 2) * tangent,
  ]);
  const chordAt = (x, y) => rayAt(x, y).reduce((sum, v, i) => sum + (v - [0, 1, 0][i]) ** 2, 0);
  const coverageAt = (x, y) => {
    const chord = chordAt(x, y);
    if (chord >= threshold) return 0;
    const left = x & ~1;
    const top = y & ~1;
    const fw = Math.abs(chordAt(left + 1, y) - chordAt(left, y)) +
      Math.abs(chordAt(x, top + 1) - chordAt(x, top));
    const t = Math.min(1, Math.max(0, (chord - threshold + fw) / fw));
    return 1 - t * t * (3 - 2 * t);
  };
  async function render({ sun = [0, 1, 0], preExposure = 1, skyScale = 1,
    cameraY = 2, ground = false, occluded = false, diagnostic = 0, solar = irradiance } = {}) {
    const cameraData = new Float32Array(PACKED_CAMERA_TYPE.size / 4);
    const transformOffset = PACKED_CAMERA_TYPE.get("transform").offset / 4;
    cameraData.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, cameraY, 0, 1], transformOffset);
    const inverseOffset = PACKED_CAMERA_TYPE.get("view_projection_matrix_inverse").offset / 4;
    // At reverse-Z far, rays point toward zenith (or nadir) with a 0.04 rad FOV.
    cameraData.set([tangent, 0, 0, 0, 0, 0, tangent, 0,
      0, 0, 0, 0, 0, cameraY + (ground ? -1 : 1), 0, 1], inverseOffset);
    device.queue.writeBuffer(camera, 0, cameraData);
    const parameters = new Float32Array(16);
    parameters.set([...sun, 0.001, ...solar, 1, skyScale]);
    new Uint32Array(parameters.buffer)[9] = diagnostic;
    device.queue.writeBuffer(environment, 0, parameters);
    device.queue.writeBuffer(exposure, 0, new Float32Array([preExposure, 0, 0, 0]));
    const encoder = device.createCommandEncoder();
    const clear = encoder.beginRenderPass({
      colorAttachments: [{ view: hdr.createView(), clearValue: [0, 0, 0, 0], loadOp: "clear", storeOp: "store" }],
      depthStencilAttachment: { view: depth.createView(), depthClearValue: occluded ? 0.5 : 0,
        depthLoadOp: "clear", depthStoreOp: "store" },
    });
    clear.end();
    encode(encoder);
    encoder.copyTextureToBuffer({ texture: hdr }, { buffer: readback, bytesPerRow: width * 8 }, [width, height]);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const pixels = Array.from(new Uint16Array(readback.getMappedRange()), decodeFloat16);
    readback.unmap();
    assert.ok(pixels.every(Number.isFinite), "finite solar HDR pixels");
    return pixels;
  }
  try {
    await owner.preparePipelines();
    owner.addToGraph(graph, bindings);
    const pixels = await render();
    const transmission = toWorking(irradiance.map((v, i) =>
      v / (Math.PI * radius * radius) * conversion[i] * 0.000013207021769386792 * [0.5, 0.25, 0.125][i]));
    let litPixels = 0;
    let edgePixels = 0;
    let maxRelativeError = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const coverage = coverageAt(x, y);
        const offset = (y * width + x) * 4;
        if (coverage > 0) litPixels++;
        if (coverage > 0.001 && coverage < 0.999) edgePixels++;
        for (let c = 0; c < 3; c++) {
          const expected = transmission[c] * coverage;
          const error = Math.abs(pixels[offset + c] - expected) / transmission[c];
          maxRelativeError = Math.max(maxRelativeError, error);
          assert.ok(error < 0.002, `SunNode pixel ${x},${y},${c}: ${pixels[offset + c]} vs ${expected}`);
        }
      }
    }
    assert.ok(litPixels > 600 && litPixels < 800, "physical solar angular radius");
    assert.ok(edgePixels > 100, "derivative antialias is present");
    const center = (64 * width + 64) * 4;
    assert.ok(pixels[center] > 1000, "sun disk remains HDR rather than a low-contrast halo");
    const dim = await render({ preExposure: 0.25 });
    const noSky = await render({ skyScale: 0 });
    const zeroSun = await render({ solar: [0, 0, 0] });
    for (let i = 0; i < pixels.length; i += 4) {
      assert.ok(Math.abs(dim[i] - pixels[i] * 0.25) < 1, "existing pre-exposure scales the disk");
      assert.equal(noSky[i], pixels[i], "sky-only scale does not rescale solar irradiance");
      assert.equal(zeroSun[i], 0, "zero solar irradiance removes the disk");
    }
    for (const options of [
      { sun: [1, 0, 0] }, { sun: [0, -1, 0], ground: true },
      { occluded: true }, { diagnostic: 3 },
    ]) {
      const hidden = await render(options);
      assert.ok(hidden.every((v, i) => i % 4 === 3 || v === 0), `hidden solar source: ${JSON.stringify(options)}`);
    }
    const space = await render({ cameraY: 100000 });
    for (let c = 0; c < 3; c++) {
      assert.ok(Math.abs(space[center + c] - source[c]) / source[c] < 0.001,
        "view ray outside atmosphere retains unit solar transmittance");
    }
    return { litPixels, edgePixels, maxRelativeError, centerHdr: pixels.slice(center, center + 3),
      cases: ["angular radius", "chromatic transmittance", "inward antialias", "pre-exposure", "sky scale",
        "zero irradiance", "off-axis", "planet occlusion", "scene depth", "diagnostic isolation", "space"] };
  } finally {
    await device.queue.onSubmittedWorkDone();
    owner.destroy();
    resources.forEach((value) => value.destroy());
  }
}
