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
  throw new Error("Set UPSTREAM_GEOMETRY_SOURCE_DIR to the pinned upstream checkout; see docs/porting/geometry.md");
}
const upstreamGeometryRoot = resolve(upstreamGeometrySource);
const probe = compilerProbe();
if (!probe.usable) throw new Error(`原生构建缺少可用工具链：${probe.reason}`);
const compiler = probe.compiler;
const output = NATIVE_COOKER_PATH;

const requiredHashes = new Map([
  ["MiniEngine/Model/MeshletBuilder.cpp", "b749346382b0f9a1574f0c0566a2860bff2acfbc6521df6f153a42653c81e84a"],
  ["MiniEngine/Model/ModelConvert.cpp", "8bdf016e0f36e70f0c1aa46d679ab0e1b4f57ea30e0748a6549675620cc8a059"],
  ["MiniEngine/Model/MeshletStructs.h", "1edfaa25d2e12067b98d93599142b110e2509be96471fa09a00b029484ef9b23"],
  ["MiniEngine/Model/GeometryStreaming.cpp", "acb3aa4786eb6367e92b99e9e295c83e0aade516d59578f23ff38496f838a072"],
  ["MiniEngine/Model/GeometryStreaming.h", "4bee73ffc0c29ad7670bb7c5ac1567a281b3f33271adfc534d834dc88897c264"],
  ["MiniEngine/Model/Shaders/DAGCull.slang", "6534dd8794248d693acd07488653a625df3b4fac11117f96537a43857dcfee7e"],
  ["MiniEngine/Model/Shaders/VBufferMesh.slang", "9f374a2437d5ab939ae4d98289c150097bdab17305191ff97abf3fd1d13c621d"],
  ["MiniEngine/ThirdParty/meshoptimizer/simplifier.cpp", "131b2092e1acd5546d46fba5463c2a8027089565826ce75790c3e5bc45acf8b2"],
  ["MiniEngine/ThirdParty/meshoptimizer/meshoptimizer.h", "a05dfed026d1dbeea6b38751ff22397e48a6706a4138e92a160ad57e33f7c0fd"],
  ["MiniEngine/ThirdParty/cgltf/cgltf.h", "123d322d3eff8db5dc34a690131037a89972dff91793050caa48353a5911b4d7"],
]);

for (const [relative, expected] of requiredHashes) {
  const bytes = await readFile(join(upstreamGeometryRoot, relative));
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected) throw new Error(`upstream geometry source identity mismatch for ${relative}: ${actual}`);
}

await mkdir(dirname(output), { recursive: true });
const meshoptimizerManifest = JSON.parse(await readFile(join(coreDir, "vendor", "meshoptimizer", "source.json"), "utf8"));
for (const [name, expected] of Object.entries(meshoptimizerManifest.files)) {
  const actual = createHash("sha256").update(await readFile(join(coreDir, "vendor", "meshoptimizer", name))).digest("hex");
  if (actual !== expected) throw new Error("meshoptimizer source identity mismatch: " + name);
}
const meshoptimizerDir = join(coreDir, "vendor", "meshoptimizer");
const meshoptimizerSources = (await readdir(meshoptimizerDir))
  .filter((name) => name.endsWith(".cpp"))
  .sort()
  .map((name) => join(meshoptimizerDir, name));
const zstd = await geometryZstdSources();
const sources = [
  join(coreDir, "src", "Hash.cpp"),
  join(coreDir, "src", "GeometryCookRecipe.cpp"),
  join(coreDir, "src", "OegPackCodec.cpp"),
  join(coreDir, "src", "import", "GltfImporter.cpp"),
  join(coreDir, "src", "geometry", "CanonicalGeometry.cpp"),
  join(coreDir, "src", "geometry", "CookedGeometryDomain.cpp"),
  join(coreDir, "src", "geometry", "GeometryCooker.cpp"),
  join(coreDir, "src", "product", "DecodedGeometryProduct.cpp"),
  join(coreDir, "src", "package", "OegPackWriter.cpp"),
  join(coreDir, "cli", "main.cpp"),
  ...meshoptimizerSources,
  ...zstd.files,
];
const args = [
  ...(process.platform === "win32" ? ["-static"] : []),
  "-std=c++2a", "-O2", "-Wall", "-Wextra", "-Werror=return-type", "-fno-fast-math", "-ffp-contract=off", "-pthread", "-DNOMINMAX", "-DZSTD_LEGACY_SUPPORT=0", "-DZSTD_DISABLE_ASM=1",
  `-I${join(coreDir, "include")}`,
  `-I${meshoptimizerDir}`,
  `-I${zstd.include}`,
  `-I${join(upstreamGeometryRoot, "MiniEngine", "ThirdParty", "cgltf")}`,
  ...sources,
  "-lpsapi",
  "-o", output,
];

await new Promise((resolvePromise, reject) => {
  const child = spawn(compiler, args, { cwd: engineDir, stdio: "inherit", windowsHide: true });
  child.once("error", reject);
  child.once("exit", (code) => code === 0 ? resolvePromise() : reject(new Error(`native cooker build exited ${code}`)));
});
const inputs = {};
for (const path of [...sources, ...((await readdir(join(coreDir, "include/eengine_asset")))
  .map((name) => join(coreDir, "include/eengine_asset", name))),
  fileURLToPath(import.meta.url), join(coreDir, "geometry-layout-v4.json")]) {
  inputs[path.replaceAll("\\", "/").replace(resolve(coreDir).replaceAll("\\", "/"), "asset-core")] =
    createHash("sha256").update(await readFile(path)).digest("hex");
}
await writeFile(join(dirname(output), "source.json"), JSON.stringify({
  profile: "OEGPACK5 Query4 SoA4 WebABI8 Zstd1.5.7 + meshoptimizer vertex-v1/stride4 Exact transport",
  compiler: spawnSync(compiler, ["--version"], { encoding: "utf8", windowsHide: true }).stdout.trim(),
  args, inputs, zstdRevision: zstd.revision,
  binarySha256: createHash("sha256").update(await readFile(output)).digest("hex"),
}, null, 2) + "\n");
console.log(output);
