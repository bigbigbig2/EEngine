import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { canonicalJson, contentHash } from "../../../engine/tools/asset-compiler-store.mjs";

export const CACHE_PROTOCOL = "eengine-reference-v2";
const key = (domain, fields) => contentHash(canonicalJson({ protocol: CACHE_PROTOCOL, domain, fields }));

export function sourceKey({ sourceHash, externalFiles, camera, lighting, time, quality, blender, input }) {
  return key("A", { sourceHash, externalFiles, camera, lighting, time, quality, blender, ...(input ? { input } : {}) });
}

export function canonicalKey({ sceneHash, cameraHash, blender, input, quality }) {
  return key("B", { sceneHash, cameraHash, blender, ...(input ? { input } : {}), ...(quality ? { quality } : {}) });
}

export const FLAGSHIP_BINDING = "eengine-flagship-binding-v1";

export function referenceFile(path) {
  const bytes = readFileSync(path);
  return { path: resolve(path).replaceAll("\\", "/"), bytes: bytes.length, sha256: contentHash(bytes) };
}

export function linearSceneInfo(info) {
  return Object.fromEntries(["sceneId", "resolution", "pixelAspect", "cameras", "world", "sun", "lights", "directionalPortalProfiles"]
    .filter(field => info[field] !== undefined).map(field => [field, info[field]]));
}

/** A reads the original blend; B reads the converted scene and calibrated lighting. Display is derived separately. */
export function flagshipRequest({ root, sceneId, mode, blendPath, glbPath, infoPath, snapshotPath, calibrationPath, blender, samples, maxBounces, backend = "AUTO" }) {
  if (!["source", "canonical"].includes(mode) || !Number.isSafeInteger(samples) || samples < 1 || !Number.isSafeInteger(maxBounces) || maxBounces < 1) {
    throw new Error("invalid flagship request");
  }
  const info = JSON.parse(readFileSync(infoPath, "utf8"));
  const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8"));
  const primary = referenceFile(mode === "source" ? blendPath : glbPath);
  if (primary.sha256 !== (mode === "source" ? snapshot.sourceHash : info.cook?.source?.sha256)) {
    throw new Error("STALE: source snapshot or converted GLB identity mismatch");
  }
  const files = [primary,
    referenceFile(resolve(root, "tools/diagnostics/oracles/t1-cycles/render_flagship_refs.py")),
    referenceFile(resolve(root, "tools/diagnostics/lib/flagship_contract.py"))];
  if (mode === "canonical") files.push(referenceFile(calibrationPath));
  // Source A remains bound to the unchanged original producer. An authored
  // source contract changes only canonical B, with additional exact files.
  const authoredWorldSky = mode === "canonical" && info.world?.authoredSky?.protocol === "eengine-authored-world-sky-v1";
  if (authoredWorldSky) {
    const residual=referenceFile(resolve(infoPath,"..",info.world.file));
    if(residual.sha256!==info.world.fileSha256) throw new Error("Stale authored World angular radiance");
    files.push(referenceFile(resolve(root,"tools/diagnostics/oracles/t1-cycles/render_flagship_authored_sky_refs.py")),residual,referenceFile(infoPath));
  }
  const sourceMaterialContract = mode === "canonical" && Boolean(info.sourceMaterialContracts?.length);
  if (sourceMaterialContract) {
    files.push(referenceFile(resolve(root,"tools/diagnostics/oracles/t1-cycles/render_flagship_source_contract_refs.py")), referenceFile(infoPath));
    const imagePaths=new Set();
    for(const envelope of info.sourceMaterialContracts) {
      const source=JSON.parse(envelope.payload);
      if(contentHash(Buffer.from(envelope.payload))!==envelope.digest) throw new Error("Invalid source material contract payload");
      if(source.kind==="pure-glass"&&source.height) {
        const image=source.height.image, path=resolve(infoPath,"..",image.asset);
        if(!(/^source-material-assets\/[a-f0-9]{64}\.png$/).test(image.asset))throw Error("Invalid authored height path");
        const file=referenceFile(path);
        if(file.sha256!==image.sha256||file.bytes!==image.bytes)throw Error("Stale authored height");
        if(!imagePaths.has(file.path)){imagePaths.add(file.path);files.push(file);}
      }
    }
  }
  return {
    protocol: FLAGSHIP_BINDING, mode, sceneId, blender, backend,
    resolution: mode === "source" ? snapshot.identity.resolution : info.resolution,
    quality: { samplesPerSeed: samples, maxBounces, denoise: false, adaptiveSampling: false, clamp: [0, 0], filterGlossy: 0, caustics: true },
    files,
    ...(sourceMaterialContract?{sourceMaterialContract:true}:{}),
    ...(authoredWorldSky?{authoredWorldSky:true}:{}),
    ...(mode === "canonical" ? { sceneInfo: { path: resolve(infoPath).replaceAll("\\", "/"), linear: linearSceneInfo(info) } } : {})
  };
}

export function verifyFlagshipInput(input, expected = null, { dependencyIdentity = referenceFile } = {}) {
  if (input?.request?.protocol !== FLAGSHIP_BINDING || !Array.isArray(input.dependencies) ||
      !Array.isArray(input.request.files) || input.request.files.length < 3) throw new Error("UNVERIFIED: legacy reference has no dependency identity");
  if (expected && !isDeepStrictEqual(input.request, expected)) throw new Error("STALE: reference request changed");
  for (const file of [...input.request.files, ...input.dependencies]) {
    const actual = dependencyIdentity(file.path, file);
    if (actual.sha256 !== file.sha256 || actual.bytes !== file.bytes) throw new Error("STALE: dependency content changed: " + file.path);
  }
  const scene = input.request.sceneInfo;
  if (scene && !isDeepStrictEqual(linearSceneInfo(JSON.parse(readFileSync(scene.path, "utf8"))), scene.linear)) {
    throw new Error("STALE: converted scene lighting/camera/input changed");
  }
}

export function verifyReferenceOutputs(directory, outputs, required) {
  if (!outputs || !Object.keys(outputs).length) throw new Error("UNVERIFIED: missing output manifest");
  for (const name of required) if (!outputs[name]) throw new Error("UNVERIFIED: missing required reference: " + name);
  for (const [name, record] of Object.entries(outputs)) {
    if (!/^[a-zA-Z0-9_.-]+$/.test(name)) throw new Error("INVALID: output path escapes reference directory");
    const actual = referenceFile(join(directory, name));
    if (actual.sha256 !== record.sha256 || actual.bytes !== record.bytes) throw new Error("INVALID: reference output content changed: " + name);
  }
}

export function verifyFlagshipSeed(directory, prefix, seed, request, options = {}) {
  const meta = JSON.parse(readFileSync(join(directory, `${prefix}_s${seed}_meta.json`), "utf8"));
  verifyFlagshipInput(meta.input, { ...request, seed },options);
  if (meta.protocol !== "eengine-flagship-cycles-seed-v1" || meta.seed !== seed || meta.mode !== prefix || meta.sceneId !== request.sceneId ||
      meta.samplesPerSeed !== request.quality.samplesPerSeed || meta.maxBounces !== request.quality.maxBounces ||
      meta.blenderVersion !== request.blender || !isDeepStrictEqual([meta.width, meta.height], request.resolution)) {
    throw new Error("INVALID: seed identity/quality/grid mismatch");
  }
  const settings = { samples: request.quality.samplesPerSeed, seed, max_bounces: request.quality.maxBounces,
    use_denoising: false, use_adaptive_sampling: false, sample_clamp_direct: 0, sample_clamp_indirect: 0,
    blur_glossy: 0, caustics_reflective: true, caustics_refractive: true };
  if (!Object.entries(settings).every(([field, value]) => isDeepStrictEqual(meta.settings?.[field], value))) throw new Error("INVALID: actual Cycles settings mismatch");
  verifyReferenceOutputs(directory, meta.outputs, [`${prefix}_s${seed}.f32`]);
  if (meta.outputs[`${prefix}_s${seed}.f32`].bytes !== meta.width * meta.height * 12) throw new Error("INVALID: seed RGB extent mismatch");
  return meta;
}

export function verifyFlagshipManifest(directory, manifest, options = {}) {
  const domains=options.domains??["source","canonical"];
  if(!Array.isArray(domains)||!domains.length||new Set(domains).size!==domains.length||domains.some(x=>!["source","canonical"].includes(x)))throw Error("Invalid explicitly selected reference domains");
  if (manifest?.protocol !== CACHE_PROTOCOL || manifest.bindingProtocol !== FLAGSHIP_BINDING) throw new Error("UNVERIFIED: legacy flagship reference requires dependency-bound receipts");
  if (sourceKey(manifest.source) !== manifest.linearKey || canonicalKey(manifest.canonical) !== manifest.canonicalKey) throw new Error("STALE: reference key mismatch");
  const required = [];
  for (const [prefix, identity] of [["source", manifest.source], ["canonical", manifest.canonical]]) {
    if(!domains.includes(prefix)) continue;
    verifyFlagshipInput(identity.input,null,options);
    const request = identity.input.request;
    if (request.mode !== prefix || request.sceneId !== manifest.sceneId || identity.blender !== request.blender ||
        (prefix === "source" ? identity.sourceHash : identity.sceneHash) !== request.files[0].sha256 ||
        !Object.entries(request.quality).every(([field, value]) => isDeepStrictEqual(identity.quality?.[field], value)) ||
        !isDeepStrictEqual(request.resolution, manifest.resolution)) throw new Error("INVALID: reference scene/grid/quality mismatch");
    const seeds = identity.quality?.seeds;
    if (!Array.isArray(seeds) || seeds.length < 2 || new Set(seeds).size !== seeds.length) throw new Error("INVALID: reference seed set missing");
    for (const seed of seeds) {
      const meta = verifyFlagshipSeed(directory, prefix, seed, request, options);
      if (!isDeepStrictEqual(meta.input.dependencies, identity.input.dependencies)) throw new Error("INVALID: seed ensemble dependency mismatch");
    }
    required.push(...seeds.map(seed => `${prefix}_s${seed}.f32`), `${prefix}_linear.f32`, `${prefix}_engine_display.png`);
  }
  for (const [prefix, linear] of [["source", manifest.linearKey], ["canonical", manifest.canonicalKey]]) {
    if (manifest.displayKeys?.[prefix + "Engine"] !== displayKey(linear, manifest.displayTransform)) throw new Error("INVALID: display transform key mismatch");
  }
  verifyReferenceOutputs(directory, manifest.outputs, required);
}

/** Exact serialized key documents let the Python consumer verify JS keys without reformatting floating-point JSON. */
export function flagshipKeyDocuments(manifest) {
  const result = {
    linearKey: canonicalJson({ protocol: CACHE_PROTOCOL, domain: "A", fields: manifest.source }),
    canonicalKey: canonicalJson({ protocol: CACHE_PROTOCOL, domain: "B", fields: manifest.canonical })
  };
  for (const [prefix, linear] of [["source", manifest.linearKey], ["canonical", manifest.canonicalKey]]) {
    result[prefix + "Engine"] = canonicalJson({ protocol: CACHE_PROTOCOL, domain: "display", fields: { linear, transform: manifest.displayTransform } });
  }
  return result;
}

/** The hero's smallest intended change is 0.25 output pixels per frame.
 * A pose check may consume at most one quarter of that step; this is a
 * capture-identity tolerance, not a rendering quality threshold. */
export const FLAGSHIP_PAN_STEP_PX = 0.25;
const FLAGSHIP_POSE_TOLERANCE_PX = FLAGSHIP_PAN_STEP_PX / 4;

const vector3 = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
function unit3(value) {
  const length = Math.hypot(...value);
  return Number.isFinite(length) && length > 1e-6 ? value.map(x => x / length) : null;
}

/** Check the actual view from the completed frame, at the real output grid.
 * The old direction-dot epsilon could swallow all 2 pixels of a 32-frame
 * hero pan, and could not detect roll at all. Project the center and four
 * corners of the expected symmetric frustum with both near-plane points
 * (translation + orientation) and directions (orientation). Shift/FOV/aspect
 * have independent equality checks, so the shared shifted principal point
 * cancels out of the reprojection error. */
export function flagshipCameraAligned(camera, actualCam, grid) {
  const sameFloat = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.fround(a) === Math.fround(b);
  if (!Array.isArray(grid) || grid.length !== 2 || !grid.every(x => Number.isSafeInteger(x) && x > 0) ||
      !vector3(camera?.position) || !vector3(camera?.target) || !vector3(actualCam?.position) ||
      !camera.position.every((value, axis) => sameFloat(value, actualCam.position[axis])) ||
      !sameFloat(camera.fovDegrees, actualCam.fov) || !sameFloat(camera.near, actualCam.near) ||
      !sameFloat(camera.far, actualCam.far) || !sameFloat(grid[0] / grid[1], actualCam.aspect) ||
      camera.near <= 0 || camera.fovDegrees <= 0 || camera.fovDegrees >= 180) return false;
  const expectedShift = camera.shiftNdc ?? [0, 0];
  if (!Array.isArray(expectedShift) || expectedShift.length !== 2 || !Array.isArray(actualCam.shift) ||
      actualCam.shift.length !== 2 || !expectedShift.every((value, i) => sameFloat(value, actualCam.shift[i]))) return false;
  const m = actualCam.view;
  if (!Array.isArray(m) || m.length !== 16 || !m.every(Number.isFinite) ||
      m[3] !== 0 || m[7] !== 0 || m[11] !== 0 || m[15] !== 1) return false;
  const forward = unit3(camera.target.map((value, axis) => value - camera.position[axis]));
  const sourceUp = camera.up ?? [0, 1, 0];
  if (!forward || !vector3(sourceUp)) return false;
  const right = unit3(cross3(forward, sourceUp));
  if (!right) return false;
  const up = cross3(right, forward);
  const actualRight = [m[0], m[4], m[8]], actualUp = [m[1], m[5], m[9]], actualForward = [-m[2], -m[6], -m[10]];
  const [width, height] = grid;
  const focal = height / (2 * Math.tan(camera.fovDegrees * Math.PI / 360));
  if (!Number.isFinite(focal) || focal <= 0) return false;
  const projectedNearEnough = (value, position, px, py) => {
    const z = dot3(actualForward, value) - (position ? m[14] : 0);
    if (!(z > 0)) return false;
    const x = focal * (dot3(actualRight, value) + (position ? m[12] : 0)) / z;
    const y = focal * (dot3(actualUp, value) + (position ? m[13] : 0)) / z;
    return Math.hypot(x - px, y - py) <= FLAGSHIP_POSE_TOLERANCE_PX;
  };
  for (const [px, py] of [[0, 0], [-width / 2, -height / 2], [-width / 2, height / 2], [width / 2, -height / 2], [width / 2, height / 2]]) {
    const direction = forward.map((value, i) => value + (right[i] * px + up[i] * py) / focal);
    const point = camera.position.map((value, i) => value + camera.near * direction[i]);
    if (!projectedNearEnough(direction, false, px, py) || !projectedNearEnough(point, true, px, py)) return false;
  }
  return true;
}

export function flagshipLiveMeta({ sceneId, reference, camera, actual, signal, displayTransform, implementation, outputs, sampling }) {
  const actualCam = actual?.camera;
  if (actual?.viewFrame !== signal.view || !flagshipCameraAligned(camera, actualCam, signal.grid)) {
    throw new Error("INVALID: actual live camera/frame differs from reference pose");
  }
  const identity = { sceneId, pose: "original", resolution: signal.grid, camera,
    observed: { camera: actualCam, lighting: actual.lighting, photography: actual.photography, event: actual.event },
    viewFrame: actual.viewFrame, signal, displayTransform, implementation, outputs, sampling,
    referenceKeys: { linearKey: reference.linearKey, canonicalKey: reference.canonicalKey } };
  const identityJson = canonicalJson(identity);
  return { protocol: "eengine-flagship-live-v2", ...identity, identityJson, captureKey: contentHash(identityJson) };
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
