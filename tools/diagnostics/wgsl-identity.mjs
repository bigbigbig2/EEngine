#!/usr/bin/env node
// Capture-off identity probe (refactoring plan V2 A2 closure: "Capture 关闭时生产 WGSL 逐字节不变，0 Pass / 0 B").
//   node tools/diagnostics/wgsl-identity.mjs --out <file.json> [--frames 120]
// Loads pg-seed-gi-lab, dynamics off, renders a fixed number of frames WITHOUT any ECP capture call, and records
// every shader module the page compiles (sha256 of the exact WGSL) plus every texture / buffer it allocates
// (count and bytes). Run it on two builds and compare with --compare a.json b.json: WGSL sets must be identical;
// allocations are reported side by side.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { ADAPTERS } from "./browser/adapters.mjs";
import { REPO_ROOT, openSession } from "./browser/session.mjs";

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };

if (args[0] === "--compare") {
  const [a, b] = [JSON.parse(readFileSync(args[1], "utf8")), JSON.parse(readFileSync(args[2], "utf8"))];
  const sa = new Set(a.wgsl), sb = new Set(b.wgsl);
  const onlyA = [...sa].filter((h) => !sb.has(h)), onlyB = [...sb].filter((h) => !sa.has(h));
  const status = onlyA.length || onlyB.length ? "FAIL" : "PASS";
  console.log(JSON.stringify({ stage: "compare", status, modules: [sa.size, sb.size], onlyA, onlyB, labelsOnlyA: onlyA.map((h) => a.labels[h]), labelsOnlyB: onlyB.map((h) => b.labels[h]), alloc: { a: a.alloc, b: b.alloc } }));
  process.exitCode = status === "PASS" ? 0 : 1;
} else {
  const out = resolve(opt("--out", ".local/validation/wgsl-identity.json"));
  const frames = Number(opt("--frames", "120"));
  const caseDef = JSON.parse(readFileSync(resolve(REPO_ROOT, "validation/labs/proving-ground/pg-seed-gi-lab/pg.case.json"), "utf8"));
  const adapter = ADAPTERS[caseDef.adapter];
  const lock = await acquireGpuLock({ repoRoot: REPO_ROOT, owner: "a2-wgsl-identity", waitMs: 120_000 });
  let session;
  try {
    session = await openSession({ viewport: caseDef.viewport });
    await session.page.addInitScript(() => {
      const rec = (globalThis.__wgslProbe = { codes: [], tex: { n: 0, bytes: 0 }, buf: { n: 0, bytes: 0 } });
      const P = GPUDevice.prototype;
      const sm = P.createShaderModule, ct = P.createTexture, cb = P.createBuffer;
      P.createShaderModule = function (d) { rec.codes.push([d?.label ?? "", d?.code ?? ""]); return sm.call(this, d); };
      P.createTexture = function (d) { rec.tex.n++; const s = Array.isArray(d.size) ? d.size : [d.size.width, d.size.height ?? 1, d.size.depthOrArrayLayers ?? 1]; rec.tex.bytes += (s[0] ?? 1) * (s[1] ?? 1) * (s[2] ?? 1); return ct.call(this, d); };
      P.createBuffer = function (d) { rec.buf.n++; rec.buf.bytes += d.size; return cb.call(this, d); };
    });
    await session.page.goto(`${session.origin}${adapter.url(caseDef)}`, { waitUntil: "domcontentloaded" });
    await adapter.ready(session);
    await adapter.configure(session, caseDef);
    await adapter.setDynamics(session, { shutterAuto: false, movingBox: false, alcoveLightOrbit: false });
    await adapter.waitForFrames(session);
    await adapter.setPose(session, { view: "specular" });
    await adapter.step(session, frames);
    const rec = await session.page.evaluate(() => globalThis.__wgslProbe);
    const labels = {};
    const wgsl = [...new Set(rec.codes.map(([label, code]) => { const h = createHash("sha256").update(code).digest("hex"); labels[h] ??= label; return h; }))].sort();
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify({ frames, modules: wgsl.length, compiled: rec.codes.length, wgsl, labels, alloc: { textures: rec.tex.n, texelsTotal: rec.tex.bytes, buffers: rec.buf.n, bufferBytes: rec.buf.bytes } }, null, 2));
    console.log(JSON.stringify({ stage: "done", out, modules: wgsl.length, alloc: { textures: rec.tex.n, buffers: rec.buf.n, bufferBytes: rec.buf.bytes } }));
  } finally {
    await session?.close().catch(() => {});
    lock.release();
  }
}
