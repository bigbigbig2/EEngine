import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const executable = resolve(process.argv[2] ?? ".local/scgi-r14/path-reference.exe");
const directory = resolve(".local/scgi-r14/reference-check");
await mkdir(directory, { recursive: true });
const point = "0 0 0 0 0 0 1 0 " + new Array(12).fill(0).join(" ");
// A very large downward-facing unit-radiance emitter covers the hemisphere.
const triangles = [
  "17 1 0 1 1 1 -1000000 1 -1000000 1000000 1 -1000000 1000000 1 1000000",
  "17 1 0 1 1 1 -1000000 1 -1000000 1000000 1 1000000 -1000000 1 1000000"
];
await writeFile(resolve(directory, "input.txt"), [2, ...triangles, 1, point].join("\n"));
for (const depth of [1, 8]) {
  const output = resolve(directory, `depth${depth}.csv`);
  execFileSync(executable, [resolve(directory, "input.txt"), output, "262144", String(depth), "912"], { windowsHide: true });
  const [header, row] = (await readFile(output, "utf8")).trim().split(/\r?\n/).map((line) => line.split(","));
  const values = Object.fromEntries(row.map((value, i) => [header[i], Number(value)]));
  assert.equal(values.backface_fraction, 0);
  assert.ok(Math.abs(values.cosine_r - Math.PI) < 6 * values.se_r + 1e-5, "physical uniform hemisphere equals pi within statistical uncertainty");
  assert.ok(Math.abs(values.l1_r - Math.PI) < .015, "L1 preserves the uniform hemisphere total");
  assert.equal(values.instance, 0, "arbitrary geometry instance ID does not lose the emitter");
}
// Reversed faces are not emitters visible from the query side.
await writeFile(resolve(directory, "backface.txt"), [1, "4 1 0 1 1 1 -1000000 1 -1000000 1000000 1 1000000 1000000 1 -1000000", 1, point].join("\n"));
execFileSync(executable, [resolve(directory, "backface.txt"), resolve(directory, "backface.csv"), "8192", "8", "2"], { windowsHide: true });
const values = (await readFile(resolve(directory, "backface.csv"), "utf8")).trim().split(/\r?\n/)[1].split(",").map(Number);
assert.equal(values[2], 0, "backface is not emission");
assert.ok(values[11] > .1, "exercise real backface hits");
console.log("Physical reference: uniform-emitter normalization, finite-depth consistency, arbitrary instance groups and backfaces passed");

// The query sees a diffuse downward-facing ceiling. Its entire hemisphere sees
// a unit emitter below the query: Lo = albedo, E = pi * albedo, exactly two hits.
// The fixed point light is behind the ceiling, so NEE cannot supply this value.
const twoBounce = [
  "8 0 1 .5 .25 .125 -1000000 1 -1000000 1000000 1 -1000000 1000000 1 1000000",
  "8 0 1 .5 .25 .125 -1000000 1 -1000000 1000000 1 1000000 -1000000 1 1000000",
  "31 1 0 1 1 1 -1000000 -1 -1000000 1000000 -1 1000000 1000000 -1 -1000000",
  "31 1 0 1 1 1 -1000000 -1 -1000000 -1000000 -1 1000000 1000000 -1 1000000"
];
await writeFile(resolve(directory, "two-bounce.txt"), [4, ...twoBounce, 1, point].join("\n"));
for (const depth of [1, 2, 8, 0]) {
  const output = resolve(directory, `two-bounce-depth${depth}.csv`);
  execFileSync(executable, [resolve(directory, "two-bounce.txt"), output, "262144", String(depth), "281"], { windowsHide: true });
  const [header, row] = (await readFile(output, "utf8")).trim().split(/\r?\n/).map((line) => line.split(","));
  const values = Object.fromEntries(row.map((value, i) => [header[i], Number(value)]));
  for (const [channel, albedo] of [["r", .5], ["g", .25], ["b", .125]]) {
    const expected = depth === 1 ? 0 : Math.PI * albedo;
    assert.ok(Math.abs(values[`cosine_${channel}`] - expected) < 6 * values[`se_${channel}`] + 1e-5,
      "independent two-bounce Lambert energy / RR profile");
  }
  if (depth !== 1) assert.ok(values.segments >= 262144 * 1.99, "exercise the second physical vertex");
}
console.log("Physical reference: independent two-bounce colored Lambert energy and depth0/2/8 consistency passed");
