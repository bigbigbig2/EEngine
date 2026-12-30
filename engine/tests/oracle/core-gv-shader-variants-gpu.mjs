/** GEOMETRY_VISIBILITY production shader-module compilation smoke.
 * No pipeline dispatch, replacement WGSL, or correctness/performance claims.
 * Keep every failing label, including source-generation errors, in one run.
 */
import * as cwbvh from "../../.test-dist/shaders/gi/gi_cwbvh8.js";
import { giMissingLeafFeedbackWgsl as feedback } from "../../.test-dist/shaders/gi/gi_missing_leaf_feedback.js";
import * as sun from "../../.test-dist/shaders/lighting/sun_shadow_v2.js";
import * as mega from "../../.test-dist/shaders/lighting/megalights_v2.js";
import * as srcGi from "../../.test-dist/shaders/gi/src_gi.js";
import * as giCacheOwner from "../../.test-dist/shaders/gi/gi_surface_cache.js";
import * as giCache from "../../.test-dist/shaders/gi/gi_surface_cache_cwbvh8.js";
import * as refl from "../../.test-dist/shaders/sssr/sssr_intersect.js";
import * as reflHistorical from "./reference/reflection-legacy-world.mjs";
import * as reflHit from "../../.test-dist/shaders/sssr/refl_hit_light.js";
import * as reflHitHistorical from "./reference/reflection-legacy-hit-light.mjs";
import * as glass from "../../.test-dist/shaders/lighting/solid_glass_refraction.js";
import * as fog from "../../.test-dist/shaders/atmosphere/volumetric_fog.js";
import * as shared from "../../.test-dist/shaders/lighting/shared_shadow_volume.js";
import * as caustics from "../../.test-dist/shaders/lighting/refractive_caustics.js";
import * as causticsAlpha from "../../.test-dist/shaders/lighting/caustics_alpha_resume.js";
import * as coreAlpha from "../../.test-dist/shaders/gi/gi_core8_alpha.js";
import * as direct from "../../.test-dist/shaders/opaque_deferred_lighting.js";
import * as sceneQuery from "../../.test-dist/shaders/gi/gi_scene_query.js";
import {VSM_LOCAL_DEMAND_WGSL} from "../../.test-dist/shaders/vsm/vsm_local_demand.js";
import {VSM_LOCAL_ALLOCATE_WGSL} from "../../.test-dist/shaders/vsm/vsm_local_allocate.js";
import {vsmLocalRasterWgsl} from "../../.test-dist/shaders/vsm/vsm_local_raster.js";

export async function runCoreGvShaderVariantsGpu(device) {
  const cases = [];
  const add = (label, make) => cases.push({ label, make });
  for(const partial of [false,true]){
    add("world/build-triangles/partial="+partial,()=>feedback(cwbvh.giCwbvh8BuildTrianglesWgsl(2),partial));
    add("world/refit/partial="+partial,()=>feedback(cwbvh.GI_CWBVH8_REFIT_QUANTIZE_WGSL,partial));
  }
  add("world/top-stable",()=>sceneQuery.GI_TOP_STABLE_REFIT_WGSL);
  add("world/top-inverse",()=>sceneQuery.GI_TOP_INVERSE_LEAF_WGSL);
  add("world/top-sparse",()=>sceneQuery.GI_TOP_SPARSE_REFIT_WGSL);
  add("LocalVSM/actual-demand-source-optics",()=>VSM_LOCAL_DEMAND_WGSL);
  add("LocalVSM/allocate",()=>VSM_LOCAL_ALLOCATE_WGSL);
  add("LocalVSM/raster-current-wind",()=>vsmLocalRasterWgsl(false,0,2,true,true));
  const directProfile = {
    physicalSun: true, sunShadows: true, globalIllumination: false,
    localLights: true, localShadows: true, localContactShadows: true,
    hasRectAreaLights: true, ambientOcclusion: "off", reflections: "off"
  };

  // Production geometry query wrappers, not just their common inline WGSL.
  for (const wpo of [false, true]) {
    for (const partial of [false, true]) {
      const tag = "wpo=" + wpo + "/partial=" + partial;
      const withFeedback = source => feedback(source, partial);
      for (const sorted of [false, true]) {
        add("world/cached/" + tag + "/sorted=" + sorted,
          () => withFeedback(cwbvh.giCwbvh8TraceWgsl(true, 1, sorted, 16, false, wpo)));
      }
      add("world/uncached/" + tag, () => withFeedback(cwbvh.giCwbvh8TraceWgsl(false, 2, false, 16, false, wpo)));
      for (const trans of [false, true]) {
        add("world/shadow/" + tag + "/trans=" + trans, () => withFeedback(cwbvh.giCwbvh8ShadowTraceWgsl(trans, wpo)));
        add("Sun/active/" + tag + "/trans=" + trans, () => sun.sunShadowCwbvh8ActiveTilesWgsl(trans, true, true, false, false, false, false, wpo, partial));
        add("Mega/trace/" + tag + "/trans=" + trans, () => mega.megaLightsV2Cwbvh8TraceWgsl(trans, true, true, false, wpo, partial));
      }
      add("Sun/tile-candidates/" + tag, () => sun.sunShadowCwbvh8ActiveTilesWgsl(false, true, true, false, false, false, true, wpo, partial));
      add("Sun/alpha/" + tag, () => sun.sunShadowCwbvh8ActiveTilesWgsl(false, true, true, false, true, false, false, wpo, partial));
      add("Mega/noncompact/" + tag, () => mega.megaLightsV2Cwbvh8TraceWgsl(false, false, true, false, wpo, partial));
      add("Mega/alpha/" + tag, () => mega.megaLightsV2Cwbvh8TraceWgsl(false, true, true, true, wpo, partial));
      add("GI/cache-world/" + tag, () => withFeedback(giCache.giSurfaceCacheSplitCwbvh8TraceWgsl(null, wpo)));
      add("Refl/world-core8/" + tag, () => refl.reflWorldTraceShadeCore8Wgsl(true, true, wpo, partial));
      add("Refl/world/" + tag, () => withFeedback(reflHistorical.reflTraceWorldCwbvh8Wgsl(false, wpo)));
      add("Refl/shadow/" + tag, () => withFeedback(reflHitHistorical.reflCwbvhDirectShadowWgsl(false, true, false, wpo)));
      add("Refl/shadow-alpha/" + tag, () => withFeedback(reflHitHistorical.reflCwbvhDirectShadowWgsl(true, true, true, wpo)));
      add("Refl/mirror/" + tag, () => withFeedback(reflHitHistorical.reflCwbvhMirrorBounceWgsl(null, "legacy", wpo)));
      if(device.features.has("subgroups")&&navigator.gpu.wgslLanguageFeatures.has("subgroup_id")) add("Refl/mirror-local/" + tag, () => withFeedback(reflHitHistorical.reflCwbvhMirrorBounceWgsl(null, "local", wpo)));
      add("Caustics/splat/" + tag, () => caustics.refractiveCausticsSplatWgsl(wpo, partial));
      add("Caustics/trace-alpha/" + tag, () => caustics.refractiveCausticsTraceAlphaWgsl(wpo, partial));
      add("Fog/world/" + tag, () => fog.volumetricFogInjectScatterWgsl(true, true, false, false, true, false, wpo, partial));
      add("Fog/alpha/" + tag, () => fog.volumetricFogInjectScatterWgsl(true, true, false, false, true, true, wpo, partial));
      for (const mode of ["base", "append", "resolve"]) {
        add("SharedShadow/" + mode + "/" + tag, () => shared.sharedShadowVolumeWgsl({
          vsm: true, clouds: false, cwbvh: true, transmissive: false,
          alphaMode: mode, qualifiedStatus: true, withWpo: wpo, partial
        }));
      }
      add("Core8/alpha/" + tag, () => coreAlpha.giCore8AlphaQueryWgsl(wpo, partial));
    }
    add("World/attrs/wpo=" + wpo, () => cwbvh.giCwbvh8ResolveAttributesWgsl(2, undefined, wpo));
    add("Refl/attrs/wpo=" + wpo, () => reflHitHistorical.reflCwbvhResolveAttrsWgsl(2, wpo));
    add("Caustics/attrs/wpo=" + wpo, () => causticsAlpha.causticsAlphaResolveAttributesWgsl(2, wpo));
    add("Glass/resolve/wpo=" + wpo, () => glass.solidGlassRefractionWgsl(true, true, false, false, wpo));
  }

  add("Direct/VSM/classify", () => direct.opaqueDeferredLocalVsmClassifyWgsl());
  add("Direct/VSM/dilateH", () => direct.opaqueDeferredLocalVsmDilateHWgsl());
  add("Direct/VSM/dilate", () => direct.opaqueDeferredLocalVsmDilateWgsl());
  add("Direct/VSM/denoise", () => direct.opaqueDeferredLocalVsmDenoiseWgsl());
  add("Direct/VSM/refine", () => direct.opaqueDeferredLocalVsmRefineWgsl());
  add("Direct/generic", () => direct.opaqueDeferredLocalLightWgsl(directProfile));
  add("Direct/generic-terms", () => direct.opaqueDeferredLocalLightWgsl({ ...directProfile, lightingTerms: true }));
  add("Direct/Fast", () => direct.opaqueDeferredLocalLightFastWgsl(true, true));
  add("Direct/RectFast", () => direct.opaqueDeferredLocalRectFastWgsl(directProfile));
  add("Direct/extended", () => direct.opaqueDeferredLocalLightExtWgsl(directProfile));
  add("Direct/compose", () => direct.opaqueDeferredEnvGiWgsl(directProfile));
  add("Direct/compose-terms", () => direct.opaqueDeferredEnvGiWgsl({ ...directProfile, lightingTerms: true }));
  add("Mega/deterministic", () => mega.megaLightsV2DetDirectWgsl(true, true));
  add("Mega/raygen-compact", () => mega.megaLightsV2StochRayGenWgsl(true));
  add("Mega/raygen-noncompact", () => mega.megaLightsV2StochRayGenWgsl(false));
  add("Mega/localVSM", () => mega.megaLightsV2LocalVsmStochWgsl());
  add("Mega/shade", () => mega.megaLightsV2ShadeLitStochWgsl(true, true, true));
  add("GI/src-place", () => srcGi.srcGiPlaceProbesWgsl());
  add("GI/src-c3", () => srcGi.srcGiTraceC3Wgsl());
  add("GI/src-c2", () => srcGi.srcGiTraceC2Wgsl());
  add("GI/src-c1", () => srcGi.srcGiTraceC1Wgsl());
  add("GI/src-sh-phys", () => srcGi.srcGiSpatialProjectShWgsl(true));
  add("GI/src-sh-auth", () => srcGi.srcGiSpatialProjectShWgsl(false));
  add("GI/cache-owner-sdf", () => giCacheOwner.giSurfaceCacheOwnerWgsl(true, true, false));
  add("GI/cache-owner-broad", () => giCacheOwner.giSurfaceCacheOwnerWgsl(true, true, true));
  add("GI/cache-shade", () => giCache.giSurfaceCacheSplitShadeWgsl(true));
  add("Refl/sssr-intersect", () => refl.SSSR_INTERSECT_WGSL);
  add("Refl/shade-screen", () => refl.reflShadeScreenWgsl());
  add("Mega/temporal-0", () => mega.megaLightsV2TemporalAccumWgsl(false));
  add("Mega/temporal-1", () => mega.megaLightsV2TemporalAccumWgsl(true));
  add("Mega/reblur", () => mega.megaLightsV2ReblurLiteWgsl(false));
  add("Refl/world-shade", () => reflHistorical.reflShadeWorldCwbvhWgsl(true, true, true));
  add("Refl/direct-eval", () => reflHitHistorical.reflCwbvhDirectEvalWgsl());
  add("Refl/alpha-resolve", () => reflHitHistorical.reflCwbvhDirectAlphaResolveWgsl());
  add("Refl/world-exact-alpha", () => reflHistorical.reflResolveWorldExactAlphaWgsl());

  // Submit module-info queries serially without dispatch so no error masks later labels.
  const results = [];
  for (const { label, make } of cases) {
    try {
      const code = make();
      if (typeof code !== "string" || !code.trim()) throw new Error("Empty module");
      const module = device.createShaderModule({ label: "CoreGV/" + label, code });
      const info = await module.getCompilationInfo();
      const messages = info.messages.filter(m => m.type === "error").map(m => ({
        message: m.message, line: m.lineNum, column: m.linePos, offset: m.offset, length: m.length
      }));
      results.push({ label, bytes: code.length, errors: messages });
    } catch (error) {
      results.push({ label, errors: [{ message: String(error?.stack ?? error) }] });
    }
  }
  const failures = results.filter(r => r.errors.length);
  const report = { kind: "shader-module-compilation-smoke-only", total: results.length,
    passed: results.length - failures.length, failures, results,
    subgroupCovered: device.features.has("subgroups") };
  console.log("CORE_GV_SHADER_VARIANTS " + JSON.stringify(report));
  if (failures.length) throw new Error("CORE_GV_SHADER_VARIANTS_FAILURES " + JSON.stringify(failures));
  return report;
}
