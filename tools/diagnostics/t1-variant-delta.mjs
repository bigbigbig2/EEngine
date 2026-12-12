#!/usr/bin/env node
// Fixed-seed single-variable T1 reference variant comparator (refactoring plan V2 §2.9 R0-2 / Q14).
//   node tools/diagnostics/t1-variant-delta.mjs <baseline-compare-dir> <variant-compare-dir>
//        --axis <caustics|diffuse|glossy|transmission> [--noise <seed-noise.json>] [--glass] [--out file.json]
//
// Verifies that `baseline` and `variant` share the exact same sceneHash, camera, Blender version, samples, and seed,
// and that ONLY the requested single axis changed (`caustics`, or `maxBounces` + the single named lobe cap).
// Reports per-channel RGB relative MAD and luminance ratio; when `--noise` (output of `t1-seed-noise.mjs`) is given,
// classifies whether the single-variable delta falls within the dual-seed noise floor or reveals a truncation/caustic gap.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { REPO_ROOT } from "./browser/session.mjs";
import { seedNoise } from "./t1-seed-noise.mjs";
import { combine, exitCodeFor } from "./verdict.mjs";

const AXES = new Set(["caustics", "diffuse", "glossy", "transmission", "all-lobes"]);

function loadRef(cyclesEntry) {
  if (!cyclesEntry?.dir) {
    throw new Error("missing cycles cache directory");
  }
  const dir = resolve(cyclesEntry.dir);
  const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
  const { camera } = JSON.parse(readFileSync(join(dir, "scene.json"), "utf8"));
  if (!camera?.viewMatrix || !camera.projectionMatrix || camera.width !== meta.width || camera.height !== meta.height) {
    throw new Error("missing camera or mismatched image dimensions");
  }
  const plane = meta.planes?.main?.combined;
  const rec = meta.outputs?.[plane?.file];
  const bytes = readFileSync(join(dir, plane.file));
  if (
    plane?.components !== 3 ||
    bytes.length !== camera.width * camera.height * 3 * 4 ||
    bytes.length !== rec?.bytes ||
    createHash("sha256").update(bytes).digest("hex") !== rec.sha256
  ) {
    throw new Error("invalid main.combined dimensions or sha256 digest");
  }
  return {
    dir,
    sceneHash: basename(dirname(dir)),
    camera,
    meta,
    rgb: new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)
  };
}

function stripAllowedAxis(meta, axis) {
  const { renderSeconds: _rs, outputs: _out, planes: _pl, ...cfg } = structuredClone(meta);
  if (axis === "caustics") {
    delete cfg.caustics;
    if (cfg.settings) {
      delete cfg.settings.caustics_reflective;
      delete cfg.settings.caustics_refractive;
    }
  } else if (axis === "all-lobes") {
    delete cfg.maxBounces;
    delete cfg.lobeBounces;
    if (cfg.settings) {
      delete cfg.settings.max_bounces;
      delete cfg.settings.diffuse_bounces;
      delete cfg.settings.glossy_bounces;
      delete cfg.settings.transmission_bounces;
    }
  } else {
    delete cfg.maxBounces;
    delete cfg.lobeBounces;
    if (cfg.settings) {
      delete cfg.settings.max_bounces;
      delete cfg.settings[`${axis}_bounces`];
    }
  }
  return cfg;
}

export function compareSingleVariableVariant(baseEntry, varEntry, { axis, dualSeedRelMad = null } = {}) {
  try {
    if (!AXES.has(axis)) {
      throw new Error(`unknown axis '${axis}'`);
    }
    const base = loadRef(baseEntry);
    const vari = loadRef(varEntry);
    if (base.dir === vari.dir) {
      throw new Error("baseline and variant point to the same cache directory");
    }
    if (base.sceneHash !== vari.sceneHash || !isDeepStrictEqual(base.camera, vari.camera)) {
      throw new Error("sceneHash or camera differs between baseline and variant");
    }
    if (base.meta.seed !== vari.meta.seed) {
      throw new Error(`seed differs (${base.meta.seed} vs ${vari.meta.seed}); single-variable comparison requires fixed seed`);
    }
    if (!isDeepStrictEqual(stripAllowedAxis(base.meta, axis), stripAllowedAxis(vari.meta, axis))) {
      throw new Error(`settings differ outside allowed axis '${axis}'`);
    }
    if (axis === "caustics") {
      if (Boolean(base.meta.caustics) === Boolean(vari.meta.caustics)) {
        throw new Error("caustics flag did not change between baseline and variant");
      }
    } else if (axis === "all-lobes") {
      for (const lobe of ["diffuse", "glossy", "transmission"]) {
        const bCap = base.meta.settings?.[`${lobe}_bounces`];
        const vCap = vari.meta.settings?.[`${lobe}_bounces`];
        if (!(typeof bCap === "number" && typeof vCap === "number" && vCap > bCap)) {
          throw new Error(`${lobe}_bounces was not raised (${bCap} -> ${vCap})`);
        }
      }
    } else {
      const bCap = base.meta.settings?.[`${axis}_bounces`];
      const vCap = vari.meta.settings?.[`${axis}_bounces`];
      if (!(typeof bCap === "number" && typeof vCap === "number" && vCap > bCap)) {
        throw new Error(`${axis}_bounces was not raised (${bCap} -> ${vCap})`);
      }
    }

    const diff = seedNoise(base.rgb, vari.rgb);
    let vsNoiseFloor = null;
    if (Array.isArray(dualSeedRelMad) && dualSeedRelMad.length === 3) {
      const perChannel = diff.relMad.map((v, c) => ({
        variantRelMad: v,
        seedNoiseRelMad: dualSeedRelMad[c],
        ratioToSeedNoise: dualSeedRelMad[c] > 0 && v !== null ? +(v / dualSeedRelMad[c]).toFixed(4) : null,
        withinSeedNoise: v !== null && dualSeedRelMad[c] !== null ? v <= dualSeedRelMad[c] : null
      }));
      const withinAll = perChannel.every((c) => c.withinSeedNoise === true);
      vsNoiseFloor = {
        withinSeedNoiseFloor: withinAll,
        classification:
          axis === "caustics"
            ? withinAll
              ? "caustics below dual-seed noise floor"
              : "measurable caustic transport contribution (caustic-gap decomposition)"
            : withinAll
              ? "within dual-seed noise floor (no bounce-cap truncation detected)"
              : "exceeds dual-seed noise floor (register reference truncation gap)",
        perChannel
      };
    }

    return {
      status: "PASS",
      axis,
      seed: base.meta.seed,
      samples: base.meta.samples,
      baselineSetting:
        axis === "caustics"
          ? { caustics: base.meta.caustics }
          : axis === "all-lobes"
            ? { maxBounces: base.meta.maxBounces, lobeBounces: base.meta.lobeBounces }
            : { maxBounces: base.meta.maxBounces, [`${axis}_bounces`]: base.meta.settings?.[`${axis}_bounces`] },
      variantSetting:
        axis === "caustics"
          ? { caustics: vari.meta.caustics }
          : axis === "all-lobes"
            ? { maxBounces: vari.meta.maxBounces, lobeBounces: vari.meta.lobeBounces }
            : { maxBounces: vari.meta.maxBounces, [`${axis}_bounces`]: vari.meta.settings?.[`${axis}_bounces`] },
      ...diff,
      vsNoiseFloor,
      dirs: [base.dir, vari.dir]
    };
  } catch (error) {
    return { status: "INVALID", axis, reason: error.message };
  }
}

function main() {
  const argv = process.argv.slice(2);
  let dirA = null, dirB = null, axis = null, noisePath = null, outPath = null, useGlass = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--axis") {
      axis = argv[++i];
    } else if (a === "--noise") {
      noisePath = resolve(argv[++i]);
    } else if (a === "--glass") {
      useGlass = true;
    } else if (a === "--out") {
      outPath = resolve(argv[++i]);
    } else if (!dirA) {
      dirA = resolve(a);
    } else if (!dirB) {
      dirB = resolve(a);
    } else {
      throw new Error(`unknown argument '${a}'`);
    }
  }
  if (!dirA || !dirB || !axis) {
    throw new Error("usage: t1-variant-delta.mjs <baseline-dir> <variant-dir> --axis <caustics|diffuse|glossy|transmission> [--noise seed-noise.json] [--glass] [--out file.json]");
  }
  const summaries = [dirA, dirB].map((d) => JSON.parse(readFileSync(join(d, "summary.json"), "utf8")));
  const noiseDoc = noisePath ? JSON.parse(readFileSync(noisePath, "utf8")) : null;
  const ids = new Set(summaries[1].requested ?? summaries[1].poses.map((p) => p.id));
  const field = useGlass ? "cyclesGlass" : "cycles";
  const poses = {};
  for (const id of ids) {
    const basePose = summaries[0].poses.find((p) => p.id === id);
    const varPose = summaries[1].poses.find((p) => p.id === id);
    if (!basePose || !varPose) {
      poses[id] = { status: "UNCOVERED", reason: "missing pose in baseline or variant" };
    } else if (basePose.error || varPose.error || !basePose[field]?.dir || !varPose[field]?.dir) {
      poses[id] = { status: "INVALID", reason: `invalid ${field} reference` };
    } else {
      poses[id] = compareSingleVariableVariant(basePose[field], varPose[field], {
        axis,
        dualSeedRelMad: noiseDoc?.poses?.[id]?.relMad ?? null
      });
    }
  }
  const status = combine(Object.values(poses).map((p) => p.status));
  const summary = {
    protocol: "eengine-r0-t1-variant-delta-v1",
    axis,
    target: field,
    runs: [dirA, dirB],
    noiseSource: noisePath,
    status,
    poses
  };
  const out = outPath ?? resolve(REPO_ROOT, ".local/validation", `r0b-t1-variant-${axis}-${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ stage: "done", axis, target: field, status, poses, out }));
  process.exitCode = exitCodeFor(status);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main();
}
