import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { discoverExamples, siteRoot } from "../scripts/collect-examples.mjs";
import { validateRegistry } from "../lib/examples/validate.mjs";
import { defaultLocale, switchLocale } from "../lib/i18n/config.ts";
import { pipelineNodes, pipelineEdges } from "../lib/content/pipeline.ts";
import { systems } from "../lib/content/systems.ts";

test("scanner preserves canonical metadata and rejects duplicate IDs across runtime roots", async () => {
  const root = await mkdtemp(join(tmpdir(), "eengine-site-registry-"));
  try {
    await mkdir(join(root, "integrated/first"), { recursive: true });
    await mkdir(join(root, "modules/second"), { recursive: true });
    const data = {
      id: "first",
      title: "Original title",
      description: "Original description",
      tags: ["scgi"]
    };
    const text = JSON.stringify(data);
    await writeFile(join(root, "integrated/first/example.json"), text);
    await writeFile(join(root, "integrated/first/index.html"), "<!doctype html>");
    const records = await discoverExamples(root);
    assert.equal(records[0].title, data.title);
    assert.equal(records[0].route, "/integrated/first/index.html");
    assert.equal(await readFile(join(root, "integrated/first/example.json"), "utf8"), text);
    await writeFile(join(root, "modules/second/example.json"), text);
    await writeFile(join(root, "modules/second/index.html"), "<!doctype html>");
    await assert.rejects(discoverExamples(root), /Duplicate example ID/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("content contract rejects dangling presentation IDs, missing translation and missing featured media", () => {
  const examples = [{ id: "sponza" }];
  const presentation = { featured: ["sponza"], hidden: [], order: ["sponza"], categories: {} };
  const copy = {
    en: { sponza: { title: "Sponza", description: "An actual scene" } },
    "zh-CN": { sponza: { title: "场景", description: "真实场景" } }
  };
  const media = {
    sponza: {
      poster: "/media/examples/sponza/poster.avif",
      sourceSha256: "a".repeat(64),
      rights: "Local review only"
    }
  };
  assert.doesNotThrow(() => validateRegistry(examples, presentation, copy, media));
  assert.throws(
    () => validateRegistry(examples, { ...presentation, order: ["ghost"] }, copy, media),
    /Unknown gallery example/
  );
  assert.throws(
    () => validateRegistry(examples, presentation, { ...copy, "zh-CN": {} }, media),
    /Missing localized/
  );
  assert.throws(() => validateRegistry(examples, presentation, copy, {}), /needs a poster/);
  assert.throws(
    () =>
      validateRegistry(examples, presentation, copy, {
        sponza: { ...media.sponza, poster: "/media/../secret" }
      }),
    /Invalid media/
  );
});

test("locale switching preserves the logical page", () => {
  assert.equal(defaultLocale, "zh-CN");
  assert.equal(switchLocale("/en", "zh-CN"), "/zh-CN");
  assert.equal(switchLocale("/zh-CN/examples", "en"), "/en/examples");
  assert.equal(switchLocale("/en/examples/sponza", "zh-CN"), "/zh-CN/examples/sponza");
});

test("pipeline model has four lanes, complete bilingual labels and real source references", async () => {
  const ids = new Set(pipelineNodes.map((node) => node.id));
  assert.equal(ids.size, pipelineNodes.length);
  assert.equal(new Set(pipelineNodes.map((node) => node.lane)).size, 4);
  for (const node of pipelineNodes) {
    assert(node.label.every(Boolean) && node.description.every(Boolean));
    await stat(resolve(siteRoot, "..", node.source));
  }
  for (const edge of pipelineEdges) assert(ids.has(edge.from) && ids.has(edge.to));
  assert.equal(pipelineEdges.find((edge) => edge.from === "hzb" && edge.to === "cull").kind, "resource");
  assert(
    pipelineEdges.some((edge) => edge.from === "vsm" && edge.to === "lighting" && edge.kind === "dependency")
  );
  assert.equal(systems.length, 12);
  for (const system of systems) await stat(resolve(siteRoot, "..", system.source));
});

test("website code has no engine runtime import or WebGPU device creation", async () => {
  const { readdir } = await import("node:fs/promises");
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (/\.(tsx?|mjs)$/.test(entry.name)) {
        const text = await readFile(path, "utf8");
        assert.doesNotMatch(text, /from\s+["'][^"']*engine\/src|navigator\.gpu|requestDevice\s*\(/, path);
      }
    }
  }
  await walk(join(siteRoot, "app"));
  await walk(join(siteRoot, "components"));
});
