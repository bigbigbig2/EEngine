// 空窗口固定开销微基准：把 ViewGeometryExecution 每个 packet 窗口的命令形态
// 在空数据上重放，测每个窗口的 GPU 时间，区分 dispatch / 间接 dispatch / pass / render pass 的开销。
// 用法：node validation/labs/geometry-window-overhead/run.mjs [origin]
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const origin = process.argv[2] ?? "http://127.0.0.1:5173";
const browser = await launchChrome({
  chromium,
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true,
  transport: "auto",
  extraArgs: ["--enable-unsafe-webgpu", "--enable-webgpu-developer-features"]
});
try {
  const page = browser.page;
  await page.goto(origin + "/");
  const result = await page.evaluate(async () => {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    const device = await adapter.requestDevice({ requiredFeatures: ["timestamp-query"] });
    const module = device.createShaderModule({
      code: /* wgsl */ `
        @group(0) @binding(0) var<storage, read_write> counter: array<atomic<u32>>;

        @compute @workgroup_size(64)
        fn main(@builtin(global_invocation_id) id: vec3u) {
          if (id.x == 0u) {
            atomicAdd(&counter[0], 1u);
          }
        }
      `
    });
    const pipeline = device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" } });
    const storage = device.createBuffer({ size: 256, usage: GPUBufferUsage.STORAGE });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: storage } }]
    });
    // Zero-filled indirect arguments: every indirect dispatch is empty, like an empty window.
    const indirect = device.createBuffer({ size: 64, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE });
    const color = device.createTexture({ size: [1920, 1080], format: "rg32uint", usage: GPUTextureUsage.RENDER_ATTACHMENT });
    const depth = device.createTexture({ size: [1920, 1080], format: "depth32float", usage: GPUTextureUsage.RENDER_ATTACHMENT });
    const colorView = color.createView();
    const depthView = depth.createView();
    const querySet = device.createQuerySet({ type: "timestamp", count: 2 });
    const resolve = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    const readback = device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });

    // d1/d16: direct dispatch of 1/16 groups; d0: direct dispatch of 0; i: indirect (zero args).
    const current = ["d1", "d16", "d1", "i", "i", "i", "i"];
    const variants = {
      current: { pass: "window", render: true, steps: current },
      "current-no-render": { pass: "window", render: false, steps: current },
      "all-indirect": { pass: "window", render: false, steps: ["i", "i", "i", "i", "i", "i", "i"] },
      "all-direct": { pass: "window", render: false, steps: ["d1", "d1", "d1", "d1", "d1", "d1", "d1"] },
      "direct-zero": { pass: "window", render: false, steps: ["d1", "d16", "d1", "d0", "d0", "d0", "d0"] },
      "one-pass": { pass: "single", render: false, steps: current },
      "one-dispatch": { pass: "window", render: false, steps: ["d1"] },
      "empty-pass": { pass: "window", render: false, steps: [] },
      "render-only": { pass: "none", render: true, steps: [] }
    };

    function encode(variant, windows) {
      const encoder = device.createCommandEncoder();
      let marker = encoder.beginComputePass({ timestampWrites: { querySet, beginningOfPassWriteIndex: 0 } });
      marker.end();
      let shared;
      if (variant.pass === "single") {
        shared = encoder.beginComputePass();
        shared.setPipeline(pipeline);
        shared.setBindGroup(0, group);
      }
      for (let window = 0; window < windows; window++) {
        if (variant.pass !== "none") {
          const pass = shared ?? encoder.beginComputePass();
          if (!shared) {
            pass.setPipeline(pipeline);
            pass.setBindGroup(0, group);
          }
          for (const step of variant.steps) {
            if (step === "i") {
              pass.dispatchWorkgroupsIndirect(indirect, 0);
            } else {
              pass.dispatchWorkgroups(step === "d16" ? 16 : step === "d0" ? 0 : 1);
            }
          }
          if (!shared) {
            pass.end();
          }
        }
        if (variant.render) {
          const draw = encoder.beginRenderPass({
            colorAttachments: [{ view: colorView, loadOp: "load", storeOp: "store" }],
            depthStencilAttachment: { view: depthView, depthLoadOp: "load", depthStoreOp: "store" }
          });
          draw.end();
        }
      }
      shared?.end();
      marker = encoder.beginComputePass({ timestampWrites: { querySet, endOfPassWriteIndex: 1 } });
      marker.end();
      encoder.resolveQuerySet(querySet, 0, 2, resolve, 0);
      encoder.copyBufferToBuffer(resolve, 0, readback, 0, 16);
      return encoder.finish();
    }

    async function measure(variant, windows) {
      device.queue.submit([encode(variant, windows)]);
      await readback.mapAsync(GPUMapMode.READ);
      const times = new BigUint64Array(readback.getMappedRange().slice(0));
      readback.unmap();
      return Number(times[1] - times[0]) / 1e6;
    }

    const median = (values) => [...values].sort((a, b) => a - b)[values.length >> 1];
    const out = {};
    for (const [name, variant] of Object.entries(variants)) {
      for (let warm = 0; warm < 5; warm++) {
        await measure(variant, 100);
      }
      const zero = [];
      const hundred = [];
      for (let run = 0; run < 25; run++) {
        zero.push(await measure(variant, 0));
        hundred.push(await measure(variant, 100));
      }
      out[name] = {
        perWindowMs: Number(((median(hundred) - median(zero)) / 100).toFixed(4)),
        hundredMs: Number(median(hundred).toFixed(3))
      };
    }
    device.destroy();
    return out;
  });
  console.log(JSON.stringify(result, null, 1));
} finally {
  await browser.close();
}
