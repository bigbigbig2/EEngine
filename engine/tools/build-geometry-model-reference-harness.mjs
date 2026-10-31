import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { compilerProbe } from "./native-compiler.mjs";

const toolsDir = dirname(fileURLToPath(import.meta.url));
const repoDir = dirname(toolsDir);
const upstreamGeometrySource = process.env.UPSTREAM_GEOMETRY_SOURCE_DIR;
if (!upstreamGeometrySource?.trim()) {
  throw new Error("Set UPSTREAM_GEOMETRY_SOURCE_DIR to the pinned upstream checkout; see docs/porting/geometry.md");
}
const upstreamGeometryRoot = resolve(upstreamGeometrySource);
const sourcePath = join(upstreamGeometryRoot, "MiniEngine", "Model", "ModelConvert.cpp");
const driverPath = join(toolsDir, "geometry-reference", "geometry_model_reference_main.cpp");
const probe = compilerProbe();
if (!probe.usable) throw new Error(`原生构建缺少可用工具链：${probe.reason}`);
const compiler = probe.compiler;
const expectedHash = "8bdf016e0f36e70f0c1aa46d679ab0e1b4f57ea30e0748a6549675620cc8a059";

function extractFunction(source, signature) {
  const start = source.indexOf(signature);
  if (start < 0) throw new Error(`upstream geometry source function not found: ${signature}`);
  const brace = source.indexOf("{", start);
  if (brace < 0) throw new Error(`upstream geometry source function has no body: ${signature}`);
  let depth = 0;
  for (let index = brace; index < source.length; index++) {
    if (source[index] === "{") depth++;
    else if (source[index] === "}" && --depth === 0) return source.slice(start, index + 1);
  }
  throw new Error(`upstream geometry source function body is unbalanced: ${signature}`);
}

function run(command, args, cwd, capture = false) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, windowsHide: true, stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit" });
    let stdout = "", stderr = "";
    child.stdout?.on("data", chunk => { stdout += chunk; }); child.stderr?.on("data", chunk => { stderr += chunk; });
    child.once("error", reject); child.once("exit", code => code === 0 ? resolvePromise({ stdout, stderr }) : reject(new Error(`${command} exited ${code}\n${stderr}`)));
  });
}

const sourceBytes = await readFile(sourcePath);
const actualHash = createHash("sha256").update(sourceBytes).digest("hex");
if (actualHash !== expectedHash) throw new Error(`upstream ModelConvert.cpp hash mismatch: ${actualHash}`);
const sourceText = sourceBytes.toString("utf8");
// Match original upstream tokens exactly; only the local platform glue changes.
const functionTexts = {
  MODEL_CONVERT_PARALLEL_COMPILE_MESHES: extractFunction(sourceText, "static void ParallelCompileMeshes(")
    .replaceAll("wchar_t tempPath[MAX_PATH];", "wchar_t tempPath[8] = L\"/tmp/\";")
    .replaceAll("GetTempPathW(MAX_PATH, tempPath);", "(void)tempPath;")
    .replaceAll("wchar_t tempFileName[MAX_PATH];", "wchar_t tempFileName[256];")
    .replaceAll("swprintf_s(tempFileName, L\"%sNYX_TASK_%d.tmp\", tempPath, taskIndex);", "std::swprintf(tempFileName, 256, L\"/tmp/eengine-model-task-%d.tmp\", taskIndex);")
    .replaceAll("std::ofstream localTempFile(result.tempFilePath,", "std::ofstream localTempFile(std::string(result.tempFilePath.begin(), result.tempFilePath.end()),")
    .replaceAll("buildArgs.IBData = draw->IB->data();", "buildArgs.IBData = reinterpret_cast<unsigned char*>(draw->IB->data());"),
  MODEL_CONVERT_WALK_GRAPH: extractFunction(sourceText, "static uint32_t WalkGraph("),
  MODEL_CONVERT_BUILD_MODEL: extractFunction(sourceText, "bool Renderer::BuildModel(")
};
const template = await readFile(driverPath, "utf8");
const generated = Object.entries(functionTexts).reduce((text, [marker, functionText]) => text.replace(marker, functionText), template);
const work = await mkdtemp(join(tmpdir(), "eengine-geometry-model-reference-"));
try {
  const source = join(work, "geometry_model_reference.cpp");
  const executable = join(work, process.platform === "win32" ? "geometry-model-reference.exe" : "geometry-model-reference");
  await writeFile(source, generated);
  const standard = process.platform === "win32" && compiler.toLowerCase().includes("mingw") ? "c++2a" : "c++20";
  await run(compiler, [`-std=${standard}`, "-O2", "-fno-fast-math", "-ffp-contract=off", source, "-o", executable], repoDir);
  const result = await run(executable, [], repoDir, true);
  process.stdout.write(result.stdout);
} finally {
  await rm(work, { recursive: true, force: true });
}
