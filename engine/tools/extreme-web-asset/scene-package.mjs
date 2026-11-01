import { readFile, mkdir, writeFile, rename, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { resolve, dirname, relative, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { createReadStream, createWriteStream } from "node:fs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual } from "node:util";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

function packagePath(root, uri) {
  if (typeof uri !== "string" || /[?#\\]|^[a-z][a-z0-9+.-]*:/i.test(uri)) {
    throw new Error("Scene package requires relative immutable objects");
  }
  const path = resolve(root, uri), child = relative(root, path);
  if (!child || isAbsolute(child) || child === ".." || child.startsWith("../") || child.startsWith("..\\")) {
    throw new Error("Scene package reference escapes its root");
  }
  return path;
}

/** Enumerate only the published closure, never scratch, candidate caches,
 * superseded payloads or source GLBs. Read/hash everything before publication. */
export async function scenePackageFiles(directory, { manifestName = "scene.materials.json", signal } = {}) {
  const root = resolve(directory), files = new Map();
  const add = async (uri, expected, kind = "metadata") => {
    signal?.throwIfAborted();
    const path = packagePath(root, uri);
    const key = relative(root, path).replaceAll("\\", "/");
    if ((await stat(path)).size > 64 * 1024 * 1024) throw new Error("Scene JSON exceeds the accounting metadata budget");
    const bytes = await readFile(path, { signal });
    if (expected && hash(bytes) !== expected) throw new Error(`Scene package hash mismatch: ${uri}`);
    const record = { path, bytes: bytes.length, sha256: hash(bytes), kind };
    const prior = files.get(key);
    if (prior && (prior.sha256 !== record.sha256 || prior.kind !== kind)) throw new Error("Scene package changed or has conflicting roles during enumeration");
    if (!prior && files.size >= 1_000_000) throw new Error("Scene package exceeds one million indexed objects");
    files.set(key, record);
    return bytes;
  };
  const rootBytes = await add(manifestName);
  const manifest = JSON.parse(rootBytes);
  const geometryOnly = manifest.schema === "eengine-scene-v4";
  if (geometryOnly && manifestName === "scene.materials.json") throw new Error("Scene package requires the current material schema");
  if (!geometryOnly && manifest.schema !== "eengine-image-scene-materials-v2") throw new Error("Scene package requires the current material schema");
  const scene = geometryOnly ? manifest : JSON.parse(await add(manifest.geometryManifest, manifest.geometryManifestHash));
  if (scene.schema !== "eengine-scene-v4") throw new Error("Scene package requires geometry V4");
  const addObject = async (uri, kind) => {
    const path = packagePath(root, uri), key = relative(root, path).replaceAll("\\", "/");
    if (files.has(key)) {
      if (files.get(key).kind !== kind) throw new Error("Scene object has conflicting roles");
      return files.get(key);
    }
    const digest = createHash("sha256");
    let size = 0;
    for await (const bytes of createReadStream(path, { signal })) {
      size += bytes.length;
      if (!Number.isSafeInteger(size)) throw new Error("Scene object exceeds safe file offsets");
      digest.update(bytes);
    }
    const record = { path, bytes: size, sha256: digest.digest("hex"), kind };
    if (files.size >= 1_000_000) throw new Error("Scene package exceeds one million indexed objects");
    files.set(key, record);
    return record;
  };
  for (const pack of scene.packs) {
    await addObject(pack.uri, "geometry");
  }
  const images = [];
  for (const product of geometryOnly ? [] : manifest.products) {
    const bytes = await add(product.uri, product.identity, "image-directory");
    if (bytes.length !== product.byteLength) throw new Error("Scene product directory extent mismatch");
    const directory = JSON.parse(bytes);
    if (directory.schemaVersion !== 4) throw new Error("Scene package requires image schema4");
    const receipt = JSON.parse(await add(product.receipt, undefined, "evidence"));
    if (receipt.identity !== product.identity || !isDeepStrictEqual(receipt.directory, directory)) {
      throw new Error("Scene product receipt identity mismatch");
    }
    if (manifest.evidence?.cookMode === "fixed") {
      if (manifest.evidence.qualityEvaluated !== false || receipt.cookMode !== "fixed" ||
          receipt.qualityEvaluated !== false || product.searchReport !== undefined ||
          receipt.candidate?.quality !== (directory.quality === "high" ? 80 : directory.quality === "extreme" ? 50 : -1) ||
          receipt.candidate?.speed !== 4 || typeof receipt.commandsHash !== "string") {
        throw new Error("Scene product lacks an explicit fixed-profile receipt");
      }
      const commandsUri = relative(root,
        resolve(dirname(packagePath(root, product.uri)), receipt.commands)).replaceAll("\\", "/");
      const commands = JSON.parse(await add(commandsUri, receipt.commandsHash, "evidence"));
      if (!Array.isArray(commands) || commands.length !== directory.items.filter((item) => item.kind === "image").length ||
          commands.some((command) => command.status !== 0 || !Array.isArray(command.argv))) {
        throw new Error("Fixed-profile encoder commands are incomplete");
      }
    } else {
      const report = JSON.parse(await add(product.searchReport, product.searchReportHash, "evidence"));
      if (receipt.searchReportHash !== product.searchReportHash || receipt.searchIdentity !== report.identity) {
        throw new Error("Scene product search identity mismatch");
      }
      const candidates = directory.planes.some((plane) => plane.mode === "virtual") ? 60 : 20;
      if (report.report?.rows?.length !== candidates || report.report.selected?.accepted !== true ||
          report.report.selected?.evaluation?.hardSemantics !== true ||
          report.report.selected?.evaluation?.inputHash !== product.identity) {
        throw new Error("Scene product lacks the complete qualified image search");
      }
    }
    for (const item of directory.items) {
      const uri = relative(root, resolve(dirname(packagePath(root, product.uri)), item.uri)).replaceAll("\\", "/");
      const payload = await addObject(uri, "image-payload");
      const offset = item.offset === null ? 0 : Number(BigInt(item.offset));
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(item.bytes) || item.bytes < 1 ||
          !Number.isSafeInteger(offset + item.bytes) || offset + item.bytes > payload.bytes ||
          BigInt(payload.bytes) !== BigInt(item.objectBytes)) {
        throw new Error(`Scene payload extent/hash mismatch: ${uri}`);
      }
      const digest = createHash("sha256");
      let readBytes = 0;
      for await (const chunk of createReadStream(payload.path, { start: offset, end: offset + item.bytes - 1, signal })) {
        readBytes += chunk.length;
        digest.update(chunk);
      }
      if (readBytes !== item.bytes || digest.digest("hex") !== item.sha256) throw new Error(`Scene payload extent/hash mismatch: ${uri}`);
    }
    images.push({ product, directory, receipt });
  }
  return { manifest, scene, images, files };
}

/** Publish immutable dependencies first, then replace the only mutable root.
 * An interrupted copy leaves the previous manifest and complete closure intact. */
export async function publishScenePackage(source, destination) {
  const { manifest, files } = await scenePackageFiles(source);
  const target = resolve(destination);
  for (const [uri, record] of files) {
    if (uri === "scene.materials.json") continue;
    const path = packagePath(target, uri);
    await mkdir(dirname(path), { recursive: true });
    try {
      const digest = createHash("sha256");
      for await (const bytes of createReadStream(path)) digest.update(bytes);
      if (digest.digest("hex") !== record.sha256) {
        throw new Error(`Immutable deployment object conflict: ${uri}`);
      }
      continue;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const pending = `${path}.${randomUUID()}.partial`;
    const digest = createHash("sha256");
    let size = 0;
    await pipeline(createReadStream(record.path), new Transform({
      transform(bytes, _encoding, callback) {
        size += bytes.length;
        digest.update(bytes);
        callback(null, bytes);
      }
    }), createWriteStream(pending, { flags: "wx" }));
    if (size !== record.bytes || digest.digest("hex") !== record.sha256) {
      throw new Error(`Scene package changed during copy: ${uri}`);
    }
    await rename(pending, path);
  }
  await mkdir(target, { recursive: true });
  const pending = resolve(target, `scene.materials.json.${randomUUID()}.partial`);
  const root = files.get("scene.materials.json");
  const bytes = await readFile(root.path);
  if (hash(bytes) !== root.sha256) throw new Error("Scene manifest changed during publication");
  await writeFile(pending, bytes, { flag: "wx" });
  await rename(pending, resolve(target, "scene.materials.json"));
  return { products: manifest.products.length, files: files.size, bytes: [...files.values()].reduce((sum, record) => sum + record.bytes, 0) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , source, destination] = process.argv;
  if (!source || !destination) throw new Error("Usage: scene-package.mjs <completed-cook> <deployment-directory>");
  console.log(JSON.stringify(await publishScenePackage(source, destination), null, 2));
}
