import { readFile, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { resolve, relative } from "node:path";
import type { Plugin } from "vite";
// @ts-expect-error Offline tooling is plain ESM.
import { verifyAssetRelease } from "../../../engine/tools/asset-package-planner.mjs";

export function livingRoomAssets(examplesRoot: string): Plugin {
  const route = "modules/xegtao-living-room/assets/";
  return {
    name: "xegtao-living-room-assets",
    configureServer(server) {
      // Cooked range packages need their actual byte length and uncompressed
      // ranges in development as well as in the emitted static package.
      const root = resolve(examplesRoot, route);
      server.middlewares.use(async (request, response, next) => {
        const url = request.url?.split("?")[0] ?? "";
        if (!url.startsWith("/" + route) || (request.method !== "GET" && request.method !== "HEAD")) {
          return next();
        }
        try {
          const source = resolve(root, decodeURIComponent(url.slice(route.length + 1)));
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
          response.writeHead(match ? 206 : 200, {
            "Accept-Ranges": "bytes",
            "Content-Length": end - start + 1,
            "Content-Type": source.endsWith(".json") ? "application/json" : "application/octet-stream",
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
          if (response.headersSent) {
            response.destroy(error instanceof Error ? error : new Error(String(error)));
          } else {
            response.writeHead(404).end("Living room asset unavailable");
          }
        }
      });
    },
    async generateBundle() {
      const { files } = await verifyAssetRelease(resolve(examplesRoot, route, "cooked"));
      this.emitFile({
        type: "asset",
        fileName: route + "cooked/release.json",
        source: await readFile(resolve(examplesRoot, route, "cooked/release.json"))
      });
      for (const [uri, record] of files) {
        this.emitFile({
          type: "asset",
          fileName: route + "cooked/" + uri,
          source: await readFile(record.path)
        });
      }
      this.emitFile({
        type: "asset",
        fileName: route + "scene-info.json",
        source: await readFile(resolve(examplesRoot, route, "scene-info.json"))
      });
    }
  };
}
