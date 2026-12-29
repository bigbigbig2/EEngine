import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync,existsSync} from "node:fs";
import {GLASS_SECONDARY_QUALIFY,GLASS_SECONDARY_QUALIFY_COMPACT,GLASS_SECONDARY_SEAM_MARK,GLASS_SECONDARY_SEAM_MARK_COMPACT} from "../../.test-dist/shaders/lighting/glass_secondary_transport.js";

test("legacy and compact Glass use the same physical raster/source/depth qualification",()=>{
 for(const code of [GLASS_SECONDARY_QUALIFY,GLASS_SECONDARY_QUALIFY_COMPACT]){
  assert.match(code,/hit.identity.y!=ordinals\[key.instance_slot\]/);
  assert.match(code,/hit.geometry.x!=cold_cluster_product\(descriptorMeta\)/);
  assert.match(code,/hit.geometry.y!=eengine_instance_geometry_generation\(instance\)/);
  assert.match(code,/hit.geometry.w!=descriptorMeta.cluster_id/);
  assert.match(code,/bitcast<u32>\(hit.uvUnknown.w\)&127u/);
  assert.match(code,/error <= 32u/);
  assert.match(code,/let source_depth_proved = \(hit.work.w & 0xa0000000u\) != 0u/);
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

test("current Glass cannot activate the historical diagnostic-only optical solver",()=>{
 const root=new URL("../../src/",import.meta.url);
 for(const file of ["render/lighting/GlassSecondaryTransport.ts","render/gi/SecondaryTransport.ts","devtools/CaptureOverrides.ts","shaders/gi/gi_forward_incident.ts","shaders/gi/gi_forward_secondary.ts"]){
  assert.doesNotMatch(readFileSync(new URL(file,root),"utf8"),/candidate\.transport-(?:optical-reconnect|current-glass-pilots)|GI_OPTICAL_(?:CONNECTION|ADAPTIVE)|GlassCurrentPilotOwner|requestOpticalAdaptiveGuide|requestOpticalConnection/);
 }
 assert.equal(existsSync(new URL("shaders/lighting/glass_optical_connection.ts",root)),false);
 const source=readFileSync(new URL("render/lighting/GlassSecondaryTransport.ts",root),"utf8");
 assert.match(source,/const requestOpticalSamples=input.opticalVirtualMotionOut!=null/);
 assert.match(source,/const domainPlan=planTransportDomain/);
 assert.match(source,/history\?historyP!\[1\]!/);
});
