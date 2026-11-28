import assert from "node:assert/strict";
import test from "node:test";
import {
  giSurfaceCacheAxis, giSurfaceCacheCellSize, giSurfaceCacheChecksum, giSurfaceCacheHash, giSurfaceCacheLod,
  giSurfaceCacheMix32, giSurfaceCacheQuantize, giSurfaceCacheSeed, GI_SURFACE_CACHE_CAPACITY, GI_SURFACE_CACHE_D0,
  GI_SURFACE_CACHE_S0,
} from "../../.test-dist/shaders/gi/gi_surface_cache.js";

// G1 step 4 (World surface radiance cache): pure CPU key/hash logic, no GPU involved. These
// mirror the WGSL functions in gi_surface_cache.ts exactly (gi_surface_cache_cell_size,
// gi_surface_cache_axis, gi_surface_cache_seed, gi_surface_cache_checksum) so a regression in
// either side's math is easy to notice even without a GPU run.

test("giSurfaceCacheCellSize: s0 inside d0, doubles each log2 band, clamps at level 4", () => {
  assert.equal(giSurfaceCacheCellSize(0), GI_SURFACE_CACHE_S0, "closer than d0 clamps to level 0");
  assert.equal(giSurfaceCacheCellSize(GI_SURFACE_CACHE_D0), GI_SURFACE_CACHE_S0);
  assert.equal(giSurfaceCacheCellSize(GI_SURFACE_CACHE_D0 * 2 - 0.001), GI_SURFACE_CACHE_S0, "just under the next band");
  assert.equal(giSurfaceCacheCellSize(GI_SURFACE_CACHE_D0 * 2), GI_SURFACE_CACHE_S0 * 2, "band boundary rounds up a level");
  assert.equal(giSurfaceCacheCellSize(GI_SURFACE_CACHE_D0 * 4), GI_SURFACE_CACHE_S0 * 4);
  assert.equal(giSurfaceCacheCellSize(GI_SURFACE_CACHE_D0 * 1000), GI_SURFACE_CACHE_S0 * 16, "clamped to level 4 (16x)");
});

test("giSurfaceCacheLod: integer level matches the exponent cellSize actually used", () => {
  for (const distance of [0, 1, 4, 8, 16, 32, 64, 1000]) {
    const level = giSurfaceCacheLod(distance);
    const size = giSurfaceCacheCellSize(distance);
    assert.equal(size, GI_SURFACE_CACHE_S0 * 2 ** level, `distance ${distance}`);
    assert.ok(level >= 0 && level <= 4);
  }
});

test("giSurfaceCacheQuantize: floors toward negative infinity at cell size s", () => {
  assert.deepEqual(giSurfaceCacheQuantize([0, 0, 0], 0.25), [0, 0, 0]);
  assert.deepEqual(giSurfaceCacheQuantize([0.24, 0, 0], 0.25), [0, 0, 0]);
  assert.deepEqual(giSurfaceCacheQuantize([0.26, 0, 0], 0.25), [1, 0, 0]);
  assert.deepEqual(giSurfaceCacheQuantize([-0.01, 0, 0], 0.25), [-1, 0, 0]);
});

test("giSurfaceCacheAxis: picks the dominant component, 6-way, matching sign", () => {
  assert.equal(giSurfaceCacheAxis([1, 0, 0]), 0, "+X");
  assert.equal(giSurfaceCacheAxis([-1, 0, 0]), 1, "-X");
  assert.equal(giSurfaceCacheAxis([0, 1, 0]), 2, "+Y");
  assert.equal(giSurfaceCacheAxis([0, -1, 0]), 3, "-Y");
  assert.equal(giSurfaceCacheAxis([0, 0, 1]), 4, "+Z");
  assert.equal(giSurfaceCacheAxis([0, 0, -1]), 5, "-Z");
  // Slightly off-axis normals still resolve to their dominant axis.
  assert.equal(giSurfaceCacheAxis([0.9, 0.3, -0.1]), 0);
  assert.equal(giSurfaceCacheAxis([-0.2, -0.95, 0.1]), 3);
});

test("giSurfaceCacheMix32: deterministic and spreads small inputs apart", () => {
  assert.equal(giSurfaceCacheMix32(0), giSurfaceCacheMix32(0), "deterministic");
  const values = new Set([1, 2, 3, 100, 12345].map((x) => giSurfaceCacheMix32(x)));
  assert.equal(values.size, 5, "distinct non-zero inputs produce distinct mixes (no collisions in this small sample)");
  // 0 is this hash's one fixed point (every xorshift/multiply step leaves 0 unchanged) —
  // that is a property of the mix itself, not a bug; gi_surface_cache_checksum's `| 1` is
  // what actually guarantees the stored key is never the empty-slot sentinel (tested below).
  assert.equal(giSurfaceCacheMix32(0), 0);
});

test("giSurfaceCacheChecksum: never zero (0 is the empty-slot sentinel)", () => {
  // Sweep a range of seeds including ones chosen to try to hit zero after the XOR/mix.
  for (let seed = 0; seed < 5000; seed++) {
    assert.notEqual(giSurfaceCacheChecksum(seed), 0, `seed ${seed}`);
  }
  // The seed that would make the pre-OR mix exactly 0 (if one exists nearby) still becomes
  // non-zero after the `| 1`.
  assert.notEqual(giSurfaceCacheChecksum(0x9e3779b9), 0);
});

test("giSurfaceCacheHash: always within [0, CAPACITY) and distributes across many keys without gross clustering", () => {
  const seen = new Map();
  let maxBucketHits = 0;
  const buckets = 64; // coarse histogram over a slice of the table, not the full 2^18 range
  for (let ix = -20; ix < 20; ix++) {
    for (let axis = 0; axis < 6; axis++) {
      for (let lod = 0; lod < 5; lod++) {
        const seed = giSurfaceCacheSeed([ix, 0, 0], axis, lod);
        const slot = giSurfaceCacheHash(seed);
        assert.ok(slot >= 0 && slot < GI_SURFACE_CACHE_CAPACITY, `slot ${slot} out of range`);
        const bucket = slot % buckets;
        const count = (seen.get(bucket) ?? 0) + 1;
        seen.set(bucket, count);
        maxBucketHits = Math.max(maxBucketHits, count);
      }
    }
  }
  const totalKeys = 40 * 6 * 5;
  // A reasonable hash should not dump a large fraction of keys into one histogram bucket.
  assert.ok(maxBucketHits < totalKeys / 4, `max bucket ${maxBucketHits} of ${totalKeys} total keys looks clustered`);
});

test("giSurfaceCacheSeed: distinguishes position, axis, and lod independently (thin-wall separation)", () => {
  const base = giSurfaceCacheSeed([3, -1, 7], 2, 1);
  assert.notEqual(giSurfaceCacheSeed([3, -1, 7], 3, 1), base, "different axis must change the seed");
  assert.notEqual(giSurfaceCacheSeed([3, -1, 7], 2, 2), base, "different lod must change the seed");
  assert.notEqual(giSurfaceCacheSeed([4, -1, 7], 2, 1), base, "different position must change the seed");
  // Opposite axes at the same quantized cell (the thin-wall case, design §3.2) must hash
  // differently so the two sides of a wall never land in the same checksum chain together.
  assert.notEqual(giSurfaceCacheChecksum(giSurfaceCacheSeed([3, -1, 7], 0, 1)),
    giSurfaceCacheChecksum(giSurfaceCacheSeed([3, -1, 7], 1, 1)), "+X and -X at the same cell must differ");
});
