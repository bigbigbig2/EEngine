import { join } from "node:path";
import { captureChannels, pick } from "../browser/session.mjs";
import { signalIdentity } from "./signal-identity.mjs";
import { traceTemporalEvent, saveTemporalReplay } from "./temporal-replay.mjs";

export function replayFrozen(frames, width, height, directory) {
  const reference = frames.map(({ frame, hdr, pre }) => ({ frame, hdr, pre, preFrame: frame }));
  const options = { width, height, fps: 60, domain: "taa.output", tolerance: 0, reference };
  const clean = traceTemporalEvent({ ...options, frames });
  if (clean.first) throw new Error("false positive on frozen replay");
  const injections = [];
  for (const stage of ["taa.input", "taa.output"]) {
    const index = Math.floor(frames.length / 2);
    const row = frames[index];
    const injected = frames.slice();
    const copy = { ...row, hdr: row.hdr.slice(), pre: row.pre.slice() };
    injected[index] = copy;
    const offset = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 3;
    copy.hdr[offset] += 1;
    if (stage === "taa.input") copy.pre[offset] += 1;
    const replay = traceTemporalEvent({ ...options, frames: injected });
    if (replay.first?.stage !== stage || replay.first.index !== index || replay.first.peak !== copy.hdr[offset] - row.hdr[offset]) {
      throw new Error("wrong first faulty product: " + stage);
    }
    if (directory) saveTemporalReplay(join(directory, stage), { ...replay, source: "frozen CPU injection", stage,
      generations: frames.map(item => item.identity), case: "hello-standard", pose: "atrium", event: "pan-stop" }, injected, reference, 1);
    injections.push(replay.first);
  }
  return injections;
}

export async function temporalLab(session, directory) {
  await session.page.evaluate(async () => {
    const { panelFrameControl } = await import("/shared/panel-frame-control.ts");
    panelFrameControl(globalThis.__EENGINE_ECP__.renderer).paused = true;
  });
  await session.ecp("session", "pause");
  const frames = [];
  const { output: [width, height], renderScale } = await session.page.evaluate(() => globalThis.__EENGINE_ECP__.renderer.resolutionEvidence());
  if (renderScale !== 1) throw new Error("frozen injection needs the native pixel grid");
  try {
    await session.ecp("visual", "set_capture_taps", { taps: ["taa.input", "taa.output"] });
    for (let frame = 0; frame < 7; frame++) {
      await session.page.evaluate(async ({ frame, height }) => {
        const { HELLO_STANDARD_VIEWS } = await import("/modules/hello-standard/scene.ts");
        const { position, target, fovDegrees } = HELLO_STANDARD_VIEWS.atrium;
        const forward = target.map((value, axis) => value - position[axis]);
        const focal = height / (2 * Math.tan(fovDegrees * Math.PI / 360));
        const shift = Math.min(frame, 3) * 0.25 / focal * Math.hypot(...forward) / Math.hypot(forward[0], forward[2]);
        globalThis.eengineSceneHost.apply({ position, target: [target[0] - shift * forward[2], target[1], target[2] + shift * forward[0]],
          fov: fovDegrees, animT: 0 }, frame === 0);
        const result = await globalThis.__EENGINE_ECP__.invoke("session", "step", { count: 1, dt: 1 / 60 });
        if (result.advanced !== 1) throw new Error("missing event frame");
      }, { frame, height });
      const channels = await captureChannels(session, ["pre_taa_hdr", "post_taa_hdr", "velocity", "instance_id"]);
      const input = signalIdentity("pre_taa_hdr", channels.pre_taa_hdr);
      const output = signalIdentity("post_taa_hdr", channels.post_taa_hdr);
      if (input.view !== output.view || input.ownerFrame !== output.ownerFrame || input.serial === output.serial ||
          channels.velocity.stride !== 4 || !channels.instance_id.words) throw new Error("unpaired event products");
      frames.push({ frame, view: output.view, preView: input.view, identity: { input, output }, hdr: pick(channels.post_taa_hdr, [0, 1, 2]),
        pre: pick(channels.pre_taa_hdr, [0, 1, 2]), velocity: pick(channels.velocity, [0, 1]),
        velocityValid: pick(channels.velocity, [2]), instanceId: channels.instance_id.words });
    }
  } finally {
    const state = await session.ecp("visual", "clear_capture_taps");
    if (state.armed || state.stagingBytes !== 0) throw new Error("tap staging survived disarm");
  }
  return { directory, injections: replayFrozen(frames, width, height, directory), stagingAfter: 0 };
}
