import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { captureChannels, pick } from "../browser/session.mjs";
import { signalIdentity } from "./signal-identity.mjs";
import { resamplePlane, resampleUint32Nearest } from "./resample.mjs";
import { traceTemporalEvent, saveTemporalReplay } from "./temporal-replay.mjs";
import { detectMotionShimmer } from "../detectors/temporal.mjs";

export const heroEvents = Object.freeze({
  classroom: { camera: "renderCam", focus: "desk legs / windows", owner: "R5.07" },
  barcelona: { camera: "Camera", focus: "glossy edges / reflections", owner: "R4.06" },
  "lone-monk": { camera: "cam.001", focus: "arcade edges / courtyard", owner: "R7.01" }
});

export function originalPath(id, camera, height) {
  if (!camera?.active || heroEvents[id]?.camera !== camera.id || !Number.isSafeInteger(height) || height <= 0) {
    throw new Error("original pose mismatch: " + id);
  }
  const forward = camera.target.map((value, axis) => value - camera.position[axis]);
  const horizontal = Math.hypot(forward[0], forward[2]);
  const focal = height / (2 * Math.tan(camera.fovDegrees * Math.PI / 360));
  if (!horizontal || !Number.isFinite(focal) || focal <= 0) throw new Error("invalid source projection");
  return Array.from({ length: 8 }, (_, frame) => {
    const shift = Math.min(frame, 4) * 0.25 * Math.hypot(...forward) / (focal * horizontal);
    const [right, up, depth] = camera.target;
    return { position: camera.position, target: [right - shift * forward[2], up, depth + shift * forward[0]], fov: camera.fovDegrees };
  });
}

export async function heroBaseline(session, scene, directory) {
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
  const path = originalPath(scene.id, source.camera, height);
  const frames = [], stamps = [];
  const step = async (sample, cut) => session.page.evaluate(async ({ sample, cut }) => {
    const host = globalThis.eengineSceneHost;
    host.apply(sample, cut);
    const step = await globalThis.__EENGINE_ECP__.invoke("session", "step", { count: 1, dt: 1 / 60 });
    if (step.advanced !== 1) throw new Error("missing hero submission");
    return host.evidence();
  }, { sample, cut });
  mkdirSync(directory, { recursive: true });
  try {
    await session.ecp("visual", "set_capture_taps", { taps: ["physical.composite", "present.input"] });
    await step(path[0], true);
    for (let warm = 0; warm < 8; warm++) await step(path[0], false);
    for (const [frame, sample] of path.entries()) {
      const actual = await step(sample, false);
      const channels = await captureChannels(session, ["physical_composite", "post_translucency_hdr", "velocity", "instance_id", "depth_linear"], { float32: false });
      const physical = signalIdentity("physical_composite", channels.physical_composite);
      const present = signalIdentity("post_translucency_hdr", channels.post_translucency_hdr);
      const { velocity, instance_id: ids, depth_linear: depth } = channels;
      if (actual.viewFrame !== physical.view || present.view !== physical.view || (frame && frames.at(-1).view + 1 !== present.view) ||
          physical.serial === present.serial || velocity.stride !== 4 || !ids.words || !depth.available ||
          actual.camera.position.some((value, axis) => Math.abs(value - sample.position[axis]) > 1e-5)) throw new Error("unaligned hero frame " + frame);
      const nearest = { mode: "nearest" };
      frames.push({ frame, view: actual.viewFrame, hdr: pick(channels.physical_composite, [0, 1, 2]),
        dist: resamplePlane(pick(depth, [0]), depth.width, depth.height, width, height, 1, nearest),
        velocity: resamplePlane(pick(velocity, [0, 1]), velocity.width, velocity.height, width, height, 2,
          { ...nearest, scaleValues: [width / velocity.width, height / velocity.height] }),
        velocityValid: resamplePlane(pick(velocity, [2]), velocity.width, velocity.height, width, height, 1, nearest),
        instanceId: resampleUint32Nearest(ids.words, ids.width, ids.height, width, height) });
      stamps.push({ frame, physical, present, camera: actual.camera });
      if (frame === 0 || frame === 4 || frame === 7) await session.page.locator("#viewport").screenshot({ path: join(directory, frame + "-canvas.png"), timeout: 5000 });
    }
  } finally {
    const off = await session.ecp("visual", "clear_capture_taps");
    if (off.armed || off.stagingBytes !== 0) throw new Error("retained hero taps");
  }
  if (stamps.slice(4).some(row => JSON.stringify(row.camera) !== JSON.stringify(stamps[4].camera))) {
    throw new Error("camera did not stop");
  }
  const motion = detectMotionShimmer({ width, height, frames }, { exposure: 1 });
  const stopped = frames.slice(4).map((row, frame) => ({ ...row, frame }));
  const reference = stopped.map(row => ({ frame: row.frame, hdr: stopped.at(-1).hdr }));
  const replay = traceTemporalEvent({ width, height, frames: stopped, reference, fps: 60, domain: "physical.composite" });
  const identity = { case: scene.id, pose: "original", event: "pan-stop", input: scene.inputHash, reference: "last-stop-frame-only", frameOffset: 4 };
  saveTemporalReplay(directory, { ...replay, ...identity }, stopped, reference, 1);
  return { ...identity, source, path, stamps, directory, focus: heroEvents[scene.id].focus, candidateOwner: heroEvents[scene.id].owner,
    status: "UNCOVERED", referenceStatus: scene.reference, rootCause: "unmatched", conversion: scene.conversion,
    motion: motion.metrics, stop: { worst: replay.worst, timeline: replay.timeline, track: replay.track } };
}

export function compareHero(left, right) {
  for (const item of [left, right]) {
    if (!item || item.pose !== "original" || !Object.hasOwn(heroEvents, item.case) || !item.input ||
        item.reference !== "last-stop-frame-only" || item.stamps?.length !== 8 || item.stop?.timeline?.length !== 4 ||
        item.stamps.some((row, index) => row.frame !== index || row.physical.view !== item.stamps[0].physical.view + index ||
          row.present.view !== row.physical.view || row.physical.stage !== "physical.composite" || row.present.stage !== "present.input" ||
          (index >= 4 && JSON.stringify(row.camera) !== JSON.stringify(item.stamps[4].camera))) ||
        item.stop.timeline.some((row, index) => row.serial !== item.stamps[index + 4].physical.view || !Number.isFinite(row.peak))) {
      throw new Error("invalid original event identity");
    }
  }
  const key = item => JSON.stringify([item.input, item.case, item.event, item.path, item.source.sceneInput.photography,
    item.source.sceneInput.resolution, item.stamps.map(row => row.camera)]);
  if (key(left) !== key(right)) throw new Error("different original events");
  return { status: "UNCOVERED", reason: "same-view stop proxy only, not independent truth", owner: heroEvents[left.case].owner,
    first: left.stop.worst, second: right.stop.worst, changes: left.stop.timeline.map((row, index) => right.stop.timeline[index].peak - row.peak) };
}
