/** Full cooked-scene AO consumption checks. GPU jobs are serial. Historical
 * cost runs serve the pinned pre-change shader source, never a runtime branch. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";
import { createServer, loadConfigFromFile } from "../../../examples/node_modules/vite/dist/node/index.js";
import { summarizeCosts } from "./costs.mjs";
import { runUnit2ContactChecks } from "./unit2.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const before = process.argv.includes("--before");
const directional = process.argv.includes("--directional");
const unit2 = process.argv.includes("--unit2");
if (before) throw new Error("The pinned scalar shader-only baseline is incompatible with directional binding11. Use its complete historical revision; do not bridge production ABIs.");
const selected = process.argv.find((v) => v.startsWith("--scene="))?.slice(8);
const run = process.argv.find((v) => v.startsWith("--run="))?.slice(6);
if (run && !/^[a-z0-9-]+$/.test(run)) throw new Error("Invalid lab run label");
const output = resolve(root, ".local/validation/ao-lighting/scenes", run ?? (unit2 ? "unit2" : directional ? "directional" : before ? "before" : "after"));
await mkdir(output, { recursive: true });
const pin = "3b4c1822";
const beforeSources = new Map();
if (before) {
  for (const file of ["native_surface.ts", "native_local_lighting.ts"]) {
    beforeSources.set(file, execFileSync("git", ["show", `${pin}:engine/src/shaders/${file}`], { cwd: root, encoding: "utf8" }));
  }
}
const result = { passed: false, revision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(), beforeShaderRevision: before ? pin : null, cases: [], errors: [] };
const gpuState = () => {
  try { return execFileSync("nvidia-smi", ["--query-gpu=name,driver_version,temperature.gpu,clocks.gr,clocks.mem,power.draw", "--format=csv,noheader"], { encoding: "utf8" }).trim(); }
  catch (error) { return `unavailable: ${error.message}`; }
};
let server, chrome, sceneName;
try {
  chrome = await launchChrome({ chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true,
    extraArgs: ["--enable-unsafe-webgpu", "--disable-backgrounding-occluded-windows", "--force-device-scale-factor=1"] });
  result.chrome = chrome.chromeVersion;
  const page = chrome.page;
  await page.setViewportSize({ width: 1280, height: 720 });
  page.on("pageerror", (error) => result.errors.push({ sceneName, message: error.message }));
  page.on("console", (message) => { if (message.type() === "error") result.errors.push({ sceneName, message: message.text() }); });
  page.on("response", (response) => { if (response.status() >= 400 && !response.url().endsWith("favicon.ico")) result.errors.push({ sceneName, status: response.status(), url: response.url() }); });
  for (const [name, config, route] of [
    ["dungeon", "integrated/dungeon-warkarma-texture-compression/vite.config.ts", "/integrated/dungeon-warkarma-texture-compression/"],
    ["living-room", "modules/xegtao-living-room/vite.config.ts", "/modules/xegtao-living-room/"]
  ]) {
    if (selected && selected !== name) continue;
    sceneName = name;
    const loaded = await loadConfigFromFile({ command: "serve", mode: "development" }, resolve(root, "examples", config));
    assert.ok(loaded);
    server = await createServer({ ...loaded.config, configFile: false,
      plugins: [...(loaded.config.plugins ?? []), ...(before ? [{ name: "pinned-before-surface", enforce: "pre", transform(_code, id) {
        const path = id.replaceAll("\\", "/").split("?")[0];
        for (const [file, code] of beforeSources) {
          if (path.endsWith(`/engine/src/shaders/${file}`)) return { code, map: null };
        }
      } }] : [])],
      cacheDir: resolve(output, `vite-${name}`),
      server: { ...loaded.config.server, host: "127.0.0.1", port: 5193, strictPort: false, open: false, hmr: false, watch: null } });
    await server.listen();
    const camera = directional || unit2 ? [14,2.5,-11.8,15.7,.8,-9.5] : [17.04724855710812, 4.370773084056567, -15.335289432684998, 5.283731592338998, -0.6649391345019048, -10.354894081612958];
    const sceneUrl = `http://127.0.0.1:${server.httpServer.address().port}${route}?devtools=1&aoLightingValidation=1&fixedExposure=5&performanceCapture=1&performanceCamera=${camera.join(",")}`;
    await page.goto(sceneUrl + (before || unit2 ? "" : "&aoLightingMaterialProbe=1"), { waitUntil: "domcontentloaded" });
    await page.waitForFunction((n) => {
      const r = n === "dungeon" ? window.dungeonDemo?.report() : window.__aoRoom?.report();
      if (r?.failure) throw new Error(r.failure);
      return n === "dungeon" ? r?.load?.fullGeometrySettled : r?.ready;
    }, name, { timeout: 360000 });
    console.log(name, before ? "before" : "after", "full scene ready");
    await page.evaluate(async ({ name, engineUrl, directional }) => {
      const { renderer: getRenderer, scene } = window.__aoLightingValidation;
      const renderer = getRenderer();
      renderer.device.addEventListener("uncapturederror", event => console.error(`AO lab GPU error: ${event.error.message}`));
      // Keep this lab's locked lighting conditions independent of demo defaults.
      renderer.shadowVisibilityEnabled = !directional;
      renderer.fsr3_enabled = false;
      renderer.temporal_jitter_enabled = false;
      renderer.bloom_enabled = false;
      renderer.setAmbientOcclusionSettings({ enabled: true, quality: "high", radiusMeters: name === "dungeon" ? 1 : 0.5, strength: 1, finalValuePower: 2.2, denoisePasses: 1 });
      renderer.setScreenSpaceReflectionsSettings({ enabled: false });
      scene.physical_environment.setLightingDiagnostic("all", false);
      if (name === "living-room") {
        const element = document.getElementById("view");
        element.value = "material";
        element.dispatchEvent(new Event("change", { bubbles: true }));
      }
      const { decodeFloat16 } = await import(`${engineUrl}/core/Float16.ts`);
      const meshletAbi = await import(`${engineUrl}/gpu/GpuMeshletRasterWorkAbi.ts`);
      const visibilityAbi = await import(`${engineUrl}/gpu/GpuVisibilityKeyAbi.ts`);
      const surface = renderer._defaultViewState.surface;
      const encode = surface.encode.bind(surface);
      const prepare = surface.prepareFrameNow.bind(surface);
      let sourceFrame;
      surface.prepareFrameNow = (frame, bins) => { sourceFrame = frame; return prepare(frame, bins); };
      const snapshots = new Map();
      let pending = null;
      const copy = (encoder, texture) => {
        if (!pending || pending.encoded) return;
        if (!(texture.usage & GPUTextureUsage.COPY_SRC)) throw Error(`capture texture lacks COPY_SRC: ${texture.label}`);
        pending.width = texture.width; pending.height = texture.height;
        pending.row = Math.ceil(texture.width * 8 / 256) * 256;
        pending.buffer = renderer.device.createBuffer({ size: pending.row * texture.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        encoder.copyTextureToBuffer({ texture }, { buffer: pending.buffer, bytesPerRow: pending.row }, [texture.width, texture.height]);
        if (pending.stage === "surface") {
          pending.input = {
            mode: sourceFrame.lightingDiagnostic,
            camera: [...sourceFrame.cameraPosition],
            view: Array.from(sourceFrame.viewMatrix),
            publication: sourceFrame.publication.entries.map((entry) => [entry.materialSlot, entry.programIndex, entry.signature, entry.valueRevision]),
          };
          pending.exposure = renderer.device.createBuffer({ size: 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
          encoder.copyBufferToBuffer(sourceFrame.preExposure, 0, pending.exposure, 0, 4);
          pending.inputRow = Math.ceil(texture.width * 4 / 256) * 256;
          pending.geometry = renderer.device.createBuffer({ size: pending.inputRow * texture.height * 2, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
          encoder.copyTextureToBuffer({ texture: sourceFrame.visibility }, { buffer: pending.geometry, bytesPerRow: pending.inputRow }, [texture.width, texture.height]);
          encoder.copyTextureToBuffer({ texture: sourceFrame.depth, aspect: "depth-only" }, { buffer: pending.geometry, offset: pending.inputRow * texture.height, bytesPerRow: pending.inputRow }, [texture.width, texture.height]);
          pending.work = renderer.device.createBuffer({ size: sourceFrame.generationSource.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
          encoder.copyBufferToBuffer(sourceFrame.generationSource, 0, pending.work, 0, sourceFrame.generationSource.size);
        }
        pending.encoded = true;
      };
      surface.encode = (encoder) => {
        encode(encoder);
        if (pending?.stage === "surface") copy(encoder, surface.hdr);
      };
      const rcas = renderer._defaultViewState.fsr3.rcas;
      const addRcas = rcas.addToGraph.bind(rcas);
      rcas.addToGraph = (graph, input) => {
        const output = addRcas(graph, input);
        // Validation-only readback permission; the normal RCAS product is not
        // copyable. Add it before allocation, not to the production pass.
        graph.getDescriptor(output).usage |= GPUTextureUsage.COPY_SRC;
        const observe = graph.add("AO lab/final FSR3 output", {}, (_data, resources, execution) => {
          if (pending?.stage === "fsr") {
            const texture = resources.get(output);
            copy(execution.encoder.gpu_encoder, texture.gpu_texture ?? texture);
          }
        });
        observe.read(output);
        observe.make_side_effect();
        return output;
      };
      const instrumented = new WeakSet();
      const sameWinner = (a, b, p) => {
        if (!a.geometry || !b.geometry) return true;
        if (a.geometry[p * 2 + 1] !== b.geometry[p * 2 + 1]) return false;
        const ak = a.geometry[p * 2], bk = b.geometry[p * 2];
        if (ak === visibilityAbi.GPU_VISIBILITY_KEY_EMPTY || bk === visibilityAbi.GPU_VISIBILITY_KEY_EMPTY) return ak === bk;
        if ((ak >>> visibilityAbi.GPU_VISIBILITY_KEY_LOCAL_PRIMITIVE_SHIFT) !== (bk >>> visibilityAbi.GPU_VISIBILITY_KEY_LOCAL_PRIMITIVE_SHIFT)) return false;
        const header = meshletAbi.GPU_MESHLET_WORK_QUEUE_HEADER_STRIDE / 4;
        const stride = meshletAbi.GPU_MESHLET_RASTER_WORK_RECORD_STRIDE / 4;
        const ai = header + (ak & visibilityAbi.GPU_VISIBILITY_KEY_MESHLET_WORK_SLOT_MASK) * stride;
        const bi = header + (bk & visibilityAbi.GPU_VISIBILITY_KEY_MESHLET_WORK_SLOT_MASK) * stride;
        if (ai + stride > a.work.length || bi + stride > b.work.length) throw Error("visibility key exceeds captured queue");
        for (let c = 0; c < stride; c++) if (a.work[ai + c] !== b.work[bi + c]) return false;
        return true;
      };
      window.__aoProbe = {
        renderer, scene, snapshots,
        request(label, stage) {
          if (pending) throw Error("capture pending");
          if (stage === "reflected") {
            const owner = renderer._defaultViewState.reflection;
            if (!owner) throw Error("missing real reflection owner");
            if (!instrumented.has(owner)) {
              instrumented.add(owner);
              const encodeReflection = owner.encode.bind(owner);
              owner.encode = (encoder) => { const output = encodeReflection(encoder); if (pending?.stage === "reflected") copy(encoder, output); return output; };
            }
          }
          pending = { label, stage, encoded: false };
        },
        get encoded() { return pending?.encoded ?? false; },
        async finish() {
          const current = pending;
          await current.buffer.mapAsync(GPUMapMode.READ);
          const words = new Uint16Array(current.buffer.getMappedRange());
          const rgb = new Float32Array(current.width * current.height * 3);
          let sum = 0, positive = 0, negative = 0, minimum = Infinity, maximum = -Infinity;
          for (let y = 0; y < current.height; y++) for (let x = 0; x < current.width; x++) for (let c = 0; c < 3; c++) {
            const v = decodeFloat16(words[y * current.row / 2 + x * 4 + c]);
            // FsrRcasF is a signed sharpening filter without output clamp;
            // Surface / reflection radiance retains its nonnegative contract.
            if (!Number.isFinite(v) || (v < 0 && current.stage !== "fsr")) throw Error(`invalid HDR ${x}/${y}/${c}: ${v}`);
            rgb[(y * current.width + x) * 3 + c] = v; sum += v; if (v > 0) positive++;
            if (v < 0) negative++;
            minimum = Math.min(minimum, v); maximum = Math.max(maximum, v);
          }
          current.buffer.unmap(); current.buffer.destroy();
          if (current.exposure) {
            await current.exposure.mapAsync(GPUMapMode.READ);
            current.input.preExposure = new Float32Array(current.exposure.getMappedRange())[0];
            current.exposure.unmap(); current.exposure.destroy();
          }
          let geometry;
          if (current.geometry) {
            await current.geometry.mapAsync(GPUMapMode.READ);
            const words = new Uint32Array(current.geometry.getMappedRange());
            geometry = new Uint32Array(current.width * current.height * 2);
            for (let y = 0; y < current.height; y++) for (let x = 0; x < current.width; x++) {
              const p = y * current.width + x;
              geometry[p * 2] = words[y * current.inputRow / 4 + x];
              geometry[p * 2 + 1] = words[(current.height + y) * current.inputRow / 4 + x];
            }
            current.geometry.unmap(); current.geometry.destroy();
          }
          let work;
          if (current.work) {
            await current.work.mapAsync(GPUMapMode.READ);
            work = new Uint32Array(current.work.getMappedRange()).slice();
            current.work.unmap(); current.work.destroy();
            for (const field of ["overflowCount", "invalidCount"]) {
              if (work[meshletAbi.GPU_MESHLET_WORK_QUEUE_HEADER_OFFSETS[field] / 4] !== 0) throw Error(`invalid captured work queue: ${field}`);
            }
          }
          snapshots.set(current.label, { rgb, geometry, work, width: current.width, height: current.height, input: current.input });
          pending = null;
          return { label: current.label, stage: current.stage, width: current.width, height: current.height, mean: sum / rgb.length, positive, negative, minimum, maximum, input: current.input };
        },
        difference(onName, offName) {
          const on = snapshots.get(onName), off = snapshots.get(offName);
          const bins = Array.from({ length: 12 }, (_, index) => ({ index, sum: 0, square: 0, baselineSum: 0, baselineSquare: 0, maximum: 0, stableMaximum: 0, changedWinners: 0, count: 0, darkened: 0, brightened: 0 }));
          for (let p = 0; p < on.rgb.length / 3; p++) {
            const x = p % on.width, y = Math.floor(p / on.width);
            const bin = bins[Math.min(2, Math.floor(y * 3 / on.height)) * 4 + Math.min(3, Math.floor(x * 4 / on.width))];
            const comparable = !!on.geometry && !!off.geometry;
            const stable = comparable && sameWinner(on, off, p);
            if (comparable && !stable) bin.changedWinners++;
            for (let c = 0; c < 3; c++) {
              const d = off.rgb[p * 3 + c] - on.rgb[p * 3 + c];
              bin.sum += d; bin.square += d * d; bin.maximum = Math.max(bin.maximum, Math.abs(d)); bin.count++;
              bin.baselineSum += off.rgb[p * 3 + c]; bin.baselineSquare += off.rgb[p * 3 + c] ** 2;
              if (stable) bin.stableMaximum = Math.max(bin.stableMaximum, Math.abs(d));
              if (d > 0) bin.darkened++; if (d < 0) bin.brightened++;
            }
          }
          return bins.map((b) => ({ region: b.index, meanOffMinusOn: b.sum / b.count, rms: Math.sqrt(b.square / b.count), relativeMeanDrift: b.sum / Math.max(b.baselineSum, 1e-20), relativeRms: Math.sqrt(b.square / Math.max(b.baselineSquare, 1e-20)), maxAbsolute: b.maximum, maxStableWinnerAbsolute: on.geometry && off.geometry ? b.stableMaximum : null, changedWinners: on.geometry && off.geometry ? b.changedWinners : null, darkened: b.darkened, brightened: b.brightened }));
        },
        region(label, box, baseline) {
          const image = snapshots.get(label), prior = baseline ? snapshots.get(baseline) : null;
          let sum = 0, oldSum = 0, count = 0, maximum = 0, changed = 0, darkest = Infinity, brightest = 0;
          for (let y = box[1]; y < box[3]; y++) for (let x = box[0]; x < box[2]; x++) {
            const p = y * image.width + x;
            if (prior && !sameWinner(image, prior, p)) { changed++; continue; }
            let value = 0, old = 0;
            for (let c = 0; c < 3; c++) {
              value += image.rgb[p * 3 + c] / 3;
              if (prior) old += prior.rgb[p * 3 + c] / 3;
            }
            sum += value; oldSum += old; count++;
            darkest = Math.min(darkest, value); brightest = Math.max(brightest, value);
            if (prior) maximum = Math.max(maximum, Math.abs(value - old));
          }
          if (!count) throw Error(`empty contact region ${label}`);
          return { box, count, changedWinners: changed, mean: sum / count, minimum: darkest, maximum: brightest,
            baselineMean: prior ? oldSum / count : null, relativeDarkening: prior && oldSum > 0 ? 1 - sum / oldSum : null,
            maxAbsoluteDifference: prior ? maximum : null };
        },
        inputDrift(prefix) {
          const first = snapshots.get(`${prefix}-all`), repeat = snapshots.get(`${prefix}-all-repeat`);
          let pixels = 0, depthChanged = 0, keyChanged = 0;
          const samples = [];
          for (let p = 0; p < first.rgb.length / 3; p++) {
            if ([0, 1, 2].every((c) => first.rgb[p * 3 + c] === repeat.rgb[p * 3 + c])) continue;
            pixels++;
            if (first.geometry[p * 2] !== repeat.geometry[p * 2]) keyChanged++;
            if (first.geometry[p * 2 + 1] !== repeat.geometry[p * 2 + 1]) depthChanged++;
            if (samples.length < 8) samples.push({ pixel: p, first: [...first.geometry.slice(p * 2, p * 2 + 2)], repeat: [...repeat.geometry.slice(p * 2, p * 2 + 2)] });
          }
          return { pixels, depthChanged, keyChanged, samples };
        },
        lobeSum(prefix) {
          const all = snapshots.get(`${prefix}-all`).rgb;
          const modes = ["all", "diffuse-only", "base-specular-only", "coat-only", "direct-only", "emissive-only"];
          const inputs = modes.map((mode) => {
            const { mode: capturedMode, ...input } = snapshots.get(`${prefix}-${mode}`).input;
            if (capturedMode !== mode) throw Error(`stale diagnostic state: ${capturedMode} != ${mode}`);
            return JSON.stringify(input);
          });
          if (!inputs.every((input) => input === inputs[0])) throw Error("camera/material/exposure drift across lobe captures");
          const parts = modes.slice(1).map((mode) => snapshots.get(`${prefix}-${mode}`).rgb);
          let maximum = 0, changedWinners = 0, checked = 0;
          for (let i = 0; i < all.length; i++) {
            const pixel = Math.floor(i / 3);
            if (!modes.every((mode) => sameWinner(snapshots.get(`${prefix}-all`), snapshots.get(`${prefix}-${mode}`), pixel))) {
              if (i % 3 === 0) changedWinners++;
              continue;
            }
            // Unlit winners intentionally remain visible in every diagnostic.
            if (parts.every((part) => part[i] === all[i])) continue;
            checked++;
            const sum = parts.reduce((s, p) => s + p[i], 0), error = Math.abs(all[i] - sum);
            // One rounding per half HDR component plus final sum rounding.
            if (error > Math.max(2 ** -20, Math.abs(all[i]) * 0.0025)) {
              const inputs = ["all", "diffuse-only", "base-specular-only", "coat-only", "direct-only", "emissive-only"].map((mode) => snapshots.get(`${prefix}-${mode}`).input);
              const p = Math.floor(i / 3);
              const winners = modes.map((mode) => [...snapshots.get(`${prefix}-${mode}`).geometry.slice(p * 2, p * 2 + 2)]);
              throw Error(`${prefix} lobe sum ${i}: ${all[i]} != ${sum}; parts=${parts.map((part) => part[i])}; winners=${JSON.stringify(winners)}; inputs=${JSON.stringify(inputs)}`);
            }
            maximum = Math.max(maximum, error);
          }
          if (checked === 0) throw Error("missing common lit winner domain");
          return { maximum, checkedComponents: checked, changedWinners };
        }
      };
    }, { name, directional, engineUrl: `/@fs/${resolve(root, "engine/src").replaceAll("\\", "/")}` });
    const settle = async (frames = 32) => {
      const start = await page.evaluate(() => window.__aoProbe.renderer.frame_count);
      await page.waitForFunction((frame) => window.__aoProbe.renderer.frame_count >= frame, start + frames, { timeout: 180000 });
    };
    const configure = async (ao, ssr, lighting = "all", temporal = false) => {
      await page.evaluate(async ({ ao, ssr, lighting, temporal }) => {
        const { renderer, scene } = window.__aoProbe;
        // Frame counts observe submission, not completion. Finish the previous
        // diagnostic state before editing shared live frame inputs.
        await renderer.device.queue.onSubmittedWorkDone();
        renderer.setAmbientOcclusionSettings({ enabled: ao });
        renderer.setScreenSpaceReflectionsSettings({ enabled: ssr });
        renderer.fsr3_enabled = temporal;
        renderer.temporal_jitter_enabled = temporal;
        scene.physical_environment.setLightingDiagnostic(lighting, false);
        if (!temporal) renderer.invalidateTemporalHistory();
      }, { ao, ssr, lighting, temporal });
      await settle();
      if (name === "dungeon") {
        await page.waitForFunction(() => {
          const { renderer, scene } = window.__aoProbe;
          return renderer.sceneRefinementEvidence(scene)?.phase === "view-settled";
        }, null, { timeout: 360000 });
      }
      await page.evaluate(() => window.__aoProbe.renderer.device.queue.onSubmittedWorkDone());
    };
    const record = { name, original: await page.evaluate((n) => n === "dungeon" ? window.dungeonDemo.report() : window.__aoRoom.report(), name), captures: [], differences: [], costs: [] };
    result.cases.push(record);
    const capture = async (label, screenshot = false, stage = "surface") => {
      await page.evaluate(({ label, stage }) => window.__aoProbe.request(label, stage), { label, stage });
      await page.waitForFunction(() => window.__aoProbe.encoded, null, { timeout: 60000 });
      record.captures.push(await page.evaluate(() => window.__aoProbe.finish()));
      assert.ok(record.captures.at(-1).positive > 0 || label.endsWith("coat-only") || label.endsWith("emissive-only"), `${label}: empty full-scene radiance readback`);
      if (screenshot) {
        await page.locator(name === "dungeon" ? "#debug-panel" : "#panel").evaluate((e) => { e.style.visibility = "hidden"; });
        await page.locator("#viewport").screenshot({ path: resolve(output, `${name}-${label}.png`) });
      }
    };
    if (unit2) {
      assert.equal(name, "dungeon", "Unit2 contact matrix uses the original Dungeon");
      await runUnit2ContactChecks({ page, configure, capture, settle, record, camera, output, gpuState });
      await page.evaluate(() => window.dungeonDemo.release());
      await page.goto("about:blank");
      await server.close(); server = null;
      await writeFile(resolve(output, `${name}.json`), JSON.stringify(record, null, 2));
      continue;
    }
    if (!before) {
      for (const ao of [false, true]) {
        const prefix = ao ? "on" : "off";
        for (const mode of ["all", "diffuse-only", "base-specular-only", "coat-only", "direct-only", "emissive-only"]) {
          await configure(ao, false, mode);
          await capture(`${prefix}-${mode}`, mode === "all" || mode === "base-specular-only");
        }
        await configure(ao, false, "all");
        await capture(`${prefix}-all-repeat`);
        const repeat = await page.evaluate((prefix) => window.__aoProbe.difference(`${prefix}-all-repeat`, `${prefix}-all`), prefix);
        record[`${prefix}RepeatDifference`] = repeat;
        record[`${prefix}InputDrift`] = await page.evaluate((prefix) => window.__aoProbe.inputDrift(prefix), prefix);
        assert.ok(repeat.every((region) => region.maxStableWinnerAbsolute === 0), `${name}/${prefix} same-winner input drift: ${JSON.stringify(record[`${prefix}InputDrift`])}`);
        record[`${prefix}LobeSum`] = await page.evaluate((p) => window.__aoProbe.lobeSum(p), prefix);
      }
      for (const mode of ["all", "diffuse-only", "base-specular-only", "coat-only", "direct-only", "emissive-only"]) {
        const regions = await page.evaluate((mode) => window.__aoProbe.difference(`on-${mode}`, `off-${mode}`), mode);
        if (mode === "direct-only" || mode === "emissive-only") assert.ok(regions.every((r) => r.maxStableWinnerAbsolute === 0), `${name}/${mode} changed with AO on the same receiver`);
        record.differences.push({ mode, regions });
      }
      assert.ok(record.differences.find((v) => v.mode === "all").regions.some((r) => r.maxAbsolute > 0), `${name} final AO disconnected`);
      for (const ao of [false, true]) {
        await configure(ao, true);
        await capture(`ssr-${ao ? "on" : "off"}`, true, "reflected");
      }
      record.differences.push({ mode: "SSSR-final", regions: await page.evaluate(() => window.__aoProbe.difference("ssr-on", "ssr-off")) });
      await configure(true, true, "all", true);
      await capture("FSR3-AO-SSSR", true);
      record.temporal = await page.evaluate(() => window.__aoProbe.renderer.temporalHistoryEvidence());
      // Full geometry/material stress, not a reduced surrogate scene. Preserve
      // each authored graph and textures; override only named material outputs.
      await page.evaluate(() => {
        const { renderer, scene } = window.__aoProbe;
        const runtime = renderer.graphics.render_world.runtime(scene);
        for (const { material } of runtime.nativeMaterials.materialSources) {
          if (material.is_unlit) continue;
          material.appearance_inputs.set("aoProbeMix", [1]);
        }
      });
      for (const ao of [false, true]) {
        for (const mode of ["base-specular-only", "coat-only"]) {
          await configure(ao, false, mode);
          await capture(`stress-${ao ? "on" : "off"}-${mode}`);
        }
      }
      for (const mode of ["base-specular-only", "coat-only"]) {
        const regions = await page.evaluate((m) => window.__aoProbe.difference(`stress-on-${m}`, `stress-off-${m}`), mode);
        assert.ok(regions.some((r) => r.maxAbsolute > 0), `${name} full-scene stress ${mode} disconnected`);
        record.differences.push({ mode: `full-scene-material-stress-${mode}`, regions });
      }
      // Restore the original scene before measuring the normal production path.
      await page.goto(sceneUrl, { waitUntil: "domcontentloaded" });
      await page.waitForFunction((n) => {
        const r = n === "dungeon" ? window.dungeonDemo?.report() : window.__aoRoom?.report();
        if (r?.failure) throw Error(r.failure);
        return n === "dungeon" ? r?.load?.fullGeometrySettled : r?.ready;
      }, name, { timeout: 360000 });
    }
    await page.evaluate(({name,directional}) => {
      const { scene, renderer: getRenderer } = window.__aoLightingValidation;
      const renderer = getRenderer();
      renderer.shadowVisibilityEnabled = !directional;
      if (name === "living-room") { const e = document.getElementById("view"); e.value = "material"; e.dispatchEvent(new Event("change", { bubbles: true })); }
      renderer.fsr3_enabled = true; renderer.temporal_jitter_enabled = true; renderer.bloom_enabled = false;
      renderer.setAmbientOcclusionSettings({ enabled: true, quality: "high", radiusMeters: name === "dungeon" ? 1 : 0.5, strength: 1, finalValuePower: 2.2, denoisePasses: 1 });
      scene.physical_environment.setLightingDiagnostic("all", false);
    }, {name,directional});
    for (const ssr of [false, true]) {
      await page.evaluate((enabled) => window.__aoLightingValidation.renderer().setScreenSpaceReflectionsSettings({ enabled }), ssr);
      const start = await page.evaluate(() => window.__aoLightingValidation.renderer().frame_count);
      await page.waitForFunction((frame) => window.__aoLightingValidation.renderer().frame_count >= frame, start + 80, { timeout: 180000 });
      const gpuBefore = gpuState();
      await page.evaluate(() => window.rendererDevTools.beginCapture({ frames: 48, warmup: 8, timestampEveryAttempts: 1 }));
      await page.waitForFunction(() => ["finalized", "partial"].includes(window.rendererDevTools.status().capture?.state), null, { timeout: 180000 });
      const document = await page.evaluate(() => window.rendererDevTools.capture());
      await page.evaluate(() => window.rendererDevTools.releaseCapture());
      assert.equal(document.capture.state, "finalized");
      const cost = { ssr, gpuBefore, gpuAfter: gpuState(), document };
      await writeFile(resolve(output, `${name}-cost-ssr-${ssr}.json`), JSON.stringify(cost, null, 2));
      record.costs.push({ ssr, gpuBefore: cost.gpuBefore, gpuAfter: cost.gpuAfter, stages: summarizeCosts(document, ssr) });
      console.log(name, "cost", ssr, "complete");
    }
    await page.evaluate(async (name) => name === "dungeon" ? window.dungeonDemo.release() : window.__aoRoom.dispose(), name);
    await page.goto("about:blank");
    await server.close(); server = null;
    await writeFile(resolve(output, `${name}.json`), JSON.stringify(record, null, 2));
  }
  assert.deepEqual(result.errors, []);
  result.passed = true;
} catch (error) {
  result.failure = error.stack;
  process.exitCode = 1;
} finally {
  await writeFile(resolve(output, selected ? `report-${selected}.json` : "report.json"), JSON.stringify(result, null, 2));
  await chrome?.close(); await server?.close();
  console.log(JSON.stringify({ passed: result.passed, failure: result.failure, errors: result.errors }));
}
