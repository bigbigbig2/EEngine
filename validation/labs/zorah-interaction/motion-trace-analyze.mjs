// Offline analysis of motion-trace.mjs output (review 10.20 item 1).
//   node validation/labs/zorah-interaction/motion-trace-analyze.mjs <trace dir>
// Window = 0.5th..99.5th percentile of slice timestamps (some metadata events carry ts 0).
// Per thread: busy ms/s from merged top-level slices. Per GPU-process main thread: the
// top slice names by total time, so normal vs no-upload differences can be attributed.
import fs from "node:fs";
import { resolve } from "node:path";

const dir = resolve(process.argv[2]);
const files = fs.readdirSync(dir).filter((name) => /^trace-.*\.json$/.test(name));
const out = {};
for (const file of files) {
  const events = JSON.parse(fs.readFileSync(resolve(dir, file), "utf8")).traceEvents;
  const names = new Map();
  for (const e of events) {
    if (e.ph === "M" && e.name === "process_name") names.set(`p${e.pid}`, e.args?.name);
    if (e.ph === "M" && e.name === "thread_name") names.set(`t${e.pid}/${e.tid}`, e.args?.name);
  }
  const slices = [];
  const stacks = new Map();
  for (const e of events) {
    if (e.ph === "X" && typeof e.dur === "number") slices.push({ e, s: e.ts, d: e.dur });
    else if (e.ph === "B") {
      const key = `${e.pid}/${e.tid}`;
      (stacks.get(key) ?? stacks.set(key, []).get(key)).push(e);
    } else if (e.ph === "E") {
      const begin = stacks.get(`${e.pid}/${e.tid}`)?.pop();
      if (begin) slices.push({ e: begin, s: begin.ts, d: e.ts - begin.ts });
    }
  }
  const times = slices
    .map((x) => x.s)
    .filter((t) => t > 0)
    .sort((a, b) => a - b);
  const t0 = times[Math.floor(times.length * 0.005)];
  const t1 = times[Math.floor(times.length * 0.995)];
  const seconds = (t1 - t0) / 1e6;
  const inWindow = slices.filter((x) => x.s >= t0 && x.s <= t1 && x.d >= 0 && x.d < 5e6);
  const label = (x) => {
    const process = names.get(`p${x.e.pid}`) ?? `pid ${x.e.pid}`;
    const thread = names.get(`t${x.e.pid}/${x.e.tid}`) ?? `tid ${x.e.tid}`;
    return { process, thread, key: `${x.e.pid}/${x.e.tid}` };
  };
  const threads = new Map();
  for (const x of inWindow) {
    const l = label(x);
    const t = threads.get(l.key) ?? threads.set(l.key, { ...l, spans: [], names: new Map() }).get(l.key);
    t.spans.push([x.s, x.s + x.d]);
    const n = t.names.get(x.e.name) ?? t.names.set(x.e.name, { count: 0, total: 0, max: 0 }).get(x.e.name);
    n.count++;
    n.total += x.d;
    n.max = Math.max(n.max, x.d);
  }
  const rows = [];
  for (const t of threads.values()) {
    t.spans.sort((a, b) => a[0] - b[0]);
    let busy = 0;
    let end = -Infinity;
    for (const [s, e] of t.spans) {
      if (s >= end) {
        busy += e - s;
        end = e;
      } else if (e > end) {
        busy += e - end;
        end = e;
      }
    }
    rows.push({
      process: t.process,
      thread: t.thread,
      busyMsPerSecond: Math.round((busy / 1000 / seconds) * 10) / 10,
      top: [...t.names.entries()]
        .map(([name, n]) => ({
          name,
          count: n.count,
          msPerSecond: Math.round((n.total / 1000 / seconds) * 10) / 10,
          maxMs: Math.round(n.max / 10) / 100,
        }))
        .sort((a, b) => b.msPerSecond - a.msPerSecond)
        .slice(0, 25),
    });
  }
  rows.sort((a, b) => b.busyMsPerSecond - a.busyMsPerSecond);
  out[file] = {
    seconds: Math.round(seconds * 100) / 100,
    slices: inWindow.length,
    threads: rows.slice(0, 14),
  };
}
fs.writeFileSync(resolve(dir, "analysis.json"), JSON.stringify(out, null, 1));
for (const [file, r] of Object.entries(out)) {
  console.log(`== ${file} ${r.seconds}s`);
  for (const t of r.threads)
    console.log(`  ${t.busyMsPerSecond.toString().padStart(6)} ms/s  ${t.process} | ${t.thread}`);
}
