import { createHash } from "node:crypto";
import { open, readFile, stat } from "node:fs/promises";
import { resolve, dirname, isAbsolute } from "node:path";
import { spawn } from "node:child_process";
import { NATIVE_COOKER_PATH } from "./native-compiler.mjs";
import { contentHash, canonicalJson, hashFile } from "./asset-compiler-store.mjs";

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
  let closureBytes = 0;
  const metrics = { sourceHashBytes: 0, sourceHashReads: 0, semanticAccessorHashes: 0, semanticViewReads: 0 };
  for (const path of sourcePaths) {
    const info = await stat(path, { bigint: true });
    closureBytes += Number(info.size);
    snapshots.set(path, {
      info,
      hash: await hashFile(path, signal, onProgress && ((progress) =>
        onProgress({ phase: "source-hash", path, totalBytes: Number(info.size), ...progress })))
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
    if (source.document.meshes?.[task.mesh]?.primitives?.[task.primitive]?.extensions?.KHR_materials_variants)
      throw new Error(
        "Offline static Model Product does not yet publish KHR_materials_variants; refusing to discard variant consumers"
      );
  }
  const assertUnchanged = async () => {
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
    await assertUnchanged();
    for (const [path, snapshot] of snapshots) {
      metrics.sourceHashBytes += Number(snapshot.info.size);
      metrics.sourceHashReads++;
      if ((await hashFile(path, signal, onProgress && ((progress) =>
        onProgress({ phase: "source-recheck", path, totalBytes: Number(snapshot.info.size), ...progress })))) !== snapshot.hash)
        throw new Error("Source dependency changed during compile");
    }
    await assertUnchanged();
  };
  // Per-catalog bounded view reuse, never a global cache. Semantic hashes gather
  // only accessor elements, excluding interleaved dead fields and view padding.
  const viewCache = new Map(),
    accessorHashes = new Map();
  let retainedViewBytes = 0;
  const readView = async (index) => {
    if (viewCache.has(index)) return viewCache.get(index);
    const view = source.document.bufferViews[index];
    if (!view) throw new Error("Missing semantic accessor view");
    const compression = view.extensions?.EXT_meshopt_compression ?? view.extensions?.KHR_meshopt_compression;
    if (
      ![view.byteLength, compression?.byteLength ?? view.byteLength].every(
        (bytes) => Number.isSafeInteger(bytes) && bytes > 0 && bytes <= 512 * 1024 ** 2
      )
    )
      throw new RangeError("Semantic source view exceeds bounded primitive import capacity");
    const span = sourceSpan(input, source, {
      buffer: compression?.buffer ?? view.buffer,
      offset: String(compression?.byteOffset ?? view.byteOffset ?? 0),
      bytes: String(compression?.byteLength ?? view.byteLength)
    });
    let encoded;
    if (span.inline)
      encoded = Buffer.from(span.inline.slice(span.inline.indexOf(",") + 1), "base64").subarray(
        Number(span.offset),
        Number(span.offset + span.bytes)
      );
    else {
      const file = await open(span.path, "r");
      try {
        encoded = Buffer.alloc(Number(span.bytes));
        let at = 0;
        while (at < encoded.length) {
          const read = await file.read(encoded, at, encoded.length - at, span.offset + BigInt(at));
          if (!read.bytesRead) throw new Error("Short semantic source read");
          at += read.bytesRead;
        }
      } finally {
        await file.close();
      }
    }
    metrics.semanticViewReads++;
    let bytes = encoded;
    if (compression) {
      const { MeshoptDecoder } = await import("../node_modules/meshoptimizer/meshopt_decoder.mjs");
      await MeshoptDecoder.ready;
      bytes = Buffer.alloc(view.byteLength);
      MeshoptDecoder.decodeGltfBuffer(
        bytes,
        compression.count,
        compression.byteStride,
        encoded,
        compression.mode,
        compression.filter ?? "NONE"
      );
    }
    while (viewCache.size && retainedViewBytes + bytes.length > 32 * 1024 ** 2) {
      const key = viewCache.keys().next().value;
      retainedViewBytes -= viewCache.get(key).length;
      viewCache.delete(key);
    }
    if (bytes.length <= 32 * 1024 ** 2) {
      viewCache.set(index, bytes);
      retainedViewBytes += bytes.length;
    }
    return bytes;
  };
  const accessorHash = async (index) => {
    if (accessorHashes.has(index)) return accessorHashes.get(index);
    const accessor = source.document.accessors[index];
    if (!accessor) throw new Error("Missing semantic accessor");
    const width = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }[accessor.componentType],
      components = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[accessor.type];
    if (!width || !components || !Number.isSafeInteger(accessor.count) || accessor.count < 1)
      throw new Error("Invalid semantic accessor layout");
    const elementBytes = width * components,
      hash = createHash("sha256");
    hash.update(
      canonicalJson({
        type: accessor.type,
        componentType: accessor.componentType,
        normalized: accessor.normalized === true,
        count: accessor.count
      })
    );
    const bytes = accessor.bufferView === undefined ? null : await readView(accessor.bufferView),
      stride = source.document.bufferViews?.[accessor.bufferView]?.byteStride ?? elementBytes;
    const sparse = accessor.sparse,
      values = sparse ? await readView(sparse.values.bufferView) : null,
      ids = sparse ? await readView(sparse.indices.bufferView) : null;
    const sparseWidth = sparse ? { 5121: 1, 5123: 2, 5125: 4 }[sparse.indices.componentType] : 0;
    if (sparse && !sparseWidth) throw new Error("Invalid semantic sparse index type");
    let next = 0;
    const sparseIndex = (at) =>
      ids.readUIntLE((sparse.indices.byteOffset ?? 0) + at * sparseWidth, sparseWidth);
    let previous = -1;
    const zero = Buffer.alloc(elementBytes);
    for (let row = 0; row < accessor.count; row++) {
      let value;
      if (sparse && next < sparse.count && sparseIndex(next) === row) {
        if (row <= previous) throw new Error("Invalid semantic sparse indices");
        previous = row;
        const begin = (sparse.values.byteOffset ?? 0) + next++ * elementBytes;
        value = values.subarray(begin, begin + elementBytes);
      } else if (bytes) {
        const begin = (accessor.byteOffset ?? 0) + row * stride;
        value = bytes.subarray(begin, begin + elementBytes);
      } else value = zero;
      if (value.length !== elementBytes) throw new Error("Semantic accessor exceeds view extent");
      hash.update(value);
    }
    if (sparse && next !== sparse.count) throw new Error("Invalid semantic sparse domain");
    const digest = hash.digest("hex");
    accessorHashes.set(index, digest);
    metrics.semanticAccessorHashes++;
    return digest;
  };
  const semanticInput = async (task, mask) => {
    await assertUnchanged();
    const primitive = source.document.meshes[task.mesh].primitives[task.primitive],
      attributes = [];
    for (const [name, bit] of Object.entries({
      POSITION: 1,
      NORMAL: 2,
      TANGENT: 4,
      TEXCOORD_0: 8,
      TEXCOORD_1: 16,
      COLOR_0: 32
    }))
      if (mask & bit && primitive.attributes[name] !== undefined)
        attributes.push([name, await accessorHash(primitive.attributes[name])]);
    const topology =
      primitive.indices === undefined
        ? { sequential: source.document.accessors[primitive.attributes.POSITION].count }
        : await accessorHash(primitive.indices);
    await assertUnchanged();
    return contentHash(canonicalJson({ mode: primitive.mode ?? 4, topology, attributes }));
  };
  await assertSnapshot();
  return {
    ...catalog,
    ...source,
    rootBytes: source.sourceBytes,
    sourceBytes: closureBytes,
    input,
    sourceSnapshot,
    sourceHash: snapshots.get(input).hash,
    metrics,
    semanticInput,
    assertUnchanged,
    assertSnapshot
  };
}
