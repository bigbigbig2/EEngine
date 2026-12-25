import assert from "node:assert/strict";
import test from "node:test";
import {
  GiSurfaceCacheCpuTable,
  GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS,
  GI_SURFACE_CACHE_CAPACITY,
  GI_SURFACE_CACHE_COUNTER_WORDS,
  GI_SURFACE_CACHE_D0,
  GI_SURFACE_CACHE_FEEDBACK_BIT,
  GI_SURFACE_CACHE_KEY_CLAIMING,
  GI_SURFACE_CACHE_KEY_EMPTY,
  GI_SURFACE_CACHE_KEY_TOMBSTONE,
  GI_SURFACE_CACHE_LOOKUP_WGSL,
  GI_SURFACE_CACHE_S0,
  giSurfaceCacheAxis,
  giSurfaceCacheCellSize,
  giSurfaceCacheChecksum,
  giSurfaceCacheHash,
  giSurfaceCacheKeyIsLive,
  giSurfaceCacheLod,
  giSurfaceCacheMix32,
  giSurfaceCacheOwnerWgsl,
  giSurfaceCacheQuantize,
  giSurfaceCacheSeed,
} from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import {
  giScreenProbeOctSpatialShWgsl,
  giScreenProbeWorldShadeCwbvh8Wgsl,
} from "../../.test-dist/shaders/gi/gi_screen_probe.js";
import { giSurfaceCacheSplitShadeWgsl } from "../../.test-dist/shaders/gi/gi_surface_cache_cwbvh8.js";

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
  assert.equal(giSurfaceCacheAxis([0.9, 0.3, -0.1]), 0);
  assert.equal(giSurfaceCacheAxis([-0.2, -0.95, 0.1]), 3);
});

test("giSurfaceCacheMix32 & giSurfaceCacheChecksum: checksum is always odd >= 3 and never collides with sentinels 0/1/2", () => {
  assert.equal(giSurfaceCacheMix32(0), 0);
  for (let seed = 0; seed < 5000; seed++) {
    const cs = giSurfaceCacheChecksum(seed);
    assert.ok(cs >= 3 && (cs & 1) === 1, `seed ${seed} produced invalid checksum ${cs}`);
    assert.equal(giSurfaceCacheKeyIsLive(cs), true);
  }
  // Exact fixed point where mix32(seed ^ 0x9e3779b9) === 0 -> raw (0 | 1) === 1 -> must remap to 3, never CLAIMING (1)!
  const zeroMixChecksum = giSurfaceCacheChecksum(0x9e3779b9);
  assert.equal(zeroMixChecksum, 3);
  assert.notEqual(zeroMixChecksum, GI_SURFACE_CACHE_KEY_EMPTY);
  assert.notEqual(zeroMixChecksum, GI_SURFACE_CACHE_KEY_CLAIMING);
  assert.notEqual(zeroMixChecksum, GI_SURFACE_CACHE_KEY_TOMBSTONE);
  assert.equal(giSurfaceCacheKeyIsLive(0), false);
  assert.equal(giSurfaceCacheKeyIsLive(1), false);
  assert.equal(giSurfaceCacheKeyIsLive(2), false);
});

test("giSurfaceCacheHash & giSurfaceCacheSeed: distributes across table and separates thin-wall opposite normals", () => {
  const seen = new Map();
  let maxBucketHits = 0;
  const buckets = 64;
  for (let ix = -20; ix < 20; ix++) {
    for (let axis = 0; axis < 6; axis++) {
      for (let lod = 0; lod < 5; lod++) {
        const seed = giSurfaceCacheSeed([ix, 0, 0], axis, lod);
        const slot = giSurfaceCacheHash(seed);
        assert.ok(slot >= 0 && slot < GI_SURFACE_CACHE_CAPACITY);
        const bucket = slot % buckets;
        const count = (seen.get(bucket) ?? 0) + 1;
        seen.set(bucket, count);
        maxBucketHits = Math.max(maxBucketHits, count);
      }
    }
  }
  assert.ok(maxBucketHits < (40 * 6 * 5) / 4);
  const base = giSurfaceCacheSeed([3, -1, 7], 2, 1);
  assert.notEqual(giSurfaceCacheSeed([3, -1, 7], 3, 1), base);
  assert.notEqual(giSurfaceCacheSeed([3, -1, 7], 2, 2), base);
  assert.notEqual(giSurfaceCacheSeed([4, -1, 7], 2, 1), base);
});

test("C1 counterexample 1: 3 colliding keys with same primary & distinct checksums remain reachable after deleting middle key", () => {
  const cap = 64;
  const targetPrimary = 19;
  const colliding = [];
  for (let x = 0; colliding.length < 4 && x < 100000; x++) {
    const cell = [x, 5, -3];
    const seed = giSurfaceCacheSeed(cell, 2, 1);
    if (seed % cap === targetPrimary) {
      const cs = giSurfaceCacheChecksum(seed);
      if (!colliding.some((c) => c.cs === cs)) {
        colliding.push({ cell, seed, cs });
      }
    }
  }
  assert.equal(colliding.length, 4);

  const table = new GiSurfaceCacheCpuTable(cap);
  const r0 = table.lookupOrCreate(colliding[0].cell, 2, 1);
  const r1 = table.lookupOrCreate(colliding[1].cell, 2, 1);
  const r2 = table.lookupOrCreate(colliding[2].cell, 2, 1);
  assert.equal(r0.slot, targetPrimary);
  assert.equal(r1.slot, (targetPrimary + 1) % cap);
  assert.equal(r2.slot, (targetPrimary + 2) % cap);

  table.setReady(r0.slot, [0.2, 0.3, 0.4]);
  table.setReady(r1.slot, [0.5, 0.6, 0.7]);
  table.setReady(r2.slot, [0.8, 0.9, 1.0]);
  // Also populate cross-LOD neighbors for k2 to exercise all 4 consumer lookup families.
  const c2Coarser = [colliding[2].cell[0] >> 1, colliding[2].cell[1] >> 1, colliding[2].cell[2] >> 1];
  const c2Finer = [colliding[2].cell[0] << 1, colliding[2].cell[1] << 1, colliding[2].cell[2] << 1];
  const rc = table.lookupOrCreate(c2Coarser, 2, 2);
  const rf = table.lookupOrCreate(c2Finer, 2, 0);
  table.setReady(rc.slot, [0.1, 0.1, 0.1]);
  table.setReady(rf.slot, [0.9, 0.9, 0.9]);

  // Delete middle colliding entry -> becomes TOMBSTONE (2), NOT EMPTY (0).
  table.deleteSlot(r1.slot);
  assert.equal(table.keys[r1.slot], GI_SURFACE_CACHE_KEY_TOMBSTONE);

  // Querying middle key across all 4 consumer families returns unready/absent.
  const q1 = table.queryAllFamilies(colliding[1].cell, 2, 1);
  assert.equal(q1.diffuseSlot, -1);
  assert.equal(q1.neighborhoodSlot, -1);

  // Querying 3rd colliding key across diffuse, specular, neighborhood, and cross-LOD stays 100% reachable!
  const q2 = table.queryAllFamilies(colliding[2].cell, 2, 1);
  assert.equal(q2.diffuseSlot, r2.slot);
  assert.equal(q2.neighborhoodSlot, r2.slot);
  assert.ok(q2.specularSlots.includes(r2.slot));
  assert.equal(q2.crossLodCoarserSlot, rc.slot);
  assert.equal(q2.crossLodFinerSlot, rf.slot);

  // Re-inserting k2 must find its existing slot at primary+2 (never duplicating into the tombstone at primary+1!).
  const r2Again = table.lookupOrCreate(colliding[2].cell, 2, 1);
  assert.equal(r2Again.created, false);
  assert.equal(r2Again.slot, r2.slot);

  // Inserting a brand-new 4th colliding key reclaims the tombstone slot at primary+1.
  const r3 = table.lookupOrCreate(colliding[3].cell, 2, 1);
  assert.equal(r3.created, true);
  assert.equal(r3.slot, r1.slot);
});

test("C1 counterexample 2 & 4: concurrent same-key claim yields <= 1 live record, and CLAIMING / STATE_NEW / stale records are unreadable across all 4 consumer families", () => {
  const table = new GiSurfaceCacheCpuTable(64);
  const cell = [12, -4, 9];
  const seed = giSurfaceCacheSeed(cell, 0, 1);
  const primary = seed % 64;

  // Pre-poison slot memory with fake READY radiance before claiming to verify zeroing & lock isolation.
  table.radiance[primary * 3] = 99;
  table.life[primary] = 2 << 16; // stale STATE_READY

  const claimA = table.beginClaim(cell, 0, 1);
  assert.equal(claimA.status, "claimed");
  assert.equal(table.keys[claimA.slot], GI_SURFACE_CACHE_KEY_CLAIMING);

  // Racing thread B attempting to insert the exact same key while A is in CLAIMING must yield (never claim primary+1).
  const claimB = table.beginClaim(cell, 0, 1);
  assert.equal(claimB.status, "blocked_claiming");

  // While in CLAIMING, all 4 consumer lookup families must reject the slot despite stale life == READY!
  const duringClaim = table.queryAllFamilies(cell, 0, 1);
  assert.equal(duringClaim.diffuseSlot, -1);
  assert.equal(duringClaim.neighborhoodSlot, -1);
  assert.equal(duringClaim.specularSlots.length, 0);

  // Commit A -> transitions to STATE_NEW with zeroed radiance. Still unreadable until birth+first update mark READY!
  claimA.commit();
  assert.equal(table.radiance[claimA.slot * 3], 0);
  const whileNew = table.queryAllFamilies(cell, 0, 1);
  assert.equal(whileNew.diffuseSlot, -1);
  assert.equal(whileNew.neighborhoodSlot, -1);
  assert.equal(whileNew.specularSlots.length, 0);

  // Retry B after A committed -> resolves to A's existing slot; live record count for identity === 1.
  const afterCommitB = table.lookupOrCreate(cell, 0, 1);
  assert.equal(afterCommitB.found, true);
  assert.equal(afterCommitB.created, false);
  assert.equal(afterCommitB.slot, claimA.slot);

  let liveMatches = 0;
  for (let s = 0; s < table.capacity; s++) {
    if (giSurfaceCacheKeyIsLive(table.keys[s]) && table.identityMatches(s, cell, 0, 1)) {
      liveMatches++;
    }
  }
  assert.equal(liveMatches, 1);
});

test("C1 counterexample 3: distinct quantized coordinates with identical 32-bit seed & checksum never alias", () => {
  const table = new GiSurfaceCacheCpuTable(64);
  const forcedSeed = 0x13579bdf;
  const cellA = [10, 20, 30];
  const cellB = [-77, 42, 108];

  const slotA = table.lookupOrCreate(cellA, 4, 1, forcedSeed);
  table.setReady(slotA.slot, [1.0, 0.0, 0.0]);

  // Without Plane-1 128-bit identity disambiguation, cellB with identical forcedSeed & checksum would read cellA!
  const beforeB = table.queryAllFamilies(cellB, 4, 1, forcedSeed);
  assert.equal(beforeB.diffuseSlot, -1);
  assert.equal(beforeB.neighborhoodSlot, -1);
  assert.equal(beforeB.specularSlots.length, 0);

  // Inserting cellB allocates the next probe slot instead of colliding onto slotA.
  const slotB = table.lookupOrCreate(cellB, 4, 1, forcedSeed);
  assert.equal(slotB.created, true);
  assert.notEqual(slotB.slot, slotA.slot);
  table.setReady(slotB.slot, [0.0, 1.0, 0.0]);

  assert.equal(table.findReadyCell(cellA, 4, 1, true, forcedSeed), slotA.slot);
  assert.equal(table.findReadyCell(cellB, 4, 1, true, forcedSeed), slotB.slot);
});

test("C1 WGSL contract: lookup & owner shaders enforce Plane-1 identity match, CLAIMING/TOMBSTONE sentinels, and payload zeroing", () => {
  assert.match(GI_SURFACE_CACHE_LOOKUP_WGSL, /GI_SURFACE_CACHE_KEY_CLAIMING/);
  assert.match(GI_SURFACE_CACHE_LOOKUP_WGSL, /GI_SURFACE_CACHE_KEY_TOMBSTONE/);
  assert.match(GI_SURFACE_CACHE_LOOKUP_WGSL, /gi_surface_cache_identity_matches/);
  assert.match(GI_SURFACE_CACHE_LOOKUP_WGSL, /gi_surface_cache_write_identity/);
  const ownerWgsl = giSurfaceCacheOwnerWgsl(false);
  assert.match(ownerWgsl, /!gi_surface_cache_key_is_live\(key\)/);
  assert.match(ownerWgsl, /GI_SURFACE_CACHE_KEY_TOMBSTONE/);
  const lookupStart=GI_SURFACE_CACHE_LOOKUP_WGSL.indexOf("fn gi_surface_cache_lookup_or_create(");
  const lookupEnd=GI_SURFACE_CACHE_LOOKUP_WGSL.indexOf("fn gi_surface_cache_lookup_existing(",lookupStart);
  const lookup=GI_SURFACE_CACHE_LOOKUP_WGSL.slice(lookupStart,lookupEnd);
  assert.match(lookup,/pendingClaim/);
  assert.doesNotMatch(lookup,/atomicStore\(&gi_surface_cache_keys\[claimSlot\], checksum\)/,
    "a relaxed atomic key must not publish non-atomic identity within claim dispatch");
  assert.match(ownerWgsl,/if key==GI_SURFACE_CACHE_KEY_CLAIMING[\s\S]*?atomicStore\(&gi_surface_cache_keys\[i\],key\)/,
    "publish complete identity only at the existing next decay owner boundary");
});

test("C2 SHaRC 2.0 contract: 8,192-word active bitset, in-place compactQueues indirect args, 9-coeff SH-L2 Clamped-Cosine feedback, and non-renormalized UNKNOWN rays", () => {
  assert.equal(GI_SURFACE_CACHE_ACTIVE_BITSET_WORDS, GI_SURFACE_CACHE_CAPACITY / 32);
  assert.equal(GI_SURFACE_CACHE_COUNTER_WORDS, 28);
  assert.equal(GI_SURFACE_CACHE_FEEDBACK_BIT, 1 << 24);

  const ownerWgsl = giSurfaceCacheOwnerWgsl(true);
  assert.match(ownerWgsl, /countTrailingZeros\(mask\)/);
  assert.match(ownerWgsl, /fn gi_surface_cache_compact_queues/);
  assert.match(ownerWgsl, /if validRays == kRays/);
  assert.match(ownerWgsl, /bounceRadiance = bounceSum \* \(1\.0 \/ f32\(validRays\)\);/);
  assert.match(ownerWgsl, /let kValid = clamp\(validRays, 1\.0, kTotal\);/);

  const octFeedbackWgsl = giScreenProbeOctSpatialShWgsl(8, true);
  assert.match(octFeedbackWgsl, /gi_surface_cache_apply_sh2_feedback/);
  assert.match(octFeedbackWgsl, /fbShR/);
  assert.match(octFeedbackWgsl, /0\.9375/);
  assert.match(octFeedbackWgsl, /0\.078125/);
  assert.match(octFeedbackWgsl, /0\.234375/);
});

test("R1.04 SHaRC call-tree compression: single dispatch site in split_shade, world_shade, and update_trace", () => {
  const countMatches = (src, re) => (src.match(re) ?? []).length;

  // 1. gi_sc_split_shade: single shared SHaRC + sky dispatch site per bounce ray
  const splitSrc = giSurfaceCacheSplitShadeWgsl(true);
  const splitEntry = splitSrc.slice(splitSrc.indexOf("fn gi_sc_split_shade("));
  assert.equal(countMatches(splitEntry, /gi_world_radiance_core\(/g), 1);
  assert.equal(countMatches(splitEntry, /gi_world_radiance_bilinear_only\(/g), 1);
  assert.equal(countMatches(splitEntry, /gi_world_irradiance\(/g), 1);
  assert.equal(countMatches(splitEntry, /gi_environment\(/g), 1);
  assert.equal(countMatches(splitEntry, /gi_world_radiance_bilinear_lookup\(|gi_world_radiance_bounce\(|gi_world_radiance_ex\(/g), 0);

  // 2. gi_screen_probe_world_shade_cwbvh8: static path keeps unified probe_ex + bilinear_only (R1.04 stop-loss: avoids DXC single-use inline bloat)
  const worldShadeSrc = giScreenProbeWorldShadeCwbvh8Wgsl(true);
  const worldShadeEntry = worldShadeSrc.slice(worldShadeSrc.indexOf("fn gi_screen_probe_world_shade_cwbvh8("));
  assert.equal(countMatches(worldShadeEntry, /gi_world_radiance_probe_bilinear_only\(/g), 1);

  // 3. gi_surface_cache_update_trace: single shared SHaRC lookup + single gi_world_trace_occluded call site
  const ownerSrc = giSurfaceCacheOwnerWgsl(true, true);
  const utStart = ownerSrc.indexOf("fn gi_surface_cache_update_trace(");
  const utEnd = ownerSrc.indexOf("fn gi_surface_cache_diffuse_coplanar_indirect(", utStart);
  assert.ok(utStart > 0 && utEnd > utStart);
  const utBody = ownerSrc.slice(utStart, utEnd);
  assert.equal(countMatches(utBody, /gi_world_radiance_core\(/g), 1);
  assert.equal(countMatches(utBody, /gi_world_radiance_bilinear_only\(/g), 1);
  assert.equal(countMatches(utBody, /gi_world_trace_occluded\(/g), 1);
  assert.equal(countMatches(utBody, /gi_world_radiance_bilinear_lookup\(|gi_world_radiance_bounce\(|gi_world_radiance_ex\(|gi_world_radiance_lookup\(/g), 0);
});
