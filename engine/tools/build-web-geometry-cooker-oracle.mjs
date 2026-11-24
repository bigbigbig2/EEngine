import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CLIPPER2_COMPAT_FLAGS } from "./native-compiler.mjs";

const toolsDir = dirname(fileURLToPath(import.meta.url));
const engineDir = dirname(toolsDir);
const webDir = join(toolsDir, "web-geometry-cooker");
const coreDir = join(toolsDir, "asset-core");
const defaultCompiler = "D:/Devtool/mingw64/bin/g++.exe";
const clangCompiler = "C:/Program Files/LLVM/bin/clang++.exe";
const compiler =
  process.env.CXX ??
  (existsSync(defaultCompiler) ? defaultCompiler : existsSync(clangCompiler) ? clangCompiler : "g++");
const output = process.env.EENGINE_WEB_COOK_ORACLE_OUTPUT
  ? resolve(process.env.EENGINE_WEB_COOK_ORACLE_OUTPUT)
  : join(webDir, "build", "eengine-web-geometry-cooker-oracle.exe");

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
const sources = [
  join(coreDir, "src", "Hash.cpp"),
  join(coreDir, "src", "GeometryCookRecipe.cpp"),
  join(coreDir, "src", "OegPackCodec.cpp"),
  join(coreDir, "src", "geometry", "CanonicalGeometry.cpp"),
  join(coreDir, "src", "geometry", "GeometryCooker.cpp"),
  join(coreDir, "src", "geometry", "MeshSdf.cpp"),
  join(coreDir, "src", "geometry", "MeshSdfMask.cpp"),
  join(coreDir, "src", "product", "DecodedGeometryProduct.cpp"),
  join(coreDir, "src", "vegetation", "Cardify.cpp"),
  ...["clipper.engine.cpp", "clipper.offset.cpp", "clipper.rectclip.cpp"].map((name) =>
    join(coreDir, "vendor", "clipper2", "src", name)
  ),
  join(webDir, "src", "WebGeometryCookerAbi.cpp"),
  join(webDir, "tests", "WebGeometryCookerAbiTest.cpp"),
  ...meshoptimizerSources
];
const args = [
  "-std=c++2a",
  "-O2",
  "-Wall",
  "-Wextra",
  "-Werror=return-type",
  "-fno-fast-math",
  "-ffp-contract=off",
  "-fexceptions",
  "-DNOMINMAX",
  // Same Clipper2 compatibility include as the native and Emscripten builds (native-compiler.mjs).
  ...CLIPPER2_COMPAT_FLAGS,
  `-I${join(coreDir, "include")}`,
  `-I${join(webDir, "include")}`,
  `-I${meshoptimizerDir}`,
  `-I${join(coreDir, "vendor", "clipper2", "include")}`,
  `-I${join(coreDir, "vendor", "earcut", "include")}`,
  ...sources,
  "-o",
  output
];

await run(compiler, args, engineDir);
await run(output, [], engineDir);

async function run(command, args, cwd) {
  await new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, stdio: "inherit", windowsHide: true });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolvePromise() : reject(new Error(`${command} exited ${code}`))
    );
  });
}
