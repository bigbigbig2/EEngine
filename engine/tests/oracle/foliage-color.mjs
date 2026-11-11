import { VIRTUAL_TEXTURE_FEEDBACK_WGSL } from "../../.test-dist/shaders/virtual_texture.js";
import { virtualTextureFeedbackLayout } from "../../.test-dist/gpu/VirtualTextureAbi.js";
import { createNativeGiBindings } from "../../.test-dist/gpu/NativeGiMaterial.js";
import { nativeMaterialParameters } from "../../.test-dist/shaders/native_material.js";
import { planWorldRayMaterials } from "../../.test-dist/render/rayquery/WorldRayMaterial.js";

/** Exercises the actual published VT atlas and the production color callback,
 * including same-sample alpha division at coarse/missing-page footprints. */
export async function inspectFoliageColor(renderer) {
  const native = [...renderer.worldStates.values()][0].runtime.nativeMaterials;
  const index = native.materialSources.findIndex((source) => source.material.alpha_method === "hashed");
  if (index < 0) throw new Error("Hashed Standard source is not active");
  const source = native.materialSources[index];
  const binding = createNativeGiBindings(
    {
      graph: source.graph,
      bindingSet: native.bindingSets().find((set) => set.id === source.textureBindingSetId),
      textureRoutingRefs: source.textureRefs,
      textureMipRanges: native.mipRanges,
      texturePublications: native.texturePublications,
      alphaMaxLod: source.material.alpha_hash_max_lod,
      obtainSampler: (descriptor) => renderer.graphics.samplers.obtain(descriptor)
    },
    true
  );
  const authored = native.active.sources[index].parameters;
  const parameters = Object.fromEntries(
    Object.keys(binding.program.parameterSlots)
      .filter((key) => authored?.[key] !== undefined)
      .map((key) => [key, authored[key]])
  );
  const plan = planWorldRayMaterials([
    {
      materialSlot: 0,
      binding,
      constants: nativeMaterialParameters(binding.program, parameters),
      alphaCutoff: 0.5,
      alphaHash: { scale: source.material.alpha_hash_scale, domain: source.material.alpha_hash_domain,
        maxLod: source.material.alpha_hash_max_lod }
    }
  ]);
  // Replace only point C/X/Y initialization in this diagnostic projection.
  // Production code/resource bindings and color decode are unmodified.
  let code = plan.source;
  const uvSlots = binding.program.inputs
    .map((input, slot) => [input, slot])
    .filter(([input]) => input.name === "uv0");
  for (const [, slot] of uvSlots) {
    code = code.replaceAll(
      `inputs.x[${slot}u] = vec4f(hit.uv0, 0.0, 0.0);`,
      `inputs.x[${slot}u] = vec4f(hit.uv0 + vec2f(test_footprint, 0.0), 0.0, 0.0);`
    );
    code = code.replaceAll(
      `inputs.y[${slot}u] = vec4f(hit.uv0, 0.0, 0.0);`,
      `inputs.y[${slot}u] = vec4f(hit.uv0 + vec2f(0.0, test_footprint), 0.0, 0.0);`
    );
  }
  const device = renderer.device,
    count = 4096,
    buffers = [];
  const buffer = (size, usage) => {
    const value = device.createBuffer({ size, usage });
    buffers.push(value);
    return value;
  };
  try {
    const constants = buffer(
      Math.max(4, plan.constants.byteLength),
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    device.queue.writeBuffer(constants, 0, plan.constants);
    const output = buffer(count * 4 * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const read = buffer(output.size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ);
    const pages = renderer.graphics.texture_residency_if_created.evidence().virtual.pages;
    const feedbackLayout = virtualTextureFeedbackLayout(pages);
    const feedback = buffer(feedbackLayout.bytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    device.queue.writeBuffer(
      feedback,
      0,
      new Uint32Array([
        1,
        pages,
        1,
        pages,
        0,
        0,
        feedbackLayout.wanted,
        feedbackLayout.used,
        feedbackLayout.union,
        feedbackLayout.queue
      ])
    );
    const module = device.createShaderModule({
      code: `
${VIRTUAL_TEXTURE_FEEDBACK_WGSL}
var<private> test_footprint: f32;
@group(0) @binding(0) var<storage, read> values: array<f32>;
@group(0) @binding(1) var<storage, read_write> output: array<vec4f>;
fn native_material_constant(base: u32, slot: u32) -> f32 { return values[base + slot]; }
${code}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= ${count}u { return; }
  var hit: WorldRayMaterialInputs;
  hit.uv0 = (vec2f(f32(id.x & 63u), f32(id.x >> 6u)) + vec2f(0.5)) / 64.0;
  hit.color = vec4f(1.0);
  for (var mode = 0u; mode < 4u; mode++) {
    test_footprint = array<f32, 4>(0.0, 0.001, 0.25, 1.0)[mode];
    output[id.x * 4u + mode] = vec4f(world_ray_material(vec4u(0u, 0u, 0u, 7u), hit), world_ray_alpha_0(0u, hit));
  }
}`
    });
    const errors = (await module.getCompilationInfo()).messages.filter((value) => value.type === "error");
    if (errors.length)
      throw new Error(
        JSON.stringify(errors.map((value) => ({ message: value.message, line: value.lineNum })))
      );
    const layouts = [
      device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: 4, buffer: { type: "read-only-storage" } },
          { binding: 1, visibility: 4, buffer: { type: "storage" } }
        ]
      }),
      ...[1, 2, 3].map((group) =>
        device.createBindGroupLayout({
          entries:
            group === 3
              ? plan.layoutEntries
              : group === 2
                ? [{ binding: 1, visibility: 4, buffer: { type: "storage" } }]
                : []
        })
      )
    ];
    const pipeline = await device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: layouts }),
      compute: { module, entryPoint: "main" }
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: layouts[0],
        entries: [
          { binding: 0, resource: { buffer: constants } },
          { binding: 1, resource: { buffer: output } }
        ]
      })
    );
    for (let group = 1; group < 4; group++)
      pass.setBindGroup(
        group,
        device.createBindGroup({
          layout: layouts[group],
          entries:
            group === 3 ? plan.entries : group === 2 ? [{ binding: 1, resource: { buffer: feedback } }] : []
        })
      );
    pass.dispatchWorkgroups(count / 64);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, read, 0, output.size);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const data = new Float32Array(read.getMappedRange());
    const modes = [];
    for (let mode = 0; mode < 4; mode++) {
      const mean = [0, 0, 0],
        maximum = [0, 0, 0];
      let alpha = 0;
      for (let pixel = 0; pixel < count; pixel++) {
        for (let channel = 0; channel < 3; channel++) {
          const value = data[(pixel * 4 + mode) * 4 + channel];
          if (!Number.isFinite(value) || value < 0)
            throw new Error("Premultiplied VT color became nonfinite/negative");
          mean[channel] += value / count;
          maximum[channel] = Math.max(maximum[channel], value);
        }
        alpha += data[(pixel * 4 + mode) * 4 + 3] / count;
      }
      modes.push({ footprint: [0, 0.001, 0.25, 1][mode], mean, maximum, meanCoverageAlpha: alpha });
    }
    read.unmap();
    return { samples: count, modes, sameSampleDenominator: true, virtual: plan.virtualTextures };
  } finally {
    for (const value of buffers) value.destroy();
  }
}
