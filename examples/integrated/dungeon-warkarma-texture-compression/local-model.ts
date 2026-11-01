import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { resolve, relative } from "node:path";
import type { Plugin } from "vite";
// @ts-expect-error Offline Node tooling is intentionally plain ESM.
import { verifyAssetRelease } from "../../../engine/tools/asset-package-planner.mjs";

const assetRoute = "/integrated/dungeon-warkarma-texture-compression/assets/";

/** The dungeon owns its assets in both development and static builds. */
export function dungeonLocalModel(
  examplesRoot: string,
  packages: readonly string[] = ["cooked", "playground-cooked"]
): Plugin {
  const root = resolve(examplesRoot, "integrated/dungeon-warkarma-texture-compression/assets");
  const sourceRoot = resolve(examplesRoot, "assets/three/rendering-lab");
  // SCGI-10 validation may point at a generated cooked package under .local.
  // Keep that package outside the repository and mount it read-only only for
  // the development server; it is never emitted by a production build.
  const externalScgiRoot = process.env.EENGINE_SCGI10_COOKED_ROOT
    ? resolve(process.env.EENGINE_SCGI10_COOKED_ROOT)
    : undefined;
  const externalPrefix = "scgi10-dungeon-cooked/";
  return {
    name: "dungeon-local-model",
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const url = request.url?.split("?")[0] ?? "";
        if (!url.startsWith(assetRoute) || (request.method !== "GET" && request.method !== "HEAD"))
          return next();
        let source: string;
        let servingRoot = root;
        let relativeUrl = url.slice(assetRoute.length);
        if (relativeUrl === "dungeon_warkarma.glb") servingRoot = sourceRoot;
        if (externalScgiRoot !== undefined && relativeUrl.startsWith(externalPrefix)) {
          servingRoot = externalScgiRoot;
          relativeUrl = relativeUrl.slice(externalPrefix.length);
        }
        try {
          source = resolve(servingRoot, decodeURIComponent(relativeUrl));
        } catch {
          response.writeHead(400).end();
          return;
        }
        const path = relative(servingRoot, source);
        if (path.startsWith("..") || path.includes(":")) {
          response.writeHead(403).end();
          return;
        }
        try {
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
            "Content-Type": source.endsWith(".json") ? "application/json" : "application/octet-stream",
            "Content-Length": end - start + 1,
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
          else response.writeHead(404).end("Dungeon asset unavailable");
        }
      });
    },
    async generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: assetRoute.slice(1) + "dungeon_warkarma.glb",
        source: await readFile(resolve(sourceRoot, "dungeon_warkarma.glb"))
      });
      for (const packageName of packages) {
        const packageRoot = resolve(root, packageName);
        const { files } = await verifyAssetRelease(packageRoot);
        this.emitFile({
          type: "asset",
          fileName: assetRoute.slice(1) + packageName + "/release.json",
          source: await readFile(resolve(packageRoot, "release.json"))
        });
        for (const [uri, record] of files) {
          this.emitFile({
            type: "asset",
            fileName: assetRoute.slice(1) + packageName + "/" + uri,
            source: await readFile(record.path)
          });
        }
      }
    }
  };
}
