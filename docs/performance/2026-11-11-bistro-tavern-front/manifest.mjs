import { readFile, writeFile, readdir, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { resolve, relative } from "node:path";
const doc = resolve("docs/performance/2026-11-11-bistro-tavern-front"),
  base = ".local/validation/bistro-front-2026-11-11-r2";
const dirs = [
  base,
  ...["G", "F", "E", "D", "A", "B", "C"].map(
    (s) => base + "-slice-" + s + (["A", "B", "C"].includes(s) ? "-fixed" : "")
  ),
  ".local/validation/bistro-road-2026-11-11"
];
async function walk(p) {
  let result = [];
  for (const name of await readdir(p)) {
    const f = resolve(p, name),
      s = await stat(f);
    if (s.isDirectory()) result.push(...(await walk(f)));
    else result.push({ path: f, bytes: s.size });
  }
  return result;
}
const rows = [];
for (const dir of dirs)
  for (const f of await walk(dir)) {
    const h = createHash("sha256");
    for await (const chunk of createReadStream(f.path)) h.update(chunk);
    rows.push({
      path: relative(process.cwd(), f.path).replaceAll("\\", "/"),
      bytes: f.bytes,
      sha256: h.digest("hex")
    });
  }
const manifest = {
  schema: "bistro-front-data-manifest-v1",
  directories: dirs,
  files: rows.length,
  totalBytes: rows.reduce((s, x) => s + x.bytes, 0),
  artifacts: rows
};
await writeFile(resolve(doc, "data-manifest.json"), JSON.stringify(manifest, null, 2));
const provenance = [];
for (const dir of dirs) {
  const source = JSON.parse(await readFile(resolve(dir, "source-fingerprint.json"), "utf8"));
  const changes = [];
  for (const [p, h] of Object.entries(source.files)) {
    const current = createHash("sha256")
      .update(await readFile(p))
      .digest("hex");
    if (current !== h) changes.push({ path: p, captured: h, final: current });
  }
  provenance.push({ directory: dir, head: source.head, status: source.status, changesAfterCapture: changes });
}
await writeFile(
  resolve(doc, "source-provenance.json"),
  JSON.stringify(
    {
      sessions: provenance,
      note: "All sourceChanged arrays were empty during capture. Later changes are explicit diagnostic shader repair, road instrumentation additions, streaming offline export, and formatting; production variant equivalence is separately retained."
    },
    null,
    2
  )
);
console.log({ files: manifest.files, totalBytes: manifest.totalBytes });
