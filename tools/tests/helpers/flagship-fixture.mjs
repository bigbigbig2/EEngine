import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonicalJson, contentHash } from "../../../engine/tools/asset-compiler-store.mjs";
import { encodePng } from "../../diagnostics/lib/png.mjs";
import { CACHE_PROTOCOL, FLAGSHIP_BINDING, canonicalKey, displayKey, flagshipKeyDocuments, flagshipLiveMeta,
  flagshipRequest, referenceFile, sourceKey } from "../../diagnostics/lib/reference-cache.mjs";

const ROOT = resolve(import.meta.dirname, "../../..");

/** Known-answer CPU files in the exact producer schemas; this fixture does not represent a GPU capture. */
export function flagshipFixture(directory, { infoPath = join(directory, "scene-info.json"), snapshotPath = join(directory, "source-snapshot.json") } = {}) {
  mkdirSync(directory, { recursive: true });
  mkdirSync(dirname(infoPath), { recursive: true });
  mkdirSync(dirname(snapshotPath), { recursive: true });
  const sceneId = "classroom";
  const camera = { id: "renderCam", active: true, position: [0, 1, 3], target: [0, 1, 0], near: 0.1, far: 100, fovDegrees: 50, shiftNdc: [0, 0] };
  const paths = { blendPath: join(directory, "fixture.blend"), glbPath: join(directory, "fixture.glb"), infoPath,
    snapshotPath, calibrationPath: join(directory, "calibration.json") };
  writeFileSync(paths.blendPath, "blend-input");
  writeFileSync(paths.glbPath, "glb-input");
  writeFileSync(paths.calibrationPath, '{"scale":{"point":1}}');
  const info = { sceneId, resolution: [16, 16], pixelAspect: [1, 1], cameras: [camera], world: { kind: "background", strength: 0 },
    sun: null, lights: [{ type: "point", intensity: 1 }], viewSettings: { viewTransform: "Standard", exposure: 0 },
    cook: { source: { sha256: referenceFile(paths.glbPath).sha256 } } };
  const snapshot = { protocol: "eengine-source-snapshot-v1", sourceHash: referenceFile(paths.blendPath).sha256,
    exporterHash: "a".repeat(64), identity: { resolution: [16, 16], cameraId: camera.id, cameraHash: "c".repeat(64), lightHash: "d".repeat(64) } };
  writeFileSync(infoPath, JSON.stringify(info));
  writeFileSync(snapshotPath, JSON.stringify(snapshot));
  const texture = join(directory, "source-texture.bin");
  const environment = join(directory, "canonical-environment.bin");
  writeFileSync(texture, "texture-a");
  writeFileSync(environment, "environment-a");
  const dependencies = { source: [referenceFile(texture)], canonical: [referenceFile(environment)] };
  const requests = Object.fromEntries(["source", "canonical"].map(mode => [mode, flagshipRequest({
    root: ROOT, ...paths, sceneId, mode, blender: "5.3.0", samples: 128, maxBounces: 8
  })]));
  const linear = Buffer.from(new Float32Array(16 * 16 * 3).fill(0.5).buffer);
  const display = encodePng(16, 16, new Uint8Array(16 * 16 * 4).fill(255));
  const outputs = {};
  const recordOutput = name => {
    const { bytes, sha256 } = referenceFile(join(directory, name));
    outputs[name] = { bytes, sha256 };
  };
  const inputs = {};
  for (const prefix of ["source", "canonical"]) {
    inputs[prefix] = { request: requests[prefix], dependencies: dependencies[prefix] };
    for (const seed of [0, 1]) {
      const filename = `${prefix}_s${seed}.f32`;
      writeFileSync(join(directory, filename), linear);
      recordOutput(filename);
      writeFileSync(join(directory, `${prefix}_s${seed}_meta.json`), JSON.stringify({
        protocol: "eengine-flagship-cycles-seed-v1", mode: prefix, sceneId, seed,
        samplesPerSeed: 128, maxBounces: 8, width: 16, height: 16, blenderVersion: "5.3.0",
        settings: { samples: 128, seed, max_bounces: 8, use_denoising: false, use_adaptive_sampling: false,
          sample_clamp_direct: 0, sample_clamp_indirect: 0, blur_glossy: 0, caustics_reflective: true, caustics_refractive: true },
        input: { request: { ...requests[prefix], seed }, dependencies: dependencies[prefix] },
        outputs: { [filename]: outputs[filename] }
      }));
    }
    writeFileSync(join(directory, `${prefix}_linear.f32`), linear);
    writeFileSync(join(directory, `${prefix}_engine_display.png`), display);
    recordOutput(`${prefix}_linear.f32`);
    recordOutput(`${prefix}_engine_display.png`);
    writeFileSync(join(directory, `${prefix}_meta.json`), JSON.stringify({
      protocol: "eengine-flagship-cycles-v1", mode: prefix, sceneId, width: 16, height: 16,
      camera: camera.id, blenderVersion: "5.3.0", samplesPerSeed: 128, seeds: [0, 1], maxBounces: 8,
      input: inputs[prefix], sceneTime: { frame: 0 }, externalFiles: [], device: "CPU-known-answer-fixture",
      viewSettings: { viewTransform: "Standard", exposure: 0 }, totalRenderSeconds: 0,
      noiseFloor: { relRmsePct: 0 }, hasSourceCompositor: false,
      outputs: Object.fromEntries([`${prefix}_s0.f32`, `${prefix}_s1.f32`, `${prefix}_linear.f32`].map(name => [name, outputs[name]]))
    }));
  }
  const source = { sourceHash: snapshot.sourceHash, externalFiles: [texture], camera: { id: camera.id }, lighting: snapshot.identity.lightHash,
    time: { frame: 0 }, blender: "5.3.0", input: inputs.source, quality: { ...requests.source.quality, seeds: [0, 1] } };
  const canonical = { sceneHash: info.cook.source.sha256, cameraHash: snapshot.identity.cameraHash, blender: "5.3.0",
    input: inputs.canonical, quality: { ...requests.canonical.quality, seeds: [0, 1] } };
  const transform = { exposure: 1, toneMapping: "engine", lutHash: "e".repeat(64), implementationHash: "f".repeat(64), rcasStrength: 0 };
  const manifest = { protocol: CACHE_PROTOCOL, bindingProtocol: FLAGSHIP_BINDING, sceneId, pose: "original", resolution: [16, 16],
    source, canonical, linearKey: sourceKey(source), canonicalKey: canonicalKey(canonical), displayTransform: transform,
    displayKeys: {}, outputs, verified: true };
  manifest.displayKeys = { sourceEngine: displayKey(manifest.linearKey, transform), canonicalEngine: displayKey(manifest.canonicalKey, transform) };
  manifest.keyDocuments = flagshipKeyDocuments(manifest);
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest));
  const liveF32 = join(directory, "live_linear.f32");
  const livePng = join(directory, "live_engine_display.png");
  writeFileSync(liveF32, linear);
  writeFileSync(livePng, display);
  const meta = flagshipLiveMeta({ sceneId, reference: manifest, camera,
    actual: { viewFrame: 5, camera: { position: camera.position, view: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1, -3, 1],
      fov: camera.fovDegrees, shift: [0, 0], aspect: 1, near: camera.near, far: camera.far },
      lighting: { source: "authored" }, photography: { auto: false, fixed: 1 }, event: 5 },
    signal: { name: "physical_composite", grid: [16, 16], view: 5, frame: 8, ownerFrame: 4, stage: "physical.composite", serial: 9, units: "linear-rec709-cdm2" },
    displayTransform: transform, implementation: { head: "1".repeat(40), dirtyHash: "2".repeat(64) }, sampling: { settleFrames: 16, dt: 1 / 60 },
    outputs: { "live_linear.f32": referenceFile(liveF32), "live_engine_display.png": referenceFile(livePng) } });
  const liveMeta = join(directory, "live_meta.json");
  writeFileSync(liveMeta, JSON.stringify(meta));
  return { directory, sceneId, paths, texture, environment, info, snapshot, requests, inputs, manifest, meta, liveF32, livePng, liveMeta,
    resealLive(value) {
      const { protocol, captureKey, identityJson, ...identity } = value;
      const text = canonicalJson(identity);
      writeFileSync(liveMeta, JSON.stringify({ protocol, ...identity, identityJson: text, captureKey: contentHash(text) }));
    },
    readMeta() { return JSON.parse(readFileSync(liveMeta, "utf8")); }
  };
}
