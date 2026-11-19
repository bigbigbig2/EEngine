import {
  prepareCommandDiagnostics,
  attachDiagnosticAttempt,
  settleDiagnosticAttempt
} from "./diagnostic-fixture.mjs";
import { nativeScopeSummary } from "../../.test-dist/devtools/FrameQueries.js";
import { beginNativeComputePass } from "../../.test-dist/devtools/NativeScopes.js";
import {
  FrameGraph,
  FrameGraphBindingLayout,
  FrameGraphContext,
  FrameGraphResourceManager
} from "../../.test-dist/framegraph/FrameGraph.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GPUBufferAllocator } from "../../.test-dist/gpu/GPUBufferAllocator.js";
import { GPUStagingBufferAllocator } from "../../.test-dist/gpu/GPUStagingBufferAllocator.js";
import { FrameCoordinator } from "../../.test-dist/render/FrameCoordinator.js";
import { GPUTextureAllocator } from "../../.test-dist/gpu/GPUTextureAllocator.js";
import { ResourceAccounting } from "../../.test-dist/gpu/ResourceAccounting.js";
const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
export async function runFrameGraphLifecycleGpuOracle(device) {
  const ledger = new ResourceAccounting();
  const graphics = {
    device,
    resource_accounting: ledger,
    buffer_allocator_main: new GPUBufferAllocator(device, ledger),
    buffer_allocator_staging: { release() {} },
    allocator_textures: new GPUTextureAllocator(device, ledger)
  };
  const runtime = prepareCommandDiagnostics(graphics);
  const output = device.createBuffer({ size: 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const pipeline = device.createComputePipeline({
    layout: "auto",
    compute: {
      module: device.createShaderModule({
        code: "@group(0) @binding(0) var<storage,read_write> v:array<u32>; @compute @workgroup_size(1) fn main(){v[0]+=1u;}"
      }),
      entryPoint: "main"
    }
  });
  let scratchBuffer;
  const scratchBuffers = [];
  const made = [];
  try {
    const graph = new FrameGraph("A1 real lifetimes");
    let first, second;
    function increment(command, buffer, label) {
      const pass = beginNativeComputePass(command, 1, { label });
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: { buffer } }]
        })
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
      ensure_cleared: [0, 4]
    });
    const readA = graph.add("read first", {}, (_, r, c) =>
      c.encoder.copyBufferToBuffer(r.get(first), 0, output, 0, 4)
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
      ensure_cleared: [0, 4]
    });
    const readB = graph.add("read second", {}, (_, r, c) =>
      c.encoder.copyBufferToBuffer(r.get(second), 0, output, 4, 4)
    );
    readB.read(second);
    readB.make_side_effect();
    const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const receipt = attachDiagnosticAttempt(command, runtime, 1);
    command.encodeGraph(graph);
    check(made[0] === made[1], "nonoverlap transient scopes must alias one physical buffer");
    check(
      graphics.buffer_allocator_main.evidence().activeCount === 1,
      "encoded buffer must remain exclusively leased before submission"
    );
    command.finish();
    const frame = await settleDiagnosticAttempt(command, runtime, receipt);
    await command.gpuDone;
    await output.mapAsync(GPUMapMode.READ);
    const values = Array.from(new Uint32Array(output.getMappedRange()));
    output.unmap();
    check(values[0] === 1 && values[1] === 1, `clear/producer/copy consumer mismatch: ${values}`);
    const scopes = nativeScopeSummary(runtime, frame);
    check(scopes.complete && scopes.count === 2, "Actual native query pairs did not settle");
    check(
      frame.metrics.find((metric) => metric.metricId === "command.bufferCopyBytes").value === 8,
      "Wrong consumer copy range"
    );
    check(
      frame.metrics.find((metric) => metric.metricId === "command.bufferClearBytes").value === 4,
      "Alias clear range changed"
    );
    // A graph built at one extent is reused after another extent and returning.
    const cache = new Map();
    const physical = [];
    for (const [index, width] of [
      [2, 4],
      [3, 8],
      [4, 4]
    ]) {
      scratchBuffer = device.createBuffer({
        size: width,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
      });
      scratchBuffers.push(scratchBuffer);
      const initial = {};
      let compiled = cache.get(width);
      if (!compiled) {
        const layout = new FrameGraphBindingLayout(),
          g = new FrameGraph("cached scratch " + width);
        const buffer = g.import_resource(
          "extent",
          { kind: "imported" },
          layout.slot("scratch", initial, () => scratchBuffer)
        );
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

      const ctx = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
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
          entries: [{ binding: 0, resource: { buffer: r.get(work) } }]
        })
      );
      pass.dispatchWorkgroups(1);
      pass.end();
    });
    work = p.create("native", {
      kind: "transient_buffer",
      size: 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const consumer = fallback.add("readback", {}, (_, r, c) =>
      c.encoder.copyBufferToBuffer(r.get(work), 0, output, 0, 4)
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
      cpuEncodeMs: frame.timings.find((timing) => timing.scopeId === 14)?.durationMs,
      nativeScopes: scopes,
      samples: frame.metrics,
      scope:
        "real compiled executor/command owner/resource lifetime; not full Surface or historical performance acceptance"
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

export async function runQueueOrderedScratchGpuOracle(device) {
  const ledger = new ResourceAccounting();
  const graphics = {
    device,
    buffer_allocator_main: new GPUBufferAllocator(device, ledger),
    buffer_allocator_staging: new GPUStagingBufferAllocator(device, ledger),
    allocator_textures: new GPUTextureAllocator(device, ledger)
  };
  const coordinator = new FrameCoordinator(graphics);
  coordinator.admissionProfile = "throughput";
  const output = device.createBuffer({
    size: 3 * 4096 + 256,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  });
  const pipeline = device.createComputePipeline({
    layout: "auto",
    compute: {
      module: device.createShaderModule({
        code: "@group(0) @binding(0) var<storage,read_write> v:array<u32>; @compute @workgroup_size(1) fn main(){v[0]+=1u;}"
      }),
      entryPoint: "main"
    }
  });
  const scratchBytes = 144 * 1024 ** 2;
  const graph = new FrameGraph("queue ordered physical scratch");
  let work,
    alias,
    image,
    frameIndex = 0;
  const buffers = [],
    textures = [],
    commands = [],
    admission = [];
  function increment(command, buffer) {
    const pass = command.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer, size: 4 } }]
      })
    );
    pass.dispatchWorkgroups(1);
    pass.end();
  }
  const producer = graph.add("uploaded producer", {}, (_, r, c) => {
    buffers.push(r.get(work));
    c.encoder.writeBuffer(r.get(work), 0, new Uint32Array([17 * frameIndex]).buffer, 0, 4);
    increment(c.encoder, r.get(work));
  });
  const descriptor = {
    kind: "transient_buffer",
    size: scratchBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
  };
  work = producer.create("large scratch", descriptor);
  const consume = graph.add("frame-specific buffer consumer", {}, (_, r, c) => {
    c.encoder.copyBufferToBuffer(r.get(work), 0, output, frameIndex * 8, 4);
  });
  consume.read(work);
  consume.make_side_effect();
  const cleared = graph.add("same-command alias clear", {}, (_, r, c) => {
    buffers.push(r.get(alias));
    increment(c.encoder, r.get(alias));
  });
  alias = cleared.create("alias", { ...descriptor, ensure_cleared: [0, 4] });
  const final = graph.add("alias and texture consumer", {}, (_, r, c) => {
    c.encoder.copyBufferToBuffer(r.get(alias), 0, output, frameIndex * 8 + 4, 4);
    const texture = r.get(image);
    textures.push(texture);
    const pass = c.encoder.beginRenderPass({
      colorAttachments: [
        {
          view: texture.createView(),
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: (frameIndex + 1) / 4, g: 0, b: 1, a: 1 }
        }
      ]
    });
    pass.end();
    c.encoder.gpu_encoder.copyTextureToBuffer(
      { texture: texture.gpu_texture },
      { buffer: output, offset: 256 + frameIndex * 4096, bytesPerRow: 256 },
      [16, 16]
    );
  });
  final.read(alias);
  image = final.create("scratch attachment", {
    kind: "transient_texture",
    width: 16,
    height: 16,
    format: "rgba8unorm",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
  });
  final.make_side_effect();
  const compiled = graph.compile();
  try {
    // No await: all three frames must be admitted before any fence callback runs.
    for (frameIndex = 0; frameIndex < 3; frameIndex++) {
      check(coordinator.canBeginFrame, "large reusable scratch incorrectly blocks admission");
      const frame = coordinator.beginFrame(frameIndex, "Renderer/visibility-frame");
      commands.push(frame.command);
      frame.command.encodeCompiledGraph(compiled, undefined);
      check(
        graphics.buffer_allocator_main.evidence().activeCount === 1,
        "unsubmitted scratch escaped its command"
      );
      coordinator.submitFrame(frame);
      admission.push(coordinator.evidence());
    }
    check(new Set(buffers).size === 1, "three in-flight frames allocated duplicate buffer scratch");
    check(new Set(textures).size === 1, "three in-flight frames allocated duplicate texture scratch");
    check(admission[2].inFlight === 3 && !coordinator.canBeginFrame, "three-slot queue bound failed");
    check(
      graphics.buffer_allocator_main.evidence().allocatedBytes === scratchBytes,
      "scratch physical bytes multiplied by frames"
    );
    check(
      graphics.buffer_allocator_staging.gpu_memory_usage === 12,
      "upload leases must remain distinct while pending"
    );
    await Promise.all(commands.map((command) => command.gpuDone));
    await output.mapAsync(GPUMapMode.READ);
    const bytes = new Uint8Array(output.getMappedRange());
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset, 6);
    const values = Array.from(words);
    for (let i = 0; i < 3; i++) {
      check(
        words[2 * i] === i * 17 + 1 && words[2 * i + 1] === 1,
        "cross-frame upload/clear/compute alias corruption: " + values
      );
      for (let y = 0; y < 16; y++)
        for (let x = 0; x < 16; x++) {
          const offset = 256 + i * 4096 + y * 256 + x * 4;
          check(
            Math.abs(bytes[offset] - Math.round(((i + 1) * 255) / 4)) <= 1 &&
              bytes[offset + 1] === 0 &&
              bytes[offset + 2] === 255 &&
              bytes[offset + 3] === 255,
            "cross-frame texture attachment/copy corruption"
          );
        }
    }
    output.unmap();
    const texturePool = graphics.allocator_textures;
    const pressureDescriptor = {
      width: 4096,
      height: 3328,
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
    };
    const pressureTextures = Array.from({ length: 3 }, () => texturePool.get(pressureDescriptor));
    const pressureEncoder = device.createCommandEncoder({ label: "Texture watermark oracle" });
    for (const context of pressureTextures) {
      pressureEncoder.beginRenderPass({ colorAttachments: [{
        view: context.createView(),
        loadOp: "clear",
        storeOp: "store",
        clearValue: { r: 0, g: 0.5, b: 1, a: 1 }
      }] }).end();
    }
    device.queue.submit([pressureEncoder.finish()]);
    const pressureFence = device.queue.onSubmittedWorkDone();
    texturePool.releaseSubmitted(pressureTextures[0], pressureFence);
    texturePool.releaseSubmitted(pressureTextures[1], pressureFence);
    await pressureFence;
    texturePool.update();
    const hot = pressureTextures[2];
    texturePool.release(hot);
    const beforePressure = texturePool.evidence();
    check(beforePressure.cachedBytes > beforePressure.cacheHighWaterBytes, "Pressure input must exceed the high watermark");
    await new Promise((resolve) => setTimeout(resolve, 225));
    texturePool.update();
    const afterPressure = texturePool.evidence();
    const pressureTextureBytes = pressureDescriptor.width * pressureDescriptor.height * 4;
    check(afterPressure.cachedBytes >= pressureTextureBytes && afterPressure.cachedBytes < pressureTextureBytes + 2048 &&
      afterPressure.watermarkEvictedBytes >= 2 * pressureTextureBytes && afterPressure.pendingCount === 0,
      `Cold backing was not reclaimed below the low watermark: ${JSON.stringify({ beforePressure, afterPressure })}`);
    check(texturePool.get(pressureDescriptor) === hot, "Watermark discarded the preceding frame's hot texture");
    const hotReadEncoder = device.createCommandEncoder({ label: "Watermark hot texture oracle" });
    hotReadEncoder.copyTextureToBuffer({ texture: hot.gpu_texture }, { buffer: output }, [1, 1]);
    device.queue.submit([hotReadEncoder.finish()]);
    const hotFence = device.queue.onSubmittedWorkDone();
    texturePool.releaseSubmitted(hot, hotFence);
    await output.mapAsync(GPUMapMode.READ);
    const hotBytes = new Uint8Array(output.getMappedRange());
    check(hotBytes[0] === 0 && Math.abs(hotBytes[1] - 128) <= 1 && hotBytes[2] === 255 && hotBytes[3] === 255,
      "Hot texture contents changed under watermark pressure");
    output.unmap();
    return {
      passed: true,
      values,
      submittedWithoutWaiting: 3,
      physicalScratchBytes: scratchBytes + 1024,
      logicalFrameScratchBytes: 3 * (scratchBytes + 1024),
      bufferPhysicalIdentities: new Set(buffers).size,
      texturePhysicalIdentities: new Set(textures).size,
      admission,
      bufferPool: graphics.buffer_allocator_main.evidence(),
      texturePool: graphics.allocator_textures.evidence(),
      textureWatermark: { before: beforePressure.cachedBytes, after: afterPressure.cachedBytes,
        evicted: afterPressure.watermarkEvictedBytes },
      scope: "exact buffer words and all texture pixels; bounded admission, not whole-renderer FPS"
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    coordinator.destroy();
    compiled.destroy();
    graphics.buffer_allocator_main.destroy();
    graphics.allocator_textures.destroy();
    graphics.buffer_allocator_staging.destroy();
    output.destroy();
    await Promise.resolve();
    check(ledger.snapshot().totalBytes === 0, "scratch physical accounting leaked at teardown");
  }
}
