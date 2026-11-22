// PSO 冷编译 · 1b 等价性：把改写前后的 VT WGSL（virtualTextureSampleWgsl 的四种变体）放进
// 同一个计算着色器外壳，在随机页表、mip 链、UV、梯度与寻址模式上逐 invocation 比较
// lookup 结果、采样颜色、诊断值与 feedback 调用序列（页、种类、顺序）。
//
// 用法：node validation/labs/pso-compile-attribution/vt-equivalence.mjs --old=<旧模块 .js>
//   旧模块：改写前 engine/.test-dist/shaders/virtual_texture.js 的副本（import 改为绝对 URL）。
//   新模块：当前 engine/.test-dist/shaders/virtual_texture.js（先 npm --prefix engine run build:test）。

import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { VT_ATLAS_SIZE, VT_MIP_WORDS, VT_TABLE_WIDTH } from "../../../engine/.test-dist/gpu/VirtualTextureAbi.js";

const args = process.argv.slice(2);
const option = (name, fallback) => args.find((x) => x.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const oldPath = option("old", "");
if (!oldPath) {
  throw Error("--old=<module> is required");
}
const configs = Number(option("configs", "32"));
const perConfig = Number(option("invocations", "8192"));
const port = Number(option("port", "4200"));
const root = resolve(import.meta.dirname, "../../..");
const oldModule = await import(pathToFileURL(resolve(oldPath)).href);
const newModule = await import(pathToFileURL(resolve(root, "engine/.test-dist/shaders/virtual_texture.js")).href);

const variants = [
  { name: "surface", args: [false, false, false], fast: false, diagnostic: false },
  { name: "surface-fast", args: [false, true, false], fast: true, diagnostic: false },
  { name: "diagnostic", args: [true, false, false], fast: false, diagnostic: true },
  { name: "gi-material", args: [false, false, true], fast: false, diagnostic: false }
];

function harness(vt, fast, diagnostic) {
  const sample = fast
    ? `if mode == 1u {
      color = native_vt_sample_data_coord(page_table, atlas, filtering, 0u, 0u, levels, tail, linear, b.w, coord);
    } else {
      color = native_vt_sample_color_coord(page_table, atlas, filtering, 0u, 0u, levels, tail, linear, b.w, coord);
    }`
    : `color = native_vt_sample_coord(page_table, atlas, filtering, 0u, 0u, levels, tail, linear, b.w, coord);`;
  return /* wgsl */ `
struct Settings {
  source: vec4u,
  dimensions: vec4u,
  source_payload: vec4u,
}
@group(0) @binding(0) var<uniform> settings: Settings;
@group(0) @binding(1) var page_table: texture_2d_array<u32>;
@group(0) @binding(2) var atlas: texture_2d_array<f32>;
@group(0) @binding(3) var filtering: sampler;
@group(0) @binding(4) var<storage, read> constants: array<f32>;
@group(0) @binding(5) var<storage, read> inputs: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> out: array<u32>;
var<private> native_gi_material_valid: bool = true;
var<private> log_count: u32 = 0u;
var<private> log_entries: array<u32, 16>;
fn native_material_constant(material: u32, at: u32) -> f32 {
  return constants[material * 1024u + at];
}
fn harness_log(value: u32) {
  if log_count < 16u {
    log_entries[log_count] = value;
  }
  log_count += 1u;
}
fn native_vt_record(page: u32, kind: u32) {
  harness_log(page * 4u + kind);
}
fn native_vt_record_hit(page: u32) {
  harness_log(page * 4u + 3u);
}
${vt}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let count = arrayLength(&inputs) / 3u;
  let i = id.x;
  if i >= count {
    return;
  }
  let a = inputs[i * 3u];
  let b = inputs[i * 3u + 1u];
  let c = inputs[i * 3u + 2u];
  ${fast ? "native_vt_pixel = vec2u(i % 1920u, i / 1920u);" : ""}
  let levels = u32(c.z);
  let tail = u32(c.w);
  let mode = u32(b.z);
  let base = i * 32u;
  // Keep the settings binding statically used in every variant (auto layout).
  if settings.dimensions.w == 0xdeadbeefu {
    log_count = 1u;
  }
  if mode == 0u {
    let r = native_vt_lookup(page_table, 0u, 0u, levels, tail, u32(b.w), a.xy);
    out[base + 0u] = r.slot;
    out[base + 1u] = r.generation;
    out[base + 2u] = r.level;
    out[base + 3u] = r.page;
    out[base + 4u] = bitcast<u32>(r.local.x);
    out[base + 5u] = bitcast<u32>(r.local.y);
    out[base + 6u] = bitcast<u32>(r.extent.x);
    out[base + 7u] = bitcast<u32>(r.extent.y);
  } else {
    let extent = vec2f(native_material_constant(0u, 0u), native_material_constant(0u, 1u));
    let coord = native_vt_coord(extent, u32(c.y), a.xy, a.zw, b.xy);
    let linear = c.x > 0.5;
    var color = vec4f(0.0);
    ${sample}
    out[base + 8u] = bitcast<u32>(color.x);
    out[base + 9u] = bitcast<u32>(color.y);
    out[base + 10u] = bitcast<u32>(color.z);
    out[base + 11u] = bitcast<u32>(color.w);
  }
  out[base + 12u] = log_count;
  for (var k = 0u; k < 16u; k++) {
    out[base + 13u + k] = select(0u, log_entries[k], k < log_count);
  }
  out[base + 29u] = select(0u, 1u, native_gi_material_valid);
  ${diagnostic ? "out[base + 30u] = bitcast<u32>(native_vt_debug_value);\n  out[base + 31u] = select(0u, 1u, native_vt_debug_edge);" : ""}
}
`;
}

const shaders = variants.map((variant) => ({
  name: variant.name,
  fast: variant.fast,
  old: harness(oldModule.virtualTextureSampleWgsl(...variant.args), variant.fast, variant.diagnostic),
  new: harness(newModule.virtualTextureSampleWgsl(...variant.args), variant.fast, variant.diagnostic)
}));

/** Runs in the page. */
async function runEquivalence({ shaders, abi, configs, perConfig }) {
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  const device = await adapter.requestDevice();
  const errors = [];
  device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
  let state = 0x2545f491;
  const next = () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };
  const rand = () => next() / 4294967296;
  const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));

  const atlasSize = abi.atlasSize;
  const atlas = device.createTexture({
    size: [atlasSize, atlasSize, 2],
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
  });
  const texels = new Uint32Array(atlasSize * atlasSize);
  for (let layer = 0; layer < 2; layer++) {
    for (let index = 0; index < texels.length; index++) {
      texels[index] = next();
    }
    device.queue.writeTexture(
      { texture: atlas, origin: [0, 0, layer] },
      texels,
      { bytesPerRow: atlasSize * 4, rowsPerImage: atlasSize },
      [atlasSize, atlasSize, 1]
    );
  }
  const tableRows = 64;
  const table = device.createTexture({
    size: [abi.tableWidth, tableRows, 1],
    format: "rg32uint",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
  });
  const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear" });
  const settings = device.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const constants = device.createBuffer({ size: 1024 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const inputs = device.createBuffer({ size: perConfig * 48, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  const outBytes = perConfig * 32 * 4;

  const pipelines = [];
  for (const shader of shaders) {
    const pair = {};
    for (const side of ["old", "new"]) {
      const module = device.createShaderModule({ code: shader[side] });
      const info = await module.getCompilationInfo();
      const failures = info.messages.filter((message) => message.type === "error");
      if (failures.length) {
        throw Error(`${shader.name}/${side}: ${failures.map((m) => `${m.lineNum}:${m.message}`).join("; ")}`);
      }
      pair[side] = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
    }
    pipelines.push({ name: shader.name, fast: shader.fast, ...pair });
  }

  async function run(pipeline) {
    const out = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const read = device.createBuffer({ size: outBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: settings } },
        { binding: 1, resource: table.createView({ dimension: "2d-array" }) },
        { binding: 2, resource: atlas.createView({ dimension: "2d-array" }) },
        { binding: 3, resource: sampler },
        { binding: 4, resource: { buffer: constants } },
        { binding: 5, resource: { buffer: inputs } },
        { binding: 6, resource: { buffer: out } }
      ]
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(perConfig / 64));
    pass.end();
    encoder.copyBufferToBuffer(out, 0, read, 0, outBytes);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const result = new Uint32Array(read.getMappedRange().slice(0));
    read.unmap();
    out.destroy();
    read.destroy();
    return result;
  }

  const close = (a, b) => {
    const x = new Float32Array(new Uint32Array([a]).buffer)[0];
    const y = new Float32Array(new Uint32Array([b]).buffer)[0];
    if (Number.isNaN(x) && Number.isNaN(y)) {
      return true;
    }
    return Math.abs(x - y) <= 1e-5 * Math.max(1, Math.abs(x), Math.abs(y));
  };
  const floatWords = new Set([4, 5, 6, 7, 8, 9, 10, 11, 30]);
  const report = pipelines.map((pipeline) => ({
    name: pipeline.name,
    invocations: 0,
    mismatches: 0,
    floatOnly: 0,
    examples: [],
    coverage: { invalid: 0, sameLevel: 0, otherLevel: 0, samples: 0, records: 0, hits: 0 }
  }));

  for (let config = 0; config < configs; config++) {
    const levels = int(1, 9);
    const tail = int(0, levels - 1);
    const extent0 = [int(1, 4096), int(1, 4096)];
    const words = new Float32Array(1024);
    let page = int(0, 64);
    let tailPage = -1;
    for (let level = 0; level < levels; level++) {
      const extent = [Math.max(1, Math.floor(extent0[0] / 2 ** level)), Math.max(1, Math.floor(extent0[1] / 2 ** level))];
      const grid = [Math.ceil(extent[0] / 128), Math.ceil(extent[1] / 128)];
      const at = level * abi.mipWords;
      words[at] = extent[0];
      words[at + 1] = extent[1];
      if (level >= tail) {
        if (tailPage < 0) {
          tailPage = page;
          page += 1;
        }
        words[at + 2] = tailPage;
      } else {
        words[at + 2] = page;
        page += grid[0] * grid[1];
      }
      words[at + 3] = int(0, 120) | (int(0, 120) << 8);
    }
    const pages = Math.min(page, abi.tableWidth * tableRows);
    const entries = new Uint32Array(abi.tableWidth * tableRows * 2);
    for (let index = 0; index < pages; index++) {
      const kind = rand();
      const generation = int(1, 0xffffff);
      const effective = int(0, levels - 1);
      if (kind < 0.25) {
        entries[index * 2] = 0xffffffff;
        entries[index * 2 + 1] = next();
      } else if (kind < 0.33) {
        entries[index * 2] = int(0, 511);
        entries[index * 2 + 1] = 0;
      } else if (kind < 0.41) {
        entries[index * 2] = int(0, 511);
        entries[index * 2 + 1] = 0x80000000 | (effective << 24) | generation;
      } else {
        entries[index * 2] = int(0, 511);
        entries[index * 2 + 1] = (effective << 24) | generation;
      }
    }
    device.queue.writeTexture({ texture: table }, entries, { bytesPerRow: abi.tableWidth * 8, rowsPerImage: tableRows }, [
      abi.tableWidth,
      tableRows,
      1
    ]);
    device.queue.writeBuffer(constants, 0, words);
    device.queue.writeBuffer(
      settings,
      0,
      new Uint32Array([0, 0, 0, rand() < 0.5 ? 1 : 0, 1920, 1080, int(0, 1023), 0, 0, 0, int(0, 3), rand() < 0.5 ? 0xffffffff : 0])
    );
    const input = new Float32Array(perConfig * 12);
    const magnitude = () => 10 ** (-6 + rand() * 5) * (rand() < 0.5 ? -1 : 1);
    for (let index = 0; index < perConfig; index++) {
      const o = index * 12;
      const mode = int(0, 2);
      input[o] = rand() * 2 - 0.5;
      input[o + 1] = rand() * 2 - 0.5;
      input[o + 2] = magnitude();
      input[o + 3] = magnitude();
      input[o + 4] = magnitude();
      input[o + 5] = magnitude();
      input[o + 6] = mode;
      input[o + 7] = mode === 0 ? int(0, levels - 1) : [1, 2, 4, 8, 16][int(0, 4)];
      input[o + 8] = rand() < 0.8 ? 1 : 0;
      input[o + 9] = int(0, 15);
      input[o + 10] = levels;
      input[o + 11] = tail;
      if (mode === 0) {
        input[o] = rand();
        input[o + 1] = rand();
      }
    }
    device.queue.writeBuffer(inputs, 0, input);

    for (const [index, pipeline] of pipelines.entries()) {
      const before = await run(pipeline.old);
      const after = await run(pipeline.new);
      const entry = report[index];
      for (let invocation = 0; invocation < perConfig; invocation++) {
        if (!pipeline.fast && input[invocation * 12 + 6] === 2) {
          continue;
        }
        entry.invocations++;
        const base = invocation * 32;
        let exact = true;
        let tolerated = true;
        for (let word = 0; word < 32; word++) {
          const a = before[base + word];
          const b = after[base + word];
          if (a === b) {
            continue;
          }
          exact = false;
          if (!floatWords.has(word) || !close(a, b)) {
            tolerated = false;
          }
        }
        if (!exact && tolerated) {
          entry.floatOnly++;
        }
        if (!tolerated) {
          entry.mismatches++;
          if (entry.examples.length < 5) {
            entry.examples.push({
              config,
              invocation,
              input: Array.from(input.subarray(invocation * 12, invocation * 12 + 12)),
              old: Array.from(before.subarray(base, base + 32)),
              new: Array.from(after.subarray(base, base + 32))
            });
          }
        }
        const mode = input[invocation * 12 + 6];
        const records = after[base + 12];
        entry.coverage.records += records;
        for (let k = 0; k < Math.min(16, records); k++) {
          entry.coverage.hits += (after[base + 13 + k] & 3) === 3 ? 1 : 0;
        }
        if (mode === 0) {
          if (after[base + 1] === 0) {
            entry.coverage.invalid++;
          } else if (after[base + 2] === input[invocation * 12 + 7]) {
            entry.coverage.sameLevel++;
          } else {
            entry.coverage.otherLevel++;
          }
        } else {
          entry.coverage.samples++;
        }
      }
    }
  }
  device.destroy();
  return { report, errors };
}

const server = createServer((request, response) => {
  response.writeHead(200, { "content-type": "text/html" });
  response.end("<!doctype html><title>vt equivalence</title>");
});
await new Promise((done) => server.listen(port, "127.0.0.1", done));
const chrome = await launchChrome({
  chromium,
  executablePath: option("chrome", "C:/Program Files/Google/Chrome/Application/chrome.exe"),
  headless: true,
  extraArgs: []
});
let failed = false;
try {
  await chrome.page.goto(`http://127.0.0.1:${port}/`);
  chrome.page.setDefaultTimeout(600000);
  const result = await chrome.page.evaluate(runEquivalence, {
    shaders,
    abi: { atlasSize: VT_ATLAS_SIZE, tableWidth: VT_TABLE_WIDTH, mipWords: VT_MIP_WORDS },
    configs,
    perConfig
  });
  for (const entry of result.report) {
    console.log(
      JSON.stringify({
        variant: entry.name,
        invocations: entry.invocations,
        mismatches: entry.mismatches,
        floatOnlyDifferences: entry.floatOnly,
        coverage: entry.coverage
      })
    );
    if (entry.mismatches > 0) {
      failed = true;
      console.log(JSON.stringify(entry.examples, null, 1));
    }
  }
  if (result.errors.length) {
    failed = true;
    console.log(JSON.stringify({ errors: result.errors }));
  }
} finally {
  await chrome.close();
  server.close();
}
console.log(failed ? "VT EQUIVALENCE FAILED" : "VT EQUIVALENCE PASSED");
process.exitCode = failed ? 1 : 0;
