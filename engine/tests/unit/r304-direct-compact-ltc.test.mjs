import test from 'node:test';
import assert from 'node:assert/strict';
import {opaqueDeferredLocalLightWgsl,opaqueDeferredLocalLightExtWgsl} from '../../.test-dist/shaders/opaque_deferred_lighting.js';
const p={physicalSun:false,sunShadows:false,clouds:false,globalIllumination:false,localLights:true,localShadows:false,localContactShadows:false,hasRectAreaLights:true,ambientOcclusion:'off',reflections:'off',hasCoat:true};
test('R3.04 generic Direct uses one actual route payload and reuses already decoded base LTC and canopy',()=>{
 const s=opaqueDeferredLocalLightWgsl(p); const a=s.slice(s.indexOf('fn native_local_accumulate_rect('),s.indexOf('fn shade_standard_material_direct('));
 const b=s.slice(s.indexOf('fn shade_standard_material_direct('),s.indexOf('// Group 0: Split Unified MRT'));
 assert.match(a,/if \(!extended\) \{\s*\*ltc_ctx = ltc_prepare_base_pixel\(mapped_normal,view_dir,\(\*fast_surf\).roughness,\(\*fast_surf\).f0\);\s*\} else \{\s*ensure_direct_extended_surface/);
 assert.equal((b.match(/route\s*=\s*deferred_local_load_route\(/g)||[]).length,1);
 assert.match(b,/let local_s1 = route\.s1/);
 assert.match(b,/return vec4f\(reflected.diffuse \+ reflected.specular,canopy_atten\)/);
 assert.match(s,/let local_direct = local_sample.rgb \* local_sample.a/);
 assert.doesNotMatch(s.slice(s.indexOf('let local_sample =')),/deferred_read_canopy_atten\(pixel, rt2.y\)/);
 const term=opaqueDeferredLocalLightWgsl({...p,lightingTerms:true});assert.match(term,/let can_terms = local_sample.a/);
 const ext=opaqueDeferredLocalLightExtWgsl({...p,hasRectAreaLights:false});assert.match(ext,/NativeLocalClosureRoute\(true,closure_pool_load_slab1\(pixel_u\)\)/);
});
import {opaqueDeferredLocalRectFastWgsl,opaqueDeferredLocalLightFastWgsl} from '../../.test-dist/shaders/opaque_deferred_lighting.js';
test('R3.04 Rect Fast emits exactly one real receiver classification and disjoint exact ext masks',()=>{
 const fast=opaqueDeferredLocalRectFastWgsl(p);
 const base=fast.slice(fast.indexOf('fn native_local_accumulate_base('),fast.indexOf('// Group 0: Split Unified MRT'));
 assert.match(base,/re_direct_standard_fast\(/);
 assert.doesNotMatch(base,/ensure_direct_extended_surface|re_direct_physical\(/);
 assert.doesNotMatch(fast,/fn ensure_direct_extended_surface\(/);
 const entry=fast.slice(fast.indexOf('fn shade_classified_base('));
 assert.equal((entry.match(/deferred_local_requires_extended\(/g)||[]).length,1);
 assert.match(entry,/deferred_local_requires_extended\(pixel,rt2.y\)\) \{ return true; \}/);
 assert.match(entry,/closure_mask_has_bit\(deferred_closure_ctrl\[st\+1u\],deferred_closure_ctrl\[st\+2u\],tbit\)/);
 assert.match(entry,/local_ext_tiles\[base\+1u\]=lo;local_ext_tiles\[base\+2u\]=hi/);
 const ext=opaqueDeferredLocalLightExtWgsl(p);
 assert.match(ext,/NativeLocalClosureRoute\(true,closure_pool_load_slab1\(pixel_u\)\)/);
 assert.match(ext,/closure_mask_has_bit\(local_ext_tiles\[base\+1u\],local_ext_tiles\[base\+2u\],bit\)/);
 assert.match(ext,/ltc_prepare_pixel/);
});

test('R3.04 Rect geometry retains the same record and nearest physical support across visibility and LTC',()=>{
 const s=opaqueDeferredLocalLightWgsl(p);
 const r=s.slice(s.indexOf('fn native_local_accumulate_rect('),s.indexOf('fn native_local_accumulate('));
 assert.equal((r.match(/let source = /g)||[]).length,1);
 assert.equal((r.match(/let dist2 = dot\(to_closest_vec, to_closest_vec\)/g)||[]).length,1);
 assert.match(r,/let base_above = max_z_n > 0.0/);
 assert.match(r,/if \(shadow <= 0.0\) \{ return; \}/);
 const fast=opaqueDeferredLocalLightFastWgsl(false,false);
 assert.match(fast,/let center_d = sqrt\(dist2\)/);
 assert.match(fast,/let l_dir = to_l \/ max\(center_d, 1.0e-7\)/);
 assert.match(fast,/inc_col = ld.col_rad.xyz \* spot_attenuation;\s*inc_col \*= light_sphere_distance_attenuation/);
});

test('R3.04 Rect Fast shares the complete actual DIRECT list and reuses the existing barrier',()=>{
 const s=opaqueDeferredLocalRectFastWgsl(p);
 const cache=s.slice(s.indexOf('fn native_prepare_base_local_cache('),s.indexOf('fn native_local_accumulate_base('));
 assert.match(cache,/local_data\.mode==1u && local_data\.admitted<=16u/);
 assert.match(cache,/local_light_receiver_tuple\(lid,0u,0u\)/);
 assert.match(cache,/wg_base_point\[lid\]/);assert.match(cache,/wg_base_spot\[lid\]/);assert.match(cache,/wg_base_rect\[lid\]/);
 assert.match(s,/if cached \{tuple=wg_base_tuples\[i\];\}\s*else \{tuple=local_light_receiver_tuple\(i,range.offset,range.count\);\}/);
 assert.match(s,/native_prepare_base_local_cache\(lid\);\s*workgroupBarrier\(\);/);
 const generic=opaqueDeferredLocalLightWgsl(p);
 assert.match(generic,/wave_s1=closure_pool_load_slab1\(pixel\); if \(!wave_s1.valid\) \{ return; \}/);
 assert.match(generic,/if wave_preloaded \{\s*route=NativeLocalClosureRoute\(deferred_local_requires_extended_from_s1\(rt2.y,wave_s1\),wave_s1\);\s*\} else \{\s*route=deferred_local_load_route\(pixel_u,rt2.y\);/);
 assert.match(generic,/view_depth, wave_s1, CLOSURE_WAVE_SPILL/);
});