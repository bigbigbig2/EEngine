import { open, readFile, stat, mkdtemp, rm } from "node:fs/promises";
import { resolve, join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { NATIVE_COOKER_PATH } from "./native-compiler.mjs";
import { contentHash, canonicalJson, hashFile } from "./asset-compiler-store.mjs";
import { acquireOfflineSourceLease } from "./offline-source-lease.mjs";
import { offlineRelativeSourcePath, offlineImageDependencyPaths, describeOfflineSourceImages } from "./offline-source-image.mjs";
import { OfflinePlacementStore } from "./offline-placement-store.mjs";

export async function runNative(executable, args, { signal, log } = {}) {
  signal?.throwIfAborted();
  return new Promise((accept, reject) => {
    const child = spawn(executable, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], signal });
    let stdout = "",
      stderr = "",
      failure;
    child.stdout.on("data", (bytes) => {
      stdout += bytes;
      if (Buffer.byteLength(stdout) > 64 * 1024 ** 2) {
        failure = new Error("Native metadata exceeds capacity");
        child.kill();
      }
    });
    child.stderr.on("data", (bytes) => {
      log?.(bytes);
      stderr = (stderr + bytes).slice(-65536);
    });
    child.on("error", (error) => {
      failure = error;
    });
    child.on("close", (code) =>
      failure
        ? reject(failure)
        : code === 0
          ? accept(stdout)
          : reject(new Error(`Native exit ${code}: ${stderr}`))
    );
  });
}

async function metadata(input) {
  const file = await open(input, "r");
  try {
    const info = await file.stat(),
      header = Buffer.alloc(20);
    const first = await file.read(header, 0, 20, 0);
    let bytes,
      binOffset = 0n;
    if (first.bytesRead === 20 && header.readUInt32LE(0) === 0x46546c67) {
      const length = header.readUInt32LE(12);
      if (
        header.readUInt32LE(4) !== 2 ||
        header.readUInt32LE(16) !== 0x4e4f534a ||
        header.readUInt32LE(8) !== info.size ||
        length > 64 * 1024 ** 2
      )
        throw new Error("Invalid GLB metadata extent");
      bytes = Buffer.alloc(length);
      if ((await file.read(bytes, 0, length, 20)).bytesRead !== length) throw new Error("Short GLB metadata");
      binOffset = 28n + BigInt(length);
    } else {
      if (info.size > 64 * 1024 ** 2) throw new Error("glTF JSON exceeds metadata capacity");
      bytes = await readFile(input);
    }
    return {
      document: JSON.parse(bytes.toString("utf8")),
      metadataHash: contentHash(bytes),
      binOffset,
      sourceBytes: info.size
    };
  } finally {
    await file.close();
  }
}

/** The Native inspector is the sole mesh/primitive/instance membership owner. */
export async function readOfflineCatalog(input, { cooker = NATIVE_COOKER_PATH, signal, onProgress } = {}) {
  input = resolve(input);
  const source = await metadata(input);
  const sourcePaths = new Set([input]);
  for (const buffer of source.document.buffers ?? []) {
    if (buffer.uri && !buffer.uri.startsWith("data:")) {
      sourcePaths.add(offlineRelativeSourcePath(input, buffer.uri));
    }
  }
  for (const path of offlineImageDependencyPaths(input, source.document)) sourcePaths.add(path);
  const snapshots = new Map();
  const lease = await acquireOfflineSourceLease(cooker, [...sourcePaths], signal);
  let placementDirectory;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await lease.close(); }
    finally {
      if (placementDirectory) {
        // Only this newly created, resolved task directory is disposable.
        if (dirname(placementDirectory) !== resolve(tmpdir()) ||
            !placementDirectory.startsWith(join(resolve(tmpdir()), "eengine-placement-")))
          throw new Error("Invalid task placement directory");
        await rm(placementDirectory, { recursive: true, force: true });
      }
    }
  };
  try {
    let closureBytes = 0;
    const metrics = {
      sourceHashBytes: 0,
      sourceHashReads: 0,
      semanticAccessorHashes: 0,
      semanticViewReads: 0
    };
    for (const path of sourcePaths) {
      const info = await stat(path, { bigint: true });
      closureBytes += Number(info.size);
      snapshots.set(path, {
        info,
        hash: await hashFile(
          path,
          signal,
          onProgress &&
            ((progress) =>
              onProgress({ phase: "source-hash", path, totalBytes: Number(info.size), ...progress }))
        )
      });
      metrics.sourceHashBytes += Number(info.size);
      metrics.sourceHashReads++;
    }
    const sourceSnapshot = contentHash(
      canonicalJson([...snapshots].map(([path, value]) => ({ path, hash: value.hash })))
    );
    // The metadata used to discover external buffers must belong to the snapshot,
    // not to an earlier version read before hashing the source closure.
    if ((await metadata(input)).metadataHash !== source.metadataHash)
      throw new Error("Source metadata changed during catalog construction");
    const imageSources = await describeOfflineSourceImages(input, source);
    onProgress?.({ phase: "native-catalog", complete: false });
    placementDirectory = await mkdtemp(join(resolve(tmpdir()), "eengine-placement-"));
    const placementPath = join(placementDirectory, "placements.bin");
    const catalog = JSON.parse(await runNative(cooker, ["catalog", input, placementPath], { signal }));
    onProgress?.({ phase: "native-catalog", complete: true });
    if (catalog.schema !== "eengine-offline-catalog-v2") throw new Error("Unsupported Offline Catalog");
    const placements = new OfflinePlacementStore(placementPath, catalog.placements, () => {
      if (closed) throw new Error("Catalog placement session is closed");
      lease.assert();
      signal?.throwIfAborted();
    });
    if (await hashFile(placementPath, signal) !== placements.sha256)
      throw new Error("Native Catalog placement digest mismatch");
    for (const task of catalog.tasks) {
      if (
        source.document.meshes?.[task.mesh]?.primitives?.[task.primitive]?.extensions?.KHR_materials_variants
      )
        throw new Error(
          "Offline static Model Product does not yet publish KHR_materials_variants; refusing to discard variant consumers"
        );
    }
    const assertUnchanged = async () => {
      lease.assert();
      signal?.throwIfAborted();
      for (const [path, snapshot] of snapshots) {
        const info = await stat(path, { bigint: true });
        if (
          info.size !== snapshot.info.size ||
          info.mtimeNs !== snapshot.info.mtimeNs ||
          info.ctimeNs !== snapshot.info.ctimeNs
        )
          throw new Error("Source dependency changed during compile");
      }
    };
    const assertSnapshot = async () => {
      // No source writer or replacement can coexist with the native handles.
      // Rehashing this same immutable session adds IO without new evidence.
      await assertUnchanged();
    };
    await assertUnchanged();
    return {
      ...catalog,
      placements,
      ...source,
      rootBytes: source.sourceBytes,
      sourceBytes: closureBytes,
      input,
      sourceSnapshot,
      sourceHash: snapshots.get(input).hash,
      imageSources,
      metrics,
      assertUnchanged,
      assertSnapshot,
      close
    };
  } catch (error) {
    await close();
    throw error;
  }
}
