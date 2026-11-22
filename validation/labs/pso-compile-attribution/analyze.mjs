// PSO 冷编译归因 · 分析：把采集到的材质 WGSL 拆成函数，按函数在 engine/src 中的
// 定义文件归类，估算展开（内联）后的规模与纹理采样数，再与实测编译时间做相关。
// 也可单独运行：node validation/labs/pso-compile-attribution/analyze.mjs <capture 目录>

import { readdir, readFile, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const FN_DEFINITION = /\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
const CALL = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
const SAMPLE = /\btexture(Sample|SampleLevel|SampleGrad|SampleBias|SampleCompare|SampleCompareLevel|SampleBaseClampToEdge|Gather|GatherCompare)\s*\(/g;
const LOAD = /\btextureLoad\s*\(/g;
const LOOP = /\b(loop|for|while)\b/g;

async function listTypeScript(directory, out = []) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      await listTypeScript(path, out);
    } else if (entry.name.endsWith(".ts")) {
      out.push(path);
    }
  }
  return out;
}

/** WGSL function name -> engine/src files whose template strings define it. */
export async function functionOwners(root) {
  const owners = new Map();
  for (const file of await listTypeScript(resolve(root, "engine/src"))) {
    const text = await readFile(file, "utf8");
    for (const match of text.matchAll(FN_DEFINITION)) {
      const name = match[1];
      const set = owners.get(name) ?? new Set();
      set.add(basename(file, ".ts"));
      owners.set(name, set);
    }
  }
  return owners;
}

function stripComments(code) {
  return code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

function count(regex, text) {
  regex.lastIndex = 0;
  let total = 0;
  while (regex.exec(text) !== null) {
    total++;
  }
  return total;
}

/** Top-level functions with their complete body text. Bytes outside functions are declarations. */
function parseFunctions(code) {
  const depth = new Int32Array(code.length + 1);
  let level = 0;
  for (let index = 0; index < code.length; index++) {
    depth[index] = level;
    const character = code[index];
    if (character === "{") {
      level++;
    } else if (character === "}") {
      level--;
    }
  }
  const functions = new Map();
  FN_DEFINITION.lastIndex = 0;
  for (let match = FN_DEFINITION.exec(code); match !== null; match = FN_DEFINITION.exec(code)) {
    if (depth[match.index] !== 0) {
      continue;
    }
    const open = code.indexOf("{", match.index);
    let end = open;
    let inner = 0;
    for (; end < code.length; end++) {
      if (code[end] === "{") {
        inner++;
      } else if (code[end] === "}") {
        inner--;
        if (inner === 0) {
          break;
        }
      }
    }
    const text = code.slice(match.index, end + 1);
    functions.set(match[1], { name: match[1], text, bytes: text.length, header: code.slice(match.index, open) });
    FN_DEFINITION.lastIndex = end + 1;
  }
  return functions;
}

function analyzeSource(code, entryPoint, owners) {
  const stripped = stripComments(code);
  const functions = parseFunctions(stripped);
  const calls = new Map();
  for (const fn of functions.values()) {
    const body = fn.text.slice(fn.header.length);
    const edges = new Map();
    for (const match of body.matchAll(CALL)) {
      if (functions.has(match[1]) && match[1] !== fn.name) {
        edges.set(match[1], (edges.get(match[1]) ?? 0) + 1);
      }
    }
    calls.set(fn.name, edges);
    fn.samples = count(SAMPLE, body);
    fn.loads = count(LOAD, body);
    fn.loops = count(LOOP, body);
    const owner = owners.get(fn.name);
    fn.category = owner ? [...owner].sort().join("+") : "generated";
  }

  // Reverse post-order from the entry point, then propagate call multiplicity:
  // every call site of a WGSL function is a candidate for full inlining.
  const order = [];
  const seen = new Set();
  const visit = (name) => {
    if (seen.has(name)) {
      return;
    }
    seen.add(name);
    for (const callee of calls.get(name)?.keys() ?? []) {
      visit(callee);
    }
    order.push(name);
  };
  const entry = functions.has(entryPoint) ? entryPoint : [...functions.keys()].at(-1);
  visit(entry);
  order.reverse();
  const multiplicity = new Map([[entry, 1]]);
  for (const name of order) {
    const weight = multiplicity.get(name) ?? 0;
    for (const [callee, sites] of calls.get(name) ?? []) {
      multiplicity.set(callee, (multiplicity.get(callee) ?? 0) + weight * sites);
    }
  }

  const declaredBytes = [...functions.values()].reduce((sum, fn) => sum + fn.bytes, 0);
  const directByCategory = {};
  const inlinedByCategory = {};
  let inlinedBytes = 0;
  let inlinedSamples = 0;
  let inlinedLoads = 0;
  let inlinedLoops = 0;
  for (const fn of functions.values()) {
    directByCategory[fn.category] = (directByCategory[fn.category] ?? 0) + fn.bytes;
    const weight = multiplicity.get(fn.name) ?? 0;
    inlinedByCategory[fn.category] = (inlinedByCategory[fn.category] ?? 0) + weight * fn.bytes;
    inlinedBytes += weight * fn.bytes;
    inlinedSamples += weight * fn.samples;
    inlinedLoads += weight * fn.loads;
    inlinedLoops += weight * fn.loops;
  }
  const hottest = [...functions.values()]
    .map((fn) => ({ name: fn.name, category: fn.category, bytes: fn.bytes, calls: multiplicity.get(fn.name) ?? 0 }))
    .sort((a, b) => b.bytes * b.calls - a.bytes * a.calls)
    .slice(0, 12);
  return {
    rawBytes: code.length,
    strippedBytes: stripped.length,
    declarationBytes: stripped.length - declaredBytes,
    functions: functions.size,
    reachableFunctions: seen.size,
    directSamples: count(SAMPLE, stripped),
    directLoads: count(LOAD, stripped),
    inlinedBytes,
    inlinedSamples,
    inlinedLoads,
    inlinedLoops,
    directByCategory,
    inlinedByCategory,
    hottest,
    bodies: new Map([...functions.values()].map((fn) => [fn.name, fn.text]))
  };
}

function pearson(xs, ys) {
  const n = xs.length;
  if (n < 3) {
    return null;
  }
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let index = 0; index < n; index++) {
    sxy += (xs[index] - mx) * (ys[index] - my);
    sxx += (xs[index] - mx) ** 2;
    syy += (ys[index] - my) ** 2;
  }
  return sxx === 0 || syy === 0 ? null : sxy / Math.sqrt(sxx * syy);
}

/** Least-squares slope of log(y) on log(x): > 1 means compile time grows faster than size. */
function logSlope(xs, ys) {
  const pairs = xs.map((x, index) => [x, ys[index]]).filter(([x, y]) => x > 0 && y > 0);
  if (pairs.length < 3) {
    return null;
  }
  const lx = pairs.map(([x]) => Math.log(x));
  const ly = pairs.map(([, y]) => Math.log(y));
  const mx = lx.reduce((a, b) => a + b, 0) / lx.length;
  const my = ly.reduce((a, b) => a + b, 0) / ly.length;
  let sxy = 0;
  let sxx = 0;
  for (let index = 0; index < lx.length; index++) {
    sxy += (lx[index] - mx) * (ly[index] - my);
    sxx += (lx[index] - mx) ** 2;
  }
  return sxx === 0 ? null : sxy / sxx;
}

const round = (value, digits = 2) => (value === null || value === undefined ? null : Number(value.toFixed(digits)));

/** Intervals between consecutive timestamps inside [start, end]. */
function gapStats(times, start, end) {
  if (!Array.isArray(times) || times.length === 0) {
    return null;
  }
  const inside = times.filter((time) => time >= start && time <= end);
  const gaps = [];
  for (let index = 1; index < inside.length; index++) {
    gaps.push(inside[index] - inside[index - 1]);
  }
  const sorted = [...gaps].sort((a, b) => a - b);
  return {
    count: inside.length,
    over33Ms: gaps.filter((gap) => gap > 33.4).length,
    over50Ms: gaps.filter((gap) => gap > 50).length,
    over100Ms: gaps.filter((gap) => gap > 100).length,
    p95Ms: sorted.length ? round(sorted[Math.floor(sorted.length * 0.95)], 1) : null,
    maxMs: sorted.length ? round(sorted.at(-1), 1) : null
  };
}

export async function analyzeCapture(root, capture, sources) {
  const owners = await functionOwners(root);
  const records = capture.records.filter((record) => record.finishedAt !== null && record.failed === null);
  const perSource = sources.map((code, index) => {
    const entryPoint = records.find((record) => record.source === index)?.entryPoint ?? "main";
    return { index, entryPoint, ...analyzeSource(code, entryPoint, owners) };
  });

  // Functions whose identical body appears in at least 90% of programs are shared code.
  const bodyUse = new Map();
  for (const source of perSource) {
    for (const [name, text] of source.bodies) {
      const key = `${name}\u0000${text}`;
      bodyUse.set(key, (bodyUse.get(key) ?? 0) + 1);
    }
  }
  const sharedThreshold = Math.ceil(perSource.length * 0.9);
  for (const source of perSource) {
    let shared = 0;
    for (const [name, text] of source.bodies) {
      if ((bodyUse.get(`${name}\u0000${text}`) ?? 0) >= sharedThreshold) {
        shared += text.length;
      }
    }
    source.sharedFunctionBytes = shared;
    delete source.bodies;
  }

  const timed = records.map((record) => ({
    source: record.source,
    pipelineMs: record.finishedAt - record.startedAt,
    moduleMs: record.moduleCompiledAt === null ? null : record.moduleCompiledAt - record.moduleCreatedAt,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    moduleCreatedAt: record.moduleCreatedAt
  }));
  const joined = timed.map((record) => ({ ...record, metrics: perSource[record.source] }));
  const pipelineMs = joined.map((record) => record.pipelineMs);
  const metric = (name) => joined.map((record) => record.metrics[name]);
  const categories = [...new Set(perSource.flatMap((source) => Object.keys(source.inlinedByCategory)))];
  const categoryTotals = Object.fromEntries(
    categories
      .map((category) => [category, perSource.reduce((sum, source) => sum + (source.inlinedByCategory[category] ?? 0), 0)])
      .sort((a, b) => b[1] - a[1])
  );
  const correlations = {
    strippedBytes: round(pearson(metric("strippedBytes"), pipelineMs)),
    inlinedBytes: round(pearson(metric("inlinedBytes"), pipelineMs)),
    inlinedSamples: round(pearson(metric("inlinedSamples"), pipelineMs)),
    directSamples: round(pearson(metric("directSamples"), pipelineMs)),
    functions: round(pearson(metric("functions"), pipelineMs)),
    inlinedLoops: round(pearson(metric("inlinedLoops"), pipelineMs)),
    logSlopeInlinedBytes: round(logSlope(metric("inlinedBytes"), pipelineMs)),
    logSlopeStrippedBytes: round(logSlope(metric("strippedBytes"), pipelineMs)),
    byInlinedCategory: Object.fromEntries(
      Object.keys(categoryTotals)
        .slice(0, 12)
        .map((category) => [
          category,
          round(pearson(joined.map((record) => record.metrics.inlinedByCategory[category] ?? 0), pipelineMs))
        ])
    )
  };

  const windowStart = Math.min(...timed.map((record) => record.moduleCreatedAt));
  const windowEnd = Math.max(...timed.map((record) => record.finishedAt));
  const sumPipeline = pipelineMs.reduce((a, b) => a + b, 0);
  const sorted = [...pipelineMs].sort((a, b) => a - b);
  const initialization = capture.initialization ?? {};
  const firstSubmitted = initialization.firstSubmittedAtMs ?? windowStart;
  const firstFull = initialization.firstFullMaterialCompletedAtMs ?? windowEnd;
  const pacing = {
    note: "rAF = main-thread animation frames; submit = every GPUQueue.submit",
    compileWindowRaf: gapStats(capture.frames, windowStart, windowEnd),
    compileWindowSubmit: gapStats(capture.submits, Math.max(windowStart, firstSubmitted), windowEnd),
    firstSubmitToFullMaterialRaf: gapStats(capture.frames, firstSubmitted, firstFull),
    firstSubmitToFullMaterialSubmit: gapStats(capture.submits, firstSubmitted, firstFull)
  };
  const summary = {
    programs: perSource.length,
    pipelines: timed.length,
    failed: capture.records.length - records.length,
    windowMs: round(windowEnd - windowStart, 0),
    windowStartMs: round(windowStart, 0),
    windowEndMs: round(windowEnd, 0),
    sumPipelineMs: round(sumPipeline, 0),
    effectiveParallelism: round(sumPipeline / (windowEnd - windowStart)),
    pipelineMsMedian: round(sorted[Math.floor(sorted.length / 2)]),
    pipelineMsMax: round(sorted.at(-1)),
    sumModuleMs: round(timed.reduce((a, b) => a + (b.moduleMs ?? 0), 0), 0),
    strippedBytesTotal: perSource.reduce((a, b) => a + b.strippedBytes, 0),
    strippedBytesMedian: [...perSource.map((s) => s.strippedBytes)].sort((a, b) => a - b)[Math.floor(perSource.length / 2)],
    sharedFunctionShare: round(
      perSource.reduce((a, b) => a + b.sharedFunctionBytes, 0) / perSource.reduce((a, b) => a + b.strippedBytes, 0),
      3
    ),
    startup: {
      initializeReadyAtMs: round(initialization.initializeReadyAtMs, 0),
      firstSubmittedAtMs: round(initialization.firstSubmittedAtMs, 0),
      firstCompletedAtMs: round(initialization.firstCompletedAtMs, 0),
      firstFullMaterialCompletedAtMs: round(initialization.firstFullMaterialCompletedAtMs, 0),
      nativeMaterialsMs: round(initialization.nativeMaterialsMs, 0)
    },
    concurrency: initialization.pipelines?.concurrency ?? null,
    pacing,
    correlations
  };
  return {
    summary,
    inlinedBytesByCategory: categoryTotals,
    slowest: [...joined]
      .sort((a, b) => b.pipelineMs - a.pipelineMs)
      .slice(0, 15)
      .map((record) => ({
        source: record.source,
        pipelineMs: round(record.pipelineMs, 0),
        strippedBytes: record.metrics.strippedBytes,
        inlinedBytes: record.metrics.inlinedBytes,
        inlinedSamples: record.metrics.inlinedSamples,
        functions: record.metrics.functions,
        topInlined: Object.entries(record.metrics.inlinedByCategory)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
      })),
    records: joined.map((record) => ({
      source: record.source,
      pipelineMs: round(record.pipelineMs, 1),
      moduleMs: round(record.moduleMs, 1),
      startedAt: round(record.startedAt, 0),
      finishedAt: round(record.finishedAt, 0)
    })),
    perSource
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const directory = resolve(process.argv[2] ?? ".");
  const root = resolve(import.meta.dirname, "../../..");
  const capture = JSON.parse(await readFile(resolve(directory, "capture.json"), "utf8"));
  const sources = [];
  for (let index = 0; index < capture.sourceCount; index++) {
    sources.push(await readFile(resolve(directory, "sources", `${String(index).padStart(3, "0")}.wgsl`), "utf8"));
  }
  const analysis = await analyzeCapture(root, capture, sources);
  await writeFile(resolve(directory, "analysis.json"), JSON.stringify(analysis, null, 2));
  console.log(JSON.stringify(analysis.summary, null, 2));
}
