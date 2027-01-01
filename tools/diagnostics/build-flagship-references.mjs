import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { CACHE_PROTOCOL, FLAGSHIP_BINDING, canonicalKey, displayKey, flagshipKeyDocuments, flagshipRequest, sourceKey, verifyFlagshipInput, verifyFlagshipManifest, verifyFlagshipSeed, verifyReferenceOutputs } from "./lib/reference-cache.mjs";
import { engineDisplayTransform } from "./lib/engine-display.mjs";
import { encodePng } from "./lib/png.mjs";
import { blenderExe, blenderVersion } from "./oracles/t1-cycles/index.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SCRIPT = resolve(import.meta.dirname, "oracles/t1-cycles/render_flagship_refs.py");

const SCENES = {
  classroom: {
    blend: ".local/blender-sources/classroom/extracted/classroom/classroom.blend",
    sourceRoot: ".local/blender-sources/classroom/extracted/classroom",
    glb: ".local/blender-sources/classroom/classroom.source.glb",
    assetDir: ".local/assets/blender-classroom"
  },
  barcelona: {
    blend: ".local/blender-sources/barcelona/extracted/3d/pavillon_barcelone_v1.2.blend",
    sourceRoot: ".local/blender-sources/barcelona/extracted",
    glb: ".local/blender-sources/barcelona/barcelona.source.glb",
    assetDir: ".local/assets/blender-barcelona"
  },
  "lone-monk": {
    blend: ".local/blender-sources/lone-monk/lone-monk_cycles_and_exposure-node_demo.blend",
    sourceRoot: ".local/blender-sources/lone-monk",
    glb: ".local/blender-sources/lone-monk/lone-monk.source.glb",
    assetDir: ".local/assets/blender-lone-monk"
  }
};

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function runBlender(exe, args, timeoutMs) {
  const res = spawnSync(exe, args, {
    cwd: REPO_ROOT,
    stdio: "inherit",
    timeout: timeoutMs,
    windowsHide: true
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Blender exited ${res.status} (${args.slice(0, 6).join(" ")})`);
  }
}

async function main() {
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    scenes: { type: "string", default: "classroom,barcelona,lone-monk" },
    samples: { type: "string", default: "128" },
    seeds: { type: "string", default: "0,1" },
    "max-bounces": { type: "string", default: "8" },
    "timeout-ms": { type: "string", default: String(30 * 60_000) },
    "skip-render": { type: "boolean", default: false },
    "display-state": { type: "string" },
    "force-canonical": { type: "boolean", default: false },
    backend: { type: "string", default: "AUTO" },
    cpu: { type: "boolean", default: false }
  }
});

await buildFlagshipReferences(values);
}

export async function buildFlagshipReferences(values, {
  sceneRegistry = SCENES,
  referenceRoot = resolve(REPO_ROOT, ".local/validation/references"),
  calibrationPath = resolve(REPO_ROOT, ".local/diagnostics/t1-calibration.json")
} = {}) {
const sceneList = values.scenes.split(",").map(s => s.trim()).filter(Boolean);
const samples = Number(values.samples);
const maxBounces = Number(values["max-bounces"]);
const timeoutMs = Number(values["timeout-ms"]);
const exe = values["skip-render"] ? null : blenderExe(REPO_ROOT);
const bVer = blenderVersion(REPO_ROOT);
const calPath = calibrationPath;
const displayState = values["display-state"] ? JSON.parse(readFileSync(resolve(values["display-state"]), "utf8")) : { fixedExposure: 1, displayExposure: 1 };
const engineView = await engineDisplayTransform(REPO_ROOT, displayState);
const seedList = values.seeds.split(",").map(seed => Number(seed.trim()));
if (seedList.length < 2 || seedList.some(seed => !Number.isSafeInteger(seed) || seed < 0) || new Set(seedList).size !== seedList.length) throw new Error("Need distinct integer seeds");

const lock = values["skip-render"] ? { release() {} } : await acquireGpuLock({
  repoRoot: REPO_ROOT,
  owner: "R0.20-flagship-cycles",
  waitMs: 0,
  command: `build-flagship-references --scenes ${sceneList.join(",")} --samples ${samples}`
});

const summary = [];
try {
  for (const id of sceneList) {
    const spec = sceneRegistry[id];
    if (!spec) throw new Error(`Unknown flagship scene: ${id}`);
    const blendPath = resolve(REPO_ROOT, spec.blend);
    const sourceRoot = resolve(REPO_ROOT, spec.sourceRoot);
    const glbPath = resolve(REPO_ROOT, spec.glb);
    const infoPath = resolve(REPO_ROOT, spec.assetDir, "scene-info.json");
    const outDir = resolve(referenceRoot, id, "original");
    const snapshotPath = join(outDir, "source-snapshot.json");
    if (!existsSync(snapshotPath)) {
      throw new Error(`Missing source-snapshot.json for ${id}: run prepare.mjs first`);
    }
    mkdirSync(outDir, { recursive: true });

    const requests = Object.fromEntries(["source", "canonical"].map(mode => [mode, flagshipRequest({
      root: REPO_ROOT, sceneId: id, mode, blendPath, glbPath, infoPath, snapshotPath, calibrationPath: calPath,
      blender: bVer, samples, maxBounces, backend: values.cpu ? "CPU" : (values.backend ?? "AUTO")
    })]));
    const canonicalScript=requests.canonical.authoredWorldSky
      ? resolve(import.meta.dirname,"oracles/t1-cycles/render_flagship_authored_sky_refs.py")
      : requests.canonical.sourceMaterialContract
        ? resolve(import.meta.dirname,"oracles/t1-cycles/render_flagship_source_contract_refs.py") : SCRIPT;
    const requestPaths = {};
    for (const prefix of ["source", "canonical"]) {
      requestPaths[prefix] = join(outDir, `${prefix}_request.json`);
      writeFileSync(requestPaths[prefix], JSON.stringify(requests[prefix], null, 2));
    }
    const seedReady = (prefix, seed) => {
      if (prefix === "canonical" && values["force-canonical"]) return false;
      try { verifyFlagshipSeed(outDir, prefix, seed, requests[prefix]); return true; } catch { return false; }
    };
    const aggregateReady = prefix => {
      try {
        const meta = JSON.parse(readFileSync(join(outDir, `${prefix}_meta.json`), "utf8"));
        verifyFlagshipInput(meta.input, requests[prefix]);
        if (JSON.stringify(meta.seeds) !== JSON.stringify(seedList)) return false;
        verifyReferenceOutputs(outDir, meta.outputs, [`${prefix}_linear.f32`, ...seedList.map(seed => `${prefix}_s${seed}.f32`)]);
        return true;
      } catch { return false; }
    };
    if (!values["skip-render"]) {
      const cpuArg = values.cpu ? ["--cpu"] : ["--backend", values.backend];
      console.log(`\n========== [${id}] Rendering A / T1-source (${samples} spp x seeds ${values.seeds}) ==========`);
      for (const seed of seedList) {
        if (seedReady("source", seed)) {
          console.log(`[flagship-cycles] Reusing completed ${id} source seed=${seed}`);
          continue;
        }
        runBlender(
          exe,
          [
            "-b",
            blendPath,
            "--python-exit-code",
            "1",
            "--python",
            SCRIPT,
            "--",
            "--request",
            requestPaths.source,
            "--mode",
            "source",
            "--scene-id",
            id,
            "--out-dir",
            outDir,
            "--source-root",
            sourceRoot,
            "--scene-info",
            infoPath,
            "--calibration",
            calPath,
            "--samples",
            String(samples),
            "--seeds",
            values.seeds,
            "--single-seed",
            seed,
            "--max-bounces",
            String(maxBounces),
            ...cpuArg
          ],
          timeoutMs
        );
      }
      if (!aggregateReady("source")) runBlender(
        exe,
        [
          "-b",
          blendPath,
          "--python-exit-code",
          "1",
          "--python",
          SCRIPT,
          "--",
          "--request",
          requestPaths.source,
          "--mode",
          "source",
          "--scene-id",
          id,
          "--out-dir",
          outDir,
          "--scene-info",
          infoPath,
          "--calibration",
          calPath,
          "--samples",
          String(samples),
          "--seeds",
          values.seeds,
          "--finalize-only",
          "--max-bounces",
          String(maxBounces)
        ],
        timeoutMs
      );

      console.log(`\n========== [${id}] Rendering B / T1-canonical (${samples} spp x seeds ${values.seeds}) ==========`);
      for (const seed of seedList) {
        if (seedReady("canonical", seed)) {
          console.log(`[flagship-cycles] Reusing completed ${id} canonical seed=${seed}`);
          continue;
        }
        runBlender(
          exe,
          [
            "-b",
            "--factory-startup",
            "--python-exit-code",
            "1",
            "--python",
            canonicalScript,
            "--",
            "--request",
            requestPaths.canonical,
            "--mode",
            "canonical",
            "--scene-id",
            id,
            "--out-dir",
            outDir,
            "--glb",
            glbPath,
            "--scene-info",
            infoPath,
            "--calibration",
            calPath,
            "--samples",
            String(samples),
            "--seeds",
            values.seeds,
            "--single-seed",
            seed,
            "--max-bounces",
            String(maxBounces),
            ...cpuArg
          ],
          timeoutMs
        );
      }
      if (!aggregateReady("canonical")) runBlender(
        exe,
        [
          "-b",
          "--factory-startup",
          "--python-exit-code",
          "1",
          "--python",
          canonicalScript,
          "--",
          "--request",
          requestPaths.canonical,
          "--mode",
          "canonical",
          "--scene-id",
          id,
          "--out-dir",
          outDir,
          "--scene-info",
          infoPath,
          "--calibration",
          calPath,
          "--samples",
          String(samples),
          "--seeds",
          values.seeds,
          "--finalize-only",
          "--max-bounces",
          String(maxBounces)
        ],
        timeoutMs
      );
    }

    for (const prefix of ["source", "canonical"]) {
      for (const seed of seedList) verifyFlagshipSeed(outDir, prefix, seed, requests[prefix]);
      if (!aggregateReady(prefix)) throw new Error("UNVERIFIED: stale or incomplete " + prefix + " ensemble; no display-only re-signing");
    }
    const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8"));
    const sceneInfo = JSON.parse(readFileSync(infoPath, "utf8"));
    const sourceMeta = JSON.parse(readFileSync(join(outDir, "source_meta.json"), "utf8"));
    const canonicalMeta = JSON.parse(readFileSync(join(outDir, "canonical_meta.json"), "utf8"));

    // Generate matched engine-display PNGs (fixedExposure=1, toneMapping="engine") for A and B
    const w = sourceMeta.width;
    const h = sourceMeta.height;
    const derivedOutputs = {};
    for (const prefix of ["source", "canonical"]) {
      const f32Path = join(outDir, `${prefix}_linear.f32`);
      const raw = readFileSync(f32Path);
      const plane = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
      const rgba = engineView.apply(plane, w, h);
      const pngName = `${prefix}_engine_display.png`;
      const pngPath = join(outDir, pngName);
      writeFileSync(pngPath, encodePng(w, h, rgba));
      derivedOutputs[pngName] = { bytes: statSync(pngPath).size, sha256: sha256File(pngPath) };
    }

    const activeCam = sceneInfo.cameras.find(c => c.active);
    const sourceIdentity = {
      sourceHash: snapshot.sourceHash,
      externalFiles: sourceMeta.externalFiles,
      camera: {
        id: sourceMeta.camera,
        resolution: requests.source.resolution,
        pixelAspect: snapshot.identity.pixelAspect ?? [1, 1],
        cameraHash: snapshot.identity.cameraHash
      },
      lighting: snapshot.identity.lightHash,
      time: sourceMeta.sceneTime,
      input: sourceMeta.input,
      quality: {
        samplesPerSeed: sourceMeta.samplesPerSeed,
        seeds: sourceMeta.seeds,
        maxBounces: sourceMeta.maxBounces,
        denoise: false,
        adaptiveSampling: false,
        clamp: [0, 0],
        filterGlossy: 0,
        caustics: true
      },
      blender: sourceMeta.blenderVersion
    };
    const canonicalIdentity = {
      sceneHash: sceneInfo.cook.source.sha256,
      cameraHash: createHash("sha256").update(JSON.stringify(activeCam)).digest("hex"),
      input: canonicalMeta.input,
      quality: { ...requests.canonical.quality, seeds: canonicalMeta.seeds },
      blender: canonicalMeta.blenderVersion
    };

    const linKey = sourceKey(sourceIdentity);
    const canKey = canonicalKey(canonicalIdentity);
    const allOutputs = {
      ...sourceMeta.outputs,
      ...canonicalMeta.outputs,
      ...derivedOutputs
    };
    const manifest = {
      protocol: CACHE_PROTOCOL,
      bindingProtocol: FLAGSHIP_BINDING,
      displayTransform: engineView.info,
      sceneId: id,
      pose: "original",
      resolution: [w, h],
      blenderVersion: bVer,
      device: sourceMeta.device,
      recordedAt: new Date().toISOString(),
      snapshotHash: sha256File(snapshotPath),
      source: sourceIdentity,
      linearKey: linKey,
      canonical: canonicalIdentity,
      canonicalKey: canKey,
      displayKeys: {
        sourceOcio: displayKey(linKey, sourceMeta.viewSettings),
        sourceEngine: displayKey(linKey, engineView.info),
        canonicalOcio: displayKey(canKey, canonicalMeta.viewSettings),
        canonicalEngine: displayKey(canKey, engineView.info)
      },
      renderSeconds: {
        source: sourceMeta.totalRenderSeconds,
        canonical: canonicalMeta.totalRenderSeconds
      },
      noiseFloor: {
        source: sourceMeta.noiseFloor,
        canonical: canonicalMeta.noiseFloor
      },
      hasSourceCompositor: sourceMeta.hasSourceCompositor,
      outputs: allOutputs,
      verified: true
    };
    manifest.keyDocuments = flagshipKeyDocuments(manifest);
    verifyFlagshipManifest(outDir, manifest);
    writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    const totalBytes = Object.values(allOutputs).reduce((s, r) => s + r.bytes, 0);
    summary.push({
      scene: id,
      resolution: [w, h],
      device: sourceMeta.device,
      sourceSec: sourceMeta.totalRenderSeconds,
      canonicalSec: canonicalMeta.totalRenderSeconds,
      sourceNoiseRelPct: sourceMeta.noiseFloor.relRmsePct,
      canonicalNoiseRelPct: canonicalMeta.noiseFloor.relRmsePct,
      totalMiB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
      manifestPath: join(outDir, "manifest.json")
    });
  }
} finally {
  lock.release();
}

console.log("\n========== FLAGSHIP REFERENCES SUMMARY ==========");
console.log(JSON.stringify(summary, null, 2));
return summary;

}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  await main();
}
