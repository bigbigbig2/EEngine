// Copy the built native tools (and their identity manifests) to a folder outside the
// repository, to run them with EENGINE_NATIVE_TOOL_DIR (see native-tool-paths.mjs).
//   node engine/tools/stage-native-tools.mjs [folder]
// Default folder: %LOCALAPPDATA%\EEngine\native-tools (Windows) or ~/.cache/eengine/native-tools.
// Copies are byte-identical; every consumer still checks the tool's hash identity.
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { NATIVE_TOOL_OUTPUTS, NATIVE_TOOL_ROOT } from "./native-tool-paths.mjs";

const folder = resolve(
  process.argv[2] ??
    (process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, "EEngine", "native-tools")
      : join(homedir(), ".cache", "eengine", "native-tools"))
);
if (resolve(folder).toLowerCase().startsWith(resolve(NATIVE_TOOL_ROOT).toLowerCase())) {
  throw new Error("Stage the native tools outside the repository");
}
const sources = Object.values(NATIVE_TOOL_OUTPUTS);
const avif = join(NATIVE_TOOL_ROOT, ".local/extreme-web-asset/native-build.json");
if (existsSync(avif)) {
  const build = JSON.parse(await readFile(avif, "utf8"));
  for (const record of Object.values(build.binaries ?? {})) sources.push(record.path);
}
await mkdir(folder, { recursive: true });
const staged = [], missing = [];
for (const relative of sources) {
  const source = join(NATIVE_TOOL_ROOT, relative);
  if (!existsSync(source)) {
    missing.push(relative);
    continue;
  }
  const names = new Set(staged.map((path) => basename(path).toLowerCase()));
  if (names.has(basename(source).toLowerCase())) throw new Error(`Two native tools share the name ${basename(source)}`);
  await copyFile(source, join(folder, basename(source)));
  staged.push(source);
  if (existsSync(source + ".json")) await copyFile(source + ".json", join(folder, basename(source) + ".json"));
}
for (const path of staged) console.log(`staged  ${path}`);
for (const path of missing) console.log(`missing ${path} (not built; consumers of it will fail)`);
console.log(`\nEENGINE_NATIVE_TOOL_DIR=${folder}`);
