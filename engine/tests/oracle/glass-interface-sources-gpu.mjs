import {
  GLASS_ENV_RADIANCE_WGSL, GLASS_INTERFACE_GGX_WGSL, GLASS_INTERFACE_SOURCE_WGSL,
  solidGlassTraceWgsl
} from "../../.test-dist/shaders/lighting/solid_glass_refraction.js";

export async function runGlassInterfaceSourcesGpu(device) {
  const resources = [];
  const make = (size, usage, data) => {
    const result = device.createBuffer({ size, usage: usage | GPUBufferUsage.COPY_DST });
    resources.push(result);
    if (data) device.queue.writeBuffer(result, 0, data);
    return result;
  };
  try {
    const compilation = await device.createShaderModule({ code: solidGlassTraceWgsl() }).getCompilationInfo();
    const errors = compilation.messages.filter(message => message.type === "error");
    if (errors.length) throw new Error(errors.map(error => error.message).join("; "));
    const module = device.createShaderModule({ code: `
      struct Env { faces: array<vec4f, 6>, sky_meta: vec4f }
      @group(0) @binding(0) var<uniform> env_cube: Env;
      @group(0) @binding(1) var<storage, read_write> output: array<vec4f>;
      @group(0) @binding(2) var<uniform> sun: vec4f;
      ${GLASS_ENV_RADIANCE_WGSL}
      ${GLASS_INTERFACE_GGX_WGSL}
      ${GLASS_INTERFACE_SOURCE_WGSL}
      @compute @workgroup_size(1)
      fn main() {
        let bt = vec3f(0.5, 0.25, 0.75);
        let ba = vec3f(0.8, 0.6, 0.4);
        let north = vec3f(0.0, 1.0, 0.0);
        let south = -north;
        let irradiance = glass_eval_cube_irradiance_709(north);
        output[0] = vec4f(glass_interface_diffuse_source(bt, ba, 0.5, 0.04, irradiance), 0.0);
        output[1] = vec4f(glass_interface_diffuse_source(bt, ba, 0.25, 0.08,
          glass_eval_cube_irradiance_709(south) + sun.xyz), 0.0);
        let sunlight = sun.xyz * glass_ggx_spec(north, north, north, 0.5, vec3f(0.04));
        output[2] = vec4f(glass_interface_reflect_source(bt, 0.04, glass_eval_cube_radiance_709(north), sunlight), 0.0);
        let sheet_r = glass_interface_sheet_reflectance(0.04, 1.0);
        output[3] = vec4f(sheet_r, (1.0 - 0.04) / (1.0 + 0.04), 0.0, 0.0);
      }
    ` });
    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
    const env = make(112, GPUBufferUsage.UNIFORM);
    const out = make(64, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const sun = make(16, GPUBufferUsage.UNIFORM);
    const read = make(64, GPUBufferUsage.MAP_READ);
    const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [env, out, sun].map(
      (buffer, binding) => ({ binding, resource: { buffer } })
    ) });
    const rgb = [2, 1, 0.5];
    const sunRgb = [6, 3, 2];
    const cases = [];
    for (const [mode, envRgb, lightRgb] of [["dark", [0, 0, 0], [0, 0, 0]],
      ["constant-environment", rgb, [0, 0, 0]], ["sun-only", [0, 0, 0], sunRgb]]) {
      const uniform = new Float32Array(28);
      for (let face = 0; face < 6; face++) uniform.set(envRgb, face * 4);
      device.queue.writeBuffer(env, 0, uniform);
      device.queue.writeBuffer(sun, 0, Float32Array.of(...lightRgb, 0));
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyBufferToBuffer(out, 0, read, 0, 64);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const values = new Float32Array(read.getMappedRange()).slice();
      read.unmap();
      const expected = [0.5, 0.25, 0.75].map((throughput, index) => {
        const reflectance = [0.8, 0.6, 0.4][index];
        return [throughput * reflectance * 0.96 * 0.5 * envRgb[index],
          throughput * reflectance * 0.92 * 0.75 * (envRgb[index] + lightRgb[index] / Math.PI),
          throughput * (0.04 * envRgb[index] + lightRgb[index] * 0.04 / (4 * Math.PI * 0.5 ** 4))];
      });
      for (let term = 0; term < 3; term++) {
        for (let channel = 0; channel < 3; channel++) {
          const value = values[term * 4 + channel];
          if (!Number.isFinite(value) || (mode === "dark" ? value !== 0 : Math.abs(value - expected[channel][term]) > 2e-6)) {
            throw new Error(`${mode} term ${term} channel ${channel}: ${value} vs ${expected[channel][term]}`);
          }
        }
      }
      if (Math.abs(values[12] + values[13] - 1) > 1e-7) throw new Error("Lossless sheet did not close");
      cases.push({ mode, back: values[0], nestedDiffuse: values[4], nestedReflect: values[8] });
    }
    return { cases, source: "production interface helpers and glass trace WGSL", sheetClosed: true };
  } finally {
    for (const resource of resources) resource.destroy();
  }
}
