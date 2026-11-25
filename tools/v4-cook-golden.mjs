// V4 cook golden manifest (M2-0-6).
//   node tools/v4-cook-golden.mjs            cook the 4 scenes and compare with the committed manifest
//   node tools/v4-cook-golden.mjs --update   cook and rewrite the manifest (explicit only; tests never rewrite)
//   node tools/v4-cook-golden.mjs --twice    cook twice into separate dirs and require identical output
// Manifest lines: "<scene>/<relative path> <sha256>", sorted by code unit, LF, trailing LF.
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { NATIVE_TOOL_OUTPUTS, nativeToolPath } from "../engine/tools/native-tool-paths.mjs";

export const root = fileURLToPath(new URL("../", import.meta.url));
export const manifestPath = join(root, "engine/tests/fixtures/v4-cook-golden/manifest.txt");
export const SCENES = {
  cornell: "examples/modules/scgi-cornell-box/assets/source/three-ssgi-cornell.glb",
  dungeon: "examples/integrated/dungeon-warkarma-texture-compression/assets/dungeon_warkarma.glb",
  venicemask: "examples/modules/hello-hdr-gltf/assets/venice_mask.glb",
  sponza: "examples/integrated/sponza/assets/source/Sponza.source.glb",
};
export const cooker = nativeToolPath(NATIVE_TOOL_OUTPUTS.cooker, "EENGINE_NATIVE_COOKER_OUTPUT");
export const missingInputs = () => [cooker, ...Object.values(SCENES).map((p) => join(root, p))].filter((p) => !existsSync(p));

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
}

function cookOne(name, src, pack) {
  return new Promise((resolve, reject) => {
    const child = spawn(cooker, [join(root, src), "--out", pack, "--threads", "8", "--pack-format", "6"], { windowsHide: true });
    let log = "";
    child.stdout.on("data", (d) => { log = (log + d).slice(-4000); });
    child.stderr.on("data", (d) => { log = (log + d).slice(-4000); });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`cook ${name} failed (exit ${code}): ${log.slice(-800)}`))));
  });
}

// Scenes are cooked concurrently (each cook is independent and writes its own directory) so the
// gate fits the 90 s per-file budget of tools/test-node.mjs; output is hashed after all finish.
export async function cookAll(outRoot) {
  const lines = [];
  const entries = Object.entries(SCENES).map(([name, src]) => [name, src, join(outRoot, name, "pack.oegpack")]);
  for (const [name] of entries) {
    rmSync(join(outRoot, name), { recursive: true, force: true });
    mkdirSync(join(outRoot, name), { recursive: true });
  }
  await Promise.all(entries.map(([name, src, pack]) => cookOne(name, src, pack)));
  for (const [name, , pack] of entries) {
    for (const f of walk(pack)) {
      const rel = relative(pack, f).split(sep).join("/");
      lines.push(`${name}/${rel} ${createHash("sha256").update(readFileSync(f)).digest("hex")}`);
    }
  }
  return lines.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export const serialize = (lines) => lines.join("\n") + "\n";
export function diffManifests(expected, actual) {
  const parse = (ls) => new Map(ls.map((l) => { const i = l.lastIndexOf(" "); return [l.slice(0, i), l.slice(i + 1)]; }));
  const e = parse(expected), a = parse(actual), out = [];
  for (const [k, h] of e) if (!a.has(k)) out.push(`removed  ${k}`); else if (a.get(k) !== h) out.push(`changed  ${k}`);
  for (const k of a.keys()) if (!e.has(k)) out.push(`added    ${k}`);
  return out.sort();
}
export const readManifest = () => readFileSync(manifestPath, "utf8").split("\n").filter(Boolean);

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const missing = missingInputs();
  if (missing.length) { console.error("missing inputs:\n  " + missing.join("\n  ")); process.exit(2); }
  const t0 = Date.now();
  const a = await cookAll(join(root, ".local/v4-cook-golden/a"));
  console.log(`cooked ${a.length} files in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  if (process.argv.includes("--twice")) {
    const b = await cookAll(join(root, ".local/v4-cook-golden/b"));
    const d = diffManifests(a, b);
    console.log(d.length ? `NONDETERMINISTIC:\n${d.join("\n")}` : "two cooks identical");
    if (d.length) process.exit(1);
  }
  if (process.argv.includes("--update")) {
    mkdirSync(join(manifestPath, ".."), { recursive: true });
    writeFileSync(manifestPath, serialize(a));
    console.log(`wrote ${relative(root, manifestPath)}`);
  } else {
    const d = diffManifests(readManifest(), a);
    console.log(d.length ? `MISMATCH (${d.length}):\n${d.join("\n")}` : "manifest matches");
    if (d.length) process.exit(1);
  }
}
