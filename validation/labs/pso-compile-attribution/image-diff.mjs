// PSO 冷编译 · 画面对比：比较两次 architecture-reconstruction 采集的 scene-0.png。
// 用法：node validation/labs/pso-compile-attribution/image-diff.mjs <a.png> <b.png>

import { readFile } from "node:fs/promises";
import { decodePng, LINEAR } from "../gi-visual/png.mjs";

const [pathA, pathB] = process.argv.slice(2);
const a = decodePng(await readFile(pathA));
const b = decodePng(await readFile(pathB));
if (a.width !== b.width || a.height !== b.height) {
  throw Error("Image sizes differ");
}
let absolute = 0;
let squared = 0;
let linearDifference = 0;
let linearSum = 0;
let over16 = 0;
const pixels = a.width * a.height;
for (let pixel = 0; pixel < pixels; pixel++) {
  let pixelMax = 0;
  for (let channel = 0; channel < 3; channel++) {
    const index = pixel * 3 + channel;
    const difference = a.rgb[index] - b.rgb[index];
    absolute += Math.abs(difference);
    squared += difference * difference;
    linearDifference += Math.abs(LINEAR[a.rgb[index]] - LINEAR[b.rgb[index]]);
    linearSum += LINEAR[a.rgb[index]];
    pixelMax = Math.max(pixelMax, Math.abs(difference));
  }
  over16 += pixelMax > 16 ? 1 : 0;
}
const samples = pixels * 3;
const mse = squared / samples;
console.log(
  JSON.stringify({
    width: a.width,
    height: a.height,
    mae255: Number((absolute / samples).toFixed(3)),
    psnrDb: mse === 0 ? Infinity : Number((10 * Math.log10((255 * 255) / mse)).toFixed(1)),
    linearRelativeError: Number((linearDifference / Math.max(linearSum, 1e-9)).toFixed(5)),
    pixelsOver16: Number((over16 / pixels).toFixed(5))
  })
);
