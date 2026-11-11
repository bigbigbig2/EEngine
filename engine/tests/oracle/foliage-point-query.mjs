import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import { WorldRayScene } from "../../.test-dist/render/rayquery/WorldRayScene.js";
import { worldRayInlineWgsl } from "../../.test-dist/shaders/world_ray_inline.js";
import { planWorldRayMaterials } from "../../.test-dist/render/rayquery/WorldRayMaterial.js";
import { createNativeGiBindings } from "../../.test-dist/gpu/NativeGiMaterial.js";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { triangleProductFixture } from "../helpers/geometry-product-fixture.mjs";

/** Full production closest/any-hit traversal through three low-alpha layers
 * backed by an opaque triangle. Rejection must continue to a later hit. */
export async function verifyFoliagePointQuery(device) {
  const graphics = new GraphicsContext(device);
  const products = new GeometryProductMultiRuntimeV1(device);
  const buffers = [];
  const buffer = (size, usage) => {
    const value = device.createBuffer({ size, usage });
    buffers.push(value);
    return value;
  };
  let scene, product, command, handle;
  try {
    const fixture = triangleProductFixture();
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", fixture.page)).slice(0, 16);
    fixture.descriptor.pageRecords.set(hash);
    product = await products.load({
      descriptor: fixture.descriptor,
      async readPage(pageId) {
        return {
          productId: fixture.descriptor.productId,
          revision: fixture.descriptor.revision,
          pageId,
          bytes: fixture.page.slice().buffer,
          queryBytes: fixture.descriptor.queryPages[pageId].slice().buffer,
          decodedHash128: hash,
          decodedPageHash128: hash
        };
      },
      release() {}
    });
    const materials = [];
    for (let slot = 0; slot < 4; slot++) {
      const graph = new AppearanceGraphBuilder();
      graph.output("baseColor", graph.constant([0.25, 0.5, 0.75]));
      graph.output("alpha", graph.constant(slot === 3 ? 1 : 0.25));
      const binding = createNativeGiBindings(
        {
          graph: compileAppearanceGraph(graph.build()),
          bindingSet: { id: 0, generation: 1, bankDescriptors: [], textureBanks: [] },
          textureRoutingRefs: new Map(),
          textureMipRanges: new Map(),
          texturePublications: new Map(),
          obtainSampler: (value) => graphics.samplers.obtain(value)
        },
        slot !== 3
      );
      materials.push({
        materialSlot: slot,
        binding,
        constants: Float32Array.from(binding.program.constants),
        ...(slot === 3 ? {} : { alphaCutoff: 0.5, alphaHash: { scale: 0.3, domain: [0, 0, 0, 1] } })
      });
    }
    const material = planWorldRayMaterials(materials);
    const directory = buffer(material.directory.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    const constants = buffer(material.constants.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    device.queue.writeBuffer(directory, 0, material.directory);
    device.queue.writeBuffer(constants, 0, material.constants);
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const transforms = new Float32Array(64);
    for (let i = 0; i < 4; i++)
      transforms.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -i * 0.1, 1], i * 16);
    handle = graphics.gpu_scene.instantiate(
      {
        count: 4,
        geometryHandles: [],
        virtualGeometry: {
          productTableSlot: product.productTableSlot,
          productGeneration: product.productGeneration,
          assetCount: 1
        },
        geometryIndices: new Uint32Array(4).fill(product.assetReferenceBegin),
        materialHandles: new Uint32Array([0, 1, 2, 3]),
        currentTransforms: transforms,
        flags: new Uint32Array([1 | 2 | 8 | 16, 1 | 2 | 8 | 16, 1 | 2 | 8 | 16, 1 | 2 | 16]),
        boundsSpheres: new Float32Array(16).fill(1),
        boundsMin: Float32Array.from(Array.from({ length: 4 }, () => [-0.5, -0.5, 0]).flat()),
        boundsMax: Float32Array.from(Array.from({ length: 4 }, () => [0.5, 0.5, 0]).flat())
      },
      command
    );
    scene = await WorldRayScene.create(
      device,
      graphics.gpu_scene,
      handle,
      [product.residency],
      directory,
      command,
      material
    );
    scene.encode(command);
    const rays = 16384;
    const output = buffer(rays * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const stack = buffer(rays * 136 * 4, GPUBufferUsage.STORAGE);
    const read = buffer(output.size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const module = device.createShaderModule({
      code: `
@group(0) @binding(5) var<storage, read_write> output: array<vec4f>;
@group(0) @binding(7) var<storage, read> material_constants: array<f32>;
@group(0) @binding(8) var<storage, read> material_directory: array<vec4u>;
fn native_material_constant(base: u32, slot: u32) -> f32 { return material_constants[base + slot]; }
${material.source}
${worldRayInlineWgsl(true)}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= ${rays}u { return; }
  // Interior rectangle entirely inside every triangle.
  let p = vec2f(f32(id.x & 127u), f32(id.x >> 7u)) / 128.0 * 0.25 - vec2f(0.125);
  let ray = WorldRay(vec3f(p, 1.0), 0.0, vec3f(0.0, 0.0, -1.0), 2.0);
  let hit = worldRayClosest(ray, id.x, false);
  let tested = world_ray_triangles_tested;
  let shadow = worldRayClosest(ray, id.x, true);
  output[id.x] = vec4f(f32(hit.status), f32(hit.descriptor_page_material_flags.z),
    f32(shadow.status), f32(tested));
}`
    });
    const errors = (await module.getCompilationInfo()).messages.filter((value) => value.type === "error");
    if (errors.length) throw new Error(JSON.stringify(errors));
    const entries = Array.from({ length: 13 }, (_, binding) => ({
      binding,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: binding === 3 || binding === 5 ? "storage" : "read-only-storage" }
    }));
    const layouts = [
      device.createBindGroupLayout({ entries }),
      ...[1, 2, 3].map((index) =>
        device.createBindGroupLayout({ entries: index === 3 ? material.layoutEntries : [] })
      )
    ];
    const pipeline = await device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: layouts }),
      compute: { module, entryPoint: "main" }
    });
    const resources = [
      scene.arena,
      scene.top,
      scene.directory,
      stack,
      scene.instances,
      output,
      scene.coverage,
      constants,
      directory,
      ...scene.banks
    ];
    const group = device.createBindGroup({
      layout: layouts[0],
      entries: resources.map((value, binding) => ({ binding, resource: { buffer: value } }))
    });
    const pass = command.gpu_encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    for (let index = 1; index < 4; index++)
      pass.setBindGroup(
        index,
        device.createBindGroup({ layout: layouts[index], entries: index === 3 ? material.entries : [] })
      );
    pass.dispatchWorkgroups(rays / 64);
    pass.end();
    command.copyBufferToBuffer(output, 0, read, 0, output.size);
    command.finish();
    await command.gpuDone;
    await read.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(read.getMappedRange());
    const counts = [0, 0, 0, 0];
    let candidates = 0;
    for (let i = 0; i < rays; i++) {
      if (values[i * 4] !== 0 || values[i * 4 + 2] !== 0)
        throw new Error("Alpha rejection lost the opaque backing hit");
      counts[values[i * 4 + 1]]++;
      candidates += values[i * 4 + 3];
    }
    read.unmap();
    const rates = counts.map((value) => value / rays);
    if (Math.abs(rates[0] - 0.25) > 0.025 || rates[3] < 0.35 || rates[3] > 0.5)
      throw new Error(`Point-query layer distribution ${rates}`);
    return {
      rays,
      layerHitRates: rates,
      allClosestAndAnyHitSucceeded: true,
      candidatesPerRay: candidates / rays
    };
  } finally {
    if (command && !command.closed) command.abort(new Error("Foliage point-query oracle teardown"));
    if (scene) await scene.retire();
    for (const value of buffers) value.destroy();
    products.destroy();
    graphics.destroy();
  }
}
