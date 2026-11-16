import assert from "node:assert/strict";
import { bppGiApertureFixture } from "../helpers/bpp-gi-aperture-fixture.mjs";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GeometryProductMultiRuntimeV1 } from "../../.test-dist/gpu/GeometryProductMultiRuntime.js";
import {
  createDefaultWebGeometryCookerModule,
  encodeWebCanonicalGeometryV1,
  encodeWebGeometryCookRecipeV1,
} from "../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import { cookWasmGeometryProductRevisionV1 } from "../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";
import { geometryQueryIndex } from "../../.test-dist/assets/geometry-product/GeometryQueryProduct.js";
import { geometryQueryCut } from "../../.test-dist/gpu/GeometryQueryCut.js";
import { AppearanceGraphBuilder } from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { createNativeGiBindings } from "../../.test-dist/gpu/NativeGiMaterial.js";
import { planWorldRayMaterials } from "../../.test-dist/render/rayquery/WorldRayMaterial.js";
import { WorldRayScene } from "../../.test-dist/render/rayquery/WorldRayScene.js";
import { worldRayInlineWgsl } from "../../.test-dist/shaders/world_ray_inline.js";

export async function runBppGiQueryGpu(device) {
  const graphics = new GraphicsContext(device),
    products = new GeometryProductMultiRuntimeV1(device);
  const buffers = [],
    scenes = [];
  let releaseExact;
  let command;
  const make = (size, usage, data) => {
    const b = device.createBuffer({ size, usage });
    buffers.push(b);
    if (data) device.queue.writeBuffer(b, 0, data);
    return b;
  };
  try {
    const module = await createDefaultWebGeometryCookerModule();
    const revision = await cookWasmGeometryProductRevisionV1(
      module,
      encodeWebCanonicalGeometryV1([bppGiApertureFixture()]),
      encodeWebGeometryCookRecipeV1(),
      {
        producerId: "bpp-query-candidate",
        producerVersion: "1",
        revision: 0,
        sourceIdentityKind: "content-sha256",
        sourceIdentityHash: new Uint8Array(32),
        maxDecodedProductBytes: 64 * 1024 ** 2,
      },
    );
    const product = await products.load({
      descriptor: revision.product,
      readPage: (page) => revision.readPage(page),
      release: () => revision.release(),
    });
    releaseExact = await product.residency.retainAssets([0], undefined, true);
    const builder = new AppearanceGraphBuilder();
    builder.output("baseColor", builder.constant([0.2, 0.4, 0.6]));
    const binding = createNativeGiBindings({
      graph: compileAppearanceGraph(builder.build()),
      bindingSet: { id: 0, generation: 1, bankDescriptors: [], textureBanks: [] },
      textureRoutingRefs: new Map(),
      textureMipRanges: new Map(),
      texturePublications: new Map(),
      obtainSampler: (d) => graphics.samplers.obtain(d),
    });
    const material = planWorldRayMaterials([
      { materialSlot: 0, binding, constants: Float32Array.from(binding.program.constants) },
    ]);
    const directory = make(
      material.directory.byteLength,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      material.directory,
    );
    const exact = geometryQueryCut(product.descriptor),
      index = geometryQueryIndex(product.descriptor);
    const clusters = [],
      pages = new Set();
    let primitives = 0;
    for (const root of index.roots) {
      const at = index.groups + root * 64;
      const begin = index.view.getUint32(at + 8, true),
        count = index.view.getUint32(at + 12, true);
      pages.add(index.view.getUint32(at, true));
      for (let cluster = begin; cluster < begin + count; cluster++) {
        clusters.push(cluster);
        primitives += index.view.getUint32(index.clusters + cluster * 8 + 4, true) & 65535;
      }
    }
    // Explicit research cut passed only to this oracle's WorldRayScene. Production
    // Exact selector is unchanged; this is not a qualified LightingSceneQuery.
    const coarse = {
      descriptor: product.descriptor,
      assets: exact.assets,
      clusters: clusters.sort((a, b) => a - b),
      pages: [...pages],
      primitiveCount: primitives,
    };
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const handle = graphics.gpu_scene.instantiate(
      {
        count: 1,
        geometryHandles: [],
        virtualGeometry: {
          productTableSlot: product.productTableSlot,
          productGeneration: product.productGeneration,
          assetCount: 1,
        },
        geometryIndices: new Uint32Array([product.assetReferenceBegin]),
        materialHandles: new Uint32Array(1),
        currentTransforms: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        flags: new Uint32Array([19]),
        boundsSpheres: new Float32Array([0, 0, 0, 2]),
        boundsMin: new Float32Array([-1, -1, 0]),
        boundsMax: new Float32Array([1, 1, 0.02]),
      },
      command,
    );
    for (const cut of [
      exact,
      coarse,
      geometryQueryCut(product.descriptor, [{ active: false, domain: null, maximumError: 0 }]),
    ]) {
      const scene = await WorldRayScene.create(
        device,
        graphics.gpu_scene,
        handle,
        [product.residency],
        directory,
        command,
        material,
        [cut],
      );
      scenes.push(scene);
      scene.encode(command);
    }
    command.finish();
    await command.gpuDone;
    const rayCount = 8192,
      stack = make(rayCount * 544, GPUBufferUsage.STORAGE);
    const output = make(rayCount * 32, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const read = make(output.size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const shader = `
fn native_material_constant(base:u32,slot:u32)->f32 {return 0.0;}
${material.source}
${worldRayInlineWgsl(false, 32)}
@group(0) @binding(5) var<storage,read_write> output:array<vec4u>;
@compute @workgroup_size(32)
fn main(@builtin(global_invocation_id) id:vec3u) {
  let pixel=id.x%1024u;
  let profile=id.x/1024u;
  let slope=array<f32,4>(0.0,0.75,-0.75,8.0)[profile%4u];
  let reverse=profile>=4u;
  let x=f32(pixel%32u)/31.0*2.1-1.05;
  let y=f32(pixel/32u)/31.0*2.1-1.05;
  let center_t=select(0.99,1.01,reverse);
  let ray=WorldRay(vec3f(x-slope*center_t,y-slope*0.37*center_t,select(1.0,-1.0,reverse)),0.0,
    vec3f(slope,slope*0.37,select(-1.0,1.0,reverse)),4.0);
  let closest=worldRayClosest(ray,id.x,false);
  output[id.x*2u]=vec4u(closest.status,bitcast<u32>(closest.distance),world_ray_nodes_visited,world_ray_triangles_tested);
  let any_hit=worldRayClosest(ray,id.x,true);
  output[id.x*2u+1u]=vec4u(any_hit.status,bitcast<u32>(any_hit.distance),world_ray_nodes_visited,world_ray_triangles_tested);
}`;
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ code: shader }), entryPoint: "main" },
    });
    const results = [],
      groups = [];
    for (const scene of scenes) {
      const entries = [
        [0, scene.arena],
        [1, scene.top],
        [2, scene.directory],
        [3, stack],
        [4, scene.instances],
        [5, output],
        [6, scene.coverage],
      ];
      const group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: entries.map(([binding, buffer]) => ({ binding, resource: { buffer } })),
      });
      groups.push(group);
      const encoder = device.createCommandEncoder(),
        pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(rayCount / 32);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, read, 0, output.size);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      results.push(new Uint32Array(read.getMappedRange()).slice());
      read.unmap();
    }
    for (let ray = 0; ray < rayCount; ray++)
      for (const query of [0, 1])
        assert.equal(
          results[2][ray * 8 + query * 4],
          2,
          "cold coverage is Unknown for closest and any, never sky Miss",
        );
    let hits = 0,
      misses = 0,
      maxDistanceError = 0;
    const distances = results.slice(0, 2).map((words) => new Float32Array(words.buffer));
    const analyticDistance = (ray) => {
      const profile = Math.floor(ray / 1024),
        pixel = ray % 1024,
        reverse = profile >= 4;
      const slope = [0, 0.75, -0.75, 8][profile % 4];
      const centerT = reverse ? 1.01 : 0.99;
      const x = ((pixel % 32) / 31) * 2.1 - 1.05 - slope * centerT;
      const y = (Math.floor(pixel / 32) / 31) * 2.1 - 1.05 - slope * 0.37 * centerT;
      let expected = Infinity;
      for (const z of [0, Math.fround(0.02)]) {
        const t = reverse ? z + 1 : 1 - z;
        const px = x + t * slope,
          py = y + t * slope * 0.37;
        const aperture = px > -1 / 6 && px < 1 / 6 && py > -1 / 3 && py < 1 / 3;
        if (Math.abs(px) <= 1 && Math.abs(py) <= 1 && !aperture) {
          expected = Math.min(expected, t);
        }
      }
      return expected;
    };
    for (let ray = 0; ray < rayCount; ray++)
      for (const query of [0, 1]) {
        const at = ray * 8 + query * 4;
        const expected = analyticDistance(ray);
        assert.ok(results[0][at] === 0 || results[0][at] === 1, "exact classified hit/miss");
        assert.equal(results[1][at], results[0][at], `root status ray${ray} query${query}`);
        assert.equal(results[0][at], Number(!Number.isFinite(expected)), "independent aperture status");
        if (query === 0) {
          if (results[0][at] === 0) {
            hits++;
            assert.ok(Number.isFinite(expected), "independent analytic hit");
            for (const values of distances) {
              const error = Math.abs(values[at + 1] - expected);
              maxDistanceError = Math.max(maxDistanceError, error);
              // Conservative f32 operation allowance for this fixed planar
              // fixture. Compare both implementations to analytic truth;
              // bitwise equality across different triangles is not required.
              assert.ok(error <= 32 * 2 ** -23 * Math.max(1, expected), "analytic plane distance f32 bound");
            }
          } else misses++;
        }
      }
    const work = results.slice(0, 2).map((words) => {
      let nodes = 0,
        triangles = 0;
      for (let ray = 0; ray < rayCount; ray++)
        for (const query of [0, 1]) {
          nodes += words[ray * 8 + query * 4 + 2];
          triangles += words[ray * 8 + query * 4 + 3];
        }
      return { nodes, triangles };
    });
    // MASK keeps its real hit evaluator. Constant alpha is deliberately below
    // cutoff: closest and secondary-Sun any-hit must continue through both walls.
    const maskBuilder = new AppearanceGraphBuilder();
    maskBuilder.output("baseColor", maskBuilder.constant([0.2, 0.4, 0.6]));
    maskBuilder.output("alpha", maskBuilder.constant(0.25));
    const maskBinding = createNativeGiBindings(
      {
        graph: compileAppearanceGraph(maskBuilder.build()),
        bindingSet: { id: 0, generation: 1, bankDescriptors: [], textureBanks: [] },
        textureRoutingRefs: new Map(),
        textureMipRanges: new Map(),
        texturePublications: new Map(),
        obtainSampler: (d) => graphics.samplers.obtain(d),
      },
      true,
    );
    const maskMaterial = planWorldRayMaterials([
      {
        materialSlot: 0,
        binding: maskBinding,
        constants: Float32Array.from(maskBinding.program.constants),
        alphaCutoff: 0.5,
      },
    ]);
    const maskDirectory = make(
      maskMaterial.directory.byteLength,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      maskMaterial.directory,
    );
    const maskScenes = [];
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    for (const cut of [exact, coarse]) {
      const scene = await WorldRayScene.create(
        device,
        graphics.gpu_scene,
        handle,
        [product.residency],
        maskDirectory,
        command,
        maskMaterial,
        [cut],
      );
      scenes.push(scene);
      maskScenes.push(scene);
      scene.encode(command);
    }
    command.finish();
    await command.gpuDone;
    const maskShader = shader
      .replace(material.source, maskMaterial.source)
      .replace(worldRayInlineWgsl(false, 32), worldRayInlineWgsl(true, 32))
      .replace(
        "return 0.0;",
        "return bitcast<f32>(world_ray_directory[world_ray_directory[4] + base + slot]);",
      );
    const maskPipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ code: maskShader }), entryPoint: "main" },
    });
    for (const scene of maskScenes) {
      const resources = [
        [0, scene.arena],
        [1, scene.top],
        [2, scene.directory],
        [3, stack],
        [4, scene.instances],
        [5, output],
        [6, scene.coverage],
        ...scene.banks.map((b, i) => [9 + i, b]),
      ];
      const group = device.createBindGroup({
        layout: maskPipeline.getBindGroupLayout(0),
        entries: resources.map(([binding, buffer]) => ({ binding, resource: { buffer } })),
      });
      const encoder = device.createCommandEncoder(),
        pass = encoder.beginComputePass();
      pass.setPipeline(maskPipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(rayCount / 32);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, read, 0, output.size);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(read.getMappedRange());
      for (let ray = 0; ray < rayCount; ray++) {
        assert.equal(words[ray * 8], 1, "MASK rejects closest without unknown or opaque shortcut");
        assert.equal(words[ray * 8 + 4], 1, "MASK rejects secondary Sun any-hit");
      }
      read.unmap();
    }
    const queries = device.createQuerySet({ type: "timestamp", count: 2 });
    const timestamps = make(16, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC);
    const timestampRead = make(16, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST),
      times = [[], []];
    try {
      for (let trial = 0; trial < 64; trial++)
        for (const version of trial & 1 ? [1, 0] : [0, 1]) {
          const encoder = device.createCommandEncoder();
          const pass = encoder.beginComputePass({
            timestampWrites: { querySet: queries, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
          });
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, groups[version]);
          pass.dispatchWorkgroups(rayCount / 32);
          pass.end();
          encoder.resolveQuerySet(queries, 0, 2, timestamps, 0);
          encoder.copyBufferToBuffer(timestamps, 0, timestampRead, 0, 16);
          device.queue.submit([encoder.finish()]);
          await timestampRead.mapAsync(GPUMapMode.READ);
          const t = new BigUint64Array(timestampRead.getMappedRange());
          if (trial >= 4) times[version].push(Number(t[1] - t[0]) / 1e6);
          timestampRead.unmap();
        }
    } finally {
      queries.destroy();
    }
    const costs = times.map((values) => {
      values.sort((a, b) => a - b);
      return { p50: values[29], p95: values[56], samples: values.length };
    });
    // An aborted source mutation cannot publish a query generation. Retry uses
    // a fresh captured scene; the prior publication becomes stale at admission.
    const moved = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.4, 0, 0, 1]);
    const patch = { frameId: 1, transforms: { indices: new Uint32Array([0]), transforms: moved } };
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    graphics.gpu_scene.patch(handle, patch, command);
    const abortedScene = await WorldRayScene.create(
      device,
      graphics.gpu_scene,
      handle,
      [product.residency],
      directory,
      command,
      material,
      [coarse],
    );
    scenes.push(abortedScene);
    abortedScene.encode(command);
    command.abort(new Error("intentional GI proxy candidate abort"));
    assert.equal(abortedScene.valid, false, "aborted query never becomes a valid generation");
    command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    graphics.gpu_scene.patch(handle, patch, command);
    const movedScene = await WorldRayScene.create(
      device,
      graphics.gpu_scene,
      handle,
      [product.residency],
      directory,
      command,
      material,
      [coarse],
    );
    scenes.push(movedScene);
    movedScene.encode(command);
    command.finish();
    await command.gpuDone;
    assert.equal(movedScene.valid, true, "retry publishes the fresh transformed query");
    const currentCheck = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    assert.equal(scenes[0].valid, true, "historical snapshot retains its resource lease");
    assert.equal(
      scenes[0].source.isCurrent(currentCheck),
      false,
      "old snapshot is not current transport truth",
    );
    let staleError;
    try {
      scenes[0].source.assertCurrent(currentCheck);
    } catch (error) {
      staleError = error;
    }
    assert.ok(
      staleError instanceof Error && /changed after query capture/.test(staleError.message),
      "current transport admission rejects the historical publication",
    );
    currentCheck.abort(new Error("read-only current-publication check"));
    const movedGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        [0, movedScene.arena],
        [1, movedScene.top],
        [2, movedScene.directory],
        [3, stack],
        [4, movedScene.instances],
        [5, output],
        [6, movedScene.coverage],
      ].map(([binding, buffer]) => ({ binding, resource: { buffer } })),
    });
    const movedEncoder = device.createCommandEncoder(),
      movedPass = movedEncoder.beginComputePass();
    movedPass.setPipeline(pipeline);
    movedPass.setBindGroup(0, movedGroup);
    movedPass.dispatchWorkgroups(rayCount / 32);
    movedPass.end();
    movedEncoder.copyBufferToBuffer(output, 0, read, 0, output.size);
    device.queue.submit([movedEncoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const movedWords = new Uint32Array(read.getMappedRange());
    let changed = 0;
    for (let ray = 0; ray < 1024; ray++) {
      const x = ((ray % 32) / 31) * 2.1 - 1.05 - Math.fround(0.4);
      const y = (Math.floor(ray / 32) / 31) * 2.1 - 1.05;
      const expected = Number(
        !(Math.abs(x) <= 1 && Math.abs(y) <= 1 && !(x > -1 / 6 && x < 1 / 6 && y > -1 / 3 && y < 1 / 3)),
      );
      assert.equal(movedWords[ray * 8], expected, "rigidly moved aperture closest truth");
      assert.equal(movedWords[ray * 8 + 4], expected, "rigidly moved aperture any-hit truth");
      if (movedWords[ray * 8] !== results[1][ray * 8]) changed++;
    }
    read.unmap();
    assert.ok(changed > 0, "transform update moves real coverage");
    return {
      abortRetry: true,
      movedAxialRays: 1024,
      movedCoverageChanges: changed,
      costs,
      work,
      unknownRays: rayCount * 2,
      maskedQueries: rayCount * 4,
      rayCount,
      hits,
      misses,
      maxDistanceError,
      exactTriangles: exact.primitiveCount,
      rootTriangles: coarse.primitiveCount,
      exactAsBytes: scenes[0].arena.size,
      rootAsBytes: scenes[1].arena.size,
      scope:
        "opaque/MASK axial/oblique/grazing and rigid source publication research; production Exact unchanged",
    };
  } finally {
    if (command && !command.closed) {
      command.abort(new Error("query oracle failed before publication"));
    }
    await device.queue.onSubmittedWorkDone();
    for (const scene of scenes) await scene.retire();
    releaseExact?.();
    buffers.forEach((b) => b.destroy());
    products.destroy();
    graphics.destroy();
  }
}
