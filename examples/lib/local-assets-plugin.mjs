// Range serving for explicit local asset mounts. Streaming releases issue
// thousands of small range reads across thousands of multi-MiB shard files.
// Opening a file per request is expensive on Windows (real-time scanning on
// open, realpath per request); keep recently used files open and serve
// ranges with positional reads instead.
import { createReadStream } from "node:fs";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { localAssetPaths, localAssetScenes } from "./local-asset-paths.mjs";

/** Open shard handles kept across requests, least recently used first. */
const MAX_OPEN_FILES = 512;
/** Ranges up to this size are read into memory and sent in one write. */
const MAX_BUFFERED_RANGE = 32 * 1024 * 1024;
/** Content-addressed release artifacts (64-hex SHA-256 basename) are immutable once published. */
const IMMUTABLE_CAS_FILE = /[\\/][0-9a-f]{64}\.[a-z0-9]+$/iu;

const isWithin = (root, path) => {
  const name = relative(root, path);
  return name !== ".." && !name.startsWith("../") && !name.startsWith("..\\") && !isAbsolute(name);
};

/** Recent positional-read timings for diagnostics (GET /__dev-io-stats). */
const IO_STATS_CAPACITY = 32768;
const ioStats = [];
function recordRead(startedMs, bytes) {
  if (ioStats.length >= IO_STATS_CAPACITY) ioStats.shift();
  ioStats.push([Math.round(startedMs), Number((performance.now() - startedMs).toFixed(2)), bytes]);
}

/** path -> { handle, size } promise; Map order is LRU order. */
const openFiles = new Map();
/** mount root -> real path, and source -> real path (immutable release files). */
const realPaths = new Map();

async function cachedRealpath(path) {
  let value = realPaths.get(path);
  if (value === undefined) {
    value = realpath(path);
    realPaths.set(path, value);
    value.catch(() => realPaths.delete(path));
  }
  return value;
}

function openShared(path) {
  let entry = openFiles.get(path);
  if (entry) {
    openFiles.delete(path);
    openFiles.set(path, entry);
    return entry;
  }
  entry = (async () => {
    const handle = await open(path, "r");
    try {
      const info = await handle.stat();
      return { handle, size: info.size, isFile: info.isFile() };
    } catch (error) {
      await handle.close();
      throw error;
    }
  })();
  entry.catch(() => openFiles.delete(path));
  openFiles.set(path, entry);
  while (openFiles.size > MAX_OPEN_FILES) {
    const [oldest, value] = openFiles.entries().next().value;
    openFiles.delete(oldest);
    // In-flight reads on an evicted handle keep their own promise; close later.
    value.then(({ handle }) => setTimeout(() => handle.close().catch(() => {}), 5000), () => {});
  }
  return entry;
}

/** Explicit mounts only: never expose the repository's entire .local tree. */
export function localAssetMounts(name, mounts) {
  return {
    name,
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const url = request.url?.split("?")[0] ?? "";
        if (url === "/__dev-io-stats") {
          // [startMs, readMs, bytes] per buffered range read; ?reset=1 clears.
          const body = JSON.stringify(ioStats);
          if (request.url.includes("reset=1")) ioStats.length = 0;
          response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(body);
          return;
        }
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
          const isImmutable = !mount.file && IMMUTABLE_CAS_FILE.test(source);
          // Also reject symlinks/junctions escaping a mount's physical root.
          if (!mount.file) {
            const resolvedSource = isImmutable ? await cachedRealpath(source) : await realpath(source);
            if (!isWithin(await cachedRealpath(mount.root), resolvedSource)) {
              response.writeHead(403).end("Invalid local asset path");
              return;
            }
          }
          // Non-CAS files (release.json, *-meta.json, scene-info.json, etc.) may be rewritten
          // by a re-cook; only immutable content-addressed shard/locator/startup files reuse handles.
          const shared = isImmutable ? await openShared(source) : undefined;
          const info = shared ?? (await stat(source));
          const isFile = shared ? shared.isFile : info.isFile();
          if (!isFile) {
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
          const length = Math.max(0, end - start + 1);
          response.writeHead(match ? 206 : 200, {
            "Accept-Ranges": "bytes",
            "Content-Length": length,
            "Content-Type": source.endsWith(".json") ? "application/json" : "application/octet-stream",
            "Cache-Control": isImmutable ? "public, max-age=31536000, immutable" : "no-store",
            ...(match ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {})
          });
          if (request.method === "HEAD" || size === 0) return response.end();
          if (shared && length <= MAX_BUFFERED_RANGE) {
            const buffer = Buffer.allocUnsafe(length);
            const readStarted = performance.now();
            let offset = 0;
            while (offset < length) {
              const { bytesRead } = await shared.handle.read(buffer, offset, length - offset, start + offset);
              if (bytesRead === 0) throw new Error("Local asset ended before its declared size");
              offset += bytesRead;
            }
            recordRead(readStarted, length);
            response.end(buffer);
            return;
          }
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
