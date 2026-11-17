import assert from "node:assert/strict";
import { giRadianceWgsl } from "../../../.test-dist/shaders/gi_radiance.js";
import { geometryQueryPipelines } from "../../../.test-dist/gpu/GeometryQueryPipelines.js";
import { decodeFloat16, encodeFloat16 } from "../../../.test-dist/core/Float16.js";

// Independent f64 discrete transport oracle. Exercises the actual production
// gather_hits + update entries across 3 workgroups, including packed roundoff.
export async function verifyGiRadianceMath(device) {
  const buffers = [];
  const allocate = (size, uniform = false) => {
    const b = device.createBuffer({
      size: Math.max(16, size),
      usage:
        (uniform ? GPUBufferUsage.UNIFORM : GPUBufferUsage.STORAGE) |
        GPUBufferUsage.COPY_SRC |
        GPUBufferUsage.COPY_DST,
    });
    buffers.push(b);
    return b;
  };
  const read = async (b) => {
    const stage = device.createBuffer({
      size: b.size,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const e = device.createCommandEncoder();
    e.copyBufferToBuffer(b, 0, stage, 0, b.size);
    device.queue.submit([e.finish()]);
    await stage.mapAsync(GPUMapMode.READ);
    const v = new Uint32Array(stage.getMappedRange()).slice();
    stage.unmap();
    stage.destroy();
    return v;
  };
  const count = 130,
    frame = allocate(64, true),
    surface = allocate(count * 112),
    hits = allocate(count * 3 * 128),
    gather = allocate(count * 3 * 16),
    direct = allocate(count * 16),
    control = allocate(64),
    previousPublication = allocate(16),
    previous = allocate(count * 32),
    candidate = allocate(count * 32),
    schedule = allocate(16 + count * 12),
    geometry = allocate(128),
    address = allocate(16, true);
  const code = giRadianceWgsl(false, false),
    storage = (binding, write = false) => ({
      binding,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: write ? "storage" : "read-only-storage" },
    }),
    uniform = (binding) => ({ binding, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } });
  const entries = {
    gather_hits: [
      [uniform(0)],
      [storage(4), storage(5, true), storage(7, true), storage(10)],
      [],
      [uniform(0), storage(1), storage(2)],
    ],
    update: [
      [uniform(0)],
      [
        storage(0),
        storage(1, true),
        storage(2, true),
        storage(5, true),
        storage(6, true),
        storage(7, true),
        storage(11, true),
      ],
      [],
      [],
    ],
  };
  const resources = [
    new Map([[0, frame]]),
    new Map([
      [0, previous],
      [1, candidate],
      [2, surface],
      [4, hits],
      [5, gather],
      [6, direct],
      [7, control],
      [10, previousPublication],
      [11, schedule],
    ]),
    new Map(),
    new Map([
      [0, address],
      [1, previous],
      [2, geometry],
    ]),
  ];
  const pipelines = {},
    groups = {};
  for (const name of ["gather_hits", "update"]) {
    pipelines[name] = await geometryQueryPipelines(device).prepare({
      label: `M4 production ${name} numeric oracle`,
      layout: { bindGroupLayouts: entries[name].map((entries) => ({ entries })) },
      compute: { module: { code }, entryPoint: name },
    });
    groups[name] = entries[name].map((entries, g) =>
      device.createBindGroup({
        layout: pipelines[name].getBindGroupLayout(g),
        entries: entries.map((e) => ({
          binding: e.binding,
          resource: { buffer: resources[g].get(e.binding) },
        })),
      }),
    );
  }
  const run = async (fetch = false) => {
    const e = device.createCommandEncoder();
    e.clearBuffer(control);
    for (const name of fetch ? ["gather_hits", "update"] : ["update"]) {
      const p = e.beginComputePass();
      p.setPipeline(pipelines[name]);
      groups[name].forEach((g, i) => p.setBindGroup(i, g));
      p.dispatchWorkgroups(Math.ceil((count * (name === "gather_hits" ? 3 : 1)) / 64));
      p.end();
    }
    device.queue.submit([e.finish()]);
    await device.queue.onSubmittedWorkDone();
    return read(candidate);
  };
  const pack = (v, confidence = 0) =>
    new Uint32Array([
      encodeFloat16(v) | (encodeFloat16(v) << 16),
      encodeFloat16(v) | (encodeFloat16(confidence) << 16),
    ]);
  const half = (v) => decodeFloat16(encodeFloat16(v));
  const frameBytes = new ArrayBuffer(64),
    fu = new Uint32Array(frameBytes),
    ff = new Float32Array(frameBytes);
  fu.set([0, count, count, 7, 1, 0, 0, 0, 0, 0, count, 0]);
  ff.set([0.22, 1, 1e6, 0], 12);
  device.queue.writeBuffer(frame, 0, frameBytes);
  device.queue.writeBuffer(geometry, 16, new Uint32Array([1]));
  device.queue.writeBuffer(address, 0, new Uint32Array([0, 0, 0, count]));
  const scheduleWords = new Uint32Array(schedule.size / 4);
  scheduleWords[0] = count;
  for (let i = 0; i < count; i++) scheduleWords[4 + i] = i;
  device.queue.writeBuffer(schedule, 0, scheduleWords);
  const surfaceBytes = new ArrayBuffer(count * 112),
    sf = new Float32Array(surfaceBytes);
  for (let i = 0; i < count; i++) {
    sf[i * 28 + 7] = 1;
    sf.set([0.5, 0.5, 0.5], i * 28 + 12);
    sf.set([1, 1, 1], i * 28 + 16);
  }
  device.queue.writeBuffer(surface, 0, surfaceBytes);
  try {
    const seed = await run();
    for (let i = 0; i < count; i++) {
      assert.equal(decodeFloat16(seed[i * 8] & 65535), 1);
      assert.equal(seed[i * 8 + 7], 1);
      assert.equal(seed[i * 8 + 3], 0);
    }
    let expected = Array(count).fill(1),
      old = seed;
    const hitBytes = new ArrayBuffer(count * 3 * 128),
      hu = new Uint32Array(hitBytes),
      hf = new Float32Array(hitBytes);
    for (let i = 0; i < count; i++)
      for (let r = 0; r < 3; r++) {
        const at = (i * 3 + r) * 32;
        hu[at + 21] = 0;
        hu[at + 22] = (i + 1 + r) % count;
        hu[at + 24] = 1;
        hf[at + 7] = 10;
      }
    device.queue.writeBuffer(hits, 0, hitBytes);
    for (let iteration = 0; iteration < 24; iteration++) {
      device.queue.writeBuffer(previous, 0, old);
      fu[4] = iteration + 2;
      fu[5] = 1;
      device.queue.writeBuffer(frame, 0, frameBytes);
      const next = await run(true),
        alpha = Math.max(0.22, 1 / (iteration + 1));
      expected = expected.map(
        (v, i) =>
          v * (1 - alpha) +
          (1 +
            (0.5 * (expected[(i + 1) % count] + expected[(i + 2) % count] + expected[(i + 3) % count])) / 3) *
            alpha,
      );
      for (let i = 0; i < count; i++) {
        const v = decodeFloat16(old[i * 8] & 65535),
          neighbours = [1, 2, 3].map((r) => decodeFloat16(old[((i + r) % count) * 8] & 65535));
        const oneStep = v * (1 - alpha) + (1 + (0.5 * neighbours.reduce((a, b) => a + b)) / 3) * alpha;
        const actual = decodeFloat16(next[i * 8] & 65535);
        // One representable half ULP below2 is 2^-10. Check every actual input
        // step separately, then the f64 recurrence's accumulated pack bound.
        assert.ok(
          Math.abs(actual - oneStep) <= 2 ** -10,
          `previous-only one-step iteration=${iteration} slot=${i}: ${actual}/${oneStep}`,
        );
        assert.ok(
          Math.abs(actual - expected[i]) <= 2 ** -10 * (iteration + 1),
          "independent accumulated quantization bound",
        );
      }
      old = next;
    }
    assert.ok(expected[0] > 1.9, "multiple bounces approach independent B=1/(1-rho)");
    // Unknown whole cohort, not a 2/3 renormalized hemisphere.
    device.queue.writeBuffer(previous, 0, old);
    const unknown = new Float32Array(count * 3 * 4);
    for (let i = 0; i < count; i++) unknown[i * 12 + 3] = 1;
    device.queue.writeBuffer(gather, 0, unknown);
    fu[4] = 26;
    device.queue.writeBuffer(frame, 0, frameBytes);
    assert.deepEqual(await run(), old, "one Unknown rejects complete surface cohort");
    // New light epoch never keeps the old bright value valid.
    fu[3] = 8;
    fu[5] = 0;
    device.queue.writeBuffer(frame, 0, frameBytes);
    sf.fill(0);
    for (let i = 0; i < count; i++) sf[i * 28 + 7] = 1;
    device.queue.writeBuffer(surface, 0, surfaceBytes);
    const dark = await run();
    for (let i = 0; i < count; i++) {
      assert.equal(dark[i * 8], 0);
      assert.equal(dark[i * 8 + 2], 8);
      assert.equal(dark[i * 8 + 7], 1);
    }
    // Constant environment contributes rho*L once; no second pi or sky term.
    fu[3] = 9;
    fu[5] = 1;
    device.queue.writeBuffer(frame, 0, frameBytes);
    for (let i = 0; i < count; i++) sf.set([0.5, 0.5, 0.5], i * 28 + 12);
    device.queue.writeBuffer(surface, 0, surfaceBytes);
    const initialized = new Uint32Array(count * 8);
    for (let i = 0; i < count; i++) {
      initialized[i * 8 + 2] = 9;
      initialized[i * 8 + 7] = 1;
    }
    device.queue.writeBuffer(previous, 0, initialized);
    const sky = new Float32Array(count * 3 * 4);
    for (let i = 0; i < count * 3; i++) sky.set([2, 2, 2, 0], i * 4);
    device.queue.writeBuffer(gather, 0, sky);
    const constant = await run();
    for (let i = 0; i < count; i++) assert.equal(decodeFloat16(constant[i * 8] & 65535), 1);
    // Three unequal surfaces, repeated over workgroups. alpha=1 isolates the
    // Jacobi transport operator; f64 fixed point has average Q/(1-average rho).
    const q=[1,2,.5],rho=[.2,.5,.8];
    fu[3]=11;fu[5]=0;ff[12]=1;
    for(let i=0;i<count;i++) {sf.set([rho[i%3],rho[i%3],rho[i%3]],i*28+12);sf.set([q[i%3],q[i%3],q[i%3]],i*28+16);}
    device.queue.writeBuffer(surface,0,surfaceBytes);device.queue.writeBuffer(frame,0,frameBytes);
    let unequal=await run(),reference=q.slice();
    for(let i=0;i<count;i++)for(let r=0;r<3;r++)hu[(i*3+r)*32+22]=(i%3+r)%3;
    device.queue.writeBuffer(hits,0,hitBytes);
    for(let iteration=0;iteration<24;iteration++) {
      device.queue.writeBuffer(previous,0,unequal);fu[5]=1;fu[4]=iteration+30;device.queue.writeBuffer(frame,0,frameBytes);
      const mean=reference.reduce((a,b)=>a+b)/3;reference=q.map((v,i)=>v+rho[i]*mean);
      unequal=await run(true);
      for(let i=0;i<count;i++)assert.ok(Math.abs(decodeFloat16(unequal[i*8]&65535)-reference[i%3])<=2**-8*(iteration+1),"independent unequal three-surface Jacobi");
    }
    const average=q.reduce((a,b)=>a+b)/3/(1-rho.reduce((a,b)=>a+b)/3);
    for(let i=0;i<3;i++)assert.ok(Math.abs(decodeFloat16(unequal[i*8]&65535)-(q[i]+rho[i]*average))<.015,"three-surface analytic fixed point");
    // HDR overflow is visible, never clamped to the largest half value.
    fu[3] = 10;
    fu[5] = 0;
    device.queue.writeBuffer(frame, 0, frameBytes);
    for (let i = 0; i < count; i++) sf.set([70000, 70000, 70000], i * 28 + 16);
    device.queue.writeBuffer(surface, 0, surfaceBytes);
    await run();
    assert.ok((await read(control))[0] & 2);
    ff[13] = 2;
    device.queue.writeBuffer(frame, 0, frameBytes);
    const scaled = await run();
    assert.equal((await read(control))[0], 0);
    for (let i = 0; i < count; i++)
      assert.ok(
        Math.abs(decodeFloat16(scaled[i * 8] & 65535) * 2 - 70000) <= 64,
        "explicit scene-linear scale preserves HDR without clamp",
      );
    return {
      surfaces: count,
      iterations: 24,
      independentLimit: 2,
      unknown: true,
      dark: true,
      constantEnvironment: true,
      hdrReject: true,
      hdrScale: true,
      unequalThreeSurface:true,
    };
  } finally {
    for (const b of buffers) b.destroy();
  }
}
