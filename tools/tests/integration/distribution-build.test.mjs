import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { preserveAssetUrl } from "../../../engine/tools/preserve-asset-url.mjs";

const engine = fileURLToPath(new URL("../../../engine/", import.meta.url));
const require = createRequire(new URL("../../../engine/package.json", import.meta.url));
const viteRoot = path.dirname(require.resolve("vite/package.json"));
const { build } = await import(pathToFileURL(path.join(viteRoot, "dist/node/index.js")).href);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function filesIn(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    files.push(...(entry.isDirectory() ? await filesIn(file) : [file]));
  }
  return files;
}

test(
  "the distributable preserves its Worker, dynamic module and WASM closure downstream",
  { timeout: 90_000 },
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "eengine-distribution-"));
    try {
      const library = path.join(directory, "package");
      await build({
        configFile: path.join(engine, "vite.config.ts"),
        logLevel: "error",
        build: { outDir: library, sourcemap: false }
      });
      const entry = path.join(directory, "entry.js");
      await writeFile(
        entry,
        [
          ["EEngine", "eengine.js"],
          ["assets", "assets.js"],
          ["integration", "integration.js"],
          ["devtools", "devtools.js"]
        ]
          .map(
            ([name, file]) =>
              `import * as ${name} from ${JSON.stringify(pathToFileURL(path.join(library, file)).href)}; globalThis.${name} = ${name};`
          )
          .join("\n")
      );
      const output = path.join(directory, "consumer");
      await build({
        root: directory,
        configFile: false,
        publicDir: false,
        base: "./",
        logLevel: "error",
        worker: { format: "es" },
        build: {
          outDir: output,
          minify: false,
          assetsInlineLimit: 0,
          rollupOptions: { input: entry }
        }
      });
      const files = await filesIn(output);
      const digests = new Set(await Promise.all(files.map(async (file) => hash(await readFile(file)))));
      for (const dependency of [
        "loaders/avif_dec.wasm",
        "assets/codec/vendor/geometry-zstd/geometry_zstd.wasm",
        "assets/codec/vendor/image-import/image_decode.wasm",
        "assets/codec/vendor/image-ktx/ktx_pc.wasm",
        "assets/codec/vendor/image-resample/image_resample.wasm",
        "assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.mjs",
        "assets/web-cook/wasm/vendor/eengine-web-geometry-cooker.wasm",
        "assets/web-cook/wasm/vendor/threads/eengine-web-geometry-cooker.wasm"
      ]) {
        assert.ok(digests.has(hash(await readFile(path.join(engine, "src", dependency)))), dependency);
      }
      const pthreadModule = await readFile(
        path.join(engine, "src/assets/web-cook/wasm/vendor/threads/eengine-web-geometry-cooker.mjs"),
        "utf8"
      );
      assert.ok(
        digests.has(
          hash(preserveAssetUrl(pthreadModule, "eengine-web-geometry-cooker.mjs", "new URL(import.meta.url)"))
        ),
        "the pthread loader starts its own hashed module URL"
      );

      const scripts = files.filter((file) => /\.m?js$/u.test(file));
      for (const file of scripts) {
        const code = await readFile(file, "utf8");
        assert.doesNotMatch(code, /data:(?:text\/javascript|video\/mp2t)/u, file);
        // Module imports and emitted URL assets must resolve inside the consumer,
        // not back into the source tree or a root-level /assets directory.
        const references = [
          ...code.matchAll(/\bimport\(\s*["'](\.[^"']+)["']\s*\)/gu),
          ...code.matchAll(/\bfrom\s*["'](\.[^"']+)["']/gu),
          // Raw Emscripten .mjs loaders receive an explicit locateFile hook;
          // their unused default WASM filenames are not runtime dependencies.
          ...(file.endsWith(".js")
            ? code.matchAll(
                /new URL\(\s*(?:\/\*[^*]*\*\/\s*)?["']([^"']+\.(?:js|mjs|wasm|json))["']\s*,\s*import\.meta\.url/gu
              )
            : [])
        ];
        for (const [, reference] of references) {
          assert.equal(reference.startsWith("/"), false, `${file}: ${reference}`);
          const target = path.resolve(path.dirname(file), reference);
          assert.ok(!path.relative(output, target).startsWith(".."), reference);
          assert.ok((await stat(target)).isFile(), `${file}: ${reference}`);
        }
      }
      assert.ok(scripts.some((file) => path.basename(file).startsWith("cooked-asset-worker-")));
      assert.ok(scripts.some((file) => path.basename(file).startsWith("WebCookWorkerEntrypoint-")));
    } finally {
      assert.equal(path.dirname(path.resolve(directory)), path.resolve(tmpdir()));
      assert.match(path.basename(directory), /^eengine-distribution-[^/\\]+$/);
      await rm(directory, { recursive: true, force: true });
    }
  }
);
