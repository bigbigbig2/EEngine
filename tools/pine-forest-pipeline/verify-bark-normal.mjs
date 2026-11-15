/** Verify the selected files and Native import, without rendering or Cooking. */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { hashFile } from "../../engine/tools/asset-compiler-store.mjs";
import { readOfflineCatalog } from "../../engine/tools/offline-asset-catalog.mjs";
import { offlineMaterialInputs } from "../../engine/tools/offline-material-usage.mjs";

const [pipeline, destination] = process.argv.slice(2);
assert(pipeline && destination, "verify-bark-normal.mjs <pipeline> <new evidence.json>");
const json = async (path) => JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
const selectionRoot = join(pipeline, "bark-normal-selected-v2");
const selection = await json(join(selectionRoot, "selection.json"));
const screenRoot = selection.screen;
assert.equal(await hashFile(join(screenRoot, "comparison.json")), selection.screen_sha256);
const screen = await json(join(screenRoot, "comparison.json"));
const screenResource = await json(join(screenRoot, "resources.json"));
const exportResource = await json(join(selectionRoot, "resources.json"));
assert.equal(screenResource.exit_code, 0);
assert.equal(exportResource.exit_code, 0);
assert.equal(selection.selected_candidate, "height-0_25");
assert.equal(selection.runtime_height_texture, false);
assert.equal(selection.geometry_changed, false);
assert.equal(await hashFile(screen.source_snapshot), screen.snapshot_sha256);
const normal = screen.bakes.find((b) => b.candidate === selection.selected_candidate);
assert.equal(normal.size, 2048);
assert.equal(normal.nonpositive_tangent_z_texels, 0);
assert.equal(normal.png_sha256, selection.normal.png_sha256);
const normalCheck = screen.normal_checks.find((row) => row.candidate === selection.selected_candidate);
assert.equal(normalCheck.over_90_degrees, 0);
const renders = [];
for (const row of screen.results.filter((r) => r.candidate === selection.selected_candidate)) {
  assert.equal(row.finite, true);
  assert.equal(row.silhouette_iou, 1);
  if (row.case === "shadow") {
    assert(row.receiver_shadow_pixels > 0);
    assert(row.receiver_shadow_iou > .99);
  }
  for (const material of ["source", selection.selected_candidate]) {
    const path = join(screenRoot, material, row.case + ".png");
    renders.push({ path, sha256: await hashFile(path) });
  }
}
assert.equal(selection.close_results.length, 4);
for (const row of selection.close_results) {
  assert.equal(row.finite, true);
  assert.equal(row.silhouette_iou, 1);
  const path = join(selection.close_images_reused_from, row.material, row.case + ".png");
  const exr = join(selection.close_images_reused_from, row.material, row.case + ".exr");
  renders.push({ path, sha256: await hashFile(path), exr, exr_sha256: await hashFile(exr) });
}
for (const image of selection.images) {
  assert.equal(await hashFile(join(selectionRoot, decodeURIComponent(image.uri))), image.sha256);
}
const input = join(selectionRoot, "bark-prototype.gltf");
assert.equal(await hashFile(input), selection.gltf_sha256);
const catalog = await readOfflineCatalog(input);
let native;
try {
  assert.equal(catalog.placements.length, 1);
  assert.equal(catalog.tasks.length, 1);
  assert.equal(catalog.tasks[0].triangles, 23170);
  for (const name of ["POSITION", "NORMAL", "TANGENT", "TEXCOORD_0"]) {
    assert(catalog.tasks[0].attributes.includes(name));
  }
  const loaded = offlineMaterialInputs(catalog.document);
  const material = loaded.materials[0];
  assert(material.texture_normal && material.texture_albedo && material.texture_orm);
  assert.equal(material.normal_scale, 1);
  assert.equal(material.normal_uv_set, 0);
  assert.equal(material.normal_uv_rotation, 0);
  assert.deepEqual(material.normal_uv_scale, screen.mapping_scale.slice(0, 2));
  assert.deepEqual(material.normal_uv_offset, [0, 1 - screen.mapping_scale[1]]);
  assert.deepEqual(material.base_color_uv_scale, material.normal_uv_scale);
  assert.deepEqual(material.orm_uv_scale, material.normal_uv_scale);
  assert.equal(material.ior_factor, selection.exported_material.extensions.KHR_materials_ior.ior);
  assert.equal(material.specular_factor, selection.exported_material.extensions.KHR_materials_specular.specularFactor);
  assert.equal(loaded.compatibility[0].alphaMode, "OPAQUE");
  assert.equal(loaded.compatibility[0].twoSided, true);
  native = { placements: catalog.placements.length, primitives: catalog.tasks.length,
    triangles: catalog.tasks[0].triangles, attributes: catalog.tasks[0].attributes,
    normalUvSet: material.normal_uv_set, normalUvScale: material.normal_uv_scale,
    normalUvOffset: material.normal_uv_offset, normalStrength: material.normal_scale,
    ior: material.ior_factor, specularFactor: material.specular_factor };
} finally {
  await catalog.close();
}
const failures = [];
for (const [folder, reason] of [
  ["bark-normal-tile-v1", "Local Python module filename mismatch; no bake executed"],
  ["bark-normal-tile-v2", "Distance-only height reduction still produced back-facing normals; rejected before visual selection"],
  ["bark-normal-selected-v1", "Close renders completed; exporter also included factory scene. Fixed active-scene selection, reused close EXRs without rerendering"]
]) {
  failures.push({ folder, reason, resources: await json(join(pipeline, folder, "resources.json")) });
}
const result = { schema: "pine-bark-normal-selection-v1", status: "offline_visual_spec_selected_native_import_verified",
  qualityDecision: "Moderate simplification: preserve bark structure and grazing response; accept softer frontal shading than Cycles. No source-equivalence claim.",
  scope: "pine01 pine_bark component only; other bark/trunk materials and native GPU/BC/mip visuals remain unqualified",
  selection, native, normalCheck, screenResource, exportResource, renders, failures,
  sourceFiles: [] };
for (const file of ["tools/pine-forest-pipeline/bark-normal-pilot.py", "tools/pine-forest-pipeline/finalize-bark-normal.py",
  "tools/pine-forest-pipeline/material-prototype-pilot.py", "tools/pine-forest-pipeline/verify-bark-normal.mjs",
  "engine/tools/asset-core/src/import/GltfImporter.cpp", "engine/src/loaders/gltf/gltfMaterials.ts"]) {
  result.sourceFiles.push({ path: resolve(file), sha256: await hashFile(file) });
}
await writeFile(resolve(destination), JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
console.log(JSON.stringify({ status: result.status, native, output: resolve(destination) }));
