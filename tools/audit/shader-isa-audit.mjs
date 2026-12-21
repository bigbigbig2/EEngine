#!/usr/bin/env node
/**
 * EEngine Offline WGSL -> Naga-WASM (SPIR-V) -> AMD RGA (gfx1100 RDNA3) Advisory Compilation & Static Reference.
 *
 * M0 REVOCATION NOTICE (2026-12-15): AMD RGA (gfx1100 RDNA3) is formally REVOKED as a proof or hard gate for
 * NVIDIA Turing register spill (0 B lmem spill). Output is strictly ADVISORY ONLY (`advisoryOnly: true`).
 * True NVIDIA occupancy, VGPR pressure, and memory spill MUST be verified via real GPU timestamps,
 * calibrated Roofline (`roofline-ledger.mjs` + `K-CAL0`), and `tools/audit/nsight-bridge.mjs`.
 */
import "../../engine/tests/webgpu-test-globals.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { loadToolchainManifest, REPO_ROOT } from "./toolchain-paths.mjs";

function parseArgs(argv) {
  const opts = {
    outDir: path.join(REPO_ROOT, ".local", "validation", "audit-shader-isa"),
    asic: "gfx1100",
    filter: null
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") opts.outDir = path.resolve(argv[++i]);
    else if (a === "--asic") opts.asic = argv[++i];
    else if (a === "--filter") opts.filter = argv[++i].toLowerCase();
  }
  return opts;
}

async function loadNaga() {
  const manifest = loadToolchainManifest();
  const nagaDir = manifest.shaderIsa.nagaWasmDir;
  const idxUrl = pathToFileURL(path.join(nagaDir, "node_modules", "naga-wasm", "dist", "index.js")).href;
  const wasmPath = path.join(nagaDir, "node_modules", "naga-wasm", "dist", "wasm", "naga_bg.wasm");
  const mod = await import(idxUrl);
  const wasmBytes = fs.readFileSync(wasmPath);
  await mod.init({ module_or_path: wasmBytes });
  return mod;
}

async function importEngineModule(relPath) {
  const full = path.join(REPO_ROOT, "engine", ".test-dist", relPath);
  if (!fs.existsSync(full)) {
    throw new Error(`Missing ${full}. Run 'npm --prefix engine run build:test' first.`);
  }
  return import(pathToFileURL(full).href);
}

/** Collect all key EEngine production compute shader WGSL sources with representative hot profiles. */
async function collectCoreShaders() {
  const shaders = [];
  const add = (name, category, wgsl, entryPoint = null) => {
    if (typeof wgsl === "string" && wgsl.includes("@compute")) {
      shaders.push({ name, category, wgsl, entry: entryPoint });
    }
  };
  const safeAdd = async (name, category, fn, entryPoint = null) => {
    try {
      const code = await fn();
      add(name, category, code, entryPoint);
    } catch (err) {
      shaders.push({ name, category, wgsl: null, extractError: String(err?.message || err) });
    }
  };

  // 0. L1 Geometry Pipeline: Virtual Geometry Traversal, Culling, Routing, SW/HW Raster, HZB, VT
  const vgCull = await importEngineModule("shaders/view_geometry_cull.js");
  const vgSel = await importEngineModule("shaders/view_geometry_selection.js");
  const vgRoute = await importEngineModule("shaders/view_geometry_route.js");
  const vgSw = await importEngineModule("shaders/view_geometry_sw_raster.js");
  const hzbMod = await importEngineModule("shaders/hzb_reduce.js");
  const vtMod = await importEngineModule("shaders/virtual_texture.js");
  const portableCaps = { subgroups: false, subgroupId: false, subgroupUniformity: false };
  await safeAdd("l1_vg_cull_groups", "geometry", () => vgCull.VIEW_GEOMETRY_CULL_GROUPS_WGSL);
  await safeAdd("l1_vg_cull_instances", "geometry", () => vgCull.viewGeometryCullInstancesWgsl(portableCaps, false));
  await safeAdd("l1_vg_cull_instances_shadow", "geometry", () => vgCull.viewGeometryCullInstancesWgsl(portableCaps, true));
  await safeAdd("l1_vg_selection", "geometry", () => vgSel.viewGeometrySelectionWgsl(4, portableCaps));
  await safeAdd("l1_vg_route", "geometry", () => vgRoute.viewGeometryRouteWgsl(portableCaps));
  await safeAdd("l1_vg_hw_cull", "geometry", () => vgRoute.viewGeometryHwCullWgsl(4, portableCaps));
  await safeAdd("l1_vg_sw_raster_specB", "geometry", () => vgSw.swRasterSpecBWgsl(4, portableCaps));
  await safeAdd("l1_hzb_from_depth", "geometry", () => hzbMod.HZB_FROM_DEPTH_COMPUTE_WGSL);
  await safeAdd("l1_hzb_reduce", "geometry", () => hzbMod.HZB_REDUCE_COMPUTE_WGSL);
  await safeAdd("l1_vt_finalize", "vt", () => vtMod.VIRTUAL_TEXTURE_FINALIZE_WGSL);
  await safeAdd("l1_vt_hw_feedback_fold", "vt", () => vtMod.VIRTUAL_TEXTURE_HW_FEEDBACK_FOLD_WGSL);

  // 0b. Card G Compute Kernels: MicroVisAttrInterpolate, SparseClosurePool Compact, FusedMicroNtcGuidedBc7Bc5CS
  const microVisMod = await importEngineModule("shaders/native/micro_vis_attr.js");
  const closurePoolMod = await importEngineModule("gpu/SparseTileClosurePoolAbi.js");
  const ntcBcMod = await importEngineModule("shaders/gpu_bc_encoder/fused_micro_ntc_guided_bc.js");
  await safeAdd(
    "card_g_micro_vis_attr_interpolate",
    "surface",
    () => microVisMod.microVisAttrInterpolateShader({ bankCount: 4, wind: false }).source
  );
  await safeAdd(
    "card_g_micro_vis_attr_interpolate_wind",
    "surface",
    () => microVisMod.microVisAttrInterpolateShader({ bankCount: 4, wind: true }).source
  );
  await safeAdd(
    "card_g_tile_closure_compact_mixed",
    "surface",
    () => closurePoolMod.TILE_CLOSURE_COMPACT_MIXED_WGSL
  );
  await safeAdd(
    "card_g_tile_closure_pre_alloc",
    "surface",
    () => closurePoolMod.TILE_CLOSURE_PRE_ALLOC_WGSL
  );
  await safeAdd(
    "card_g_fused_micro_ntc_guided_bc_f16",
    "vt",
    () => ntcBcMod.fusedMicroNtcGuidedBcWgsl(true)
  );
  await safeAdd(
    "card_g_fused_micro_ntc_guided_bc_f32",
    "vt",
    () => ntcBcMod.fusedMicroNtcGuidedBcWgsl(false)
  );

  // 1. Deferred Lighting & ReSTIR DI / MegaLights (hottest full-screen lighting shaders!)
  const deferredMod = await importEngineModule("shaders/opaque_deferred_lighting.js");
  const nativeSurfaceMod = await importEngineModule("shaders/native/native_surface.js");
  const baseProfile = {
    physicalSun: true,
    sunShadows: true,
    localLights: true,
    localShadows: true,
    localContactShadows: false,
    bendSss: true,
    globalIllumination: true,
    reflections: "base-coat",
    ambientOcclusion: "scalar",
    ambientFill: true,
    clouds: false,
    hasCoat: true,
    hasTranslucency: true,
    vsmFilter: "stable-pcf"
  };

  await safeAdd("deferred_env_gi_full_f32", "lighting", () =>
    deferredMod.opaqueDeferredEnvGiWgsl(baseProfile, "", false)
  );
  await safeAdd("deferred_env_gi_full_f16", "lighting", () =>
    deferredMod.opaqueDeferredEnvGiWgsl(baseProfile, "", true)
  );
  await safeAdd("deferred_env_gi_dir_ao", "lighting", () =>
    deferredMod.opaqueDeferredEnvGiWgsl({ ...baseProfile, ambientOcclusion: "directional" }, "", false)
  );
  await safeAdd("deferred_local_direct", "lighting", () =>
    deferredMod.opaqueDeferredLocalLightWgsl(baseProfile)
  );
  await safeAdd("deferred_local_direct_punctual", "lighting", () =>
    deferredMod.opaqueDeferredLocalLightWgsl({ ...baseProfile, hasRectAreaLights: false })
  );
  const megaV2Mod = await importEngineModule("shaders/lighting/megalights_v2.js");
  await safeAdd("megalights_v2_det_direct_nolocal", "lighting", () =>
    megaV2Mod.megaLightsV2DetDirectWgsl(false, false)
  );
  await safeAdd("megalights_v2_det_direct", "lighting", () =>
    megaV2Mod.megaLightsV2DetDirectWgsl(true, false)
  );
  await safeAdd("megalights_v2_det_direct_rect", "lighting", () =>
    megaV2Mod.megaLightsV2DetDirectWgsl(true, true)
  );
  await safeAdd("megalights_v2_stoch_ray_gen", "lighting", () =>
    megaV2Mod.megaLightsV2StochRayGenWgsl(true)
  );
  await safeAdd("megalights_v2_trace_finalize", "lighting", () =>
    megaV2Mod.megaLightsV2TraceIndirectFinalizeWgsl()
  );
  await safeAdd("megalights_v2_cwbvh8_trace_opaque", "lighting", () =>
    megaV2Mod.megaLightsV2Cwbvh8TraceWgsl(false, true, false)
  );
  await safeAdd("megalights_v2_cwbvh8_trace_transmissive", "lighting", () =>
    megaV2Mod.megaLightsV2Cwbvh8TraceWgsl(true, true, false)
  );
  await safeAdd("megalights_v2_local_vsm_stoch", "lighting", () =>
    megaV2Mod.megaLightsV2LocalVsmStochWgsl()
  );
  await safeAdd("megalights_v2_shade_lit_stoch_rect", "lighting", () =>
    megaV2Mod.megaLightsV2ShadeLitStochWgsl(true, true, false)
  );
  await safeAdd("megalights_v2_shade_lit_stoch_punctual", "lighting", () =>
    megaV2Mod.megaLightsV2ShadeLitStochWgsl(true, false, true)
  );
  await safeAdd("megalights_v2_shade_lit_stoch_hybrid", "lighting", () =>
    megaV2Mod.megaLightsV2ShadeLitStochWgsl(true, true, true)
  );
  await safeAdd("megalights_v2_temporal_accum_pingpong", "lighting", () =>
    megaV2Mod.megaLightsV2TemporalAccumWgsl(false)
  );
  await safeAdd("megalights_v2_temporal_accum_inplace", "lighting", () =>
    megaV2Mod.megaLightsV2TemporalAccumWgsl(true)
  );
  await safeAdd("megalights_v2_reblur_lite", "lighting", () =>
    megaV2Mod.megaLightsV2ReblurLiteWgsl(false)
  );
  const sunV2Mod = await importEngineModule("shaders/lighting/sun_shadow_v2.js");
  await safeAdd("sun_shadow_v2_classify_premarch", "shadows", () =>
    sunV2Mod.sunShadowClassifyAndPreMarchWgsl("stable-pcf", true, "smrt", true)
  );
  await safeAdd("sun_shadow_v2_cwbvh8_active_tiles_opaque", "shadows", () =>
    sunV2Mod.sunShadowCwbvh8ActiveTilesWgsl(false, true)
  );
  await safeAdd("sun_shadow_v2_cwbvh8_active_tiles_transmissive", "shadows", () =>
    sunV2Mod.sunShadowCwbvh8ActiveTilesWgsl(true, true)
  );
  await safeAdd("sun_shadow_v2_temporal_accum", "shadows", () =>
    sunV2Mod.sunShadowTemporalAccumWgsl(false)
  );
  await safeAdd("sun_shadow_v2_dilate_pyr0", "shadows", () =>
    sunV2Mod.SUN_SHADOW_DILATE_AND_PYR0_WGSL
  );
  await safeAdd("sun_shadow_v2_pyr_down", "shadows", () =>
    sunV2Mod.SUN_SHADOW_PYR_DOWN_WGSL
  );
  await safeAdd("sun_shadow_v2_sigma_resolve", "shadows", () =>
    sunV2Mod.sunShadowSigmaResolveWgsl(false, true)
  );
  const shvMod = await importEngineModule("shaders/lighting/shared_shadow_volume.js");
  await safeAdd("shared_shadow_volume_opaque", "shadows", () =>
    shvMod.sharedShadowVolumeWgsl({ vsm: true, clouds: true, cwbvh: true, transmissive: false })
  );
  await safeAdd("shared_shadow_volume_transmissive", "shadows", () =>
    shvMod.sharedShadowVolumeWgsl({ vsm: true, clouds: true, cwbvh: true, transmissive: true })
  );
  await safeAdd("deferred_half_res_gi", "gi", () =>
    deferredMod.opaqueDeferredHalfResGiWgsl(nativeSurfaceMod.NATIVE_GI_DIFFUSE_WGSL, false)
  );

  // 2. 32-bit VBAO half-res compute + diagnostic + Pass 2B AO-off (Card H/M5 Option 3B)
  const vbaoMod = await importEngineModule("shaders/ao/inline_vbao.js");
  await safeAdd("vbao_half_res", "ao", () => vbaoMod.vbaoHalfResComputeWgsl());
  await safeAdd("inline_vbao_diagnostic", "ao", () => vbaoMod.inlineVbaoDiagnosticWgsl());
  await safeAdd("deferred_env_gi_no_ao", "lighting", () =>
    deferredMod.opaqueDeferredEnvGiWgsl({ ...baseProfile, ambientOcclusion: "off" }, "", true)
  );

  // 3. Card H/M7 HybridReflectionsRuntime (Decoupled 64-Bin Classify/Sort + Pure Geometry Trace + Coherent Shade + R9 Denoise)
  const sssrInt = await importEngineModule("shaders/sssr/sssr_intersect.js");
  const sssrTmp = await importEngineModule("shaders/sssr/sssr_temporal.js");
  await safeAdd("refl_classify_bin_hist", "reflections", () => sssrInt.reflClassifyBinHistWgsl());
  await safeAdd("refl_prefix_64", "reflections", () => sssrInt.reflPrefix64Wgsl());
  await safeAdd("refl_bin_scatter", "reflections", () => sssrInt.reflBinScatterWgsl());
  await safeAdd("refl_trace_hiz_geom", "reflections", () => sssrInt.reflTraceHizGeomWgsl());
  await safeAdd("refl_trace_world_cwbvh8", "reflections", () => sssrInt.reflTraceWorldCwbvh8Wgsl());
  await safeAdd("refl_cwbvh_resolve_attrs", "reflections", () => sssrInt.reflCwbvhResolveAttrsWgsl(1));
  await safeAdd("refl_cwbvh_direct_eval", "reflections", () => sssrInt.reflCwbvhDirectEvalWgsl());
  await safeAdd("refl_cwbvh_direct_shadow", "reflections", () => sssrInt.reflCwbvhDirectShadowWgsl(false));
  await safeAdd("refl_cwbvh_direct_shadow_trans", "reflections", () => sssrInt.reflCwbvhDirectShadowWgsl(true));
  await safeAdd("refl_trace_world_sdf", "reflections", () => sssrInt.reflTraceWorldSdfWgsl());
  await safeAdd("refl_shade_screen", "reflections", () => sssrInt.reflShadeScreenWgsl(true, true, true));
  await safeAdd("refl_shade_screen_air", "reflections", () => sssrInt.reflShadeScreenWgsl(true, false, true));
  await safeAdd("refl_shade_world", "reflections", () => sssrInt.reflShadeWorldWgsl(true, true, true));
  await safeAdd("refl_shade_world_air", "reflections", () => sssrInt.reflShadeWorldWgsl(true, false, true));
  await safeAdd("refl_denoise", "reflections", () => sssrTmp.SSSR_TEMPORAL_WGSL);

  // 4. Temporal TAA / TSR & Seed & Radiometry
  const taaMod = await importEngineModule("render/temporal/NativeTaaRuntime.js");
  const seedMod = await importEngineModule("shaders/native/native_temporal_seed.js");
  const radMod = await importEngineModule("render/temporal/GpuRadiometryPass.js");
  await safeAdd("native_tsr_1x_fused", "temporal", () => taaMod.NATIVE_TSR_1X_FUSED_WGSL);
  await safeAdd("native_tsr_1x_block_shading", "temporal", () => taaMod.NATIVE_TSR_1X_BLOCK_SHADING_WGSL);
  await safeAdd("native_tsr_prepare", "temporal", () => taaMod.NATIVE_TSR_PREPARE_WGSL);
  await safeAdd("native_tsr_block_shading", "temporal", () => taaMod.NATIVE_TSR_BLOCK_SHADING_WGSL);
  await safeAdd("native_tsr_accumulate", "temporal", () => taaMod.NATIVE_TSR_ACCUMULATE_WGSL);
  await safeAdd("native_tsr_resurrection_snapshot", "temporal", () => taaMod.NATIVE_TSR_RESURRECTION_SNAPSHOT_WGSL);
  await safeAdd("native_tsr_edge_rcas", "temporal", () => taaMod.NATIVE_TSR_EDGE_RCAS_WGSL);
  const transparencyMod = await importEngineModule("shaders/native/native_transparency.js");
  await safeAdd(
    "separate_translucency_composite_r5",
    "transparency",
    () => transparencyMod.SEPARATE_TRANSLUCENCY_COMPOSITE_WGSL,
    "cs_main"
  );
  await safeAdd("temporal_seed_classify", "temporal", () => seedMod.NATIVE_TEMPORAL_SEED_CLASSIFY_WGSL);
  await safeAdd("radiometry_histogram_reduce", "temporal", () => radMod.GPU_RADIOMETRY_WGSL);

  // 5. GI World SDF, Surface Cache, Scene Query & Screen Probes
  const giSdf = await importEngineModule("shaders/gi/gi_world_sdf.js");
  const giProbe = await importEngineModule("shaders/gi/gi_screen_probe.js");
  const giSurf = await importEngineModule("shaders/gi/gi_surface_cache.js");
  const giQuery = await importEngineModule("shaders/gi/gi_scene_query.js");
  await safeAdd("gi_world_sdf_compose", "gi", () => giSdf.giWorldSdfComposeWgsl());
  await safeAdd(
    "gi_world_sdf_local_instances",
    "gi",
    () => giSdf.giWorldSdfLocalInstancesWgsl(),
    "gi_world_sdf_build_local_instances"
  );
  await safeAdd("gi_world_sdf_table_patch", "gi", () => giSdf.giWorldSdfTablePatchWgsl());
  await safeAdd("gi_surface_cache_owner", "gi", () => giSurf.giSurfaceCacheOwnerWgsl(true));
  await safeAdd(
    "gi_surface_cache_update_trace",
    "gi",
    () => giSurf.giSurfaceCacheOwnerWgsl(true, true),
    "gi_surface_cache_update_trace"
  );
  await safeAdd(
    "gi_surface_cache_apply",
    "gi",
    () => giSurf.giSurfaceCacheOwnerWgsl(true, true),
    "gi_surface_cache_apply"
  );
  await safeAdd(
    "gi_surface_cache_step_burst_local",
    "gi",
    () => giSurf.giSurfaceCacheOwnerWgsl(true, true),
    "gi_surface_cache_step_burst_local"
  );
  await safeAdd(
    "gi_surface_cache_step_burst_bounce_trace",
    "gi",
    () => giSurf.giSurfaceCacheOwnerWgsl(true, true),
    "gi_surface_cache_step_burst_bounce_trace"
  );
  const giCwbvh8 = await importEngineModule("shaders/gi/gi_cwbvh8.js");
  await safeAdd("gi_cwbvh8_trace_cached", "gi", () => giCwbvh8.giCwbvh8TraceWgsl(true, 1, false), "gi_cwbvh8_trace");
  await safeAdd("gi_cwbvh8_trace_cached_sorted", "gi", () => giCwbvh8.giCwbvh8TraceWgsl(true, 1, true), "gi_cwbvh8_trace");
  await safeAdd("gi_cwbvh8_trace_uncached", "gi", () => giCwbvh8.giCwbvh8TraceWgsl(false, 4, false), "gi_cwbvh8_trace");
  await safeAdd("gi_cwbvh8_resolve_attributes", "gi", () => giCwbvh8.giCwbvh8ResolveAttributesWgsl(4), "gi_cwbvh8_resolve_attributes");
  await safeAdd("gi_cwbvh8_shadow_opaque_omm", "gi", () => giCwbvh8.GI_CWBVH8_SHADOW_OPAQUE_OMM_WGSL, "gi_cwbvh8_shadow_trace");
  await safeAdd("gi_cwbvh8_shadow_trace", "gi", () => giCwbvh8.GI_CWBVH8_SHADOW_TRACE_WGSL, "gi_cwbvh8_shadow_trace");
  await safeAdd("gi_cwbvh8_refit_quantize", "gi", () => giCwbvh8.GI_CWBVH8_REFIT_QUANTIZE_WGSL, "gi_cwbvh8_refit_quantize");
  await safeAdd("gi_cwbvh8_sort_hist", "gi", () => giCwbvh8.GI_CWBVH8_SORT_RAYS_WGSL, "gi_cwbvh8_sort_hist");
  await safeAdd("gi_screen_probe_place", "gi", () => giProbe.giScreenProbePlaceWgsl());
  await safeAdd("gi_screen_probe_screen_trace", "gi", () => giProbe.giScreenProbeScreenTraceWgsl(false, 4));
  await safeAdd("gi_screen_probe_world_trace", "gi", () => giProbe.giScreenProbeWorldTraceWgsl(true));
  await safeAdd("gi_screen_probe_oct_temporal", "gi", () => giProbe.giScreenProbeOctTemporalWgsl(4));
  await safeAdd("gi_screen_probe_oct_spatial_sh", "gi", () => giProbe.giScreenProbeOctSpatialShWgsl(4));
  await safeAdd("gi_screen_probe_sh_spatial", "gi", () => giProbe.giScreenProbeShSpatialWgsl(1));
  await safeAdd("gi_edge_stabilize", "gi", () => giProbe.giEdgeStabilizeWgsl());

  // 6. VSM 2.0 Shadows & Cull Aux (Card H2; BendSSS retired & deleted)
  const vsmDemand = await importEngineModule("shaders/vsm/vsm_receiver_demand.js");
  const vsmLocalDemand = await importEngineModule("shaders/vsm/vsm_local_demand.js");
  const vsmAlloc = await importEngineModule("shaders/vsm/vsm_allocate_pages.js");
  const vsmAdmit = await importEngineModule("shaders/vsm/vsm_admission.js");
  const vsmCullAux = await importEngineModule("shaders/vsm/vsm_cull_aux.js");
  await safeAdd("vsm_receiver_demand", "shadows", () => vsmDemand.VSM_RECEIVER_DEMAND_WGSL);
  await safeAdd("vsm_local_demand", "shadows", () => vsmLocalDemand.VSM_LOCAL_DEMAND_WGSL);
  await safeAdd("vsm_allocate_pages", "shadows", () => vsmAlloc.VSM_ALLOCATE_PAGES_WGSL);
  await safeAdd("vsm_admission", "shadows", () => vsmAdmit.VSM_ADMISSION_WGSL);
  await safeAdd("vsm_cull_aux_reduce_hpb", "shadows", () => vsmCullAux.VSM_CULL_AUX_BUILD_WGSL, "reduce_hpb_mips");
  await safeAdd("vsm_cull_aux_dilate_smrt", "shadows", () => vsmCullAux.VSM_CULL_AUX_BUILD_WGSL, "dilate_smrt_receiver_mask");
  await safeAdd("vsm_cull_aux_page_hzb", "shadows", () => vsmCullAux.VSM_PAGE_HZB_BUILD_WGSL, "build_page_hzb");

  // 7. Card I/M6 Volumetric Media GI Coupling, Solid Glass Refraction & Refractive Caustics
  const volFog = await importEngineModule("shaders/atmosphere/volumetric_fog.js");
  const solidGlass = await importEngineModule("shaders/lighting/solid_glass_refraction.js");
  const caustics = await importEngineModule("shaders/lighting/refractive_caustics.js");
  await safeAdd(
    "volumetric_fog_gi_coupled",
    "atmosphere",
    () => volFog.volumetricFogInjectScatterWgsl(false, true, true, true),
    "main"
  );
  await safeAdd(
    "solid_glass_trace",
    "transparency",
    () => solidGlass.solidGlassTraceWgsl(),
    "main"
  );
  await safeAdd(
    "solid_glass_refraction",
    "transparency",
    () => solidGlass.solidGlassRefractionWgsl(true, true, false, true),
    "main"
  );
  await safeAdd(
    "refractive_caustics_splat",
    "transparency",
    () => caustics.refractiveCausticsSplatWgsl(),
    "main"
  );
  await safeAdd(
    "refractive_caustics_resolve",
    "transparency",
    () => caustics.REFRACTIVE_CAUSTICS_RESOLVE_WGSL,
    "main"
  );

  return shaders;
}

function parseRgaCsv(csvText) {
  const lines = csvText.trim().split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return null;
  const headers = lines[0].split(",").map((s) => s.trim());
  const values = lines[1].split(",").map((s) => s.trim());
  const row = {};
  for (let i = 0; i < headers.length; i++) {
    const num = Number(values[i]);
    row[headers[i]] = Number.isFinite(num) ? num : values[i];
  }
  return row;
}

function parseIsaHistogram(isaPath) {
  if (!fs.existsSync(isaPath)) return null;
  const text = fs.readFileSync(isaPath, "utf8");
  let aluValu = 0;
  let aluSalu = 0;
  let vmemImg = 0;
  let ldsDs = 0;
  let branches = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";") || line.startsWith(".") || line.endsWith(":")) continue;
    const op = line.split(/\s+/)[0] || "";
    if (op.startsWith("v_")) aluValu++;
    else if (op.startsWith("s_cbranch") || op.startsWith("s_branch")) branches++;
    else if (op.startsWith("s_")) aluSalu++;
    else if (op.startsWith("image_") || op.startsWith("buffer_") || op.startsWith("global_") || op.startsWith("flat_")) vmemImg++;
    else if (op.startsWith("ds_")) ldsDs++;
  }
  return {
    valuInstr: aluValu,
    saluInstr: aluSalu,
    vmemTexInstr: vmemImg,
    ldsInstr: ldsDs,
    branchInstr: branches,
    aluToMemRatio: Number(((aluValu + aluSalu) / Math.max(1, vmemImg)).toFixed(2))
  };
}

function splitTopLevelCommas(str) {
  const parts = [];
  let depthParen = 0;
  let depthAngle = 0;
  let depthBracket = 0;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "(") depthParen++;
    else if (ch === ")") depthParen--;
    else if (ch === "<") depthAngle++;
    else if (ch === ">") depthAngle = Math.max(0, depthAngle - 1);
    else if (ch === "[") depthBracket++;
    else if (ch === "]") depthBracket--;
    else if (ch === "," && depthParen === 0 && depthAngle === 0 && depthBracket === 0) {
      parts.push(str.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = str.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function findMatchingDelim(src, openIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    if (src[i] === openCh) depth++;
    else if (src[i] === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Fixed-point offline WGSL lowering for `ptr<storage, ...>` function parameters so strict
 * Naga-WASM (without `unrestricted_pointer_parameters`) produces exact SPIR-V -> RGA ISA metrics
 * while preserving 100% identical memory accesses and register pressure.
 */
function lowerStoragePointerParamsForNaga(wgsl, portabilityNotes) {
  let code = wgsl;
  let touched = false;

  for (let round = 0; round < 200; round++) {
    const fnRe = /\bfn\s+([A-Za-z0-9_]+)\s*\(/g;
    let match;
    let progress = false;

    while ((match = fnRe.exec(code)) !== null) {
      const fnStart = match.index;
      const fnName = match[1];
      const openParen = code.indexOf("(", fnStart);
      const closeParen = findMatchingDelim(code, openParen, "(", ")");
      if (closeParen < 0) continue;
      const paramsRaw = code.slice(openParen + 1, closeParen);
      if (!/ptr<\s*(?:storage|uniform)\b/.test(paramsRaw)) continue;

      const openBrace = code.indexOf("{", closeParen);
      if (openBrace < 0) continue;
      const closeBrace = findMatchingDelim(code, openBrace, "{", "}");
      if (closeBrace < 0) continue;

      const params = splitTopLevelCommas(paramsRaw);
      const ptrIdx = params.findIndex((p) => /ptr<\s*(?:storage|uniform)\b/.test(p));
      if (ptrIdx < 0) continue;
      const paramName = params[ptrIdx].split(":")[0].trim();
      const retAndHeader = code.slice(closeParen + 1, openBrace);
      const body = code.slice(openBrace + 1, closeBrace);

      // Scan all call sites of fnName outside its own definition
      const callRe = new RegExp(`\\b${fnName}\\s*\\(`, "g");
      const calls = [];
      let cm;
      while ((cm = callRe.exec(code)) !== null) {
        if (cm.index >= fnStart && cm.index <= closeBrace) continue;
        // Skip declaration `fn fnName(`
        const prefix = code.slice(Math.max(0, cm.index - 6), cm.index);
        if (/\bfn\s+$/.test(prefix)) continue;
        const cOpen = code.indexOf("(", cm.index);
        const cClose = findMatchingDelim(code, cOpen, "(", ")");
        if (cClose < 0) continue;
        const args = splitTopLevelCommas(code.slice(cOpen + 1, cClose));
        if (args.length !== params.length) continue;
        calls.push({ start: cm.index, end: cClose + 1, args });
      }

      // If any caller forwards its own pointer parameter (not starting with '&'), defer to next round
      if (calls.some((c) => !/^&\s*[A-Za-z0-9_]+$/.test(c.args[ptrIdx].trim()))) {
        continue;
      }

      touched = true;
      progress = true;

      if (calls.length === 0) {
        // Dead helper function: remove cleanly
        code = code.slice(0, fnStart) + code.slice(closeBrace + 1);
        break;
      }

      // Unique concrete global storage variables passed via `&globalVar`
      const uniqueVars = [...new Set(calls.map((c) => c.args[ptrIdx].trim().replace(/^&\s*/, "")))];
      const newParams = params.filter((_, i) => i !== ptrIdx).join(", ");
      const clones = uniqueVars.map((gVar) => {
        let specializedBody = body;
        // Replace `(*param)` -> `gVar` (never match binary multiplication `a * param`!)
        specializedBody = specializedBody.replace(
          new RegExp(`\\(\\s*\\*\\s*${paramName}\\s*\\)`, "g"),
          gVar
        );
        // Replace WGSL auto-deref `param.field` / `param[i]` vs standalone `param` in ONE pass
        // (avoids re-matching when `gVar === paramName`, e.g. `view.orthographic`).
        specializedBody = specializedBody.replace(
          new RegExp(`\\b${paramName}\\b(\\s*(?:\\.|\\[))?`, "g"),
          (full, memberSuffix) => (memberSuffix ? `${gVar}${memberSuffix}` : `&${gVar}`)
        );
        return `fn ${fnName}__${gVar}(${newParams})${retAndHeader}{${specializedBody}}`;
      });

      // Rewrite calls from end to start so offsets stay valid (and splice fn definition at fnStart..closeBrace+1)
      const edits = [
        { start: fnStart, end: closeBrace + 1, text: clones.join("\n") },
        ...calls.map((c) => {
          const gVar = c.args[ptrIdx].trim().replace(/^&\s*/, "");
          const remainingArgs = c.args.filter((_, i) => i !== ptrIdx).join(", ");
          return { start: c.start, end: c.end, text: `${fnName}__${gVar}(${remainingArgs})` };
        })
      ].sort((a, b) => b.start - a.start);

      for (const e of edits) {
        code = code.slice(0, e.start) + e.text + code.slice(e.end);
      }
      break;
    }

    if (!progress) break;
  }

  if (touched) portabilityNotes.push("WGSL_EXT(unrestricted_pointer_parameters)");
  return code;
}

function preprocessWgslForNaga(wgsl, portabilityNotes) {
  let prepWgsl = wgsl;
  // 1. Materialize pipeline-overridable constants (`override x: T = v;`) as `const`
  if (/\boverride\s+[A-Za-z0-9_]+/.test(prepWgsl)) {
    prepWgsl = prepWgsl.replace(
      /^(\s*)(?:@id\([^)]*\)\s*)?override\s+([A-Za-z0-9_]+\s*(?::[^=;]+)?=\s*[^;]+;)/gm,
      "$1const $2"
    );
  }
  // 2. Note uniform_buffer_standard_layout usage on work_args
  if (/var<uniform>\s+work_args\s*:/.test(prepWgsl)) {
    portabilityNotes.push("UNIFORM_STD_LAYOUT(work_args)");
    prepWgsl = prepWgsl.replace(/var<uniform>\s+work_args\s*:/g, "var<storage, read> work_args:");
  }
  // 3. Note & patch missing trailing `return hit;` after infinite `loop` in gi_world_trace_impl
  if (prepWgsl.includes("fn gi_world_trace_impl(")) {
    const patched = prepWgsl.replace(
      /(t\s*=\s*select\(localT,\s*max\(localT,\s*brickExitT\s*\+\s*\(1\.0e-3\s*\*\s*voxel\)\s*\*\s*invSpeed\),\s*exitedBrick\);\s*\n\s*\})\s*\n(\s*\})/,
      "$1\n  return hit;\n$2"
    );
    if (patched !== prepWgsl) {
      portabilityNotes.push("PORTABILITY(missing_trailing_return_after_loop:gi_world_trace_impl)");
      prepWgsl = patched;
    }
  }
  // 4. Note & patch non-standard WGSL swizzle LHS assignment (e.g. `hit.uvUnknown.xy = candidate.uv0;`)
  if (/hit\.uvUnknown\.xy\s*=\s*candidate\.uv0;/.test(prepWgsl)) {
    portabilityNotes.push("PORTABILITY(swizzle_lhs:hit.uvUnknown.xy)");
    prepWgsl = prepWgsl.replace(
      /hit\.uvUnknown\.xy\s*=\s*candidate\.uv0;/g,
      "hit.uvUnknown.x = candidate.uv0.x; hit.uvUnknown.y = candidate.uv0.y;"
    );
  }
  // 5. Lower `ptr<storage|uniform, ...>` parameters for strict Naga offline validation
  if (/ptr<\s*(?:storage|uniform)\b/.test(prepWgsl)) {
    prepWgsl = lowerStoragePointerParamsForNaga(prepWgsl, portabilityNotes);
  }
  return prepWgsl;
}

function extractComputeEntryPoints(wgsl) {
  const matches = [...wgsl.matchAll(/@compute[\s\S]*?fn\s+([A-Za-z0-9_]+)\s*\(/g)];
  return matches.map((m) => m[1]);
}

/**
 * Strip all `@compute` entry points except `targetEntry` so Naga emits a single-entry SPIR-V
 * module; AMD RGA `vk-spv-offline` otherwise ignores `--cs-entry` and compiles entry #0 (e.g.,
 * `gi_surface_cache_clear` at 636 B / 11 VGPR instead of `gi_surface_cache_update_trace`).
 */
function isolateComputeEntryPoint(wgsl, targetEntry) {
  let code = wgsl;
  for (let round = 0; round < 64; round++) {
    const re = /@compute\b[\s\S]*?\bfn\s+([A-Za-z0-9_]+)\s*\(/g;
    let m;
    let removed = false;
    while ((m = re.exec(code)) !== null) {
      const name = m[1];
      if (name === targetEntry) continue;
      const openParen = code.indexOf("(", m.index);
      const closeParen = findMatchingDelim(code, openParen, "(", ")");
      if (closeParen < 0) continue;
      const openBrace = code.indexOf("{", closeParen);
      if (openBrace < 0) continue;
      const closeBrace = findMatchingDelim(code, openBrace, "{", "}");
      if (closeBrace < 0) continue;
      code = code.slice(0, m.index) + code.slice(closeBrace + 1);
      removed = true;
      break;
    }
    if (!removed) break;
  }
  return code;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(opts.outDir, { recursive: true });
  const manifest = loadToolchainManifest();
  const rgaExe = manifest.shaderIsa.rgaExe;
  const naga = await loadNaga();

  // RGA must work in an ASCII-clean temp directory (Windows non-ASCII path safety!)
  const tmpDir = path.join(os.tmpdir(), `eengine-rga-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  const allShaders = await collectCoreShaders();
  const targets = opts.filter
    ? allShaders.filter((s) => s.name.toLowerCase().includes(opts.filter) || s.category.includes(opts.filter))
    : allShaders;

  const results = [];
  try {
    for (const item of targets) {
      if (!item.wgsl) {
        results.push({
          name: item.name,
          category: item.category,
          status: "EXTRACT_ERROR",
          error: item.extractError
        });
        continue;
      }

      // 1. Parse & validate WGSL -> SPIR-V via naga-wasm (isolate target compute entry point!)
      let spvBytes;
      const wgslLines = item.wgsl.split(/\r?\n/).length;
      const portabilityNotes = [];
      const entryPoints = extractComputeEntryPoints(item.wgsl);
      const entry =
        item.entry ||
        entryPoints.find((e) => e !== "gi_world_trace_batch") ||
        entryPoints[entryPoints.length - 1] ||
        "main";
      const isolatedWgsl = entryPoints.length > 1 ? isolateComputeEntryPoint(item.wgsl, entry) : item.wgsl;
      const prepWgsl = preprocessWgslForNaga(isolatedWgsl, portabilityNotes);
      try {
        const mod = naga.parseWgsl(prepWgsl);
        const info = naga.validate(mod);
        spvBytes = naga.writeSpirv(mod, info);
      } catch (err) {
        results.push({
          name: item.name,
          category: item.category,
          wgslLines,
          portabilityNotes,
          status: "NAGA_ERROR",
          error: String(err?.formatted || err?.message || err).slice(0, 600)
        });
        continue;
      }

      const spvPath = path.join(tmpDir, `${item.name}.spv`);
      const csvBase = path.join(tmpDir, `${item.name}.csv`);
      const isaBase = path.join(tmpDir, `${item.name}.isa`);
      fs.writeFileSync(spvPath, spvBytes);

      // 2. Run AMD RGA offline compiler for target ASIC (default gfx1100 RDNA3)
      const rgaArgs = [
        "-s", "vk-spv-offline",
        "-c", opts.asic,
        "--comp", spvPath,
        "--cs-entry", entry,
        "-a", csvBase,
        "--isa", isaBase
      ];
      const run = spawnSync(rgaExe, rgaArgs, { encoding: "utf8", timeout: 60_000 });
      const csvFiles = fs
        .readdirSync(tmpDir)
        .filter((f) => f.includes(item.name) && f.endsWith(".csv"));
      const isaFiles = fs
        .readdirSync(tmpDir)
        .filter((f) => f.includes(item.name) && f.endsWith(".isa"));

      if (run.status !== 0 || csvFiles.length === 0) {
        results.push({
          name: item.name,
          category: item.category,
          entry,
          wgslLines,
          spvBytes: spvBytes.byteLength,
          status: "RGA_ERROR",
          error: `${run.stdout || ""}\n${run.stderr || ""}`.trim().slice(0, 600)
        });
        continue;
      }

      const stats = parseRgaCsv(fs.readFileSync(path.join(tmpDir, csvFiles[0]), "utf8"));
      const isaHist = isaFiles.length > 0 ? parseIsaHistogram(path.join(tmpDir, isaFiles[0])) : null;

      const vgprs = Number(stats?.USED_VGPRs ?? 0);
      const vgprSpills = Number(stats?.VGPR_SPILLS ?? 0);
      const sgprs = Number(stats?.USED_SGPRs ?? 0);
      const sgprSpills = Number(stats?.SGPR_SPILLS ?? 0);
      const ldsBytes = Number(stats?.USED_LDS_BYTES ?? 0);
      const scratchMem = Number(stats?.SCRATCH_MEM ?? 0);
      const isaSize = Number(stats?.ISA_SIZE ?? 0);

      let status = "PASS";
      const flags = [];
      if (scratchMem > 0 || vgprSpills > 0 || sgprSpills > 0) {
        status = "FAIL";
        flags.push(`REGISTER_SPILL(scratch=${scratchMem}B, vgprSpills=${vgprSpills}, sgprSpills=${sgprSpills})`);
      } else if (vgprs > 96) {
        status = "WARN";
        flags.push(`HIGH_VGPR(${vgprs}/256)`);
      }
      if (sgprs >= 104) {
        if (status === "PASS") status = "WARN";
        flags.push(`HIGH_SGPR(${sgprs}/106)`);
      }
      if (ldsBytes > 32768) {
        if (status === "PASS") status = "WARN";
        flags.push(`HIGH_LDS(${ldsBytes}B)`);
      }

      // Clean per-shader temp outputs
      for (const f of [...csvFiles, ...isaFiles]) {
        fs.rmSync(path.join(tmpDir, f), { force: true });
      }
      fs.rmSync(spvPath, { force: true });

      results.push({
        name: item.name,
        category: item.category,
        entry,
        wgslLines,
        spvBytes: spvBytes.byteLength,
        asic: opts.asic,
        status,
        flags,
        portabilityNotes,
        vgprs,
        vgprSpills,
        sgprs,
        sgprSpills,
        ldsBytes,
        scratchMemBytes: scratchMem,
        isaSizeBytes: isaSize,
        isaHistogram: isaHist
      });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Sort worst first: FAIL (spills) -> WARN (high VGPR) -> PASS, descending by scratch then VGPR
  const rankOrder = { FAIL: 0, WARN: 1, RGA_ERROR: 2, NAGA_ERROR: 3, EXTRACT_ERROR: 4, PASS: 5 };
  results.sort((a, b) => {
    const r = (rankOrder[a.status] ?? 9) - (rankOrder[b.status] ?? 9);
    if (r !== 0) return r;
    if ((b.scratchMemBytes ?? 0) !== (a.scratchMemBytes ?? 0)) {
      return (b.scratchMemBytes ?? 0) - (a.scratchMemBytes ?? 0);
    }
    return (b.vgprs ?? 0) - (a.vgprs ?? 0);
  });

  const summary = {
    advisoryOnly: true,
    nonAuthoritativeForNvidia: true,
    nvidiaGateRevokedAt: "2026-12-15",
    asic: opts.asic,
    isaProxyNotice:
      "ADVISORY ONLY — AMD RGA (gfx1100 RDNA3) is formally revoked as NVIDIA Turing zero-spill proof (M0). Use hardware timestamps, calibrated K-CAL0 Roofline, and Nsight Graphics (tools/audit/nsight-bridge.mjs) for NVIDIA verification.",
    nagaVersion: naga.nagaVersion,
    rgaVersion: manifest.shaderIsa.rgaVersion,
    totalAudited: results.length,
    passCount: results.filter((r) => r.status === "PASS").length,
    warnCount: results.filter((r) => r.status === "WARN").length,
    failSpillCount: results.filter((r) => r.status === "FAIL").length,
    errorCount: results.filter((r) => r.status.endsWith("_ERROR")).length,
    maxVgprs: Math.max(0, ...results.map((r) => r.vgprs ?? 0)),
    spillingShaders: results.filter((r) => r.status === "FAIL").map((r) => ({
      name: r.name,
      vgprs: r.vgprs,
      scratchMemBytes: r.scratchMemBytes,
      vgprSpills: r.vgprSpills,
      sgprSpills: r.sgprSpills
    })),
    highVgprShaders: results.filter((r) => (r.vgprs ?? 0) > 96).map((r) => ({
      name: r.name,
      vgprs: r.vgprs,
      sgprs: r.sgprs,
      ldsBytes: r.ldsBytes,
      scratchMemBytes: r.scratchMemBytes
    })),
    shaders: results
  };

  const outPath = path.join(opts.outDir, "shader-isa-report.json");
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2) + "\n", "utf8");
  console.log(JSON.stringify({
    reportPath: outPath,
    totalAudited: summary.totalAudited,
    passCount: summary.passCount,
    warnCount: summary.warnCount,
    failSpillCount: summary.failSpillCount,
    errorCount: summary.errorCount,
    maxVgprs: summary.maxVgprs,
    spillingShaders: summary.spillingShaders,
    highVgprShaders: summary.highVgprShaders
  }, null, 2));
}

main().catch((err) => {
  console.error(err?.stack || err);
  process.exit(1);
});
