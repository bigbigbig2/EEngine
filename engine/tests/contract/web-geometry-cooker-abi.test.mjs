import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

const abi = await import("../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js");
const recipeApi = await import("../../.test-dist/assets/GeometryCookRecipe.js");
const runtime = await import("../../.test-dist/assets/web-cook/WebGeometryRuntimeCooker.js");

test("geometry recipe and runtime producer have canonical EEngine identities", () => {
  const recipe = recipeApi.createGeometryCookRecipeV4();
  assert.equal(recipe.hierarchyAlgorithmVersion, "eengine-geometry-hierarchy-v4.1-conservative-spheres");
  assert.equal(JSON.parse(recipeApi.geometryCookRecipeV4Key(recipe)).hierarchyAlgorithmVersion,
    recipe.hierarchyAlgorithmVersion);
  assert.equal(recipeApi.UPSTREAM_GEOMETRY_REFERENCE_COMMIT, "bc7e5b1e51f6b3b8af4771db81ffaa714fcbe64b");
  assert.equal(runtime.WEB_GEOMETRY_RUNTIME_PRODUCER_ID, "eengine-web-geometry-runtime");
  assert.equal(runtime.WEB_GEOMETRY_RUNTIME_PRODUCER_VERSION,
    "eengine-web-geometry-cooker-abi7-soa4-product-query3-scope");
  assert.equal(runtime.WEB_GEOMETRY_RUNTIME_PLAN_PRODUCER_VERSION,
    "eengine-web-geometry-cooker-abi7-soa4-plan-query3-scope");
  assert.throws(() => recipeApi.createGeometryCookRecipeV4({ hierarchyAlgorithmVersion: "unrecognized-hierarchy" }),
    /invalid GeometryCookRecipeV4 identity/);
});

function cubeDomain() {
  const positions = [
    [-1, -1, -1],
    [1, -1, -1],
    [1, 1, -1],
    [-1, 1, -1],
    [-1, -1, 1],
    [1, -1, 1],
    [1, 1, 1],
    [-1, 1, 1],
  ];
  const vertices = new Float32Array(positions.length * abi.WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS);
  positions.forEach((position, index) => {
    const at = index * abi.WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS;
    vertices.set(position, at);
    vertices[at + 6] = 1;
    vertices[at + 9] = 1;
    vertices.set([1, 1, 1, 1], at + 14);
  });
  return {
    materialId: 7,
    meshletFlags: 17,
    attributeMask: 1,
    generateNormals: true,
    vertices,
    indices: new Uint32Array([
      0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4,
      7,
    ]),
  };
}

test("Web geometry canonical and recipe ABIs are deterministic and canonical", () => {
  const canonical = abi.encodeWebCanonicalGeometryV1([cubeDomain()]);
  const view = new DataView(canonical),
    bytes = new Uint8Array(canonical);
  assert.equal(new TextDecoder().decode(bytes.subarray(0, 7)), "OEWGCAN");
  assert.equal(abi.WEB_GEOMETRY_COOKER_ABI_VERSION, 7);
  assert.equal(view.getUint32(8, true), 7);
  assert.equal(view.getUint32(12, true), 128);
  assert.equal(view.getUint32(16, true), canonical.byteLength);
  assert.equal(view.getUint32(20, true), 1);
  assert.equal(view.getUint32(24, true), 8);
  assert.equal(view.getUint32(28, true), 36);
  assert.equal(view.getUint32(32, true), 128);
  assert.equal(view.getUint32(36, true), 176);
  assert.equal(view.getUint32(40, true), 752);
  assert.equal(view.getUint32(44, true), 72);
  assert.equal(view.getUint32(48, true), 48);
  assert.equal(canonical.byteLength, 896);
  // Golden freeze of the fixture encoding itself: pins the exact byte layout
  // (including the ABI version word) so an accidental fixture edit cannot mask
  // a real cooker regression.
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    "47ae022db406813dddbc97616cac60b986465fbc0f0ad267fedbc2873db8b8fe",
  );

  const recipe = abi.encodeWebGeometryCookRecipeV1(),
    recipeView = new DataView(recipe);
  assert.equal(new TextDecoder().decode(new Uint8Array(recipe, 0, 7)), "OEWGRCP");
  assert.equal(recipeView.getUint32(8, true), 7);
  assert.equal(recipeView.getUint32(12, true), 96);
  assert.equal(recipeView.getUint32(16, true), 64);
  assert.equal(recipeView.getUint32(52, true), 3);
  assert.equal(recipeView.getUint32(68, true), 8);
  assert.equal(recipeView.getUint32(72, true), 18);
  assert.equal(
    createHash("sha256").update(new Uint8Array(recipe)).digest("hex"),
    "7e9e48c5bb89c2d632bb56991a7480b1dee86d45e3ba4f44d4ba63663e8d80e6",
  );
});

test("Two-phase ABI exposes the descriptor stage before any payload exists", () => {
  // The payload-stage result codes are part of the frozen ABI surface.
  assert.equal(abi.WEB_GEOMETRY_COOK_PAGE_READY, 1);
  assert.equal(abi.WEB_GEOMETRY_COOK_PAGE_PENDING, 2);
  assert.equal(abi.WEB_GEOMETRY_COOK_PAGE_UNDECLARED, 3);
  // The plan entry point must exist alongside the monolithic one so a caller
  // can freeze the ID graph without paying for payload production.
  assert.equal(typeof abi.planWebGeometryWasmV1, "function");
  assert.equal(typeof abi.cookWebGeometryWasmV1, "function");
  assert.equal(typeof abi.WebGeometryCookWasmPlanV1, "function");
  assert.equal(typeof abi.WebGeometryCookWasmResultV1, "function");
});

test("Web geometry canonical ABI rejects alias-prone and invalid input", () => {
  const valid = cubeDomain();
  assert.throws(() => abi.encodeWebCanonicalGeometryV1([{ ...valid, generateNormals: false }]), /normal/);
  assert.throws(
    () => abi.encodeWebCanonicalGeometryV1([{ ...valid, indices: new Uint32Array([0, 1, 99]) }]),
    /index/,
  );
  const nonFinite = valid.vertices.slice();
  nonFinite[0] = Number.NaN;
  assert.throws(() => abi.encodeWebCanonicalGeometryV1([{ ...valid, vertices: nonFinite }]), /finite/);
});
