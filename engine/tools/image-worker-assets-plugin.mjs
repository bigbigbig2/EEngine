import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { preserveAssetUrl } from "./preserve-asset-url.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

// Keep Worker dependencies as HTTP assets, including in Vite library builds.
export function imageWorkerAssets() {
  return {
    name: "eengine-image-worker-assets",
    apply: "build",
    enforce: "pre",
    resolveFileUrl({ relativePath }) {
      return `new URL(${JSON.stringify(relativePath)}, import.meta.url).href`;
    },
    load(id) {
      const cookerFactory = id.endsWith("/web-cook/WebCookWorkerFactory.ts");
      const cookerAbi = id.endsWith("/web-cook/wasm/WebGeometryCookerAbi.ts");
      if (cookerFactory || cookerAbi) {
        let code = readFileSync(id, "utf8");
        for (const profile of cookerFactory ? ["", "threads/"] : [""]) {
          for (const extension of ["mjs", "wasm"]) {
            const name = `eengine-web-geometry-cooker.${extension}`;
            const vendorPath = `src/assets/web-cook/wasm/vendor/${profile}${name}`;
            let source = readFileSync(path.resolve(root, vendorPath));
            if (profile && extension === "mjs") {
              // A consuming bundler can hash this asset's name. Pthreads must
              // start the same module, not its original generated filename.
              source = preserveAssetUrl(source.toString("utf8"), name, "new URL(import.meta.url)");
            }
            const asset = this.emitFile({ type: "asset", name: `web-cook/${profile}${name}`, source });
            const sourcePath = `${cookerFactory ? "./wasm/vendor/" : "./vendor/"}${profile}${name}`;
            code = preserveAssetUrl(code, sourcePath, `new URL(import.meta.ROLLUP_FILE_URL_${asset})`);
          }
        }
        return code;
      }
      const assets = id.endsWith("/codec/ImageTextureResample.ts")
        ? ["image-resample/source.json", "image-resample/image_resample.wasm"]
        : id.endsWith("/codec/ImageTextureKtxImport.ts")
          ? [
              "image-ktx/source.json",
              "image-ktx/ktx_pc.wasm",
              "image-import/source.json",
              "image-import/image_decode.wasm",
            ]
          : id.endsWith("/codec/GeometryZstd.ts")
            ? ["geometry-zstd/source.json", "geometry-zstd/geometry_zstd.wasm"]
            : null;
      if (!assets) return null;
      let code = readFileSync(id, "utf8");
      for (const name of assets) {
        const expression = `new URL("./vendor/${name}", import.meta.url)`;
        if (!code.includes(expression)) throw new Error("Canonical image Worker asset URL missing");
        const asset = this.emitFile({
          type: "asset",
          name,
          source: readFileSync(path.resolve(root, "src/assets/codec/vendor/" + name)),
        });
        code = code.replaceAll(expression, `import.meta.ROLLUP_FILE_URL_${asset}`);
      }
      return code;
    },
  };
}
