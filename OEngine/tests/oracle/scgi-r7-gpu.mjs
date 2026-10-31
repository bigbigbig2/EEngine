import assert from "node:assert/strict";
import { scgiGatherWgsl } from "../../.test-dist/shaders/scgi_gather.js";
import { planScgiGather } from "../../.test-dist/render/gi/ScgiGatherLayout.js";

async function readBuffer(device, source) {
  const read = device.createBuffer({
    size: source.size,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  });
  const encoder = device.createCommandEncoder();
  encoder.copyBufferToBuffer(source, 0, read, 0, source.size);
  device.queue.submit([encoder.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const data = read.getMappedRange().slice(0);
  read.unmap();
  read.destroy();
  return data;
}

export async function runScgiR7GpuOracle(device) {
  const resources = [];
  const buffer = (data, uniform = false) => {
    const value = device.createBuffer({
      size: data.byteLength,
      usage:
        GPUBufferUsage.COPY_SRC |
        GPUBufferUsage.COPY_DST |
        (uniform ? GPUBufferUsage.UNIFORM : GPUBufferUsage.STORAGE)
    });
    device.queue.writeBuffer(value, 0, data);
    resources.push(value);
    return value;
  };
  const results = [];
  try {
    for (const directions of [1, 7, 64, 256]) {
      const plan = planScgiGather(device.limits, 104, 40, 8, directions, directions * 13);
      const module = device.createShaderModule({ code: scgiGatherWgsl(plan, 0) });
      const compile = (entryPoint) =>
        device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint } });
      const compact = await compile("compact_probes"),
        count = await compile("probe_count"),
        rays = await compile("probe_rays"),
        project = await compile("project");
      const data = new Uint32Array(plan.probes * 40),
        f = new Float32Array(data.buffer);
      const work = buffer(new Uint32Array(plan.work.bytes / 4)),
        probes = buffer(data),
        previous = buffer(data);
      const params = new Uint32Array(92),
        pf = new Float32Array(params.buffer);
      params.set([104, 40, 52, 20]);
      params[8] = 17;
      pf.set([3, 0.9, 0.02, 0.1], 68);
      const uniform = buffer(params, true),
        batch = buffer(new Uint32Array((plan.batch * 80) / 4));
      const samples = buffer(new Float32Array(plan.directionBytes / 4));
      const group = (pipeline, entries) =>
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: entries.map(([binding, buffer]) => ({ binding, resource: { buffer } }))
        });
      const compactGroup = group(compact, [
          [3, probes],
          [21, work]
        ]),
        countGroup = group(count, [
          [0, uniform],
          [21, work]
        ]);
      const raysGroup = group(rays, [
        [0, uniform],
        [3, probes],
        [6, batch],
        [21, work]
      ]);
      const projectGroup = group(project, [
        [0, uniform],
        [3, probes],
        [4, previous],
        [8, samples],
        [21, work]
      ]);
      for (const occupancy of [0, 0.5, 1]) {
        for (let probe = 0; probe < plan.probes; probe++) {
          const at = probe * 40;
          data.fill(0, at, at + 40);
          f.set([probe, 1, 2], at + 12);
          f[at + 18] = 1;
          data[at + 37] = 0xffffffff;
          data[at + 39] = Number(occupancy === 1 || (occupancy === 0.5 && probe % 2 === 1));
        }
        device.queue.writeBuffer(probes, 0, data);
        const encoder = device.createCommandEncoder();
        encoder.clearBuffer(work);
        const pass = encoder.beginComputePass();
        pass.setPipeline(compact);
        pass.setBindGroup(0, compactGroup);
        pass.dispatchWorkgroups(Math.ceil(plan.probes / 64));
        pass.end();
        device.queue.submit([encoder.finish()]);
        const actualWork = new Uint32Array(await readBuffer(device, work));
        const expected = Array.from({ length: plan.probes }, (_, i) => i).filter((i) => data[i * 40 + 39]);
        const ids = [...actualWork.slice(plan.work.activeProbes, plan.work.activeProbes + actualWork[16])];
        assert.equal(actualWork[16], expected.length);
        assert.equal(actualWork[28], 0);
        assert.deepEqual(
          [...ids].sort((a, b) => a - b),
          expected,
          "GPU compact retains every valid logical probe exactly once"
        );
        let rayCount = 0,
          checked = 0;
        for (let first = 0; first < plan.probes; first += plan.probeBatch) {
          params[6] = first;
          params[7] = Math.min(plan.probeBatch, plan.probes - first) * directions;
          device.queue.writeBuffer(uniform, 0, params);
          const encoder = device.createCommandEncoder();
          let pass = encoder.beginComputePass();
          pass.setPipeline(count);
          pass.setBindGroup(0, countGroup);
          pass.dispatchWorkgroups(1);
          pass.end();
          device.queue.submit([encoder.finish()]);
          const info = new Uint32Array(await readBuffer(device, work));
          const n = Math.min(plan.probeBatch, Math.max(0, expected.length - first));
          assert.equal(info[17], n * directions);
          assert.equal(info[18], n);
          assert.equal(info[20], Math.ceil((n * directions) / 64));
          assert.equal(info[24], n);
          rayCount += info[17];
          if (n === 0) continue;
          const encoder2 = device.createCommandEncoder();
          pass = encoder2.beginComputePass();
          pass.setPipeline(rays);
          pass.setBindGroup(0, raysGroup);
          pass.dispatchWorkgroups(info[20]);
          pass.end();
          device.queue.submit([encoder2.finish()]);
          const rayBytes = await readBuffer(device, batch),
            ru = new Uint32Array(rayBytes),
            rf = new Float32Array(rayBytes);
          for (let lane = 0; lane < n * directions; lane++) {
            const probe = ids[first + Math.floor(lane / directions)];
            assert.equal(rf[lane * 12], probe);
            assert.equal(rf[lane * 12 + 7], 3);
            assert.ok(Math.abs(Math.hypot(...rf.slice(lane * 12 + 4, lane * 12 + 7)) - 1) < 2e-6);
            assert.equal(ru[lane * 12 + 8], lane);
            checked++;
          }
          // Nonconstant signed HDR stream, f64 fixed-N projection oracle.
          for (const magnitude of [1, 1e30]) {
            const input = new Float32Array(plan.directionBytes / 4),
              references = [];
            for (let p = 0; p < n; p++) {
              const reference = Array(12).fill(0);
              for (let sample = 0; sample < directions; sample++) {
                if (sample % 3 === 1) continue;
                const z = (sample + 0.5) / directions,
                  angle = sample * 2.399963229728653,
                  r = Math.sqrt(1 - z * z),
                  d = [r * Math.cos(angle), r * Math.sin(angle), z];
                const delta = [(sample % 2 ? -2 : 3) * magnitude, magnitude * 0.5, -magnitude];
                const pdf = 0.5 + z;
                input.set([...delta, 1, ...d, pdf], (p * directions + sample) * 8);
                const sh = [1 / Math.sqrt(4 * Math.PI), ...d.map((x) => x * Math.sqrt(3 / (4 * Math.PI)))];
                for (let term = 0; term < 4; term++)
                  for (let c = 0; c < 3; c++)
                    reference[term * 3 + c] +=
                      ((delta[c] * sh[term]) / (pdf * directions)) *
                      (term === 0 ? Math.PI : (2 * Math.PI) / 3);
              }
              references.push(reference);
            }
            device.queue.writeBuffer(samples, 0, input);
            const encoder3 = device.createCommandEncoder();
            pass = encoder3.beginComputePass();
            pass.setPipeline(project);
            pass.setBindGroup(0, projectGroup);
            pass.dispatchWorkgroups(n);
            pass.end();
            device.queue.submit([encoder3.finish()]);
            const result = new Float32Array(await readBuffer(device, probes));
            for (let p = 0; p < n; p++)
              for (let c = 0; c < 12; c++) {
                const value = result[ids[first + p] * 40 + c];
                assert.ok(Number.isFinite(value));
                assert.ok(
                  Math.abs(value - references[p][c]) / magnitude < 3e-6,
                  `cooperative fixedN/HDR D${directions} p${p} c${c}`
                );
              }
            if (occupancy === 1 && first === 0 && magnitude === 1e30) {
              const originalData = data.slice();
              let history;
              for (const factor of [1, 1.1, -0.5, 0, 4, 0.1]) {
                const input = new Float32Array(plan.directionBytes / 4);
                const reference = Array(12).fill(0);
                let second = 0,
                  accepted = 0;
                for (let p = 0; p < n; p++) {
                  for (let sample = 0; sample < directions; sample++) {
                    if (sample % 3 === 1) continue;
                    const z = (sample + 0.5) / directions;
                    const d = [Math.sqrt(1 - z * z), 0, z];
                    const delta = [factor * magnitude, -factor * magnitude * 0.3, factor * magnitude * 0.2];
                    input.set([...delta, 1, ...d, 0.5 + z], (p * directions + sample) * 8);
                    if (p !== 0) continue;
                    accepted++;
                    second += delta.reduce((sum, x) => sum + x * x, 0) / directions;
                    const sh = [
                      1 / Math.sqrt(4 * Math.PI),
                      ...d.map((x) => x * Math.sqrt(3 / (4 * Math.PI)))
                    ];
                    for (let term = 0; term < 4; term++)
                      for (let c = 0; c < 3; c++) {
                        reference[term * 3 + c] +=
                          ((delta[c] * sh[term]) / ((0.5 + z) * directions)) *
                          (term === 0 ? Math.PI : (2 * Math.PI) / 3);
                      }
                  }
                }
                let count = 1,
                  variance = second;
                if (history) {
                  count = Math.min(32, history.count + 1);
                  const alpha = Math.max(0.1, 1 / count);
                  const change = reference.reduce((sum, x, i) => sum + (x - history.coefficients[i]) ** 2, 0);
                  if (change <= Math.max(1e-8, (second + history.variance) * 16)) {
                    for (let c = 0; c < 12; c++)
                      reference[c] = history.coefficients[c] * (1 - alpha) + reference[c] * alpha;
                    variance = history.variance * (1 - alpha) + (second + change) * alpha;
                  } else count = 1;
                }
                data.fill(0);
                for (let p = 0; p < n; p++)
                  data[ids[first + p] * 40 + 37] = history ? ids[first + p] : 0xffffffff;
                params[9] = Number(Boolean(history));
                device.queue.writeBuffer(uniform, 0, params);
                device.queue.writeBuffer(probes, 0, data);
                device.queue.writeBuffer(samples, 0, input);
                const encoder = device.createCommandEncoder();
                const pass = encoder.beginComputePass();
                pass.setPipeline(project);
                pass.setBindGroup(0, projectGroup);
                pass.dispatchWorkgroups(n);
                pass.end();
                device.queue.submit([encoder.finish()]);
                const output = await readBuffer(device, probes),
                  f = new Float32Array(output);
                const at = ids[first] * 40,
                  scale = f[at + 35];
                for (let c = 0; c < 12; c++)
                  assert.ok(
                    Math.abs(f[at + c] - reference[c]) / magnitude < 6e-6,
                    `temporal signed HDR D${directions} factor${factor} lane${c}`
                  );
                assert.equal(f[at + 37], count);
                assert.ok(
                  Math.abs(f[at + 36] * scale * scale - variance) / (magnitude * magnitude) < 2e-5,
                  "rescaled physical variance"
                );
                const energy = reference.slice(0, 3).reduce((s, x) => s + x * x, 0);
                const confidence =
                  ((Math.min(1, count / 4) / (1 + variance / Math.max(1e-6, energy + variance / count))) *
                    accepted) /
                  directions;
                assert.ok(
                  Math.abs(f[at + 19] - confidence) < 3e-6,
                  "variance confidence preserves fixed-N acceptance"
                );
                device.queue.writeBuffer(previous, 0, output);
                history = { coefficients: reference, variance, count };
              }
              params[9] = 0;
              const zero = new Float32Array(data.length);
              for (let p = 0; p < n; p++) {
                zero[ids[first + p] * 40 + 35] = magnitude;
                zero[ids[first + p] * 40 + 37] = 1;
                data[ids[first + p] * 40 + 37] = ids[first + p];
              }
              const zeroSamples = new Float32Array(plan.directionBytes / 4);
              for (let sample = 0; sample < n * directions; sample++) {
                zeroSamples[sample * 8 + 3] = 1;
                zeroSamples[sample * 8 + 7] = 1;
              }
              params[9] = 1;
              device.queue.writeBuffer(uniform, 0, params);
              device.queue.writeBuffer(previous, 0, zero);
              device.queue.writeBuffer(probes, 0, data);
              device.queue.writeBuffer(samples, 0, zeroSamples);
              const zeroEncoder = device.createCommandEncoder();
              const zeroPass = zeroEncoder.beginComputePass();
              zeroPass.setPipeline(project);
              zeroPass.setBindGroup(0, projectGroup);
              zeroPass.dispatchWorkgroups(n);
              zeroPass.end();
              device.queue.submit([zeroEncoder.finish()]);
              const zeroResult = new Float32Array(await readBuffer(device, probes));
              for (let p = 0; p < n; p++) {
                const at = ids[first + p] * 40;
                assert.equal(
                  zeroResult[at + 19],
                  0.5,
                  "zero physical variance with an HDR history scale remains finite"
                );
                assert.equal(zeroResult[at + 36], 0);
              }
              params[9] = 0;
              data.set(originalData);
              device.queue.writeBuffer(probes, 0, data);
              device.queue.writeBuffer(uniform, 0, params);
            }
          }
        }
        assert.equal(rayCount, expected.length * directions);
        results.push({ directions, occupancy, active: ids.length, rayCount, checked });
      }
      // Deliberate corrupted queue count: preserve the real overflow failure,
      // never overwrite a neighboring request/mapping range.
      const poison = new Uint32Array(plan.work.bytes / 4);
      poison[16] = plan.probes;
      poison.fill(0xabababab, plan.work.activeProbes);
      data.fill(0);
      data[39] = 1;
      device.queue.writeBuffer(work, 0, poison);
      device.queue.writeBuffer(probes, 0, data);
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(compact);
      pass.setBindGroup(0, compactGroup);
      pass.dispatchWorkgroups(Math.ceil(plan.probes / 64));
      pass.end();
      device.queue.submit([encoder.finish()]);
      const overflow = new Uint32Array(await readBuffer(device, work));
      assert.equal(overflow[2], 1);
      assert.equal(overflow[28], 1);
      assert.ok(overflow.slice(plan.work.activeProbes).every((x) => x === 0xabababab));
    }
    return {
      results,
      compactWorkgroupSize: 64,
      projectWorkgroupSizes: [1, 8, 64, 64],
      completeDirections: true,
      signedHdr: true,
      scope: "real compact/count/ray/project kernels with independent inputs and f64 expectations"
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const resource of resources) resource.destroy();
  }
}
