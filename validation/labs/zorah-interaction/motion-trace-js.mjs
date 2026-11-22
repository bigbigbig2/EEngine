// Main-thread JS attribution from a motion-trace.mjs file (review 10.20 item 1).
//   node validation/labs/zorah-interaction/motion-trace-js.mjs <trace file>
// Groups CrRendererMain FunctionCall / TimerFire / microtask slices by script source
// (args.data url:function:line), and postMessage serialization by enclosing FunctionCall.
import fs from "node:fs";

const events = JSON.parse(fs.readFileSync(process.argv[2], "utf8")).traceEvents;
let mainPid = null;
let mainTid = null;
for (const e of events) {
  if (e.ph === "M" && e.name === "thread_name" && e.args?.name === "CrRendererMain") {
    mainPid = e.pid;
    mainTid = e.tid;
  }
}
const main = events
  .filter(
    (e) => e.pid === mainPid && e.tid === mainTid && e.ph === "X" && typeof e.dur === "number" && e.ts > 0,
  )
  .sort((a, b) => a.ts - b.ts || b.dur - a.dur);
const times = main.map((e) => e.ts);
const t0 = times[Math.floor(times.length * 0.005)];
const t1 = times[Math.floor(times.length * 0.995)];
const seconds = (t1 - t0) / 1e6;
const short = (url) =>
  (url ?? "")
    .replace(/^https?:\/\/[^/]+/, "")
    .replace(/\?.*$/, "")
    .replace(/^\/@fs\/[^ ]*?\/engine\//, "engine/");
const source = (e) => {
  const d = e.args?.data ?? {};
  return `${short(d.url)}:${d.functionName ?? "?"}:${d.lineNumber ?? "?"}`;
};
const groups = new Map();
const serialize = new Map();
const add = (map, key, dur) => {
  const row = map.get(key) ?? map.set(key, { count: 0, total: 0, max: 0 }).get(key);
  row.count++;
  row.total += dur;
  row.max = Math.max(row.max, dur);
};
// Self time of FunctionCall roots: subtract nested FunctionCall time.
const stack = [];
for (const e of main) {
  if (e.ts < t0 || e.ts > t1) continue;
  while (stack.length && stack.at(-1).ts + stack.at(-1).dur <= e.ts) stack.pop();
  const parentCall = [...stack].reverse().find((x) => x.name === "FunctionCall" || x.name === "TimerFire");
  if (e.name === "FunctionCall" || e.name === "TimerFire") {
    if (!parentCall) add(groups, `${e.name} ${source(e)}`, e.dur);
  } else if (e.name === "SerializedScriptValueFactory::create") {
    add(serialize, parentCall ? source(parentCall) : "(no enclosing call)", e.dur);
  } else if (e.name === "BlinkScheduler_PerformMicrotaskCheckpoint" && !parentCall) {
    add(groups, "microtasks (outside a call)", e.dur);
  }
  stack.push(e);
}
const print = (title, map, limit) => {
  console.log(`== ${title} (${Math.round(seconds * 100) / 100}s, ms/s count maxMs)`);
  for (const [key, r] of [...map.entries()].sort((a, b) => b[1].total - a[1].total).slice(0, limit)) {
    console.log(
      `  ${(Math.round((r.total / 1000 / seconds) * 10) / 10).toString().padStart(7)} ${String(r.count).padStart(6)} ${(Math.round(r.max / 10) / 100).toString().padStart(7)}  ${key}`,
    );
  }
};
print("top-level calls", groups, 30);
print("postMessage serialization by caller", serialize, 12);
