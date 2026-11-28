import test from "node:test";
import assert from "node:assert/strict";
import {
  GI_LBVH_MORTON_WGSL,
  GI_LBVH_RADIX_HISTOGRAM_WGSL,
  GI_LBVH_RADIX_PREFIX_WGSL,
  GI_LBVH_RADIX_SCATTER_WGSL,
  GI_LBVH_REFIT_LEVEL_WGSL,
  GI_LBVH_WRITE_LEAVES_WGSL,
  GI_SCENE_FAST_TOP_LIMIT,
  GI_SCENE_INSTANCE_LIMIT,
  giMortonCode30,
} from "../../.test-dist/shaders/gi/gi_scene_query.js";
import {
  GI_SURFACE_CACHE_LOCAL_WORDS,
  GI_SURFACE_CACHE_RESET_LOCAL_WGSL,
  giSurfaceCacheOwnerWgsl,
} from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import { giWorldSdfComposeWgsl } from "../../.test-dist/shaders/gi/gi_world_sdf.js";

/** Exact CPU mirror of our GPU 4-pass 8-bit reduce-then-scan radix sort (256 threads/wg). */
function radixSort4PassCpu(keysIn, valsIn) {
  const n = keysIn.length;
  const groupCount = Math.ceil(n / 256);
  let inK = Uint32Array.from(keysIn);
  let inV = Uint32Array.from(valsIn);
  let outK = new Uint32Array(n);
  let outV = new Uint32Array(n);
  const blockHist = new Uint32Array(256 * groupCount);

  for (let pass = 0; pass < 4; pass++) {
    const shift = pass * 8;
    blockHist.fill(0);
    // 1. Histogram
    for (let g = 0; g < groupCount; g++) {
      const base = g * 256;
      const end = Math.min(n, base + 256);
      for (let i = base; i < end; i++) {
        const b = (inK[i] >>> shift) & 255;
        blockHist[b * groupCount + g]++;
      }
    }
    // 2. Prefix
    const bucketTotals = new Uint32Array(256);
    for (let b = 0; b < 256; b++) {
      let sum = 0;
      for (let g = 0; g < groupCount; g++) {
        const idx = b * groupCount + g;
        const c = blockHist[idx];
        blockHist[idx] = sum;
        sum += c;
      }
      bucketTotals[b] = sum;
    }
    let running = 0;
    for (let b = 0; b < 256; b++) {
      const off = running;
      running += bucketTotals[b];
      for (let g = 0; g < groupCount; g++) {
        blockHist[b * groupCount + g] += off;
      }
    }
    // 3. Stable scatter
    for (let g = 0; g < groupCount; g++) {
      const base = g * 256;
      const end = Math.min(n, base + 256);
      const localCount = new Uint32Array(256);
      for (let i = base; i < end; i++) {
        const b = (inK[i] >>> shift) & 255;
        const dst = blockHist[b * groupCount + g] + localCount[b]++;
        outK[dst] = inK[i];
        outV[dst] = inV[i];
      }
    }
    [inK, outK] = [outK, inK];
    [inV, outV] = [outV, inV];
  }
  return { keys: inK, vals: inV };
}

test("G3c constants and 30-bit Morton code interleaving", () => {
  assert.equal(GI_SCENE_FAST_TOP_LIMIT, 512);
  assert.equal(GI_SCENE_INSTANCE_LIMIT, 65536);
  assert.equal(giMortonCode30(0, 0, 0), 0);
  assert.equal(giMortonCode30(1, 0, 0), 1);
  assert.equal(giMortonCode30(0, 1, 0), 2);
  assert.equal(giMortonCode30(0, 0, 1), 4);
  assert.equal(giMortonCode30(1023, 1023, 1023), 0x3fffffff);
});

test("G3c 4-pass 8-bit Radix Sort matches exact sort & preserves all indices for N = 512, 4096, 65536", () => {
  for (const n of [512, 4096, 65536]) {
    const keys = new Uint32Array(n);
    const vals = new Uint32Array(n);
    let rng = 0x9e3779b9 ^ n;
    for (let i = 0; i < n; i++) {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      keys[i] = i % 17 === 0 ? 0xffffffff : giMortonCode30(rng & 1023, (rng >>> 10) & 1023, (rng >>> 20) & 1023);
      vals[i] = i;
    }
    const sorted = radixSort4PassCpu(keys, vals);
    const seen = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      if (i > 0) {
        assert.ok(sorted.keys[i - 1] <= sorted.keys[i], `not sorted at i=${i} for N=${n}`);
      }
      const v = sorted.vals[i];
      assert.equal(seen[v], 0, `duplicate val ${v}`);
      seen[v] = 1;
      assert.equal(sorted.keys[i], keys[v], `key/val mismatch at i=${i}`);
    }
  }
});

test("G3a/G3b/G3c WGSL contract: bindings, entry points, and anchor A4/A8 invariants", () => {
  assert.equal(GI_SURFACE_CACHE_LOCAL_WORDS, 2);
  for (const [name, wgsl, entry] of [
    ["morton", GI_LBVH_MORTON_WGSL, "fn gi_lbvh_morton"],
    ["hist", GI_LBVH_RADIX_HISTOGRAM_WGSL, "fn gi_lbvh_radix_histogram"],
    ["prefix", GI_LBVH_RADIX_PREFIX_WGSL, "fn gi_lbvh_radix_prefix"],
    ["scatter", GI_LBVH_RADIX_SCATTER_WGSL, "fn gi_lbvh_radix_scatter"],
    ["leaves", GI_LBVH_WRITE_LEAVES_WGSL, "fn gi_lbvh_write_leaves"],
    ["refit", GI_LBVH_REFIT_LEVEL_WGSL, "fn gi_lbvh_refit_level"],
    ["resetLocal", GI_SURFACE_CACHE_RESET_LOCAL_WGSL, "fn gi_surface_cache_reset_local"],
  ]) {
    assert.ok(wgsl.includes(entry), `Missing ${entry} in ${name}`);
  }
  const cacheWgsl = giSurfaceCacheOwnerWgsl(false);
  assert.ok(cacheWgsl.includes("@group(1) @binding(7) var<storage, read_write> gi_surface_cache_local"));
  assert.ok(cacheWgsl.includes("gi_surface_cache_dirty_boxes"));
  assert.ok(cacheWgsl.includes("gi_surface_cache_dynamic_mask"));
  assert.ok(cacheWgsl.includes("gi_eval_local_light_irradiance"));
  assert.ok(cacheWgsl.includes("localIrr.xyz + indirect.xyz"));

  const sdfWgsl = giWorldSdfComposeWgsl();
  assert.ok(sdfWgsl.includes("@group(0) @binding(10) var<storage, read> gi_world_sdf_dynamic_mask"));
});
