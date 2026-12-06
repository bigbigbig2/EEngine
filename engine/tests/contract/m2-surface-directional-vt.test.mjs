import assert from "node:assert/strict";
import test from "node:test";
import "../webgpu-test-globals.mjs";
import { FrameProgramCache } from "../../.test-dist/render/program/FrameProgram.js";
import { opaqueDeferredEnvGiWgsl, opaqueDeferredSunShadowWgsl } from "../../.test-dist/shaders/opaque_deferred_lighting.js";
import { OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW, OPAQUE_DEFERRED_FRAME_TAG_MASK } from "../../.test-dist/shaders/deferred_surface_read.js";
import { vsmSamplingWgsl } from "../../.test-dist/shaders/vsm/vsm_sampling.js";
import {
  nativeSurfaceDescriptor,
  nativeSurfaceMaterialGraph,
  nativeSurfaceWgsl
} from "../../.test-dist/shaders/native/native_surface.js";
import { sssrReceiverWriteWgsl } from "../../.test-dist/render/reflections/SssrAbi.js";
import { VT_MIP_WORDS, VT_MAX_MIP_LEVELS } from "../../.test-dist/gpu/VirtualTextureAbi.js";
import { createNativeMaterialBindings } from "../../.test-dist/gpu/NativeMaterialBindings.js";
import { IMAGE_TEXTURE_SAMPLE_WGSL } from "../../.test-dist/shaders/image_texture_sampling.js";
import {
  GPU_INSTANCE_FLAGS,
  GPU_INSTANCE_MATERIAL_CLASSIFICATION_MASK
} from "../../.test-dist/gpu/GpuInstanceAbi.js";
import {
  AppearanceGraphBuilder,
  snapshotAppearanceTexture
} from "../../.test-dist/material/AppearanceGraph.js";
import { compileAppearanceGraph } from "../../.test-dist/material/AppearanceGraphCompiler.js";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { lowerNativeMaterial } from "../../.test-dist/shaders/native/native_material.js";
import { authoredTexture, releaseFixtureTexture } from "../oracle/texture-fixture.mjs";

test("U1: Pass 2B folds physical sun direct + conditional VSM directly from deferred_gbuf without opaque-directional", () => {
  assert.ok((GPU_INSTANCE_MATERIAL_CLASSIFICATION_MASK & GPU_INSTANCE_FLAGS.Unlit) !== 0);
  assert.equal(OPAQUE_DEFERRED_FLAG_RECEIVES_SHADOW & OPAQUE_DEFERRED_FRAME_TAG_MASK, 0);
  const cache = new FrameProgramCache();
  const plan = cache.getOrCreate({
    kind: "scene",
    intent: "present",
    viewFamily: "main",
    outputWidth: 1920,
    outputHeight: 1080,
    outputFormat: "bgra8unorm",
    capabilityProfile: "1",
    internalWidth: 1920,
    internalHeight: 1080,
    virtualGeometry: true,
    virtualBankCount: 4,
    previousHzb: true,
    currentHzbLateRecheck: true,
    activeSets: [0],
    hasLit: true,
    physicalEnvironment: true,
    environmentSource: "physical",
    shadowProfile: "vsm-directional-high"
  });
  assert.equal(plan.facts.some((fact) => fact.product === "opaque-directional"), false);
  const gbuf = plan.facts.find((fact) => fact.product === "deferred-gbuf");
  assert.equal(gbuf?.format, "rgba32uint");

  const sunShadowWgsl = opaqueDeferredSunShadowWgsl("stable-pcf", false);
  assert.match(sunShadowWgsl, /vsm_sample_directional\(/);
  assert.match(sunShadowWgsl, /receives_shadow/);
  assert.doesNotMatch(sunShadowWgsl, /frame_vertex_position_v5|surface_source_load/);

  const wgsl = opaqueDeferredEnvGiWgsl(
    {
      physicalSun: true,
      sunShadows: true,
      vsmFilter: "stable-pcf",
      clouds: false,
      bendSss: false,
      globalIllumination: false,
      localLights: true,
      localShadows: false,
      localContactShadows: false,
      ambientOcclusion: "off",
      reflections: "off"
    },
    ""
  );
  assert.doesNotMatch(wgsl, /vsm_sample_directional\(/);
  assert.match(wgsl, /sun_shadow_mask/);
});

test("U1: Castano 5-to-9 X-pattern completion and far-cascade 4-tap Tent preserve exact filter math", () => {
  const prodVsm = vsmSamplingWgsl(true, "stable-pcf");
  const diagVsm = vsmSamplingWgsl(false);
  assert.match(prodVsm, /vsm_constants\.dimensions\.z >= 4u/);
  assert.match(prodVsm, /query\.level >= 2u/);
  assert.doesNotMatch(diagVsm, /query\.level >= 2u/);

  // Verify Castano 4-tap shifted Tent identity against exact 4-texel [1-s, 2-s? Tent] weights across [0, 1).
  for (const s of [0, 0.07, 0.25, 0.5, 0.73, 0.999]) {
    for (const t of [0, 0.19, 0.5, 0.88]) {
      const uw0 = 3 - 2 * s;
      const uw1 = 1 + 2 * s;
      const u0 = (2 - s) / uw0 - 1;
      const u1 = s / uw1 + 1;
      const vw0 = 3 - 2 * t;
      const vw1 = 1 + 2 * t;
      const v0 = (2 - t) / vw0 - 1;
      const v1 = t / vw1 + 1;
      assert.ok(Math.abs((uw0 + uw1) * (vw0 + vw1) - 16) < 1e-12);
      // Constant 1 and constant 0 fields must stay exact.
      const bilinear = (grid, x, y) => {
        const lx = Math.floor(x);
        const ly = Math.floor(y);
        const fx = x - lx;
        const fy = y - ly;
        const g = (ix, iy) => grid[iy + 2][ix + 2];
        const r0 = g(lx, ly) * (1 - fx) + g(lx + 1, ly) * fx;
        const r1 = g(lx, ly + 1) * (1 - fx) + g(lx + 1, ly + 1) * fx;
        return r0 * (1 - fy) + r1 * fy;
      };
      const pattern = [
        [0, 1, 0, 1],
        [1, 1, 0, 0],
        [0, 1, 1, 0],
        [0, 0, 1, 1]
      ];
      const tent4 =
        (uw0 * vw0 * bilinear(pattern, u0 - 1, v0 - 1) +
          uw1 * vw0 * bilinear(pattern, u1 - 1, v0 - 1) +
          uw0 * vw1 * bilinear(pattern, u0 - 1, v1 - 1) +
          uw1 * vw1 * bilinear(pattern, u1 - 1, v1 - 1)) /
        16;
      const wx = [0.5 * (1 - s), 0.5 + 0.5 * (1 - s) - 0.5 * s + 0.5 * s, 0]; // exact 1D tent weights:
      const tx = [(1 - s) * 0.25, (2 - s) * 0.25 + s * 0.25, (1 + s) * 0.25, s * 0.25];
      const ty = [(1 - t) * 0.25, 0.5, (1 + t) * 0.25, t * 0.25];
      void wx;
      // Direct 1D check: uw0*(1 - frac0) = 1 - s, uw0*frac0 = 2 - s, uw1*(1 - frac1) = 1 + s, uw1*frac1 = 2s
      const exact1dX = [1 - s, 2 - s, 1 + s, s].map((w) => w / 4);
      const exact1dY = [1 - t, 2 - t, 1 + t, t].map((w) => w / 4);
      void tx;
      void ty;
      let expected = 0;
      for (let iy = 0; iy < 4; iy++) {
        for (let ix = 0; ix < 4; ix++) {
          expected += exact1dX[ix] * exact1dY[iy] * pattern[iy][ix];
        }
      }
      assert.ok(Math.abs(tent4 - expected) < 1e-12, `Tent4 mismatch at s=${s}, t=${t}: ${tent4} vs ${expected}`);
    }
  }
});

test("U2: NativeSurface DCEs tangent/coat when unused, broadcasts wg_cache_cluster and skips zero SSSR stores", () => {
  const standard = compileCanonicalMaterial(new StandardMaterial()).appearance;
  const standardSurface = lowerNativeMaterial(nativeSurfaceMaterialGraph(standard, false));
  assert.equal(standardSurface.outputs.normalTS, undefined);
  assert.equal(standardSurface.outputs.coatNormalTS, undefined);
  assert.ok(standardSurface.outputs.coatWeight, "Live Coat weight must still accept later edits");
  const flatBuilder = new AppearanceGraphBuilder();
  flatBuilder.output("baseColor", flatBuilder.constant([0.8, 0.7, 0.6]));
  flatBuilder.output("roughness", flatBuilder.constant(0.5));
  const flatProgram = lowerNativeMaterial(compileAppearanceGraph(flatBuilder.build()));
  const flatDesc = nativeSurfaceDescriptor(flatProgram, [], {
    compact: true,
    unlit: false,
    reactive: true,
    finalPixel: true,
    physicalSun: true,
    reflections: "base-coat"
  });
  assert.doesNotMatch(flatDesc.source, /(surface_source_vertex_tangent|frame_vertex_tangent_v5)\([^)]*setup\.vertices/);
  assert.doesNotMatch(flatDesc.source, /let basis = mat3x3f/);
  assert.doesNotMatch(flatDesc.source, /(coat_radiance|coat_env) = sample_native_environment_atlas/);
  assert.doesNotMatch(flatDesc.source, /_ = surface_source_load\(work\)/);
  assert.match(flatDesc.source, /var<workgroup> wg_cache_cluster: ResidentCluster;/);
  assert.doesNotMatch(flatDesc.source, /textureLoad\(opaque_directional/);

  // W5: the GI V3 isolated guide variant is gone. The production Final Pixel
  // profile consumes scheme S `indirect-diffuse` once; GI must not revive the
  // tangent basis or the isolated GI material-validity path for flat materials.
  assert.doesNotMatch(flatDesc.source, /native_gi_sh0|native_gi_sample\(/);
  const flatGi = nativeSurfaceDescriptor(flatProgram, [], {
    compact: true,
    unlit: false,
    reactive: true,
    finalPixel: true,
    physicalSun: true,
    reflections: "base-coat",
    globalIllumination: true
  });
  assert.match(flatGi.source, /var native_gi_sh0: texture_2d<u32>;/);
  assert.match(flatGi.source, /var native_gi_sh1: texture_2d<u32>;/);
  assert.match(flatGi.source, /var native_gi_meta: texture_2d<f32>;/);
  assert.match(flatGi.source, /native_gi_sample\(/);
  assert.doesNotMatch(flatGi.source, /let basis = mat3x3f|native_gi_material_valid|gi_guides/);
  assert.match(flatGi.source, /var<workgroup> wg_cache_cluster: ResidentCluster;/);

  const coatedBuilder = new AppearanceGraphBuilder();
  coatedBuilder.output("baseColor", coatedBuilder.constant([0.8, 0.7, 0.6]));
  coatedBuilder.output("normalTS", coatedBuilder.constant([0, 0, 1]));
  coatedBuilder.output("coatWeight", coatedBuilder.constant(0.6));
  const coatedProgram = lowerNativeMaterial(compileAppearanceGraph(coatedBuilder.build()));
  const coatedWgsl = nativeSurfaceWgsl(coatedProgram, {
    compact: true,
    unlit: false,
    reactive: true,
    finalPixel: true,
    physicalSun: true
  });
  assert.match(coatedWgsl, /(surface_source_vertex_tangent|frame_vertex_tangent_v5)\([^)]*setup\.vertices/);
  assert.match(coatedWgsl, /let basis = mat3x3f/);
  assert.match(coatedWgsl, /(coat_radiance|coat_env) = sample_native_environment_atlas/);

  const unlitBuilder = new AppearanceGraphBuilder();
  unlitBuilder.output("baseColor", unlitBuilder.constant([1, 0, 0]));
  const unlitProgram = lowerNativeMaterial(compileAppearanceGraph(unlitBuilder.build()));
  const unlitWgsl = nativeSurfaceWgsl(unlitProgram, {
    compact: true,
    unlit: true,
    reactive: true,
    finalPixel: true
  });
  assert.doesNotMatch(unlitWgsl, /(surface_source_vertex_normal|frame_vertex_normal_v5|surface_source_vertex_tangent|frame_vertex_tangent_v5)\([^)]*setup\.vertices/);

  const sssrWrite = sssrReceiverWriteWgsl(2);
  assert.match(sssrWrite, /if \(\(flags & 6u\) != 0u\)/);
});

test("U3 & U4: VT 4-word mip layout, color/data split, cached constant offset and interior image fast path", async () => {
  assert.equal(VT_MIP_WORDS, 4);
  const albedoTex = await authoredTexture("color-rgba", (x, y) => [(x * 63) & 255, (y * 63) & 255, 50, 255], 8);
  const normalTex = await authoredTexture("normal-xy", (x, y) => [120 + x * 4, 120 + y * 4, 255, 255], 8);
  try {
    const builder = new AppearanceGraphBuilder();
    const uv = builder.input("uv0", 2, "surface", undefined, "uv0");
    builder.output(
      "baseColor",
      builder.swizzle(builder.texture(snapshotAppearanceTexture(albedoTex, "linear-rgb"), uv), [0, 1, 2])
    );
    builder.output(
      "normalTS",
      builder.swizzle(builder.texture(snapshotAppearanceTexture(normalTex, "linear-rgb"), uv), [0, 1, 2])
    );
    const mips = Array.from({ length: 11 }, (_, level) => ({
      width: Math.max(1, 1024 >> level),
      height: Math.max(1, 1024 >> level),
      gridWidth: Math.ceil(Math.max(1, 1024 >> level) / 128),
      base: level * 64,
      origin: [level, level * 2]
    }));
    const route = { table: {}, tableView: {}, atlas: {}, atlasView: {}, mips, tailFirst: 8 };
    const publications = new Map([
      [albedoTex, { slot: 0, generation: 1, revision: 1, virtual: route }],
      [normalTex, { slot: 1, generation: 1, revision: 1, virtual: route }]
    ]);
    const graph = compileAppearanceGraph(builder.build());
    const bound = createNativeMaterialBindings({
      graph,
      program: lowerNativeMaterial(graph),
      bindingSet: { id: 1, generation: 1, textureBanks: [], bankDescriptors: [] },
      textureRoutingRefs: new Map(),
      textureMipRanges: new Map(),
      texturePublications: publications,
      obtainSampler: (descriptor) => ({ descriptor })
    });
    assert.match(bound.program.source, /native_vt_sample_color_coord\(/);
    assert.match(bound.program.source, /native_vt_sample_data_coord\(/);
    assert.equal(bound.routeConstantBytes, 2 * (11 + VT_MAX_MIP_LEVELS * VT_MIP_WORDS) * 4);

    const prodSurface = nativeSurfaceWgsl(bound.program, {
      compact: true,
      unlit: false,
      reactive: true,
      finalPixel: true,
      physicalSun: true
    });
    assert.match(prodSurface, /native_init_constant_offset\(\);/);
    assert.match(prodSurface, /native_vt_record_hit\(target_info\.page\);/);
    assert.match(prodSurface, /native_vt_ign\(/);
    assert.doesNotMatch(prodSurface, /native_gi_material_valid/);

    // W5: GI consumption is a Final Pixel read of D; it keeps the VT feedback
    // path intact and never evaluates per-material GI validity.
    const giSurface = nativeSurfaceWgsl(bound.program, {
      compact: true,
      unlit: false,
      reactive: true,
      finalPixel: true,
      physicalSun: true,
      globalIllumination: true
    });
    assert.match(giSurface, /native_vt_record_hit\(target_info\.page\);/);
    assert.match(giSurface, /native_vt_ign\(/);
    assert.match(giSurface, /native_gi_sample\(/);
    assert.doesNotMatch(giSurface, /native_gi_material_valid/);

    assert.match(IMAGE_TEXTURE_SAMPLE_WGSL, /all\(base >= vec2i\(0\)\) && all\(base \+ vec2i\(1\) < size\)/);
    assert.match(IMAGE_TEXTURE_SAMPLE_WGSL, /min\(4\.0, anisotropy\)/);
  } finally {
    releaseFixtureTexture(albedoTex);
    releaseFixtureTexture(normalTex);
  }
});
