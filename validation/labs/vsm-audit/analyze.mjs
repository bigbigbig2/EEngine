import { readFile, writeFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
const directory = process.argv[2]
  ? resolve(process.argv[2])
  : resolve(import.meta.dirname, "../../../.local/validation/vsm-audit-2026-11-11");
const files = await readdir(directory);
const result = { quality: [], buffers: [], pageViews: [], performance: [] };
function half(bits) {
  const sign = bits & 32768 ? -1 : 1;
  const exponent = (bits >>> 10) & 31;
  const fraction = bits & 1023;
  return (
    sign *
    (exponent === 0
      ? fraction * 2 ** -24
      : exponent === 31
        ? fraction
          ? NaN
          : Infinity
        : (1 + fraction / 1024) * 2 ** (exponent - 15))
  );
}
const sub = (left, right) => left.map((value, index) => value - right[index]);
const dot = (left, right) => left.reduce((sum, value, index) => sum + value * right[index], 0);
const cross = (left, right) => [
  left[1] * right[2] - left[2] * right[1],
  left[2] * right[0] - left[0] * right[2],
  left[0] * right[1] - left[1] * right[0]
];
const normalize = (value) => value.map((component) => component / Math.hypot(...value));
const inverse709 = [
  1.660490394, -0.587639093, -0.072851598, -0.12454997, 1.13289988, -0.008347965, -0.018151119, -0.100578725,
  1.11872983
];
function boxHit(origin, direction, matrix) {
  let minimum = 0,
    maximum = Infinity;
  for (let axis = 0; axis < 3; axis++) {
    const scale = matrix[axis * 5],
      center = matrix[12 + axis];
    const low = center - Math.abs(scale) * 0.5,
      high = center + Math.abs(scale) * 0.5;
    if (Math.abs(direction[axis]) < 1e-12) {
      if (origin[axis] < low || origin[axis] > high) return Infinity;
      continue;
    }
    const first = (low - origin[axis]) / direction[axis],
      second = (high - origin[axis]) / direction[axis];
    minimum = Math.max(minimum, Math.min(first, second));
    maximum = Math.min(maximum, Math.max(first, second));
  }
  return maximum >= minimum ? minimum : Infinity;
}
for (const file of files.filter((file) => file.endsWith("-gpu.json"))) {
  const data = JSON.parse(await readFile(resolve(directory, file), "utf8"));
  const owner = Object.keys(data.buffers)
    .find((key) => key.endsWith("/pageConstants"))
    ?.split("/pageConstants")[0];
  const constants = data.buffers[owner + "/pageConstants"];
  const bytes = new Uint32Array(constants?.words ?? []);
  const floats = new Float32Array(bytes.buffer);
  const damage = data.buffers["VSM/caster damages"];
  const depth = data.buffers[owner + "/depthRange"];
  const admission = data.buffers[owner + "/admissionStatistics"];
  const raster = data.buffers[owner + "/rasterStatus"];
  const descriptors = data.buffers[owner + "/samplingDescriptors"]?.words;
  const statuses = {};
  if (descriptors)
    for (let index = 2; index < descriptors.length; index += 4)
      statuses[descriptors[index]] = (statuses[descriptors[index]] ?? 0) + 1;
  result.buffers.push({
    file,
    suite: data.report.metadata.suite,
    damageHeader: damage?.words.slice(0, 4),
    depthRange: depth?.floats,
    samplingDepthRange: Array.from(floats.slice(92, 96)),
    admission: admission?.words.slice(32, 36),
    raster: raster?.words.slice(0, 12),
    descriptorStatuses: statuses,
    pageParameters: Array.from(floats.slice(88, 92)),
    footprint: Array.from(floats.slice(104, 108))
  });
  const pageView = data.report.conditions.renderer.settings.debugView === "page-state";
  if ((!file.startsWith("quality-") && !pageView) || !data.hdr) continue;
  const raw = await readFile(resolve(directory, data.hdr.file));
  const pixels = new Uint16Array(raw.buffer, raw.byteOffset, raw.length / 2);
  const { width, height, bytesPerRow } = data.hdr;
  const camera = data.report.conditions.camera;
  const forward = normalize(sub(camera.target, camera.position));
  const right = normalize(cross(forward, [0, 1, 0]));
  const up = cross(right, forward);
  const tangent = Math.tan((camera.fov * Math.PI) / 360);
  const sun = data.report.conditions.environment.sunDirectionWorld;
  const casters = data.report.conditions.casters;
  let count = 0,
    falseLit = 0,
    falseShadow = 0,
    shadowExpected = 0,
    litExpected = 0,
    soft = 0,
    unknown = 0,
    squared = 0,
    absolute = 0;
  const planeMask = new Uint8Array(width * height),
    truth = new Uint8Array(width * height),
    observed = new Float32Array(width * height);
  let boxPixels = 0;
  for (let pixelY = 0; pixelY < height; pixelY++)
    for (let pixelX = 0; pixelX < width; pixelX++) {
      const horizontal = (((2 * (pixelX + 0.5)) / width - 1) * tangent * width) / height;
      const vertical = (1 - (2 * (pixelY + 0.5)) / height) * tangent;
      const direction = forward.map(
        (value, index) => value + right[index] * horizontal + up[index] * vertical
      );
      const distance = -camera.position[1] / direction[1];
      if (distance <= 0) continue;
      if (casters.some((matrix) => boxHit(camera.position, direction, matrix) < distance)) {
        boxPixels++;
        continue;
      }
      const world = camera.position.map((value, index) => value + direction[index] * distance);
      if (Math.abs(world[0]) > 4 || Math.abs(world[2]) > 4) continue;
      const expected = casters.some((matrix) => boxHit([world[0], 1e-5, world[2]], sun, matrix) < Infinity)
        ? 0
        : 1;
      const offset = pixelY * (bytesPerRow / 2) + pixelX * 4;
      const rgb = [half(pixels[offset]), half(pixels[offset + 1]), half(pixels[offset + 2])];
      const linear = inverse709
        .slice(0, 3)
        .map(
          (_, row) =>
            inverse709[row * 3] * rgb[0] + inverse709[row * 3 + 1] * rgb[1] + inverse709[row * 3 + 2] * rgb[2]
        );
      const index = pixelY * width + pixelX;
      if (pageView) {
        const palette = {
          fine: [0.05, 0.85, 0.15],
          coarse: [0.1, 0.3, 1],
          missing: [1, 0, 1],
          stale: [1, 0.05, 0],
          dirty: [1, 0.8, 0],
          outside: [0.25, 0.25, 0.25]
        };
        const entry = Object.entries(palette).sort(
          (left, right) =>
            left[1].reduce((sum, value, index) => sum + (value - linear[index]) ** 2, 0) -
            right[1].reduce((sum, value, index) => sum + (value - linear[index]) ** 2, 0)
        )[0];
        statuses["groundROI-" + entry[0]] = (statuses["groundROI-" + entry[0]] ?? 0) + 1;
        continue;
      }
      if (Math.max(...linear) - Math.min(...linear) > 0.05) {
        unknown++;
        continue;
      }
      const visibility = (linear[0] + linear[1] + linear[2]) / 3;
      planeMask[index] = 1;
      truth[index] = expected;
      observed[index] = visibility;
    }
  if (pageView) {
    result.pageViews.push({ file, suite: data.report.metadata.suite, statuses });
    continue;
  }
  for (let pixelY = 2; pixelY < height - 2; pixelY++)
    for (let pixelX = 2; pixelX < width - 2; pixelX++) {
      const index = pixelY * width + pixelX;
      if (!planeMask[index]) continue;
      let interior = true;
      for (let deltaY = -2; deltaY <= 2; deltaY++)
        for (let deltaX = -2; deltaX <= 2; deltaX++) {
          const neighbor = index + deltaY * width + deltaX;
          if (!planeMask[neighbor] || truth[neighbor] !== truth[index]) interior = false;
        }
      if (!interior) continue;
      const expected = truth[index],
        visibility = observed[index];
      count++;
      shadowExpected += expected === 0;
      litExpected += expected === 1;
      falseLit += expected === 0 && visibility > 0.9;
      falseShadow += expected === 1 && visibility < 0.1;
      soft += visibility > 0.1 && visibility < 0.9;
      absolute += Math.abs(visibility - expected);
      squared += (visibility - expected) ** 2;
    }
  result.quality.push({
    file,
    suite: data.report.metadata.suite,
    filter: data.report.conditions.renderer.settings.filterMode,
    count,
    shadowExpected,
    litExpected,
    falseLit,
    falseShadow,
    soft,
    unknown,
    boxPixels,
    meanAbsoluteError: count ? absolute / count : null,
    rmse: count ? Math.sqrt(squared / count) : null,
    note: "Independent CPU ray/AABB, ground ROI ±4m, excludes 2px truth/object borders. Filtered shadows are compared only as a diagnostic to hard visibility, not equal-filter oracle."
  });
}
try {
  const document = JSON.parse(await readFile(resolve(directory, "results.json"), "utf8"));
  result.performance = document.runs.map((run) => ({
    name: run.name,
    error: run.error,
    gpu: run.summary?.commandMs,
    producer: run.summary?.vsmProducerScopeSumMs,
    cpu: run.cpu,
    counters: run.summary?.counters,
    refinement: run.refinementAfter,
    surface: run.file ? null : undefined
  }));
} catch {}
await writeFile(resolve(directory, "analysis.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result.quality, null, 2));
