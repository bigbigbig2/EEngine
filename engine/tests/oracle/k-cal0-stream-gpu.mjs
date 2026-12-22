import assert from "node:assert/strict";

// K-CAL0 empirical hardware Roofline calibration oracle (M0 §2.2):
// Measures sustained WebGPU DRAM bandwidth (STREAM Copy & Triad on buffers >> L2 cache),
// FP32 FMA throughput, and SFU/pipe_xu throughput using unquantized GPU timestamp queries,
// with checksum readbacks to prevent compiler dead-code elimination.

const COPY_VEC4_COUNT = 4 * 1024 * 1024; // 4M vec4f = 64 MiB read + 64 MiB write = 128 MiB/dispatch
const TRIAD_VEC4_COUNT = 3 * 1024 * 1024; // 3M vec4f = 48 MiB x 3 (read B, read C, write A) = 144 MiB/dispatch
const COMPUTE_THREADS = 262_144; // 4096 workgroups x 64 threads
const WG_SIZE = 64;
const WARMUP_TRIALS = 4;
const TIMED_TRIALS = 16;

const STREAM_COPY_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read> src_buf: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> dst_buf: array<vec4f>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  // Coalesced grid-stride vec4f reads/writes: warp threads 0..31 hit 512 contiguous bytes (100% sector efficiency).
  let n = arrayLength(&src_buf);
  let stride = n >> 2u;
  let i = gid.x;
  if (i < stride) {
    dst_buf[i] = src_buf[i];
    dst_buf[i + stride] = src_buf[i + stride];
    dst_buf[i + stride * 2u] = src_buf[i + stride * 2u];
    dst_buf[i + stride * 3u] = src_buf[i + stride * 3u];
  }
}
`;

const STREAM_TRIAD_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read> b_buf: array<vec4f>;
@group(0) @binding(1) var<storage, read> c_buf: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> a_buf: array<vec4f>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  // Coalesced grid-stride vec4f Triad: A = B + k * C across 4 contiguous quarters.
  let n = arrayLength(&a_buf);
  let stride = n >> 2u;
  let i = gid.x;
  let k = vec4f(1.000123, 0.999877, 1.000245, 0.999755);
  if (i < stride) {
    a_buf[i] = fma(k, c_buf[i], b_buf[i]);
    let i1 = i + stride;
    a_buf[i1] = fma(k, c_buf[i1], b_buf[i1]);
    let i2 = i + stride * 2u;
    a_buf[i2] = fma(k, c_buf[i2], b_buf[i2]);
    let i3 = i + stride * 3u;
    a_buf[i3] = fma(k, c_buf[i3], b_buf[i3]);
  }
}
`;

const FMA_PEAK_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> out_buf: array<vec4f>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  let seed = f32(idx & 1023u) * 0.0001 + 0.5;
  var v0 = vec4f(seed, seed + 0.1, seed + 0.2, seed + 0.3);
  var v1 = vec4f(seed + 0.4, seed + 0.5, seed + 0.6, seed + 0.7);
  var v2 = vec4f(seed + 0.8, seed + 0.9, seed + 1.0, seed + 1.1);
  var v3 = vec4f(seed + 1.2, seed + 1.3, seed + 1.4, seed + 1.5);
  let a = vec4f(0.99991, 0.99993, 0.99995, 0.99997);
  let b = vec4f(0.00009, 0.00007, 0.00005, 0.00003);
  for (var i = 0u; i < 256u; i++) {
    v0 = fma(v0, a, b);
    v1 = fma(v1, a, b);
    v2 = fma(v2, a, b);
    v3 = fma(v3, a, b);
    v0 = fma(v0, a, b);
    v1 = fma(v1, a, b);
    v2 = fma(v2, a, b);
    v3 = fma(v3, a, b);
  }
  out_buf[idx] = v0 + v1 + v2 + v3;
}
`;

const XU_PEAK_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> out_buf: array<vec4f>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  let s = f32(idx & 1023u) * 0.0005 + 1.1;
  var x0 = s;
  var x1 = s + 0.25;
  var x2 = s + 0.50;
  var x3 = s + 0.75;
  for (var i = 0u; i < 128u; i++) {
    x0 = inverseSqrt(x0 * x0 + 0.5) + 0.5;
    x1 = inverseSqrt(x1 * x1 + 0.5) + 0.5;
    x2 = inverseSqrt(x2 * x2 + 0.5) + 0.5;
    x3 = inverseSqrt(x3 * x3 + 0.5) + 0.5;
  }
  out_buf[idx] = vec4f(x0, x1, x2, x3);
}
`;

function gcdBigInt(a, b) {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function medianOf(arr) {
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

async function readTimestampPairs(device, querySet, pairCount) {
  const count = pairCount * 2;
  const resolveBuf = device.createBuffer({
    size: count * 8,
    usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
  });
  const readBuf = device.createBuffer({
    size: count * 8,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  try {
    const enc = device.createCommandEncoder();
    enc.resolveQuerySet(querySet, 0, count, resolveBuf, 0);
    enc.copyBufferToBuffer(resolveBuf, 0, readBuf, 0, count * 8);
    device.queue.submit([enc.finish()]);
    await device.queue.onSubmittedWorkDone();
    await readBuf.mapAsync(GPUMapMode.READ);
    const raw = new BigUint64Array(readBuf.getMappedRange().slice(0));
    readBuf.unmap();
    const durationsNs = [];
    let tickGcd = 0n;
    for (let i = 0; i < pairCount; i++) {
      const start = raw[i * 2];
      const end = raw[i * 2 + 1];
      const delta = end > start ? end - start : 0n;
      durationsNs.push(delta);
      if (start > 0n) {
        tickGcd = tickGcd === 0n ? start : gcdBigInt(tickGcd, start);
      }
      if (delta > 0n) {
        tickGcd = tickGcd === 0n ? delta : gcdBigInt(tickGcd, delta);
      }
    }
    return { durationsMs: durationsNs.map((ns) => Number(ns) / 1e6), tickGcdNs: tickGcd };
  } finally {
    resolveBuf.destroy();
    readBuf.destroy();
  }
}

export function knownAnswers() {
  const copy = Array.from({ length: 4 }, (_, index) => Math.fround(Math.sin(index * 0.1379 + 0.42) * 1.5 + 2));
  const triad = [1.000123, 0.999877, 1.000245, 0.999755].map((factor, index) => copy[index] * (1 + Math.fround(factor)));
  const fma = [0.99991, 0.99993, 0.99995, 0.99997].map((factor, index) => {
    const decay = Math.fround(factor);
    const bias = Math.fround([0.00009, 0.00007, 0.00005, 0.00003][index]);
    let sum = 0;
    for (const start of [0.5, 0.9, 1.3, 1.7]) {
      let value = Math.fround(start + index / 10);
      for (let step = 0; step < 512; step++) value = Math.fround(value * decay + bias);
      sum += value;
    }
    return sum;
  });
  const xu = [1.1, 1.35, 1.6, 1.85].map((start) => {
    let value = start;
    for (let step = 0; step < 128; step++) value = 1 / Math.sqrt(value * value + 0.5) + 0.5;
    return value;
  });
  return { copy, triad, fma, xu };
}

export function validateAnswers(actual) {
  const unitRoundoff = 2 ** -24;
  const errorBounds = { copy: 2, triad: 4, fma: 512 * 2 + 4, xu: 32 };
  for (const [name, expected] of Object.entries(knownAnswers())) {
    const observed = actual?.[name];
    assert.ok(observed?.length === 4 && expected.every((value, index) =>
      Number.isFinite(observed[index]) && Math.abs(observed[index] - value) <= Math.abs(value) * errorBounds[name] * unitRoundoff
    ), "K-CAL0 known answer failed: " + name);
  }
}

async function benchKernel(device, pipeline, bindGroup, workgroups) {
  const total = WARMUP_TRIALS + TIMED_TRIALS;
  const querySet = device.createQuerySet({ type: "timestamp", count: total * 2 });
  try {
    for (let i = 0; i < total; i++) {
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass({
        timestampWrites: {
          querySet,
          beginningOfPassWriteIndex: i * 2,
          endOfPassWriteIndex: i * 2 + 1
        }
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(workgroups);
      pass.end();
      device.queue.submit([enc.finish()]);
    }
    await device.queue.onSubmittedWorkDone();
    const { durationsMs, tickGcdNs } = await readTimestampPairs(device, querySet, total);
    const timed = durationsMs.slice(WARMUP_TRIALS);
    return {
      medianMs: medianOf(timed),
      minMs: Math.min(...timed),
      maxMs: Math.max(...timed),
      tickGcdNs
    };
  } finally {
    querySet.destroy();
  }
}

export async function runKCal0StreamGpuOracle(device) {
  assert.ok(device.features.has("timestamp-query"), "K-CAL0 requires hardware timestamp-query");

  const copyBytes = COPY_VEC4_COUNT * 16;
  const triadBytes = TRIAD_VEC4_COUNT * 16;
  const computeOutBytes = COMPUTE_THREADS * 16;

  const snapshots = device.createBuffer({ size: 64, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const snapshot = (source, offset) => {
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(source, 0, snapshots, offset, 16);
    device.queue.submit([encoder.finish()]);
  };
  const bufSrc = device.createBuffer({
    label: "K-CAL0/src",
    size: copyBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  });
  const bufDst = device.createBuffer({
    label: "K-CAL0/dst",
    size: copyBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
  });
  const bufTriadC = device.createBuffer({
    label: "K-CAL0/triad-c",
    size: triadBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  });
  const bufComputeOut = device.createBuffer({
    label: "K-CAL0/compute-out",
    size: computeOutBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
  });

  try {
    // Seed non-zero input values so GPU memory compression (DCC/zero-page) cannot short-circuit DRAM reads.
    const seedChunk = new Float32Array(256 * 1024); // 1 MiB pseudo-random non-compressible floats
    for (let i = 0; i < seedChunk.length; i++) {
      seedChunk[i] = Math.sin(i * 0.1379 + 0.42) * 1.5 + 2.0;
    }
    for (let off = 0; off < copyBytes; off += seedChunk.byteLength) {
      device.queue.writeBuffer(bufSrc, off, seedChunk);
    }
    for (let off = 0; off < triadBytes; off += seedChunk.byteLength) {
      device.queue.writeBuffer(bufTriadC, off, seedChunk);
    }
    await device.queue.onSubmittedWorkDone();

    const makePipe = (code, label) =>
      device.createComputePipeline({
        label,
        layout: "auto",
        compute: { module: device.createShaderModule({ label, code }), entryPoint: "main" }
      });

    const copyPipe = makePipe(STREAM_COPY_WGSL, "K-CAL0/stream-copy");
    const triadPipe = makePipe(STREAM_TRIAD_WGSL, "K-CAL0/stream-triad");
    const fmaPipe = makePipe(FMA_PEAK_WGSL, "K-CAL0/fma-peak");
    const xuPipe = makePipe(XU_PEAK_WGSL, "K-CAL0/xu-peak");

    const copyBg = device.createBindGroup({
      layout: copyPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: bufSrc } },
        { binding: 1, resource: { buffer: bufDst } }
      ]
    });
    const triadBg = device.createBindGroup({
      layout: triadPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: bufSrc, offset: 0, size: triadBytes } },
        { binding: 1, resource: { buffer: bufTriadC, offset: 0, size: triadBytes } },
        { binding: 2, resource: { buffer: bufDst, offset: 0, size: triadBytes } }
      ]
    });
    const fmaBg = device.createBindGroup({
      layout: fmaPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: bufComputeOut } }]
    });
    const xuBg = device.createBindGroup({
      layout: xuPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: bufComputeOut } }]
    });

    const copyWg = COPY_VEC4_COUNT / (WG_SIZE * 4);
    const triadWg = TRIAD_VEC4_COUNT / (WG_SIZE * 4);
    const computeWg = COMPUTE_THREADS / WG_SIZE;

    // Sustained P0 thermal & clock ramp (~600 ms continuous GPU work) before sampling clocks and timing.
    for (let batch = 0; batch < 8; batch++) {
      const enc = device.createCommandEncoder({ label: `K-CAL0/p0-warmup-${batch}` });
      for (let rep = 0; rep < 32; rep++) {
        const p1 = enc.beginComputePass();
        p1.setPipeline(copyPipe);
        p1.setBindGroup(0, copyBg);
        p1.dispatchWorkgroups(copyWg);
        p1.end();
        const p2 = enc.beginComputePass();
        p2.setPipeline(fmaPipe);
        p2.setBindGroup(0, fmaBg);
        p2.dispatchWorkgroups(computeWg);
        p2.end();
      }
      device.queue.submit([enc.finish()]);
      await device.queue.onSubmittedWorkDone();
    }

    console.log("oracle-progress k-cal0-clock-start");
    const copyRes = await benchKernel(device, copyPipe, copyBg, copyWg);
    snapshot(bufDst, 0);
    const triadRes = await benchKernel(device, triadPipe, triadBg, triadWg);
    snapshot(bufDst, 16);
    console.log("oracle-progress k-cal0-clock-mid");
    const fmaRes = await benchKernel(device, fmaPipe, fmaBg, computeWg);
    snapshot(bufComputeOut, 32);
    const xuRes = await benchKernel(device, xuPipe, xuBg, computeWg);
    snapshot(bufComputeOut, 48);
    console.log("oracle-progress k-cal0-clock-end");

    await snapshots.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(snapshots.getMappedRange());
    const answers = Object.fromEntries(["copy", "triad", "fma", "xu"].map((name, index) =>
      [name, Array.from(values.subarray(index * 4, index * 4 + 4))]));
    snapshots.unmap();
    validateAnswers(answers);

    const tickGcdNs = [copyRes.tickGcdNs, triadRes.tickGcdNs, fmaRes.tickGcdNs, xuRes.tickGcdNs].reduce(
      (a, b) => (a === 0n ? b : b === 0n ? a : gcdBigInt(a, b)),
      0n
    );
    const quantized = tickGcdNs >= 1000n;

    // STREAM Copy moves 2 * 64 MiB = 134,217,728 B; Triad moves 3 * 48 MiB = 150,994,944 B.
    const copyTotalBytes = copyBytes * 2;
    const triadTotalBytes = triadBytes * 3;
    const copyBandwidthGBps = copyTotalBytes / (copyRes.medianMs * 1e6);
    const triadBandwidthGBps = triadTotalBytes / (triadRes.medianMs * 1e6);
    const effectiveBandwidthGBps = Math.max(copyBandwidthGBps, triadBandwidthGBps);

    // FMA kernel: 262,144 threads * 256 iters * 8 vec4f FMAs * 4 lanes * 2 flops/FMA = 4,294,967,296 flops
    const fmaFlops = COMPUTE_THREADS * 256 * 8 * 4 * 2;
    const effectiveFp32Tflops = fmaFlops / (fmaRes.medianMs * 1e9);

    // XU kernel: 262,144 threads * 128 iters * 4 inverseSqrt ops = 134,217,728 SFU ops
    const xuOps = COMPUTE_THREADS * 128 * 4;
    const effectiveXuGopsPs = xuOps / (xuRes.medianMs * 1e6);

    const r2 = (v) => Number(v.toFixed(2));
    const r4 = (v) => Number(v.toFixed(4));
    return {
      protocol: "eengine-k-cal0-stream-v2",
      answers,
      quantized,
      tickGcdNs: tickGcdNs.toString(),
      effectiveBandwidthGBps: r2(effectiveBandwidthGBps),
      effectiveFp32Tflops: r2(effectiveFp32Tflops),
      effectiveXuGopsPs: r2(effectiveXuGopsPs),
      streamCopy: {
        bytesPerDispatch: copyTotalBytes,
        medianMs: r4(copyRes.medianMs),
        minMs: r4(copyRes.minMs),
        bandwidthGBps: r2(copyBandwidthGBps)
      },
      streamTriad: {
        bytesPerDispatch: triadTotalBytes,
        medianMs: r4(triadRes.medianMs),
        minMs: r4(triadRes.minMs),
        bandwidthGBps: r2(triadBandwidthGBps)
      },
      fp32Fma: {
        flopsPerDispatch: fmaFlops,
        medianMs: r4(fmaRes.medianMs),
        tflops: r2(effectiveFp32Tflops)
      },
      pipeXu: {
        opsPerDispatch: xuOps,
        medianMs: r4(xuRes.medianMs),
        gopsPs: r2(effectiveXuGopsPs)
      }
    };
  } finally {
    snapshots.destroy();
    bufSrc.destroy();
    bufDst.destroy();
    bufTriadC.destroy();
    bufComputeOut.destroy();
  }
}
