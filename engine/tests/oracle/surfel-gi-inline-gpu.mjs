import assert from "node:assert/strict";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import { WorldRayScene } from "../../.test-dist/render/rayquery/WorldRayScene.js";
import { worldRayInlineWgsl } from "../../.test-dist/shaders/world_ray_inline.js";
import { planWorldRayMaterials } from "../../.test-dist/render/rayquery/WorldRayMaterial.js";
import { createNativeGiBindings } from "../../.test-dist/gpu/NativeGiMaterial.js";
import { validateWorldRayBindings } from "../../.test-dist/render/rayquery/WorldRayBindings.js";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { SURFEL_SAMPLING_WGSL } from "../../.test-dist/shaders/surfel_sampling.js";
import { SURFEL_MSME_WGSL } from "../../.test-dist/shaders/surfel_msme.js";
import { SURFEL_RADIAL_DEPTH_WGSL } from "../../.test-dist/shaders/surfel_radial_depth.js";
import { triangleProductFixture } from "../helpers/geometry-product-fixture.mjs";
import { SurfelGiPool } from "../../.test-dist/render/gi/surfel/SurfelGiPool.js";
import { SurfelGiGrid } from "../../.test-dist/render/gi/surfel/SurfelGiGrid.js";
import { SurfelGiIntegrator } from "../../.test-dist/render/gi/surfel/SurfelGiIntegrator.js";
import { surfelFindMissingWgsl } from "../../.test-dist/shaders/surfel_find_missing.js";
import { surfelResolveWgsl } from "../../.test-dist/shaders/surfel_resolve.js";
import { PhysicalEnvironmentRuntime } from "../../.test-dist/render/environment/PhysicalEnvironmentRuntime.js";
import { guidedSample } from "./reference/surfel-webgiya.mjs";
import { comparePinnedIntegrator } from "./reference/surfel-integrator-parity.mjs";
import { stressWorldRayStack } from "./reference/world-ray-stack-stress.mjs";
import { SurfelGiScreen } from "../../.test-dist/render/gi/surfel/SurfelGiScreen.js";
import { SurfelGiSpawn } from "../../.test-dist/render/gi/surfel/SurfelGiSpawn.js";
import { SurfelGiLifecycle } from "../../.test-dist/render/gi/surfel/SurfelGiLifecycle.js";
import { GPU_INSTANCE_RECORD_STRIDE } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {
  GPU_FRAME_INSTANCE_STRIDE,
  GPU_FRAME_INSTANCE_OFFSETS
} from "../../.test-dist/gpu/GpuFrameInstanceAbi.js";
import { geometryQueryCut } from "../../.test-dist/gpu/GeometryQueryCut.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { snapshotAppearanceTexture } from "../../.test-dist/material/AppearanceGraph.js";
import { encodeGpuTextureRef } from "../../.test-dist/gpu/GpuTextureRefAbi.js";
import { VT_ATLAS_SIZE, virtualTextureFeedbackLayout } from "../../.test-dist/gpu/VirtualTextureAbi.js";

export async function runSurfelGiInlineGpu(device) {
  const graphics = new GraphicsContext(device),
    products = new GeometryProductMultiRuntimeV1(device);
  const buffers = [],
    scenes = [],
    owned = [],
    textures = [];
  let command;
  const buffer = (label, size, usage) => {
    const b = device.createBuffer({ label, size, usage });
    buffers.push(b);
    return b;
  };
  try {
    const { descriptor, page } = triangleProductFixture();
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", page)).slice(0, 16);
    descriptor.pageRecords.set(hash);
    const product = await products.load({
      descriptor,
      async readPage(pageId) {
        return {
          productId: descriptor.productId,
          revision: descriptor.revision,
          pageId,
          bytes: page.slice().buffer,
          queryBytes: descriptor.queryPages[pageId].slice().buffer,
          decodedHash128: hash,
          decodedPageHash128: hash
        };
      },
      release() {}
    });
    const builder = new AppearanceGraphBuilder();
    builder.output("baseColor", builder.constant([0.25, 0.5, 0.75]));
    builder.output("metallic", builder.constant(0.2));
    const graph = compileAppearanceGraph(builder.build());
    const binding = createNativeGiBindings({
      graph,
      bindingSet: { id: 0, generation: 1, bankDescriptors: [], textureBanks: [] },
      textureRoutingRefs: new Map(),
      textureMipRanges: new Map(),
      texturePublications: new Map(),
      obtainSampler: (d) => graphics.samplers.obtain(d)
    });
    const material = planWorldRayMaterials([
      { materialSlot: 0, binding, constants: Float32Array.from(binding.program.constants) }
    ]);
    const directory = buffer(
      "WorldRay oracle/material directory",
      material.directory.byteLength,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    const constants = buffer(
      "WorldRay oracle/material constants",
      material.constants.byteLength,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    device.queue.writeBuffer(directory, 0, material.directory);
    device.queue.writeBuffer(constants, 0, material.constants);
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const count = 3,
      transforms = new Float32Array(count * 16);
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    for (let i = 0; i < count; i++) {
      transforms.set(identity, i * 16);
      transforms[i * 16 + 12] = i * 2;
    }
    transforms[16] = -2;
    transforms[16 + 5] = 3;
    transforms[16 + 10] = 0.5;
    const handle = graphics.gpu_scene.instantiate(
      {
        count,
        geometryHandles: [],
        virtualGeometry: {
          productTableSlot: product.productTableSlot,
          productGeneration: product.productGeneration,
          assetCount: 1
        },
        geometryIndices: new Uint32Array(count).fill(product.assetReferenceBegin),
        materialHandles: new Uint32Array(count),
        currentTransforms: transforms,
        flags: new Uint32Array(count).fill(1 | 2 | 16),
        boundsSpheres: new Float32Array(count * 4).fill(1),
        boundsMin: Float32Array.from(Array.from({ length: count }, () => [-0.5, -0.5, 0]).flat()),
        boundsMax: Float32Array.from(Array.from({ length: count }, () => [0.5, 0.5, 0]).flat())
      },
      command
    );
    const scene = await WorldRayScene.create(
      device,
      graphics.gpu_scene,
      handle,
      [product.residency],
      directory,
      command,
      material
    );
    scenes.push(scene);
    scene.encode(command);
    const rays = 64;
    const output = buffer(
      "WorldRay oracle/results",
      rays * 16 * 4,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    );
    const stack = buffer("WorldRay oracle/checked stack", rays * 136 * 4, GPUBufferUsage.STORAGE);
    const read = buffer(
      "WorldRay oracle/readback",
      output.size,
      GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    );
    const storage = (binding, writable = false) => ({
      binding,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: writable ? "storage" : "read-only-storage" }
    });
    const entries = [
      storage(0),
      storage(1),
      storage(2),
      storage(3, true),
      storage(4),
      storage(5, true),
      storage(6),
      storage(7),
      storage(8),
      ...[9, 10, 11, 12].map((x) => storage(x))
    ];
    const counts = validateWorldRayBindings(device.limits, [
      { entries },
      { entries: [] },
      { entries: [] },
      { entries: material.layoutEntries }
    ]);
    const code = `
@group(0) @binding(5) var<storage, read_write> output: array<vec4f>;
@group(0) @binding(7) var<storage, read> material_constants: array<f32>;
@group(0) @binding(8) var<storage, read> material_directory: array<vec4u>;
fn native_material_constant(base: u32, slot: u32) -> f32 { return material_constants[base + slot]; }
${material.source}
${worldRayInlineWgsl(scene.plan)}
${SURFEL_SAMPLING_WGSL}
${SURFEL_MSME_WGSL}
${SURFEL_RADIAL_DEPTH_WGSL}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= ${rays}u) { return; }
  let x = select(f32(id.x % 3u) * 2.0, 20.0, id.x >= 48u);
  let ray = WorldRay(vec3f(x, 0.0, 1.0), 0.0, vec3f(0.0, 0.0, -1.0), 10.0);
  let hit = worldRayClosest(ray, id.x, false);
  let at = id.x * 4u;
  output[at] = vec4f(hit.distance, hit.bary_u, hit.bary_v, f32(hit.status));
  var color = vec3f(0.0);
  if (hit.status == 0u) {
    let inputs = worldRayMaterialHit(ray, hit);
    color = world_ray_material(material_directory[hit.descriptor_page_material_flags.z], inputs);
  }
  output[at + 1u] = vec4f(color, f32(hit.instance_primitive_generation_front.x));
  // A second inline query in the same invocation, as used after a guided hit.
  let shadow = worldRayClosest(ray, id.x, true);
  output[at + 2u] = vec4f(f32(shadow.status), f32(world_ray_nodes_visited), f32(world_ray_triangles_tested), 0.0);
  var guiding: SurfelGuiding;
  var mass = 0.0;
  for (var sample = 0u; sample < 4u; sample++) {
    let direction = sampleGuidedDirection(&guiding, mass, 0.9, vec4f(0.2, 0.7, 0.4, 0.1));
    mass += slgUpdateFromSample(&guiding, direction.uv, dot(color, vec3f(0.2126, 0.7152, 0.0722)));
  }
  output[at + 3u] = vec4f(mass, slgGetTotalMass(&guiding), 0.0, 0.0);
}`;
    const module = device.createShaderModule({
      label: "WorldRay/C0 inline traversal + native GI + donor math",
      code
    });
    const info = await module.getCompilationInfo();
    assert.deepEqual(
      info.messages.filter((m) => m.type === "error").map((m) => m.message),
      []
    );
    const groups = [
      device.createBindGroupLayout({ entries }),
      device.createBindGroupLayout({ entries: [] }),
      device.createBindGroupLayout({ entries: [] }),
      device.createBindGroupLayout({ entries: material.layoutEntries })
    ];
    const pipeline = await device.createComputePipelineAsync({
      label: "WorldRay/C0 frozen inline",
      layout: device.createPipelineLayout({ bindGroupLayouts: groups }),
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
      layout: groups[0],
      entries: resources.map((buffer, binding) => ({ binding, resource: { buffer } }))
    });
    const encodeQuery = () => {
      const pass = command.gpu_encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      for (let i = 1; i < 4; i++)
        pass.setBindGroup(
          i,
          device.createBindGroup({ layout: groups[i], entries: i === 3 ? material.entries : [] })
        );
      pass.dispatchWorkgroups(1);
      pass.end();
      command.copyBufferToBuffer(output, 0, read, 0, output.size);
    };
    encodeQuery();
    command.finish();
    await command.gpuDone;
    await read.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(read.getMappedRange()).slice();
    read.unmap();
    for (let i = 0; i < rays; i++) {
      const at = i * 16;
      assert.equal(values[at + 3], i < 48 ? 0 : 1, "closest hit/miss");
      assert.equal(values[at + 8], i < 48 ? 0 : 1, "sun any hit/miss");
      if (i < 48) {
        assert.ok(Math.abs(values[at] - 1) < 1e-6);
        assert.equal(values[at + 7], i % 3, "complete instance identity including mirrored affine");
        [0.2, 0.4, 0.6].forEach((expected, c) => assert.ok(Math.abs(values[at + 4 + c] - expected) < 1e-6));
        assert.ok(
          values[at + 12] > 0 && Math.abs(values[at + 12] - values[at + 13]) < 1e-7,
          "online guiding update"
        );
      }
    }
    // An incomplete current query domain is unknown, never a physical sky miss.
    device.queue.writeBuffer(scene.coverage, 0, new Uint32Array([1]));
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    encodeQuery();
    command.finish();
    await command.gpuDone;
    await read.mapAsync(GPUMapMode.READ);
    const unknown = new Float32Array(read.getMappedRange());
    for (let i = 0; i < rays; i++) assert.equal(unknown[i * 16 + 3], 2);
    read.unmap();
    device.queue.writeBuffer(scene.coverage, 0, new Uint32Array([0]));
    const pool = new SurfelGiPool(device, 64);
    owned.push(pool);
    const grid = await SurfelGiGrid.create(pool, 8);
    owned.push(grid);
    for (const [name, source] of [
      ["find", surfelFindMissingWgsl(pool.layout, 8, true)],
      ["resolve", surfelResolveWgsl(pool.layout, 8, true)]
    ]) {
      const module = device.createShaderModule({
        label: `Surfel GI/${name} Visibility ABI compilation`,
        code: source
      });
      const info = await module.getCompilationInfo();
      assert.deepEqual(
        info.messages.filter((m) => m.type === "error").map((m) => m.message),
        [],
        name
      );
      await device.createComputePipelineAsync({
        layout: "auto",
        compute: { module, entryPoint: name === "find" ? "surfel_find_missing" : "surfel_resolve" }
      });
    }
    const environment = device.createTexture({
      label: "Surfel GI/constant unit environment",
      size: [1, 1],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    const noise = device.createTexture({
      label: "Surfel GI/donor blue noise",
      size: [1024, 1024],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    textures.push(environment, noise);
    device.queue.writeTexture(
      { texture: environment },
      new Uint8Array(4).fill(255),
      { bytesPerRow: 4 },
      [1, 1]
    );
    const noiseResponse = await fetch("/engine/src/render/assets/surfel-gi/blue-noise-rgba8.bin");
    assert.ok(noiseResponse.ok);
    const noiseBytes = await noiseResponse.arrayBuffer();
    device.queue.writeTexture({ texture: noise }, noiseBytes, { bytesPerRow: 4096 }, [1024, 1024]);
    const integrate = await SurfelGiIntegrator.create(
      pool,
      grid,
      scene,
      material,
      noise.createView(),
      environment.createView(),
      device.createSampler({ minFilter: "linear", magFilter: "linear" })
    );
    owned.push(integrate);
    const initial = new Uint32Array(pool.layout.words),
      initialFloat = new Float32Array(initial.buffer);
    initialFloat.set([0, 0, 2, 0, 0, 0, 1, 0], pool.layout.spatial);
    initialFloat.set([0, 0, 0, 1, 0, 0, 0, 1, 1, 1, 1, 1], pool.layout.moments[0]);
    device.queue.writeBuffer(pool.buffer, 0, initial);
    device.queue.writeBuffer(pool.control, 0, new Uint32Array([63, 1]));
    device.queue.writeBuffer(pool.indirect, 0, new Uint32Array([1, 1, 1, 0, 1, 1, 1, 0]));
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    integrate.encode(command, {
      camera: [0, 0, 0],
      sunDirection: [0, 0, 1],
      sunIrradiance: [1, 1, 1],
      environmentScale: 1,
      directScale: 1,
      indirectScale: 1,
      environmentLod: 0,
      frame: 1,
      previousParity: 0,
      parity: 1,
      baseSamples: 4
    });
    const numeric = buffer(
      "Surfel GI/one actual integrated surfel",
      48,
      GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    );
    command.copyBufferToBuffer(pool.buffer, pool.layout.moments[1] * 4, numeric, 0, 48);
    command.finish();
    await command.gpuDone;
    await numeric.mapAsync(GPUMapMode.READ);
    const integrated = Array.from(new Float32Array(numeric.getMappedRange()));
    numeric.unmap();
    [0, 1, 2].forEach((c) =>
      assert.ok(
        Math.abs(integrated[c] - 0.5) < 2e-6,
        `constant environment E/pi, priorCount1 mean0 yields0.5, channel${c}`
      )
    );
    assert.equal(integrated[3], 2, "one successful frame update, not 32 ray updates");
    // Nonfinite/negative persistent state recovers the complete next cohort,
    // while previous transport remains immutable for simultaneous readers.
    const corrupt = [NaN, Infinity, -1];
    for (const value of corrupt) {
      initialFloat[pool.layout.guiding] = value;
      device.queue.writeBuffer(pool.buffer, 0, initial);
      command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      integrate.encode(command, {
        camera: [0, 0, 0],
        sunDirection: [0, 0, 1],
        sunIrradiance: [1, 1, 1],
        environmentScale: 1,
        directScale: 1,
        indirectScale: 1,
        environmentLod: 0,
        frame: 1,
        previousParity: 0,
        parity: 1,
        baseSamples: 4
      });
      command.copyBufferToBuffer(pool.buffer, pool.layout.moments[1] * 4, numeric, 0, 48);
      command.finish();
      await command.gpuDone;
      await numeric.mapAsync(GPUMapMode.READ);
      assert.deepEqual(
        [...new Float32Array(numeric.getMappedRange())],
        [0, 0, 0, 1, 0, 0, 0, 1, 1, 1, 1, 1],
        `corrupt guiding ${value} resets complete state`
      );
      numeric.unmap();
    }
    initialFloat[pool.layout.guiding] = 0;
    // Bind and compile the complete physical-Sun variant, including the real
    // atmosphere uniform/LUT/sampler owners. Lighting numerics are tested below
    // with a frozen unit incident irradiance, independent of the atmosphere.
    const physical = new PhysicalEnvironmentRuntime(device);
    owned.push(physical);
    const physicalIntegrator = await SurfelGiIntegrator.create(
      pool,
      grid,
      scene,
      material,
      noise.createView(),
      environment.createView(),
      device.createSampler({ minFilter: "linear", magFilter: "linear" }),
      undefined,
      physical
    );
    owned.push(physicalIntegrator);
    const sampleNoise = (slot, serial, purpose) => {
      const sequence =
        (Math.imul((serial + purpose * 0x10000) >>> 0, 4099) + Math.imul(slot, 7919)) & 1048575;
      return Array.from(new Uint8Array(noiseBytes, sequence * 4, 4), (value) => value / 255);
    };
    let expectedHitCount = 0;
    const receiverZ = Math.fround(Math.fround(0.2) - Math.fround(0.24 * 0.01));
    for (let sample = 0; sample < 32; sample++) {
      const { direction } = guidedSample(Array(72).fill(0), 0, 0, sampleNoise(0, 64 + sample, 1));
      const [dx, dy, dz] = [direction[1], direction[0], -direction[2]];
      const distance = -receiverZ / dz,
        x = dx * distance,
        y = dy * distance;
      let hit = false;
      for (let instance = 0; instance < 3; instance++) {
        const objectX = (x - instance * 2) / (instance === 1 ? -2 : 1);
        const objectY = y / (instance === 1 ? 3 : 1);
        const v = objectY + 0.5,
          u = objectX + 0.5 - v * 0.5;
        hit ||= u >= 0 && v >= 0 && u + v <= 1;
      }
      if (hit) expectedHitCount++;
    }
    assert.ok(expectedHitCount > 0 && expectedHitCount < 32);
    const countersRead = buffer(
      "Surfel GI/cohort counters",
      24,
      GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    );
    const integrateCohort = async (integrator, coverage = 0) => {
      initial.fill(0);
      initialFloat.set([0, 0, 0.2, 0, 0, 0, -1, 0], pool.layout.spatial);
      initialFloat.set([0, 0, 0, 1, 0, 0, 0, 1, 1, 1, 1, 1], pool.layout.moments[0]);
      device.queue.writeBuffer(pool.buffer, 0, initial);
      device.queue.writeBuffer(pool.control, 0, new Uint32Array([63, 1]));
      device.queue.writeBuffer(scene.coverage, 0, new Uint32Array([coverage]));
      command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
      integrator.encode(command, {
        camera: [0, 0, 0],
        sunDirection: [0, 0, 1],
        sunIrradiance: [1, 1, 1],
        environmentScale: 1,
        directScale: 1,
        indirectScale: 0,
        environmentLod: 0,
        frame: 1,
        previousParity: 0,
        parity: 1,
        baseSamples: 4
      });
      command.copyBufferToBuffer(pool.buffer, pool.layout.moments[1] * 4, numeric, 0, 48);
      command.copyBufferToBuffer(pool.control, 80, countersRead, 0, 24);
      command.finish();
      await command.gpuDone;
      await numeric.mapAsync(GPUMapMode.READ);
      const moments = Array.from(new Float32Array(numeric.getMappedRange()));
      numeric.unmap();
      await countersRead.mapAsync(GPUMapMode.READ);
      const counters = Array.from(new Uint32Array(countersRead.getMappedRange()));
      countersRead.unmap();
      return { moments, counters };
    };
    const hitCohort = await integrateCohort(integrate);
    assert.equal(hitCohort.counters[0], 32);
    assert.equal(
      hitCohort.counters[3],
      expectedHitCount,
      "actual frozen rays match independent triangle intersections"
    );
    assert.equal(hitCohort.counters[2], expectedHitCount, "only illuminated hits issue Sun rays");
    for (let c = 0; c < 3; c++) {
      const expected = (32 - expectedHitCount + (expectedHitCount * [0.2, 0.4, 0.6][c]) / Math.PI) / 64;
      assert.ok(
        Math.abs(hitCohort.moments[c] - expected) < 2e-6,
        `hit albedo / pi + physical sky transport, channel${c}`
      );
    }
    const rejected = await integrateCohort(integrate, 1);
    assert.equal(rejected.counters[5], 1, "unknown coverage rejects whole cohort");
    assert.deepEqual(
      rejected.moments,
      Array.from(initialFloat.slice(pool.layout.moments[0], pool.layout.moments[0] + 12)),
      "failed cohort retains all previous MSME state"
    );
    device.queue.writeBuffer(scene.coverage, 0, new Uint32Array([0]));
    const maskedBuilder = new AppearanceGraphBuilder();
    maskedBuilder.output("baseColor", maskedBuilder.constant([0.25, 0.5, 0.75]));
    maskedBuilder.output("metallic", maskedBuilder.constant(0.2));
    maskedBuilder.output("alpha", maskedBuilder.constant(0.25));
    const maskBinding = createNativeGiBindings(
      {
        graph: compileAppearanceGraph(maskedBuilder.build()),
        bindingSet: { id: 0, generation: 1, bankDescriptors: [], textureBanks: [] },
        textureRoutingRefs: new Map(),
        textureMipRanges: new Map(),
        texturePublications: new Map(),
        obtainSampler: (d) => graphics.samplers.obtain(d)
      },
      true
    );
    const maskedMaterial = planWorldRayMaterials([
      {
        materialSlot: 0,
        binding: maskBinding,
        constants: Float32Array.from(maskBinding.program.constants),
        alphaCutoff: 0.5
      }
    ]);
    const maskDirectory = buffer(
      "WorldRay oracle/MASK directory",
      maskedMaterial.directory.byteLength,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    device.queue.writeBuffer(maskDirectory, 0, maskedMaterial.directory);
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const maskScene = await WorldRayScene.create(
      device,
      graphics.gpu_scene,
      handle,
      [product.residency],
      maskDirectory,
      command,
      maskedMaterial
    );
    scenes.push(maskScene);
    maskScene.encode(command);
    command.finish();
    await command.gpuDone;
    const maskIntegrator = await SurfelGiIntegrator.create(
      pool,
      grid,
      maskScene,
      maskedMaterial,
      noise.createView(),
      environment.createView(),
      device.createSampler({ minFilter: "linear", magFilter: "linear" })
    );
    owned.push(maskIntegrator);
    const maskedCohort = await integrateCohort(maskIntegrator);
    assert.equal(
      maskedCohort.counters[3],
      0,
      "alpha-tested rejection continues traversal rather than opaque hit"
    );
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(maskedCohort.moments[c] - 0.5) < 2e-6);
    const materialTexture = new Texture();
    const materialAtlas = device.createTexture({
      size: [2, 2, 2],
      format: "rgba8unorm",
      mipLevelCount: 2,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    textures.push(materialAtlas);
    const texels = new Uint8Array(16);
    for (let texel = 0; texel < 4; texel++) texels.set([51, 102, 153, 255], texel * 4);
    device.queue.writeTexture(
      { texture: materialAtlas, origin: [0, 0, 1] },
      texels,
      { bytesPerRow: 8 },
      [2, 2]
    );
    device.queue.writeTexture(
      { texture: materialAtlas, origin: [0, 0, 1], mipLevel: 1 },
      new Uint8Array([255, 0, 0, 255]),
      { bytesPerRow: 4 },
      [1, 1]
    );
    const textureGraphBuilder = new AppearanceGraphBuilder();
    const sample = textureGraphBuilder.texture(
      snapshotAppearanceTexture(materialTexture, "linear-rgb"),
      textureGraphBuilder.input("uv0", 2, "surface", undefined, "uv0")
    );
    textureGraphBuilder.output("baseColor", textureGraphBuilder.swizzle(sample, [0, 1, 2]));
    const textureGraph = compileAppearanceGraph(textureGraphBuilder.build());
    const materialView = materialAtlas.createView({ dimension: "2d-array" });
    const textureBinding = createNativeGiBindings({
      graph: textureGraph,
      bindingSet: {
        id: 0,
        generation: 1,
        bankDescriptors: [{ bindingSlot: 0, formatClass: "rgba8unorm", sizeClass: 2, segment: 0 }],
        textureBanks: [materialView]
      },
      textureRoutingRefs: new Map([[materialTexture, encodeGpuTextureRef(0, 1)]]),
      textureMipRanges: new Map([[materialTexture, [0, 1]]]),
      texturePublications: new Map(),
      obtainSampler: (d) => graphics.samplers.obtain(d)
    });
    const texturePlan = planWorldRayMaterials([
      {
        materialSlot: 0,
        binding: textureBinding,
        constants: Float32Array.from(textureBinding.program.constants)
      }
    ]);
    const texturedDirectory = buffer(
      "WorldRay/textured material directory",
      texturePlan.directory.byteLength,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    device.queue.writeBuffer(texturedDirectory, 0, texturePlan.directory);
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const textureScene = await WorldRayScene.create(
      device,
      graphics.gpu_scene,
      handle,
      [product.residency],
      texturedDirectory,
      command,
      texturePlan
    );
    scenes.push(textureScene);
    textureScene.encode(command);
    command.finish();
    await command.gpuDone;
    const textureIntegrator = await SurfelGiIntegrator.create(
      pool,
      grid,
      textureScene,
      texturePlan,
      noise.createView(),
      environment.createView(),
      device.createSampler({ minFilter: "linear", magFilter: "linear" })
    );
    owned.push(textureIntegrator);
    const texturedCohort = await integrateCohort(textureIntegrator);
    for (let c = 0; c < 3; c++)
      assert.ok(
        Math.abs(texturedCohort.moments[c] - hitCohort.moments[c]) < 2e-6,
        "real texture hit uses donor level zero, not red mip1"
      );
    const vtAtlas = device.createTexture({
      size: [VT_ATLAS_SIZE, VT_ATLAS_SIZE, 1],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    const vtTable = device.createTexture({
      size: [1024, 1, 1],
      format: "rg32uint",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    textures.push(vtAtlas, vtTable);
    device.queue.writeTexture({ texture: vtTable }, new Uint32Array([0, 1]), { bytesPerRow: 8 }, [1, 1]);
    const tile = new Uint8Array(144 * 144 * 4);
    for (let texel = 0; texel < 144 * 144; texel++) tile.set([51, 102, 153, 255], texel * 4);
    device.queue.writeTexture({ texture: vtAtlas }, tile, { bytesPerRow: 144 * 4 }, [144, 144]);
    const virtualBinding = createNativeGiBindings({
      graph: textureGraph,
      bindingSet: { id: 0, generation: 1, bankDescriptors: [], textureBanks: [] },
      textureRoutingRefs: new Map(),
      textureMipRanges: new Map(),
      texturePublications: new Map([
        [
          materialTexture,
          {
            slot: 0,
            generation: 1,
            revision: 1,
            virtual: {
              table: vtTable,
              tableView: vtTable.createView({ dimension: "2d-array" }),
              atlas: vtAtlas,
              atlasView: vtAtlas.createView({ dimension: "2d-array" }),
              tailFirst: 0,
              mips: [{ width: 2, height: 2, gridWidth: 1, base: 0, origin: [0, 0] }]
            }
          }
        ]
      ]),
      obtainSampler: (d) => graphics.samplers.obtain(d)
    });
    const vtPlan = planWorldRayMaterials([
      {
        materialSlot: 0,
        binding: virtualBinding,
        constants: Float32Array.from(virtualBinding.program.constants)
      }
    ]);
    assert.equal(vtPlan.virtualTextures, true);
    const vtDirectory = buffer(
      "WorldRay/VT material directory",
      vtPlan.directory.byteLength,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    device.queue.writeBuffer(vtDirectory, 0, vtPlan.directory);
    const feedbackLayout = virtualTextureFeedbackLayout(1, 1);
    const feedback = buffer(
      "WorldRay/actual VT feedback",
      feedbackLayout.bytes,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    const feedbackWords = new Uint32Array(feedbackLayout.bytes / 4);
    feedbackWords.set([
      1,
      1,
      0,
      1,
      0,
      0,
      feedbackLayout.wanted,
      feedbackLayout.used,
      feedbackLayout.union,
      feedbackLayout.queue
    ]);
    device.queue.writeBuffer(feedback, 0, feedbackWords);
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const vtScene = await WorldRayScene.create(
      device,
      graphics.gpu_scene,
      handle,
      [product.residency],
      vtDirectory,
      command,
      vtPlan
    );
    scenes.push(vtScene);
    vtScene.encode(command);
    command.finish();
    await command.gpuDone;
    const vtIntegrator = await SurfelGiIntegrator.create(
      pool,
      grid,
      vtScene,
      vtPlan,
      noise.createView(),
      environment.createView(),
      device.createSampler({ minFilter: "linear", magFilter: "linear" }),
      feedback
    );
    owned.push(vtIntegrator);
    const virtualCohort = await integrateCohort(vtIntegrator);
    for (let c = 0; c < 3; c++)
      assert.ok(
        Math.abs(virtualCohort.moments[c] - hitCohort.moments[c]) < 2e-6,
        "real VT hit numeric projection"
      );
    const feedbackRead = buffer(
      "WorldRay/VT demand readback",
      feedback.size,
      GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    );
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    command.copyBufferToBuffer(feedback, 0, feedbackRead, 0, feedback.size);
    command.finish();
    await command.gpuDone;
    await feedbackRead.mapAsync(GPUMapMode.READ);
    const actualFeedback = new Uint32Array(feedbackRead.getMappedRange());
    assert.equal(actualFeedback[feedbackLayout.wanted], 1, "GI-only fine demand is retained");
    assert.equal(actualFeedback[feedbackLayout.used], 1, "GI hit marks actual resident page used");
    feedbackRead.unmap();
    // A second invocation updates the source surfel simultaneously. Bounce
    // transport must read its previous [2,3,4], never its new sky-integrated D.
    const transportCamera = [0, 0, 100];
    const transportOriginZ = Math.fround(Math.fround(0.2) - Math.fround(0.01));
    let bounceHits = 0;
    for (let sample = 0; sample < 32; sample++) {
      const { direction } = guidedSample(Array(72).fill(0), 0, 0, sampleNoise(0, 64 + sample, 1));
      const distance = transportOriginZ / direction[2];
      const x = direction[1] * distance,
        y = direction[0] * distance;
      const v = y + 0.5,
        u = x + 0.5 - v * 0.5;
      // Other two instances are outside this source's support. All sampled
      // hits in this frozen sequence lie on the first instance.
      if (u >= 0 && v >= 0 && u + v <= 1) bounceHits++;
    }
    initial.fill(0);
    initialFloat.set([0, 0, 0.2, 0, 0, 0, -1, 0], pool.layout.spatial);
    initialFloat.set([0, 0, 0, 0, 0, 0, 1, 0], pool.layout.spatial + 8);
    initialFloat.set([0, 0, 0, 1, 0, 0, 0, 1, 1, 1, 1, 1], pool.layout.moments[0]);
    initialFloat.set([2, 3, 4, 40, 2, 3, 4, 1, 1, 1, 1, 0], pool.layout.moments[0] + 12);
    initial.set([0, 1], pool.layout.active[1]);
    device.queue.writeBuffer(pool.buffer, 0, initial);
    device.queue.writeBuffer(pool.control, 0, new Uint32Array([62, 2]));
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    grid.encode(command, transportCamera, 1);
    integrate.encode(command, {
      camera: transportCamera,
      sunDirection: [0, 0, 1],
      sunIrradiance: [0, 0, 0],
      environmentScale: 0,
      directScale: 0,
      indirectScale: 1,
      environmentLod: 0,
      frame: 1,
      previousParity: 0,
      parity: 1,
      baseSamples: 4
    });
    command.copyBufferToBuffer(pool.buffer, pool.layout.moments[1] * 4, numeric, 0, 48);
    command.finish();
    await command.gpuDone;
    await numeric.mapAsync(GPUMapMode.READ);
    const multiBounce = Array.from(new Float32Array(numeric.getMappedRange()));
    numeric.unmap();
    for (let c = 0; c < 3; c++) {
      const expected = (bounceHits / 64) * [2, 3, 4][c] * [0.2, 0.4, 0.6][c];
      assert.ok(Math.abs(multiBounce[c] - expected) < 2e-6, `previous-only multi-bounce channel${c}`);
    }
    const missingCut = geometryQueryCut(product.descriptor, [
      { active: false, domain: null, maximumError: 0 }
    ]);
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const coldScene = await WorldRayScene.create(
      device,
      graphics.gpu_scene,
      handle,
      [product.residency],
      directory,
      command,
      material,
      [missingCut]
    );
    scenes.push(coldScene);
    coldScene.encode(command);
    command.finish();
    await command.gpuDone;
    const coldIntegrator = await SurfelGiIntegrator.create(
      pool,
      grid,
      coldScene,
      material,
      noise.createView(),
      environment.createView(),
      device.createSampler({ minFilter: "linear", magFilter: "linear" })
    );
    owned.push(coldIntegrator);
    const coldCohort = await integrateCohort(coldIntegrator);
    assert.equal(
      coldCohort.counters[5],
      1,
      "cold exact-cut IO is a complete unknown certificate, never an environment miss"
    );
    const spawnPool = new SurfelGiPool(device, 64);
    owned.push(spawnPool);
    const spawnGrid = await SurfelGiGrid.create(spawnPool, 8);
    owned.push(spawnGrid);
    const spawn = await SurfelGiSpawn.create(spawnPool, spawnGrid.buffer, 8);
    owned.push(spawn);
    const screen = await SurfelGiScreen.create(spawnPool, spawnGrid, 17, 9, true);
    owned.push(screen);
    const source = graphics.gpu_scene.queryBindings();
    const lifecycle = await SurfelGiLifecycle.create(device, source.highWaterCount);
    owned.push(lifecycle);
    const materialPublication = buffer(
      "Surfel GI/lifecycle material header",
      48,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    const header = new Uint32Array(12);
    header.set([4, 1]);
    header[9] = 1;
    device.queue.writeBuffer(materialPublication, 0, header);
    const generation = 7;
    const physicalSlot = graphics.gpu_scene.domain(handle).physicalSlots[0];
    const work = buffer(
      "Surfel GI/actual winner Work ABI",
      56,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    );
    device.queue.writeBuffer(
      work,
      0,
      new Uint32Array([
        1,
        1,
        0,
        1,
        0,
        generation,
        0,
        0,
        physicalSlot,
        product.assetReferenceBegin,
        0,
        0,
        0,
        3
      ])
    );
    const frameInstances = buffer(
      "Surfel GI/actual frame instance ABI",
      (physicalSlot + 1) * GPU_FRAME_INSTANCE_STRIDE,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    const frameWords = new Float32Array((GPU_FRAME_INSTANCE_STRIDE - GPU_INSTANCE_RECORD_STRIDE) / 4);
    frameWords.set(identity);
    frameWords.set([1, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0], 16);
    new Uint32Array(frameWords.buffer)[
      (GPU_FRAME_INSTANCE_OFFSETS.generation - GPU_INSTANCE_RECORD_STRIDE) / 4
    ] = generation;
    device.queue.writeBuffer(
      frameInstances,
      physicalSlot * GPU_FRAME_INSTANCE_STRIDE + GPU_INSTANCE_RECORD_STRIDE,
      frameWords
    );
    const visibility = device.createTexture({
      size: [17, 9],
      format: "r32uint",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    });
    textures.push(visibility);
    const keys = new Uint32Array(17 * 9).fill(0xffffffff),
      expectedTiles = new Set();
    for (let y = 0; y < 9; y++)
      for (let x = 0; x < 17; x++) {
        const px = ((x + 0.5) / 17) * 2 - 1,
          py = 1 - ((y + 0.5) / 9) * 2;
        const v = py + 0.5,
          u = px + 0.5 - 0.5 * v;
        if (u >= 0 && v >= 0 && u + v <= 1) {
          keys[y * 17 + x] = 0;
          expectedTiles.add(Math.floor(y / 8) * 3 + Math.floor(x / 8));
        }
      }
    device.queue.writeTexture({ texture: visibility }, keys, { bytesPerRow: 17 * 4 }, [17, 9]);
    const scratch = buffer("Surfel GI/unused ordinary geometry", 256, GPUBufferUsage.STORAGE);
    const geom = {
      meshletWork: work,
      arena: scratch,
      vertexPayload: scratch,
      instances: frameInstances,
      source: [0, 0, 0, 0],
      sourcePayload: [0, 0, 0, 0],
      productHeap: products.bindings().metadata,
      productBanks: products.bindings().banks.slice(0, 4)
    };
    const viewMatrix = [...identity];
    viewMatrix[14] = -2;
    const screenFrame = {
      geometry: geom,
      visibility: visibility.createView(),
      lifecycle: lifecycle.buffer,
      instanceCapacity: lifecycle.capacity,
      camera: [0, 0, 2],
      viewMatrix,
      inverseViewProjection: identity,
      previousOrigin: [0.001, 0.001, 0.001],
      frame: 1,
      previousParity: 0,
      parity: 1
    };
    const spawnRead = buffer(
      "Surfel GI/spawn control readback",
      256,
      GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    );
    const encodeSpawn = () => {
      command.copyBufferToBuffer(
        source.instances,
        physicalSlot * GPU_INSTANCE_RECORD_STRIDE,
        frameInstances,
        physicalSlot * GPU_FRAME_INSTANCE_STRIDE,
        GPU_INSTANCE_RECORD_STRIDE
      );
      lifecycle.encode(command, source, materialPublication);
      spawn.prepare(
        command,
        screen.candidates,
        lifecycle.buffer,
        [0, 0, 2],
        screenFrame.previousOrigin,
        1,
        0,
        1,
        screen.tiles,
        lifecycle.capacity
      );
      screen.find(command, screenFrame);
      spawn.allocate(command, screen.candidates, lifecycle.buffer, screen.tiles);
      spawnGrid.encode(command, [0, 0, 2], 1);
      screen.resolve(command, screenFrame);
      command.copyBufferToBuffer(spawnPool.control, 0, spawnRead, 0, 256);
    };
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    encodeSpawn();
    command.abort(new Error("intentional abort before first pool publication"));
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    encodeSpawn();
    command.finish();
    await command.gpuDone;
    await spawnRead.mapAsync(GPUMapMode.READ);
    const spawnCounters = Array.from(new Uint32Array(spawnRead.getMappedRange()));
    spawnRead.unmap();
    assert.ok(expectedTiles.size > 0);
    assert.equal(
      spawnCounters[1],
      expectedTiles.size,
      "odd extent Visibility -> reconstruct -> tile winners -> allocation, legal set index zero"
    );
    assert.equal(spawnCounters[8], 0, "no lifecycle/grid/resolve faults");
    const pinnedIntegrator = await comparePinnedIntegrator({
      device,
      graphics,
      scene,
      material,
      pool,
      grid,
      integrate,
      noise
    });
    const stackStress = await stressWorldRayStack(device, scene, material);
    return {
      stackStress,
      pinnedIntegrator,
      rays,
      hitRays: 48,
      missRays: 16,
      unknownRays: 64,
      inlineQueriesPerInvocation: 2,
      counts,
      shaderBytes: code.length,
      visibilityFindResolveCompiled: true,
      actualIntegratedSurfel: integrated,
      corruptStateRecovery: true,
      physicalBindingsCompiled: true,
      frozenHitCohort: hitCohort,
      unknownCohort: rejected,
      maskedCohort,
      coldCutUnknown: coldCohort.counters[5],
      actualVisibilitySpawn: {
        width: 17,
        height: 9,
        expectedTiles: expectedTiles.size,
        allocated: spawnCounters[1],
        abortRetry: true
      },
      texturedCohort,
      virtualCohort,
      multiBounce,
      adapterMaxStorageBytes: (await navigator.gpu.requestAdapter()).limits.maxStorageBufferBindingSize
    };
  } finally {
    if (command && !command.closed) command.abort(new Error("WorldRay C0 oracle teardown"));
    for (const owner of owned.reverse()) owner.destroy();
    for (const texture of textures) texture.destroy();
    for (const scene of scenes) await scene.retire();
    for (const b of buffers) b.destroy();
    products.destroy();
    graphics.destroy();
  }
}
