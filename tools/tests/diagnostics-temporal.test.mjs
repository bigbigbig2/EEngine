// Render diagnostics v3 D3: temporal detector self-calibration on synthetic frames.
import test from "node:test";
import assert from "node:assert/strict";
import { temporalWitness, detectMotionShimmer, applySyntheticUnsharpHalo, attributeTemporalRegion, convergenceCurve, detectFlicker, detectSharpness, detectTemporalError, disocclusionBand, measureSlantedEdgeIso12233 } from "../diagnostics/detectors/temporal.mjs";
import { parseVideoArgs } from "../diagnostics/video-parity.mjs";

const W = 160, H = 120, N = W * H;

test("AOV readback keeps identity without retaining encoded frame payloads", async () => {
  const { captureChannels } = await import("../diagnostics/browser/session.mjs");
  const floats = Buffer.alloc(8);
  floats.writeFloatLE(0.5, 0);
  floats.writeFloatLE(2, 4);
  const ids = Buffer.alloc(8);
  ids.writeUInt32LE(0xfedcba98, 0);
  ids.writeUInt32LE(7, 4);
  const res = { viewFrame: 9, frameCount: 17, channels: {
    depth_linear: { available: true, width: 2, height: 1, dtype: "float32", dataBase64: floats.toString("base64") },
    instance_id: { available: true, width: 2, height: 1, dtype: "uint32", dataBase64: ids.toString("base64") }
  } };
  const session = { ecp: async () => res };
  const channels = await captureChannels(session, ["depth_linear", "instance_id", "missing"]);
  assert.deepEqual([...channels.depth_linear.data], [0.5, 2]);
  assert.deepEqual([...channels.instance_id.words], [0xfedcba98, 7]);
  for (const channel of Object.values(channels)) assert.deepEqual(channel.meta, { viewFrame: 9, frameCount: 17 });
});

test("flagship readback transports one plane at a time and keeps each observed frame", async () => {
  const { captureHeroChannels } = await import("../diagnostics/lib/hero-baseline.mjs");
  const calls = [];
  const session = { ecp: async (_domain, _action, args) => {
    assert.equal(args.channels.length, 1);
    const name = args.channels[0];
    calls.push(name);
    return { viewFrame: calls.length, frameCount: 30 + calls.length, channels: {} };
  } };
  const captured = await captureHeroChannels(session);
  assert.deepEqual(calls, ["physical_composite", "velocity", "instance_id", "depth_linear"]);
  assert.deepEqual(Object.values(captured).map(({ meta }) => meta.viewFrame), [1, 2, 3, 4]);
});

test("R0.30 hero camera rejects frozen subpixel pan and accepts all actual requested poses", async () => {
  const { originalPath, heroCameraAligned } = await import("../diagnostics/lib/hero-baseline.mjs");
  const grid = [1920, 1080];
  const camera = { id: "renderCam", active: true, position: [0, 1, 3], target: [0, 1, 0],
    up: [0, 1, 0], fovDegrees: 50, shiftNdc: [0, 0], near: 0.1, far: 100 };
  const path = originalPath("classroom", camera, grid[1], 32);
  assert.equal(path.length, 32);
  const actualOf = sample => {
    const dx = sample.target[0] - camera.position[0], dz = sample.target[2] - camera.position[2];
    const length = Math.hypot(dx, dz), fx = dx / length, fz = dz / length;
    const rx = -fz, rz = fx, zx = -fx, zz = -fz;
    return { position: camera.position, view: [rx, 0, zx, 0, 0, 1, 0, 0, rz, 0, zz, 0, -3 * rz, -1, -3 * zz, 1].map(Math.fround),
      fov: camera.fovDegrees, shift: camera.shiftNdc, near: camera.near, far: camera.far, aspect: grid[0] / grid[1] };
  };
  const frozen = actualOf(path[0]);
  for (const [index, sample] of path.entries()) {
    assert.equal(heroCameraAligned(camera, sample, actualOf(sample), grid), true, "expected pose " + index);
    assert.equal(heroCameraAligned(camera, sample, frozen, grid), index === 0, "frozen pose " + index);
  }
  const staleTranslation = { ...frozen, view: [...frozen.view] };
  staleTranslation.view[12] += 0.01;
  assert.equal(heroCameraAligned(camera, path[0], staleTranslation, grid), false);
});

/** Deterministic textured scene: grey walls with a red panel and fine stripes. */
function scene({ shift = 0, red = 1 } = {}) {
  const hdr = new Float32Array(N * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    const base = 0.3 + 0.15 * ((Math.floor((x + shift) / 3) + Math.floor(y / 3)) % 2);
    hdr[i * 3] = hdr[i * 3 + 1] = hdr[i * 3 + 2] = base;
    if (x >= 40 + shift && x < 80 + shift && y >= 30 && y < 90) { hdr[i * 3] = 0.8 * red; hdr[i * 3 + 1] = 0.06; hdr[i * 3 + 2] = 0.05; }
  }
  return hdr;
}

function noise(hdr, amp, seed = 1) {
  let s = seed;
  const out = Float32Array.from(hdr);
  for (let i = 0; i < out.length; i++) { s = (s * 1103515245 + 12345) >>> 0; out[i] *= 1 + amp * ((s / 2 ** 32) * 2 - 1); }
  return out;
}

function blur(hdr, r) {
  const out = new Float32Array(hdr.length);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) {
    let s = 0, k = 0;
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      const xx = Math.min(W - 1, Math.max(0, x + dx)), yy = Math.min(H - 1, Math.max(0, y + dy));
      s += hdr[(yy * W + xx) * 3 + c]; k++;
    }
    out[(y * W + x) * 3 + c] = s / k;
  }
  return out;
}

const truth = scene();

test("zero false alarm: identical and TAA-jitter-level noise produce no temporal error", () => {
  const same = detectTemporalError({ width: W, height: H, live: truth, settled: truth }).metrics;
  assert.equal(same.errAreaFraction, 0);
  assert.equal(same.maxComponentPx, 0);
  const jitter = detectTemporalError({ width: W, height: H, live: noise(truth, 0.04), settled: truth }).metrics;
  assert.equal(jitter.maxComponentPx, 0, "4 % per-pixel noise is below the luma/chroma thresholds");
});

test("red smear injection: a trailing red ghost is reported as smear and its area grows with the trail", () => {
  let prev = -1;
  for (const trail of [6, 12, 20]) {
    const live = Float32Array.from(truth);
    for (let y = 30; y < 90; y++) for (let x = 80; x < 80 + trail; x++) {
      const i = y * W + x;
      live[i * 3] = 0.5 * live[i * 3] + 0.4; live[i * 3 + 1] *= 0.5; live[i * 3 + 2] *= 0.5; // red history bleeding right
    }
    const r = detectTemporalError({ width: W, height: H, live, settled: truth });
    assert.ok(r.metrics.smearMaxComponentPx > prev, `trail ${trail}: smear ${r.metrics.smearMaxComponentPx}`);
    assert.equal(r.findings[0].kind, "temporal-smear");
    prev = r.metrics.smearMaxComponentPx;
  }
});

test("disocclusion band: errors next to a silhouette are reported separately, not as ghosting", () => {
  const dist = new Float32Array(N).fill(5);
  for (let y = 0; y < H; y++) for (let x = 0; x < 60; x++) dist[y * W + x] = 2; // near object left of x = 60
  const vel = new Float32Array(N * 2);
  for (let i = 0; i < N; i++) vel[i * 2] = 4;
  const { band } = disocclusionBand(W, H, dist, vel);
  assert.equal(band[50 * W + 62], 1);
  assert.equal(band[50 * W + 100], 0);
  const live = Float32Array.from(truth);
  for (let y = 0; y < H; y++) for (let x = 58; x < 63; x++) for (let c = 0; c < 3; c++) live[(y * W + x) * 3 + c] = 0.02;
  const r = detectTemporalError({ width: W, height: H, live, settled: truth, band }).metrics;
  assert.equal(r.maxComponentPx, 0);
  assert.ok(r.disocclusionErrFraction > 0);
});

test("sharpness: blur radius lowers the live/settled Laplacian ratio monotonically", () => {
  let prev = 2;
  assert.ok(Math.abs(detectSharpness({ width: W, height: H, live: truth, settled: truth }).metrics.sharpRatioMedian - 1) < 1e-6);
  for (const r of [1, 2, 3]) {
    const m = detectSharpness({ width: W, height: H, live: blur(truth, r), settled: truth }).metrics;
    assert.ok(m.sharpRatioMedian < prev, `r=${r}: ${m.sharpRatioMedian}`);
    prev = m.sharpRatioMedian;
  }
  assert.ok(prev < 0.5);
});

test("sharpness: a pure brightness change is not read as blur", () => {
  const dim = truth.map((v) => v * 0.3);
  const m = detectSharpness({ width: W, height: H, live: dim, settled: truth }).metrics;
  assert.ok(m.sharpRatioMedian > 0.8, `gain-only change read as blur: ${m.sharpRatioMedian}`);
});

test("flicker: alternating pixels are found, steady noise-free frames are silent", () => {
  const still = detectFlicker({ width: W, height: H, frames: [truth, truth, truth, truth] }).metrics;
  assert.equal(still.flickerFraction, 0);
  const frames = [0, 1, 2, 3, 4, 5].map((k) => {
    const f = Float32Array.from(truth);
    for (let y = 10; y < 16; y++) for (let x = 100; x < 106; x++) for (let c = 0; c < 3; c++) f[(y * W + x) * 3 + c] *= k % 2 ? 2.5 : 0.4;
    return f;
  });
  const m = detectFlicker({ width: W, height: H, frames }).metrics;
  assert.equal(m.flickerMaxComponentPx, 36);
});

test("convergence: first checkpoint under epsilon is reported", () => {
  const cps = [1, 4, 16].map((frame) => ({ frame, hdr: frame < 16 ? scene({ red: 0.2 }) : truth }));
  const c = convergenceCurve(cps, truth, W, H);
  assert.equal(c.metrics.framesToConverge, 16);
  assert.ok(c.curve[0].errAreaFraction > c.curve[2].errAreaFraction);
});

test("attribution: TAA-only smear vs upstream diffuse lag", () => {
  const mask = new Uint8Array(N);
  for (let y = 30; y < 40; y++) for (let x = 80; x < 90; x++) mask[y * W + x] = 1;
  const bbox = [80, 30, 89, 39];
  const flat = (v) => new Float32Array(N * 3).fill(v);
  const settled = { post: flat(0.4), pre: flat(0.4), diffuse: flat(0.2), specular: flat(0.05), local: flat(0) };
  const taa = attributeTemporalRegion(mask, W, bbox, { ...settled, post: flat(0.8) }, settled);
  assert.equal(taa.owner, "temporal/taa-history");
  const gi = attributeTemporalRegion(mask, W, bbox, { post: flat(0.7), pre: flat(0.7), diffuse: flat(0.5), specular: flat(0.05), local: flat(0) }, settled);
  assert.equal(gi.owner, "gi/diffuse-lag");
  assert.equal(gi.shares["gi/diffuse-lag"], 1);
});

test("ISO 12233 slanted-edge MTF50 & Overshoot: separates true sharpness from unsharp halo ringing", () => {
  const ew = 96, eh = 160;
  const edge = new Float32Array(ew * eh);
  const slope = Math.tan((5 * Math.PI) / 180);
  for (let y = 0; y < eh; y++) {
    for (let x = 0; x < ew; x++) {
      let s = 0;
      for (let sy = 0; sy < 8; sy++) {
        const ex = ew * 0.5 + (y + (sy + 0.5) / 8 - eh * 0.5) * slope;
        for (let sx = 0; sx < 8; sx++) s += x + (sx + 0.5) / 8 >= ex ? 1.2 : 0.15;
      }
      edge[y * ew + x] = s / 64;
    }
  }
  const clean = measureSlantedEdgeIso12233(edge, ew, eh);
  assert.equal(clean.ringingPass, true);
  assert.ok(clean.mtf50CyclesPerPx > 0.4);

  const ringed = measureSlantedEdgeIso12233(applySyntheticUnsharpHalo(edge, ew, eh, 0.65), ew, eh);
  assert.ok(ringed.mtf50CyclesPerPx > clean.mtf50CyclesPerPx);
  assert.equal(ringed.ringingPass, false);
  assert.ok(ringed.ringingRatio > 0.03);
});

test("V1/V3 video-parity parseVideoArgs defaults domain to post-translucency, integer Halton t2Samples & settle", () => {
  const def = parseVideoArgs([]);
  assert.equal(def.t2Samples, 16);
  assert.equal(def.t2PerFrameSettle, 16);
  assert.equal(def.domain, "post-translucency");
  const taaDom = parseVideoArgs(["--render-scale", "0.67", "--domain", "taa-output", "--t2-samples", "32"]);
  assert.equal(taaDom.renderScale, 0.67);
  assert.equal(taaDom.domain, "taa-output");
  assert.equal(taaDom.t2Samples, 32);
  assert.throws(() => parseVideoArgs(["--domain", "invalid"]), /unknown --domain/);
});

test("V2 physical disocclusionBand: keeps moving foreground in steady-motion and catches full 15 px wake", () => {
  const prevDist = new Float32Array(N).fill(10);
  const currDist = new Float32Array(N).fill(10);
  const prevId = new Uint32Array(N).fill(1);
  const currId = new Uint32Array(N).fill(1);
  const vel = new Float32Array(N * 2);
  for (let y = 20; y < 100; y++) {
    for (let x = 30; x < 60; x++) { prevDist[y * W + x] = 2; prevId[y * W + x] = 2; }
    for (let x = 45; x < 75; x++) {
      currDist[y * W + x] = 2;
      currId[y * W + x] = 2;
      vel[(y * W + x) * 2] = 15;
    }
  }
  const { band, mode } = disocclusionBand(W, H, currDist, vel, { prevDist, currId, prevId });
  assert.equal(mode, "physical-reprojection");
  for (let x = 32; x <= 43; x++) {
    assert.equal(band[60 * W + x], 1, `wake pixel x=${x} missed by disocclusionBand`);
  }
  for (let x = 48; x <= 72; x++) {
    assert.equal(band[60 * W + x], 0, `moving foreground interior x=${x} wrongly carved out`);
  }
});

test("V2 detectSharpness: masking a flat region does not inject artificial boundary Laplacian energy", () => {
  const flat = new Float32Array(N * 3).fill(0.5);
  const band = new Uint8Array(N);
  for (let y = 20; y < 80; y++) for (let x = 40; x < 100; x++) band[y * W + x] = 1;
  const m = detectSharpness({ width: W, height: H, live: flat, settled: flat, band }).metrics;
  assert.equal(m.tiles, 0, "masked flat image must produce 0 energetic tiles");
  const tex = detectSharpness({ width: W, height: H, live: truth, settled: truth, band }).metrics;
  assert.ok(Math.abs(tex.sharpRatioMedian - 1) < 1e-6);
});

const exercise = (perturb = () => {}, overrides = {}) => {
  const width = 32, height = 10;
  const frames = Array.from({ length: 7 }, (_, frame) => {
    const reference = Float64Array.from({ length: width * height }, (_, pixel) => {
      if (pixel < width) return Math.max(0, Math.min(1, pixel - 12 - Math.min(frame, 4) / 4));
      return frame < 3 ? 0.25 : 0.75;
    });
    return { frame, referenceFrame: frame, domain: "fixed-linear", live: reference.slice(), reference };
  });
  perturb(frames);
  return temporalWitness({ width, height, edgeRow: 0, frames,
    tolerance: { jitter: 0, spread: 0, ringing: 0, alternation: 0, trail: 0 }, ...overrides });
};

test("R0.07a: reference motion, stop and a genuine lighting step are clean; pixel and block faults survive", () => {
  assert.deepEqual(exercise().findings, []);
  for (const size of [1, 8]) {
    const result = exercise(frames => {
      for (const row of frames) for (let y = 1; y <= size; y++) for (let x = 0; x < size; x++) {
        row.live[y * 32 + x] += row.frame % 2 ? 0.125 : -0.125;
      }
    });
    assert.ok(result.findings.includes("alternation"));
    assert.deepEqual(result.peaks.alternation, { score: 0.25, frame: 2, pixel: [0, 1] });
  }
  const ghost = exercise(frames => { frames[3].live[33] = frames[2].reference[33]; });
  assert.deepEqual(ghost.peaks.trail, { score: 1, frame: 3, pixel: [1, 1] });
  const jitter = exercise(frames => {
    for (const row of frames) row.live[13] += row.frame % 2 ? 0.125 : -0.125;
  });
  assert.equal(jitter.rmsPx, 0.125);
  assert.equal(jitter.peakToPeakPx, 0.25);
  assert.ok(jitter.findings.includes("jitter"));
  const delayed = exercise(frames => { frames[2].live = frames[1].reference.slice(); });
  assert.equal(delayed.peaks.jitter.score, 0.25);
});

test("R0.07a: edge spread increases with blur; synthetic sharpening cannot hide ringing", () => {
  let prior = 0;
  for (const radius of [1, 2, 3]) {
    const result = exercise(frames => {
      for (const row of frames) for (let index = radius; index < 32 - radius; index++) {
        row.live[index] = (row.reference[index - radius] + row.reference[index + radius]) / 2;
      }
    });
    assert.ok(result.peaks.spread.score > prior);
    prior = result.peaks.spread.score;
    assert.equal(result.rmsPx, 0);
  }
  assert.ok(exercise(frames => { frames[3].live[10] -= 0.125; }).findings.includes("ringing"));
});

test("R0.07a: gaps, mismatched support, no edge, no motion or empty mask cannot certify stability", () => {
  assert.equal(exercise(frames => frames.splice(2, 1)).status, "INVALID");
  assert.equal(exercise(frames => { frames[1].referenceFrame++; }).status, "INVALID");
  assert.equal(exercise(frames => { frames[1].domain = "display"; }).status, "INVALID");
  assert.equal(exercise(undefined, { mask: new Uint8Array(320) }).status, "UNCOVERED");
  const flat = exercise(frames => { for (const row of frames) { row.live.fill(0); row.reference.fill(0); } });
  assert.equal(flat.status, "UNCOVERED");
  assert.equal(flat.peaks.trail, null);
  const frames = Array.from({ length: 3 }, () => ({ hdr: new Float32Array(192), dist: new Float32Array(64).fill(1),
    velocity: new Float32Array(128), velocityValid: new Uint8Array(64) }));
  assert.equal(detectMotionShimmer({ width: 8, height: 8, frames }).metrics.shimmerLog2Rms, null);
  for (const frame of frames) frame.velocityValid.fill(1);
  assert.equal(detectMotionShimmer({ width: 8, height: 8, frames }).metrics.movingFlickerP99, null);
  assert.equal(detectSharpness({ width: 8, height: 8, live: frames[0].hdr, settled: frames[0].hdr }).metrics.sharpRatioMedian, null);
});

test("R0.07b: slow translation then stop, attribution requires paired upstream evidence", async () => {
  const { traceTemporalEvent } = await import("../diagnostics/lib/temporal-replay.mjs");
  const { replayFrozen } = await import("../diagnostics/lib/temporal-lab.mjs");
  const frames = Array.from({ length: 7 }, (_, frame) => {
    const hdr = Float32Array.from({ length: 32 * 3 }, (_, index) => Math.floor(index / 3) - Math.min(frame, 3) * 0.25);
    return { frame, view: 100 + frame, preView: 100 + frame, hdr, pre: hdr.slice(),
      instanceId: new Uint32Array(32).fill(0xff123456), velocityValid: new Uint8Array(32).fill(1),
      velocity: Float32Array.from({ length: 64 }, (_, index) => index % 2 || frame > 3 ? 0 : 0.25) };
  });
  assert.deepEqual(replayFrozen(frames, 32, 1).map(hit => hit.stage), ["taa.input", "taa.output"]);
  const reference = frames.map(row => ({ frame: row.frame, hdr: row.hdr.slice() }));
  frames[3].hdr[48]++;
  const trace = () => traceTemporalEvent({ width: 32, height: 1, fps: 60, frames, reference, domain: "taa.output", tolerance: 0 });
  assert.equal(trace().first.stage, "unmatched");
  assert.equal(trace().track[0].x, 15.25);
  assert.equal(trace().track[0].identity, 0xff123456);
  frames[3].velocity[32] = -0.25;
  assert.notEqual(trace().track[0].x, 15.25);
  frames[2].view++;
  assert.throws(trace, /invalid evidence/);
});

test("R0.30 disk-backed replay preserves the native grid, track and rendered diagnostics", async () => {
  const { mkdtempSync, readFileSync, readdirSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { heroReplaySpool } = await import("../diagnostics/lib/hero-baseline.mjs");
  const { traceTemporalEvent, saveTemporalReplay } = await import("../diagnostics/lib/temporal-replay.mjs");
  const path = mkdtempSync(join(tmpdir(), "eengine-native-replay-"));
  const width = 7;
  const height = 5;
  const count = width * height;
  const spool = heroReplaySpool(path, width, height);
  try {
    const frames = Array.from({ length: 5 }, (_, frame) => ({
      frame, view: 12 + frame,
      hdr: Float32Array.from({ length: count * 3 }, (_, i) => i === 63 && frame === 2 ? 15 : i / 4096),
      velocity: Float32Array.from({ length: count * 2 }, (_, i) => i % 2 ? 0 : 0.25),
      instanceId: new Uint32Array(count).fill(0xfedcba98), velocityValid: new Uint8Array(count).fill(1)
    }));
    for (const frame of frames) spool.push(frame);
    assert.equal(spool.bytesPerFrame, count * 25);
    const reference = frames.map(({ frame }) => ({ frame, hdr: frames.at(-1).hdr }));
    const grid = { width, height, fps: 60, domain: "physical.composite", reference };
    const expected = traceTemporalEvent({ ...grid, frames });
    const actual = traceTemporalEvent({ ...grid, frames: spool.frames, readFrame: spool.read });
    assert.deepEqual(actual, expected);
    assert.deepEqual(actual.worst, { index: 2, serial: 14, time: 2 / 60, peak: 15 - 63 / 4096, x: 0, y: 3 });
    saveTemporalReplay(join(path, "memory"), expected, frames, reference, 1);
    saveTemporalReplay(join(path, "spool"), actual, spool.frames, reference, 1, { readFrame: spool.read });
    for (const file of readdirSync(join(path, "memory"))) {
      assert.deepEqual(readFileSync(join(path, "spool", file)), readFileSync(join(path, "memory", file)));
    }
  } finally {
    spool.destroy();
    assert.ok(readdirSync(path).every((file) => !file.startsWith(".replay-")));
    rmSync(path, { recursive: true });
  }
});
