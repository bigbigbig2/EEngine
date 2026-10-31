import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// @ts-expect-error Shared build tooling is plain ESM.
import { imageWorkerAssets } from "./tools/image-worker-assets-plugin.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const sourcePackage = JSON.parse(readFileSync(path.resolve(root, "package.json"), "utf8")) as {
  name: string;
  version: string;
  description: string;
  exports: Record<string, string>;
};

const distributableExports = { ".": { types: "./types/index.d.ts", import: "./eengine.js" } };

const distributablePackage = {
  name: sourcePackage.name,
  version: sourcePackage.version,
  description: sourcePackage.description,
  type: "module",
  main: "./eengine.js",
  module: "./eengine.js",
  types: "./types/index.d.ts",
  exports: distributableExports,
  sideEffects: ["./eengine.js"],
};

const nativeAssets = [
  ["assets/vsm/NOTICE.txt", "src/render/assets/vsm/NOTICE.txt"],
  ["assets/vsm/Timberdoodle-LICENSE.txt", "src/render/assets/vsm/Timberdoodle-LICENSE.txt"],
  ["avif_dec.wasm", "src/loaders/avif_dec.wasm"],
  ["assets/textures/stbn_vec1.bin", "src/render/assets/textures/stbn_vec1.bin"],
] as const;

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
  },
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
    },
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
          source: `${JSON.stringify(distributablePackage, null, 2)}\n`,
        });
        for (const [fileName, sourcePath] of nativeAssets) {
          this.emitFile({
            type: "asset",
            fileName,
            source: readFileSync(path.resolve(root, sourcePath)),
          });
        }
      },
    },
  ],
  build: {
    lib: {
      entry: {
        index: path.resolve(root, "src/index.ts"),
      },
      name: "EEngine",
      formats: ["es"],
      fileName: (_format, entryName) => (entryName === "index" ? "eengine.js" : `${entryName}.js`),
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
        },
      },
    },
  },
});
