import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodePng } from "./png.mjs";

export function traceTemporalEvent({ width, height, frames, reference, fps, domain, radius = 3, tolerance = null,
  readFrame = (index) => frames[index], readReference = (index) => reference[index] }) {
  const count = width * height;
  if (![width, height, count].every(value => Number.isSafeInteger(value) && value > 0) || !domain || !Number.isFinite(fps) || fps <= 0 ||
      !Number.isSafeInteger(radius) || radius < 1 || frames.length < 3 || frames.length !== reference.length ||
      (tolerance !== null && (!Number.isFinite(tolerance) || tolerance < 0))) throw new Error("invalid clip identity");
  const timeline = [];
  let worst = null;
  for (let index = 0; index < frames.length; index++) {
    const row = readFrame(index);
    const truth = readReference(index);
    if (row.frame !== index || truth.frame !== index || !Number.isSafeInteger(row.view) || row.view < 1 ||
        (index && (row.view <= frames[index - 1].view || (!row.cut && row.view !== frames[index - 1].view + 1))) ||
        row.hdr.length !== 3 * count || truth.hdr.length !== 3 * count || row.velocity?.length !== 2 * count ||
        row.velocityValid?.length !== count || row.instanceId?.length !== count ||
        (row.domain && row.domain !== domain) || (truth.domain && truth.domain !== domain)) throw new Error("invalid evidence at " + index);
    let peak = -1, pixel = -1;
    for (let offset = 0; offset < count * 3; offset++) {
      const magnitude = Math.abs(row.hdr[offset] - truth.hdr[offset]);
      if (!Number.isFinite(magnitude)) throw new Error("nonfinite HDR at " + index);
      if (magnitude > peak) { peak = magnitude; pixel = Math.floor(offset / 3); }
    }
    const hit = { index, serial: row.view, time: index / fps, peak, x: pixel % width, y: Math.floor(pixel / width) };
    timeline.push(hit);
    if (!worst || peak > worst.peak) worst = hit;
  }
  const start = Math.max(0, worst.index - radius), end = Math.min(frames.length - 1, worst.index + radius);
  const track = [];
  let { x, y } = worst;
  let row = readFrame(worst.index);
  for (let index = worst.index; index >= start; index--) {
    const pixel = Math.round(y) * width + Math.round(x);
    const identity = row.instanceId[pixel];
    const point = { index, x, y, identity, serial: row.view };
    track.unshift(point);
    if (index === start) break;
    if (row.cut || row.velocityValid[pixel] !== 1) { point.stop = "invalid-motion"; break; }
    x -= row.velocity[pixel * 2];
    y -= row.velocity[pixel * 2 + 1];
    if (!(x >= 0 && y >= 0 && x <= width - 1 && y <= height - 1)) { point.stop = "offscreen"; break; }
    const previous = Math.round(y) * width + Math.round(x);
    row = readFrame(index - 1);
    if (row.instanceId[previous] !== identity) { point.stop = "disoccluded"; break; }
  }
  let first = null;
  if (tolerance !== null) {
    for (const hit of timeline) {
      if (hit.peak <= tolerance) continue;
      const row = readFrame(hit.index), truth = readReference(hit.index);
      const offset = (hit.y * width + hit.x) * 3;
      const pre = row.pre, expected = truth.pre;
      let stage = "unmatched";
      if (pre?.length === count * 3 && expected?.length === count * 3 && row.preView === row.view && truth.preFrame === hit.index) {
        const delta = [0, 1, 2].map(channel => Math.abs(pre[offset + channel] - expected[offset + channel]));
        if (delta.every(Number.isFinite)) stage = delta.some(value => value > tolerance) ? "taa.input" :
          domain === "taa.output" ? "taa.output" : "unmatched";
      }
      first = { ...hit, stage };
      break;
    }
  }
  return { domain, width, height, fps, start, end, worst, track, timeline, first,
    status: tolerance === null ? "UNSCORED" : first ? "OBSERVED" : "NO_INJECTION", rootCause: "unmatched" };
}

export function saveTemporalReplay(directory, report, frames, reference, exposure, {
  readFrame = (index) => frames[index], readReference = (index) => reference[index]
} = {}) {
  if (!Number.isFinite(exposure) || exposure <= 0) throw new Error("invalid replay exposure");
  mkdirSync(directory, { recursive: true });
  const { width, height, start, end, worst, fps } = report;
  const side = Math.min(width, height, 64);
  const left = Math.max(0, Math.min(width - side, worst.x - Math.floor(side / 2)));
  const top = Math.max(0, Math.min(height - side, worst.y - Math.floor(side / 2)));
  const mapped = value => Math.round(255 * Math.max(0, value * exposure) / (1 + Math.max(0, value * exposure)));
  for (let index = start; index <= end; index++) {
    const liveHdr = readFrame(index).hdr;
    const referenceHdr = readReference(index).hdr;
    const pixels = new Uint8Array(3 * side * side * 4).fill(255);
    for (let row = 0; row < side; row++) for (let col = 0; col < side; col++) {
      const base = ((top + row) * width + left + col) * 3;
      const dest = (row * side * 3 + col) * 4;
      let heat = 0;
      for (let channel = 0; channel < 3; channel++) {
        const live = liveHdr[base + channel], truth = referenceHdr[base + channel];
        pixels[dest + channel] = mapped(live);
        pixels[dest + side * 4 + channel] = mapped(truth);
        heat = Math.max(heat, Math.abs(live - truth));
      }
      pixels.set([worst.peak ? Math.round(255 * heat / worst.peak) : 0, 0, 0], dest + side * 8);
    }
    for (const zoom of [1, 4]) {
      const output = new Uint8Array(pixels.length * zoom * zoom);
      for (let row = 0; row < side * zoom; row++) for (let col = 0; col < side * 3 * zoom; col++) {
        const offset = (Math.floor(row / zoom) * side * 3 + Math.floor(col / zoom)) * 4;
        output.set(pixels.subarray(offset, offset + 4), (row * side * 3 * zoom + col) * 4);
      }
      writeFileSync(join(directory, index + "-" + zoom + ".png"), encodePng(side * 3 * zoom, side * zoom, output));
    }
  }
  writeFileSync(join(directory, "event.json"), JSON.stringify({ ...report, exposure, crop: [left, top, side, side] }));
  writeFileSync(join(directory, "index.html"), '<meta charset="utf-8"><p>Live / reference / max channel |Δ| (linear HDR; diagnostic curve, not FLIP)</p><div id="clip"></div><script>' +
    'const slides=[];for(let frame=' + start + ';frame<=' + end + ';frame++){const div=document.createElement("div");for(const zoom of [1,4]){const image=new Image();image.src=frame+"-"+zoom+".png";image.style.display="block";div.append(image)}slides.push(div)}' +
    'const origin=performance.now();function draw(now){document.getElementById("clip").replaceChildren(slides[Math.floor(Math.max(0,now-origin)*' + fps + '/1000)%slides.length]);requestAnimationFrame(draw)}requestAnimationFrame(draw)</script>');
}
