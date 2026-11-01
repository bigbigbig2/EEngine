import { readFile, mkdir, writeFile, rename, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { resolve, dirname, relative, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { createReadStream, createWriteStream } from "node:fs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { verifyAssetRelease } from "../asset-package-planner.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

function packagePath(root, uri) {
  if (typeof uri !== "string" || /[?#\\]|^[a-z][a-z0-9+.-]*:/i.test(uri)) {
    throw new Error("Scene package requires relative immutable objects");
  }
  const path = resolve(root, uri),
    child = relative(root, path);
  if (!child || isAbsolute(child) || child === ".." || child.startsWith("../") || child.startsWith("..\\")) {
    throw new Error("Scene package reference escapes its root");
  }
  return path;
}

/** Low-level geometry compiler-intermediate inspector. Published images and
 * materials are enumerated exclusively by verifyAssetRelease. */
export async function scenePackageFiles(directory, { manifestName = "scene.materials.json", signal } = {}) {
  const root = resolve(directory),
    files = new Map();
  const add = async (uri, expected, kind = "metadata") => {
    signal?.throwIfAborted();
    const path = packagePath(root, uri);
    const key = relative(root, path).replaceAll("\\", "/");
    if ((await stat(path)).size > 64 * 1024 * 1024)
      throw new Error("Scene JSON exceeds the accounting metadata budget");
    const bytes = await readFile(path, { signal });
    if (expected && hash(bytes) !== expected) throw new Error(`Scene package hash mismatch: ${uri}`);
    const record = { path, bytes: bytes.length, sha256: hash(bytes), kind };
    const prior = files.get(key);
    if (prior && (prior.sha256 !== record.sha256 || prior.kind !== kind))
      throw new Error("Scene package changed or has conflicting roles during enumeration");
    if (!prior && files.size >= 1_000_000)
      throw new Error("Scene package exceeds one million indexed objects");
    files.set(key, record);
    return bytes;
  };
  const rootBytes = await add(manifestName);
  const manifest = JSON.parse(rootBytes);
  const geometryOnly = manifest.schema === "eengine-scene-v4";
  if (geometryOnly && manifestName === "scene.materials.json")
    throw new Error("Scene package requires the current material schema");
  if (!geometryOnly && manifest.schema !== "eengine-image-scene-materials-v2")
    throw new Error("Scene package requires the current material schema");
  const scene = geometryOnly
    ? manifest
    : JSON.parse(await add(manifest.geometryManifest, manifest.geometryManifestHash));
  if (scene.schema !== "eengine-scene-v4") throw new Error("Scene package requires geometry V4");
  const addObject = async (uri, kind) => {
    const path = packagePath(root, uri),
      key = relative(root, path).replaceAll("\\", "/");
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
  if (!geometryOnly && manifest.products?.length)
    throw new Error("Image/Material accounting and publication require release.json; recook the source");
  const images = [];
  return { manifest, scene, images, files };
}

/** Publish immutable dependencies first, then replace the only mutable root.
 * An interrupted copy leaves the previous manifest and complete closure intact. */
export async function publishScenePackage(source, destination) {
  const { root: manifest, files } = await verifyAssetRelease(source);
  const target = resolve(destination);
  for (const [uri, record] of files) {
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
    await pipeline(
      createReadStream(record.path),
      new Transform({
        transform(bytes, _encoding, callback) {
          size += bytes.length;
          digest.update(bytes);
          callback(null, bytes);
        }
      }),
      createWriteStream(pending, { flags: "wx" })
    );
    if (size !== record.bytes || digest.digest("hex") !== record.sha256) {
      throw new Error(`Scene package changed during copy: ${uri}`);
    }
    await rename(pending, path);
  }
  await mkdir(target, { recursive: true });
  const pending = resolve(target, `release.json.${randomUUID()}.partial`);
  const bytes = await readFile(resolve(source, "release.json"));
  if (JSON.parse(bytes).releaseId !== manifest.releaseId)
    throw new Error("Release root changed during publication");
  await verifyAssetRelease(target, manifest);
  await writeFile(pending, bytes, { flag: "wx" });
  await rename(pending, resolve(target, "release.json"));
  return {
    products: manifest.blobCount,
    files: files.size + 1,
    bytes: bytes.length + [...files.values()].reduce((sum, record) => sum + record.bytes, 0)
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , source, destination] = process.argv;
  if (!source || !destination)
    throw new Error("Usage: scene-package.mjs <completed-cook> <deployment-directory>");
  console.log(JSON.stringify(await publishScenePackage(source, destination), null, 2));
}
