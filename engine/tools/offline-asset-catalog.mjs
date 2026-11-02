import { createHash } from "node:crypto";
import { open, readFile, stat } from "node:fs/promises";
import { resolve, dirname, isAbsolute } from "node:path";
import { spawn } from "node:child_process";
import { NATIVE_COOKER_PATH } from "./native-compiler.mjs";
import { contentHash, canonicalJson } from "./asset-compiler-store.mjs";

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

export async function hashSpan(span, signal) {
  const hash = createHash("sha256");
  if (span.inline) {
    const comma = span.inline.indexOf(",");
    if (!span.inline.slice(0, comma).endsWith(";base64"))
      throw new Error("Unsupported inline buffer encoding");
    const data = Buffer.from(span.inline.slice(comma + 1), "base64");
    if (span.offset + span.bytes > BigInt(data.length)) throw new Error("Inline range exceeds buffer");
    return hash.update(data.subarray(Number(span.offset), Number(span.offset + span.bytes))).digest("hex");
  }
  const file = await open(span.path, "r");
  try {
    if (span.offset + span.bytes > BigInt((await file.stat()).size))
      throw new Error("Source range exceeds file");
    const scratch = Buffer.alloc(Number(span.bytes < 1024n * 1024n ? span.bytes : 1024n * 1024n));
    for (let at = 0n; at < span.bytes;) {
      signal?.throwIfAborted();
      const count = Number(
        span.bytes - at < BigInt(scratch.length) ? span.bytes - at : BigInt(scratch.length)
      );
      const read = await file.read(scratch, 0, count, span.offset + at);
      if (read.bytesRead !== count) throw new Error("Short source range read");
      hash.update(scratch.subarray(0, count));
      at += BigInt(count);
    }
    return hash.digest("hex");
  } finally {
    await file.close();
  }
}

/** The Native inspector is the sole mesh/primitive/instance membership owner. */
export async function readOfflineCatalog(input, { cooker = NATIVE_COOKER_PATH, signal } = {}) {
  input = resolve(input);
  const source = await metadata(input);
  const catalog = JSON.parse(await runNative(cooker, ["catalog", input], { signal }));
  if (catalog.schema !== "eengine-offline-catalog-v1") throw new Error("Unsupported Offline Catalog");
  const catalogHash = contentHash(canonicalJson(catalog));
  const sourcePaths = new Set([input]);
  for (const buffer of source.document.buffers ?? []) {
    if (buffer.uri && !buffer.uri.startsWith("data:")) {
      const uri = decodeURIComponent(buffer.uri);
      if (uri.includes(":") || uri.includes("\0") || isAbsolute(uri))
        throw new Error("Invalid source buffer URI");
      sourcePaths.add(resolve(dirname(input), uri));
    }
  }
  let closureBytes = 0;
  for (const path of sourcePaths) closureBytes += (await stat(path)).size;
  for (const task of catalog.tasks) {
    if (source.document.meshes?.[task.mesh]?.primitives?.[task.primitive]?.extensions?.KHR_materials_variants)
      throw new Error(
        "Offline static Model Product does not yet publish KHR_materials_variants; refusing to discard variant consumers"
      );
    task.spans = task.views.map((view) => sourceSpan(input, source, view));
    const hashes = [];
    for (const span of task.spans) hashes.push(await hashSpan(span, signal));
    task.inputHash = contentHash(
      canonicalJson({
        metadata: task.metadataHash,
        views: task.views.map((view, index) => ({
          stride: view.stride,
          decodedBytes: view.decodedBytes,
          compression: view.compression,
          hash: hashes[index]
        }))
      })
    );
    task.spanHashes = hashes;
    task.profile = {
      hasNormal: true,
      hasAuthoredVertexColor: task.attributes.includes("COLOR_0"),
      hasUv0: task.attributes.includes("TEXCOORD_0"),
      hasUv1: task.attributes.includes("TEXCOORD_1"),
      hasUv2: false,
      hasTangent: task.attributes.includes("TANGENT")
    };
  }
  const assertSnapshot = async (task) => {
    signal?.throwIfAborted();
    if ((await metadata(input)).metadataHash !== source.metadataHash)
      throw new Error("Source metadata changed during compile");
    for (let index = 0; index < task.spans.length; index++) {
      if ((await hashSpan(task.spans[index], signal)) !== task.spanHashes[index])
        throw new Error("Source dependency changed during compile");
    }
  };
  const assertPlacements = async () => {
    const current = JSON.parse(await runNative(cooker, ["catalog", input], { signal }));
    if (contentHash(canonicalJson(current)) !== catalogHash)
      throw new Error("Source placements changed during compile");
  };
  return {
    ...catalog,
    ...source,
    rootBytes: source.sourceBytes,
    sourceBytes: closureBytes,
    input,
    assertSnapshot,
    assertPlacements
  };
}
