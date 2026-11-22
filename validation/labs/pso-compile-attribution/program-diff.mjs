// PSO 冷编译归因 · 程序差异：判断 50 个材质 program 之间除材质图生成代码外还有多少不同。
// 用法：node validation/labs/pso-compile-attribution/program-diff.mjs <capture 目录>

import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { functionOwners } from "./analyze.mjs";

const directory = resolve(process.argv[2] ?? ".");
const root = resolve(import.meta.dirname, "../../..");
const capture = JSON.parse(await readFile(resolve(directory, "capture.json"), "utf8"));
const owners = await functionOwners(root);
const hash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 12);
const strip = (code) => code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

function functions(code) {
  const out = new Map();
  const definition = /\bfn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let depth = 0;
  let cursor = 0;
  for (let match = definition.exec(code); match !== null; match = definition.exec(code)) {
    for (; cursor < match.index; cursor++) {
      depth += code[cursor] === "{" ? 1 : code[cursor] === "}" ? -1 : 0;
    }
    if (depth !== 0) {
      continue;
    }
    let end = code.indexOf("{", match.index);
    let inner = 0;
    for (; end < code.length; end++) {
      if (code[end] === "{") {
        inner++;
      } else if (code[end] === "}" && --inner === 0) {
        break;
      }
    }
    out.set(match[1], code.slice(match.index, end + 1));
    definition.lastIndex = end + 1;
    cursor = end + 1;
  }
  return out;
}

const programs = [];
for (let index = 0; index < capture.sourceCount; index++) {
  const code = strip(await readFile(resolve(directory, "sources", `${String(index).padStart(3, "0")}.wgsl`), "utf8"));
  const fns = functions(code);
  const shared = [];
  const generated = [];
  for (const [name, text] of fns) {
    (owners.has(name) ? shared : generated).push(`${name}:${hash(text)}`);
  }
  let declarations = code;
  for (const text of fns.values()) {
    declarations = declarations.replace(text, "");
  }
  programs.push({
    index,
    framework: hash(shared.sort().join("|")),
    declarations: hash(declarations.replace(/\s+/g, " ")),
    generated: hash(generated.sort().join("|")),
    generatedNames: generated.map((entry) => entry.split(":")[0]).sort()
  });
}
const group = (key) => {
  const map = new Map();
  for (const program of programs) {
    map.set(program[key], [...(map.get(program[key]) ?? []), program.index]);
  }
  return [...map.values()].sort((a, b) => b.length - a.length);
};
const frameworkGroups = group("framework");
const declarationGroups = group("declarations");
const frameworkAndDeclarations = new Map();
for (const program of programs) {
  const key = `${program.framework}/${program.declarations}`;
  frameworkAndDeclarations.set(key, [...(frameworkAndDeclarations.get(key) ?? []), program.index]);
}
console.log(
  JSON.stringify(
    {
      programs: programs.length,
      distinctFrameworkFunctionSets: frameworkGroups.length,
      frameworkGroupSizes: frameworkGroups.map((members) => members.length),
      distinctDeclarationSets: declarationGroups.length,
      distinctFrameworkPlusDeclarations: frameworkAndDeclarations.size,
      distinctGeneratedSets: group("generated").length,
      generatedFunctionNames: [...new Set(programs.flatMap((program) => program.generatedNames))]
    },
    null,
    2
  )
);
