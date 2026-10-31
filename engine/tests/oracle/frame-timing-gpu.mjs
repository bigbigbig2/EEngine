import { GPUFrameTimingRing } from "../../.test-dist/framegraph/GPUFrameTiming.js";
const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
export async function runFrameTimingGpuOracle(device) {
  const module = device.createShaderModule({
    code: "@group(0) @binding(0) var<storage,read_write> value:array<u32>; @compute @workgroup_size(1) fn main(){value[0]+=1u;}",
  });
  const pipeline = device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
  const buffer = device.createBuffer({
    size: 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
  });
  const output = device.createBuffer({ size: 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const group = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer } }],
  });
  const ring = new GPUFrameTimingRing(device, 3, 64),
    reports = [];
  try {
    ring.prepare();
    for (const mode of ["off", "native"]) {
      device.queue.writeBuffer(buffer, 0, new Uint32Array([0]));
      const encoder = device.createCommandEncoder(),
        session = mode === "native" ? ring.acquire("native") : null;
      const start = performance.now();
      for (let i = 0; i < 8; i++) {
        if (i === 4) encoder.copyBufferToBuffer(buffer, 0, output, 0, 4); // pass-external copy inside the measured span
        const writes = session?.writes("kernel" + i, "compute");
        const pass = encoder.beginComputePass({
          label: "kernel" + i,
          ...(writes ? { timestampWrites: writes } : {}),
        });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(1);
        pass.end();
      }
      session?.resolve(encoder);
      encoder.copyBufferToBuffer(buffer, 0, output, 0, 4);
      const cpuEncodeMs = performance.now() - start;
      device.queue.submit([encoder.finish()]);
      session?.markIssued(0,1);
      const results = session
        ? await session.download()
        : [];
      await output.mapAsync(GPUMapMode.READ);
      const value = new Uint32Array(output.getMappedRange())[0];
      output.unmap();
      check(value === 8, `${mode}: actual producer/consumer result ${value} != 8`);
      const evidence = session?.evidence() ?? {
        mode,
        queries: 0,
        markerPasses: 0,
        resolveCommands: 0,
        copyCommands: 0,
        readbackBytes: 0,
      };
      check(
        evidence.queries === (mode === "native" ? 16 : 0),
        `${mode}: query count`,
      );
      if (session) {
        check(results.length===8, "Native interval coverage");
        for (const r of results) check(r.end>=r.start, "Invalid native duration");
      }
      reports.push({
        mode,
        cpuEncodeMs,
        evidence,
        intervals: results.map((r) => ({
          label: r.label,
          scope: r.scope ?? "pass",
          durationMs: r.duration_ms,
        })),
        value,
      });
    }
    const stable = ring.evidence();
    check(stable.slots === 3 && stable.pending === 0, "Prepared slots settled and reusable");
    return {
      passed: true,
      scope:
        "actual production timer components; eight dependent GPU writes and exact readback, not full renderer performance",
      reports,
      ring: stable,
    };
  } finally {
    ring.destroy();
    buffer.destroy();
    output.destroy();
  }
}
