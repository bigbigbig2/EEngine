import assert from "node:assert/strict";
import { ImageTextureSource } from "../../.test-dist/assets/ImageTextureSource.js";
import { imageTextureHash } from "../../.test-dist/assets/ImageTextureProduct.js";
import { CookedAssetPreparation } from "../../.test-dist/assets/codec/CookedAssetPreparation.js";
import { TextureResidency } from "../../.test-dist/gpu/TextureResidency.js";
import { VirtualTextureResidency } from "../../.test-dist/gpu/VirtualTextureResidency.js";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { createNativeMaterialBindings } from "../../.test-dist/gpu/NativeMaterialBindings.js";
import {
  AppearanceGraphBuilder,
  snapshotAppearanceTexture
} from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
import { openPackedImageSource } from "../../tools/extreme-web-asset/packed-source.mjs";
import { checkLogicalImageSampling } from "./image-texture-sampling-gpu.mjs";
import { checkVirtualImageDemand } from "./image-texture-demand-gpu.mjs";

const local = "/.local/extreme-web-asset/";

export async function runResidentTextureNoBcGpu() {
  const adapter = await navigator.gpu.requestAdapter({ featureLevel: "core" });
  assert.ok(adapter?.features.has("texture-formats-tier1"));
  const preparation = new CookedAssetPreparation({ maxWorkers: 2 });
  const sources = [];
  const readings = [];
  try {
    for (const semantic of ["color-rgba", "normal-xy", "scalar-r"]) {
      const rgba = Uint8Array.from({ length: 7 * 5 * 4 }, (_, i) => i % 4 === 3 ? 255 : (i * 19) % 251);
      const { source } = await ImageTextureSource.importWeb({ input: rgba.buffer, width: 7, height: 5, semantic,
        addressU: "repeat", addressV: "repeat" }, undefined, preparation);
      sources.push(source);
    }
    for (const bc of [true, false]) {
      const selected = bc ? adapter : await navigator.gpu.requestAdapter({ featureLevel: "core" });
      const device = await selected.requestDevice({ requiredFeatures: ["core-features-and-limits", "texture-formats-tier1",
        ...(bc ? ["texture-compression-bc"] : [])] });
      const graphics = new GraphicsContext(device);
      const residency = new TextureResidency(graphics);
      const allocations = [];
      const create = device.createTexture.bind(device);
      device.createTexture = (desc) => {
        const texture = create(desc);
        allocations.push(texture);
        return texture;
      };
      try {
        await residency.prepare();
        const records = [];
        for (const [i, source] of sources.entries()) {
          const material = new StandardMaterial();
          const texture = Texture.fromImageSource(source);
          if (i === 0) material.texture_albedo = texture;
          if (i === 1) material.texture_normal = texture;
          if (i === 2) material.texture_orm = texture;
          const publication = GPUCommandContext.create(graphics, "Renderer/GpuRenderWorld/residency-transaction");
          const staged = residency.stage([material], publication);
          await residency.uploadImages(staged.materials, publication, async (record) => {
            const command = GPUCommandContext.create(graphics, "Renderer/hidden-image-batch");
            record(command);
            command.finish();
            await command.gpuDone;
          });
          publication.finish();
          await publication.gpuDone;
          assert.ok(residency.fullyResident(staged.materials));
          const ledger = residency.evidence().textureLedger.find((entry) => entry.assetIdentity === source.identity);
          assert.ok(ledger);
          assert.equal(ledger.format, (bc ? ["bc7-rgba-unorm-srgb", "bc5-rg-unorm", "bc4-r-unorm"] :
            ["rgba8unorm-srgb", "rg16unorm", "r16unorm"])[i]);
          const gpuTexture = allocations.find((item) => item.format === ledger.format && item.width === ledger.gpuWidth);
          assert.ok(gpuTexture);
          const values = [];
          for (let mip = 0; mip < ledger.mipLevelCount; mip++) {
            const w = Math.max(1, ledger.sourceWidth >> mip);
            const h = Math.max(1, ledger.sourceHeight >> mip);
            const bytes = w * h * 16;
            const out = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            const readback = device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
            try {
              const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { entryPoint: "main",
                module: device.createShaderModule({ code: `
@group(0) @binding(0) var input: texture_2d_array<f32>;
@group(0) @binding(1) var<storage, read_write> out: array<vec4f>;
@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  out[id.y * ${w}u + id.x] = textureLoad(input, vec2i(id.xy), ${ledger.layer}, ${mip});
}` }) } });
              const encoder = device.createCommandEncoder();
              const pass = encoder.beginComputePass();
              pass.setPipeline(pipeline);
              pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
                { binding: 0, resource: gpuTexture.createView({ dimension: "2d-array" }) },
                { binding: 1, resource: { buffer: out } }
              ] }));
              pass.dispatchWorkgroups(w, h);
              pass.end();
              encoder.copyBufferToBuffer(out, 0, readback, 0, bytes);
              device.queue.submit([encoder.finish()]);
              await readback.mapAsync(GPUMapMode.READ);
              values.push(...new Float32Array(readback.getMappedRange()));
              readback.unmap();
            } finally { out.destroy(); readback.destroy(); }
          }
          records.push({ format: ledger.format, values, residentBytes: ledger.residentBytes });
        }
        readings.push(records);
      } finally {
        device.createTexture = create;
        residency.destroy();
        device.destroy();
      }
    }
    return { surfaces: readings[1].map(({ format, values, residentBytes }, i) => {
      const reference = readings[0][i].values;
      assert.equal(values.length, reference.length);
      const maxAbs = Math.max(...values.map((value, at) => Math.abs(value - reference[at])));
      assert.ok(maxAbs < (i === 0 ? 0.0001 : 0.03 + 2 / 65535), `${format}: ${maxAbs}`);
      assert.ok(values.some((value, at) => at % 4 === 0 && value > 0.01));
      return { format, texels: values.length / 4, maxAbs, residentBytes };
    }) };
  } finally {
    for (const source of sources) source.close();
    preparation.dispose();
  }
}

async function openSource(preparation, path) {
  const url = new URL(local + path + "/directory.json", location.href).href;
  const response = await fetch(url);
  assert.ok(response.ok, `Image fixture ${path}: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  return openPackedImageSource(url, await imageTextureHash(bytes), bytes.length, undefined, preparation);
}

export async function runImageTextureResidencyGpu(device) {
  document.body.prepend(
    Object.assign(document.createElement("p"), {
      textContent: "Powered by spark.js - local evaluation; https://ludicon.com/sparkjs/eula.html"
    })
  );
  const identity = await (await fetch(local + "sources.json")).json();
  const shaders = {};
  for (const [variant, name] of Object.entries({
    "bc7-rgb": "spark_bc7_rgb.wgsl",
    "bc7-rgba": "spark_bc7_rgba.wgsl",
    "bc5-rg": "spark_bc5_rg.wgsl",
    "bc4-r": "spark_bc4_r.wgsl",
    utils: "utils.wgsl"
  })) {
    const bytes = new Uint8Array(
      await (await fetch(local + "sources/spark/src/shaders/" + name)).arrayBuffer()
    );
    assert.equal(await imageTextureHash(bytes), identity.sources.spark.files["src/shaders/" + name]);
    shaders[variant] = new TextDecoder().decode(bytes);
  }
  const kernels = { revision: identity.sources.spark.revision, scope: "local-evaluation", shaders };
  const graphics = new GraphicsContext(device, undefined, {}, undefined, undefined, kernels);
  const preparation = new CookedAssetPreparation({ maxWorkers: 2 });
  const residency = new TextureResidency(graphics);
  const sources = [];
  const batch = async (record) => {
    const command = GPUCommandContext.create(graphics, "Renderer/hidden-image-batch");
    try {
      record(command);
      command.finish();
      await command.gpuDone;
    } catch (error) {
      if (!command.closed) command.abort(error);
      throw error;
    }
  };
  let samples = 0;
  try {
    const logicalSampling = await checkLogicalImageSampling(device);
    await residency.prepare();
    let webImports = 0;
    for (const [semantic, exactAlpha] of [
      ["color-rgba", true],
      ["normal-xy", true],
      ["data-rgb", false]
    ]) {
      const rgba = new Uint8Array(7 * 5 * 4);
      for (let at = 0; at < rgba.length; at += 4) {
        rgba.set(semantic === "normal-xy" ? [128, 128, 255, at & 255] : [at & 255, 67, 193, at & 255], at);
      }
      const { source } = await ImageTextureSource.importWeb(
        {
          input: rgba.buffer,
          width: 7,
          height: 5,
          semantic,
          exactAlpha,
          addressU: "repeat",
          addressV: "repeat"
        },
        undefined,
        preparation
      );
      assert.equal(preparation.evidence().credit.used.total, 0);
      assert.ok(preparation.evidence().localImageReplayBytes > 0);
      const material = new StandardMaterial();
      if (semantic === "normal-xy") material.texture_normal = Texture.fromImageSource(source);
      else if (semantic === "data-rgb") material.texture_orm = Texture.fromImageSource(source);
      else material.texture_albedo = Texture.fromImageSource(source);
      const publication = GPUCommandContext.create(graphics, "Renderer/GpuRenderWorld/residency-transaction");
      const stage = residency.stage([material], publication);
      await residency.uploadImages(stage.materials, publication, batch);
      publication.finish();
      await publication.gpuDone;
      const release = GPUCommandContext.create(graphics, "Renderer/GpuRenderWorld/residency-transaction");
      residency.release(stage.materials, release);
      release.finish();
      await release.gpuDone;
      source.close();
      assert.equal(preparation.evidence().localImageReplayBytes, 0);
      assert.equal(preparation.evidence().credit.used.total, 0);
      webImports++;
    }
    const encodedInputs = [];
    const canvas = new OffscreenCanvas(7, 5);
    const context = canvas.getContext("2d");
    context.fillStyle = "rgb(67, 123, 193)";
    context.fillRect(0, 0, 7, 5);
    for (const mime of ["image/png", "image/jpeg", "image/webp"]) {
      const blob = await canvas.convertToBlob({ type: mime, quality: 0.9 });
      assert.equal(blob.type, mime);
      encodedInputs.push({ mime, input: await blob.arrayBuffer() });
    }
    for (const file of [
      "uastc-zstd.ktx2",
      "rgba-64x64-mipmap-etc1s.ktx2",
      "luminance-alpha-32x32-uastc.ktx2"
    ]) {
      const response = await fetch("/engine/tests/fixtures/texture-codec/" + file);
      assert.ok(response.ok);
      encodedInputs.push({ mime: "image/ktx2", input: await response.arrayBuffer() });
    }
    for (const input of encodedInputs) {
      const { source } = await ImageTextureSource.importWeb(
        {
          ...input,
          width: 0,
          height: 0,
          semantic: "color-rgba",
          exactAlpha: true,
          addressU: "repeat",
          addressV: "mirror-repeat"
        },
        undefined,
        preparation
      );
      const material = new StandardMaterial();
      material.texture_albedo = Texture.fromImageSource(source);
      material.texture_albedo.wrapT = 2;
      const publication = GPUCommandContext.create(graphics, "Renderer/GpuRenderWorld/residency-transaction");
      const stage = residency.stage([material], publication);
      await residency.uploadImages(stage.materials, publication, batch);
      publication.finish();
      await publication.gpuDone;
      const release = GPUCommandContext.create(graphics, "Renderer/GpuRenderWorld/residency-transaction");
      residency.release(stage.materials, release);
      release.finish();
      await release.gpuDone;
      source.close();
      assert.equal(preparation.evidence().localImageReplayBytes, 0);
      assert.equal(preparation.evidence().credit.used.total, 0);
      webImports++;
    }
    const paths = ["e1-fixtures/normal-xy-high", "e1-fixtures/data-rgb-high", "e1-fixtures/color-rgba-high"];
    for (const path of paths) {
      const source = await openSource(preparation, path);
      sources.push(source);
      const texture = Texture.fromImageSource(source);
      const material = new StandardMaterial();
      if (source.directory.logicalSemantic === "data-rgb") material.texture_orm = texture;
      else if (source.directory.logicalSemantic === "normal-xy") material.texture_normal = texture;
      else material.texture_albedo = texture;
      const publication = GPUCommandContext.create(graphics, "Renderer/GpuRenderWorld/residency-transaction");
      const stage = residency.stage([material], publication);
      await residency.uploadImages(stage.materials, publication, batch);
      publication.finish();
      await publication.gpuDone;
      const builder = new AppearanceGraphBuilder();
      const uv = builder.input("uv0", 2, "surface", undefined, "uv0");
      const sampled = builder.texture(snapshotAppearanceTexture(texture, "linear-rgb"), uv);
      builder.output(
        "value",
        source.directory.logicalSemantic === "data-rgb"
          ? builder.combine(builder.swizzle(sampled, [0, 1, 2]), builder.constant(1))
          : sampled
      );
      const graph = compileAppearanceGraph(builder.build());
      const bindings = createNativeMaterialBindings({
        graph,
        program: lowerNativeMaterial(graph),
        bindingSet: stage.bindings.bindingSets.find(
          (set) => set.id === stage.materialBindingSetIds.get(material)
        ),
        textureRoutingRefs: stage.materialTextureRoutingRefs.get(material),
        textureMipRanges: stage.textureMipRanges,
        texturePublications: stage.surfacePublications,
        obtainSampler: (descriptor) => device.createSampler(descriptor),
        group: 1
      });
      const module = device.createShaderModule({
        code: `
@group(0) @binding(0) var<storage, read> constants: array<f32>;
@group(0) @binding(1) var<storage, read_write> output: array<vec4f>;
fn native_material_constant(base: u32, slot: u32) -> f32 { return constants[base + slot]; }
${bindings.program.source}
@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let uv = vec2f(f32(id.x) * 0.1875 - 0.125, 0.37);
  output[id.x] = native_material_sample_0(0u, uv, vec2f(0.23, 0.07), vec2f(0.01, 0.012));
}`
      });
      const info = await module.getCompilationInfo();
      assert.deepEqual(
        info.messages.filter((message) => message.type === "error"),
        []
      );
      const first = device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } }
        ]
      });
      const second = device.createBindGroupLayout({ entries: bindings.layoutEntries });
      const pipeline = await device.createComputePipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [first, second] }),
        compute: { module, entryPoint: "main" }
      });
      const constants = device.createBuffer({
        size: bindings.program.constants.length * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      device.queue.writeBuffer(constants, 0, new Float32Array(bindings.program.constants));
      const output = device.createBuffer({
        size: 8 * 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      });
      const readback = device.createBuffer({
        size: 8 * 16,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      const command = GPUCommandContext.create(graphics, "Renderer/GpuRenderWorld/residency-transaction");
      const pass = command.gpu_encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: first,
          entries: [
            { binding: 0, resource: { buffer: constants } },
            { binding: 1, resource: { buffer: output } }
          ]
        })
      );
      pass.setBindGroup(1, device.createBindGroup({ layout: second, entries: bindings.entries }));
      pass.dispatchWorkgroups(8);
      pass.end();
      command.gpu_encoder.copyBufferToBuffer(output, 0, readback, 0, 128);
      command.finish();
      await command.gpuDone;
      await readback.mapAsync(GPUMapMode.READ);
      const values = new Float32Array(readback.getMappedRange());
      for (const value of values) assert.ok(Number.isFinite(value) && value >= 0 && value <= 1);
      if (source.directory.planes[0].semantic === "normal-xy") {
        for (let i = 0; i < values.length; i += 4) {
          const xyz = [...values.subarray(i, i + 3)].map((value) => value * 2 - 1);
          assert.ok(Math.abs(Math.hypot(...xyz) - 1) < 0.015);
          assert.ok(xyz[2] >= 0);
        }
      }
      samples += 8;
      readback.unmap();
      readback.destroy();
      output.destroy();
      constants.destroy();
      const retained = residency.retainQuery(stage.surfacePublications);
      const release = GPUCommandContext.create(graphics, "Renderer/GpuRenderWorld/residency-transaction");
      residency.release(stage.materials, release);
      release.finish();
      await release.gpuDone;
      assert.equal(retained.valid, true);
      retained.release();
      await device.queue.onSubmittedWorkDone();
    }
    const virtualSource = await openSource(preparation, "e2-page-fixtures/npot-385-repeat");
    sources.push(virtualSource);
    // Abort while bootstrap awaits source.readPage. The reservation must
    // remain unavailable until that IO exits, even if no submit occurred.
    const cancelledOwner = new VirtualTextureResidency(graphics);
    await cancelledOwner.ready;
    const cancelledPublication = GPUCommandContext.create(
      graphics,
      "Renderer/GpuRenderWorld/residency-transaction"
    );
    cancelledOwner.stage(virtualSource, cancelledPublication);
    let enter;
    let resume;
    const entered = new Promise((resolve) => {
      enter = resolve;
    });
    const resumed = new Promise((resolve) => {
      resume = resolve;
    });
    const origReadPage = virtualSource.readPage.bind(virtualSource);
    virtualSource.readPage = async (plan, signal, priority) => {
      enter();
      await resumed;
      return origReadPage(plan, signal, priority);
    };
    const cancelledBootstrap = cancelledOwner.bootstrap(virtualSource, cancelledPublication);
    const cancelled = cancelledBootstrap.then(
      () => {
        throw new Error("Cancelled bootstrap unexpectedly published");
      },
      (error) => {
        assert.ok(/cancelled|abort/i.test(String(error)));
      }
    );
    await entered;
    cancelledPublication.abort(new Error("deliberate publication cancellation"));
    assert.equal(cancelledOwner.sourceCount, 1, "in-flight tail destination remains quarantined");
    resume();
    await cancelled;
    virtualSource.readPage = origReadPage;
    await cancelledOwner.release(virtualSource, Promise.resolve());
    assert.equal(cancelledOwner.sourceCount, 0);
    const retryPublication = GPUCommandContext.create(
      graphics,
      "Renderer/GpuRenderWorld/residency-transaction"
    );
    cancelledOwner.stage(virtualSource, retryPublication);
    await cancelledOwner.bootstrap(virtualSource, retryPublication);
    retryPublication.finish();
    await retryPublication.gpuDone;
    assert.equal(cancelledOwner.evidence().pinned, 2);
    await cancelledOwner.release(virtualSource, retryPublication.gpuDone);
    cancelledOwner.destroy();
    const material = new StandardMaterial();
    material.texture_orm = Texture.fromImageSource(virtualSource);
    const publication = GPUCommandContext.create(graphics, "Renderer/GpuRenderWorld/residency-transaction");
    const stage = residency.stage([material], publication);
    await residency.uploadImages(stage.materials, publication, batch);
    publication.finish();
    await publication.gpuDone;
    const route = stage.surfacePublications.get(material.texture_orm).virtual;
    assert.equal(route.tailFirst, 3);
    assert.equal(residency.virtualTextures.evidence().pinned, 2);
    const prepared = preparation.evidence();
    assert.equal(prepared.credit.used.total, prepared.decodedImageCacheBytes);
    assert.equal(prepared.credit.used.ready, prepared.decodedImageCacheBytes);
    assert.equal(prepared.credit.used.encoded, 0);
    const fineDemand = await checkVirtualImageDemand(graphics, residency.virtualTextures, route);
    return {
      logicalSampling,
      fineDemand,
      webImports,
      nativeSamples: samples,
      protectedTailLevels: 12,
      formats: ["bc7", "bc5", "r8"],
      residency: residency.evidence(),
      scope: "actual production owners, local evaluation kernels"
    };
  } finally {
    residency.destroy();
    for (const source of sources) source.close();
    assert.equal(preparation.evidence().credit.used.total, 0);
    assert.equal(preparation.evidence().decodedImageCacheBytes, 0);
    preparation.dispose();
    graphics.destroy();
  }
}
