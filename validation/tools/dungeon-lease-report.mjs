// Offline attribution of the measured per-frame transient lease to the passes that
// declare it. Reads only the compiled-graph dump captured by
// dungeon-runtime-ablation.mjs --lease; it never creates GPU resources and never
// modifies production code. The lease total is a measurement, the split is a
// source-derived decomposition of that same total.
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const input = resolve(
  root,
  process.argv[2] ?? ".local/validation/dungeon-runtime-2026-11-05-r3/ablation/lease-composition.json",
);
const out = resolve(root, process.argv[3] ?? ".local/validation/dungeon-runtime-2026-11-05-r3/lease-report.json");

const bytesPerPixel = {
  r8unorm: 1,
  rg8unorm: 2,
  rgba8unorm: 4,
  bgra8unorm: 4,
  rgba8unorm_srgb: 4,
  r16float: 2,
  rg16float: 4,
  rgba16float: 8,
  r32float: 4,
  rg32float: 8,
  rgba32float: 16,
  r32uint: 4,
  rg32uint: 8,
  rgba32uint: 16,
  r32sint: 4,
  rgba32sint: 16,
  depth32float: 4,
  depth24plus: 4,
  "depth24plus-stencil8": 4,
};

const lease = JSON.parse(await readFile(input, "utf8"));
const resources = lease.dump.resources;
// Transient names are authored as "<Owner>/<product>" by the declaring pass.
// Grouping by that prefix is exact for this graph; it is not a heuristic on sizes.
const ownerOf = (name) => {
  const slash = name.indexOf("/");
  return slash > 0 ? name.slice(0, slash) : name;
};

const describe = (text) => {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
};

const textureBytes = (d) => {
  const width = Math.max(1, d.width | 0);
  const height = Math.max(1, d.height | 0);
  const depth = Math.max(1, d.depthOrArrayLayers ?? 1);
  const bpp = bytesPerPixel[d.format] ?? null;
  if (bpp === null) return { bytes: null, bpp: null };
  const mips = Math.max(1, d.mipLevelCount ?? 1);
  let bytes = 0;
  for (let mip = 0; mip < mips; mip++) {
    const w = Math.max(1, width >> mip);
    const h = Math.max(1, height >> mip);
    // Block-compressed and array cases are absent from the live transient set;
    // an unknown format is reported instead of guessed.
    bytes += w * h * depth * bpp;
  }
  return { bytes, bpp, mips };
};

const rows = [];
const unknown = [];
for (const resource of resources) {
  if (!resource.transient) continue;
  const descriptor = describe(resource.description);
  const live = resource.firstUsePass !== undefined;
  let bytes = null;
  if (descriptor.kind === "transient_texture") bytes = textureBytes(descriptor).bytes;
  else if (descriptor.kind === "transient_buffer") bytes = descriptor.size ?? null;
  if (bytes === null) {
    unknown.push({ name: resource.name, descriptor });
    continue;
  }
  rows.push({
    name: resource.name,
    live,
    kind: descriptor.kind === "transient_texture" ? "texture" : "buffer",
    format: descriptor.format ?? null,
    width: descriptor.width ?? null,
    height: descriptor.height ?? null,
    size: descriptor.size ?? null,
    bytes,
    owner: ownerOf(resource.name),
    firstUsePass: resource.firstUsePass ?? null,
    lastUsePass: resource.lastUsePass ?? null,
  });
}

rows.sort((a, b) => b.bytes - a.bytes);
const sum = (list) => list.reduce((total, row) => total + row.bytes, 0);
const byOwner = {};
for (const row of rows) {
  const key = row.owner ?? "unattributed";
  byOwner[key] ??= { bytes: 0, resources: 0 };
  byOwner[key].bytes += row.bytes;
  byOwner[key].resources++;
}
const measured = lease.coordinator.transientInFlightBytes;
const liveRows = rows.filter((row) => row.live);
const report = {
  source: input,
  measuredLeaseBytes: measured,
  measuredLeaseMiB: +(measured / 1024 ** 2).toFixed(2),
  budgetBytes: lease.coordinator.transientOverlapBudget,
  budgetMiB: lease.coordinator.transientOverlapBudget / 1024 ** 2,
  declaredTransients: resources.filter((r) => r.transient).length,
  liveTransients: liveRows.length,
  declaredTransientBytes: sum(rows),
  liveTransientBytes: sum(liveRows),
  liveTransientMiB: +(sum(liveRows) / 1024 ** 2).toFixed(2),
  reconciliation: {
    deltaBytes: measured - sum(liveRows),
    note: "Live transients are the graph's own declarations. The measured lease also carries per-frame uniform/staging buffers and any resource the allocator kept resident; a small positive delta is expected.",
  },
  byOwner: Object.fromEntries(
    Object.entries(byOwner)
      .sort((a, b) => b[1].bytes - a[1].bytes)
      .map(([key, value]) => [key, { ...value, mib: +(value.bytes / 1024 ** 2).toFixed(2) }]),
  ),
  rows: rows.map((row) => ({ ...row, mib: +(row.bytes / 1024 ** 2).toFixed(3) })),
  unknown,
  coordinator: lease.coordinator,
  programStages: lease.program.stages,
};
await writeFile(out, JSON.stringify(report, null, 2));

const pad = (value, width) => String(value).padStart(width);
console.log(`measured lease ${report.measuredLeaseMiB} MiB / budget ${report.budgetMiB} MiB`);
console.log(`live transients ${report.liveTransients} -> ${report.liveTransientMiB} MiB`);
console.log("owner                 MiB    resources");
for (const [key, value] of Object.entries(report.byOwner)) {
  console.log(`${key.padEnd(20)} ${pad(value.mib.toFixed(2), 7)} ${pad(value.resources, 6)}`);
}
console.log("top resources:");
for (const row of report.rows.slice(0, 24)) {
  const extent = row.kind === "texture" ? `${row.width}x${row.height} ${row.format}` : `${(row.size / 1024 ** 2).toFixed(2)} MiB buffer`;
  console.log(`  ${row.mib.toFixed(2).padStart(7)} MiB  ${row.name.padEnd(38)} ${extent.padEnd(28)} ${row.owner ?? "-"}`);
}
if (unknown.length) console.log(`unknown descriptors: ${unknown.length}`);
console.log(JSON.stringify({ out }));
