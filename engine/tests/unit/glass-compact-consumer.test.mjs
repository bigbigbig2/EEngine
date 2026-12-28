import test from "node:test";
import assert from "node:assert/strict";
import {GLASS_SECONDARY_QUALIFY,GLASS_SECONDARY_QUALIFY_COMPACT,GLASS_SECONDARY_SEAM_MARK,GLASS_SECONDARY_SEAM_MARK_COMPACT} from "../../.test-dist/shaders/lighting/glass_secondary_transport.js";

test("legacy and compact Glass use the same physical raster/source/depth qualification",()=>{
 for(const code of [GLASS_SECONDARY_QUALIFY,GLASS_SECONDARY_QUALIFY_COMPACT]){
  assert.match(code,/hit.identity.y!=ordinals\[key.instance_slot\]/);
  assert.match(code,/hit.geometry.x!=cold_cluster_product\(descriptorMeta\)/);
  assert.match(code,/hit.geometry.y!=eengine_instance_geometry_generation\(instance\)/);
  assert.match(code,/hit.geometry.w!=descriptorMeta.cluster_id/);
  assert.match(code,/bitcast<u32>\(hit.uvUnknown.w\)&127u/);
  assert.match(code,/error <= 32u/);
  assert.match(code,/hit.work.w & 0x80000000u/);
  assert.match(code,/ee_authored_valid_specular_normal\(facing,wi,mapped\)/);
 }
 assert.match(GLASS_SECONDARY_QUALIFY,/hits:array<GiSceneHit>/);
 assert.match(GLASS_SECONDARY_QUALIFY_COMPACT,/hits:array<u32>/);
 assert.match(GLASS_SECONDARY_QUALIFY_COMPACT,/gi_compact_material_extension_valid\(i\)/);
 assert.match(GLASS_SECONDARY_QUALIFY_COMPACT,/var hit=gi_compact_fact_load\(i,gi_compact_hit_capacity\(\)\)/);
 assert.match(GLASS_SECONDARY_QUALIFY_COMPACT,/gi_compact_fact_put\(i\*20u\+16u,hit.work\)/);
 assert.match(GLASS_SECONDARY_QUALIFY_COMPACT,/gi_compact_material_put4\(i\*24u\+8u,vec4f\(mapped,m.normal.w\)\)/);
 assert.doesNotMatch(GLASS_SECONDARY_QUALIFY_COMPACT,/gi_compact_material_extension_clear\(i\)/);
});
test("compact seam reads actual footer-qualified raw fact and keeps original silhouette/coverage guards",()=>{
 assert.match(GLASS_SECONDARY_SEAM_MARK_COMPACT,/gi_compact_fact_load\(i,gi_compact_hit_capacity\(\)\)/);
 assert.doesNotMatch(GLASS_SECONDARY_SEAM_MARK_COMPACT,/hits:array<GiSceneHit>/);
 for(const code of [GLASS_SECONDARY_SEAM_MARK,GLASS_SECONDARY_SEAM_MARK_COMPACT]){
  assert.match(code,/pureSilhouetteMiss/);assert.match(code,/oldDepthQualified/);
  assert.match(code,/hit.geometry.x!=wantedProduct\|\|hit.geometry.y!=wantedGen/);
  assert.match(code,/seam_map\[slot\]=i\|\(key.primitive<<24u\)/);
 }
});
