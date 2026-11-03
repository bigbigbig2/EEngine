import assert from "node:assert/strict";
import { AssetRelease } from "../../.test-dist/assets/AssetRelease.js";
import { ImageTextureSource } from "../../.test-dist/assets/ImageTextureSource.js";
import { readImageTextureDirectory } from "../../.test-dist/assets/ImageTextureProduct.js";
import { instantiateMaterialProduct } from "../../.test-dist/assets/MaterialProduct.js";
import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";
import { standardAppearanceParameters } from "../../.test-dist/material/AppearanceRuntimeInputs.js";
import { nativeMaterialParameters } from "../../.test-dist/shaders/native_material.js";
import { createNativeGiBindings, nativeMaterialGiProgram } from "../../.test-dist/gpu/NativeGiMaterial.js";
import { planWorldRayMaterials } from "../../.test-dist/render/rayquery/WorldRayMaterial.js";
import { validateWorldRayBindings } from "../../.test-dist/render/rayquery/WorldRayBindings.js";
import { VIRTUAL_TEXTURE_FEEDBACK_WGSL } from "../../.test-dist/shaders/virtual_texture.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";
import { openOegPackV5, MemoryRangeReadablePackV5 } from "../../.test-dist/assets/OegPackV5.js";
import { descriptorFromOegPack } from "../../.test-dist/assets/geometry-product/OegPackProductProvider.js";
import { geometryQueryCut } from "../../.test-dist/gpu/GeometryQueryCut.js";
import { planWorldRayBvh } from "../../.test-dist/render/rayquery/WorldRayBvhLayout.js";
import { worldRayInlineWgsl } from "../../.test-dist/shaders/world_ray_inline.js";
import { SURFEL_SAMPLING_WGSL } from "../../.test-dist/shaders/surfel_sampling.js";
import { SURFEL_MSME_WGSL } from "../../.test-dist/shaders/surfel_msme.js";
import { SURFEL_RADIAL_DEPTH_WGSL } from "../../.test-dist/shaders/surfel_radial_depth.js";

/** C0 resource admission, not a full-scene render or GI performance run.
 * Uses complete current release material dictionaries and the real residency
 * planner. No image bootstrap, scene geometry traversal or old SCGI owner. */
export async function runSurfelGiBindingsGpu(device) {
  const reports = [];
  for (const sceneName of ["scgi-cornell-box", "dungeon", "sponza"]) {
    const release = await AssetRelease.open(
      new URL(`/.local/assets/${sceneName}/release.json`, location.href).href
    );
    const images = new Map();
    const graphics = new GraphicsContext(
      device,
      undefined,
      {},
      undefined,
      undefined,
      await evaluationImageKernels()
    );
    let command;
    const allocated = [];
    try {
      const scene = await release.json(release.root.scene, 8 * 1024 ** 2);
      const materialProduct = await release.json(scene.material, 8 * 1024 ** 2);
      const geometryProducts = new Map();
      for (const modelId of scene.models) {
        const model = await release.json(modelId, 256 * 1024);
        if (geometryProducts.has(model.geometry)) continue;
        const geometry = await release.json(model.geometry, 8 * 1024 ** 2);
        const metadata = await release.read(geometry.metadata, 64 * 1024 ** 2);
        const pack = await openOegPackV5(new MemoryRangeReadablePackV5(metadata));
        const descriptor = descriptorFromOegPack(pack),
          cut = geometryQueryCut(descriptor);
        geometryProducts.set(model.geometry, { cut, descriptor });
      }
      const alignment = device.limits.minStorageBufferOffsetAlignment;
      const align = (bytes) => Math.ceil(bytes / alignment) * alignment;
      let asBytes = align(16 + 2048 * 96),
        primitives = 0,
        chunks = 0;
      for (const { cut } of geometryProducts.values()) {
        primitives += cut.primitiveCount;
        // Conservative per-Product shard estimate; no ray or scene rendering.
        for (let offset = 0; offset < cut.primitiveCount; offset += 4096) {
          const n = Math.min(4096, cut.primitiveCount - offset);
          asBytes += align(planWorldRayBvh(device.limits, n).hierarchy.bytes) + align(n * 48);
          chunks++;
        }
      }
      asBytes += planWorldRayBvh(device.limits, 4096).hierarchy.bytes + 4096 * 48 + alignment * 2;
      assert.ok(
        asBytes <= device.limits.maxStorageBufferBindingSize,
        `complete ${sceneName} AS binding requires ${asBytes}, limit ${device.limits.maxStorageBufferBindingSize}`
      );
      const imageIds = new Set(
        materialProduct.bindings.flatMap((table) =>
          table.flatMap((binding) => (binding.image === null ? [] : [binding.image]))
        )
      );
      for (const id of imageIds) {
        const directory = readImageTextureDirectory(await release.read(id, 8 * 1024 ** 2));
        const locations = new Map();
        for (const item of directory.items) locations.set(item.sha256, await release.location(item.sha256));
        images.set(id, ImageTextureSource.fromDirectory(id, release.url, directory, locations));
      }
      const materials = instantiateMaterialProduct(materialProduct, images);
      await graphics.texture_residency.prepare();
      command = GPUCommandContext.create(graphics, "Surfel GI/C0 unpublished resource admission");
      const stage = graphics.texture_residency.stage(materials, command);
      const projected = materials.map((material, slot) => {
        const graph = compileCanonicalMaterial(material).appearance;
        const giGraph = nativeMaterialGiProgram(graph);
        assert.deepEqual(
          Object.keys(giGraph.outputs).sort(),
          material.is_unlit ? ["baseColor"] : ["baseColor", "metallic"]
        );
        const binding = createNativeGiBindings({
          graph,
          bindingSet: stage.bindings.bindingSets.find(
            (set) => set.id === stage.materialBindingSetIds.get(material)
          ),
          textureRoutingRefs: stage.materialTextureRoutingRefs.get(material),
          textureMipRanges: stage.textureMipRanges,
          texturePublications: stage.surfacePublications,
          obtainSampler: (descriptor) => graphics.samplers.obtain(descriptor)
        });
        const standard = standardAppearanceParameters(material),
          edits = {};
        for (const name of Object.keys(binding.program.parameterSlots)) {
          const authored = material.appearance_inputs.get(name),
            value = standard.get(name);
          if (authored !== undefined) edits[name] = Array.from(authored);
          else if (value !== undefined) edits[name] = [value];
        }
        return { materialSlot: slot, binding, constants: nativeMaterialParameters(binding.program, edits) };
      });
      const plan = planWorldRayMaterials(projected);
      const materialCounts = validateWorldRayBindings(device.limits, [{ entries: plan.layoutEntries }]);
      const reservedTextures = Array.from({ length: 3 }, (_, binding) => ({
        binding,
        visibility: GPUShaderStage.COMPUTE,
        texture: {}
      }));
      const integratedCounts = validateWorldRayBindings(device.limits, [
        { entries: plan.layoutEntries },
        { entries: reservedTextures }
      ]);
      const storage = (binding, writable = false) => ({
        binding,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: writable ? "storage" : "read-only-storage" }
      });
      const groups = [
        device.createBindGroupLayout({ entries: [storage(0), storage(1), storage(2, true)] }),
        device.createBindGroupLayout({ entries: [] }),
        device.createBindGroupLayout({ entries: plan.virtualTextures ? [storage(1, true)] : [] }),
        device.createBindGroupLayout({ entries: plan.layoutEntries })
      ];
      const constants = device.createBuffer({
        label: "WorldRay/C0 constants",
        size: Math.max(4, plan.constants.byteLength),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      const directory = device.createBuffer({
        label: "WorldRay/C0 directory",
        size: plan.directory.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      const output = device.createBuffer({
        label: "WorldRay/C0 output",
        size: materials.length * 16,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      });
      const feedback = device.createBuffer({
        label: "WorldRay/C0 disabled feedback for unpublished textures",
        size: 64,
        usage: GPUBufferUsage.STORAGE
      });
      allocated.push(constants, directory, output, feedback);
      if (plan.constants.byteLength) device.queue.writeBuffer(constants, 0, plan.constants);
      device.queue.writeBuffer(directory, 0, plan.directory);
      const code = `
@group(0) @binding(0) var<storage, read> constants: array<f32>;
@group(0) @binding(1) var<storage, read> directory: array<vec4u>;
@group(0) @binding(2) var<storage, read_write> output: array<vec4f>;
fn native_material_constant(base: u32, slot: u32) -> f32 { return constants[base + slot]; }
${plan.virtualTextures ? VIRTUAL_TEXTURE_FEEDBACK_WGSL : ""}
${plan.source}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= ${materials.length}u) { return; }
  let hit = WorldRayMaterialInputs(vec3f(0.0), vec3f(0.0, 0.0, 1.0), vec2f(0.2), vec2f(0.2), vec4f(1.0), vec3f(0.0), vec3f(0.0, 0.0, 1.0));
  output[id.x] = vec4f(world_ray_material(directory[id.x], hit), 1.0);
}`;
      const module = device.createShaderModule({
        label: `WorldRay/C0 ${sceneName} complete GI material union`,
        code
      });
      const compilation = await module.getCompilationInfo();
      assert.deepEqual(
        compilation.messages.filter((m) => m.type === "error").map((m) => m.message),
        []
      );
      const pipeline = await device.createComputePipelineAsync({
        label: `WorldRay/C0 ${sceneName}`,
        layout: device.createPipelineLayout({ bindGroupLayouts: groups }),
        compute: { module, entryPoint: "main" }
      });
      const bound = [
        device.createBindGroup({
          layout: groups[0],
          entries: [constants, directory, output].map((buffer, binding) => ({
            binding,
            resource: { buffer }
          }))
        }),
        device.createBindGroup({ layout: groups[1], entries: [] }),
        device.createBindGroup({
          layout: groups[2],
          entries: plan.virtualTextures ? [{ binding: 1, resource: { buffer: feedback } }] : []
        }),
        device.createBindGroup({ layout: groups[3], entries: plan.entries })
      ];
      // Bind all actual resources. Texture pixels are deliberately not read before
      // bootstrap; C0 resource feasibility is not a material numeric oracle.
      const encoder = device.createCommandEncoder(),
        pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      bound.forEach((group, index) => pass.setBindGroup(index, group));
      pass.dispatchWorkgroups(0);
      pass.end();
      device.queue.submit([encoder.finish()]);
      await device.queue.onSubmittedWorkDone();
      // Constants/material routes share the immutable scene directory. Keeping
      // the isolated oracle's separate constants/directory bindings would add
      // two unnecessary storage slots to the actual integrator.
      const traceBindings = [0, 1, 2, 3, 4, 5, 6, 9, 10, 11, 12];
      const traceEntries = traceBindings.map((binding) => storage(binding, binding === 3 || binding === 5));
      const cacheEntries = [storage(0, true), storage(1), storage(2, true)];
      const feedbackEntries = plan.virtualTextures ? [storage(1, true)] : [];
      const completeCounts = validateWorldRayBindings(device.limits, [
        { entries: traceEntries },
        { entries: cacheEntries },
        { entries: feedbackEntries },
        { entries: plan.layoutEntries }
      ]);
      const traceGroups = [traceEntries, cacheEntries, feedbackEntries, plan.layoutEntries].map((entries) =>
        device.createBindGroupLayout({ entries })
      );
      const combined = `
@group(0) @binding(5) var<storage, read_write> output: array<vec4f>;
@group(1) @binding(0) var<storage, read_write> pool: array<u32>;
@group(1) @binding(1) var<storage, read> grid: array<u32>;
@group(1) @binding(2) var<storage, read_write> control: array<u32>;
fn native_material_constant(base: u32, slot: u32) -> f32 {
  return bitcast<f32>(world_ray_directory[world_ray_directory[4] + base + slot]);
}
fn material_route(slot: u32) -> vec4u {
  let at = world_ray_directory[5] + slot * 4u;
  return vec4u(world_ray_directory[at], world_ray_directory[at + 1u], world_ray_directory[at + 2u], world_ray_directory[at + 3u]);
}
${plan.virtualTextures ? VIRTUAL_TEXTURE_FEEDBACK_WGSL : ""}
${plan.source}
${worldRayInlineWgsl(planWorldRayBvh(device.limits, 1))}
${SURFEL_SAMPLING_WGSL}
${SURFEL_MSME_WGSL}
${SURFEL_RADIAL_DEPTH_WGSL}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let ray = WorldRay(vec3f(0.0, 0.0, 1.0), 0.0, vec3f(0.0, 0.0, -1.0), 100.0);
  let hit = worldRayClosest(ray, id.x, false);
  var guiding: SurfelGuiding;
  var sum = vec3f(0.0);
  if (hit.status == 0u) {
    let point = worldRayMaterialHit(ray, hit);
    sum = world_ray_material(material_route(hit.descriptor_page_material_flags.z), point);
    let mass = slgUpdateFromSample(&guiding, hemiOctSquareEncode(vec3f(0.0, 0.0, 1.0)), sum.x);
    pool[id.x] = bitcast<u32>(mass);
  }
  output[id.x] = vec4f(sum, f32(grid[0]));
  control[id.x] = hit.status;
}`;
      const completeModule = device.createShaderModule({
        label: `WorldRay/C0 ${sceneName} combined resource closure`,
        code: combined
      });
      const completeInfo = await completeModule.getCompilationInfo();
      assert.deepEqual(
        completeInfo.messages.filter((m) => m.type === "error").map((m) => m.message),
        []
      );
      const completePipeline = await device.createComputePipelineAsync({
        label: `WorldRay/C0 ${sceneName} combined`,
        layout: device.createPipelineLayout({ bindGroupLayouts: traceGroups }),
        compute: { module: completeModule, entryPoint: "main" }
      });
      const probeBuffers = Array.from({ length: 16 }, (_, i) => {
        const b = device.createBuffer({
          label: `WorldRay/C0 unexecuted binding slot ${i}`,
          size: 128,
          usage: GPUBufferUsage.STORAGE
        });
        allocated.push(b);
        return b;
      });
      const completeResources = probeBuffers.slice(0, traceBindings.length);
      const completeGroups = [
        device.createBindGroup({
          layout: traceGroups[0],
          entries: completeResources.map((buffer, index) => ({
            binding: traceBindings[index],
            resource: { buffer }
          }))
        }),
        device.createBindGroup({
          layout: traceGroups[1],
          entries: probeBuffers.slice(13).map((buffer, binding) => ({ binding, resource: { buffer } }))
        }),
        device.createBindGroup({
          layout: traceGroups[2],
          entries: plan.virtualTextures ? [{ binding: 1, resource: { buffer: feedback } }] : []
        }),
        device.createBindGroup({ layout: traceGroups[3], entries: plan.entries })
      ];
      const combinedEncoder = device.createCommandEncoder(),
        combinedPass = combinedEncoder.beginComputePass();
      combinedPass.setPipeline(completePipeline);
      completeGroups.forEach((group, index) => combinedPass.setBindGroup(index, group));
      combinedPass.dispatchWorkgroups(0);
      combinedPass.end();
      device.queue.submit([combinedEncoder.finish()]);
      await device.queue.onSubmittedWorkDone();
      reports.push({
        scene: sceneName,
        materials: materials.length,
        images: images.size,
        programs: plan.programs,
        geometryProducts: geometryProducts.size,
        queryPrimitives: primitives,
        estimatedBlasShards: chunks,
        asPageBytes: asBytes,
        materialCounts,
        integratedTextureCounts: integratedCounts,
        combinedBindingCounts: completeCounts,
        shaderBytes: code.length,
        combinedShaderBytes: combined.length,
        virtualTextures: plan.virtualTextures
      });
    } finally {
      if (command && !command.closed)
        command.abort(
          new Error("C0 resource plan complete; unpublished image bootstrap intentionally cancelled")
        );
      await device.queue.onSubmittedWorkDone();
      for (const buffer of allocated) buffer.destroy();
      graphics.destroy();
      for (const image of images.values()) image.close();
      release.close();
    }
  }
  return {
    resourcePlans: reports,
    note: "Resource union compilation/binding only; no numeric texture sampling, inline traversal or complete integrator qualification"
  };
}
