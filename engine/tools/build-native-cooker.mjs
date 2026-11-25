import { geometryZstdSources } from "./build-geometry-zstd.mjs";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compilerProbe, NATIVE_COOKER_PATH } from "./native-compiler.mjs";

const toolsDir = dirname(fileURLToPath(import.meta.url));
const engineDir = dirname(toolsDir);
const coreDir = join(toolsDir, "asset-core");
const upstreamGeometrySource = process.env.UPSTREAM_GEOMETRY_SOURCE_DIR;
if (!upstreamGeometrySource?.trim()) {
  throw new Error(
    "Set UPSTREAM_GEOMETRY_SOURCE_DIR to the pinned upstream checkout; see docs/porting/geometry.md"
  );
}
const upstreamGeometryRoot = resolve(upstreamGeometrySource);
const probe = compilerProbe();
if (!probe.usable) throw new Error(`原生构建缺少可用工具链：${probe.reason}`);
const compiler = probe.compiler;
const target = spawnSync(compiler, ["-dumpmachine"], {
  encoding: "utf8",
  windowsHide: true
});
if (target.status !== 0) throw new Error("Cannot identify the native compiler target");
const msvcTarget = /windows-msvc/u.test(target.stdout);
const output = NATIVE_COOKER_PATH;

const requiredHashes = new Map([
  ["MiniEngine/ThirdParty/cgltf/cgltf.h", "123d322d3eff8db5dc34a690131037a89972dff91793050caa48353a5911b4d7"]
]);

for (const [relative, expected] of requiredHashes) {
  const bytes = await readFile(join(upstreamGeometryRoot, relative));
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected)
    throw new Error(`upstream geometry source identity mismatch for ${relative}: ${actual}`);
}

await mkdir(dirname(output), { recursive: true });
const meshoptimizerManifest = JSON.parse(
  await readFile(join(coreDir, "vendor", "meshoptimizer", "source.json"), "utf8")
);
for (const [name, expected] of Object.entries(meshoptimizerManifest.files)) {
  const actual = createHash("sha256")
    .update(await readFile(join(coreDir, "vendor", "meshoptimizer", name)))
    .digest("hex");
  if (actual !== expected) throw new Error("meshoptimizer source identity mismatch: " + name);
}
const meshoptimizerDir = join(coreDir, "vendor", "meshoptimizer");
const meshoptimizerSources = (await readdir(meshoptimizerDir))
  .filter((name) => name.endsWith(".cpp"))
  .sort()
  .map((name) => join(meshoptimizerDir, name));
// Card geometrization (vegetation M1-3): Clipper2 polygon booleans and earcut triangulation.
const pinnedVendor = async (name) => {
  const dir = join(coreDir, "vendor", name);
  const manifest = JSON.parse(await readFile(join(dir, "source.json"), "utf8"));
  for (const [file, expected] of Object.entries(manifest.files)) {
    const actual = createHash("sha256").update(await readFile(join(dir, file))).digest("hex");
    if (actual !== expected) throw new Error(`${name} source identity mismatch: ${file}`);
  }
  return { dir, files: Object.keys(manifest.files) };
};
const clipper = await pinnedVendor("clipper2");
const earcut = await pinnedVendor("earcut");
const clipperSources = clipper.files.filter((file) => file.endsWith(".cpp")).map((file) => join(clipper.dir, file));
const zstd = await geometryZstdSources();
const sources = [
  join(coreDir, "src", "Hash.cpp"),
  join(coreDir, "src", "GeometryCookRecipe.cpp"),
  join(coreDir, "src", "OegPackCodec.cpp"),
  join(coreDir, "src", "import", "GltfImporter.cpp"),
  join(coreDir, "src", "geometry", "CanonicalGeometry.cpp"),
  join(coreDir, "src", "geometry", "CookedGeometryDomain.cpp"),
  join(coreDir, "src", "geometry", "GeometryCooker.cpp"),
  join(coreDir, "src", "geometry", "MeshSdf.cpp"),
  join(coreDir, "src", "geometry", "MeshSdfMask.cpp"),
  join(coreDir, "src", "product", "DecodedGeometryProduct.cpp"),
  join(coreDir, "src", "package", "OegPackWriter.cpp"),
  join(coreDir, "src", "package", "OegPackBuilderV7.cpp"),
  join(coreDir, "src", "package", "OegPackWriterV7.cpp"),
  join(coreDir, "src", "vegetation", "Cardify.cpp"),
  join(coreDir, "src", "vegetation", "AssemblyDag.cpp"),
  join(coreDir, "src", "geometry", "PositionQuantization.cpp"),
  join(coreDir, "cli", "main.cpp"),
  ...meshoptimizerSources,
  ...clipperSources,
  ...zstd.files
];
const args = [
  ...(process.platform === "win32" && !msvcTarget ? ["-static"] : []),
  "-std=c++2a",
  "-O2",
  "-Wall",
  "-Wextra",
  "-Werror=return-type",
  "-fno-fast-math",
  "-ffp-contract=off",
  "-pthread",
  "-DNOMINMAX",
  "-DZSTD_LEGACY_SUPPORT=0",
  "-DZSTD_DISABLE_ASM=1",
  // Pinned clipper2 uses std::back_inserter without <iterator>; libstdc++ includes it
  // transitively, libc++ (llvm-mingw) does not. Force-include instead of editing the
  // hash-pinned vendor header.
  "-include", "iterator",
  `-I${join(coreDir, "include")}`,
  `-I${meshoptimizerDir}`,
  `-I${join(clipper.dir, "include")}`,
  `-I${join(earcut.dir, "include")}`,
  `-I${zstd.include}`,
  `-I${join(upstreamGeometryRoot, "MiniEngine", "ThirdParty", "cgltf")}`,
  ...sources,
  ...(msvcTarget
    ? ["-Xlinker", "/defaultlib:psapi.lib", "-Xlinker", "/defaultlib:shell32.lib"]
    : process.platform === "win32"
      ? ["-lpsapi", "-lshell32"]
      : []),
  "-o",
  output
];

await new Promise((resolvePromise, reject) => {
  const child = spawn(compiler, args, { cwd: engineDir, stdio: "inherit", windowsHide: true });
  child.once("error", reject);
  child.once("exit", (code) =>
    code === 0 ? resolvePromise() : reject(new Error(`native cooker build exited ${code}`))
  );
});
const inputs = {};
for (const path of [
  ...sources,
  ...(await readdir(join(coreDir, "include/eengine_asset"))).map((name) =>
    join(coreDir, "include/eengine_asset", name)
  ),
  fileURLToPath(import.meta.url),
  join(meshoptimizerDir, "clusterlod.h"),
  join(meshoptimizerDir, "source.json"),
  ...clipper.files.filter((file) => !file.endsWith(".cpp")).map((file) => join(clipper.dir, file)),
  join(clipper.dir, "source.json"),
  ...earcut.files.map((file) => join(earcut.dir, file)),
  join(earcut.dir, "source.json"),
  join(coreDir, "geometry-layout-v5.json"),
  join(coreDir, "src/geometry/GeometryCoverageError.h"),
  join(coreDir, "src/ParallelFor.h"),
  join(coreDir, "geometry-layout-v4.json")
]) {
  inputs[path.replaceAll("\\", "/").replace(resolve(coreDir).replaceAll("\\", "/"), "asset-core")] =
    createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
}
await writeFile(
  join(dirname(output), "source.json"),
  JSON.stringify(
    {
      profile: "OEGPACK6 G5 Query5 WebABI12 + clod-coverage-error-v7|clod-max-error-v1 Meshlet/Zstd9 Exact transport",
      compiler: spawnSync(compiler, ["--version"], { encoding: "utf8", windowsHide: true }).stdout.trim(),
      args,
      inputs,
      zstdRevision: zstd.revision,
      binarySha256: createHash("sha256")
        .update(await readFile(output))
        .digest("hex")
    },
    null,
    2
  ) + "\n"
);
console.log(output);
