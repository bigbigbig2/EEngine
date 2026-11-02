import { readdir, readFile, writeFile, mkdir, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const siteRoot = fileURLToPath(new URL("../", import.meta.url));

export async function discoverExamples(examplesRoot) {
  const examples = [],
    ids = new Set();
  async function visit(directory, kind) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (
        !entry.isDirectory() ||
        entry.isSymbolicLink() ||
        ["assets", "node_modules", "dist"].includes(entry.name)
      )
        continue;
      const child = join(directory, entry.name);
      let text;
      try {
        text = await readFile(join(child, "example.json"), "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (text !== undefined) {
        const metadata = JSON.parse(text);
        if (
          !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(metadata.id) ||
          !metadata.title ||
          !metadata.description ||
          !Array.isArray(metadata.tags) ||
          metadata.tags.some((tag) => typeof tag !== "string")
        ) {
          throw new Error(`Invalid example metadata: ${child}`);
        }
        if (ids.has(metadata.id)) throw new Error(`Duplicate example ID: ${metadata.id}`);
        ids.add(metadata.id);
        await stat(join(child, "index.html"));
        const route = relative(examplesRoot, child).replaceAll("\\", "/");
        examples.push({
          id: metadata.id,
          title: metadata.title,
          description: metadata.description,
          tags: metadata.tags,
          kind,
          route: `/${route}/index.html`,
          source: `examples/${route}`
        });
      }
      await visit(child, kind);
    }
  }
  await visit(join(examplesRoot, "integrated"), "integrated");
  await visit(join(examplesRoot, "modules"), "module");
  return examples.sort((a, b) => a.id.localeCompare(b.id));
}

export async function collectExamples() {
  const examples = await discoverExamples(resolve(siteRoot, "../examples"));
  const target = join(siteRoot, "lib/examples/generated.json");
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify(examples, null, 2) + "\n");
  return examples;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(
    `Collected ${(await collectExamples()).length} example metadata records (no runtime assets copied).`
  );
}
