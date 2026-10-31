import { readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { canonicalJson, requireValidRegistry } from "../src/shared/registry.mjs";

const validationRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function readManifests(root, directory) {
  const files = [];
  async function visit(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = resolve(path, entry.name);
      if (entry.isDirectory()) await visit(child);
      else if (/\.ya?ml$/u.test(entry.name)) files.push(child);
    }
  }
  await visit(resolve(root, directory));
  return Promise.all(
    files.sort().map(async (file) => {
      const document = parseDocument(await readFile(file, "utf8"), { uniqueKeys: true });
      const problems = [...document.errors, ...document.warnings];
      if (problems.length) throw new Error(`${file}: ${problems.map((item) => item.message).join("; ")}`);
      const value = document.toJS({ maxAliasCount: 100 });
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`${file}: expected a mapping`);
      }
      return { file: relative(root, file).replaceAll("\\", "/"), value };
    }),
  );
}

export async function generateRegistry(root = validationRoot) {
  const [cases, labs, profiles, workloads] = await Promise.all(
    ["cases", "labs", "profiles", "workloads"].map((directory) => readManifests(root, directory)),
  );
  const keyed = (entries) => {
    const result = {};
    for (const {
      file,
      value: { schemaVersion, ...value },
    } of entries) {
      if (Object.hasOwn(result, value.id)) throw new Error(`${file}: duplicate id ${value.id}`);
      result[value.id] = value;
    }
    return result;
  };
  const entries = [];
  for (const [manifests, lab] of [
    [cases, false],
    [labs, true],
  ]) {
    for (const {
      file,
      value: { schemaVersion, ...value },
    } of manifests) {
      if (!file.endsWith("/case.yaml")) continue;
      const route = typeof value.route === "string" ? value.route.split("?", 1)[0].replace(/^\//u, "") : "";
      const page = resolve(root, route);
      if (!route || !page.startsWith(resolve(root) + sep) || route.split("/").includes("..")) {
        throw new Error(`${file}: invalid case route`);
      }
      await readFile(page);
      if (value.lab !== undefined && value.lab !== lab) throw new Error(`${file}: lab directory mismatch`);
      entries.push({ ...value, lab, automatic: value.automatic ?? !lab });
    }
  }
  return requireValidRegistry({
    schemaVersion: 1,
    hostProtocolVersion: 1,
    profiles: keyed(profiles),
    workloads: keyed(workloads),
    cases: entries,
    generatedFrom: { source: "validation case, lab, profile and workload YAML", generatorVersion: 2 },
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !["--check", "--write"].includes(args[0])) {
    throw new Error("Usage: node validation/tools/generate-registry.mjs --check|--write");
  }
  const expected = canonicalJson(await generateRegistry()) + "\n";
  const output = resolve(validationRoot, "registry.generated.json");
  if (args[0] === "--write") await writeFile(output, expected);
  else if ((await readFile(output, "utf8")) !== expected) {
    throw new Error("Registry is stale; run npm run generate:registry in validation");
  }
  console.log(`Registry ${args[0] === "--write" ? "generated" : "checked"}.`);
}
