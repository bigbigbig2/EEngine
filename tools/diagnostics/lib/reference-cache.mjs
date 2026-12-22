import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, contentHash } from "../../../engine/tools/asset-compiler-store.mjs";

export const CACHE_PROTOCOL = "eengine-reference-v2";
const key = (domain, fields) => contentHash(canonicalJson({ protocol: CACHE_PROTOCOL, domain, fields }));

export function sourceKey({ sourceHash, externalFiles, camera, lighting, time, quality, blender }) {
  return key("A", { sourceHash, externalFiles, camera, lighting, time, quality, blender });
}

export function canonicalKey({ sceneHash, cameraHash, blender }) {
  return key("B", { sceneHash, cameraHash, blender });
}

export function renderingKeys({ scene, implementation, device, sampling, trajectory, output, live, reference, display }) {
  const shared = { scene, implementation, device, sampling, trajectory, output };
  const production = key("C", { ...shared, live });
  const frozen = key("D", { ...shared, reference });
  return { production, frozen, display: key("display", { production, frozen, display }) };
}

export function displayKey(linear, transform) {
  return key("display", { linear, transform });
}

export function frameFile(index) {
  return "f" + String(index).padStart(3, "0") + "_ref.f32";
}

export function checkT2Manifest(meta, expected, count) {
  if (!expected || meta?.protocol !== CACHE_PROTOCOL || meta.frozen !== expected) throw new Error("T2 input identity changed");
  if (!Number.isSafeInteger(count) || count < 1 || meta.frames !== count || !Array.isArray(meta.files) || meta.files.length !== count) {
    throw new Error("T2 incomplete frame set");
  }
  for (const [index, file] of meta.files.entries()) {
    if (file?.name !== frameFile(index) || !/^[0-9a-f]{64}$/.test(file.hash)) throw new Error("T2 frame identity mismatch: " + index);
  }
}

export function readT2Frame(directory, file, expectedBytes) {
  const path = join(directory, file.name);
  if (statSync(path).size !== expectedBytes) throw new Error("T2 size mismatch: " + file.name);
  const data = readFileSync(path);
  if (contentHash(data) !== file.hash) throw new Error("T2 content changed: " + file.name);
  return data;
}
