import { mkdir, writeFile, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { geometryZstdSources } from "../../tools/build-geometry-zstd.mjs";
import { compilerProbe } from "../../tools/native-compiler.mjs";

const output = resolve(".local/p2-research");
await mkdir(output, { recursive: true });
const revision = "20352f04a5bce46938ca63871c1389b0fac921fa";
const url = `https://raw.githubusercontent.com/nvpro-samples/vk_lod_clusters/${revision}/`;
const response = await fetch(url + "src/scene_cluster_compression.cpp");
if (!response.ok) throw new Error("Pinned NVIDIA source unavailable");
const bytes = new Uint8Array(await response.arrayBuffer()),
  source = new TextDecoder().decode(bytes);
if (
  createHash("sha256").update(bytes).digest("hex") !==
  "4f3dae6f9537ec82b1ef269ed038603e782789f6273ea3b6b1603dda82f46c6c"
)
  throw new Error("Pinned NVIDIA source identity changed");
const start = source.indexOf("namespace compression {"),
  marker = "}  // namespace compression";
const end = source.indexOf(marker, start);
if (start < 0 || end < 0) throw new Error("Pinned source kernel extent changed");
await writeFile(
  join(output, "nv-arithmetic.h"),
  source.slice(0, source.indexOf("#include")) +
    "#include <cassert>\n#include <limits>\n#include <bit>\n#include <algorithm>\n#include <cstdint>\n" +
    source.slice(start, end + marker.length)
);
const license = await fetch(url + "LICENSE");
if (!license.ok) throw new Error("Pinned NVIDIA license unavailable");
await writeFile(join(output, "nv-LICENSE"), new Uint8Array(await license.arrayBuffer()));
const mesh = resolve("engine/tools/asset-core/vendor/meshoptimizer");
const manifest = JSON.parse(await readFile(join(mesh, "source.json")));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
for (const [name, expected] of Object.entries(manifest.files))
  if (hash(await readFile(join(mesh, name))) !== expected) throw new Error("Meshoptimizer source changed");
const zstd = await geometryZstdSources();
const common = [
  "-std=c++20",
  "-O2",
  "-DNDEBUG",
  "-fno-fast-math",
  "-fno-strict-aliasing",
  `-I${output}`,
  `-I${mesh}`
];
const native = [
  ...common,
  "-DZSTD_DISABLE_ASM=1",
  "-DZSTD_LEGACY_SUPPORT=0",
  "-Iengine/tools/asset-core/include",
  `-I${zstd.include}`,
  "engine/tests/helpers/geometry-transport-candidates.cpp",
  join(mesh, "vertexcodec.cpp"),
  ...zstd.files,
  "-o",
  join(output, "geometry-candidates.exe")
];
function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true });
  if (result.status) throw new Error(result.stdout + result.stderr);
}
run(compilerProbe().compiler, native);
const sdk = resolve(process.env.EMSDK ?? ".local/toolchains/emsdk");
process.env.EMSDK_PYTHON ??= join(sdk, "python/3.13.3_64bit/python.exe");
process.env.EM_CONFIG ??= join(sdk, ".emscripten");
const wasm = [
  ...common,
  "engine/tests/helpers/geometry-candidate-decoder.cpp",
  join(mesh, "vertexcodec.cpp"),
  "-o",
  join(output, "geometry_candidate.mjs"),
  "-sMODULARIZE=1",
  "-sEXPORT_ES6=1",
  "-sENVIRONMENT=node",
  "-sALLOW_MEMORY_GROWTH=0",
  "-sINITIAL_MEMORY=4194304",
  "-sSTACK_SIZE=1048576",
  "-sEXPORTED_FUNCTIONS=['_malloc','_free','_candidate_mesh_decode','_candidate_nv_decode']",
  "-sEXPORTED_RUNTIME_METHODS=['HEAPU8']"
];
run(join(sdk, "upstream/emscripten/em++.exe"), wasm);
await writeFile(
  join(output, "geometry-build.json"),
  JSON.stringify(
    {
      revision,
      url,
      sourceHash: hash(bytes),
      meshoptimizer: manifest.revision,
      licenses: ["Apache-2.0", "MIT"],
      native,
      wasm,
      wasmBytes: (await readFile(join(output, "geometry_candidate.wasm"))).length,
      heapBytes: 4194304
    },
    null,
    2
  )
);
console.log("Native and WASM candidate kernels built");
