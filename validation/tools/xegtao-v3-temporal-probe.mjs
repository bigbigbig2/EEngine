// Observe production AO/FSR3 products; old rotating phase is a diagnostic control only.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../tools/gpu-oracle/browser.mjs";
const out = resolve(process.env.EENGINE_AO_PROBE_OUT ?? ".local/validation/xegtao-v3/temporal-noise-fixed");
await mkdir(out, { recursive: true });
const run = await launchChrome({
  chromium,
  executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
  headless: true
});
const page = run.page,
  report = { errors: [] };
page.on("pageerror", (e) => report.errors.push(String(e)));
page.on("console", (m) => {
  if (m.type() === "error") report.errors.push(m.text());
});
try {
  // Diagnostic-only old random sampler when the observer injects a nonzero
  // donor phase. Production scalar phase zero uses the unmodified Latin grid.
  await page.addInitScript(() => {
    const original = GPUDevice.prototype.createShaderModule;
    GPUDevice.prototype.createShaderModule = function (descriptor) {
      let code = descriptor.code;
      if (code.includes("// A fixed 3x3 work-grid")) {
        code = code
          .replace("let noise = (vec2f", "var noise = (vec2f")
          .replace(
            "  var visibility =",
            "  if (xe.effect.w > 0.0) { noise = xe_noise(pixel); }\n  var visibility ="
          );
      }
      return original.call(this, { ...descriptor, code });
    };
  });
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto("http://localhost:5173/modules/xegtao-living-room/index.html?devtools=1");
  await page.waitForFunction(
    () => window.__aoRoom?.report().ready || window.__aoRoom?.report().failure,
    null,
    { timeout: 180000 }
  );
  await page.evaluate(() => {
    const r = window.rendererDevTools.inspectRenderer();
    r.setAmbientOcclusionSettings({ radiusMeters: 1, finalValuePower: 5 });
    r.setFixedExposure(1.7);
    r.fsr3_enabled = true;
    r.temporal_jitter_enabled = true;
    r.invalidateTemporalHistory();
  });
  report.results = await page.evaluate(
    async (sourceRoot) => {
      const renderer = window.rendererDevTools.inspectRenderer(),
        device = renderer.device;
      const { resolveTextureView } = await import(
        `/@fs/${sourceRoot}/engine/src/render/RenderTargetViews.ts`
      );
      const n = 4096,
        bytes = n * 64;
      const gpu = device.createBuffer({
        size: bytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
      });
      const cpu = device.createBuffer({
        size: bytes,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
      });
      const code = `@group(0) @binding(0) var ao:texture_2d<f32>;
@group(0) @binding(1) var color:texture_2d<f32>;
@group(0) @binding(2) var result:texture_2d<f32>;
@group(0) @binding(3) var masks:texture_2d<f32>;
@group(0) @binding(4) var motion:texture_2d<f32>;
@group(0) @binding(5) var<storage,read_write> output:array<vec4f>;
@group(0) @binding(6) var accumulated:texture_2d<f32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u){
if(id.x>=4096u){return;}
let size=textureDimensions(color);let uv=(vec2f(f32(id.x%64u),f32(id.x/64u))+.5)/64.;
let pixel=vec2i(uv*vec2f(size)*vec2f(.78,1.));
let input=textureLoad(color,pixel,0);let resolved=textureLoad(result,pixel,0);
output[id.x*4u]=vec4f(textureLoad(ao,pixel,0).x,dot(input.rgb,vec3f(.2126,.7152,.0722)),dot(resolved.rgb,vec3f(.2126,.7152,.0722)),resolved.a);
output[id.x*4u+1u]=textureLoad(masks,pixel,0);
output[id.x*4u+2u]=textureLoad(motion,pixel,0);
output[id.x*4u+3u]=textureLoad(accumulated,pixel,0);
}`;
      const pipeline = await device.createComputePipelineAsync({
        layout: "auto",
        compute: { module: device.createShaderModule({ code }), entryPoint: "main" }
      });
      const state = renderer._defaultViewState,
        fsr = state.fsr3,
        prep = renderer._xeGtaoPreparation,
        filter = renderer._xeGtaoFilter;
      const original = fsr.addToGraph,
        originalFilter = filter.addToGraph,
        react = fsr.prepareReactivity,
        originalReact = react.addToGraph,
        originalPrep = prep.addToGraph,
        originalFrame = fsr.prepareFrame;
      const rcas = fsr.rcas,
        originalRcas = rcas.addToGraph;
      const products = new WeakMap(),
        control = { capture: false, rotate: false },
        resets = [];
      prep.addToGraph = function (graph, input) {
        return originalPrep.call(this, graph, {
          ...input,
          frame: new Proxy(input.frame, {
            get(t, k) {
              if (k === "noiseIndex" && control.rotate) return renderer.frame_count % 64;
              return Reflect.get(t, k);
            }
          })
        });
      };
      filter.addToGraph = function (graph, input) {
        const result = originalFilter.call(this, graph, input);
        products.set(graph, { ao: result.texture });
        return result;
      };
      react.addToGraph = function (graph, input) {
        const result = originalReact.call(this, graph, input);
        Object.assign(products.get(graph), { masks: result.masks, motion: input.dilatedMotion });
        return result;
      };
      rcas.addToGraph = function (graph, input) {
        Object.assign(products.get(graph), { accumulated: input.color });
        return originalRcas.call(this, graph, input);
      };
      fsr.prepareFrame = function (command, frame) {
        if (control.capture) resets.push(frame.reset);
        return originalFrame.call(this, command, frame);
      };
      fsr.addToGraph = function (graph, input, bind) {
        const result = original.call(this, graph, input, bind),
          p = products.get(graph);
        const ids = [p.ao, input.color, result, p.masks, p.motion];
        const observer = graph.add("Diagnostic/AO temporal noise", {}, (_d, values, context) => {
          if (!control.capture) return;
          const command = context.encoder;
          const pass = command.beginComputePass({ label: "Diagnostic/AO temporal noise" });
          pass.setPipeline(pipeline);
          pass.setBindGroup(
            0,
            device.createBindGroup({
              layout: pipeline.getBindGroupLayout(0),
              entries: [
                ...ids.map((id, binding) => ({ binding, resource: resolveTextureView(values.get(id)) })),
                { binding: 5, resource: { buffer: gpu } },
                { binding: 6, resource: resolveTextureView(values.get(p.accumulated)) }
              ]
            })
          );
          pass.dispatchWorkgroups(64);
          pass.end();
          command.copyBufferToBuffer(gpu, 0, cpu, 0, bytes);
        });
        for (const id of [...ids, p.accumulated]) observer.read(id);
        observer.make_side_effect();
        return result;
      };
      renderer._graphCache.destroy();
      const wait = async (count) => {
        const first = renderer.frame_count;
        while (renderer.frame_count < first + count) await new Promise((r) => setTimeout(r, 20));
      };
      const results = [];
      try {
        const initialCamera = window.__aoRoom.report().camera;
        const aim = (offset) => {
          const position = initialCamera.position.map((v, c) => v + initialCamera.forward[c] * offset);
          const target = position.map((v, c) => v + initialCamera.forward[c]);
          window.rendererDevTools.setCamera(position, target, false);
        };
        for (const scenario of [
          { name: "old-rotation-power5", rotate: true, jitter: true, power: 5 },
          { name: "production-power5", jitter: true, power: 5 },
          { name: "production-moving-power5", jitter: true, power: 5, motion: true },
          { name: "production-stopped-power5", jitter: true, power: 5 },
          { name: "production-power2.2", jitter: true, power: 2.2 },
          { name: "production-nojitter-power5", jitter: false, power: 5 }
        ]) {
          control.capture = false;
          control.rotate = scenario.rotate ?? false;
          renderer.temporal_jitter_enabled = scenario.jitter;
          renderer.setAmbientOcclusionSettings({ finalValuePower: scenario.power });
          if (scenario.name !== "production-stopped-power5") {
            renderer.invalidateTemporalHistory();
          }
          await wait(scenario.name === "production-stopped-power5" ? 32 : 128);
          const frames = [],
            evidence = [],
            resetBegin = resets.length;
          for (let i = 0; i < 48; i++) {
            if (scenario.motion) aim((i + 1) * 0.005);
            await device.queue.onSubmittedWorkDone();
            control.capture = true;
            const at = renderer.frame_count;
            while (renderer.frame_count === at) await new Promise((r) => setTimeout(r, 1));
            control.capture = false;
            await device.queue.onSubmittedWorkDone();
            await cpu.mapAsync(GPUMapMode.READ);
            frames.push(new Float32Array(cpu.getMappedRange()).slice());
            cpu.unmap();
            evidence.push(renderer.temporalHistoryEvidence());
          }
          const metrics = [];
          for (let c = 0; c < 16; c++) {
            let variance = 0,
              delta = 0,
              mean = 0,
              min = Infinity,
              max = -Infinity;
            for (let p = 0; p < n; p++) {
              let sum = 0,
                sum2 = 0;
              for (let f = 0; f < frames.length; f++) {
                const v = frames[f][p * 16 + c];
                sum += v;
                sum2 += v * v;
                min = Math.min(min, v);
                max = Math.max(max, v);
                if (f) delta += Math.abs(v - frames[f - 1][p * 16 + c]);
              }
              mean += sum / frames.length;
              variance += Math.max(0, sum2 / frames.length - (sum / frames.length) ** 2);
            }
            metrics.push({
              channel: c,
              mean: mean / n,
              rmsTemporal: Math.sqrt(variance / n),
              frameDelta: delta / (n * (frames.length - 1)),
              min,
              max
            });
          }
          results.push({
            scenario,
            metrics,
            resets: resets.slice(resetBegin),
            evidence: [evidence[0], evidence.at(-1)],
            camera: window.__aoRoom.report().camera
          });
        }
        return results;
      } finally {
        control.capture = false;
        rcas.addToGraph = originalRcas;
        fsr.addToGraph = original;
        fsr.prepareFrame = originalFrame;
        prep.addToGraph = originalPrep;
        filter.addToGraph = originalFilter;
        react.addToGraph = originalReact;
        await device.queue.onSubmittedWorkDone();
        renderer._graphCache.destroy();
        gpu.destroy();
        cpu.destroy();
      }
    },
    fileURLToPath(new URL("../../", import.meta.url))
      .replaceAll("\\", "/")
      .replace(/\/$/, "")
  );
  const result = (name) => report.results.find((item) => item.scenario.name === name);
  const baseline = result("old-rotation-power5").metrics[2].rmsTemporal;
  const fixed = result("production-power5").metrics[2].rmsTemporal;
  assert(fixed < baseline * 0.2, "Scalar AO must reduce reconstructed temporal noise by at least 80%");
  assert(
    result("production-stopped-power5").metrics[2].rmsTemporal < baseline * 0.25,
    "Motion must settle without an explicit history reset"
  );
  for (const item of report.results) {
    assert(
      item.resets.every((reset) => !reset),
      "Warm history must not reset during observations"
    );
    assert(
      item.evidence.every((value) => value.color.readValid),
      "Actual color history must remain valid"
    );
  }
  report.reduction = 1 - fixed / baseline;
  await page.screenshot({ path: resolve(out, "reproduction.png") });
  await page.evaluate(() => window.rendererDevTools.release());
  report.complete = true;
} catch (e) {
  report.failure = String(e.stack ?? e);
  process.exitCode = 1;
} finally {
  await writeFile(resolve(out, "report.json"), JSON.stringify(report, null, 2));
  await run.close();
  console.log(JSON.stringify({ complete: report.complete, failure: report.failure, errors: report.errors }));
}
