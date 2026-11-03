import assert from "node:assert/strict";
import { GPUCommandContext } from "../../../.test-dist/framegraph/GPUCommandContext.js";
import { WorldRayScene } from "../../../.test-dist/render/rayquery/WorldRayScene.js";
import { worldRayInlineWgsl } from "../../../.test-dist/shaders/world_ray_inline.js";
import { triangleProductFixture } from "../../helpers/geometry-product-fixture.mjs";

// Real canonical-page fragmentation: several small scenes publish immutable
// BLAS ranges first; a complete scene then reuses ranges across their pages.
// No capacity override, fake packed buffer or production test switch.
export async function stressWorldRayPacked({ device, graphics, products, material }) {
  const scenes = [],
    handles = [],
    buffers = [],
    loaded = [];
  const make = (size, usage) => {
    const b = device.createBuffer({ size, usage });
    buffers.push(b);
    return b;
  };
  const directory = make(material.directory.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
  device.queue.writeBuffer(directory, 0, material.directory);
  const instantiate = (items, command) => {
    const transforms = new Float32Array(items.length * 16);
    items.forEach((_, i) => transforms.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, i * 2, 0, 0, 1], i * 16));
    const handle = graphics.gpu_scene.instantiate(
      {
        count: items.length,
        geometryHandles: [],
        virtualGeometry: {
          productTableSlot: items[0].productTableSlot,
          productGeneration: items[0].productGeneration,
          assetCount: items.length,
          productTableSlots: Uint32Array.from(items, (p) => p.productTableSlot),
          productGenerations: Uint32Array.from(items, (p) => p.productGeneration)
        },
        geometryIndices: Uint32Array.from(items, (p) => p.assetReferenceBegin),
        materialHandles: new Uint32Array(items.length),
        currentTransforms: transforms,
        flags: new Uint32Array(items.length).fill(1 | 2 | 16),
        boundsSpheres: new Float32Array(items.length * 4).fill(1),
        boundsMin: Float32Array.from(items.flatMap(() => [-0.5, -0.5, 0])),
        boundsMax: Float32Array.from(items.flatMap(() => [0.5, 0.5, 0]))
      },
      command
    );
    handles.push(handle);
    return handle;
  };
  try {
    for (let i = 0; i < 160; i++) {
      const { descriptor, page } = triangleProductFixture();
      descriptor.productId.fill(32);
      new DataView(descriptor.productId.buffer).setUint32(0, i + 1, true);
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", page)).slice(0, 16);
      descriptor.pageRecords.set(hash);
      const p = await products.load({
        descriptor,
        async readPage(pageId) {
          return {
            productId: descriptor.productId,
            revision: 0,
            pageId,
            bytes: page.slice().buffer,
            queryBytes: descriptor.queryPages[pageId].slice().buffer,
            decodedHash128: hash,
            decodedPageHash128: hash
          };
        },
        release() {}
      });
      loaded.push(p);
      const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      const handle = instantiate([p], command);
      const scene = await WorldRayScene.create(
        device,
        graphics.gpu_scene,
        handle,
        [p.residency],
        directory,
        command,
        material
      );
      scenes.push(scene);
      scene.encode(command);
      command.finish();
      await command.gpuDone;
    }
    const sourcePages = new Set(scenes.map((s) => s.arena));
    assert.ok(sourcePages.size > 1, "real canonical AS ranges span multiple allocations");
    let command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const handle = instantiate(loaded, command);
    const scene = await WorldRayScene.create(
      device,
      graphics.gpu_scene,
      handle,
      loaded.map((p) => p.residency),
      directory,
      command,
      material
    );
    scenes.push(scene);
    scene.encode(command);
    command.finish();
    await command.gpuDone;
    assert.equal(scene.arena.label, "WorldRay/complete packed tracing view");
    const stack = make(160 * 544, GPUBufferUsage.STORAGE);
    const output = make(160 * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const read = make(output.size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const code = `
fn native_material_constant(base: u32, slot: u32) -> f32 { return 0.0; }
${material.source}
${worldRayInlineWgsl(scene.plan, false, 32)}
@group(0) @binding(5) var<storage, read_write> output: array<vec4u>;
@compute @workgroup_size(32)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let ray = WorldRay(vec3f(f32(id.x % 160u) * 2.0, 0.0, 1.0), 0.0, vec3f(0.0, 0.0, -1.0), 10.0);
  let hit = worldRayClosest(ray, id.x, false);
  output[id.x] = vec4u(hit.status, bitcast<u32>(hit.distance), hit.instance_primitive_generation_front.x,
    hit.descriptor_page_material_flags.x);
}`;
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code }),
        entryPoint: "main"
      }
    });
    const resources = [
      [0, scene.arena],
      [1, scene.top],
      [2, scene.directory],
      [3, stack],
      [4, scene.instances],
      [5, output],
      [6, scene.coverage]
    ];
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: resources.map(([binding, buffer]) => ({ binding, resource: { buffer } }))
    });
    const encoder = device.createCommandEncoder(),
      pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(5);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, read, 0, read.size);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const u = new Uint32Array(read.getMappedRange()),
      f = new Float32Array(u.buffer);
    const descriptors = new Set();
    for (let lane = 0; lane < 160; lane++) {
      assert.equal(u[lane * 4], 0, `packed/lane${lane}/hit`);
      assert.equal(f[lane * 4 + 1], 1);
      assert.equal(u[lane * 4 + 2], lane % 160, `packed/lane${lane}/full instance identity`);
      descriptors.add(u[lane * 4 + 3]);
    }
    assert.equal(descriptors.size, 160);
    read.unmap();
    return { sourcePages: sourcePages.size, products: 160, rays: 160, packedBytes: scene.arena.size };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const scene of scenes.reverse()) await scene.retire();
    for (const b of buffers) b.destroy();
    // GPU instance handles belong to the enclosing GraphicsContext fixture.
  }
}
