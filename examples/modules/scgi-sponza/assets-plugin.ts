import { readFile, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { relative, resolve } from "node:path";
import type { Plugin } from "vite";
// @ts-expect-error Offline tooling is plain ESM.
import { scenePackageFiles } from "../../../OEngine/tools/extreme-web-asset/scene-package.mjs";

export function sponzaAssets(examplesRoot: string): Plugin {
  const route = "modules/scgi-sponza/assets/";
  return {
    name: "scgi-sponza-assets",
    configureServer(server) {
      const root = resolve(examplesRoot, route);
      server.middlewares.use(async (request, response, next) => {
        const url = request.url?.split("?")[0] ?? "";
        if (!url.startsWith("/" + route) || (request.method !== "GET" && request.method !== "HEAD")) return next();
        try {
          const source = resolve(root, decodeURIComponent(url.slice(route.length + 1)));
          const path = relative(root, source);
          if (path.startsWith("..") || path.includes(":")) return response.writeHead(403).end();
          const size = (await stat(source)).size;
          const match = request.headers.range?.match(/^bytes=(\d+)-(\d*)$/u);
          const start = match ? Number(match[1]) : 0;
          const end = match?.[2] ? Number(match[2]) : size - 1;
          if ((request.headers.range && !match) || start < 0 || end < start || end >= size) {
            return response.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
          }
          response.writeHead(match ? 206 : 200, {
            "Accept-Ranges": "bytes",
            "Content-Length": end - start + 1,
            "Content-Type": source.endsWith(".json") ? "application/json" : "application/octet-stream",
            "Cache-Control": "no-store",
            ...(match ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {})
          });
          if (request.method === "HEAD") return response.end();
          const stream = createReadStream(source, { start, end });
          response.on("close", () => stream.destroy());
          stream.pipe(response);
        } catch {
          response.writeHead(404).end("Sponza asset unavailable");
        }
      });
    },
    async generateBundle() {
      const { files } = await scenePackageFiles(resolve(examplesRoot, route, "cooked"));
      for (const [uri, record] of files) this.emitFile({ type: "asset", fileName: route + "cooked/" + uri, source: await readFile(record.path) });
      this.emitFile({ type: "asset", fileName: route + "scene-info.json", source: await readFile(resolve(examplesRoot, route, "scene-info.json")) });
    }
  };
}
