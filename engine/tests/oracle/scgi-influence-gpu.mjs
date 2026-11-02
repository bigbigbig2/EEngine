import assert from "node:assert/strict";
import { planScgiAllocation } from "../../.test-dist/render/gi/ScgiCapacity.js";
import { scgiInfluenceLayout } from "../../.test-dist/render/gi/ScgiInfluenceLayout.js";
import { createScgiSupportFixture, scgiProfile } from "./scgi-fixture.mjs";

export async function runScgiInfluenceGpu(device) {
  const profiles = [];
  for (const radius of [1, 2]) profiles.push(await checkInfluence(device, radius));
  return { profiles, checked: profiles.reduce((sum, profile) => sum + profile.checked, 0) };
}

async function checkInfluence(device, spatialRadius) {
  const plan = planScgiAllocation(device.limits, {
    ...scgiProfile,
    patches: 64,
    resolution: 8,
    spatialRadius
  });
  const layout = scgiInfluenceLayout(plan.profile);
  const build = await createScgiSupportFixture(device, plan);
  const world = device.createBuffer({
    size: plan.world.bytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  });
  const index = device.createBuffer({
    size: plan.support.bytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
  });
  const read = device.createBuffer({
    size: index.size,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
  let checked = 0;
  try {
    for (const live of [64, 0, 32, 64]) {
      const words = new Uint32Array(plan.world.bytes / 4),
        f = new Float32Array(words.buffer);
      const patch = plan.world.ranges.patches.offset / 4,
        state = plan.world.ranges.cacheState.offset / 4;
      for (let c = 0; c < 2; c++) {
        f[27 + c * 4] = 2 ** c;
        words.set(new Uint32Array(new Int32Array([-4, -4, -4]).buffer), 40 + c * 4);
      }
      for (let slot = 0; slot < live; slot++) {
        const at = patch + slot * 76;
        f.set([-0.001 + (slot % 3) * 0.2, -0.5, 0.25], at);
        words[at + 21] = slot % 2;
        words[at + 23] = 0xfffffffe - slot;
        words[state + slot * 4 + 3] = 1;
      }
      device.queue.writeBuffer(world, 0, words);
      const encoder = device.createCommandEncoder();
      build(encoder, world, index);
      encoder.copyBufferToBuffer(index, 0, read, 0, index.size);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const output = new Uint32Array(read.getMappedRange());
      assert.equal(output[2], 0, "complete influence capacity, no partial list accepted");
      for (let tier = 0; tier < layout.tiers; tier++)
        for (let c = 0; c < 2; c++) {
          let memberships = 0;
          for (let x = 0; x < layout.resolution; x++)
            for (let y = 0; y < layout.resolution; y++)
              for (let z = 0; z < layout.resolution; z++) {
                const cell =
                  tier * layout.cells +
                  c * layout.resolution ** 3 +
                  (x * layout.resolution + y) * layout.resolution +
                  z;
                const expected = [],
                  scale = 2 ** c,
                  radius = scale * (tier + 1);
                for (let slot = 0; slot < live; slot++) {
                  if (words[patch + slot * 76 + 21] !== c) continue;
                  const position = [...f.subarray(patch + slot * 76, patch + slot * 76 + 3)];
                  const coordinate = [x, y, z].map((v) => v - 6);
                  const center = position.map((v) => Math.floor(v / scale));
                  if (coordinate.some((v, i) => Math.abs(v - center[i]) > tier + 1)) continue;
                  const d2 = coordinate.reduce((sum, v, axis) => {
                    const low = v * scale,
                      closest = Math.max(low, Math.min(low + scale, position[axis]));
                    return sum + (closest - position[axis]) ** 2;
                  }, 0);
                  if (d2 <= radius * radius) expected.push(slot);
                }
                const count = output[plan.support.ranges.counts.offset / 4 + cell];
                const offset = output[plan.support.ranges.offsets.offset / 4 + cell];
                const base = plan.support.ranges[tier ? "wide" : "narrow"].offset / 4;
                const actual = [...output.subarray(base + offset, base + offset + count)].sort(
                  (a, b) => a - b
                );
                assert.deepEqual(actual, expected, "all surfels incl negative cells, halo and dense overlap");
                assert.equal(output[plan.support.ranges.cursors.offset / 4 + cell], count);
                memberships += count;
                checked++;
              }
          if (c === 0) assert.ok(memberships <= output[tier]);
        }
      read.unmap();
    }
    return { checked, spatialRadius, profiles: [64, 0, 32, 64], completeDenseOverlap: true };
  } finally {
    world.destroy();
    index.destroy();
    read.destroy();
  }
}
