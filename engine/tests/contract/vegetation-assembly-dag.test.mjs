import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { CLIPPER2_COMPAT_FLAGS, compilerProbe } from "../../tools/native-compiler.mjs";
import { geometryZstdSources } from "../../tools/build-geometry-zstd.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const out = join(root, ".local/vegetation-assembly-oracle");

test("assembly coarse layer: one root, PART_REF/PART_PROXY exclusivity, corruption rejected, part split", async (t) => {
  const probe = compilerProbe();
  if (!probe.usable) return t.skip(`原生编译器不可用：${probe.reason}`);
  mkdirSync(out, { recursive: true });
  const core = join(root, "engine/tools/asset-core");
  const meshopt = join(core, "vendor/meshoptimizer");
  const zstd = await geometryZstdSources();
  const exe = join(out, process.platform === "win32" ? "assembly-oracle.exe" : "assembly-oracle");
  const sources = [
    "tests/AssemblyDagTest.cpp", "src/vegetation/AssemblyDag.cpp", "src/vegetation/Cardify.cpp",
    "src/geometry/GeometryCooker.cpp", "src/geometry/CanonicalGeometry.cpp", "src/Hash.cpp",
    "src/GeometryCookRecipe.cpp", "src/OegPackCodec.cpp"
  ].map((file) => join(core, file));
  const args = [
    "-std=c++20", "-O2", "-DNOMINMAX", "-DZSTD_LEGACY_SUPPORT=0", "-DZSTD_DISABLE_ASM=1", "-fno-fast-math", "-ffp-contract=off",
    ...CLIPPER2_COMPAT_FLAGS,
    `-I${join(core, "include")}`, `-I${meshopt}`, `-I${zstd.include}`,
    `-I${join(core, "vendor/clipper2/include")}`, `-I${join(core, "vendor/earcut/include")}`,
    ...sources,
    ...readdirSync(meshopt).filter((f) => f.endsWith(".cpp")).map((f) => join(meshopt, f)),
    ...["clipper.engine.cpp", "clipper.offset.cpp", "clipper.rectclip.cpp"].map((f) => join(core, "vendor/clipper2/src", f)),
    ...zstd.files,
    "-o", exe
  ];
  const built = spawnSync(probe.compiler, args, { encoding: "utf8", windowsHide: true, timeout: 600_000 });
  assert.equal(built.status, 0, built.error?.message ?? (built.stdout + built.stderr).split("\n").filter((l) => /error/.test(l)).slice(0, 20).join("\n"));
  const run = spawnSync(exe, [], { encoding: "utf8", windowsHide: true, timeout: 300_000 });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout.trim());
  assert.equal(result.failures, 0);
  assert.equal(result.rejected, result.attempted);
  assert.ok(result.attempted >= 7);
  assert.ok(result.checks > 1000, `only ${result.checks} invariant checks`);
});
