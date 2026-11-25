import { mkdir, readFile, readdir, writeFile, copyFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const web = join(root, "engine/tools/web-geometry-cooker");
const core = join(root, "engine/tools/asset-core");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sdk = process.env.EMSDK ?? join(root, ".local/toolchains/emsdk");
process.env.EMSDK_PYTHON ??= join(sdk, "python/3.13.3_64bit/python.exe");
process.env.EM_CONFIG ??= join(sdk, ".emscripten");
const inputs = {};
async function collect(directory) {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, item.name);
    if (item.isDirectory()) await collect(path);
    else if (/\.(cpp|h|hpp|json)$/.test(item.name)) {
      inputs[path.slice(root.length).replaceAll("\\", "/")] = hash(await readFile(path));
    }
  }
}
for (const path of [
  join(web, "src"),
  join(web, "include"),
  join(core, "include"),
  join(core, "src/geometry"),
  join(core, "src/product"),
  join(core, "src/vegetation"),
  // M2-1c-ii (ABI 13): the pinned Zstd encoder compiled into the WASM.
  join(core, "vendor/zstd"),
  join(core, "vendor/meshoptimizer"),
  // GI P2-1c mesh SDF: MASK triangles are cut by Cardify (Clipper2 + earcut).
  join(core, "vendor/clipper2"),
  join(core, "vendor/earcut")
])
  await collect(path);
for (const path of [
  join(core, "src/Hash.cpp"),
  join(core, "src/OegPackCodec.cpp"),
  join(core, "src/GeometryCookRecipe.cpp"),
  join(core, "src/ParallelFor.h"),
  // M2-1c-ii (ABI 13): the in-memory OEGPACK 7 builder core compiled into the WASM.
  join(core, "src/package/OegPackBuilderV7.cpp"),
  join(core, "src/package/OegPackBlocks.h"),
  join(web, "CMakeLists.txt"),
  join(core, "geometry-layout-v4.json"),
  join(core, "geometry-layout-v5.json"),
  fileURLToPath(import.meta.url)
]) {
  inputs[path.slice(root.length).replaceAll("\\", "/")] = hash(await readFile(path));
}
for (const [build, subdirectory, profile] of [
  ["build-wasm", "", "portable-single"],
  ["build-wasm-threads", "threads", "isolated-pthreads"]
]) {
  const buildDirectory = join(
    process.env.EENGINE_WEB_COOK_BUILD_ROOT ?? join(root, ".local/build/geometry-reconstruction"),
    build
  );
  const configured = spawnSync(
    "cmake",
    [
      "-S",
      web,
      "-B",
      buildDirectory,
      "-G",
      "Ninja",
      `-DCMAKE_TOOLCHAIN_FILE=${join(sdk, "upstream/emscripten/cmake/Modules/Platform/Emscripten.cmake")}`,
      "-DCMAKE_BUILD_TYPE=Release",
      `-DEENGINE_WEB_COOK_THREADS=${subdirectory === "threads" ? "ON" : "OFF"}`
    ],
    { stdio: "inherit", windowsHide: true }
  );
  if (configured.status !== 0) throw new Error(`${profile} configure failed`);
  const result = spawnSync("cmake", ["--build", buildDirectory, "-j4"], {
    stdio: "inherit",
    windowsHide: true
  });
  if (result.status !== 0) throw new Error(`${profile} build failed`);
  const cache = await readFile(join(buildDirectory, "CMakeCache.txt"), "utf8");
  const toolchain = cache.match(/^CMAKE_TOOLCHAIN_FILE:[^=]+=(.+)$/m)?.[1].trim();
  if (!toolchain) throw new Error("Cannot identify the actual Emscripten toolchain");
  const compiler = spawnSync(join(toolchain, "../../../../em++.exe"), ["--version"], {
    encoding: "utf8",
    windowsHide: true
  });
  if (compiler.status !== 0) throw new Error(compiler.error?.message ?? compiler.stderr);
  const out = join(root, "engine/src/assets/web-cook/wasm/vendor", subdirectory);
  await mkdir(out, { recursive: true });
  const hashes = {};
  for (const extension of ["mjs", "wasm"]) {
    const name = `eengine-web-geometry-cooker.${extension}`;
    await copyFile(join(buildDirectory, name), join(out, name));
    hashes[name] = hash(await readFile(join(out, name)));
  }
  await writeFile(
    join(out, "source.json"),
    JSON.stringify(
      {
        abiVersion: 14,
        geometryMajor: 5,
        profile,
        compiler: compiler.stdout.trim(),
        inputs,
        cmakeCacheSha256: hash(await readFile(join(buildDirectory, "CMakeCache.txt"))),
        hashes
      },
      null,
      2
    ) + "\n"
  );
  console.log(`${profile}: copied paired ABI14 JS/WASM with source/build hashes`);
}
