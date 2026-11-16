import { createServer } from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "../node_modules/playwright-core/index.mjs";
const args = process.argv.slice(2),
  value = (name, fallback) => {
    const i = args.indexOf("--" + name);
    return i < 0 ? fallback : args[i + 1];
  };
if (!value("old", "") || !value("current", "")) {
  throw Error("Select both frozen build roots explicitly with --old and --current");
}
const oldRoot = resolve(value("old"));
const currentRoot = resolve(value("current"));
const output = resolve(value("out", ".local/validation/bpp-paired-2026-11-16/receiver-layout-pair.json"));
const old = await import(pathToFileURL(resolve(oldRoot, "engine/.test-dist/render/reflections/SssrAbi.js")));
const current = await import(
  pathToFileURL(resolve(currentRoot, "engine/.test-dist/render/reflections/SssrAbi.js"))
);
const variants = [old, current].map((abi) => ({
  read: abi.SSSR_RECEIVER_WGSL,
  write: abi.sssrReceiverWriteWgsl(1),
  stride: abi.sssrReceiverStride(1) + (abi.SSSR_RECEIVER_ABI_VERSION === 2 ? 4 : 0)
}));
const server = createServer((request, response) => {
  response.writeHead(200, { "Content-Type": "text/html" });
  response.end("<!doctype html><title>Receiver layout diagnostic</title>");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const browser = await chromium.launch({
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true,
  ignoreDefaultArgs: ["--enable-unsafe-swiftshader"]
});
try {
  const page = await browser.newPage();
  await page.goto("http://127.0.0.1:" + server.address().port);
  const result = await page.evaluate(async (variants) => {
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter || !adapter.features.has("timestamp-query")) throw Error("hardware timestamp unavailable");
    const device = await adapter.requestDevice({ requiredFeatures: ["timestamp-query"] });
    const errors = [];
    device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
    const width = 1920,
      height = 1080,
      pixels = width * height,
      owned = [];
    const make = (size, usage) => {
      const b = device.createBuffer({ size, usage });
      owned.push(b);
      return b;
    };
    const uniforms = new ArrayBuffer(64),
      u = new Uint32Array(uniforms),
      f = new Float32Array(uniforms);
    u.set([width, height, 0, 0]);
    f[10] = 1;
    const frame = make(64, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    device.queue.writeBuffer(frame, 0, uniforms);
    const output = make(pixels * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const readers = [],
      writers = [],
      receiverBuffers = [];
    for (let version = 0; version < 2; version++) {
      const receivers = make(
        pixels * variants[version].stride,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      );
      receiverBuffers.push(receivers);
      const declaration = `struct Frame { dimensions:vec4u, padding:vec4u, physical:vec4f, }
@group(0) @binding(0) var<uniform> frame:Frame;
@group(0) @binding(1) var<storage,read> receivers:array<u32>;
@group(0) @binding(2) var<storage,read_write> output:array<vec4f>;
${variants[version].read}`;
      for (const [name, body, count] of [
        [
          "full-guide-flags",
          "output[i]=sssr_receiver_guide(i,0u)+vec4f(f32(sssr_receiver_flags(i)));",
          pixels
        ],
        [
          "quarter-guide-flags",
          "let x=(i%960u)*2u;let y=(i/960u)*2u;let p=y*1920u+x;output[i]=sssr_receiver_guide(p,0u)+vec4f(f32(sssr_receiver_flags(p)));",
          pixels / 4
        ],
        ["full-response-baseline", "let r=sssr_receiver(i);output[i]=r.response+r.baseline;", pixels]
      ]) {
        const code = `${declaration}\n@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){let i=id.x;if(i>=${count}u){return;}${body}}`;
        const module = device.createShaderModule({ code });
        const messages = await module.getCompilationInfo();
        if (messages.messages.some((m) => m.type === "error")) throw Error(JSON.stringify(messages.messages));
        const pipeline = await device.createComputePipelineAsync({
          layout: "auto",
          compute: { module, entryPoint: "main" }
        });
        const group = device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: frame } },
            { binding: 1, resource: { buffer: receivers } },
            { binding: 2, resource: { buffer: output } }
          ]
        });
        readers.push({ version, name, pipeline, group, count, times: [] });
      }
      const code = `struct Settings { dimensions:vec4u, } @group(0) @binding(0) var<uniform> settings:Settings;
@group(0) @binding(1) var<storage,read_write> reflection_receivers:array<u32>;
${variants[version].write}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){let i=id.x;if(i>=2073600u){return;}
let v=f32(i%256u)/256.0;sssr_write_receiver(i,vec4f(0,0,1,0.25),vec4f(0,0,1,1),vec4f(v,v*0.5,0.1,0),vec4f(v*2,0.2,0.3,3));}`;
      const pipeline = await device.createComputePipelineAsync({
        layout: "auto",
        compute: { module: device.createShaderModule({ code }), entryPoint: "main" }
      });
      const group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: frame } },
          { binding: 1, resource: { buffer: receivers } }
        ]
      });
      writers.push({ version, name: "full-write", pipeline, group, count: pixels, times: [] });
    }
    const queries = device.createQuerySet({ type: "timestamp", count: 2 }),
      queryBuffer = make(16, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC),
      read = make(16, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    for (const writer of writers) {
      const encoder = device.createCommandEncoder(),
        pass = encoder.beginComputePass();
      pass.setPipeline(writer.pipeline);
      pass.setBindGroup(0, writer.group);
      pass.dispatchWorkgroups(Math.ceil(pixels / 64));
      pass.end();
      device.queue.submit([encoder.finish()]);
    }
    const results = [];
    for (const name of ["full-write", "full-guide-flags", "quarter-guide-flags", "full-response-baseline"]) {
      const pair = [...writers, ...readers].filter((p) => p.name === name);
      for (let trial = 0; trial < 124; trial++)
        for (const version of trial & 1 ? [1, 0] : [0, 1]) {
          const item = pair.find((p) => p.version === version),
            encoder = device.createCommandEncoder();
          const pass = encoder.beginComputePass({
            timestampWrites: { querySet: queries, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 }
          });
          pass.setPipeline(item.pipeline);
          pass.setBindGroup(0, item.group);
          pass.dispatchWorkgroups(Math.ceil(item.count / 64));
          pass.end();
          encoder.resolveQuerySet(queries, 0, 2, queryBuffer, 0);
          encoder.copyBufferToBuffer(queryBuffer, 0, read, 0, 16);
          device.queue.submit([encoder.finish()]);
          await read.mapAsync(GPUMapMode.READ);
          const t = new BigUint64Array(read.getMappedRange());
          if (trial >= 4) item.times.push(Number(t[1] - t[0]) / 1e6);
          read.unmap();
        }
      results.push({
        name,
        variants: pair.map((item) => {
          item.times.sort((a, b) => a - b);
          return {
            version: item.version,
            p50: item.times[59],
            p95: item.times[113],
            samples: item.times.length
          };
        })
      });
    }
    const check = make(output.size, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const numeric = [];
    let previousNumeric;
    for (const item of readers.filter((p) => p.name === "full-response-baseline")) {
      const encoder = device.createCommandEncoder(),
        pass = encoder.beginComputePass();
      pass.setPipeline(item.pipeline);
      pass.setBindGroup(0, item.group);
      pass.dispatchWorkgroups(Math.ceil(pixels / 64));
      pass.end();
      encoder.copyBufferToBuffer(output, 0, check, 0, output.size);
      device.queue.submit([encoder.finish()]);
      await check.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(check.getMappedRange());
      numeric.push([...words.subarray(1028, 1032)]);
      if (previousNumeric) {
        for (let scalar = 0; scalar < words.length; scalar++) {
          if (words[scalar] !== previousNumeric[scalar]) {
            throw Error(`receiver decoding changed at scalar ${scalar}`);
          }
        }
      } else {
        previousNumeric = words.slice();
      }
      check.unmap();
    }
    if (JSON.stringify(numeric[0]) !== JSON.stringify(numeric[1])) throw Error("receiver decoding changed");
    await device.queue.onSubmittedWorkDone();
    queries.destroy();
    owned.forEach((b) => b.destroy());
    device.destroy();
    if (errors.length) throw Error(errors.join("\n"));
    return {
      width,
      height,
      receiverBytes: variants.map((variant) => pixels * variant.stride),
      results,
      numeric,
      numericScalarChecks: pixels * 4,
      errors,
      scope:
        "Isolated exact production receiver WGSL; synthetic packed samples, coherent sequential reads. Not scene replay or full-frame causal attribution."
    };
  }, variants);
  await mkdir(resolve(output, ".."), { recursive: true });
  await writeFile(output, JSON.stringify(result, null, 2));
  console.log(output);
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
}
