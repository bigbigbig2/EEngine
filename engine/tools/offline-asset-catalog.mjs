import { open, readFile, stat } from "node:fs/promises";
import { resolve, dirname, isAbsolute } from "node:path";
import { spawn } from "node:child_process";
import { NATIVE_COOKER_PATH } from "./native-compiler.mjs";
import { contentHash, canonicalJson, hashFile } from "./asset-compiler-store.mjs";
import { acquireOfflineSourceLease } from "./offline-source-lease.mjs";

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

function sourceSpan(input, source, view) {
  const buffer = source.document.buffers?.[view.buffer];
  if (!buffer) throw new Error("Catalog view references a missing buffer");
  const offset = BigInt(view.offset),
    bytes = BigInt(view.bytes);
  if (offset < 0n || bytes < 1n || offset + bytes > BigInt(buffer.byteLength))
    throw new Error("Catalog range exceeds buffer");
  if (buffer.uri?.startsWith("data:")) {
    // Metadata already admits a <=64 MiB JSON domain; inline bytes are content.
    return { inline: buffer.uri, offset, bytes };
  }
  if (!buffer.uri) {
    if (!source.binOffset || view.buffer !== 0) throw new Error("Missing embedded source buffer");
    return { path: input, offset: source.binOffset + offset, bytes };
  }
  const uri = decodeURIComponent(buffer.uri);
  if (uri.includes(":") || uri.includes("\0") || isAbsolute(uri))
    throw new Error("Offline buffer URI must be a local relative path");
  return { path: resolve(dirname(input), uri), offset, bytes };
}

/** The Native inspector is the sole mesh/primitive/instance membership owner. */
export async function readOfflineCatalog(input, { cooker = NATIVE_COOKER_PATH, signal, onProgress } = {}) {
  input = resolve(input);
  const source = await metadata(input);
  const sourcePaths = new Set([input]);
  for (const buffer of source.document.buffers ?? []) {
    if (buffer.uri && !buffer.uri.startsWith("data:")) {
      const uri = decodeURIComponent(buffer.uri);
      if (uri.includes(":") || uri.includes("\0") || isAbsolute(uri))
        throw new Error("Invalid source buffer URI");
      sourcePaths.add(resolve(dirname(input), uri));
    }
  }
  const snapshots = new Map();
  const lease = await acquireOfflineSourceLease(cooker, [...sourcePaths], signal);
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
    onProgress?.({ phase: "native-catalog", complete: false });
    const catalog = JSON.parse(await runNative(cooker, ["catalog", input], { signal }));
    onProgress?.({ phase: "native-catalog", complete: true });
    if (catalog.schema !== "eengine-offline-catalog-v1") throw new Error("Unsupported Offline Catalog");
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
      ...source,
      rootBytes: source.sourceBytes,
      sourceBytes: closureBytes,
      input,
      sourceSnapshot,
      sourceHash: snapshots.get(input).hash,
      metrics,
      assertUnchanged,
      assertSnapshot,
      close: () => lease.close()
    };
  } catch (error) {
    await lease.close();
    throw error;
  }
}
