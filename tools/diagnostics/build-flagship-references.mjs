import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { acquireGpuLock } from "../ecp/gpu-lock.mjs";
import { CACHE_PROTOCOL, canonicalKey, displayKey, sourceKey } from "./lib/reference-cache.mjs";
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

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    scenes: { type: "string", default: "classroom,barcelona,lone-monk" },
    samples: { type: "string", default: "128" },
    seeds: { type: "string", default: "0,1" },
    "max-bounces": { type: "string", default: "8" },
    "timeout-ms": { type: "string", default: String(30 * 60_000) },
    "skip-render": { type: "boolean", default: false },
    "force-canonical": { type: "boolean", default: false },
    backend: { type: "string", default: "AUTO" },
    cpu: { type: "boolean", default: false }
  }
});

const sceneList = values.scenes.split(",").map(s => s.trim()).filter(Boolean);
const samples = Number(values.samples);
const maxBounces = Number(values["max-bounces"]);
const timeoutMs = Number(values["timeout-ms"]);
const exe = blenderExe(REPO_ROOT);
const bVer = blenderVersion(REPO_ROOT);
const calPath = resolve(REPO_ROOT, ".local/diagnostics/t1-calibration.json");
const engineView = await engineDisplayTransform(REPO_ROOT, { fixedExposure: 1, displayExposure: 1 });

const lock = await acquireGpuLock({
  repoRoot: REPO_ROOT,
  owner: "R0.20-flagship-cycles",
  waitMs: 0,
  command: `build-flagship-references --scenes ${sceneList.join(",")} --samples ${samples}`
});

const summary = [];
try {
  for (const id of sceneList) {
    const spec = SCENES[id];
    if (!spec) throw new Error(`Unknown flagship scene: ${id}`);
    const blendPath = resolve(REPO_ROOT, spec.blend);
    const sourceRoot = resolve(REPO_ROOT, spec.sourceRoot);
    const glbPath = resolve(REPO_ROOT, spec.glb);
    const infoPath = resolve(REPO_ROOT, spec.assetDir, "scene-info.json");
    const outDir = resolve(REPO_ROOT, ".local/validation/references", id, "original");
    const snapshotPath = join(outDir, "source-snapshot.json");
    if (!existsSync(snapshotPath)) {
      throw new Error(`Missing source-snapshot.json for ${id}: run prepare.mjs first`);
    }
    mkdirSync(outDir, { recursive: true });

    if (!values["skip-render"]) {
      const cpuArg = values.cpu ? ["--cpu"] : ["--backend", values.backend];
      const seedList = values.seeds.split(",").map(s => s.trim()).filter(Boolean);
      const currentGlbHash = existsSync(glbPath) ? sha256File(glbPath) : null;
      const currentInfoHash = existsSync(infoPath) ? sha256File(infoPath) : null;
      const seedReady = (prefix, seed) => {
        if (prefix === "canonical" && values["force-canonical"]) return false;
        const metaFp = join(outDir, `${prefix}_s${seed}_meta.json`);
        const f32Fp = join(outDir, `${prefix}_s${seed}.f32`);
        if (!existsSync(metaFp) || !existsSync(f32Fp)) return false;
        try {
          const sm = JSON.parse(readFileSync(metaFp, "utf8"));
          const expected = sm.outputs?.[`${prefix}_s${seed}.f32`];
          if (prefix === "canonical") {
            if (!sm.canonicalGlbSha256 || sm.canonicalGlbSha256 !== currentGlbHash) return false;
            if (!sm.sceneInfoSha256 || sm.sceneInfoSha256 !== currentInfoHash) return false;
          }
          return (
            sm.samplesPerSeed === samples &&
            sm.maxBounces === maxBounces &&
            expected &&
            statSync(f32Fp).size === expected.bytes
          );
        } catch {
          return false;
        }
      };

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
            SCRIPT,
            "--",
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
      runBlender(
        exe,
        [
          "-b",
          "--factory-startup",
          "--python-exit-code",
          "1",
          "--python",
          SCRIPT,
          "--",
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
        id: activeCam.id,
        resolution: sceneInfo.resolution,
        pixelAspect: sceneInfo.pixelAspect ?? [1, 1],
        cameraHash: snapshot.identity.cameraHash
      },
      lighting: snapshot.identity.lightHash,
      time: 0,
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
      cameraHash: snapshot.identity.cameraHash,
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
