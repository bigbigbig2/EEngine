import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import {sunShadowActiveTileBytes,sunShadowClassifyAndPreMarchWgsl,sunShadowCwbvh8ActiveTilesWgsl,sunShadowDistanceHaloWgsl} from "../../.test-dist/shaders/lighting/sun_shadow_v2.js";

test("Sun typed tile lists retain capacity and disjoint actual lane ownership",()=>{
  for (const n of [1,31,32,33,32400]) {
    assert.equal(sunShadowActiveTileBytes(n,false),16+8*n);
    assert.equal(sunShadowActiveTileBytes(n,true),16+24*n);
    const owner=new Set();
    for(let tile=0;tile<n;tile++) for(let support=0;support<2;support++) for(let word=0;word<2;word++){
      const at=4+2*n+4*tile+2*support+word;
      assert.ok(at<sunShadowActiveTileBytes(n,true)/4);
      assert.ok(!owner.has(at));owner.add(at);
    }
    assert.equal(owner.size,4*n);
  }
  const classify=sunShadowClassifyAndPreMarchWgsl("stable-pcf",true,"smrt",true,true,false,false,true);
  assert.match(classify,/if \(\(cb_mask&1u\)!=0u\)/);
  assert.match(classify,/SUN_TILE_OPAQUE_WORK,\(cb_mask&1u\)!=0u/);
  assert.match(classify,/trace_ray=sun_geometry_query_ray/);
  const halo=sunShadowDistanceHaloWgsl(false,true);
  assert.match(halo,/previous&SUN_TILE_OPAQUE_WORK/);
  assert.match(halo,/previous&64u/);
  const opaque=sunShadowCwbvh8ActiveTilesWgsl(false,true,false,false,false,false,false,false,false,true,true);
  const trans=sunShadowCwbvh8ActiveTilesWgsl(true,true,false,false,false,false,false,false,false,false,true);
  assert.match(opaque,/if\(route_trans!=false\)/);assert.match(trans,/if\(route_trans!=true\)/);
  assert.match(trans,/raw_tint_out\[pixel_idx\]=0xffffffffu/);
  assert.ok(opaque.indexOf("if(route_trans!=false)")<opaque.indexOf("let cam_dist = length(position - cam_pos)"));
  assert.ok(!sunShadowClassifyAndPreMarchWgsl("stable-pcf",true,"smrt",true).includes("wg_sun_lane_masks"));
});

test("Sun classification reuses one authoritative raw geometry/material decode across certificate and sampled-route facts",()=>{
  const wgsl=sunShadowClassifyAndPreMarchWgsl("stable-pcf",true,"smrt",true,true,false,true,true);
  assert.equal((wgsl.match(/sun_source_support_normal\(pixel,raw_mapped_normal,sun_dir\)/g)||[]).length,1);
  assert.match(wgsl,/let trace_source=raw_source_normal;/);
  assert.match(wgsl,/let trace_geometry=raw_geometry_normal;/);
  assert.match(wgsl,/select\(view_dir,raw_source_normal,rt2_valid\)/);
});
