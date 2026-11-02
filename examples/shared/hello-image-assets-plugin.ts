import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve, relative } from "node:path";
import type { Plugin } from "vite";
// @ts-expect-error Offline tooling is plain ESM.
import { verifyAssetRelease } from "../../engine/tools/asset-package-planner.mjs";

/** Cooked range packages and authored assets need byte ranges in development and bundle emission. */
export function helloImageAssetsPlugin(examplesRoot: string): Plugin {
  const route = "modules/hello-hdr-gltf/assets/";
  const root = resolve(examplesRoot, route);
  return {
    name: "hello-image-assets",
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const url = request.url?.split("?")[0] ?? "";
        const prefix = "/" + route;
        if (!url.startsWith(prefix) || !["GET", "HEAD"].includes(request.method ?? "")) return next();
        try {
          const subPath = decodeURIComponent(url.slice(prefix.length));
          const source = resolve(root, subPath);
          const path = relative(root, source);
          if (path.startsWith("..") || path.includes(":")) {
            response.writeHead(403).end();
            return;
          }
          const size = (await stat(source)).size;
          const range = request.headers.range;
          const match = range?.match(/^bytes=(\d+)-(\d*)$/u);
          const start = match ? Number(match[1]) : 0;
          const end = match?.[2] ? Number(match[2]) : size - 1;
          if (
            (range && !match) ||
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            start < 0 ||
            end < start ||
            end >= size
          ) {
            response.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
            return;
          }
          let contentType = "application/octet-stream";
          if (source.endsWith(".json")) contentType = "application/json";
          else if (source.endsWith(".glb")) contentType = "model/gltf-binary";
          else if (source.endsWith(".hdr")) contentType = "application/octet-stream";
          else if (source.endsWith(".md")) contentType = "text/markdown";

          response.writeHead(match ? 206 : 200, {
            "Accept-Ranges": "bytes",
            "Content-Length": end - start + 1,
            "Content-Type": contentType,
            "Cache-Control": "no-store",
            ...(match ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {})
          });
          if (request.method === "HEAD") {
            response.end();
            return;
          }
          const stream = createReadStream(source, { start, end });
          response.on("close", () => stream.destroy());
          stream.on("error", (error) => response.destroy(error));
          stream.pipe(response);
        } catch (error) {
          if (response.headersSent)
            response.destroy(error instanceof Error ? error : new Error(String(error)));
          else response.writeHead(404).end("Asset missing");
        }
      });
    },
    async generateBundle() {
      for (const name of ["venice_sunset_1k.hdr", "SOURCE.md"]) {
        const filePath = resolve(root, name);
        if (existsSync(filePath)) {
          this.emitFile({
            type: "asset",
            fileName: `${route}${name}`,
            source: await readFile(filePath)
          });
        }
      }
      const cookedDir = resolve(root, "cooked");
      if (existsSync(resolve(cookedDir, "release.json"))) {
        const { files } = await verifyAssetRelease(cookedDir);
        this.emitFile({
          type: "asset",
          fileName: `${route}cooked/release.json`,
          source: await readFile(resolve(cookedDir, "release.json"))
        });
        for (const [uri, record] of files) {
          this.emitFile({
            type: "asset",
            fileName: `${route}cooked/${uri}`,
            source: await readFile(record.path)
          });
        }
      }
    }
  };
}
