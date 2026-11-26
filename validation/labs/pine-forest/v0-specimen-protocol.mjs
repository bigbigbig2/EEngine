import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";

const [protocolPath, recipePath, output] = process.argv.slice(2);
assert(protocolPath && recipePath && output, "Usage: v0-specimen-protocol.mjs <fixed protocol> <fixture recipe> <new protocol>");
const [protocolBytes, recipeBytes] = await Promise.all([readFile(protocolPath), readFile(recipePath)]);
const protocol = JSON.parse(protocolBytes);
const recipe = JSON.parse(recipeBytes);
assert.equal(protocol.schema, "pine-vegetation-v0-protocol-v1");
assert.equal(protocol.source.gltfSha256, recipe.sourceGltfSha256);
protocol.source.fixtureRecipeSha256 = createHash("sha256").update(recipeBytes).digest("hex");
const fov = 32;
const directions = { front: [0.3, 0.6, 0.74], back: [-0.3, 0.35, -0.89], top: [0.1, 0.99, 0.05] };
for (const [name, object] of Object.entries(recipe.specimens)) {
  const target = object.translation.map((value, axis) => value + (object.min[axis] + object.max[axis]) / 2);
  const diameter = Math.hypot(...object.max.map((value, axis) => value - object.min[axis]));
  for (const [label, sun] of Object.entries(directions)) {
    const cameraDirection = label === "top" ? [0, 0.45, Math.sqrt(1 - 0.45 ** 2)] : [0, 0, 1];
    const sizeSteps = [320, 224, 160, 112, 80, 48].map((diameterPixels) => {
      const distance = diameter * protocol.render.height / (2 * diameterPixels * Math.tan(fov * Math.PI / 360));
      return { eye: target.map((value, axis) => value + cameraDirection[axis] * distance), target, fov, diameterPixels };
    });
    protocol.shots[`specimen-${name}-${label}`] = {
      lightDirection: sun.map((value) => value / Math.hypot(...sun)),
      capture: { roiPixels: 512, specimen: name, light: label },
      frames: Array.from({ length: 72 }, (_, index) => ({
        ...sizeSteps[Math.floor(index / 12)], index, seconds: index * protocol.render.stepSeconds
      }))
    };
  }
}
await writeFile(output, JSON.stringify(protocol, null, 2) + "\n", { flag: "wx" });
