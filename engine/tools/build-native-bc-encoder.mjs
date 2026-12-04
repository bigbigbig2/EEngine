import { NATIVE_BC_ENCODER_PATH } from "./native-tool-paths.mjs";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { geometryZstdSources } from "./build-geometry-zstd.mjs";
import { compilerProbe } from "./native-compiler.mjs";

const toolsDir = dirname(fileURLToPath(import.meta.url));
const engineDir = dirname(toolsDir);
const repoRoot = dirname(engineDir);
const coreDir = join(toolsDir, "asset-core");
const bc7encRoot = join(repoRoot, ".local", "sources", "bc7enc_rdo");
const output = NATIVE_BC_ENCODER_PATH;

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

const requiredBc7encHashes = new Map([
  ["bc7e.ispc", "604b5649c5cc80d1f0f0690a645ad80d722226d67601b3ac1b02fc7c2e30508d"],
  ["bc7decomp.cpp", "c63d5256cf4bec79565a75f54f87fcfd08f81578e78a31aec790b696f6eda4f2"],
  ["bc7decomp.h", "b87ad29d4c518d02fdeb9389847573a23e272ca38e2f160aa811b52e76305608"],
  ["ert.cpp", "a0048b57e35706fa0f7caefdf3fb5a91c7986fa3eab8b5fab35ed3dc9a8352ba"],
  ["ert.h", "ef04e8ee3672eda57993d3c30c7a257e08f18055902afcd5c596613ed37203d4"],
  ["rgbcx.cpp", "6f4d4664daa957a9d49f9fe881eab4a04c3d7c58a381280da0ecea1cf354c51c"],
  ["rgbcx.h", "bd51b3d07a2a6e158cf9761ac3bd76b9f761c0f770c317e15ed7609e74e092fa"],
  ["rgbcx_table4.h", "1a8602559d9eb3138f053af48c4a55a54789f6fd9e999cad456129160de25c83"],
  ["rgbcx_table4_small.h", "132a4f0079c241a912d8594e3b374ea49d5eb2a2dabf17f98d0b982d0d694da3"],
  ["utils.h", "2bdfc9ec0163e5fe0c9f0020f544211bc420f1c22cedf453c2ed5c4582290880"],
  ["dds_defs.h", "7d46c83686d208471105f65883e7f09862e773d076778b64876f4d7396658d8c"]
]);

const probe = compilerProbe();
if (!probe.usable) {
  throw new Error(`Native BC encoder build requires C++ compiler: ${probe.reason}`);
}
const compiler = probe.compiler;
const target = spawnSync(compiler, ["-dumpmachine"], { encoding: "utf8", windowsHide: true });
if (target.status !== 0) {
  throw new Error("Cannot identify native compiler target");
}
const msvcTarget = /windows-msvc/u.test(target.stdout);

const ispcExe = join(bc7encRoot, process.platform === "win32" ? "ispc.exe" : "ispc");
if (!existsSync(ispcExe)) {
  throw new Error(`Missing ISPC compiler at ${ispcExe}`);
}

for (const [relative, expected] of requiredBc7encHashes) {
  const actual = hash(await readFile(join(bc7encRoot, relative)));
  if (actual !== expected) {
    throw new Error(`bc7enc_rdo source identity mismatch for ${relative}: ${actual}`);
  }
}

const zstd = await geometryZstdSources(true);
await mkdir(dirname(output), { recursive: true });
const scratch = await mkdtemp(join(tmpdir(), "eengine-bc-encoder-"));
try {
  const stagedIspcExe = join(scratch, process.platform === "win32" ? "ispc.exe" : "ispc");
  await copyFile(ispcExe, stagedIspcExe);
  await copyFile(join(bc7encRoot, "bc7e.ispc"), join(scratch, "bc7e.ispc"));
  const ispcBaseObj = join(scratch, "bc7e.o");
  const ispcHeader = join(scratch, "bc7e_ispc.h");
  const ispcArgs = [
    "-O2",
    "bc7e.ispc",
    "-o",
    "bc7e.o",
    "-h",
    "bc7e_ispc.h",
    "--target=sse2,sse4,avx,avx2",
    "--opt=fast-math",
    "--opt=disable-assertions"
  ];
  const ispcResult = spawnSync(stagedIspcExe, ispcArgs, { cwd: scratch, encoding: "utf8", windowsHide: true });
  if (ispcResult.status !== 0) {
    throw new Error(`ISPC compile failed (status=${ispcResult.status}): ${ispcResult.stderr || ispcResult.stdout}`);
  }
  const ispcObjects = ["bc7e.o", "bc7e_sse2.o", "bc7e_sse4.o", "bc7e_avx.o", "bc7e_avx2.o"].map((name) =>
    join(scratch, name)
  );
  const compatHeader = join(scratch, "gcc8_sse2_compat.h");
  await writeFile(
    compatHeader,
    [
      "#if defined(__GNUC__) && !defined(__clang__) && (__GNUC__ < 9)",
      "#include <emmintrin.h>",
      "static inline __m128i _mm_loadu_si64(const void* ptr) {",
      "  return _mm_loadl_epi64(reinterpret_cast<const __m128i*>(ptr));",
      "}",
      "#endif",
      ""
    ].join("\n")
  );
  for (const obj of ispcObjects) {
    if (!existsSync(obj)) {
      throw new Error(`ISPC did not emit expected object ${obj}: ${ispcResult.stderr || ispcResult.stdout}`);
    }
  }
  const cppSources = [
    join(toolsDir, "texture-codec", "BcPageEncoder.cpp"),
    join(coreDir, "src", "Hash.cpp"),
    join(bc7encRoot, "bc7decomp.cpp"),
    join(bc7encRoot, "ert.cpp"),
    join(bc7encRoot, "rgbcx.cpp")
  ];
  const compilerArgs = [
    ...(process.platform === "win32" && !msvcTarget ? ["-static"] : []),
    "-std=c++2a",
    "-O2",
    "-Wall",
    "-Wextra",
    "-Werror=return-type",
    "-fno-fast-math",
    "-ffp-contract=off",
    "-fno-strict-aliasing",
    "-pthread",
    "-DNOMINMAX",
    "-DZSTD_LEGACY_SUPPORT=0",
    "-DZSTD_DISABLE_ASM=1",
    `-I${scratch}`,
    `-I${join(coreDir, "include")}`,
    `-I${bc7encRoot}`,
    `-I${zstd.include}`,
    ...(msvcTarget ? [] : ["-include", compatHeader]),
    ...cppSources,
    ...ispcObjects,
    ...zstd.files,
    ...(process.platform === "win32"
      ? msvcTarget
        ? ["-Xlinker", "/defaultlib:shell32.lib"]
        : ["-Wl,-u,___chkstk_ms,--defsym=__chkstk=___chkstk_ms", "-lshell32"]
      : []),
    "-o",
    output
  ];
  await new Promise((resolvePromise, reject) => {
    const child = spawn(compiler, compilerArgs, { cwd: engineDir, stdio: "inherit", windowsHide: true });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolvePromise() : reject(new Error(`native bc encoder build exited ${code}`))
    );
  });
  const inputs = {};
  for (const path of [
    ...cppSources,
    join(coreDir, "include", "eengine_asset", "Hash.h"),
    join(coreDir, "include", "eengine_asset", "GeometryZstd.h"),
    fileURLToPath(import.meta.url),
    join(bc7encRoot, "bc7e.ispc"),
    join(bc7encRoot, "bc7decomp.h"),
    join(bc7encRoot, "ert.h"),
    join(bc7encRoot, "rgbcx.h"),
    join(bc7encRoot, "rgbcx_table4.h"),
    join(bc7encRoot, "rgbcx_table4_small.h"),
    join(bc7encRoot, "utils.h"),
    join(bc7encRoot, "dds_defs.h")
  ]) {
    inputs[path.replaceAll("\\", "/").replace(repoRoot.replaceAll("\\", "/"), ".")] = hash(
      await readFile(path)
    );
  }
  const binarySha256 = hash(await readFile(output));
  await writeFile(
    output + ".json",
    JSON.stringify(
      {
        profile: "BC7E ISPC + rgbcx HQ + ert RDO + Zstd 1.5.7 (9/15/19, windowLog<=19, checksum)",
        bc7encRdoRevision: "b9438627eef73a1157e84201b6fa6eb2ffd6d9f0",
        zstdRevision: zstd.revision,
        compiler: spawnSync(compiler, ["--version"], { encoding: "utf8", windowsHide: true }).stdout.trim(),
        ispc: spawnSync(stagedIspcExe, ["--version"], { encoding: "utf8", windowsHide: true }).stdout.trim(),
        binarySha256,
        inputs
      },
      null,
      2
    ) + "\n"
  );
  console.log(JSON.stringify({ output, binarySha256 }));
} finally {
  await rm(scratch, { recursive: true, force: true });
}
