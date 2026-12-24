import { join } from "node:path";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { captureChannels, pick } from "../browser/session.mjs";
import { signalIdentity } from "./signal-identity.mjs";
import { resamplePlane, resampleUint32Nearest } from "./resample.mjs";
import { traceTemporalEvent, saveTemporalReplay } from "./temporal-replay.mjs";
import { createMotionShimmerAccumulator } from "../detectors/temporal.mjs";

export const heroEvents = Object.freeze({
  classroom: { camera: "renderCam", focus: "desk legs / windows", owner: "R5.07" },
  barcelona: { camera: "Camera", focus: "glossy edges / reflections", owner: "R4.06" },
  "lone-monk": { camera: "cam.001", focus: "arcade edges / courtyard", owner: "R7.01" }
});

/** Each RPC ships only one full-grid payload. The caller keeps the view paused
 * and verifies the frame identity of every returned plane before using it. */
export async function captureHeroChannels(session) {
  const result = {};
  for (const name of ["physical_composite", "velocity", "instance_id", "depth_linear"]) {
    const channels = await captureChannels(session, [name], { float32: false });
    result[name] = channels[name];
  }
  return result;
}

/** Bounded replay working set: one source frame, the last-frame HDR proxy and small metadata. */
export function heroReplaySpool(directory, width, height) {
  const count = width * height;
  if (![width, height, count].every((value) => Number.isSafeInteger(value) && value > 0)) throw new Error("invalid hero replay grid");
  const temporary = mkdtempSync(join(directory, ".replay-"));
  const frames = [];
  const names = [];
  const fieldSizes = [count * 12, count * 8, count * 4, count];
  const bytesPerFrame = fieldSizes.reduce((sum, value) => sum + value, 0);
  return {
    frames,
    bytesPerFrame,
    push(frame) {
      const { hdr, velocity, instanceId, velocityValid, ...identity } = frame;
      if (identity.frame !== frames.length || [hdr, velocity, instanceId, velocityValid].some((field, i) =>
        field.byteLength !== fieldSizes[i])) throw new Error("invalid hero replay frame");
      const file = join(temporary, identity.frame + ".bin");
      const descriptor = openSync(file, "wx");
      names.push(file);
      try {
        for (const field of [hdr, velocity, instanceId, velocityValid]) {
          writeFileSync(descriptor, new Uint8Array(field.buffer, field.byteOffset, field.byteLength));
        }
      } finally { closeSync(descriptor); }
      frames.push(identity);
    },
    read(index) {
      const bytes = readFileSync(names[index]);
      if (bytes.byteLength !== bytesPerFrame) throw new Error("incomplete hero replay frame");
      const { buffer, byteOffset } = bytes;
      return { ...frames[index], hdr: new Float32Array(buffer, byteOffset, count * 3),
        velocity: new Float32Array(buffer, byteOffset + fieldSizes[0], count * 2),
        instanceId: new Uint32Array(buffer, byteOffset + fieldSizes[0] + fieldSizes[1], count),
        velocityValid: new Uint8Array(buffer, byteOffset + bytesPerFrame - count, count) };
    },
    destroy() {
      rmSync(temporary, { recursive: true, force: true });
      names.length = 0;
    }
  };
}

export function originalPath(id, camera, height, totalFrames = 8) {
  if (!camera?.active || heroEvents[id]?.camera !== camera.id || !Number.isSafeInteger(height) || height <= 0) {
    throw new Error("original pose mismatch: " + id);
  }
  const count = Number.isSafeInteger(totalFrames) && totalFrames >= 8 ? totalFrames : 8;
  // §14.2 default 32-frame trajectory: 8 pre-event pan frames (0..7) + 1 stop-event frame (8) + 23 post-stop recovery frames (9..31).
  // Legacy 8-frame unit contract: 4 pre-event pan frames (0..3) + 4 post-stop frames (4..7).
  const stopAt = count >= 32 ? 8 : Math.floor(count / 2);
  const forward = camera.target.map((value, axis) => value - camera.position[axis]);
  const horizontal = Math.hypot(forward[0], forward[2]);
  const focal = height / (2 * Math.tan(camera.fovDegrees * Math.PI / 360));
  if (!horizontal || !Number.isFinite(focal) || focal <= 0) throw new Error("invalid source projection");
  return Array.from({ length: count }, (_, frame) => {
    const shift = Math.min(frame, stopAt) * 0.25 * Math.hypot(...forward) / (focal * horizontal);
    const [right, up, depth] = camera.target;
    const pose = { position: camera.position, target: [right - shift * forward[2], up, depth + shift * forward[0]], fov: camera.fovDegrees };
    if (camera.shiftNdc) pose.shift = camera.shiftNdc;
    return pose;
  });
}

export async function heroBaseline(session, scene, directory, totalFrames = 8, { onCleanup } = {}) {
  const source = await session.page.evaluate(async () => {
    const { panelFrameControl } = await import("/shared/panel-frame-control.ts");
    panelFrameControl(globalThis.__EENGINE_ECP__.renderer).paused = true;
    const canvas = document.getElementById("viewport");
    const bounds = canvas.getBoundingClientRect();
    for (const fraction of [0.25, 0.5, 0.75]) {
      if (document.elementFromPoint(bounds.left + bounds.width * fraction, bounds.top + bounds.height * fraction) !== canvas) {
        throw new Error("capture viewport obscured");
      }
    }
    const { meta, source, sceneInput, failure, gpuErrors } = globalThis.blenderDemo.report();
    if (failure || gpuErrors.length) throw new Error(failure ?? gpuErrors[0]);
    return { camera: meta.cameras.find(item => item.active), sceneId: meta.sceneId, source, sceneInput };
  });
  if (scene.id !== source.sceneId || source.sceneInput.photography.auto || source.sceneInput.photography.fixed !== 1) {
    throw new Error("unlocked source identity");
  }
  await session.ecp("session", "pause");
  const [width, height] = source.sceneInput.resolution.output;
  const path = originalPath(scene.id, source.camera, height, totalFrames);
  const stopAt = path.length >= 32 ? 8 : Math.floor(path.length / 2);
  const stamps = [];
  const shimmer = createMotionShimmerAccumulator({ width, height }, { exposure: 1 });
  let lastView = 0;
  const step = async (sample, cut) => session.page.evaluate(async ({ sample, cut }) => {
    const host = globalThis.eengineSceneHost;
    host.apply(sample, cut);
    const step = await globalThis.__EENGINE_ECP__.invoke("session", "step", { count: 1, dt: 1 / 60 });
    if (step.advanced !== 1) throw new Error("missing hero submission");
    return host.evidence();
  }, { sample, cut });
  mkdirSync(directory, { recursive: true });
  const spool = heroReplaySpool(directory, width, height);
  onCleanup?.(() => spool.destroy());
  const expectedAspect = width / height;
  const cameraAligned = (actualCam, sample) => {
    if (!actualCam || !Array.isArray(actualCam.position) || !Array.isArray(actualCam.view) || actualCam.view.length !== 16) return false;
    if (actualCam.position.some((value, axis) => Math.abs(value - sample.position[axis]) > 1e-5)) return false;
    if (!Number.isFinite(actualCam.fov) || Math.abs(actualCam.fov - sample.fov) > 1e-4) return false;
    if (!Number.isFinite(actualCam.aspect) || Math.abs(actualCam.aspect - expectedAspect) > 1e-4) return false;
    const expectedShift = sample.shift ?? [0, 0];
    if (!Array.isArray(actualCam.shift) || Math.abs(actualCam.shift[0] - expectedShift[0]) > 1e-5 || Math.abs(actualCam.shift[1] - expectedShift[1]) > 1e-5) return false;
    const dx = sample.target[0] - sample.position[0];
    const dy = sample.target[1] - sample.position[1];
    const dz = sample.target[2] - sample.position[2];
    const len = Math.hypot(dx, dy, dz);
    const fx = -actualCam.view[2], fy = -actualCam.view[6], fz = -actualCam.view[10];
    const flen = Math.hypot(fx, fy, fz);
    return len > 1e-6 && flen > 1e-6 && ((dx * fx + dy * fy + dz * fz) / (len * flen)) > 1 - 1e-5;
  };
  try {
    try {
      await session.ecp("visual", "set_capture_taps", { taps: ["physical.composite", "present.input"] });
      await step(path[0], true);
      for (let warm = 0; warm < 8; warm++) await step(path[0], false);
      for (const [frame, sample] of path.entries()) {
        const actual = await step(sample, false);
        const channels = await captureHeroChannels(session);
        const presentMeta = await captureChannels(session, ["post_translucency_hdr"], { float32: false, includeBinary: false });
        const physical = signalIdentity("physical_composite", channels.physical_composite);
        const present = signalIdentity("post_translucency_hdr", presentMeta.post_translucency_hdr);
        const { velocity, instance_id: ids, depth_linear: depth } = channels;
        const sameFrame = [velocity, ids, depth].every(({ meta }) =>
          meta?.viewFrame === physical.view && meta.frameCount === physical.frame);
        if (actual.viewFrame !== physical.view || present.view !== physical.view || (frame && lastView + 1 !== present.view) ||
            present.frame !== physical.frame || present.preExposure !== physical.preExposure || present.displayExposure !== physical.displayExposure ||
            physical.grid[0] !== width || physical.grid[1] !== height || present.grid[0] !== width || present.grid[1] !== height ||
            !sameFrame || physical.serial === present.serial || velocity.stride !== 4 || !ids.words || !depth.available ||
            !cameraAligned(actual.camera, sample)) throw new Error("unaligned hero frame " + frame);
        lastView = present.view;
        const nearest = { mode: "nearest" };
        const rawValid = resamplePlane(pick(velocity, [2]), velocity.width, velocity.height, width, height, 1, nearest);
        const velocityValid = new Uint8Array(rawValid.length);
        for (let i = 0; i < rawValid.length; i++) velocityValid[i] = rawValid[i] === 1 ? 1 : 0;
        const row = {
          frame,
          view: actual.viewFrame,
          hdr: pick(channels.physical_composite, [0, 1, 2]),
          dist: resamplePlane(pick(depth, [0]), depth.width, depth.height, width, height, 1, nearest),
          velocity: resamplePlane(pick(velocity, [0, 1]), velocity.width, velocity.height, width, height, 2,
            { ...nearest, scaleValues: [width / velocity.width, height / velocity.height] }),
          velocityValid,
          instanceId: resampleUint32Nearest(ids.words, ids.width, ids.height, width, height)
        };
        shimmer.push(row);
        if (frame >= stopAt) {
          spool.push({
            frame: frame - stopAt,
            view: row.view,
            hdr: row.hdr,
            velocity: row.velocity,
            velocityValid: row.velocityValid,
            instanceId: row.instanceId
          });
        }
        stamps.push({ frame, physical, present, camera: actual.camera });
        if (frame === 0 || frame === stopAt || frame === path.length - 1) await session.page.locator("#viewport").screenshot({ path: join(directory, frame + "-canvas.png"), timeout: 5000 });
      }
    } finally {
      const off = await session.ecp("visual", "clear_capture_taps");
      if (off.armed || off.stagingBytes !== 0) throw new Error("retained hero taps");
    }
    if (stamps.slice(stopAt).some(row => JSON.stringify(row.camera) !== JSON.stringify(stamps[stopAt].camera))) {
      throw new Error("camera did not stop");
    }
    const motion = shimmer.finish();
    const stopped = spool.frames;
    const lastHdr = spool.read(stopped.length - 1).hdr;
    const reference = stopped.map(({ frame }) => ({ frame, hdr: lastHdr }));
    const replay = traceTemporalEvent({ width, height, frames: stopped, reference, fps: 60, domain: "physical.composite",
      readFrame: spool.read });
    const identity = {
      case: scene.id,
      pose: "original",
      event: "pan-stop",
      input: scene.inputHash,
      reference: scene.reference === "READY" ? `ready-static-cycles:${scene.sourceKey ?? "verified"}+last-stop-frame-proxy` : "last-stop-frame-only",
      staticReferenceKey: scene.reference === "READY" ? (scene.sourceKey ?? null) : null,
      totalFrames: path.length,
      preEventFrames: stopAt,
      eventFrame: stopAt,
      postEventFrames: path.length - stopAt - 1,
      frameOffset: stopAt,
      temporaryReplayBytes: stopped.length * spool.bytesPerFrame
    };
    saveTemporalReplay(directory, { ...replay, ...identity }, stopped, reference, 1, { readFrame: spool.read });
    return { ...identity, source, path, stamps, directory, focus: heroEvents[scene.id].focus, candidateOwner: heroEvents[scene.id].owner,
      status: scene.reference === "READY" ? "TRACKED_BASELINE" : "UNCOVERED", referenceStatus: scene.reference, rootCause: "unmatched", conversion: scene.conversion,
      motion: motion.metrics, stop: { worst: replay.worst, timeline: replay.timeline, track: replay.track } };
  } finally { spool.destroy(); }
}

export function compareHero(left, right) {
  for (const item of [left, right]) {
    const stopAt = item?.frameOffset ?? 4;
    const expectedTotal = item?.totalFrames ?? 8;
    const expectedStopped = expectedTotal - stopAt;
    if (!item || item.pose !== "original" || !Object.hasOwn(heroEvents, item.case) || !item.input ||
        !(item.reference === "last-stop-frame-only" || String(item.reference).startsWith("ready-static-cycles:")) ||
        item.stamps?.length !== expectedTotal || item.stop?.timeline?.length !== expectedStopped ||
        item.stamps.some((row, index) => row.frame !== index || row.physical.view !== item.stamps[0].physical.view + index ||
          row.present.view !== row.physical.view || row.physical.stage !== "physical.composite" || row.present.stage !== "present.input" ||
          (index >= stopAt && JSON.stringify(row.camera) !== JSON.stringify(item.stamps[stopAt].camera))) ||
        item.stop.timeline.some((row, index) => row.serial !== item.stamps[index + stopAt].physical.view || !Number.isFinite(row.peak))) {
      throw new Error("invalid original event identity");
    }
  }
  const key = item => JSON.stringify([item.input, item.case, item.event, item.path, item.source.sceneInput.photography,
    item.source.sceneInput.resolution, item.stamps.map(row => row.camera)]);
  if (key(left) !== key(right)) throw new Error("different original events");
  return { status: "UNCOVERED", reason: "same-view stop proxy only, not independent truth", owner: heroEvents[left.case].owner,
    first: left.stop.worst, second: right.stop.worst, changes: left.stop.timeline.map((row, index) => right.stop.timeline[index].peak - row.peak) };
}
