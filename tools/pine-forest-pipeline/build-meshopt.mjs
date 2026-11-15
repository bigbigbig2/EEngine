import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { compilerProbe } from "../../engine/tools/native-compiler.mjs";
import assert from "node:assert/strict";
const probe = compilerProbe();
assert(probe.usable, probe.reason);
const vendor = resolve("engine/tools/asset-core/vendor/meshoptimizer");
const manifest = JSON.parse(await readFile(join(vendor, "source.json"), "utf8"));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
for (const name of ["simplifier.cpp", "allocator.cpp", "meshoptimizer.h"])
  assert.equal(sha(await readFile(join(vendor, name))), manifest.files[name]);
const output = resolve(".local/pine-forest/meshopt-build");
await mkdir(output, { recursive: true });
const binary = join(output, process.platform === "win32" ? "pine-meshopt.dll" : "pine-meshopt.so");
const glue = resolve("tools/pine-forest-pipeline/meshopt-pilot.cpp");
const sources = [glue, join(vendor, "simplifier.cpp"), join(vendor, "allocator.cpp")];
const args = ["-std=c++17", "-O2", "-shared", "-ffp-contract=off", "-I", vendor, ...sources, "-o", binary];
const result = spawnSync(probe.compiler, args, { encoding: "utf8", windowsHide: true, timeout: 120000 });
if (result.status !== 0) throw new Error(result.error?.message ?? result.stderr);
const inputs = Object.fromEntries(await Promise.all([...sources, join(vendor, "meshoptimizer.h")]
  .map(async file => [file, sha(await readFile(file))])));
const receipt = { compiler: probe.compiler, args, inputs, donor_revision: manifest.revision,
  license: manifest.license, binary, binary_sha256: sha(await readFile(binary)),
  profile: "simplifyWithAttributes normal+UV, PreserveFolds|ErrorClamped; no sloppy/permissive/prune; pilot source candidates only" };
await writeFile(join(output, "source.json"), JSON.stringify(receipt, null, 2) + "\n");
console.log(receipt);
