import { prepareCommandDiagnostics, attachDiagnosticAttempt, settleDiagnosticAttempt } from "./diagnostic-fixture.mjs";
import { nativeScopeSummary } from "../../.test-dist/devtools/FrameQueries.js";
import { beginNativeComputePass } from "../../.test-dist/devtools/NativeScopes.js";
import {
  FrameGraph,
  FrameGraphBindingLayout,
  FrameGraphContext,
  FrameGraphResourceManager,
} from "../../.test-dist/framegraph/FrameGraph.js";
import { ShadeGPUCommandContext } from "../../.test-dist/framegraph/ShadeGPUCommandContext.js";
import { GPUBufferAllocator } from "../../.test-dist/gpu/GPUBufferAllocator.js";
import { GPUTextureAllocator } from "../../.test-dist/gpu/GPUTextureAllocator.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
export async function runFrameGraphLifecycleGpuOracle(device) {
  const ledger=new ResourceAccounting();
  const graphics = {
    device,
    resource_accounting:ledger,
    buffer_allocator_main: new GPUBufferAllocator(device, ledger),
    buffer_allocator_staging: { release() {} },
    allocator_textures: new GPUTextureAllocator(device, ledger),
  };
  const runtime=prepareCommandDiagnostics(graphics);
  const output = device.createBuffer({ size: 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const pipeline = device.createComputePipeline({
    layout: "auto",
    compute: {
      module: device.createShaderModule({
        code: "@group(0) @binding(0) var<storage,read_write> v:array<u32>; @compute @workgroup_size(1) fn main(){v[0]+=1u;}",
      }),
      entryPoint: "main",
    },
  });
  let scratchBuffer;
  const scratchBuffers = [];
  const made = [];
  try {
    const graph = new FrameGraph("A1 real lifetimes");
    let first, second;
    function increment(command, buffer, label) {
      const pass = beginNativeComputePass(command,1,{ label });
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: { buffer } }],
        }),
      );
      pass.dispatchWorkgroups(1);
      pass.end();
    }
    const a = graph.add("Surface/first", {}, (_, r, c) => {
      made.push(r.get(first));
      increment(c.encoder, r.get(first), "Surface/first");
    });
    first = a.create("first", {
      kind: "transient_buffer",
      size: 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      ensure_cleared: [0, 4],
    });
    const readA = graph.add("read first", {}, (_, r, c) =>
      c.encoder.copyBufferToBuffer(r.get(first), 0, output, 0, 4),
    );
    readA.read(first);
    readA.make_side_effect();
    const b = graph.add("Surface/second", {}, (_, r, c) => {
      made.push(r.get(second));
      increment(c.encoder, r.get(second), "Surface/second");
    });
    second = b.create("second", {
      kind: "transient_buffer",
      size: 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      ensure_cleared: [0, 4],
    });
    const readB = graph.add("read second", {}, (_, r, c) =>
      c.encoder.copyBufferToBuffer(r.get(second), 0, output, 4, 4),
    );
    readB.read(second);
    readB.make_side_effect();
    const command = ShadeGPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const receipt=attachDiagnosticAttempt(command,runtime,1);
    command.encodeGraph(graph);
    check(made[0] === made[1], "nonoverlap transient scopes must alias one physical buffer");
    check(
      graphics.buffer_allocator_main.evidence().pendingCount === 1,
      "encoded buffer must remain pending before submission",
    );
    command.finish();
    const frame=await settleDiagnosticAttempt(command,runtime,receipt);
    await command.gpuDone;
    await output.mapAsync(GPUMapMode.READ);
    const values = Array.from(new Uint32Array(output.getMappedRange()));
    output.unmap();
    check(values[0] === 1 && values[1] === 1, `clear/producer/copy consumer mismatch: ${values}`);
    const scopes=nativeScopeSummary(runtime,frame);
    check(scopes.complete&&scopes.count===2,"Actual native query pairs did not settle");
    check(frame.metrics.find(metric=>metric.metricId==="command.bufferCopyBytes").value===8,"Wrong consumer copy range");
    check(frame.metrics.find(metric=>metric.metricId==="command.bufferClearBytes").value===4,"Alias clear range changed");
    // A graph built at one extent is reused after another extent and returning.
    const cache = new Map();
    const physical = [];
    for (const [index, width] of [
      [2, 4],
      [3, 8],
      [4, 4],
    ]) {
      scratchBuffer = device.createBuffer({ size: width, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      scratchBuffers.push(scratchBuffer);
      const initial = {};
      let compiled = cache.get(width);
      if (!compiled) {
        const layout = new FrameGraphBindingLayout(),
          g = new FrameGraph("cached scratch " + width);
        const buffer = g.import_resource("extent", { kind: "imported" },
          layout.slot("scratch", initial, () => scratchBuffer));
        const p = g.add("scratch consume", {}, (_, r, c) => {
          const value = r.get(buffer);
          check(value.size === width, "stale resized resource bound");
          physical.push(value);
          increment(c.encoder, value, "scratch consume");
        });
        p.write(buffer);
        compiled = g.compile();
        cache.set(width, compiled);
      }

      const ctx = ShadeGPUCommandContext.create(graphics, "Renderer/visibility-frame");
      ctx.encodeCompiledGraph(compiled, {});
      ctx.finish();

      await ctx.gpuDone;
    }
    check(physical[0] !== physical[2], "returned recipe must not pin the retired first extent");
    for (const g of cache.values()) g.destroy();
    scratchBuffers.splice(0).forEach((buffer) => buffer.destroy());
    await Promise.resolve();

    // Native fallback must also retain resources until the explicit queue fence.
    let complete;
    const fence = new Promise((resolve) => (complete = resolve)),
      fallback = new FrameGraph("native fallback");
    let work;
    const p = fallback.add("compute", {}, (_, r, c) => {
      const pass = c.encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: { buffer: r.get(work) } }],
        }),
      );
      pass.dispatchWorkgroups(1);
      pass.end();
    });
    work = p.create("native", {
      kind: "transient_buffer",
      size: 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const consumer = fallback.add("readback", {}, (_, r, c) =>
      c.encoder.copyBufferToBuffer(r.get(work), 0, output, 0, 4),
    );
    consumer.read(work);
    consumer.make_side_effect();
    const encoder = device.createCommandEncoder();
    fallback.compile().execute(new FrameGraphContext({ device, encoder, completion: fence }), undefined);
    device.queue.submit([encoder.finish()]);
    await device.queue.onSubmittedWorkDone();
    await output.mapAsync(GPUMapMode.READ);
    check(new Uint32Array(output.getMappedRange())[0] === 1, "native fallback destroyed before submission");
    output.unmap();
    complete();
    await Promise.resolve();
    return {
      passed: true,
      values,
      physicalTransientAllocations: new Set(made).size,
      cachedResizePhysicalIdentities: new Set(physical).size,
      cpuEncodeMs: frame.timings.find(timing=>timing.scopeId===14)?.durationMs,
      nativeScopes: scopes,
      samples: frame.metrics,
      scope:
        "real compiled executor/command owner/resource lifetime; not full Surface or historical performance acceptance",
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    scratchBuffers.splice(0).forEach((buffer) => buffer.destroy());
    graphics.buffer_allocator_main.destroy();
    graphics.allocator_textures.destroy();
    graphics.instrumentation.destroy();
    output.destroy();
  }
}
