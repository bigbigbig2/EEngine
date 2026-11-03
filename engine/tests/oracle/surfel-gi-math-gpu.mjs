import assert from "node:assert/strict";
import { SURFEL_MSME_WGSL } from "../../.test-dist/shaders/surfel_msme.js";
import { SURFEL_SAMPLING_WGSL } from "../../.test-dist/shaders/surfel_sampling.js";
import { SURFEL_RADIAL_DEPTH_WGSL } from "../../.test-dist/shaders/surfel_radial_depth.js";
import { SURFEL_GI_ABI_WGSL } from "../../.test-dist/render/gi/surfel/SurfelGiAbi.js";
import { WORLD_RAY_ABI_WGSL } from "../../.test-dist/render/rayquery/WorldRayAbi.js";
import {
  msme,
  signalCases,
  decode,
  jacobian,
  guidingMass,
  guidedSample,
  guidingPdf,
  guidingUpdate,
  radialUpdate,
  radialVisibility
} from "./reference/surfel-webgiya.mjs";

export async function runSurfelGiMathGpu(device) {
  const cases = signalCases(),
    steps = cases[0].values.length;
  const input = Float32Array.from(cases.flatMap((c) => c.values.flatMap((v) => [...v, 4])));
  const allocated = [];
  const buffer = (label, size, usage) => {
    const b = device.createBuffer({ label, size, usage });
    allocated.push(b);
    return b;
  };
  const source = buffer(
    "Surfel oracle/input",
    input.byteLength + 16,
    GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  );
  // Every intermediate MSME state + mapping/sampling/radial/guiding state.
  const sequenceWords = cases.length * steps * 12,
    rowWords = 112,
    rows = 64;
  const output = buffer(
    "Surfel oracle/output",
    (sequenceWords + rowWords * rows + 16) * 4,
    GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
  );
  const read = buffer(
    "Surfel oracle/readback",
    output.size,
    GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  );
  try {
    device.queue.writeBuffer(source, 0, input);
    device.queue.writeBuffer(
      source,
      input.byteLength,
      new Uint32Array([0x7fc00000, 0x7f800000, 0x3f800000, 0])
    );
    const code = `
${SURFEL_GI_ABI_WGSL}
${WORLD_RAY_ABI_WGSL}
${SURFEL_MSME_WGSL}
${SURFEL_SAMPLING_WGSL}
${SURFEL_RADIAL_DEPTH_WGSL}
@group(0) @binding(0) var<storage, read> signals: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> output: array<f32>;
fn write3(at: u32, value: vec3f) {
  output[at] = value.x; output[at + 1u] = value.y; output[at + 2u] = value.z;
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x < ${cases.length}u) {
    var state = MSMEData(vec3f(0.0), vec3f(0.0), 1.0, vec3f(1.0), 1.0);
    for (var step = 0u; step < ${steps}u; step++) {
      let v = signals[id.x * ${steps}u + step];
      state = surfel_msme_update(v.xyz, state, f32(step), v.w);
      let at = (id.x * ${steps}u + step) * 12u;
      write3(at, state.mean); output[at + 3u] = f32(step + 1u);
      write3(at + 4u, state.shortMean); output[at + 7u] = state.vbbr;
      write3(at + 8u, state.variance); output[at + 11u] = state.inconsistency;
    }
  }
  if (id.x < ${rows}u) {
    let at = ${sequenceWords}u + id.x * ${rowWords}u;
    let uv = (vec2f(f32(id.x % 8u), f32(id.x / 8u)) + 0.5) / 8.0;
    let direction = hemiOctSquareDecode(uv);
    write3(at, direction); output[at + 3u] = hemiOctJacobian(uv);
    var g: SurfelGuiding;
    for (var i = 0u; i < 64u; i++) { g[i] = f32(i + 1u) / 64.0; }
    for (var y = 0u; y < 8u; y++) {
      for (var x = 0u; x < 8u; x++) { g[64u + y] += g[y * 8u + x]; }
    }
    var mass = slgGetTotalMass(&g);
    let u = vec4f(uv, f32(id.x + 1u) / 65.0, select(0.95, 0.1, id.x % 2u == 0u));
    let sample = sampleGuidedDirection(&g, mass, 0.9, u);
    write3(at + 4u, sample.dirLocal); output[at + 7u] = pdfSLG(&g, sample.uv, mass);
    output[at + 8u] = sample.uv.x; output[at + 9u] = sample.uv.y;
    mass += slgUpdateFromSample(&g, sample.uv, 3.0);
    output[at + 10u] = mass; output[at + 11u] = slgGetTotalMass(&g);
    for (var i = 0u; i < 72u; i++) { output[at + 12u + i] = g[i]; }
    var tile: SurfelRadialTile;
    for (var i = 0u; i < 16u; i++) {
      let bin_uv = (vec2f(f32(i % 4u), f32(i / 4u)) + 0.5) / 4.0;
      update_surfel_depth2(&tile, bin_uv, 0.25 + f32(i) / 16.0, hemiOctSquareDecode(bin_uv));
      update_surfel_depth2(&tile, bin_uv, 0.5, hemiOctSquareDecode(bin_uv));
    }
    let m = linear_sample_radial_depth(&tile, uv);
    for (var i = 0u; i < 4u; i++) { output[at + 84u + i] = m[i]; }
    let point = point_sample_radial_depth(&tile, uv);
    for (var i = 0u; i < 4u; i++) { output[at + 88u + i] = point[i]; }
    output[at + 92u] = compute_surfel_depth_weight(m, 0.8, 0.3, 1.2, 0.2, 0.25, 0.15);
    output[at + 93u] = compute_surfel_depth_weight(vec4f(0.0), 20.0, 0.0, 1.2, 0.2, 0.25, 0.15);
    let noise = surfel_noise_coord(id.x, 1234u, 1u);
    output[at + 94u] = f32(noise.x); output[at + 95u] = f32(noise.y);
    output[at + 96u] = f32(surfel_sample_count(id.x, 0.4, 4u));
    output[at + 97u] = surfel_guiding_probability(id.x, 1.0);
  }
  if (id.x == 0u) {
    let invalid_input = signals[${cases.length * steps}u];
    let nan = invalid_input.x;
    let inf = invalid_input.y;
    let at = ${sequenceWords + rows * rowWords}u;
    output[at] = select(0.0, 1.0, surfel_msme_finite3(vec3f(nan, 0.0, 0.0)));
    output[at + 1u] = select(0.0, 1.0, surfel_msme_finite3(vec3f(inf, 0.0, 0.0)));
    output[at + 2u] = select(0.0, 1.0, surfel_msme_finite3(vec3f(1e20, 0.0, 0.0)));
  }
}`;
    const module = device.createShaderModule({ label: "Surfel GI/donor math oracle", code });
    const compilation = await module.getCompilationInfo();
    assert.deepEqual(
      compilation.messages.filter((m) => m.type === "error").map((m) => m.message),
      []
    );
    const pipeline = await device.createComputePipelineAsync({
      label: "Surfel GI/donor math oracle",
      layout: "auto",
      compute: { module, entryPoint: "main" }
    });
    const encoder = device.createCommandEncoder(),
      pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [source, output].map((buffer, binding) => ({ binding, resource: { buffer } }))
      })
    );
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, read, 0, read.size);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(read.getMappedRange());
    let maxRelativeMsme = 0,
      maxAbsoluteRadial = 0;
    const near = (actual, expected, label, abs = 2e-5, rel = 5e-5) => {
      assert.ok(Number.isFinite(actual), `${label}: nonfinite ${actual}`);
      const error = Math.abs(actual - expected);
      assert.ok(
        error <= abs + rel * Math.abs(expected),
        `${label}: ${actual} != ${expected} (error ${error})`
      );
      return error;
    };
    for (let c = 0; c < cases.length; c++) {
      let previous = [0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1];
      for (let step = 0; step < steps; step++) {
        const signal = Array.from(input.subarray((c * steps + step) * 4, (c * steps + step) * 4 + 3));
        // Freeze the actual previous f32 state for every transition. Comparing an
        // unrounded 192-step f64 recurrence to f32 subtractive HDR variance tests
        // different input states, not the donor update function.
        const state = msme(previous, signal, 4);
        const actualState = Array.from(values.subarray((c * steps + step) * 12, (c * steps + step + 1) * 12));
        for (let channel = 0; channel < 12; channel++) {
          const actual = actualState[channel];
          let expected = state[channel];
          if (step >= 32 && channel >= 8 && channel < 11) {
            const k = channel - 8;
            const f = Math.fround;
            const deviation = f(Math.sqrt(f(Math.max(f(1e-5), previous[8 + k]))));
            const threshold = f(f(f(0.1) + previous[4 + k]) + f(deviation * 8));
            const y = Math.min(signal[k], threshold);
            // The variance recurrence consumes the rounded short mean. This
            // substitution checks its own downstream transition independently.
            const product = f(f(y - previous[4 + k]) * f(y - actualState[4 + k]));
            expected = Math.max(0, f(f(previous[channel] * f(0.95)) + f(product * f(0.05))));
          }
          const error = near(actual, expected, `${cases[c].name}/${step}/${channel}`, 2e-4, 3e-4);
          maxRelativeMsme = Math.max(maxRelativeMsme, error / Math.max(1, Math.abs(state[channel])));
        }
        previous = actualState;
      }
    }
    for (let row = 0; row < rows; row++) {
      const at = sequenceWords + row * rowWords,
        uv = [((row % 8) + 0.5) / 8, (Math.floor(row / 8) + 0.5) / 8];
      decode(uv).forEach((x, i) => near(values[at + i], x, `decode/${row}/${i}`));
      near(values[at + 3], jacobian(uv), `Jacobian/${row}`);
      const g = Array.from({ length: 72 }, (_, i) => (i < 64 ? (i + 1) / 64 : 0));
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) g[64 + y] += g[y * 8 + x];
      const sample = guidedSample(g, guidingMass(g), 0.9, [
        ...uv,
        (row + 1) / 65,
        row % 2 === 0 ? 0.1 : 0.95
      ]);
      sample.direction.forEach((x, i) => near(values[at + 4 + i], x, `guided direction/${row}/${i}`));
      near(values[at + 7], guidingPdf(g, guidingMass(g), sample.uv), `guided pdf/${row}`);
      guidingUpdate(g, sample.uv, 3);
      for (let i = 0; i < 72; i++) near(values[at + 12 + i], g[i], `guiding update/${row}/${i}`);
      near(values[at + 10], guidingMass(g), `mass incremental/${row}`);
      near(values[at + 11], guidingMass(g), `mass row sum/${row}`);
      const tile = Array.from({ length: 16 }, (_, i) =>
        radialUpdate(radialUpdate([0, 0, 0, 0], 0.25 + i / 16), 0.5)
      );
      const p = uv.map((x) => x * 4 - 0.5),
        base = p.map(Math.floor),
        f = p.map((x, i) => x - base[i]);
      const m = [0, 0, 0, 0];
      for (let y = 0; y < 2; y++)
        for (let x = 0; x < 2; x++) {
          const ix = Math.max(0, Math.min(3, base[0] + x)),
            iy = Math.max(0, Math.min(3, base[1] + y));
          const weight = (x ? f[0] : 1 - f[0]) * (y ? f[1] : 1 - f[1]);
          for (let c = 0; c < 4; c++) m[c] += tile[iy * 4 + ix][c] * weight;
        }
      const point = tile[Math.min(3, Math.floor(uv[1] * 4)) * 4 + Math.min(3, Math.floor(uv[0] * 4))];
      m.forEach((x, i) => near(values[at + 84 + i], x, `radial bilinear/${row}/${i}`));
      point.forEach((x, i) => near(values[at + 88 + i], x, `radial point/${row}/${i}`));
      maxAbsoluteRadial = Math.max(
        maxAbsoluteRadial,
        near(values[at + 92], radialVisibility(m, 0.8, 0.3), `MSM4/${row}`, 5e-4, 0)
      );
      assert.equal(values[at + 93], 1, "open radial bin");
      const seq = (Math.imul(1234 + 65536, 4099) + Math.imul(row, 7919)) & 1048575;
      assert.equal(values[at + 94], seq & 1023);
      assert.equal(values[at + 95], seq >>> 10);
      assert.equal(values[at + 96], row <= 4 ? 32 : 16);
      near(values[at + 97], 0.9 * Math.min(row / 16, 1), `guide ramp/${row}`);
    }
    assert.deepEqual(
      Array.from(values.subarray(sequenceWords + rows * rowWords, sequenceWords + rows * rowWords + 3)),
      [0, 0, 1]
    );
    read.unmap();
    return {
      signalFamilies: cases.map((c) => c.name),
      intermediateStates: cases.length * steps,
      samplingRadialCases: rows,
      maxRelativeMsme,
      maxAbsoluteRadial
    };
  } finally {
    for (const b of allocated) b.destroy();
  }
}
