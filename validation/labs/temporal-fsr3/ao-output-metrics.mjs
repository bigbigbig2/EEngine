import assert from "node:assert/strict";

function boxMean(values, width, height, radius) {
  const stride = width + 1;
  const integral = new Float64Array(stride * (height + 1));
  for (let y = 0; y < height; y++) {
    let row = 0;
    for (let x = 0; x < width; x++) {
      row += values[y * width + x];
      integral[(y + 1) * stride + x + 1] = integral[y * stride + x + 1] + row;
    }
  }
  const means = new Float64Array(width * height);
  const area = (2 * radius + 1) ** 2;
  for (let y = radius; y < height - radius; y++) {
    for (let x = radius; x < width - radius; x++) {
      const left = x - radius, top = y - radius;
      const right = x + radius + 1, bottom = y + radius + 1;
      means[y * width + x] = (integral[bottom * stride + right] - integral[top * stride + right] -
        integral[bottom * stride + left] + integral[top * stride + left]) / area;
    }
  }
  return means;
}

/** Symmetric flat-region high-pass metric on actual display pixels. This is a
 * noise proxy, not an AO ground truth, image-acceptance or performance claim.
 * Both images use the same mask from their averaged low-frequency signal.
 */
export function aoOutputNoise(spatial, reconstructed) {
  assert.equal(spatial.width, reconstructed.width);
  assert.equal(spatial.height, reconstructed.height);
  const { width, height } = spatial;
  const a = spatial.values, b = reconstructed.values;
  assert.equal(a.length, width * height);
  assert.equal(b.length, a.length);
  const lowA = boxMean(a, width, height, 2);
  const lowB = boxMean(b, width, height, 2);
  const reference = Float64Array.from(lowA, (value, i) => (value + lowB[i]) / 2);
  let spatialEnergy = 0, reconstructedEnergy = 0, count = 0;
  for (let y = 8; y < height - 8; y++) {
    for (let x = 8; x < width - 8; x++) {
      const i = y * width + x;
      // Exclude neutral background, deep contact gradients and geometry edges.
      if (reference[i] <= 0.6 || reference[i] >= 0.998) continue;
      let minimum = reference[i], maximum = reference[i];
      for (const offset of [-5, 5, -5 * width, 5 * width]) {
        minimum = Math.min(minimum, reference[i + offset]);
        maximum = Math.max(maximum, reference[i + offset]);
      }
      if (maximum - minimum > 0.01) continue;
      spatialEnergy += (a[i] - lowA[i]) ** 2;
      reconstructedEnergy += (b[i] - lowB[i]) ** 2;
      count++;
    }
  }
  assert.ok(count > 1000, "Too few flat AO pixels for an output noise observation");
  return { pixels: count, spatialRms: Math.sqrt(spatialEnergy / count),
    reconstructedRms: Math.sqrt(reconstructedEnergy / count),
    rmsRatio: Math.sqrt(reconstructedEnergy / spatialEnergy) };
}
