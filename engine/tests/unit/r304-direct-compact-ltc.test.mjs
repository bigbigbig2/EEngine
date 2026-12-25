import test from 'node:test';
import assert from 'node:assert/strict';
import {opaqueDeferredLocalLightWgsl,opaqueDeferredLocalLightExtWgsl} from '../../.test-dist/shaders/opaque_deferred_lighting.js';
const p={physicalSun:false,sunShadows:false,clouds:false,globalIllumination:false,localLights:true,localShadows:false,localContactShadows:false,hasRectAreaLights:true,ambientOcclusion:'off',reflections:'off',hasCoat:true};
test('R3.04 generic Direct uses one actual route payload and reuses already decoded base LTC and canopy',()=>{
 const s=opaqueDeferredLocalLightWgsl(p); const a=s.slice(s.indexOf('fn native_local_accumulate('),s.indexOf('fn shade_standard_material_direct('));
 const b=s.slice(s.indexOf('fn shade_standard_material_direct('),s.indexOf('// Group 0: Split Unified MRT'));
 assert.match(a,/if \(!extended\) \{\s*\*ltc_ctx = ltc_prepare_base_pixel\(mapped_normal,view_dir,\(\*fast_surf\).roughness,\(\*fast_surf\).f0\);\s*\} else \{\s*ensure_direct_extended_surface/);
 assert.equal((b.match(/let route = deferred_local_load_route\(/g)||[]).length,1);
 assert.match(b,/let local_s1 = route\.s1/);
 assert.match(b,/return vec4f\(reflected.diffuse \+ reflected.specular,canopy_atten\)/);
 assert.match(s,/let local_direct = local_sample.rgb \* local_sample.a/);
 assert.doesNotMatch(s.slice(s.indexOf('let local_sample =')),/deferred_read_canopy_atten\(pixel, rt2.y\)/);
 const term=opaqueDeferredLocalLightWgsl({...p,lightingTerms:true});assert.match(term,/let can_terms = local_sample.a/);
 const ext=opaqueDeferredLocalLightExtWgsl({...p,hasRectAreaLights:false});assert.match(ext,/NativeLocalClosureRoute\(true,closure_pool_load_slab1\(pixel_u\)\)/);
});
