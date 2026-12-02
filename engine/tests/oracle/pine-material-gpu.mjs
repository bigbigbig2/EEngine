import assert from "node:assert/strict";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
import { LIGHTING_BRDF_TYPES_WGSL, LIGHTING_BRDF_MATH_WGSL } from "../../.test-dist/shaders/lighting_brdf.js";
import { Texture } from "../../.test-dist/texture/Texture.js";
import { TransparencyMode } from "../../.test-dist/material/enums.js";
import { attachPineNeedleTransmission } from "../../../tools/pine-forest-pipeline/needle-material.mjs";

/** Actual pine_twig image probes through the production native graph emitter and
 * direct BRDF, with independent f64 transmission/coverage checks. Image decoding
 * and full Renderer shadow/VT integration are deliberately outside this oracle.
 */
export async function runPineMaterialGpu(device) {
  const response = await fetch("/.local/pine-material-pilot/probes.json");
  assert(response.ok, "Missing authenticated real-image probes");
  const { edge, probes, images } = await response.json();
  const count = edge * edge, owned = [];
  // Match the native pilot's packed RGBA: source diffuse RGB and the separate
  // source Non-Color alpha share one image without changing either value.
  for (let i = 0; i < count; i++) probes.base[i * 4 + 3] = probes.alpha[i * 4];
  const material = new StandardMaterial();
  material.transparency_mode = TransparencyMode.AlphaTested;
  material.texture_albedo = new Texture();
  const maskTexture = new Texture();
  attachPineNeedleTransmission(material, maskTexture, { compensateCoverage: true });
  const graph = compileCanonicalMaterial(material).appearance;
  const program = lowerNativeMaterial(graph);
  assert(program.outputs.translucencyColor && program.outputs.translucencyWeight);
  const role = texture => {
    if (texture === material.texture_albedo) return "base";
    if (texture === maskTexture) return "mask";
    throw new Error("Unexpected material probe dependency");
  };
  const buffer = (label, data, usage) => {
    const resource = device.createBuffer({ label, size: Math.max(4, data.byteLength ?? data), usage });
    owned.push(resource);
    if (ArrayBuffer.isView(data)) device.queue.writeBuffer(resource, 0, data);
    return resource;
  };
  try {
    const constants = buffer("Pine native parameters", new Float32Array(program.constants), GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    const output = buffer("Pine lobe outputs", count * 8 * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const readback = buffer("Pine lobe observation", output.size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const textures = graph.samples.map(sample => {
      const texture = device.createTexture({ label: `Real pine ${role(sample.binding.texture)} point probes`,
        size: [edge, edge], format: "rgba32float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      owned.push(texture);
      device.queue.writeTexture({ texture }, new Float32Array(probes[role(sample.binding.texture)]),
        { bytesPerRow: edge * 16 }, [edge, edge]);
      return texture;
    });
    const source = `
const PI = 3.141592653589793;
const RECIPROCAL_PI = 0.3183098861837907;
const EPSILON = 0.000001;
fn saturate(x: f32) -> f32 { return clamp(x, 0.0, 1.0); }
struct GpuPrimitiveTypeTable { direction: vec3f, color: vec3f }
${LIGHTING_BRDF_TYPES_WGSL}
${LIGHTING_BRDF_MATH_WGSL}
@group(0) @binding(0) var<storage, read> parameters: array<f32>;
@group(0) @binding(1) var<storage, read_write> output: array<vec4f>;
fn native_material_constant(base: u32, slot: u32) -> f32 { return parameters[base + slot]; }
${graph.samples.map((_, i) => `
@group(0) @binding(${i + 2}) var image_${i}: texture_2d<f32>;
fn native_material_sample_${i}(base: u32, uv: vec2f, dx: vec2f, dy: vec2f) -> vec4f {
  return textureLoad(image_${i}, vec2i(clamp(uv * ${edge}.0, vec2f(0.0), vec2f(${edge - 1}.0))), 0);
}`).join("\n")}
${program.source}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= ${count}u { return; }
  var inputs: NativeMaterialInputs;
  ${program.inputs.map((input, i) => `inputs.center[${i}] = ${input.name === "vertexColor" ? "vec4f(1.0)" : `vec4f((vec2f(f32(id.x % ${edge}u), f32(id.x / ${edge}u)) + vec2f(0.5)) / ${edge}.0, 0.0, 0.0)`};
  inputs.x[${i}] = inputs.center[${i}]; inputs.y[${i}] = inputs.center[${i}];`).join("\n")}
  let values = native_material_evaluate(0u, inputs);
  var material: StandardMaterial;
  material.diffuse = vec3f(0.0);
  material.roughness = 0.8;
  material.energyCompensation = vec3f(1.0);
  material.translucency = vec3f(${program.outputs.translucencyColor.map(c => `values[${c}]`).join(", ")});
  material.translucencyWeight = clamp(values[${program.outputs.translucencyWeight[0]}], 0.0, 1.0);
  material.subsurfacePower = 12.0;
  material.subsurfaceThickness = 0.35;
  var geometry: SurfaceGeometry;
  geometry.shading_normal = vec3f(0.0, 0.0, 1.0);
  geometry.geometric_normal = geometry.shading_normal;
  geometry.view_direction = geometry.shading_normal;
  let back = prepare_direct_physical(normalize(vec3f(0.1, 0.0, -1.0)), geometry, material);
  var reflected: ReflectedLight;
  apply_direct_physical(vec3f(3.0), back, &reflected);
  output[id.x * 2u] = vec4f(reflected.diffuse, values[${program.outputs.alpha[0]}]);
  let front = prepare_direct_physical(normalize(vec3f(0.1, 0.0, 1.0)), geometry, material);
  var front_zero_vis: ReflectedLight;
  apply_direct_physical_visible(vec3f(3.0), 0.0, front, &front_zero_vis);
  output[id.x * 2u + 1u] = vec4f(front_zero_vis.diffuse, material.translucencyWeight);
}`;
    const module = device.createShaderModule({ label: "Pine production native lobe probe", code: source });
    assert.deepEqual((await module.getCompilationInfo()).messages.filter(m => m.type === "error"), []);
    const layout = device.createBindGroupLayout({ label: "Pine lobe inputs", entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "storage" } },
      ...textures.map((_, i) => ({ binding: i + 2, visibility: GPUShaderStage.COMPUTE,
        texture: { sampleType: "unfilterable-float" } }))
    ] });
    const pipeline = await device.createComputePipelineAsync({ label: "Pine production lobe probe",
      layout: device.createPipelineLayout({ label: "Pine probe layout", bindGroupLayouts: [layout] }),
      compute: { module, entryPoint: "main" } });
    const group = device.createBindGroup({ label: "Pine real image probes", layout, entries: [
      { binding: 0, resource: { buffer: constants } }, { binding: 1, resource: { buffer: output } },
      ...textures.map((t, i) => ({ binding: i + 2, resource: t.createView() }))
    ] });
    const encoder = device.createCommandEncoder({ label: "Pine material oracle" });
    const pass = encoder.beginComputePass({ label: "Pine native lobe evaluation" });
    pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.dispatchWorkgroups(Math.ceil(count / 64)); pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, output.size);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(readback.getMappedRange());
    let maximum = 0, alphaMaximum = 0, negativeControl = 0, lit = 0;
    const backDirLen = Math.sqrt(1.01);
    const noLBack = -1 / backDirLen;
    const voNegLBack = 1 / backDirLen;
    const thickness = 0.35;
    const power = 12.0;
    const forwardScatter = Math.pow(2, voNegLBack * power - power);
    const backScatter = Math.min(Math.max(noLBack * thickness + (1 - thickness), 0), 1) * 0.5;
    const expectedSubsurface = (backScatter + (1 - backScatter) * forwardScatter) * (1 - thickness);
    for (let i = 0; i < count; i++) {
      const denominator = Math.max(probes.alpha[i * 4], 1 / 255);
      const weight = Math.min(1, .4 * probes.mask[i * 4] / denominator);
      for (let c = 0; c < 3; c++) {
        const actual = values[i * 8 + c];
        const expected = probes.base[i * 4 + c] * weight * expectedSubsurface * 3 / Math.PI;
        assert(Number.isFinite(actual));
        maximum = Math.max(maximum, Math.abs(actual - expected));
        assert.equal(values[i * 8 + 4 + c], 0, "zero visibility must yield zero subsurface radiance");
        lit += Number(expected > .0001);
        const wrongWeight = Math.min(1, .4 * probes.alpha[i * 4] / denominator);
        negativeControl = Math.max(negativeControl, Math.abs(expected - probes.base[i * 4 + c] * wrongWeight * expectedSubsurface * 3 / Math.PI));
      }
      alphaMaximum = Math.max(alphaMaximum, Math.abs(values[i * 8 + 3] - probes.alpha[i * 4]));
      maximum = Math.max(maximum, Math.abs(values[i * 8 + 7] - weight));
    }
    readback.unmap();
    assert(maximum < 2e-6, `Native transmission error ${maximum}`);
    assert.equal(alphaMaximum, 0, "transmission must not modify source coverage");
    assert(lit > 100 && negativeControl > .01, "real inputs must distinguish independent mask from alpha");
    return { passed: true, count, maximum, alphaMaximum, negativeControl, lit, images, coverageCompensation: true,
      scope: "real-image sparse texels, production Canonical/native evaluator/direct BRDF; not full prototype Raster/VSM/BC qualification" };
  } finally {
    for (const resource of owned.reverse()) resource.destroy();
  }
}
