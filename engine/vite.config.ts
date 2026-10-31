import path from "node:path";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// @ts-expect-error Shared build tooling is plain ESM.
import { imageWorkerAssets } from "./tools/image-worker-assets-plugin.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const sourcePackage = JSON.parse(readFileSync(path.resolve(root, "package.json"), "utf8")) as {
  name: string;
  version: string;
  description: string;
  private?: boolean;
  exports: Record<string, string>;
};

const entries = Object.fromEntries(
  Object.entries(sourcePackage.exports).map(([subpath, source]) => [subpath, path.basename(source, ".ts")])
);
const distributableExports = Object.fromEntries(
  Object.entries(entries).map(([subpath, entry]) => [
    subpath,
    {
      types: `./types/${entry}.d.ts`,
      import: entry === "index" ? "./eengine.js" : `./${entry}.js`
    }
  ])
);

const distributablePackage = {
  name: sourcePackage.name,
  version: sourcePackage.version,
  description: sourcePackage.description,
  private: sourcePackage.private,
  type: "module",
  main: "./eengine.js",
  module: "./eengine.js",
  types: "./types/index.d.ts",
  exports: distributableExports,
  sideEffects: false
};

const nativeAssets = [
  ["assets/vsm/NOTICE.txt", "src/render/assets/vsm/NOTICE.txt"],
  ["assets/vsm/Timberdoodle-LICENSE.txt", "src/render/assets/vsm/Timberdoodle-LICENSE.txt"],
  ["avif_dec.wasm", "src/loaders/avif_dec.wasm"],
  ["assets/textures/stbn_vec1.bin", "src/render/assets/textures/stbn_vec1.bin"]
] as const;

// Preserve the source-relative attribution tree, not just the executable assets.
function attributionFiles(directory: string): string[] {
  return readdirSync(path.resolve(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const name = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return attributionFiles(name);
    return /(?:license|notice)/i.test(name) || entry.name === "source.json" ? [name] : [];
  });
}

const avifWasmUrlSource = 'new URL("avif_dec.wasm", import.meta.url).href';
const avifWasmUrlPlaceholder = "globalThis.__eengine_avif_wasm_url__";

/**
 * Native asset URLs must remain relative to the installed module so a
 * consuming bundler can collect them. Protect the expressions during this
 * library build, then restore them in the emitted bundle.
 */
const preserveConsumerAssetUrls = {
  name: "eengine-preserve-consumer-asset-urls",
  enforce: "pre" as const,
  load(id: string) {
    if (id.endsWith("/loaders/avifDecoderModule.ts")) {
      const code = readFileSync(id, "utf8");
      if (!code.includes(avifWasmUrlSource)) {
        throw new Error("avif_dec.wasm URL contract not found");
      }
      return code.replace(avifWasmUrlSource, avifWasmUrlPlaceholder);
    }
    return null;
  },
  renderChunk(code: string) {
    const restored = code.replaceAll(avifWasmUrlPlaceholder, avifWasmUrlSource);
    return restored === code ? null : { code: restored, map: null };
  }
};

export default defineConfig({
  root,
  base: "./",
  publicDir: false,
  experimental: {
    renderBuiltUrl(filename, { hostId, hostType }) {
      // Keep Worker URLs statically analyzable by the consuming bundler.
      if (hostType === "js" && filename.endsWith(".js")) {
        return `./${path.posix.relative(path.posix.dirname(hostId), filename)}`;
      }
    }
  },
  worker: { format: "es", plugins: () => [imageWorkerAssets()] },
  plugins: [
    preserveConsumerAssetUrls,
    imageWorkerAssets(),
    {
      name: "eengine-native-assets",
      generateBundle() {
        this.emitFile({
          type: "asset",
          fileName: "package.json",
          source: `${JSON.stringify(distributablePackage, null, 2)}\n`
        });
        for (const [fileName, sourcePath] of nativeAssets) {
          this.emitFile({
            type: "asset",
            fileName,
            source: readFileSync(path.resolve(root, sourcePath))
          });
        }
        for (const directory of [
          "src/assets/codec/vendor",
          "src/assets/web-cook/wasm/vendor",
          "src/render/assets",
          "src/render/ao",
          "tools/asset-core/vendor/meshoptimizer",
          "tools/asset-core/vendor/zstd"
        ]) {
          for (const sourcePath of attributionFiles(directory)) {
            this.emitFile({
              type: "asset",
              fileName: `notices/${sourcePath}`,
              source: readFileSync(path.resolve(root, sourcePath))
            });
          }
        }
        for (const sourcePath of [
          "tools/asset-core/THIRD_PARTY_NOTICES.md",
          "tools/web-geometry-cooker/THIRD_PARTY_NOTICES.md"
        ]) {
          this.emitFile({
            type: "asset",
            fileName: `notices/${sourcePath}`,
            source: readFileSync(path.resolve(root, sourcePath))
          });
        }
        for (const [name, sourcePath] of [
          ["gl-matrix/LICENSE.md", "node_modules/gl-matrix/LICENSE.md"],
          ["meshoptimizer/LICENSE.md", "node_modules/meshoptimizer/LICENSE.md"],
          ["fsr3/LICENSE.txt", "../tools/fsr3-port/upstream/sdk/LICENSE.txt"]
        ]) {
          this.emitFile({
            type: "asset",
            fileName: `notices/${name}`,
            source: readFileSync(path.resolve(root, sourcePath))
          });
        }
      }
    }
  ],
  build: {
    lib: {
      entry: Object.fromEntries(
        Object.entries(sourcePackage.exports).map(([subpath, source]) => [
          entries[subpath]!,
          path.resolve(root, source)
        ])
      ),
      name: "EEngine",
      formats: ["es"],
      fileName: (_format, entryName) => (entryName === "index" ? "eengine.js" : `${entryName}.js`)
    },
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: true,
    assetsInlineLimit: 0,
    rollupOptions: {
      output: {
        assetFileNames: (assetInfo) => {
          const name = assetInfo.name ?? "";
          if (name === "avif_dec.wasm") return "avif_dec.wasm";
          if (name.endsWith(".bin")) return "assets/textures/[name][extname]";
          return "assets/[name]-[hash][extname]";
        }
      }
    }
  }
});
