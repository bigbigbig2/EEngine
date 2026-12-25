// Range serving for explicit local asset mounts. Streaming releases issue
// thousands of small range reads across thousands of multi-MiB shard files.
// Opening a file per request is expensive on Windows (real-time scanning on
// open, realpath per request); keep recently used files open and serve
// ranges with positional reads instead.
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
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

// Source material sidecars are part of this scene's authenticated publishing
// closure, not arbitrary files from a cook directory. Verify source graph
// digests, original image bytes and every referenced exact-height EIMG item.
export async function sourceMaterialAssetClosure(root, meta) {
  const files = new Map(), imageIds = new Map(), heightIds = new Map(), closureProducts = new Map();
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const isHash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  async function accept(uri, sha, length) {
    if (!isHash(sha) || !Number.isSafeInteger(length) || length <= 0 ||
        !/^source-material-assets\/(?:[a-f0-9]{64}\.(?:png|jpg)|height-[a-f0-9]{64}\/(?:[rgb]\.eimg|[a-f0-9]{64}\.blob))$/.test(uri))
      throw new Error("Invalid source material asset identity");
    const old = files.get(uri);
    if (old) {
      if (old.sha !== sha || old.source.length !== length) throw new Error("Conflicting source material asset");
      return old.source;
    }
    const path = resolve(root, uri), realRoot = await realpath(root), realSource = await realpath(path);
    if (!isWithin(realRoot, realSource)) throw new Error("Source material asset escaped scene root");
    const source = await readFile(path);
    if (source.length !== length || digest(source) !== sha) throw new Error("Stale source material asset: " + uri);
    files.set(uri, { source, sha });
    return source;
  }
  async function image(image) {
    if (!image?.asset) return;
    const ext = image.encoding === "image/png" ? "png" : image.encoding === "image/jpeg" ? "jpg" : null;
    if (!ext || image.asset !== "source-material-assets/" + image.sha256 + "." + ext)
      throw new Error("Source material original image identity mismatch");
    await accept(image.asset, image.sha256, image.bytes);
    imageIds.set(image.sha256, image);
  }
  for (const envelope of meta.sourceMaterialContracts ?? []) {
    if (typeof envelope.payload !== "string" || digest(envelope.payload) !== envelope.digest)
      throw new Error("Stale source material graph payload");
    const source = JSON.parse(envelope.payload);
    if (source.schema !== "eengine-source-material-contract-v1" || source.material !== envelope.material)
      throw new Error("Source material graph identity mismatch");
    if (envelope.nodeSupplement) {
      const supplement=envelope.nodeSupplement;
      if (typeof supplement.payload!=="string" || !isHash(supplement.digest) || digest(supplement.payload)!==supplement.digest)
        throw new Error("Stale source node supplemental payload");
      const supplemental=JSON.parse(supplement.payload);
      if (supplemental.schema!=="eengine-source-node-supplement-v1" || supplemental.material!==source.material ||
          supplemental.contractDigest!==envelope.digest || !isHash(supplemental.blendSha256) || !supplemental.nodeFields)
        throw new Error("Source node supplemental identity mismatch");
      if(supplemental.nestedDisplacementCancellation&&(supplemental.nestedDisplacementCancellation.algorithm!=="cycles-02f0899d78e3-overwritten-bump-offset"||supplemental.nestedDisplacementCancellation.contractDigest!==envelope.digest||!isHash(supplemental.nestedDisplacementCancellation.proofSha256)))throw new Error("Source nested displacement cancellation mismatch");
      for (const qual of [supplemental.geometryUV, supplemental.geometryColor, supplemental.geometryGenerated,supplemental.geometryConstants]) {
        if (qual && (qual.sourceSha256 !== meta.sourceMaterialBinding?.sourceSha256 ||
            !isHash(qual.proofSha256) || qual.allPrimitivesQualified !== true))
          throw new Error("Source node geometry qualification mismatch");
      }
      if (supplemental.geometryConstants && (!supplemental.geometryConstants.colors||Object.values(supplemental.geometryConstants.colors).some(v=>v.length!==3||v.some(x=>!Number.isFinite(x)||x<0||x>1))))throw new Error("Source geometry constant data mismatch");
      if (supplemental.geometryGenerated && (!Array.isArray(supplemental.geometryGenerated.location)||supplemental.geometryGenerated.location.length!==3||supplemental.geometryGenerated.location.some(v=>!Number.isFinite(v))||!Array.isArray(supplemental.geometryGenerated.size)||supplemental.geometryGenerated.size.length!==3||supplemental.geometryGenerated.size.some(v=>!Number.isFinite(v)||v<=0)))
        throw new Error("Source generated position texture space mismatch");
      if (supplemental.geometryColor && (supplemental.geometryColor.attribute !== "Col" ||
          supplemental.geometryColor.quantization !== "linear-unorm8"))
        throw new Error("Source geometry color representation mismatch");
    }
    for (const node of source.sourceNodes ?? []) await image(node.image);
    const declaredImages = new Map((source.sourceNodes ?? []).filter(node => node.image).map(node => [node.image.sha256,node.image]));
    for (const product of envelope.closureTextureProducts ?? []) {
      const original = declaredImages.get(product.sourceSha256);
      if (source.kind !== "independent-closure-mix" || !original || original.colorSpace !== "sRGB" ||
          product.sourceEncodedColor !== true || !isHash(product.decodedRgbaSha256))
        throw new Error("Unbound exact source closure texture");
      const previous = closureProducts.get(product.sourceSha256);
      if (previous && JSON.stringify(previous) !== JSON.stringify(product))
        throw new Error("Conflicting exact source closure textures");
      closureProducts.set(product.sourceSha256, product);
    }
    if (source.kind === "pure-glass" && source.height) {
      const original = source.height.image;
      await image(original);
      if (!imageIds.has(original.sha256)) throw new Error("Missing source height original asset");
      heightIds.set(original.sha256, original);
    }
  }
  const heights = meta.authoredHeightProducts ?? [];
  if (heights.length !== heightIds.size) throw new Error("Missing/extraneous source height product");
  if (heights.some(p => !heightIds.has(p.sourceSha256))) throw new Error("Unbound source height product");
  for (const [id] of closureProducts) {
    if (heightIds.has(id)) throw new Error("Source image used with conflicting encoded-color and height interpretations");
    const original = imageIds.get(id);
    if (!original) throw new Error("Missing exact source closure original asset");
    heightIds.set(id, original);
  }
  const products = [...heights, ...closureProducts.values()];
  if (products.length) {
    const { readImageTextureDirectory } = await import(new URL("../../engine/.test-dist/assets/ImageTextureProduct.js", import.meta.url).href);
    const published = new Set();
    for (const prod of products) {
      const image = heightIds.get(prod.sourceSha256);
      if (!image || published.has(prod.sourceSha256) || prod.schema !== "eengine-authored-height-product-v1" ||
          prod.width !== image.size[0] || prod.height !== image.size[1] || prod.channels?.length !== 3)
        throw new Error("Source height product identity mismatch");
      published.add(prod.sourceSha256);
      const prefix = "source-material-assets/height-" + image.sha256 + "/";
      for (let k = 0; k < 3; k++) {
        const c = prod.channels[k];
        if (c.channel !== k || c.directory !== prefix + ["r", "g", "b"][k] + ".eimg")
          throw new Error("Source height channel identity mismatch");
        const dir = readImageTextureDirectory(await accept(c.directory, c.sha256, c.bytes));
        if (dir.width !== prod.width || dir.height !== prod.height ||
            !dir.planes.some((plane) => plane.semantic === "exact-r" && plane.target === "r8"))
          throw new Error("Source height exact-r plane missing");
        for (const item of dir.items) await accept(prefix + item.sha256 + ".blob", item.sha256, item.bytes);
      }
    }
  }
  return files;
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
      : []),
    ...(entry.sourceMaterialRoute
      ? [{ route: "/" + entry.sourceMaterialRoute, root: resolve(entry.root, "source-material-assets"),
           hint: `Run npm run ${entry.command}.` }]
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
        const metadata = entry.metadataRoute ? await readFile(resolve(entry.root, "scene-info.json")) : null;
        const sidecars = entry.sourceMaterialRoute
          ? await sourceMaterialAssetClosure(entry.root, JSON.parse(metadata.toString("utf8")))
          : new Map();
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
            source: metadata
          });
        }
        for (const [uri, item] of sidecars)
          this.emitFile({ type: "asset", fileName: entry.sourceMaterialRoute + uri.slice("source-material-assets/".length),
                          source: item.source });
      }
    }
  };
}
