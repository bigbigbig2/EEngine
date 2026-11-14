import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve, dirname, relative } from "node:path";
import ts from "../../node_modules/typescript/lib/typescript.js";

const file = "engine/src/shaders/native_surface.ts";
const source = execFileSync("git", ["show", `af6d2925:${file}`], {
  encoding: "utf8",
  maxBuffer: 8 * 1024 * 1024
});
const output = ts
  .transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 }
  })
  .outputText.replaceAll(
    /from "([.][^\"]+)"/g,
    (_match, path) =>
      `from "/engine/.test-dist/${relative(resolve("engine/src"), resolve(dirname(file), path)).replaceAll("\\", "/")}"`
  );
const directory = ".local/surface-p0102-2026-11-14";
await mkdir(directory, { recursive: true });
await writeFile(`${directory}/before_native_surface.mjs`, output);
console.log("Prepared af6d2925 test-only Native Surface counterfactual; production never imports it.");
