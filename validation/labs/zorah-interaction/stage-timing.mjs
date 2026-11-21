// Stage timing of geometry page reads after a camera move (close-up preset).
// Wraps GeometryPageSchedulerV1.produceBatch / produce on the live module:
//   read  = produceBatch start -> first produce() call (source.readPages: fetch + worker decode)
//   verify = each produce() (identity, SHA-256, preparePage), run one after another
// plus main-thread long tasks and frame rate over the same window.
// Usage: node validation/labs/zorah-interaction/stage-timing.mjs <new output dir> [origin]   (ZORAH_HEADED=1)
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { chromium } from "../../node_modules/playwright-core/index.mjs";
import { launchChrome } from "../../../tools/gpu-oracle/browser.mjs";

const output = resolve(process.argv[2] ?? "");
const origin = process.argv[3] ?? "http://127.0.0.1:5173";
assert.ok(process.argv[2] && !existsSync(output), "new output directory required");
await fs.mkdir(output, { recursive: true });
// ?assets=<origin> in ZORAH_QUERY: shards come from that server (fast-asset-server.mjs).
const assetOrigin = (() => {
  const value = new URLSearchParams((process.env.ZORAH_QUERY ?? "").replace(/^\?/u, "")).get("assets");
  return value ? new URL(value).origin : origin;
})();
const engineFs = "/@fs/" + resolve("engine").replaceAll("\\", "/") + "/";

let browser;
try {
  browser = await launchChrome({
    chromium,
    executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe",
    headless: process.env.ZORAH_HEADED !== "1",
    transport: "auto",
    extraArgs: ["--enable-unsafe-webgpu", "--force-device-scale-factor=1", ...(origin.startsWith("https:") || (process.env.ZORAH_QUERY ?? "").includes("https") ? ["--ignore-certificate-errors"] : [])]
  });
  const page = browser.page;
  page.setDefaultTimeout(120000);
  await page.setViewportSize({ width: 1920, height: 1080 });
  // The module graph has far more than the default 250 resource entries.
  await page.addInitScript(() => performance.setResourceTimingBufferSize(1_000_000));
  // ZORAH_QUERY (e.g. "?rangeCache=opfs"); ZORAH_RELOAD=1 loads and settles
  // once, then reloads in the same profile and measures the second visit.
  const exampleUrl = origin + "/integrated/zorah-virtual-geometry/index.html" + (process.env.ZORAH_QUERY ?? "");
  await page.goto(exampleUrl);
  await page.waitForFunction(() => window.__zorah?.report().frame > 2, undefined, { timeout: 180000 });
  if (process.env.ZORAH_RELOAD === "1") {
    await page.waitForFunction(
      () => {
        const r = window.__zorah.report();
        const s = r.streaming?.scheduler ?? {};
        return r.refinement?.phase === "view-settled" && (s.pending ?? 1) === 0 && (r.publication?.worlds?.[0]?.pendingModels ?? 1) === 0;
      },
      undefined,
      { timeout: 600000, polling: 1000 }
    );
    // Second visit: near view once so its ranges are cached too, then reload.
    await page.evaluate(() => {
      const target = [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === "近景细节");
      target?.click();
    });
    await page.waitForTimeout(20000);
    await page.reload();
    await page.waitForFunction(() => window.__zorah?.report().frame > 2, undefined, { timeout: 180000 });
  }
  const hooked = await page.evaluate(async (engine) => {
    const loaded = (path) =>
      performance.getEntriesByType("resource").map((entry) => entry.name).find((name) => name.includes("/src/" + path)) ??
      engine + "src/" + path;
    const url = loaded("gpu/GeometryPageScheduler.ts");
    const module = await import(url);
    const proto = module.GeometryPageSchedulerV1.prototype;
    const probe = (window.__stageProbe = { active: false, batches: [], longTasks: [], frames: 0, credit: [], pool: [] });
    // Downstream of source.readPages: shared credit admission and the Worker pool.
    const creditModule = await import(loaded("assets/codec/CookedAssetCredit.ts"));
    const acquire = creditModule.CookedAssetCredit.prototype.acquire;
    probe.credits = new Set();
    probe.pools = new Set();
    creditModule.CookedAssetCredit.prototype.acquire = async function (charge, ...rest) {
      const start = performance.now();
      probe.credits.add(this);
      try {
        return await acquire.call(this, charge, ...rest);
      } finally {
        if (probe.active) probe.credit.push({ wait: performance.now() - start, total: charge?.total ?? 0, ready: charge?.ready ?? 0, encoded: charge?.encoded ?? 0 });
      }
    };
    // The shared preparation instance: transport (fetched vs useful) counters.
    const preparationModule = await import(loaded("assets/codec/CookedAssetPreparation.ts"));
    probe.preparation = preparationModule.cookedAssetPreparation();
    const poolModule = await import(loaded("assets/codec/AssetWorkerPool.ts"));
    const poolProto = poolModule.AssetWorkerPool.prototype;
    const submit = poolProto.submit;
    const post = poolProto.post;
    const byTask = new WeakMap();
    poolProto.submit = function (entry, ...rest) {
      probe.pools.add(this);
      const record = { start: performance.now(), assigned: null, end: null, bytes: entry?.estimatedPeakBytes ?? 0, kind: entry?.request?.kind, registrations: entry?.request?.registrations ? 1 : 0, pipelinedBehind: false };
      byTask.set(entry, record);
      const result = submit.call(this, entry, ...rest);
      Promise.resolve(result)
        .then((value) => {
          // Worker diagnostic phases (cooked-asset-worker phaseMs), summed per task.
          if (value?.timing) record.timing = value.timing;
          for (const item of value?.results ?? [value]) {
            if (!item?.phaseMs) continue;
            record.pages = (record.pages ?? 0) + (item.pages?.length ?? 0);
            record.phases ??= {};
            for (const [key, ms] of Object.entries(item.phaseMs)) record.phases[key] = (record.phases[key] ?? 0) + ms;
          }
        }, () => undefined)
        .finally(() => {
          record.end = performance.now();
          if (probe.active) probe.pool.push(record);
        });
      return result;
    };
    // post(slot, entry) is the moment a task leaves for its Worker.
    poolProto.post = function (slot, queued) {
      const record = byTask.get(queued?.task);
      if (record) {
        record.assigned = performance.now();
        record.pipelinedBehind = (slot?.inFlight?.length ?? 0) > 0;
      }
      return post.call(this, slot, queued);
    };
    // Sample pool and credit state while active.
    probe.samples = [];
    setInterval(() => {
      if (!probe.active) return;
      const pools = [...probe.pools].map((pool) => ({
        workers: pool.workers?.length,
        active: pool.activeWorkers,
        posted: pool.workers?.reduce((sum, slot) => sum + (slot.inFlight?.length ?? 0), 0),
        queued: pool.queues ? pool.queues.reduce((sum, queue) => sum + queue.length, 0) : null,
        inFlightEstimatedMiB: Math.round((pool.inFlightEstimatedBytes ?? 0) / 2 ** 20),
        maxInFlightMiB: Math.round((pool.options?.maxInFlightEstimatedBytes ?? 0) / 2 ** 20)
      }));
      const credits = [...probe.credits].map((credit) => {
        const evidence = credit.evidence?.();
        return evidence ? { used: evidence.used, waiting: evidence.waiting, capacity: evidence.capacity ?? evidence.limits ?? null } : null;
      });
      probe.samples.push({ at: performance.now(), pools, credits });
    }, 100);
    // Main-thread shard fetches: time to headers, time to body, concurrency.
    probe.fetches = [];
    let openFetches = 0;
    const nativeFetch = window.fetch.bind(window);
    window.__nativeFetch = nativeFetch;
    window.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input?.url ?? String(input);
      if (!probe.active || !url.includes("/__zorah/shards/")) return nativeFetch(input, init);
      const headers = new Headers(init?.headers ?? (typeof input === "object" ? input.headers : undefined));
      const record = { start: performance.now(), headers: null, open: ++openFetches, bytes: 0, url: url.slice(url.indexOf("/__zorah/shards/") + 16), range: headers.get("Range") };
      try {
        const response = await nativeFetch(input, init);
        record.headers = performance.now();
        return response;
      } finally {
        openFetches--;
        probe.fetches.push(record);
      }
    };
    const arrayBuffer = Response.prototype.arrayBuffer;
    Response.prototype.arrayBuffer = async function () {
      const start = performance.now();
      const value = await arrayBuffer.call(this);
      if (probe.active && this.url.includes("/__zorah/shards/")) probe.bodies = [...(probe.bodies ?? []), { ms: performance.now() - start, bytes: value.byteLength }];
      return value;
    };
    // Concurrent batches: attribute each produce() to its batch by operation.
    const owner = new WeakMap();
    const produceBatch = proto.produceBatch;
    const produce = proto.produce;
    proto.produceBatch = async function (batch, ...rest) {
      const record = { start: performance.now(), size: batch.length, readEnd: null, produces: [], end: null, predictive: batch[0]?.demand?.predictive === true };
      for (const operation of batch) owner.set(operation, record);
      try {
        return await produceBatch.call(this, batch, ...rest);
      } finally {
        record.end = performance.now();
        if (probe.active) probe.batches.push(record);
      }
    };
    proto.produce = async function (operation, nowMs, supplied, failure) {
      const record = owner.get(operation);
      const start = performance.now();
      if (record && record.readEnd === null) record.readEnd = start;
      try {
        return await produce.call(this, operation, nowMs, supplied, failure);
      } finally {
        record?.produces.push(performance.now() - start);
      }
    };
    new PerformanceObserver((list) => {
      if (!probe.active) return;
      for (const entry of list.getEntries()) probe.longTasks.push({ at: entry.startTime, ms: entry.duration });
    }).observe({ type: "longtask", buffered: false });
    probe.protocols = {};
    new PerformanceObserver((list) => {
      if (!probe.active) return;
      for (const entry of list.getEntries()) if (entry.name.includes("/__zorah/")) probe.protocols[entry.nextHopProtocol] = (probe.protocols[entry.nextHopProtocol] ?? 0) + 1;
    }).observe({ type: "resource", buffered: false });
    // Main-thread task queue delay: a MessageChannel ping every 10 ms.
    probe.lags = [];
    probe.rafTasks = [];
    const channel = new MessageChannel();
    let pingAt = 0;
    channel.port1.onmessage = () => {
      if (probe.active) probe.lags.push(performance.now() - pingAt);
      setTimeout(() => {
        pingAt = performance.now();
        channel.port2.postMessage(0);
      }, 10);
    };
    pingAt = performance.now();
    channel.port2.postMessage(0);
    const tick = () => {
      if (probe.active) probe.frames++;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return url;
  }, engineFs);

  const state = () =>
    page.evaluate(() => {
      const r = window.__zorah.report();
      const s = r.streaming?.scheduler ?? {};
      const products = r.streaming?.products ?? [];
      const total = (key) => products.reduce((sum, p) => sum + (p[key] ?? 0), 0);
      const prep = window.__stageProbe?.preparation?.evidence();
      return {
        totals: s.waitTotals ?? null,
        transport: prep
          ? {
              fetched: prep.geometryFetchedBytes,
              useful: prep.geometryLogicalBytes ?? 0,
              httpRanges: prep.geometryHttpRanges,
              logicalRanges: prep.geometryLogicalRanges,
              joins: prep.geometryEnvelopeJoins
            }
          : null,
        rangeIo: r.rangeIo ?? null,
        retiredNeverUsed: total("retiredNeverUsedPages"),
        residentNeverUsed: total("residentNeverUsedPages"),
        residentPages: total("residentPages"),
        evicted: total("evictedPages"),
        publication: r.streaming?.publication ? { gpuScale: r.streaming.publication.gpuScale, gpuScaleDowns: r.streaming.publication.gpuScaleDowns } : null, refinement: r.refinement?.phase, pendingModels: r.publication?.worlds?.[0]?.pendingModels, pending: s.pending ?? 0, pendingCoarse: s.pendingCoarse ?? null, staged: s.staged ?? 0, resident: s.resident ?? 0, uploadedBytes: s.uploadedBytes ?? 0 };
    });
  async function settle(limitMs = 600000, timeline) {
    let consecutive = 0;
    const started = Date.now();
    for (; Date.now() - started < limitMs; ) {
      const s = await state();
      timeline?.push({ t: (Date.now() - started) / 1000, pending: s.pending, staged: s.staged, pendingCoarse: s.pendingCoarse, resident: s.resident });
      const ok = s.refinement === "view-settled" && s.pending === 0 && s.staged === 0 && s.pendingModels === 0;
      consecutive = ok ? consecutive + 1 : 0;
      if (consecutive >= 3) return (Date.now() - started) / 1000;
      await page.waitForTimeout(timeline ? 250 : 500);
    }
    throw new Error("settle timeout");
  }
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
        const title = folders.at(-1)?.querySelector(":scope > .tp-fldv_b");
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

  const cold = await settle();
  await page.waitForTimeout(2000);
  const before = await state();
  // Dev-server positional read timings (examples/lib/local-assets-plugin.mjs).
  const ioStats = async (reset) => {
    try {
      const response = await fetch(assetOrigin + "/__dev-io-stats" + (reset ? "?reset=1" : ""));
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  };
  await ioStats(true);
  const poolCounters = () =>
    page.evaluate(() => {
      const total = {};
      for (const pool of window.__stageProbe.pools) {
        const e = pool.evidence();
        for (const key of ["registrationClones", "registrationEvictions", "workersCreated"]) {
          total[key] = (total[key] ?? 0) + (e[key] ?? 0);
        }
      }
      return total;
    });
  const countersBefore = await poolCounters();
  const windowStart = await page.evaluate(() => {
    window.__stageProbe.active = true;
    return performance.now();
  });
  const probeTarget = await page.evaluate(() => {
    const entry = performance.getEntriesByType("resource").find((e) => e.name.includes("/__zorah/shards/"));
    if (!entry) return null;
    const path = new URL(entry.name).pathname;
    return [decodeURIComponent(path.slice(path.indexOf("/__zorah/shards/") + 16)), "bytes=0-262143"];
  });
  await page.evaluate(({ target, base }) => {
    const p = window.__stageProbe;
    p.loadProbe = { main: [], worker: [] };
    if (!target) return;
    const [url, range] = target;
    const nativeFetch = window.__nativeFetch ?? window.fetch;
    const source = `let on = true; onmessage = async ({ data }) => { if (data === "stop") { on = false; return; }
      const [url, range, base] = data; const out = [];
      while (on) { const s = performance.now(); const r = await fetch(base + "/__zorah/shards/" + url, { headers: { Range: range } }); await r.arrayBuffer(); out.push(performance.now() - s); await new Promise((d) => setTimeout(d, 40)); }
      postMessage(out); };`;
    const worker = new Worker(URL.createObjectURL(new Blob([source], { type: "text/javascript" })));
    p.loadWorker = worker;
    worker.onmessage = ({ data }) => (p.loadProbe.worker = data);
    worker.postMessage([url, range, base]);
    p.loadOn = true;
    (async () => {
      while (p.loadOn) {
        const s = performance.now();
        const r = await nativeFetch(base + "/__zorah/shards/" + url + "?probe=1", { headers: { Range: range } });
        await r.arrayBuffer();
        p.loadProbe.main.push(performance.now() - s);
        await new Promise((d) => setTimeout(d, 40));
      }
    })();
  }, { target: probeTarget, base: assetOrigin });
  await clickAction("近景细节");
  const timeline = [];
  const settleSeconds = await settle(120000, timeline);
  const loadProbe = await page.evaluate(async () => {
    const p = window.__stageProbe;
    p.loadOn = false;
    p.loadWorker?.postMessage("stop");
    await new Promise((d) => setTimeout(d, 400));
    p.loadWorker?.terminate();
    const stat = (v) => {
      const s = [...v].sort((a, b) => a - b);
      return s.length ? { n: s.length, p50: Number(s[s.length >> 1].toFixed(1)), p95: Number(s[Math.floor(s.length * 0.95)].toFixed(1)) } : null;
    };
    return { main: stat(p.loadProbe.main), worker: stat(p.loadProbe.worker) };
  });
  // Medium precision: after coarse demand first appears, the first time no
  // current-view page with error >= 2x target is pending (held for 2 samples).
  const firstCoarse = timeline.findIndex((s) => (s.pendingCoarse ?? 0) > 0);
  let midSeconds = null;
  if (firstCoarse >= 0) {
    for (let i = firstCoarse; i + 1 < timeline.length; i++) {
      if (timeline[i].pendingCoarse === 0 && timeline[i + 1].pendingCoarse === 0) {
        midSeconds = timeline[i].t;
        break;
      }
    }
  }
  // Loaded: the first time nothing is pending or staged (held for 2 samples),
  // as opposed to settleSeconds, which also waits for the view-settled report.
  const firstPending = timeline.findIndex((s) => s.pending > 0);
  let pendingZeroSeconds = null;
  if (firstPending >= 0) {
    for (let i = firstPending; i + 1 < timeline.length; i++) {
      if (timeline[i].pending === 0 && timeline[i].staged === 0 && timeline[i + 1].pending === 0 && timeline[i + 1].staged === 0) {
        pendingZeroSeconds = timeline[i].t;
        break;
      }
    }
  }
  const finalResident = timeline.at(-1)?.resident ?? 0;
  const startResident = timeline[0]?.resident ?? 0;
  const residentAt = (fraction) =>
    timeline.find((s) => s.resident - startResident >= fraction * (finalResident - startResident))?.t ?? null;
  const probe = await page.evaluate(() => {
    const p = window.__stageProbe;
    p.active = false;
    return { timeOrigin: performance.timeOrigin, lags: p.lags, batches: p.batches, longTasks: p.longTasks, frames: p.frames, protocols: p.protocols, credit: p.credit, pool: p.pool, samples: p.samples, fetches: p.fetches, bodies: p.bodies ?? [], now: performance.now() };
  });
  const after = await state();
  const countersAfter = await poolCounters();
  const reads = (await ioStats(false)) ?? [];
  // A/B with the engine still rendering: replay the window's own (now cached)
  // ranges from the main thread and from a dedicated Worker, same concurrency.
  const transportAB = await page.evaluate(async ({ items, base }) => {
    const replay = items.filter((f) => f.range).slice(0, 600).map((f) => [f.url, f.range]); if (replay.length === 0) return null;
    const runMain = async () => {
      let i = 0;
      const heads = [];
      const t0 = performance.now();
      await Promise.all(
        Array.from({ length: 12 }, async () => {
          while (i < replay.length) {
            const [url, range] = replay[i++];
            const s = performance.now();
            const r = await fetch(base + "/__zorah/shards/" + url, { headers: { Range: range } });
            heads.push(performance.now() - s);
            await r.arrayBuffer();
          }
        })
      );
      heads.sort((a, b) => a - b);
      return { reqPerS: Math.round((replay.length / (performance.now() - t0)) * 1000), headP50: Number(heads[heads.length >> 1].toFixed(1)) };
    };
    const source = `onmessage = async ({ data }) => {
      let i = 0; const heads = []; const t0 = performance.now();
      await Promise.all(Array.from({ length: 12 }, async () => {
        while (i < data.replay.length) {
          const [url, range] = data.replay[i++];
          const s = performance.now();
          const r = await fetch(data.base + "/__zorah/shards/" + url, { headers: { Range: range } });
          heads.push(performance.now() - s);
          await r.arrayBuffer();
        }
      }));
      heads.sort((a, b) => a - b);
      postMessage({ reqPerS: Math.round(data.replay.length / (performance.now() - t0) * 1000), headP50: Number(heads[heads.length >> 1].toFixed(1)) });
    };`;
    const worker = new Worker(URL.createObjectURL(new Blob([source], { type: "text/javascript" })));
    const runWorker = () => new Promise((done) => { worker.onmessage = ({ data }) => done(data); worker.postMessage({ replay, base }); });
    const main1 = await runMain();
    const worker1 = await runWorker();
    const main2 = await runMain();
    const worker2 = await runWorker();
    worker.terminate();
    return { requests: replay.length, main1, worker1, main2, worker2 };
  }, { items: probe.fetches, base: assetOrigin });
  const windowMs = probe.now - windowStart;
  const pct = (values, f) => {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    return sorted.length ? Number(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * f) - 1)].toFixed(1)) : null;
  };
  const sum = (values) => values.reduce((a, b) => a + b, 0);
  const batches = probe.batches.filter((b) => b.readEnd !== null);
  const read = batches.map((b) => b.readEnd - b.start);
  const verifyTotal = batches.map((b) => sum(b.produces));
  const verifyPer = batches.flatMap((b) => b.produces);
  const summary = {
    hooked,
    protocols: probe.protocols,
    coldSeconds: cold,
    settleSeconds,
    midSeconds,
    pendingZeroSeconds,
    peakPendingCoarse: Math.max(0, ...timeline.map((s) => s.pendingCoarse ?? 0)),
    pagesAt: { p50: residentAt(0.5), p75: residentAt(0.75), p90: residentAt(0.9) },
    usage: {
      residentPagesAfter: after.residentPages,
      residentNeverUsedAfter: after.residentNeverUsed,
      retiredNeverUsedInWindow: after.retiredNeverUsed - before.retiredNeverUsed,
      evictedInWindow: after.evicted - before.evicted
    },
    publication: after.publication,
    transportAB,
    transport: after.transport && before.transport
      ? (() => {
          const d = (key) => after.transport[key] - before.transport[key];
          const fetched = d("fetched");
          const useful = d("useful");
          return {
            fetchedMiB: Number((fetched / 2 ** 20).toFixed(0)),
            usefulMiB: Number((useful / 2 ** 20).toFixed(0)),
            overfetch: useful ? Number((fetched / useful - 1).toFixed(3)) : null,
            httpRanges: d("httpRanges"),
            logicalRanges: d("logicalRanges"),
            joins: d("joins")
          };
        })()
      : null,
    assetOrigin,
    waits: after.totals && before.totals
      ? (() => {
          const d = (key) => after.totals[key] - before.totals[key];
          const mean = (total, count) => (d(count) ? Number((d(total) / d(count)).toFixed(1)) : null);
          return {
            reads: d("reads"),
            readMeanMs: mean("readTotalMs", "reads"),
            urgentReads: d("urgentReads"),
            urgentReadMeanMs: mean("urgentReadTotalMs", "urgentReads"),
            otherReadMeanMs:
              d("reads") - d("urgentReads")
                ? Number(((d("readTotalMs") - d("urgentReadTotalMs")) / (d("reads") - d("urgentReads"))).toFixed(1))
                : null,
            verifiedToStagedMeanMs: mean("verifiedWaitTotalMs", "verifiedWaits"),
            stagedToPublishedMeanMs: mean("publicationWaitTotalMs", "publicationWaits")
          };
        })()
      : null,
    poolCounters: Object.fromEntries(
      Object.keys(countersAfter).map((key) => [key, countersAfter[key] - (countersBefore[key] ?? 0)])
    ),
    rangeIo: after.rangeIo && before.rangeIo
      ? {
          workers: after.rangeIo.workers,
          cache: after.rangeIo.cache,
          requests: after.rangeIo.requests - before.rangeIo.requests,
          MiB: Number(((after.rangeIo.bytes - before.rangeIo.bytes) / 2 ** 20).toFixed(0)),
          cacheHits: after.rangeIo.cacheStats.hits - before.rangeIo.cacheStats.hits,
          cacheHitMiB: Number(((after.rangeIo.cacheStats.hitBytes - before.rangeIo.cacheStats.hitBytes) / 2 ** 20).toFixed(0)),
          cacheStats: after.rangeIo.cacheStats
        }
      : null,
    underLoad256KiB: loadProbe,
    serverReads: (() => {
      const ms = reads.map((r) => r[1]);
      const slow = reads.filter((r) => r[1] >= 4);
      return {
        count: reads.length,
        p50Ms: pct(ms, 0.5),
        p95Ms: pct(ms, 0.95),
        // Reads slower than 4 ms are physical disk reads on this host (cached ~0.1 ms).
        slowCount: slow.length,
        slowShare: reads.length ? Number((slow.length / reads.length).toFixed(2)) : null,
        slowTotalS: Number((sum(slow.map((r) => r[1])) / 1000).toFixed(1)),
        MiB: Number((sum(reads.map((r) => r[2])) / 2 ** 20).toFixed(0))
      };
    })(),
    windowSeconds: Number((windowMs / 1000).toFixed(1)),
    fps: Number(((probe.frames / windowMs) * 1000).toFixed(1)),
    pages: after.resident - before.resident,
    uploadedMiB: Number(((after.uploadedBytes - before.uploadedBytes) / 2 ** 20).toFixed(0)),
    batches: batches.length,
    pagesPerBatch: pct(batches.map((b) => b.size), 0.5),
    predictiveBatches: batches.filter((b) => b.predictive).length,
    readMs: { p50: pct(read, 0.5), p95: pct(read, 0.95) },
    verifyBatchMs: { p50: pct(verifyTotal, 0.5), p95: pct(verifyTotal, 0.95) },
    verifyPageMs: { p50: pct(verifyPer, 0.5), p95: pct(verifyPer, 0.95) },
    totalBatchMs: { p50: pct(batches.map((b) => b.end - b.start), 0.5), p95: pct(batches.map((b) => b.end - b.start), 0.95) },
    // Concurrency actually achieved: summed batch time over the window.
    readOverlap: Number((sum(read) / windowMs).toFixed(1)),
    verifyOverlap: Number((sum(verifyTotal) / windowMs).toFixed(1)),
    mainLagMs: { p50: pct(probe.lags, 0.5), p95: pct(probe.lags, 0.95), samples: probe.lags.length },
    longTasks: probe.longTasks.length,
    longTaskMs: Number(sum(probe.longTasks.map((t) => t.ms)).toFixed(0)),
    mainThreadBusyShare: Number((sum(probe.longTasks.map((t) => t.ms)) / windowMs).toFixed(2)),
    creditAcquires: probe.credit.length,
    creditWaitMs: { p50: pct(probe.credit.map((c) => c.wait), 0.5), p95: pct(probe.credit.map((c) => c.wait), 0.95), totalS: Number((sum(probe.credit.map((c) => c.wait)) / 1000).toFixed(1)) },
    creditChargeMiB: { p50: pct(probe.credit.map((c) => c.total / 2 ** 20), 0.5), p95: pct(probe.credit.map((c) => c.total / 2 ** 20), 0.95) },
    poolTasks: probe.pool.length,
    poolWithRegistrations: probe.pool.filter((r) => r.registrations).length,
    poolQueueMs: { p50: pct(probe.pool.filter((r) => r.assigned).map((r) => r.assigned - r.start), 0.5), p95: pct(probe.pool.filter((r) => r.assigned).map((r) => r.assigned - r.start), 0.95) },
    poolExecMs: { p50: pct(probe.pool.filter((r) => r.assigned).map((r) => r.end - r.assigned), 0.5), p95: pct(probe.pool.filter((r) => r.assigned).map((r) => r.end - r.assigned), 0.95) },
    poolTotalMs: { p50: pct(probe.pool.map((r) => r.end - r.start), 0.5), p95: pct(probe.pool.map((r) => r.end - r.start), 0.95) },
    poolOverlap: Number((sum(probe.pool.map((r) => r.end - r.start)) / windowMs).toFixed(1)),
    workerPhases: (() => {
      const pages = sum(probe.pool.map((r) => r.pages ?? 0));
      const totals = {};
      for (const r of probe.pool) for (const [k, v] of Object.entries(r.phases ?? {})) totals[k] = (totals[k] ?? 0) + v;
      return { pages, perPageMs: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, pages ? Number((v / pages).toFixed(2)) : null])), totalS: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, Number((v / 1000).toFixed(2))])) };
    })(),
    // assign (main) -> Worker receipt -> Worker post -> main settles, per task.
    workerTiming: (() => {
      const rows = probe.pool.filter((r) => r.assigned && r.timing);
      const dispatch = rows.map((r) => r.timing.receivedAt - (probe.timeOrigin + r.assigned));
      const run = rows.map((r) => r.timing.postedAt - r.timing.receivedAt);
      const back = rows.map((r) => probe.timeOrigin + r.end - r.timing.postedAt);
      const phases = rows.map((r) => Object.values(r.phases ?? {}).reduce((a, b) => a + b, 0));
      const unattributed = rows.map((r, i) => run[i] - phases[i]);
      const pages = sum(rows.map((r) => r.pages ?? 0));
      const perPage = (values) => (pages ? Number((sum(values) / pages).toFixed(2)) : null);
      return {
        tasks: rows.length,
        pipelinedBehind: rows.filter((r) => r.pipelinedBehind).length,
        workerRegistrations: sum(rows.map((r) => r.timing.registrations ?? 0)),
        workerDerivedImports: sum(rows.map((r) => r.timing.derivedImports ?? 0)),
        pages,
        dispatchMs: { p50: pct(dispatch, 0.5), p95: pct(dispatch, 0.95), perPage: perPage(dispatch) },
        runMs: { p50: pct(run, 0.5), p95: pct(run, 0.95), perPage: perPage(run) },
        unattributedMs: { p50: pct(unattributed, 0.5), p95: pct(unattributed, 0.95), perPage: perPage(unattributed) },
        backMs: { p50: pct(back, 0.5), p95: pct(back, 0.95), perPage: perPage(back) }
      };
    })(),
    poolExecOverlap: Number((sum(probe.pool.filter((r) => r.assigned).map((r) => r.end - r.assigned)) / windowMs).toFixed(1)),
    mainFetches: probe.fetches.length,
    fetchHeadersMs: { p50: pct(probe.fetches.filter((f) => f.headers).map((f) => f.headers - f.start), 0.5), p95: pct(probe.fetches.filter((f) => f.headers).map((f) => f.headers - f.start), 0.95) },
    fetchConcurrency: { p50: pct(probe.fetches.map((f) => f.open), 0.5), max: Math.max(0, ...probe.fetches.map((f) => f.open)) },
    bodies: probe.bodies.length,
    bodyMs: { p50: pct(probe.bodies.map((b) => b.ms), 0.5), p95: pct(probe.bodies.map((b) => b.ms), 0.95) },
    bodyKiB: { p50: pct(probe.bodies.map((b) => b.bytes / 1024), 0.5), p95: pct(probe.bodies.map((b) => b.bytes / 1024), 0.95) }
  };
  await fs.writeFile(resolve(output, "timeline.json"), JSON.stringify(timeline));
  await fs.writeFile(resolve(output, "pool.json"), JSON.stringify({ timeOrigin: probe.timeOrigin, pool: probe.pool, lags: probe.lags }));
  await fs.writeFile(resolve(output, "server-reads.json"), JSON.stringify(reads));
  await fs.writeFile(resolve(output, "batches.json"), JSON.stringify(probe.batches));
  await fs.writeFile(resolve(output, "samples.json"), JSON.stringify(probe.samples));
  await fs.writeFile(resolve(output, "fetches.json"), JSON.stringify(probe.fetches));
  await fs.writeFile(resolve(output, "summary.json"), JSON.stringify(summary, null, 1));
  console.log(JSON.stringify(summary, null, 1));
} finally {
  await browser?.close();
}
