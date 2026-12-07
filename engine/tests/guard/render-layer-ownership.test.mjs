import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const sourceRoot = path.join(root, "src");
const read = (...parts) => readFileSync(path.join(sourceRoot, ...parts), "utf8");

function typescriptFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    return entry.isDirectory()
      ? typescriptFiles(absolute)
      : entry.isFile() && entry.name.endsWith(".ts")
        ? [absolute]
        : [];
  });
}

test("GPU data ownership does not depend on render passes or camera state", () => {
  for (const absolute of typescriptFiles(path.join(sourceRoot, "gpu"))) {
    assert.doesNotMatch(
      readFileSync(absolute, "utf8"),
      /(?:\.\.\/render\/(?:passes\/|ViewContext|GPUCameraState))/u,
      path.relative(root, absolute)
    );
  }
});

test("one production Renderer delegates topology to Frame Program and owns submission", () => {
  const entry = read("render", "Renderer.ts");
  const core = read("render", "pipeline", "RendererCore.ts");
  const lowering = read("render", "program", "FrameProgramLowering.ts");
  assert.match(entry, /RendererCore\.js/u);
  assert.doesNotMatch(entry, /extends/u);
  assert.match(core, /lowerFrameProgram\(\s*program,\s*graphBindings/u);
  assert.match(core, /encodeCompiledGraph\(/u);
  assert.match(core, /_frameCoordinator\.submitFrame\(/u);
  assert.match(read("render", "ViewRenderState.ts"), /new NativeSurface\(/u);
  assert.doesNotMatch(core, /new NativeSurface\(/u);
  assert.doesNotMatch(core, /SurfaceWorkRuntime|executionMode|useV4/u);
  assert.match(lowering, /addCurrentHzbLateRecheckToGraph/u);
  assert.match(lowering, /owners\.present\.addToGraph\(/u);
  assert.doesNotMatch(core, /compileVisibilityGraph|compileEmptyGraph|new FrameGraph\(/u);
  assert.doesNotMatch(core, /SparseShadingPublicationCoordinator|OptionalFrameFeatures|\.traverse\(/u);
});

test("frame lowering connects the reconstruction and presentation owners", () => {
  const lowering = read("render", "program", "FrameProgramLowering.ts");
  assert.match(lowering, /initial\.nativeTaa\.addToGraph/u);
  assert.match(lowering, /owners\.present\.addToGraph/u);
});
