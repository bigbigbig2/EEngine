import { isDeepStrictEqual } from "node:util";
import { captureChannels, pick } from "../browser/session.mjs";
import { resamplePlane } from "./resample.mjs";

const routes = Object.freeze({
  pre_taa_hdr: "taa.input",
  post_taa_hdr: "taa.output",
  physical_composite: "physical.composite",
  post_translucency_hdr: "present.input"
});

function validGrid(channel, grid) {
  return Array.isArray(grid) && grid.length === 2 && grid.every((dim) => Number.isSafeInteger(dim) && dim > 0) &&
    channel.width === grid[0] && channel.height === grid[1];
}

export function signalIdentity(name, channel) {
  const { meta, probe } = channel ?? {};
  if (!channel?.available) throw new Error(name + " unavailable: " + (channel?.reason ?? "missing"));
  if (!Number.isSafeInteger(meta?.viewFrame) || meta.viewFrame < 1 || !Number.isSafeInteger(meta.frameCount) ||
      !Number.isFinite(meta.preExposure) || meta.preExposure <= 0 || !Number.isFinite(meta.displayExposure) ||
      channel.colorSpace !== "linear-rec709-cdm2") throw new Error(name + " invalid frame, color or exposure");
  const tap = routes[name];
  const term = name.startsWith("term_");
  if (!tap && !term) throw new Error(name + " is not a measured signal");
  const grid = term || name === "pre_taa_hdr" ? meta.internalResolution : meta.outputResolution;
  if (!validGrid(channel, grid)) throw new Error(name + " grid mismatch");
  const domain = name === "term_media" || name === "term_transmission" ? "medium" : "lighting";
  const stage = tap ?? domain;
  const ownerFrame = tap?.startsWith("taa.") ? meta.taaFrame : meta.viewFrame - 1;
  const serial = tap ? probe?.commitSerial : domain === "medium" ? meta.mediumSerial : meta.lightingSerial;
  if (!Number.isSafeInteger(serial) || serial < 1 || !Number.isSafeInteger(ownerFrame) || ownerFrame < 0) throw new Error(name + " missing producer serial");
  if (tap && (probe?.source !== "capture-tap " + tap || (probe.ownerFrame ?? probe.taaFrame) !== ownerFrame || !validGrid(channel, probe.grid))) {
    throw new Error(name + " stale or mismatched tap");
  }
  return { name, stage, grid, ownerFrame, serial, frame: meta.frameCount, view: meta.viewFrame,
    units: channel.colorSpace, preExposure: meta.preExposure, displayExposure: meta.displayExposure };
}

export function validateTermBatch(channels, names) {
  const entries = names.map((name) => signalIdentity(name, channels[name]));
  const first = entries[0];
  const serials = {};
  for (const item of entries) {
    if (item.frame !== first.frame || item.view !== first.view || !isDeepStrictEqual(item.grid, first.grid) ||
        item.preExposure !== first.preExposure || item.displayExposure !== first.displayExposure ||
        (serials[item.stage] !== undefined && item.serial !== serials[item.stage])) throw new Error("mixed term generations, grids or exposure");
    serials[item.stage] = item.serial;
  }
  if (!first) throw new Error("empty term capture");
  return { frame: first.frame, view: first.view, grid: first.grid, units: first.units,
    preExposure: first.preExposure, displayExposure: first.displayExposure, serials, observed: names };
}

export function pairedSignals(channels) {
  const physical = signalIdentity("physical_composite", channels.physical_composite);
  const present = signalIdentity("post_translucency_hdr", channels.post_translucency_hdr);
  const depth = channels.depth_linear;
  if (!depth?.available || !validGrid(depth, depth.meta?.internalResolution) || depth.meta.viewFrame !== physical.view ||
      depth.meta.frameCount !== physical.frame || !isDeepStrictEqual(physical.grid, present.grid) ||
      physical.view !== present.view || physical.frame !== present.frame || physical.preExposure !== present.preExposure ||
      physical.displayExposure !== present.displayExposure || physical.serial === present.serial) throw new Error("unpaired physical/present/depth capture");
  const [width, height] = present.grid;
  return { width, height, signals: { physical, present }, camera: depth.meta.camera,
    physicalHdr: pick(channels.physical_composite, [0, 1, 2]), presentHdr: pick(channels.post_translucency_hdr, [0, 1, 2]),
    depth: resamplePlane(pick(depth, [0]), depth.width, depth.height, width, height, 1, { mode: "nearest" }) };
}

export async function capturePairedSignals(session, advance, float32 = true) {
  const taps = ["physical.composite", "present.input"];
  const state = await session.ecp("visual", "set_capture_taps", { taps });
  try {
    if (!state?.armed || !taps.every((tap) => state.taps?.includes(tap))) throw new Error("physical/present taps failed to arm");
    await advance();
    return pairedSignals(await captureChannels(session, ["physical_composite", "post_translucency_hdr", "depth_linear"], { float32 }));
  } finally {
    await session.ecp("visual", "clear_capture_taps", {});
  }
}
