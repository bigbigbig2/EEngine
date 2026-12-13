import assert from "node:assert/strict";
import { GraphicsContext } from "../../../.test-dist/gpu/GraphicsContext.js";
import { TextureResidency } from "../../../.test-dist/gpu/TextureResidency.js";
import { GPUCommandContext } from "../../../.test-dist/framegraph/GPUCommandContext.js";
import { giHitMaterialBindings } from "../../../.test-dist/render/gi/GiHitMaterial.js";
import { GI_HIT_FOOTPRINT_WGSL, giHitMaterialWgsl } from "../../../.test-dist/shaders/gi/gi_hit_material.js";
import { GI_PROBE_TRANSPORT_WGSL } from "../../../.test-dist/shaders/gi/gi_probe_transport.js";
import { giExactLeafWgsl } from "../../../.test-dist/shaders/gi/gi_exact_leaf.js";
import { compileCanonicalMaterial } from "../../../.test-dist/material/CanonicalMaterial.js";
import { standardAppearanceParameters } from "../../../.test-dist/material/AppearanceRuntimeInputs.js";
import { nativeMaterialParameters } from "../../../.test-dist/shaders/native/native_material.js";
import { StandardMaterial } from "../../../.test-dist/material/StandardMaterial.js";
import { Texture } from "../../../.test-dist/texture/Texture.js";
import { evaluationImageKernels, fixtureImageBatch, fixtureImageSource } from "../texture-fixture.mjs";

function authoredMips() {
  return Array.from({ length: 10 }, (_, level) => {
    const extent = 512 >> level;
    const rgba = new Uint8Array(extent * extent * 4);
    for (let row = 0; row < extent; row++) {
      for (let column = 0; column < extent; column++) {
        const alpha = column < extent / 2 ? 0 : 255;
        rgba.set(level < 2 ? [255, 0, 0, alpha] : [0, 0, 255, alpha], (row * extent + column) * 4);
      }
    }
    return { width: extent, height: extent, rgba };
  });
}

async function makePass(device, bindings, authoredMaterial, coverage, rays, resultWords, output, geometryHits) {
  const program = bindings.program;
  const uv = program.inputs.findIndex((input) => input.name === "uv0");
  assert.ok(uv >= 0);
  const slots = program.inputs.map((input) => input.name);
  assert.ok(slots.every((name) => name === "uv0" || name === "vertexColor"), `unexpected inputs ${slots}`);
  const corners = (coordinate) => `array<vec4f, ${slots.length}>(${slots.map((name) => name === "uv0" ? coordinate : "vec4f(1.0)").join(", ")})`;
  const constants = device.createBuffer({
    size: (program.constants.length + 2) * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  const parameters = standardAppearanceParameters(authoredMaterial);
  const values = nativeMaterialParameters(program, Object.fromEntries(Object.keys(program.parameterSlots)
    .filter((name) => parameters.has(name)).map((name) => [name, [parameters.get(name)]])));
  device.queue.writeBuffer(constants, 0, Float32Array.from([...values, 0.5, 0]));
  try {
    const shader = device.createShaderModule({ code: /* wgsl */ `
@group(0) @binding(0) var<storage, read> constants: array<f32>;
@group(0) @binding(1) var<storage, read> hits: array<u32>;
@group(0) @binding(2) var<storage, read_write> output: array<vec4f>;
fn native_material_constant(base: u32, slot: u32) -> f32 { return constants[base + slot]; }
${GI_HIT_FOOTPRINT_WGSL}
${giHitMaterialWgsl(program, coverage)}
@compute @workgroup_size(32)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= ${rays}u { return; }
  let at = id.x * ${resultWords}u;
  if hits[at] != 1u { return; }
  let coordinate = bitcast<vec2f>(vec2u(hits[at + 5u], hits[at + 6u]));
  let footprint = gi_hit_footprint(vec3f(0.0, 3.0, 0.0), vec3f(0.0, 0.0, 2.0), vec3f(1.0, 0.0, 0.0), 0.0005);
  if !footprint.valid { return; }
  let inputs = gi_hit_interpolate(${corners("vec4f(0.0)")},
    ${corners("vec4f(1.0, 0.0, 0.0, 0.0)")}, ${corners("vec4f(0.0, 1.0, 0.0, 0.0)")},
    coordinate, footprint.barycentricNeighbors);
  ${coverage ? `output[id.x * 2u] = vec4f(f32(gi_hit_coverage(0u, inputs)), coordinate, 1.0);` : `
  if output[id.x * 2u].x != 1.0 { return; }
  let hit = gi_hit_material(0u, inputs);
  output[id.x * 2u + 1u] = vec4f(hit.diffuse, 1.0);`}
}` });
    const info = await shader.getCompilationInfo();
    assert.deepEqual(info.messages.filter((message) => message.type === "error").map((message) => message.message), []);
    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module: shader } });
    const input = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: { buffer: constants } },
      { binding: 1, resource: { buffer: geometryHits } },
      { binding: 2, resource: { buffer: output } },
    ] });
    const material = device.createBindGroup({ layout: pipeline.getBindGroupLayout(bindings.group), entries: bindings.entries });
    return { pipeline, input, material, constants };
  } catch (error) {
    constants.destroy();
    throw error;
  }
}

async function makeContinuation(device, output, geometryHits, resolved, rays, resultWords, lease, requests) {
  const module = device.createShaderModule({ code: /* wgsl */ `
@group(0) @binding(0) var<storage, read> hits: array<u32>;
@group(0) @binding(1) var<storage, read> evaluated: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> resolved: array<vec4f>;
${giExactLeafWgsl(0, 3, false, lease.banks.length)}
@group(0) @binding(8) var<storage, read> rays: array<GiLeafRequest>;
${GI_PROBE_TRANSPORT_WGSL}
@compute @workgroup_size(32)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= ${rays}u { return; }
  let at = id.x * ${resultWords}u;
  if (hits[at] != 1u || evaluated[id.x * 2u].w == 0.0) { return; }
  let accept = evaluated[id.x * 2u].x;
  let t = bitcast<f32>(hits[at + 4u]);
  if accept == 1.0 {
    resolved[id.x * 2u] = vec4f(t, 1.0, 0.0, 0.0);
  } else if accept == 0.0 {
    let ray = rays[id.x];
    let interval = gi_leaf_resume_after(t, ray.direction.w);
    if interval.x <= interval.y {
      let origin = gi_leaf_affine(ray.worldToObject, ray.origin.xyz, 1.0);
      let direction = gi_leaf_affine(ray.worldToObject, ray.direction.xyz, 0.0);
      let hit = gi_exact_leaf(0u, ray.identity.x, ray.identity.y, origin - direction, direction,
        interval, ray.identity.z != 0u, 128u);
      if hit.status == GI_LEAF_HIT {
        resolved[id.x * 2u] = vec4f(hit.t, 2.0, 0.0, 0.0);
      }
    }
  }
  if id.x == 0u {
    let diffuse = evaluated[1u].xyz;
    let emission = vec3f(0.125, 0.25, 0.5);
    let direction = gi_probe_decode(gi_probe_encode(vec3f(0.0, 0.0, -1.0)));
    let lit = gi_hit_radiance(diffuse, emission, direction, direction, direction, vec3f(3.14159265),
      GI_TRANSPORT_CLEAR, vec3f(0.0), true);
    let blocked = gi_hit_radiance(diffuse, emission, direction, direction, direction, vec3f(3.14159265),
      GI_TRANSPORT_BLOCKED, vec3f(0.0), true);
    let unknown = gi_hit_radiance(diffuse, emission, direction, direction, direction, vec3f(3.14159265),
      GI_TRANSPORT_UNKNOWN, vec3f(0.0), true);
    var integral: GiProbeIntegral;
    integral = gi_probe_add(integral, lit, direction, direction, 3.14159265);
    integral = gi_probe_add(integral, unknown, direction, direction, 3.14159265);
    resolved[1u] = gi_probe_diffuse(integral, 2u);
    resolved[3u] = vec4f(blocked.radiance, f32(blocked.valid));
  }
}` });
  const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module } });
  const inputs = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
    { binding: 0, resource: { buffer: geometryHits } },
    { binding: 1, resource: { buffer: output } },
    { binding: 2, resource: { buffer: resolved } },
    ...lease.banks.map((buffer, index) => ({ binding: index + 3, resource: { buffer } })),
    { binding: 7, resource: { buffer: lease.segments[0].metadata } },
    { binding: 8, resource: { buffer: requests } },
  ] });
  return { pipeline, inputs };
}

export async function giB1NativeHit(device, geometryHits, rays, resultWords, lease, requests) {
  const graphics = new GraphicsContext(device, undefined, {}, undefined, undefined, await evaluationImageKernels());
  const residency = new TextureResidency(graphics, { promoteSmallVirtualTextures: false });
  const owned = [];
  let image;
  let releaseDemand;
  try {
    await residency.prepare();
    image = await fixtureImageSource("color-rgba", authoredMips(), { exactAlpha: true, virtual: true });
    const material = new StandardMaterial();
    material.texture_albedo = Texture.fromImageSource(image.source);
    material.metallic_factor = 0.25;
    const publication = GPUCommandContext.create(graphics, "Renderer/GpuRenderWorld/residency-transaction");
    const stage = residency.stage([material], publication);
    try {
      await residency.uploadImages(stage.materials, publication, (record) => fixtureImageBatch(graphics, record));
      publication.finish();
      await publication.gpuDone;
    } catch (error) {
      if (!publication.closed) publication.abort(error);
      throw error;
    }
    const graph = compileCanonicalMaterial(material).appearance;
    const bindingSet = stage.bindings.bindingSets.find((entry) => entry.id === stage.materialBindingSetIds.get(material));
    const bindingSource = {
      graph, bindingSet,
      textureRoutingRefs: stage.materialTextureRoutingRefs.get(material),
      textureMipRanges: stage.textureMipRanges,
      texturePublications: stage.surfacePublications,
      obtainSampler: (descriptor) => device.createSampler(descriptor),
      group: 1,
    };
    const route = stage.surfacePublications.get(material.texture_albedo).virtual;
    assert.ok(route && route.tailFirst > 1);
    const bindings = giHitMaterialBindings(bindingSource, true);
    assert.ok(bindings.material.program.virtualTextures);
    assert.ok(!bindings.coverage.program.virtualTextures, "MASK must use its exact resident plane");
    const bytes = rays * 32;
    const output = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    const resolved = device.createBuffer({ size: rays * 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const readback = device.createBuffer({ size: bytes + resolved.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    owned.push(output, resolved, readback);
    const alpha = await makePass(device, bindings.coverage, material, true, rays, resultWords, output, geometryHits);
    owned.push(alpha.constants);
    const pbr = await makePass(device, bindings.material, material, false, rays, resultWords, output, geometryHits);
    owned.push(pbr.constants);
    const continuation = await makeContinuation(device, output, geometryHits, resolved, rays, resultWords, lease, requests);
    const vt = residency.virtualTextures;
    await vt.enableQueryFeedback();
    releaseDemand = vt.retainQueryDemand();
    let first;
    let last;
    let frames = 0;
    for (; frames < 80; frames++) {
      const frame = GPUCommandContext.create(graphics, "Renderer/GpuRenderWorld/residency-transaction");
      vt.prepareFrame(frame, frames, "gi-b1-hit");
      vt.encodeUploads(frame);
      const feedback = vt.beginQueryFeedback(frame);
      frame.gpu_encoder.clearBuffer(output);
      const encoder = frame.gpu_encoder.beginComputePass();
      for (const pass of [alpha, pbr]) {
        encoder.setPipeline(pass.pipeline);
        encoder.setBindGroup(0, pass.input);
        encoder.setBindGroup(1, pass.material);
        if (pass === pbr) encoder.setBindGroup(2, device.createBindGroup({
          layout: pbr.pipeline.getBindGroupLayout(2), entries: [{ binding: 1, resource: { buffer: feedback } }],
        }));
        encoder.dispatchWorkgroups(Math.ceil(rays / 32));
      }
      encoder.setPipeline(continuation.pipeline);
      encoder.setBindGroup(0, continuation.inputs);
      encoder.dispatchWorkgroups(Math.ceil(rays / 32));
      encoder.end();
      vt.finishFeedback(frame);
      frame.gpu_encoder.copyBufferToBuffer(output, 0, readback, 0, bytes);
      frame.gpu_encoder.copyBufferToBuffer(resolved, 0, readback, bytes, resolved.size);
      frame.finish();
      await frame.gpuDone;
      await readback.mapAsync(GPUMapMode.READ);
      const values = new Float32Array(readback.getMappedRange());
      last = [...values.subarray(0, 16)];
      const transport = values.subarray(bytes / 4);
      assert.deepEqual([transport[0], transport[1], transport[8], transport[9]], [2.75, 1, 3.75, 2],
        "solid texel stops at the first hit; MASK hole reveals the second cooked instance");
      assert.deepEqual([...transport.subarray(12, 16)], [0.125, 0.25, 0.5, 1], "blocked sun preserves emission");
      assert.ok(Math.abs(transport[7] - 0.5) < 1e-6, "unknown light is not valid black");
      for (const [axis, emission] of [0.125, 0.25, 0.5].entries()) {
        assert.ok(Math.abs(transport[axis + 4] - (last[axis + 4] + emission) / 2) < 1e-6,
          "partial probe must not renormalize away unknown samples");
      }
      readback.unmap();
      first ??= last;
      assert.equal(last[0], 1, "solid texel must accept the first exact hit");
      assert.equal(last[8], 0, "MASK hole must reject its exact hit");
      assert.equal(last[15], 0, "rejected hit must not shade");
      if (last[4] > 0.5) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(first[4] < 0.05 && first[6] > 0.5, `expected blue tail, got ${first.slice(4, 8)}`);
    assert.ok(Math.abs(last[4] - 0.75) < 0.025 && last[6] < 0.05, `expected red fine mip times 0.75, got ${last.slice(4, 8)}`);
    return { feedbackFrames: frames + 1, tail: first.slice(4, 7), resident: last.slice(4, 7) };
  } finally {
    await device.queue.onSubmittedWorkDone();
    releaseDemand?.();
    residency.destroy();
    image?.source.close();
    image?.preparation.dispose();
    for (const buffer of owned) buffer.destroy();
    graphics.destroy();
  }
}
