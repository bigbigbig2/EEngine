/** Record the measured source contracts and the exact remaining gate per material. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { hashFile } from "../../engine/tools/asset-compiler-store.mjs";
import { readOfflineCatalog } from "../../engine/tools/offline-asset-catalog.mjs";
import { offlineMaterialInputs } from "../../engine/tools/offline-material-usage.mjs";

const [pipeline, opaquePrefix, fernPilot, output] = process.argv.slice(2);
assert(pipeline && opaquePrefix && fernPilot && output, "material-closure.mjs <pipeline> <opaque dir prefix> <fern evidence> <output>");
const auditedPath = resolve("tools/pine-forest-audit/results-2026-11-14/render-semantics.json");
const json = async file => JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
const audit = await json(auditedPath);
assert.equal(await hashFile(audit.raw_diagnostic), audit.source_sha256);
const raw = await json(audit.raw_diagnostic);
const fern = await json(fernPilot);
assert.equal(fern.sourceMaterial, "fern_02");
const sharp = createRequire(resolve(".local/offline-cook-deps/package.json"))("sharp");
const imageAudit = await json(resolve("tools/pine-forest-audit/results-2026-11-14/textures.json"));
const prototypes = {
  dry_branches_medium_01: "dry_branches_medium_01_a_lod1",
  montaigle_ruins_01: "montaigle_ruins_01", montaigle_ruins_02: "montaigle_ruins_02", montaigle_ruins_03: "montaigle_ruins_03",
  rock_moss_set_01: "rock_moss_set_01_a_lod0", rock_moss_set_02: "rock_moss_set_02_rock07_lod1"
};
const groups = [
  ["direct-opaque", Object.keys(prototypes), "Check decoded texture channels, lobe appearance and final resolutions; apply recipe to every asset using this material."],
  ["tinted-opaque", ["tree_roots_01", "tree_roots_02"], "Preserve linear RGB gain 1.6 without clipping bright texels, neutral hue/saturation, and dielectric strength 0.2; verify scratch material and remap UV."],
  ["bump-normal", ["fir_bark", "fir_dead_branches", "fir_sapling_branches", "pine_bark", "pine_dead_branches", "tree_trunk"],
    "Qualify combined normal and height bump with actual UV derivatives and tangent basis; separate BUMP output from explicit Bump node."],
  ["layered-opaque", ["dead_tree", "fir_trunk_01", "fir_trunk_03", "pine_trunk_01", "pine_trunk_01.001", "pine_trunk_02", "pine_trunk_02.001", "pine_trunk_03", "pine_trunk_04"],
    "Verify mix factors and specular/normal/height branches; a mix of roughness values does not in general preserve a mix of BRDF lobes."],
  ["foliage", ["fern_02", "fir_twig", "pine_twig", "grass_medium_01", "moss_01", "pine_cover"],
    "Keep distinct coverage and lobe formulas. Screen front, backlit, shadow, distant mip, motion and native alpha/query before selecting."],
  ["terrain", ["main_terrain"], "Bake actual shader displacement and named spatial inputs with seam tests; keep material tiling and distance detail independent of geometry."],
  ["water", ["river_flow"], "Retain UV1/UV2 and flow scale/phase, validate refraction and absorption intent through the existing Transparency owner."]
];
const remainingFoliage = {
  fir_twig: "Outer Transparent mix multiplies the entire inner closure and fir uses world-position hue variation; do not substitute a shared UV tint.",
  pine_twig: "Add Shader combines Principled alpha with a separate tinted translucent path driven in part by a separate mask; no proven effective opacity identity.",
  grass_medium_01: "Resolve nested group albedo dry/green mix, roughness and mask/transmission together, including the active group output.",
  moss_01: "Treat the Transparent mix and additive leaf lobe separately; preserve both HSV branches.",
  pine_cover: "Alpha comes from the closure rather than the diffuse file A channel; separate the additive lobe and scalar mask.",
  fern_02: "Keep both screened candidates; measure actual native lobe, backlight, shadow and temporal behavior before selecting either."
};
const rows = [];
for (const material of audit.materials) {
  const owners = groups.filter(([, names]) => names.includes(material.name));
  assert.equal(owners.length, 1, material.name);
  const [conversionClass, , gate] = owners[0];
  const graph = raw.materials.find(m => m.name === material.name).graph;
  const outputNodes = new Set(graph.nodes.filter(n => n.type === "ShaderNodeOutputMaterial" && n.parameters.is_active_output).map(n => n.name));
  assert(outputNodes.size > 0);
  const outputLinks = graph.links.filter(([, , target]) => outputNodes.has(target));
  const row = { material: material.name, conversionClass, outputLinks, sourceImages: material.dependencies,
    displacementMethod: material.displacement_method, nextGate: remainingFoliage[material.name] ?? gate,
    status: "source_contract_read_conversion_not_run", finalImages: "unknown", visualQualification: "not_run" };
  if (material.name === "fern_02") {
    row.status = "two_releases_verified_and_precodec_opacity_screened";
    row.pilotImages = 3;
    row.evidence = resolve(fernPilot);
  }
  if (conversionClass === "tinted-opaque") {
    const hsv = graph.nodes.find(n => n.type === "ShaderNodeHueSaturation");
    const gain = hsv.inputs.find(s => s.identifier === "Value").default;
    assert.equal(gain, Math.fround(1.6));
    const asset = imageAudit.find(f => f.path.replaceAll("\\", "/").endsWith(`/${material.name}_diff.png`));
    assert.deepEqual(asset.source_semantics, ["sRGB"]);
    assert.equal(await hashFile(asset.path), asset.sha256);
    const image = sharp(asset.path);
    const metadata = await image.metadata();
    assert.equal(metadata.depth, "uchar");
    assert.equal(metadata.hasProfile, false);
    const { data, info } = await image.toColourspace("srgb").removeAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.equal(info.channels, 3);
    const linear = Array.from({ length: 256 }, (_, i) => {
      const s = i / 255;
      return gain * (s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4);
    });
    let outside = 0, maximum = 0;
    for (let i = 0; i < data.length; i += 3) {
      const peak = Math.max(linear[data[i]], linear[data[i + 1]], linear[data[i + 2]]);
      maximum = Math.max(maximum, peak);
      if (peak > 1) outside++;
    }
    assert(outside > 0, "Root tint range must be re-evaluated against these source bytes");
    row.status = "standard_base_color_range_exceeded";
    row.rangeEvidence = { sourceSha256: asset.sha256, linearGain: gain, width: info.width, height: info.height,
      texelsAboveOne: outside, maximumLinear: maximum,
      rawResourceReport: join(pipeline, opaquePrefix + (material.name.endsWith("01") ? "tree_roots_a_lod1" : "tree_roots_b_lod1"), "resources.json") };
  }
  if (prototypes[material.name]) {
    const folder = join(pipeline, opaquePrefix + prototypes[material.name]), file = join(folder, "prototype.gltf");
    const conversion = await json(join(folder, "material-conversion.json"));
    const receipt = await json(join(folder, "resources.json"));
    assert.equal(receipt.exit_code, 0);
    const catalog = await readOfflineCatalog(file);
    try {
      assert.equal(catalog.placements.length, 1);
      assert.equal(catalog.tasks.reduce((sum, t) => sum + t.triangles, 0), conversion.triangles);
      for (const task of catalog.tasks) {
        assert.equal(task.material, 0);
        for (const name of ["POSITION", "NORMAL", "TEXCOORD_0", "TANGENT"]) assert(task.attributes.includes(name), `${material.name}/${name}`);
      }
      const loaded = offlineMaterialInputs(catalog.document);
      const pbr = loaded.materials[0], expected = conversion.source_materials[material.name];
      assert(expected && pbr.texture_normal && pbr.texture_albedo && pbr.texture_orm, material.name);
      assert.equal(pbr.ior_factor, expected.principled_inputs.IOR);
      assert.equal(pbr.specular_factor, 2 * expected.principled_inputs["Specular IOR Level"]);
      assert.equal(loaded.compatibility[0].alphaMode, "OPAQUE");
      assert.equal(loaded.compatibility[0].twoSided, expected.double_sided);
      assert.equal(loaded.usages[0].geometry.normalUvSet, 0);
      for (const dependency of conversion.dependencies) {
        const path = resolve(folder, decodeURIComponent(dependency.uri));
        assert.equal(await hashFile(path), dependency.sha256);
      }
      row.status = "official_export_and_native_material_import_verified";
      row.pilot = { path: file, sha256: catalog.sourceHash, object: conversion.object, triangles: conversion.triangles,
        imageCount: catalog.document.images.length, ior: pbr.ior_factor, specularFactor: pbr.specular_factor,
        iorCorrection: conversion.ior_corrections.length > 0, extractionAndExportBudget: receipt };
    } finally { await catalog.close(); }
  }
  rows.push(row);
}
assert.equal(rows.length, 31);
assert.equal(new Set(rows.map(r => r.material)).size, rows.length);
const statusCounts = Object.fromEntries([...new Set(rows.map(r => r.status))].map(status => [status, rows.filter(r => r.status === status).length]));
const result = { schema: "pine-material-closure-v1", auditedGraphSha256: audit.source_sha256, statusCounts, rows };
await writeFile(resolve(output), JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
console.log({ statusCounts, output });
