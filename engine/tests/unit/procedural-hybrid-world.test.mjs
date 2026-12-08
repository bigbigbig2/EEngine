import assert from "node:assert/strict";
import test from "node:test";
import {
  bakeProceduralMaterialSetCpu,
  createStandardMaterialFromProceduralSet
} from "../../.test-dist/procedural/ProceduralMaterialBaker.js";
import { synthesizeConiferBoughAtlas } from "../../.test-dist/procedural/ProceduralFoliageAtlas.js";
import {
  buildProceduralConiferTree,
  buildProceduralTerrainField,
  createBeveledBoxPart,
  createCylinderPart,
  createLathePart,
  createSteelHBeamPart,
  createStratifiedRockPart,
  createTubeSweepPart,
  finalizeProceduralGeometry
} from "../../.test-dist/procedural/ProceduralGeometrySdk.js";
import { analyzeGltfForHybridProcedural } from "../../../tools/reverse-procedural/analyze-scene.mjs";
import { vsmLocalMaskedRasterWgsl } from "../../.test-dist/shaders/vsm/vsm_local_raster.js";
import {
  opaqueDeferredRestirModeBInitialWgsl,
  opaqueDeferredRestirModeBSpatialWgsl
} from "../../.test-dist/shaders/opaque_deferred_lighting.js";

function assertOutwardWindingAndFinite(name, part, allowDoubleSided = false) {
  const { positions, normals, uvs, colors, colorChannels, indices } = part;
  const vCount = positions.length / 3;
  assert.ok(vCount >= 3, `${name}: expected >= 3 vertices`);
  assert.equal(normals.length, vCount * 3, `${name}: normals length mismatch`);
  assert.equal(uvs.length, vCount * 2, `${name}: uvs length mismatch`);
  assert.equal(colors.length, vCount * colorChannels, `${name}: colors length mismatch`);
  assert.ok(indices.length >= 3 && indices.length % 3 === 0, `${name}: invalid index count`);

  for (let i = 0; i < positions.length; i++) {
    assert.ok(Number.isFinite(positions[i]), `${name}: non-finite position at ${i}`);
    assert.ok(Number.isFinite(normals[i]), `${name}: non-finite normal at ${i}`);
  }
  for (let i = 0; i < uvs.length; i++) {
    assert.ok(Number.isFinite(uvs[i]), `${name}: non-finite uv at ${i}`);
  }
  for (let i = 0; i < colors.length; i++) {
    assert.ok(Number.isFinite(colors[i]), `${name}: non-finite color at ${i}`);
  }

  let checkedTris = 0;
  let alignedTris = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const ia = indices[t];
    const ib = indices[t + 1];
    const ic = indices[t + 2];
    const ax = positions[ia * 3], ay = positions[ia * 3 + 1], az = positions[ia * 3 + 2];
    const bx = positions[ib * 3], by = positions[ib * 3 + 1], bz = positions[ib * 3 + 2];
    const cx = positions[ic * 3], cy = positions[ic * 3 + 1], cz = positions[ic * 3 + 2];
    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    const fnx = aby * acz - abz * acy;
    const fny = abz * acx - abx * acz;
    const fnz = abx * acy - aby * acx;
    const area2 = Math.hypot(fnx, fny, fnz);
    if (area2 < 1e-8) continue;

    const vnx = (normals[ia * 3] + normals[ib * 3] + normals[ic * 3]) / 3;
    const vny = (normals[ia * 3 + 1] + normals[ib * 3 + 1] + normals[ic * 3 + 1]) / 3;
    const vnz = (normals[ia * 3 + 2] + normals[ib * 3 + 2] + normals[ic * 3 + 2]) / 3;
    const dot = fnx * vnx + fny * vny + fnz * vnz;
    checkedTris++;
    if (dot > 0) alignedTris++;
  }

  assert.ok(checkedTris > 0, `${name}: no non-degenerate triangles`);
  if (!allowDoubleSided) {
    const ratio = alignedTris / checkedTris;
    assert.ok(
      ratio >= 0.99,
      `${name}: outward CCW winding alignment too low (${alignedTris}/${checkedTris} = ${(ratio * 100).toFixed(1)}%)`
    );
  }
}

test("hard-surface CAD and rock primitives produce valid outward CCW meshes and finite tangents", () => {
  const box = createBeveledBoxPart(2.4, 1.8, 3.0, 0.05, { anchor: "bottom", edgeWear: 0.4 });
  assertOutwardWindingAndFinite("BeveledBox", box);

  const cyl = createCylinderPart(0.4, 0.5, 2.0, 16, 0.02, { anchor: "bottom" });
  assertOutwardWindingAndFinite("Cylinder", cyl);

  const lathe = createLathePart(
    [
      [0, 0],
      [0.6, 0.05],
      [0.8, 0.4],
      [0.8, 1.2],
      [0.4, 1.6],
      [0, 1.65]
    ],
    20
  );
  assertOutwardWindingAndFinite("Lathe", lathe);

  const tube = createTubeSweepPart(
    [
      [0, 0, 0],
      [1, 0.5, 1],
      [2, 0.2, 2],
      [3, 1.0, 2.5]
    ],
    0.08,
    8,
    16
  );
  assertOutwardWindingAndFinite("TubeSweep", tube);

  const hbeam = createSteelHBeamPart([0, 0, 0], [3, 4, 2], 0.3, 0.2, 0.02);
  assertOutwardWindingAndFinite("SteelHBeam", hbeam);

  const rock = createStratifiedRockPart({ radius: 1.5, subdivisions: 2, seed: 42 });
  assertOutwardWindingAndFinite("StratifiedRock", rock);

  const sealed = finalizeProceduralGeometry("test-cad-bundle", [box, cyl, lathe, tube, hbeam, rock]);
  assert.ok(sealed.getVertexCount() > 500);
  assert.ok(sealed.getIndexCount() > 1500);
  const snap = sealed.snapshot();
  assert.ok(snap.attributes.has("tangent"), "finalized procedural geometry must compute tangents");
  const tan = snap.attributes.get("tangent").data;
  for (let i = 0; i < tan.length; i++) {
    assert.ok(Number.isFinite(tan[i]), `non-finite tangent at ${i}`);
  }
});

test("biomechanical conifer tree encodes valid RGBA wind weights and botanical atlas has non-empty alpha coverage", () => {
  const tree = buildProceduralConiferTree({ height: 14, whorlCount: 10, seed: 8100 });
  const trunkSnap = tree.trunk.snapshot();
  const folSnap = tree.foliage.snapshot();

  assert.ok(trunkSnap.vertexCount > 100);
  assert.ok(folSnap.vertexCount > 300);
  assert.equal(trunkSnap.attributes.get("color").componentCount, 4);
  assert.equal(folSnap.attributes.get("color").componentCount, 4);

  for (const [label, snap] of [
    ["trunk", trunkSnap],
    ["foliage", folSnap]
  ]) {
    const col = snap.attributes.get("color").data;
    for (let i = 0; i < col.length; i++) {
      assert.ok(col[i] >= 0 && col[i] <= 1.0001, `${label} RGBA wind weight out of [0,1]: ${col[i]}`);
    }
  }

  const atlas = synthesizeConiferBoughAtlas(128, 7331);
  assert.equal(atlas.albedo.image.color_space, 1);
  assert.equal(atlas.normal.image.color_space, 0);
  assert.equal(atlas.orm.image.color_space, 0);

  let opaquePixels = 0;
  for (let i = 3; i < atlas.albedoBytes.length; i += 4) {
    if (atlas.albedoBytes[i] > 128) opaquePixels++;
  }
  const coverage = opaquePixels / (128 * 128);
  assert.ok(coverage > 0.25 && coverage < 0.92, `unexpected conifer atlas alpha coverage: ${coverage.toFixed(3)}`);
});

test("CPU reference procedural PBR baker and terrain biome generator are deterministic with pad/road clearance", () => {
  const recipe = {
    id: "test_steel",
    kind: "painted_steel",
    size: 32,
    tileMeters: [2, 2],
    bumpMeters: 0.015,
    seed: 99,
    wear: 0.5,
    tint: [0.4, 0.2, 0.1]
  };
  const setA = bakeProceduralMaterialSetCpu(recipe);
  const setB = bakeProceduralMaterialSetCpu(recipe);
  assert.deepEqual(setA.rawBytes.albedo, setB.rawBytes.albedo);
  assert.deepEqual(setA.rawBytes.normal, setB.rawBytes.normal);
  assert.deepEqual(setA.rawBytes.orm, setB.rawBytes.orm);
  assert.equal(setA.albedo.image.color_space, 1);
  assert.equal(setA.normal.image.color_space, 0);

  // Tangent normals must face outward (+Z > 0.5 -> byte > 127).
  for (let i = 2; i < setA.rawBytes.normal.length; i += 4) {
    assert.ok(setA.rawBytes.normal[i] > 127, `tangent normal Z inverted at byte ${i}`);
  }

  const mat = createStandardMaterialFromProceduralSet(setA);
  assert.equal(mat.base_color_uv_scale[0], 0.5);

  const terrainA = buildProceduralTerrainField({ worldSizeMeters: 160, gridRes: 65, seed: 2026 });
  const terrainB = buildProceduralTerrainField({ worldSizeMeters: 160, gridRes: 65, seed: 2026 });
  assert.deepEqual(terrainA.heights, terrainB.heights);
  assert.equal(terrainA.trees.length, terrainB.trees.length);
  assert.ok(terrainA.trees.length > 50, "expected populated procedural conifer forest");
  assert.ok(terrainA.rocks.length > 20, "expected populated stratified boulders");

  // Verify every tree strictly respects the graded outpost pad and service road exclusion.
  for (const t of terrainA.trees) {
    const padDist = Math.hypot(t.x, t.z);
    assert.ok(padDist >= 18.5, `tree spawned too close to outpost pad: dist=${padDist.toFixed(2)}`);
    assert.ok(terrainA.sampleRoadMask(t.x, t.z) <= 0.15, "tree spawned inside carved road");
  }
});

test("Scheme-B offline reverse-procedural analyzer deduplicates instances and classifies CAD vs nature vs hero", () => {
  // Construct an in-memory glTF containing:
  // - 2 identical axis-aligned metal crates (should deduplicate & classify as parametric-cad-candidate)
  // - 1 cylindrical fuel tank (parametric-cad-candidate recommending Lathe/Cylinder)
  // - 1 alpine rock mesh (natural-procedural-candidate recommending StratifiedRock)
  // - 1 sculpted hero character statue (hero-oegpack-fallback -> L3)
  const cratePart = createBeveledBoxPart(2, 1.5, 1.2, 0.03);
  const tankPart = createCylinderPart(0.8, 0.8, 3.0, 20, 0.02);
  const rockPart = createStratifiedRockPart({ radius: 1.8, subdivisions: 2, seed: 7 });
  const heroPart = createStratifiedRockPart({ radius: 0.9, subdivisions: 2, seed: 999 });

  const chunks = [];
  const bufferViews = [];
  const accessors = [];
  let offset = 0;

  const pushTyped = (arr, type, componentType) => {
    const bytes = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
    const pad = (4 - (bytes.byteLength % 4)) % 4;
    const viewIndex = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.byteLength });
    chunks.push(bytes);
    if (pad > 0) chunks.push(Buffer.alloc(pad));
    offset += bytes.byteLength + pad;
    const accIndex = accessors.length;
    const comps = type === "VEC3" ? 3 : type === "VEC2" ? 2 : 1;
    accessors.push({ bufferView: viewIndex, componentType, count: arr.length / comps, type });
    return accIndex;
  };

  const addMeshDef = (name, part, matIdx) => ({
    name,
    primitives: [
      {
        attributes: {
          POSITION: pushTyped(part.positions, "VEC3", 5126),
          NORMAL: pushTyped(part.normals, "VEC3", 5126)
        },
        indices: pushTyped(part.indices, "SCALAR", 5125),
        material: matIdx
      }
    ]
  });

  const gltf = {
    asset: { version: "2.0" },
    materials: [
      { name: "Painted_Steel_Hull", pbrMetallicRoughness: { metallicFactor: 0.6, roughnessFactor: 0.4 } },
      { name: "Alpine_Moss_Rock", pbrMetallicRoughness: { metallicFactor: 0.0, roughnessFactor: 0.85 } },
      { name: "Hero_Statue_Bronze", pbrMetallicRoughness: { metallicFactor: 0.8, roughnessFactor: 0.35 } }
    ],
    meshes: [
      addMeshDef("Cargo_Crate_A", cratePart, 0),
      addMeshDef("Cargo_Crate_B_Copy", cratePart, 0),
      addMeshDef("Fuel_Silo_Cyl", tankPart, 0),
      addMeshDef("Alpine_Boulder_01", rockPart, 1),
      addMeshDef("Hero_Character_Statue", heroPart, 2)
    ],
    nodes: [
      { name: "Crate_01", mesh: 0, translation: [0, 0, 0] },
      { name: "Crate_02", mesh: 0, translation: [4, 0, 0] },
      { name: "Crate_03", mesh: 1, translation: [8, 0, 0] },
      { name: "Silo_01", mesh: 2, translation: [12, 0, 0] },
      { name: "Boulder_01", mesh: 3, translation: [-10, 0, 6] },
      { name: "Hero_01", mesh: 4, translation: [0, 0, -5] }
    ],
    bufferViews,
    accessors
  };

  const bin = Buffer.concat(chunks);
  const recipe = analyzeGltfForHybridProcedural(gltf, [bin], bin.byteLength + 4096, "synthetic-frontier.glb");

  assert.equal(recipe.summary.totalMeshes, 5);
  assert.equal(recipe.summary.deduplicatedMeshes, 1, "identical crates must collapse into one prototype");
  assert.equal(recipe.summary.uniquePrototypes, 4);
  assert.equal(recipe.summary.l2ParametricCadPrototypes, 2);
  assert.equal(recipe.summary.l2NaturalProceduralPrototypes, 1);
  assert.equal(recipe.summary.l3HeroFallbackPrototypes, 1);
  assert.ok(recipe.summary.estimatedReductionRatio > 0.5, "expected >50% projected size reduction");

  const crateProto = recipe.prototypes.find((p) => p.name === "Cargo_Crate_A");
  assert.equal(crateProto.instanceCount, 3);
  assert.equal(crateProto.classification, "parametric-cad-candidate");
  assert.ok(crateProto.recommendedPrimitives.includes("createBeveledBoxPart"));
  assert.ok(crateProto.agentPrompt && crateProto.agentPrompt.includes("ProceduralGeometrySdk"));

  const heroProto = recipe.prototypes.find((p) => p.name === "Hero_Character_Statue");
  assert.equal(heroProto.classification, "hero-oegpack-fallback");
  assert.equal(heroProto.agentPrompt, null);
});

test("LocalVSM masked raster WGSL binds NativeMaterialInputs slots and excludes clip_distances from fragment input", () => {
  const dummyProgram = {
    inputCount: 1,
    inputs: [{ name: "uv0", domain: "surface" }],
    constants: [],
    outputs: { alpha: [0] },
    instanceInputs: false,
    source: "fn native_material_evaluate(base: u32, inputs: NativeMaterialInputs) -> array<f32, 1> { return array<f32, 1>(1.0); }"
  };
  const wgsl = vsmLocalMaskedRasterWgsl(dummyProgram, true, 16, 1, false, 1);
  assert.ok(wgsl.includes("inputs.center[0u]"), "expected NativeMaterialInputs slot array assignment");
  assert.ok(!wgsl.includes("inputs.uv0"), "must not reference nonexistent inputs.uv0 field");
  assert.ok(wgsl.includes("struct MaskedFragIn"), "expected separate fragment input struct");
  assert.ok(wgsl.includes("fn fs(in: MaskedFragIn)"), "fragment entry must take MaskedFragIn");
  const fragStruct = wgsl.slice(wgsl.indexOf("struct MaskedFragIn"), wgsl.indexOf("fn vs("));
  assert.ok(!fragStruct.includes("@builtin(clip_distances)"), "MaskedFragIn must not carry vertex-only clip_distances");
});

test("ReSTIR DI Mode B WGSL evaluates abi_ok branchlessly and exits uniformly before workgroupBarrier", () => {
  const initWgsl = opaqueDeferredRestirModeBInitialWgsl();
  const spatialWgsl = opaqueDeferredRestirModeBSpatialWgsl({
    localLights: true,
    localShadows: true,
    localContactShadows: false,
    ambientOcclusion: "directional",
    physicalSun: true,
    sunShadows: true
  });
  for (const [label, code] of [
    ["ModeBInitial", initWgsl],
    ["ModeBSpatial", spatialWgsl]
  ]) {
    assert.ok(code.includes("let abi_diff ="), `${label}: expected branchless bitwise abi_diff`);
    assert.ok(code.includes("let abi_ok = abi_diff == 0u;"), `${label}: expected abi_ok = abi_diff == 0u`);
    const abiExitIdx = code.indexOf("if (!abi_ok");
    const firstBarrierIdx = code.indexOf("workgroupBarrier()");
    assert.ok(abiExitIdx > 0 && firstBarrierIdx > 0, `${label}: expected both abi_ok check and workgroupBarrier`);
    assert.ok(abiExitIdx < firstBarrierIdx, `${label}: uniform !abi_ok early exit must precede workgroupBarrier()`);
  }
});
