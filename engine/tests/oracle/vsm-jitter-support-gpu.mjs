import { VSM_RESET_DEMAND_WGSL } from "../../.test-dist/shaders/vsm/vsm_receiver_demand.js";

export async function runVsmJitterSupportGpu(device) {
  const resources = [];
  const buffer = (words) => {
    const output = device.createBuffer({
      size: words.length * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      mappedAtCreation: true
    });
    new Uint32Array(output.getMappedRange()).set(words);
    output.unmap();
    resources.push(output);
    return output;
  };
  const activity = buffer([1, 1, 1, 1, 1, 0]);
  const requested = buffer([3]);
  const priority = buffer(Array.from({ length: 32 }, (_, index) => index < 2 ? index + 5 : 0));
  const admitted = buffer([3]);
  const peak = buffer(Array(32).fill(0));
  const bindings = [activity, requested, priority, admitted, peak];
  const pipelines = new Map();
  const module = device.createShaderModule({ code: VSM_RESET_DEMAND_WGSL });
  for (const entryPoint of ["main", "reset_scores", "merge_scores"]) {
    pipelines.set(entryPoint, await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module, entryPoint }
    }));
  }
  const encode = (encoder, entryPoint) => {
    const pipeline = pipelines.get(entryPoint);
    const indices = entryPoint === "main" ? [0, 1, 2, 3, 4] : entryPoint === "reset_scores" ? [0, 1, 2] : [0, 1, 2, 4];
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: indices.map((binding) => ({ binding, resource: { buffer: bindings[binding] } }))
    }));
    pass.dispatchWorkgroups(1);
    pass.end();
  };
  const inspect = async () => {
    const readback = device.createBuffer({ size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(priority, 0, readback, 0, 128);
    encoder.copyBufferToBuffer(peak, 0, readback, 128, 128);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const words = Array.from(new Uint32Array(readback.getMappedRange()));
    readback.unmap();
    readback.destroy();
    return words;
  };
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  try {
    let encoder = device.createCommandEncoder();
    encode(encoder, "merge_scores");
    device.queue.submit([encoder.finish()]);
    let words = await inspect();
    check(words[0] === 5 && words[1] === 6 && words[32] === 5 && words[33] === 6, "initial phase support differs");
    encoder = device.createCommandEncoder();
    encode(encoder, "reset_scores");
    device.queue.submit([encoder.finish()]);
    device.queue.writeBuffer(priority, 0, new Uint32Array([2, 9]));
    encoder = device.createCommandEncoder();
    encode(encoder, "merge_scores");
    device.queue.submit([encoder.finish()]);
    words = await inspect();
    check(words[0] === 5 && words[1] === 9 && words[32] === 5 && words[33] === 9, "phase peaks accumulated or lost support");
    const aborted = device.createCommandEncoder();
    encode(aborted, "main");
    aborted.finish();
    words = await inspect();
    check(words[0] === 5 && words[1] === 9, "unsubmitted reset changed support");
    encoder = device.createCommandEncoder();
    encode(encoder, "main");
    device.queue.submit([encoder.finish()]);
    words = await inspect();
    check(words.every((word) => word === 0), "new view/reset retained old support");
    return { passed: true, phasePeakNotSum: true, reset: true, unsubmittedReset: true };
  } finally {
    resources.forEach((resource) => resource.destroy());
  }
}
