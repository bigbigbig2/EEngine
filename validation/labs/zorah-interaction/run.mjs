import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

// Exercise the real example, its event handlers and normal Renderer submits.
// This is a loading/liveness regression, not a steady-state PERF qualification.
const { chromium } = createRequire(new URL("../../package.json", import.meta.url))("playwright-core");
const ts = createRequire(new URL("../../../engine/package.json", import.meta.url))("typescript");
const output = resolve(process.argv[2] ?? `.local/zorah-interaction-${Date.now()}`);
const origin = process.argv[3] ?? "http://127.0.0.1:5173";
await fs.mkdir(output, { recursive: false });
const save = (name, data) => fs.writeFile(resolve(output, name + ".json"), JSON.stringify(data, null, 2));
const errors = [];
const stress = process.env.ZORAH_STRESS === "1";
const quality = process.env.ZORAH_QUALITY === "1";
const performanceRun = process.env.ZORAH_PERF === "1";
// Opt-in per-pass GPU breakdown (all native scopes) after the 3-scope capture; perf runs only.
const performanceBreakdown = performanceRun && process.env.ZORAH_PERF_BREAKDOWN === "1";
const maxHoldSeconds = Number(process.env.ZORAH_MAX_HOLD_SECONDS ?? 300);
assert.ok(Number.isFinite(maxHoldSeconds) && maxHoldSeconds >= 30 && maxHoldSeconds <= 1200);
// The example's panel default; override when testing another detail level.
const expectedSse = Number(process.env.ZORAH_EXPECTED_SSE ?? 4);
assert.ok(Number.isFinite(expectedSse) && expectedSse > 0);
const rapid = stress || process.env.ZORAH_RAPID === "1";
let browser;
let phase = "launch";
let page;
let cdp, browserCdp;
const cpuSnapshot = async () => ({
  atMs: Date.now(),
  mainThread: await cdp.send("Performance.getMetrics"),
  processes: await browserCdp.send("SystemInfo.getProcessInfo"),
});
const buildBefore = await fs.readFile(resolve("engine/.test-dist/.build-identity.json"), "utf8");
await save("build-before", JSON.parse(buildBefore));
const distance = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]));
async function sample() {
  return page.evaluate(() => {
    const r = window.__zorah.report();
    const s = r.streaming;
    const products = s?.products ?? [];
    const sum = (key) => products.reduce((total, p) => total + (p[key] ?? 0), 0);
    return {
      at: performance.now(),
      phase: r.phase,
      failure: r.failure,
      frame: r.frame,
      camera: r.camera,
      sse: r.sse,
      resolution: r.resolution,
      adapter: r.adapter,
      sourceTriangles: r.sourceTriangles,
      placements: r.totalPlacements,
      refinement: r.refinement,
      worlds: r.publication?.worlds,
      sharedCpuMetadata: r.publication?.sharedGeometryMetadataBytes,
      source: r.activation?.source,
      scheduler: s?.scheduler,
      replacement: s?.replacement,
      pagePublication: s?.publication,
      feedback: s?.feedback,
      delivery: { observedBytes: r.observedAssetBytes, observedRanges: r.completedRanges },
      preparation: window.testInspect?.(),
      trace: window.testTrace?.(),
      work: s?.workStatus,
      gpu: r.geometryGpu,
      heap: s?.residency?.residentClusters,
      resident: {
        pages: sum("residentPages"),
        bytes: sum("residentBytes"),
        pins: sum("pinnedPages"),
        retiring: sum("retiringPages"),
        evictions: sum("evictedPages"),
        failedPages: sum("failedPages"),
      },
      longTasks: window.testLongTasks,
      submission: window.__zorahFrameEvidence?.(),
      gpuErrors: r.gpuErrors,
      effects: r.effects,
      cpuFrameMs: r.cpuFrameMs,
      events: window.testInputs.splice(0),
    };
  });
}
function check(r) {
  assert.equal(r.failure, null, r.failure ?? "");
  assert.notEqual(r.refinement?.phase, "failed", r.refinement?.error ?? "");
  for (const world of r.worlds ?? []) assert.equal(world.error, null, String(world.error));
  assert.equal(r.sse, expectedSse);
  assert.deepEqual(r.resolution.output, [1920, 1080]);
  assert.deepEqual(r.resolution.internal, [1920, 1080]);
  assert.equal(r.resolution.pixelRatio, 1);
  assert.equal(r.sourceTriangles, 1627207159);
  assert.equal(r.placements, 19067);
  assert.deepEqual(r.gpuErrors, []);
}
/** Example actions live in nested collapsible panel folders; expand every collapsed
 * ancestor folder with a real click on its title, then click the action. */
async function clickAction(name) {
  const button = page.getByRole("button", { name, exact: true });
  for (let attempt = 0; attempt < 6 && !(await button.isVisible().catch(() => false)); attempt++) {
    const marked = await page.evaluate((label) => {
      for (const node of document.querySelectorAll("[data-lab-expand]")) node.removeAttribute("data-lab-expand");
      const target = [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
      if (!target) return false;
      const folders = [];
      for (let node = target.parentElement; node; node = node.parentElement) {
        if (node.classList?.contains("tp-fldv") && !node.classList.contains("tp-fldv-expanded")) folders.push(node);
      }
      const outermost = folders.at(-1);
      const title = outermost?.querySelector(":scope > .tp-fldv_b, :scope > button");
      if (!title) return false;
      title.setAttribute("data-lab-expand", "1");
      return true;
    }, name);
    if (!marked) break;
    await page.locator("[data-lab-expand]").first().click();
    await page.waitForTimeout(300);
  }
  await button.click();
}
/** Shared panel boolean bindings (e.g. the frame-control pause) are Tweakpane
 * checkboxes; expand their folders the same way, then click the real input. */
async function toggleBinding(label) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const state = await page.evaluate((text) => {
      for (const node of document.querySelectorAll("[data-lab-expand],[data-lab-toggle]")) {
        node.removeAttribute("data-lab-expand");
        node.removeAttribute("data-lab-toggle");
      }
      const row = [...document.querySelectorAll(".tp-lblv")].find((node) => node.querySelector(".tp-lblv_l")?.textContent?.trim() === text);
      const input = row?.querySelector("input[type=checkbox]");
      if (!input) return "missing";
      const folders = [];
      for (let node = row.parentElement; node; node = node.parentElement) {
        if (node.classList?.contains("tp-fldv") && !node.classList.contains("tp-fldv-expanded")) folders.push(node);
      }
      if (folders.length) {
        folders.at(-1).querySelector(":scope > .tp-fldv_b")?.setAttribute("data-lab-expand", "1");
        return "expand";
      }
      (input.closest("label") ?? row.querySelector(".tp-ckbv_l") ?? input).setAttribute("data-lab-toggle", "1");
      return "ready";
    }, label);
    if (state === "missing") throw new Error(`Panel binding '${label}' not found`);
    if (state === "ready") {
      await page.locator("[data-lab-toggle]").first().click();
      return;
    }
    await page.locator("[data-lab-expand]").first().click();
    await page.waitForTimeout(300);
  }
  throw new Error(`Panel binding '${label}' stayed collapsed`);
}
async function hold(name, maxSeconds = maxHoldSeconds) {
  phase = name;
  const cpuBefore = await cpuSnapshot();
  const started = Date.now(),
    rows = [];
  let consecutive = 0;
  let lastProgress = Date.now(),
    previous = "",
    stalledSaved = false;
  for (;;) {
    const r = await sample();
    rows.push(r);
    await save("live", { phase, seconds: (Date.now() - started) / 1000, last: r });
    check(r);
    const world = r.worlds?.[0];
    const progress = JSON.stringify([
      world?.pendingModels,
      r.source?.fetchedBytes,
      r.source?.sharedPreparation?.encodedBytes,
      r.delivery.observedBytes,
      r.resident.pages,
    ]);
    if (progress !== previous) {
      lastProgress = Date.now();
      previous = progress;
    }
    if (
      !stalledSaved &&
      world?.pendingModels > 0 &&
      r.scheduler?.pending === 0 &&
      Date.now() - lastProgress > 20000
    ) {
      await save(name + "-stalled", r);
      stalledSaved = true;
    }
    const complete =
      r.refinement?.phase === "view-settled" &&
      world?.pendingModels === 0 &&
      !world?.dirty &&
      !world?.preparing &&
      r.scheduler?.pending === 0 &&
      r.scheduler?.staged === 0;
    consecutive = complete ? consecutive + 1 : 0;
    if (consecutive >= 5 || Date.now() - started > maxSeconds * 1000) break;
    await page.waitForTimeout(1000);
  }
  await save(name, { rows, errors });
  await save(name + "-cpu", { before: cpuBefore, after: await cpuSnapshot() });
  await page.screenshot({ path: resolve(output, name + ".png") });
  const coverage = rows.at(-1).preparation?.coarse;
  if (coverage) {
    assert.equal(coverage.pendingRows, 0, "complete coarse publication cannot contain missing Model parts");
    assert.equal(coverage.missingRoots, 0, "all multi-terminal coarse pages must be mapped");
    assert.equal(coverage.unpinnedRoots, 0, "camera motion must not unpin complete coarse coverage");
    assert.equal(coverage.rootPages, 4155, "the complete unchanged Zorah base must survive every turn");
  }
  if (quality && ["initial", "turn-stop", "walk-stop", "return"].includes(name)) {
    const capture = await page.evaluate((name) => window.testCapture(name), name);
    await save(name + "-depth", { ...capture, depthBase64: undefined, keyBase64: undefined });
    await fs.writeFile(resolve(output, name + "-depth.f32"), Buffer.from(capture.depthBase64, "base64"));
    await fs.writeFile(resolve(output, name + "-key.u32x2"), Buffer.from(capture.keyBase64, "base64"));
  }
  assert.ok(consecutive >= 5, `${name}: incomplete loading; see pending/model/feedback timeline`);
  if (performanceRun) {
    await page.evaluate(name => window.testPerfBegin(name), name);
    await page.waitForTimeout(15000);
    await save(name + "-performance", await page.evaluate(() => window.testPerfEnd()));
    await save(name + "-gpu", await page.evaluate(name => window.testGpuCapture(name), name));
    if (performanceBreakdown) {
      await save(name + "-gpu-all", await page.evaluate(name => window.testGpuCaptureFull(name), name));
    }
    const pixels = await page.evaluate(name => window.testCapture(name), name);
    const hdr = Buffer.from(pixels.hdrBase64, "base64");
    let positive = 0, nonfinite = 0, maximum = 0;
    for (let at = 0; at < hdr.length; at += 2) {
      if ((at / 2 & 3) === 3) continue;
      const half = hdr.readUInt16LE(at), exponent = half >> 10 & 31, mantissa = half & 1023;
      const value = exponent === 0 ? mantissa * 2 ** -24 : exponent === 31 ? NaN : (1 + mantissa / 1024) * 2 ** (exponent - 15);
      nonfinite += Number(!Number.isFinite(value));
      positive += Number((half & 32768) === 0 && value > 0);
      if (Number.isFinite(value) && (half & 32768) === 0) maximum = Math.max(maximum, value);
    }
    await fs.writeFile(resolve(output, name + "-hdr.f16"), hdr);
    await save(name + "-pixels", { positiveRgbChannels: positive, nonfiniteRgbChannels: nonfinite,
      maximumPositiveHdr: maximum, station: pixels.station, viewProjection: pixels.viewProjection });
    check(await sample());
  }
  console.log(
    JSON.stringify({
      phase,
      seconds: (Date.now() - started) / 1000,
      resident: rows.at(-1).resident,
      camera: rows.at(-1).camera.position,
    }),
  );
  return rows.at(-1);
}
try {
  // Headless hardware WebGPU prevents real mouse/keyboard activity on the
  // user's visible preview from contaminating scripted input or park periods.
  browser = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: process.env.ZORAH_HEADED !== "1",
    transport: "auto",
    extraArgs: ["--enable-unsafe-webgpu", "--force-device-scale-factor=1", ...(origin.startsWith("https:") || (process.env.ZORAH_QUERY ?? "").includes("https") ? ["--ignore-certificate-errors"] : [])],
  });
  page = browser.page;
  cdp = await browser.context.newCDPSession(page);
  browserCdp = await browser.browser.newBrowserCDPSession();
  await cdp.send("Performance.enable");
  await page.setViewportSize({ width: 1920, height: 1080 });
  page.on("pageerror", (e) => errors.push(String(e.stack ?? e)));
  await page.addInitScript(() => {
    window.testInputs = [];
    window.testLongTasks = { count: 0, totalMs: 0, maxMs: 0, largest: [] };
    new PerformanceObserver((list) => {
      const stats = window.testLongTasks;
      for (const entry of list.getEntries()) {
        stats.count++;
        stats.totalMs += entry.duration;
        stats.maxMs = Math.max(stats.maxMs, entry.duration);
        stats.largest.push({ at: entry.startTime, duration: entry.duration });
        stats.largest.sort((a, b) => b.duration - a.duration);
        stats.largest.length = Math.min(12, stats.largest.length);
      }
    }).observe({ type: "longtask", buffered: true });
    for (const name of [
      "keydown",
      "keyup",
      "pointerdown",
      "pointerup",
      "pointermove",
      "blur",
      "visibilitychange",
    ]) {
      window.addEventListener(
        name,
        (e) => {
          if (name === "pointermove" && !e.buttons) return;
          window.testInputs.push({
            at: performance.now(),
            name,
            code: e.code,
            x: e.clientX,
            y: e.clientY,
            buttons: e.buttons,
            trusted: e.isTrusted,
          });
        },
        true,
      );
    }
  });
  // Observation only: retain access to the same example's owners in this
  // isolated validation document; no workload, admission or fallback changes.
  const observer = (await fs.readFile(new URL("./observe.ts", import.meta.url), "utf8")).replaceAll(
    "../../../engine/",
    "/@fs/" + resolve("engine").replaceAll("\\", "/") + "/",
  );
  await page.route("**/__lab_observe.js", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: ts.transpileModule(observer, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText,
    }),
  );
  if (performanceRun) {
    const performanceSource = (await fs.readFile(new URL("./performance.ts", import.meta.url), "utf8")).replaceAll(
      "../../../engine/", "/@fs/" + resolve("engine").replaceAll("\\", "/") + "/"
    );
    await page.route("**/__lab_performance.js", route => route.fulfill({ contentType: "application/javascript",
      body: ts.transpileModule(performanceSource, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
      }).outputText }));
  }
  await page.route("**/integrated/zorah-virtual-geometry/main.ts*", async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    await route.fulfill({
      response,
      body:
        'import "/__lab_observe.js";\n' +
        (performanceRun ? 'import { installZorahPerformanceObserver } from "/__lab_performance.js";\n' : '') +
        body +
        `\nwindow.testInspect = () => {
      ${performanceRun ? 'if (renderer) installZorahPerformanceObserver(renderer);' : ''}
      window.__zorahFrameEvidence = () => renderer?.frameSubmissionEvidence();
      if (renderer && !window.testCapture) {
        const surface = renderer._defaultViewState.surface;
        let currentFrame, request;
        const prepare = surface.prepareFrameNow.bind(surface), encode = surface.encode.bind(surface);
        surface.prepareFrameNow = (frame, ...args) => { currentFrame = frame; return prepare(frame, ...args); };
        surface.encode = encoder => {
          encode(encoder);
          if (!request || request.read) return;
          const make = size => renderer.device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
          const depth = make(1920 * 1080 * 4), key = make(1920 * 1080 * 8), hdr = make(1920 * 1080 * 8);
          encoder.copyTextureToBuffer({ texture: currentFrame.depth, aspect: "depth-only" }, { buffer: depth, bytesPerRow: 1920 * 4 }, [1920, 1080]);
          encoder.copyTextureToBuffer({ texture: currentFrame.visibility }, { buffer: key, bytesPerRow: 1920 * 8 }, [1920, 1080]);
          encoder.copyTextureToBuffer({ texture: surface.hdr }, { buffer: hdr, bytesPerRow: 1920 * 8 }, [1920, 1080]);
          request.read = { depth, key, hdr };
        };
        window.testCapture = async name => {
          request = {};
          const start = performance.now();
          while (!request.read) {
            if (performance.now() - start > 30000) throw new Error("Normal-frame capture timeout");
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          const read = request.read;
          request = undefined;
          await renderer.device.queue.onSubmittedWorkDone();
          const base64 = buffer => {
            let text = "";
            for (let i = 0; i < buffer.length; i += 32768) text += String.fromCharCode(...buffer.subarray(i, i + 32768));
            return btoa(text);
          };
          const result = {};
          for (const [name, buffer] of Object.entries(read)) {
            await buffer.mapAsync(GPUMapMode.READ);
            result[name + "Base64"] = base64(new Uint8Array(buffer.getMappedRange()));
            buffer.unmap(); buffer.destroy();
          }
          return { ...result, station: { name, position: [camera.position.x, camera.position.y, camera.position.z] }, near: camera.near, viewProjection: Array.from(camera.viewProjectionMatrix) };
        };
      }
      const publication = renderer?._publications.get(scene);
      const observe = window.testObserveOwner;
      observe?.(publication, ["prepare", "build", "whenContentReady"], "scene");
      const content = renderer?._modelResidency;
      observe?.(content, ["consume", "waitForShared"], "model");
      observe?.(content?.productsValue, ["load", "waitForPublication"], "products");
      for (const product of content?.productsValue?.activeResidencies() ?? []) {
        observe?.(product, ["retainAssets", "preparePageForUpload"], "residency");
      }
      const candidate = publication?.candidate;
      const coarse = { models: publication?.publishedModels.size ?? 0,
      pendingRows: publication?.rows.filter(row => !row.part).length ?? 0,
      rootPages: 0, missingRoots: 0, unpinnedRoots: 0 };
    const roots = new Map();
    for (const lease of publication?.leases.values() ?? []) {
      if (!lease.complete) continue;
      for (const part of lease.parts) {
        const owner = part.shard.residency, descriptor = part.shard.descriptor;
        let pages = roots.get(owner);
        if (!pages) roots.set(owner, pages = new Set());
        const records = new DataView(descriptor.assetRecords.buffer, descriptor.assetRecords.byteOffset, descriptor.assetRecords.byteLength);
        for (const asset of part.localAssets) {
          const begin = records.getUint32(asset * 128 + 96, true), count = records.getUint32(asset * 128 + 100, true);
          for (let i = begin; i < begin + count; i++) pages.add(descriptor.bootstrapPageIds[i]);
        }
      }
    }
    for (const [owner, pages] of roots) for (const id of pages) {
      coarse.rootPages++;
      coarse.missingRoots += Number(!owner.pageLocation(id));
      coarse.unpinnedRoots += Number(!owner.pagePinned(id));
    }
    return { coarse, native: renderer?._graphics.render_world.runtime(scene)?.nativeMaterials?.preparationEvidence(), rendererPreparing: renderer?._preparingScenes.has(scene),
        encoding: renderer?._publicationEncoding !== null,
        pendingTransactions: renderer?._frameCoordinator.hasPendingTransactions,
        rowsPending: publication?.rowsPending, columnsCandidate: publication?.columns.hasCandidate,
        candidate: candidate && { released: candidate.released, cancelled: candidate.cancel.signal.aborted,
          wanted: candidate.wanted.size, admitted: candidate.admitted.size },
        command: renderer?.publicationCommand && {closed:renderer.publicationCommand.closed,submitted:renderer.publicationCommand.wasSubmitted},
        capacityPending: renderer?._modelResidency?.capacityPending,
        leases: publication && [...publication.leases.values()].reduce((s, l) => {
          s.total++; s.complete += Number(l.complete); s.failed += Number(l.error !== undefined); return s;
        }, { total: 0, complete: 0, failed: 0 }),
        entries: content && [...content.entries.values()].filter(e => !e.complete).slice(0, 16).map(e => ({
          refs:e.references, idle:e.idle, aborted:e.cancel.signal.aborted, error:String(e.error ?? ""),
          parts:e.parts.map(p => ({slot:p.shard.productTableSlot, state:p.shard.state, assets:p.localAssets})),
          provider:!!e.provider, released:e.released, closing:e.providerClosing, sourceOwners:e.sourceOwners})),
        publicationCredit: renderer?.sourcePublicationEvidence()?.preparation };
    };\n`,
    });
  });
  await page.goto(origin + "/integrated/zorah-virtual-geometry/index.html" + (process.env.ZORAH_QUERY ?? ""));
  await page.waitForFunction(() => window.__zorah?.report().frame > 2, undefined, { timeout: 90000 });
  const initialized = await sample();
  assert.equal(initialized.adapter.vendor, "nvidia", "Hardware NVIDIA adapter required; no software timing");
  await save("identity", {
    at: new Date().toISOString(),
    initialized,
    headless: true,
    chrome: browser.chromeVersion,
    interpretation: "Real UI input/loading/liveness; no present/FPS or full source-coverage qualification",
  });
  if (!stress) await hold("initial");
  await clickAction("近景细节");
  const detail = await hold("detail");
  assert.ok(distance(detail.camera.position, [40, 3, 7]) < 0.001, "Preset must not drift without input");
  if (rapid) {
    for (let i = 0; i < 6; i++) {
      await clickAction(i % 2 ? "近景细节" : "另一侧");
      await page.waitForTimeout(1200);
      const reversal = await sample();
      check(reversal);
      assert.equal(reversal.worlds[0].pendingModels, 0);
      assert.equal(reversal.preparation.coarse.rootPages, 4155);
      assert.equal(reversal.preparation.coarse.missingRoots, 0);
      assert.equal(reversal.preparation.coarse.unpinnedRoots, 0);
      await save("reversal-" + i, reversal);
    }
    await hold("rapid-return");
  }
  phase = "pointer-drag";
  if (performanceRun) await page.evaluate(() => window.testPerfBegin("pointer-drag"));
  await page.mouse.move(650, 500);
  await page.mouse.down();
  await page.mouse.move(1250, 500, { steps: 30 });
  await page.mouse.up();
  if (performanceRun) await save("pointer-drag-performance", await page.evaluate(() => window.testPerfEnd()));
  const turn = await hold("turn-stop");
  assert.ok(
    distance(turn.camera.position, detail.camera.position) < 0.001,
    "Mouse turn cannot translate camera",
  );
  assert.notDeepEqual(turn.camera.viewProjectionMatrix, detail.camera.viewProjectionMatrix);
  phase = "wasd";
  if (performanceRun) await page.evaluate(() => window.testPerfBegin("wasd"));
  await page.keyboard.down("KeyW");
  await page.waitForTimeout(2000);
  await page.keyboard.up("KeyW");
  if (performanceRun) await save("wasd-performance", await page.evaluate(() => window.testPerfEnd()));
  const walked = await hold("walk-stop");
  assert.ok(distance(walked.camera.position, turn.camera.position) > 1, "Real WASD must move the camera");
  phase = "park";
  await page.waitForTimeout(10000);
  const parked = await sample();
  check(parked);
  assert.ok(distance(walked.camera.position, parked.camera.position) < 0.001);
  assert.deepEqual(
    walked.camera.viewProjectionMatrix,
    parked.camera.viewProjectionMatrix,
    "Released input must settle to a stable camera, without endless demand epochs",
  );
  await save("park", parked);
  await toggleBinding("暂停渲染");
  await page.waitForTimeout(2000);
  const paused = await sample();
  await page.waitForTimeout(2000);
  assert.equal((await sample()).frame, paused.frame, "Pause cannot continue normal submissions");
  await toggleBinding("暂停渲染");
  await hold("resume");
  await clickAction("主体概览");
  const returned = await hold("return");
  assert.ok(distance(returned.camera.position, [46, 6.45, 0.32]) < 0.001);
  await save("unload", await page.evaluate(() => window.__zorah.close()));
  assert.equal(errors.length, 0, errors.join("\n"));
  const buildAfter = await fs.readFile(resolve("engine/.test-dist/.build-identity.json"), "utf8");
  await save("build-after", JSON.parse(buildAfter));
  assert.equal(buildAfter, buildBefore, "source/output build identity must stay frozen during measurement");
  await save("complete", { at: new Date().toISOString(), errors });
} catch (error) {
  await save("failure", { phase, error: String(error.stack ?? error), errors });
  if (page && !page.isClosed()) {
    await save("failure-state", await sample().catch((e) => ({ error: String(e) })));
    await page.screenshot({ path: resolve(output, "failure.png") }).catch(() => {});
  }
  throw error;
} finally {
  if (page && !page.isClosed()) await page.evaluate(() => window.__zorah?.close()).catch(() => {});
  await browser?.close();
}
