import assert from "node:assert/strict";
import { ImageTextureSource } from "../../.test-dist/assets/ImageTextureSource.js";
import { imageTextureHash } from "../../.test-dist/assets/ImageTextureProduct.js";
import { CookedAssetPreparation } from "../../.test-dist/assets/codec/CookedAssetPreparation.js";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { TextureResidency } from "../../.test-dist/gpu/TextureResidency.js";
import { createNativeMaterialBindings } from "../../.test-dist/gpu/NativeMaterialBindings.js";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Texture } from "../../.test-dist/texture/Texture.js";

/** Actual canonical image -> shared Worker -> Spark BC7 RGBA -> residency ->
 * Standard native material evaluation. No Renderer, fake device or replacement kernel. */
export async function runOfflineMaterialAlphaGpu(device) {
  document.body.prepend(
    Object.assign(document.createElement("p"), {
      textContent: "Powered by spark.js - local evaluation; https://ludicon.com/sparkjs/eula.html"
    })
  );
  const base = "/.local/extreme-web-asset/";
  const identity = await (await fetch(base + "sources.json")).json(),
    shaders = {};
  for (const [variant, name] of Object.entries({
    "bc7-rgb": "spark_bc7_rgb.wgsl",
    "bc7-rgba": "spark_bc7_rgba.wgsl",
    "bc5-rg": "spark_bc5_rg.wgsl",
    "bc4-r": "spark_bc4_r.wgsl",
    utils: "utils.wgsl"
  })) {
    const bytes = new Uint8Array(
      await (await fetch(base + "sources/spark/src/shaders/" + name)).arrayBuffer()
    );
    assert.equal(await imageTextureHash(bytes), identity.sources.spark.files["src/shaders/" + name]);
    shaders[variant] = new TextDecoder().decode(bytes);
  }
  const graphics = new GraphicsContext(device, undefined, {}, undefined, undefined, {
    revision: identity.sources.spark.revision,
    scope: "local-evaluation",
    shaders
  });
  const preparation = new CookedAssetPreparation({ maxWorkers: 1 }),
    residency = new TextureResidency(graphics),
    sources = [];
  const rows = [];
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
  try {
    await residency.prepare();
    const nativeReference = await (await fetch(base + "p0-2-linear-alpha/reference.json")).json();
    const cases = [
      ...[0, 128, 255].map((alpha) => ({ alpha, uv: 0.1875, native: false })),
      ...nativeReference.samples.map((sample) => ({ ...sample, native: true }))
    ];
    for (const { alpha, uv, native } of cases) {
      const rgba = new Uint8Array(8 * 8 * 4);
      for (let at = 0; at < rgba.length; at += 4) rgba.set([67, 123, 193, alpha], at);
      const source = native
        ? await ImageTextureSource.open(
            new URL(base + "p0-2-linear-alpha/directory.json", location.href).href,
            nativeReference.identity,
            nativeReference.directoryBytes,
            undefined,
            preparation
          )
        : (
            await ImageTextureSource.importWeb(
              {
                input: rgba.buffer,
                width: 8,
                height: 8,
                semantic: "data-rgba",
                exactAlpha: false,
                addressU: "repeat",
                addressV: "repeat"
              },
              undefined,
              preparation
            )
          ).source;
      sources.push(source);
      assert.equal(source.directory.planes.length, 1);
      assert.equal(source.directory.planes[0].target, "bc7-rgba");
      const material = new StandardMaterial();
      material.specular_factor = 0.5;
      material.texture_specular = Texture.fromImageSource(source);
      const publication = GPUCommandContext.create(graphics, "Renderer/GpuRenderWorld/residency-transaction");
      const stage = residency.stage([material], publication);
      await residency.uploadImages(stage.materials, publication, batch);
      publication.finish();
      await publication.gpuDone;
      const graph = compileCanonicalMaterial(material).appearance;
      assert.equal(graph.samples[0].readMask, 8);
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
      const uvInput = bindings.program.inputs.findIndex((input) => input.name === "uv0");
      assert.ok(uvInput >= 0);
      const constants = device.createBuffer({
        size: bindings.program.constants.length * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      device.queue.writeBuffer(constants, 0, new Float32Array(bindings.program.constants));
      const output = device.createBuffer({
        size: 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      });
      const readback = device.createBuffer({
        size: 4,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      try {
        const module = device.createShaderModule({
          code: `
@group(0) @binding(0) var<storage, read> constants: array<f32>;
@group(0) @binding(1) var<storage, read_write> output: array<f32>;
fn native_material_constant(base: u32, slot: u32) -> f32 { return constants[base + slot]; }
${bindings.program.source}
@compute @workgroup_size(1)
fn main() {
  var inputs: NativeMaterialInputs;
  inputs.center[${uvInput}u] = vec4f(${uv}, 0.1875, 0.0, 0.0);
  inputs.x[${uvInput}u] = inputs.center[${uvInput}u];
  inputs.y[${uvInput}u] = inputs.center[${uvInput}u];
  let result = native_material_evaluate(0u, inputs);
  output[0] = result[${bindings.program.outputs.specularWeight[0]}u];
}`
        });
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
        pass.dispatchWorkgroups(1);
        pass.end();
        command.gpu_encoder.copyBufferToBuffer(output, 0, readback, 0, 4);
        command.finish();
        await command.gpuDone;
        await readback.mapAsync(GPUMapMode.READ);
        const actual = new Float32Array(readback.getMappedRange())[0],
          expected = (0.5 * alpha) / 255;
        // Keep the original one-codepoint budget, without comparing a rounded
        // GPU F32 normalization against a CPU F64 threshold at its boundary.
        const decodedByte = Math.round(actual * 510);
        assert.equal(actual, Math.fround(Math.fround(decodedByte / 255) * Math.fround(0.5)));
        assert.ok(
          Math.abs(decodedByte - alpha) <= (alpha === 128 ? 1 : 0),
          `specular A=${alpha}: byte ${decodedByte}`
        );
        rows.push({ alpha, expected, actual, decodedByte, native });
        readback.unmap();
      } finally {
        readback.destroy();
        output.destroy();
        constants.destroy();
      }
      const retained = residency.retainQuery(stage.surfacePublications);
      const release = GPUCommandContext.create(graphics, "Renderer/GpuRenderWorld/residency-transaction");
      residency.release(stage.materials, release);
      release.finish();
      await release.gpuDone;
      assert.equal(retained.valid, true);
      retained.release();
      source.close();
    }
    return {
      rows,
      coveragePlanes: 0,
      scope:
        "real Standard graph and BC7 RGBA owners; local evaluation, no full Renderer/quality qualification"
    };
  } finally {
    residency.destroy();
    for (const source of sources) source.close();
    assert.equal(preparation.evidence().credit.used.total, 0);
    preparation.dispose();
    graphics.destroy();
  }
}
