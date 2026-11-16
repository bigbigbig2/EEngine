import { createReadStream } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { localAssetPaths, localAssetScenes } from "./local-asset-paths.mjs";

const isWithin = (root, path) => {
  const name = relative(root, path);
  return name !== ".." && !name.startsWith("../") && !name.startsWith("..\\") && !isAbsolute(name);
};

/** Explicit mounts only: never expose the repository's entire .local tree. */
export function localAssetMounts(name, mounts) {
  return {
    name,
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const url = request.url?.split("?")[0] ?? "";
        const mount = mounts.find((entry) =>
          entry.file ? url === entry.route : url.startsWith(entry.route)
        );
        if (!mount || !["GET", "HEAD"].includes(request.method ?? "")) return next();
        let source;
        try {
          const suffix = mount.file ? "" : decodeURIComponent(url.slice(mount.route.length));
          if (
            suffix.includes("\\") ||
            suffix.includes(":") ||
            suffix.split("/").some((part) => part.startsWith("."))
          ) {
            throw new Error("Invalid asset path");
          }
          source = mount.file ?? resolve(mount.root, suffix);
          if (!mount.file && !isWithin(mount.root, source)) throw new Error("Asset traversal");
        } catch {
          response.writeHead(403).end("Invalid local asset path");
          return;
        }
        try {
          // Also reject symlinks/junctions escaping a mount's physical root.
          if (!mount.file && !isWithin(await realpath(mount.root), await realpath(source))) {
            response.writeHead(403).end("Invalid local asset path");
            return;
          }
          const info = await stat(source);
          if (!info.isFile()) {
            response.writeHead(404).end("Local asset is not a file");
            return;
          }
          const size = info.size;
          const range = request.headers.range;
          const match = range?.match(/^bytes=(\d+)-(\d*)$/u);
          const start = match ? Number(match[1]) : 0;
          const end = match?.[2] ? Number(match[2]) : size - 1;
          if (
            (range && !match) ||
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            start < 0 ||
            (range && (end < start || end >= size))
          ) {
            response.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
            return;
          }
          response.writeHead(match ? 206 : 200, {
            "Accept-Ranges": "bytes",
            "Content-Length": Math.max(0, end - start + 1),
            "Content-Type": source.endsWith(".json") ? "application/json" : "application/octet-stream",
            "Cache-Control": "no-store",
            ...(match ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {})
          });
          if (request.method === "HEAD" || size === 0) return response.end();
          const stream = createReadStream(source, { start, end });
          response.on("close", () => stream.destroy());
          stream.on("error", (error) => response.destroy(error));
          stream.pipe(response);
        } catch (error) {
          if (response.headersSent) response.destroy(error);
          else if (error.code === "ENOENT" || error.code === "ENOTDIR") {
            response.writeHead(404).end(`Local asset missing. ${mount.hint ?? ""}`);
          } else {
            next(error);
          }
        }
      });
    }
  };
}

export function localCookedAssets(examplesRoot, scenes) {
  const entries = scenes.map((scene) => {
    const definition = localAssetScenes[scene];
    if (!definition) throw new Error(`Unknown cooked scene: ${scene}`);
    return { ...definition, ...localAssetPaths(resolve(examplesRoot, ".."), scene) };
  });
  const mounts = entries.flatMap((entry) => [
    { route: "/" + entry.route, root: entry.root, hint: `Run npm run ${entry.command}.` },
    ...(entry.metadataRoute
      ? [
          {
            route: "/" + entry.metadataRoute,
            file: resolve(entry.root, "scene-info.json"),
            hint: `Run npm run ${entry.command}.`
          }
        ]
      : [])
  ]);
  return {
    ...localAssetMounts("local-cooked-" + scenes.join("-"), mounts),
    async generateBundle() {
      // Offline verification requires compiled tooling only during static publication.
      const { verifyAssetRelease } = await import(new URL("../../engine/tools/asset-package-planner.mjs", import.meta.url).href);
      for (const entry of entries) {
        let closure;
        try {
          closure = await verifyAssetRelease(entry.root);
        } catch (cause) {
          throw new Error(`Invalid local release at ${entry.root}; run npm run ${entry.command}`, { cause });
        }
        this.emitFile({
          type: "asset",
          fileName: entry.route + "release.json",
          source: await readFile(resolve(entry.root, "release.json"))
        });
        for (const [uri, record] of closure.files) {
          this.emitFile({ type: "asset", fileName: entry.route + uri, source: await readFile(record.path) });
        }
        if (entry.metadataRoute) {
          this.emitFile({
            type: "asset",
            fileName: entry.metadataRoute,
            source: await readFile(resolve(entry.root, "scene-info.json"))
          });
        }
      }
    }
  };
}
