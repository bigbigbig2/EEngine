// Chrome trace of the GPU process during Zorah motion (review 10.20 item 1).
//   node validation/labs/zorah-interaction/motion-trace.mjs <new output dir> [origin] [assets-origin]
// One load. For each variant (normal, no-upload) the scripted "walk" path runs from the
// settled overview and a 4 s Chrome trace is recorded with GPU/Dawn categories. The
// summary aggregates trace events by process, thread and name, so the extra queue time
// of streaming frames can be attributed to GPU-process work.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { log, openZorah } from "./zorah-harness.mjs";

const output = resolve(process.argv[2] ?? "");
const origin = process.argv[3] ?? "http://127.0.0.1:5177";
const assets = process.argv[4] ?? "";
assert.ok(process.argv[2] && !existsSync(output), "new output directory required");
await fs.mkdir(output, { recursive: true });
const TRACE_MS = Number(process.env.TRACE_MS ?? 4000);
const LEAD_MS = Number(process.env.TRACE_LEAD_MS ?? 1500);
const VARIANTS = (process.env.TRACE_VARIANTS ?? "normal,no-upload").split(",");
const CATEGORIES = [
  "gpu",
  "gpu.dawn",
  "gpu.service",
  "gpu.angle",
  "viz",
  "cc",
  "toplevel",
  "disabled-by-default-gpu.dawn",
  "disabled-by-default-gpu.service",
  "disabled-by-default-gpu.device",
  "disabled-by-default-devtools.timeline",
  "devtools.timeline",
  "blink",
  "v8",
].join(",");

async function record(page, file) {
  const session = await page.context().newCDPSession(page);
  const events = [];
  session.on("Tracing.dataCollected", (message) => events.push(...message.value));
  const complete = new Promise((resolve) => session.once("Tracing.tracingComplete", resolve));
  await session.send("Tracing.start", {
    transferMode: "ReportEvents",
    traceConfig: { recordMode: "recordContinuously", includedCategories: CATEGORIES.split(",") },
  });
  await page.waitForTimeout(TRACE_MS);
  await session.send("Tracing.end");
  await complete;
  await session.detach();
  await fs.writeFile(file, JSON.stringify({ traceEvents: events }));
  return events;
}

/** Wall time of complete/begin-end slices per process/thread/name (self time is not needed:
 * the question is which GPU-process tasks occupy the queue, not nesting). */
function summarize(events) {
  const names = new Map();
  for (const event of events) {
    if (event.ph === "M" && event.name === "process_name") names.set(`p${event.pid}`, event.args?.name);
    if (event.ph === "M" && event.name === "thread_name")
      names.set(`t${event.pid}/${event.tid}`, event.args?.name);
  }
  const stacks = new Map();
  const rows = new Map();
  let t0 = Infinity;
  let t1 = -Infinity;
  const add = (event, duration) => {
    const process = names.get(`p${event.pid}`) ?? `pid ${event.pid}`;
    const thread = names.get(`t${event.pid}/${event.tid}`) ?? `tid ${event.tid}`;
    const key = `${process}|${thread}|${event.name}`;
    const row = rows.get(key) ?? { process, thread, name: event.name, count: 0, totalMs: 0, maxMs: 0 };
    row.count++;
    row.totalMs += duration / 1000;
    row.maxMs = Math.max(row.maxMs, duration / 1000);
    rows.set(key, row);
  };
  for (const event of events) {
    if (typeof event.ts === "number") {
      t0 = Math.min(t0, event.ts);
      t1 = Math.max(t1, event.ts + (event.dur ?? 0));
    }
    if (event.ph === "X" && typeof event.dur === "number") add(event, event.dur);
    else if (event.ph === "B") {
      const key = `${event.pid}/${event.tid}`;
      (stacks.get(key) ?? stacks.set(key, []).get(key)).push(event);
    } else if (event.ph === "E") {
      const begin = stacks.get(`${event.pid}/${event.tid}`)?.pop();
      if (begin) add(begin, event.ts - begin.ts);
    }
  }
  const seconds = (t1 - t0) / 1e6;
  const threads = new Map();
  for (const row of rows.values()) {
    row.totalMs = Math.round(row.totalMs * 10) / 10;
    row.maxMs = Math.round(row.maxMs * 100) / 100;
    row.msPerSecond = Math.round((row.totalMs / seconds) * 10) / 10;
  }
  // Busy time per thread from top-level slices only (no double counting of nesting).
  const byThread = new Map();
  for (const event of events) {
    if (event.ph !== "X" || typeof event.dur !== "number") continue;
    const key = `${event.pid}/${event.tid}`;
    (byThread.get(key) ?? byThread.set(key, []).get(key)).push([event.ts, event.ts + event.dur]);
  }
  for (const [key, spans] of byThread) {
    spans.sort((a, b) => a[0] - b[0]);
    let busy = 0;
    let end = -Infinity;
    for (const [s, e] of spans) {
      if (s >= end) {
        busy += e - s;
        end = e;
      } else if (e > end) {
        busy += e - end;
        end = e;
      }
    }
    const [pid, tid] = key.split("/");
    threads.set(key, {
      process: names.get(`p${pid}`) ?? `pid ${pid}`,
      thread: names.get(`t${pid}/${tid}`) ?? `tid ${tid}`,
      busyMsPerSecond: Math.round((busy / 1000 / seconds) * 10) / 10,
    });
  }
  return {
    seconds: Math.round(seconds * 100) / 100,
    events: events.length,
    threads: [...threads.values()].sort((a, b) => b.busyMsPerSecond - a.busyMsPerSecond).slice(0, 25),
    rows: [...rows.values()].sort((a, b) => b.totalMs - a.totalMs).slice(0, 120),
  };
}

const zorah = await openZorah({ origin, assets, output });
const result = { origin, assets, traceMs: TRACE_MS, runs: {} };
try {
  result.load = await zorah.settle("load", 300000);
  for (const variant of VARIANTS) {
    await zorah.freeze("none");
    await zorah.viewpoint("overview");
    await zorah.settle(`overview before ${variant}`, 120000);
    await zorah.freeze(variant === "normal" ? "none" : variant);
    await zorah.setPath("walk");
    await zorah.page.waitForTimeout(LEAD_MS);
    const before = await zorah.counters();
    const events = await record(zorah.page, resolve(output, `trace-${variant}.json`));
    const after = await zorah.counters();
    await zorah.setPath(null);
    result.runs[variant] = {
      frames: after.frame - before.frame,
      uploadedMiB: Math.round(((after.uploadedBytes - before.uploadedBytes) / 1048576) * 10) / 10,
      ...summarize(events),
    };
    log(variant, "frames", result.runs[variant].frames, "events", events.length);
    await fs.writeFile(resolve(output, "summary.json"), JSON.stringify(result, null, 1));
  }
} finally {
  await zorah.freeze("none").catch(() => {});
  await fs.writeFile(resolve(output, "summary.json"), JSON.stringify(result, null, 1));
  await zorah.close();
}
process.exit(0);
