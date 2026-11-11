import { ALPHA_HASH_WGSL } from "../../src/shaders/alpha_hash.ts";

// Independent CDF oracle: integrate the convolution of U(0,1-t), U(0,t).
function convolutionCdf(x, t) {
  if (t === 0 || t === 1) return x;
  const a = 1 - t,
    b = t;
  const positiveSquare = (value) => Math.max(0, value) ** 2;
  return (
    (positiveSquare(x) - positiveSquare(x - a) - positiveSquare(x - b) + positiveSquare(x - a - b)) /
    (2 * a * b)
  );
}

/** Minimal real GPU input -> output. Statistical tolerances cover finite hash
 * samples, not cross-device sin bit equality. Runs outside production frames. */
export async function verifyFoliageHash(device) {
  const count = 65536,
    stride = 12;
  const shader = device.createShaderModule({
    code: `${ALPHA_HASH_WGSL}
@group(0) @binding(0) var<storage, read_write> output: array<f32>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= ${count}u { return; }
  let i = id.x;
  let p = vec3f(f32(i & 255u) / 128.0 - 1.0, f32(i >> 8u) / 128.0 - 1.0,
    f32((i * 157u) & 65535u) / 32768.0 - 1.0);
  let domain = vec4f(0.0, 0.0, 0.0, 1.0);
  let seed = alpha_hash_instance_seed(7u, 2u);
  for (var mode = 0u; mode < 4u; mode++) {
    let footprint = exp2(-10.0 - f32(mode) * 0.25) / 0.3;
    output[i * ${stride}u + mode] = alpha_hash_threshold(p, vec3f(footprint, 0.0, 0.0),
      vec3f(0.0, footprint, 0.0), domain, 0.3, seed);
  }
  output[i * ${stride}u + 4u] = alpha_hash_point_threshold(p, domain, seed);
  output[i * ${stride}u + 5u] = alpha_hash_threshold(p, vec3f(0.0), vec3f(0.0), domain, 0.3, seed);
  output[i * ${stride}u + 6u] = alpha_hash_point_threshold(p, domain, alpha_hash_instance_seed(7u, 3u));
  output[i * ${stride}u + 7u] = alpha_hash_cdf(f32(i & 255u) / 255.0, 0.0);
  output[i * ${stride}u + 8u] = alpha_hash_cdf(f32(i & 255u) / 255.0, 0.1);
  output[i * ${stride}u + 9u] = alpha_hash_cdf(f32(i & 255u) / 255.0, 0.5);
  output[i * ${stride}u + 10u] = alpha_hash_cdf(f32(i & 255u) / 255.0, 0.9);
  output[i * ${stride}u + 11u] = alpha_hash_cdf(f32(i & 255u) / 255.0, 1.0);
}`
  });
  const info = await shader.getCompilationInfo();
  if (info.messages.some((message) => message.type === "error"))
    throw new Error(JSON.stringify(info.messages));
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module: shader, entryPoint: "main" }
  });
  const bytes = count * stride * 4;
  const output = device.createBuffer({
    size: bytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
  });
  const readback = device.createBuffer({
    size: bytes,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  const group = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: output } }]
  });
  const run = async () => {
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(count / 64);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, bytes);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(readback.getMappedRange().slice(0));
    readback.unmap();
    return values;
  };
  try {
    const values = await run(),
      repeat = await run();
    const accepted = Array.from({ length: 7 }, () => [0, 0, 0, 0, 0]);
    const alphas = [0, 0.1, 0.25, 0.5, 1];
    let changed = 0,
      maximumCdfError = 0;
    for (let i = 0; i < count; i++) {
      for (let mode = 0; mode < stride; mode++) {
        const value = values[i * stride + mode];
        if (!Number.isFinite(value) || value !== repeat[i * stride + mode])
          throw new Error("Hash nonfinite or unstable on the same GPU");
        if (mode < 7) {
          if (value < Math.fround(1e-5) || value > 1) throw new Error("Hash threshold outside profile");
          for (let a = 0; a < alphas.length; a++) accepted[mode][a] += Number(alphas[a] >= value);
        } else {
          const reference = convolutionCdf((i & 255) / 255, [0, 0.1, 0.5, 0.9, 1][mode - 7]);
          maximumCdfError = Math.max(maximumCdfError, Math.abs(value - reference));
        }
      }
      if (values[i * stride + 4] !== values[i * stride + 5])
        throw new Error("Zero footprint differs from finite finest-grid point profile");
      changed += Number(values[i * stride + 4] !== values[i * stride + 6]);
    }
    const rates = accepted.map((row) => row.map((value) => value / count));
    for (const row of rates)
      for (let a = 0; a < alphas.length; a++) {
        if (Math.abs(row[a] - alphas[a]) > 0.02)
          throw new Error(`Coverage distribution mismatch: ${JSON.stringify(rates)}`);
      }
    if (maximumCdfError > 2e-6 || changed < count * 0.95)
      throw new Error(`CDF/phase failure ${maximumCdfError}, ${changed}`);
    return {
      count,
      alphas,
      rates,
      maximumCdfError,
      changedInstancePhase: changed / count,
      sameDeviceRepeat: true
    };
  } finally {
    output.destroy();
    readback.destroy();
  }
}

export async function verifyFoliageMipCoverage(renderer) {
  const device = renderer.device;
  const residency = renderer.graphics.texture_residency_if_created;
  const entry = [...residency.entries.values()].find(
    (value) => value.product.source.directory.coverageProfile?.method === "mean-alpha-v1"
  );
  if (!entry) throw new Error("Mean-alpha source is not published");
  const allocation = entry.planes.find((value) => value.layout.format === "r8unorm");
  const texture = allocation.segment.texture;
  const count = 65536;
  const output = device.createBuffer({
    size: count * 5 * 8,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
  });
  const read = device.createBuffer({
    size: output.size,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const module = device.createShaderModule({
      code: `${ALPHA_HASH_WGSL}
@group(0) @binding(0) var alpha_texture: texture_2d_array<f32>;
@group(0) @binding(1) var alpha_sampler: sampler;
@group(0) @binding(2) var<storage, read_write> output: array<vec2f>;
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= ${count}u { return; }
  let uv = (vec2f(f32(id.x & 255u), f32(id.x >> 8u)) + vec2f(0.5)) / 256.0;
  let p = vec3f(uv * 2.0 - vec2f(1.0), f32((id.x * 157u) & 65535u) / 32768.0 - 1.0);
  let threshold = alpha_hash_threshold(p, vec3f(0.00123, 0.0, 0.0), vec3f(0.0, 0.00123, 0.0),
    vec4f(0.0, 0.0, 0.0, 1.0), 0.3, alpha_hash_instance_seed(7u, 2u));
  for (var mip = 0u; mip < 5u; mip++) {
    let alpha = textureSampleLevel(alpha_texture, alpha_sampler, uv, ${allocation.layer}, 12.0 + f32(mip) * 0.25).r;
    output[id.x * 5u + mip] = vec2f(alpha, select(0.0, 1.0, alpha >= threshold));
  }
}`
    });
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module, entryPoint: "main" }
    });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: texture.createView({ dimension: "2d-array" }) },
        {
          binding: 1,
          resource: device.createSampler({
            minFilter: "linear",
            magFilter: "linear",
            mipmapFilter: "linear",
            addressModeU: "repeat",
            addressModeV: "repeat"
          })
        },
        { binding: 2, resource: { buffer: output } }
      ]
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(count / 64);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, read, 0, output.size);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const data = new Float32Array(read.getMappedRange());
    const reports = [];
    for (let mip = 0; mip < 5; mip++) {
      let mean = 0,
        accepted = 0;
      for (let sample = 0; sample < count; sample++) {
        mean += data[(sample * 5 + mip) * 2];
        accepted += data[(sample * 5 + mip) * 2 + 1];
      }
      mean /= count;
      accepted /= count;
      if (Math.abs(mean - accepted) > 0.02 || accepted < 0.2)
        throw new Error(`Fractional mip coverage disappeared at ${12 + mip * 0.25}`);
      reports.push({ lod: 12 + mip * 0.25, mean, accepted });
    }
    read.unmap();
    return { samples: count, identity: entry.product.identity, reports };
  } finally {
    output.destroy();
    read.destroy();
  }
}
