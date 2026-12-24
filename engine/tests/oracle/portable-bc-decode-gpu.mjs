import assert from "node:assert/strict";
import { PORTABLE_BC_DECODE_WGSL } from "../../.test-dist/shaders/gpu_bc_encoder/portable_bc_decode.js";

export async function runPortableBcDecodeGpu(device) {
  const resources = [];
  const track = (value) => { resources.push(value); return value; };
  const blockCount = 64;
  const width = blockCount * 4;
  const height = 4;
  const outputBytes = width * height * 8 * 4;
  const evidence = [];
  let seed = 0x28f52e91;
  const word = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };
  try {
    for (const [format, lanes, decoder] of [
      ["bc4-r-unorm", 2, "vec4f(bc4_decode(data.xy, texel), 0.0, 0.0, 1.0)"],
      ["bc5-rg-unorm", 4, "vec4f(bc4_decode(data.xy, texel), bc4_decode(data.zw, texel), 0.0, 1.0)"],
      ["bc7-rgba-unorm", 4, "bc7_decode(data, texel)"]
    ]) {
      const words = new Uint32Array(blockCount * lanes);
      for (let i = 0; i < words.length; i++) words[i] = word();
      if (format.startsWith("bc7")) {
        for (let block = 0; block < blockCount; block++) {
          const mode = block % 8;
          words[block * lanes] = (words[block * lanes] & ~((2 << mode) - 1)) | (1 << mode);
        }
      }
      const texture = track(device.createTexture({ size: [width, height], format,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST }));
      device.queue.writeTexture({ texture }, words, { bytesPerRow: words.byteLength }, [width, height]);
      const input = track(device.createBuffer({ size: words.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }));
      device.queue.writeBuffer(input, 0, words);
      const output = track(device.createBuffer({ size: outputBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC }));
      const readback = track(device.createBuffer({ size: outputBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }));
      const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: {
        module: device.createShaderModule({ code: `
${PORTABLE_BC_DECODE_WGSL}
@group(0) @binding(0) var<storage, read> blocks: array<vec${lanes}u>;
@group(0) @binding(1) var compressed: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> out: array<vec4f>;
@compute @workgroup_size(8, 4)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let base = (id.x + id.y * ${width}u) * 2u;
  let data = blocks[id.x >> 2u];
  let texel = (id.x & 3u) + id.y * 4u;
  out[base] = ${decoder};
  out[base + 1u] = textureLoad(compressed, vec2i(id.xy), 0);
}
` }), entryPoint: "main"
      } });
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: { buffer: input } },
        { binding: 1, resource: texture.createView() },
        { binding: 2, resource: { buffer: output } }
      ] }));
      pass.dispatchWorkgroups(width / 8, 1);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, 0, outputBytes);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const rgba = new Float32Array(readback.getMappedRange());
      let maxAbs = 0;
      let worst = null;
      let maxCanonicalError = 0;
      let violations = 0;
      for (let i = 0; i < rgba.length; i += 8) {
        for (let c = 0; c < 4; c++) {
          const delta = Math.abs(rgba[i + c] - rgba[i + 4 + c]);
          assert.ok(Number.isFinite(delta), `${format} produced a non-finite texel`);
          if (delta > maxAbs) { maxAbs = delta; worst = { texel: i / 8, c, portable: rgba[i + c], hardware: rgba[i + 4 + c] }; }
          if (format.startsWith("bc7")) {
            violations += Number(delta > 1e-6);
            continue;
          }
          if (c >= (format.startsWith("bc4") ? 1 : 2)) {
            violations += Number(delta !== 0 || rgba[i + c] !== Number(c === 3));
            continue;
          }
          const x = i / 8 % width;
          const y = Math.floor(i / 8 / width);
          const at = Math.floor(x / 4) * lanes + c * 2;
          const a = words[at] & 255;
          const b = (words[at] >>> 8) & 255;
          const block = BigInt(words[at]) | (BigInt(words[at + 1]) << 32n);
          const index = Number((block >> BigInt(16 + (x % 4 + y * 4) * 3)) & 7n);
          const ramp = a > b ? [a, b, ...Array.from({ length: 6 }, (_, k) => (a * (6-k) + b * (1+k)) / 7)]
            : [a, b, ...Array.from({ length: 4 }, (_, k) => (a * (4-k) + b * (1+k)) / 5), 0, 255];
          maxCanonicalError = Math.max(maxCanonicalError, Math.abs(rgba[i + c] - ramp[index] / 255));
          // D3D11.3 functional spec §19.5.2, §19.5.9/11: interpolation latitude depends on endpoints.
          const exact = index < 2 || ramp[index] === 0 || ramp[index] === 255;
          const hardwareTolerance = exact ? 1e-6 : 1 / 65535 + 0.03 * Math.abs(a - b) / 255 + 1e-6;
          violations += Number(delta > hardwareTolerance);
        }
      }
      readback.unmap();
      evidence.push({ format, blockCount, texels: width * height, maxAbs, maxCanonicalError, violations, worst });
      assert.ok(violations === 0 && maxCanonicalError <= 1e-6, JSON.stringify(evidence));
    }
    return { evidence };
  } finally {
    for (const item of resources) item.destroy();
  }
}
