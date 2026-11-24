import { FrameGraph, FrameGraphContext } from "../../.test-dist/framegraph/FrameGraph.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";
import assert from "node:assert/strict";
import { NATIVE_OIT_WEIGHT_WGSL, NATIVE_OIT_TARGETS } from "../../.test-dist/shaders/native/native_transparency.js";
import { EnvironmentResolvePass } from "../../.test-dist/render/passes/EnvironmentResolvePass.js";
import { AppearanceProgramRegistry } from "../../.test-dist/gpu/AppearanceProgramRegistry.js";

/** Real FP32 blend hardware against independent double paper equations and
 * source-over reference. Fullscreen geometry only isolates numeric blend cost. */
export async function runTransparencyWboitGpu(device) {
  const resources = [],
    cases = [];
  const texture = (format) => {
    const t = device.createTexture({
      size: [1, 1],
      format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    resources.push(t);
    return t;
  };
  const accum = texture("rgba32float"),
    reveal = texture("r32float");
  const read = async (texture, bytes) => {
    const out = device.createBuffer({ size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture }, { buffer: out, bytesPerRow: 256 }, [1, 1]);
    device.queue.submit([encoder.finish()]);
    await out.mapAsync(GPUMapMode.READ);
    const values = [...new Float32Array(out.getMappedRange(), 0, bytes / 4)];
    out.unmap();
    out.destroy();
    return values;
  };
  const weight = (a, z, scale) =>
    (a * Math.min(3000, Math.max(0.01, 0.03 / (1e-5 + ((Math.abs(z) * scale * 1000) / 200) ** 4)))) / 3000;
  const shader = device.createShaderModule({
    code: `
${NATIVE_OIT_WEIGHT_WGSL}
@group(0) @binding(0) var<uniform> parameters: array<vec4f, 2>;
struct V { @builtin(position) p: vec4f }
@vertex fn vertex(@builtin(vertex_index) id: u32) -> V {
  let p = array<vec2f, 3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3)); return V(vec4f(p[id],0.5,1));
}
struct O { @location(0) a: vec4f, @location(1) r: f32 }
@fragment fn fragment() -> O {
  let a = parameters[0].a;
  let w = native_oit_weight(a, parameters[1].x, parameters[1].y);
  return O(vec4f(parameters[0].rgb*a,a)*w,a);
}`,
  });
  const pipeline = await device.createRenderPipelineAsync({
    layout: "auto",
    vertex: { module: shader, entryPoint: "vertex" },
    fragment: { module: shader, entryPoint: "fragment", targets: NATIVE_OIT_TARGETS },
  });
  const run = async (name, layers) => {
    const uniforms = [];
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        { view: accum.createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] },
        { view: reveal.createView(), loadOp: "clear", storeOp: "store", clearValue: [1, 1, 1, 1] },
      ],
    });
    pass.setPipeline(pipeline);
    let expected = [0, 0, 0, 0],
      product = 1;
    for (const { alpha, color, z, scale = 0.001, count = 1 } of layers) {
      const data = new Float32Array([...color, alpha, z, scale, 0, 0]);
      const buffer = device.createBuffer({
        size: 32,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      uniforms.push(buffer);
      device.queue.writeBuffer(buffer, 0, data);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: { buffer } }],
        }),
      );
      for (let i = 0; i < count; i++) pass.draw(3);
      const w = weight(alpha, z, scale);
      expected = expected.map((value, i) => value + count * alpha * w * (i === 3 ? 1 : color[i]));
      product *= (1 - alpha) ** count;
    }
    pass.end();
    device.queue.submit([encoder.finish()]);
    const a = await read(accum, 16),
      r = (await read(reveal, 4))[0];
    for (let i = 0; i < 4; i++)
      assert.ok(
        Math.abs(a[i] - expected[i]) <= Math.max(2e-9, Math.abs(expected[i]) * 3e-5),
        `${name} Accum ${i}: ${a[i]} vs ${expected[i]}`,
      );
    assert.ok(Math.abs(r - product) < 2e-5, `${name} Reveal ${r} vs ${product}`);
    uniforms.forEach((b) => b.destroy());
    const composite = a[3] > 0 ? a.slice(0, 3).map((v) => ((1 - r) * v) / a[3]) : [0, 0, 0];
    const ordered = layers.reduceRight(
      (background, layer) => {
        const transmission = (1 - layer.alpha) ** (layer.count ?? 1);
        return layer.color.map(
          (color, channel) => (1 - transmission) * color + transmission * background[channel],
        );
      },
      [0, 0, 0],
    );
    cases.push({
      name,
      accumulation: a,
      reveal: r,
      expectedReveal: product,
      composite,
      sourceOver: ordered,
      error: composite.map((v, i) => v - ordered[i]),
    });
    return { a, r };
  };
  try {
    for (const alpha of [0, 0.0001, 0.5, 1])
      await run(`single ${alpha}`, [{ alpha, color: [8, 0.25, 2], z: 10 }]);
    await run("1000 low-alpha layers", [{ alpha: 0.0001, color: [1, 0.5, 0.25], z: 10, count: 1000 }]);
    const layers = [
      { alpha: 0.35, color: [8, 0.1, 0.2], z: 10 },
      { alpha: 0.6, color: [0.1, 2, 0.4], z: 100 },
      { alpha: 0.2, color: [0.1, 0.2, 4], z: 1000 },
    ];
    const forward = await run("three HDR layers", layers),
      reverse = await run("reverse draw order", [...layers].reverse());
    forward.a.forEach((v, i) => assert.ok(Math.abs(v - reverse.a[i]) < 1e-6));
    const meters = await run("world meters", [{ alpha: 0.4, color: [1, 1, 1], z: 20, scale: 0.001 }]);
    const centimeters = await run("world centimeters", [
      { alpha: 0.4, color: [1, 1, 1], z: 2000, scale: 0.00001 },
    ]);
    meters.a.forEach((v, i) => assert.ok(Math.abs(v - centimeters.a[i]) < 1e-6));
    // Real production Resolve variants must compile with explicit unfilterable FP32.
    const resolve = new EnvironmentResolvePass(device);
    await resolve.preparePipelines({ physical: false, oit: true, masks: true, clouds: false });
    // Actual final Resolve writes radiance + final facts + independent T&C;
    // opaque motion validity stays paired with opaque depth at every coverage.
    await run("resolve single layer", [{ alpha: 0.5, color: [2, 0.5, 0.25], z: 10 }]);
    const scene = device.createTexture({
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const depth = device.createTexture({
      size: [1, 1],
      format: "depth32float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    const near = device.createTexture({
      size: [1, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture: near }, new Uint16Array(4), { bytesPerRow: 8 }, [1, 1]);
    const layersBuffer = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(layersBuffer, 0, new Uint32Array(4).fill(0xffffffff));
    const mask = device.createTexture({
      size: [1, 1],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const camera = device.createBuffer({
      size: 640,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const exposure = device.createBuffer({
      size: 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const values = new Float32Array(160);
    for (let matrix = 0; matrix < 8; matrix++) for (let i = 0; i < 4; i++) values[matrix * 16 + i * 5] = 1;
    device.queue.writeBuffer(camera, 0, values);
    device.queue.writeBuffer(exposure, 0, new Float32Array([1]));
    device.queue.writeTexture(
      { texture: scene },
      new Uint16Array([0x3c00, 0x3800, 0x3400, 0x3c00]),
      { bytesPerRow: 8 },
      [1, 1],
    );
    device.queue.writeTexture({ texture: mask }, new Uint8Array([0, 255, 0, 0]), { bytesPerRow: 4 }, [1, 1]);
    const graphics = new GraphicsContext(device),
      command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const clear = command.gpu_encoder.beginRenderPass({
      colorAttachments: [],
      depthStencilAttachment: {
        view: depth.createView(),
        depthLoadOp: "clear",
        depthStoreOp: "store",
        depthClearValue: 0,
      },
    });
    clear.end();
    const graph = new FrameGraph("M2 resolve numeric");
    const imported = (name, value) => graph.import_resource(name, { kind: "imported" }, value);
    const temporal = { opaque: imported("mask", mask), output: -1, transparency: -1 };
    const hdr = resolve.addToGraph(graph, {
      scene: imported("scene", scene),
      depth: imported("depth", depth),
      camera: imported("camera", camera),
      preExposure: imported("exposure", exposure),
      oit: {
        accumulation: imported("accum", accum),
        reveal: imported("reveal", reveal),
        nearColor: imported("near", near),
        layers: imported("layers", layersBuffer),
      },
      temporal,
      width: 1,
      height: 1,
      settings: { source: "none", exposure: 1, blur: 0 },
    });
    const target = device.createBuffer({
      size: 768,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const consume = graph.add("read final products", {}, (_, r, c) => {
      for (const [i, id] of [hdr, temporal.output, temporal.transparency].entries())
        c.encoder.gpu_encoder.copyTextureToBuffer(
          { texture: r.get(id).gpu_texture ?? r.get(id) },
          { buffer: target, offset: i * 256, bytesPerRow: 256 },
          [1, 1],
        );
    });
    for (const id of [hdr, temporal.output, temporal.transparency]) consume.read(id);
    consume.make_side_effect();
    const compiled = graph.compile();
    compiled.execute(
      new FrameGraphContext({ device, graphics, encoder: command, completion: command.gpuDone }),
    );
    command.finish();
    await command.gpuDone;
    await target.mapAsync(GPUMapMode.READ);
    const mapped = target.getMappedRange(),
      bytes = new Uint8Array(mapped),
      half = new Uint16Array(mapped, 0, 4);
    const final = [...half].slice(0, 3).map(decodeFloat16),
      expectedFinal = [1.5, 0.5, 0.25];
    final.forEach((v, i) => assert.ok(Math.abs(v - expectedFinal[i]) < 0.002, `final Resolve ${i}`));
    assert.ok(Math.abs(bytes[256] / 255 - 0.5) < 0.004);
    assert.equal(bytes[257], 255, "opaque validity retained");
    assert.ok(Math.abs(bytes[512] / 255 - 0.5) < 0.004, "independent T&C nonzero");
    cases.push({
      name: "production final Resolve",
      final,
      reactive: bytes[256],
      validity: bytes[257],
      transparency: bytes[512],
    });
    target.unmap();
    target.destroy();
    compiled.destroy();
    graphics.destroy();
    [scene, depth, mask, camera, exposure, near, layersBuffer].forEach((r) => r.destroy());
    resolve.destroy();
    const incapable = new AppearanceProgramRegistry({
      ...device,
      limits: device.limits,
      features: new Set(),
      lost: new Promise(() => {}),
    });
    let capabilityError;
    try {
      incapable.preflightRender({
        source: "",
        groups: [],
        targets: NATIVE_OIT_TARGETS,
        vertexEntryPoint: "v",
        fragmentEntryPoint: "f",
      });
    } catch (error) {
      capabilityError = error;
    }
    assert.ok(capabilityError && /FP32/.test(capabilityError.message));
    incapable.destroy();
    return {
      cases,
      lowAlphaAnalytic: 1 - (1 - 0.0001) ** 1000,
      feature: "float32-blendable",
      attachmentBytes: 20,
    };
  } finally {
    resources.forEach((r) => r.destroy());
  }
}
