import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

globalThis.crypto ??= webcrypto;

import {
  readImageTextureDirectory,
  validateImageTextureDirectory,
  writeImageTextureDirectory
} from "../../.test-dist/assets/ImageTextureProduct.js";
import { cookedAssetPreparation } from "../../.test-dist/assets/codec/CookedAssetPreparation.js";
import { geometryControlIndex } from "../../.test-dist/assets/geometry-product/GeometryControlIndex.js";
import { validateGeometryProductDescriptorV1 } from "../../.test-dist/assets/geometry-product/GeometryProductV1.js";
import {
  decodeGeometryQueryPage,
  validateGeometryQueryIndex,
  verifyGeometryQueryIndexContent,
  verifyGeometryQueryPage
} from "../../.test-dist/assets/geometry-product/GeometryQueryProduct.js";
import { prepareResidentClusterPage } from "../../.test-dist/assets/geometry-product/ResidentClusterPage.js";
import { parseOprcContainer } from "../../.test-dist/assets/oprc/OprcContainer.js";
import { buildOprcDirectVgProduct } from "../../.test-dist/assets/oprc/OprcDirectVgProducer.js";
import {
  OPRT_FLAG_HAS_ALPHA,
  OPRT_FLAG_HAS_SDF,
  OPRT_SDF_TOTAL_WORDS,
  packOprcTilePayload,
  sha256HexSync,
  unpackOprcTilePayload
} from "../../.test-dist/assets/oprc/OprcProceduralBc.js";
import { loadOprcScene } from "../../.test-dist/loaders/loadOprcScene.js";
import { compileCanonicalMaterial } from "../../.test-dist/material/CanonicalMaterial.js";
import { fusedOprcProceduralBcWgsl } from "../../.test-dist/shaders/gpu_bc_encoder/index.js";
import { CookedDedicatedWorker } from "../helpers/cooked-dedicated-worker.mjs";

globalThis.Worker ??= CookedDedicatedWorker;
after(() => cookedAssetPreparation().dispose());

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");

function resolveBistroOprcPath() {
  const candidates = [
    process.env.OPRC_BISTRO_PAK,
    resolve(REPO_ROOT, ".local/models/bistro_full_scene_10m_master.oprc.pak"),
    resolve(REPO_ROOT, "examples/assets/local-bistro/bistro_full_scene_10m_master.oprc.pak"),
    resolve(REPO_ROOT, "assets/local-bistro/bistro_full_scene_10m_master.oprc.pak")
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

test("OPRT v1 tile payload round-trips, SHA-256 matches WebCrypto, and OEIM oprc-procedural-bc directory validates", async () => {
  const baseGridWords = new Uint32Array(19 * 19 * 2);
  for (let i = 0; i < baseGridWords.length; i += 2) {
    baseGridWords[i] = 0xff806040;
    baseGridWords[i + 1] = 0x00908080;
  }
  const splatWords = new Uint32Array([0x40004000, 0x3c000000, 0x38003c00]);
  const sdfWords = new Uint32Array(OPRT_SDF_TOTAL_WORDS);
  sdfWords[68] = 1;
  sdfWords[68 + 41] = 0x23;

  const packed = packOprcTilePayload({
    flags: OPRT_FLAG_HAS_ALPHA | OPRT_FLAG_HAS_SDF,
    width: 144,
    height: 144,
    gridW: 19,
    gridH: 19,
    splatCount: 1,
    tileOriginX: -8,
    tileOriginY: -8,
    mipLevel: 0,
    materialSeed: 0x123456,
    gritDiffuse: 0.02,
    gritNormal: 0.015,
    woodAmp: 0,
    normalGain: 1.25,
    baseGridWords,
    splatWords,
    sdfWords
  });

  const syncHash = sha256HexSync(packed);
  const subtleDigest = new Uint8Array(await crypto.subtle.digest("SHA-256", packed));
  const subtleHash = Array.from(subtleDigest, (b) => b.toString(16).padStart(2, "0")).join("");
  assert.equal(syncHash, subtleHash);

  const unpacked = unpackOprcTilePayload(packed);
  assert.equal(unpacked.width, 144);
  assert.equal(unpacked.height, 144);
  assert.equal(unpacked.splatCount, 1);
  assert.equal(unpacked.tileOriginX, -8);
  assert.equal(unpacked.materialSeed, 0x123456);
  assert.deepEqual(unpacked.baseGridWords, baseGridWords);
  assert.deepEqual(unpacked.splatWords, splatWords);
  assert.deepEqual(unpacked.sdfWords, sdfWords);

  const dir = {
    schemaVersion: 6,
    sourceRevision: syncHash,
    recipe: syncHash,
    width: 64,
    height: 64,
    mipCount: 7,
    quality: "high",
    logicalSemantic: "color-rgba",
    planes: [
      {
        semantic: "color-rgba",
        mode: "virtual",
        mips: "provided",
        target: "bc7-rgba",
        addressU: "repeat",
        addressV: "repeat",
        alphaScales: [],
        constants: [null, null, null, null]
      }
    ],
    items: [
      {
        id: 0,
        plane: 0,
        mip: 0,
        x: 0,
        y: 0,
        width: 144,
        height: 144,
        kind: "oprc-procedural-bc",
        codec: "raw",
        bytes: packed.byteLength,
        decodedBytes: packed.byteLength,
        sha256: syncHash
      }
    ]
  };
  validateImageTextureDirectory(dir);
  const oeimBytes = writeImageTextureDirectory(dir);
  const roundTripped = readImageTextureDirectory(oeimBytes);
  assert.equal(roundTripped.items[0]?.kind, "oprc-procedural-bc");
  assert.equal(roundTripped.items[0]?.bytes, packed.byteLength);

  const wgsl = fusedOprcProceduralBcWgsl();
  assert.ok(wgsl.includes("fn FusedOprcProceduralBc7Bc5CS"));
  assert.ok(wgsl.includes("oprc_encode_bc7_mode6_rgba"));
  assert.ok(wgsl.includes("oprc_encode_bc4_unorm"));
});

test("Full 8.48 MiB Bistro OEG10MPK (.oprc.pak) unpacks Direct-VG V5 + oprc-procedural-bc material triples cleanly", async (t) => {
  const pakPath = resolveBistroOprcPath();
  if (!pakPath) {
    t.skip("Bistro .oprc.pak fixture not present in local environment");
    return;
  }

  const pakBytes = new Uint8Array(await readFile(pakPath));
  assert.equal(pakBytes.byteLength, 8890049);

  const container = parseOprcContainer(pakBytes);
  assert.equal(container.tilingPackets.size, 47);
  assert.equal(container.propPackets.size, 98);
  assert.equal(container.geomChunks.size, 9);

  const vg = await buildOprcDirectVgProduct(container, pakBytes);
  assert.equal(vg.stats.meshCount, 551);
  assert.equal(vg.stats.submeshCount, 15412);
  assert.equal(vg.stats.sourceTriangleCount, 1753630);
  assert.equal(vg.instances.length, 2909);
  assert.equal(vg.lights.length, 97);
  assert.equal(vg.cameras.length, 1);

  const report = validateGeometryProductDescriptorV1(vg.descriptor);
  assert.equal(report.valid, true, JSON.stringify(report.issues));

  const ctrl = geometryControlIndex(vg.descriptor);
  assert.equal(ctrl.clusterCount, vg.stats.meshletCount);
  // Single-LOD root groups must carry positive finite parentError (FLT_MAX) in OGC5 offset +28 so
  // view_geometry_selection does not cull OPAQUE/MASK groups (which have force_finest === false).
  for (let gi = 0; gi < ctrl.groupCount; gi++) {
    const err = ctrl.view.getFloat32(ctrl.groups + gi * 80 + 28, true);
    assert.ok(Number.isFinite(err) && err >= 1e6, `Group ${gi} OGC5 parentError must be >= 1e6, got ${err}`);
  }

  const qIdx = validateGeometryQueryIndex(vg.descriptor);
  await verifyGeometryQueryIndexContent(qIdx);

  const iter = vg.provider.revisions()[Symbol.asyncIterator]();
  const rev = (await iter.next()).value;
  assert.ok(rev);
  const samplePages = [0, Math.floor(vg.stats.pageCount / 2), vg.stats.pageCount - 1];
  for (const pid of samplePages) {
    const page = await rev.readPage(pid);
    await verifyGeometryQueryPage(vg.descriptor, pid, page.queryBytes);
    const decodedQuery = decodeGeometryQueryPage(vg.descriptor, pid, page.queryBytes);
    assert.ok(decodedQuery.clusterCount >= 1);
    const resident = await prepareResidentClusterPage(vg.descriptor, pid, page.bytes);
    assert.ok(resident.rasterRows.byteLength > 0);
    assert.ok(resident.repackedBytes.byteLength > 0);
  }
  rev.release();

  const loaded = await loadOprcScene(pakBytes);
  try {
    assert.equal(loaded.materials.length, 254);
    assert.equal(loaded.stats.containerMaterialPackets, 145);
    assert.equal(loaded.stats.matchedTexturedSlots, 239);
    assert.ok(loaded.stats.uniqueMaterialSets >= 141);
    assert.ok(loaded.framing.radius > 20 && loaded.framing.radius < 250);
    console.log("OPRC Full Bistro CPU Prepare Stats:", JSON.stringify(loaded.stats));

    const texturedMat = loaded.materials.find((m) => m.texture_albedo?.image_source !== undefined);
    assert.ok(texturedMat);
    const albSrc = texturedMat.texture_albedo.image_source;
    const tailPlan = albSrc.pages.tail(0);
    const leases = await albSrc.readPage(tailPlan.levels[0].page);
    assert.equal(leases.length, 1);
    assert.equal(leases[0].item.kind, "oprc-procedural-bc");
    const tailOprt = unpackOprcTilePayload(new Uint8Array(leases[0].result.bytes));
    assert.equal(tailOprt.gridW, 36);
    leases[0].close();

    const maskMat = loaded.materials.find(
      (m) =>
        m.texture_albedo?.image_source?.directory.planes.some((p) => p.semantic === "exact-r") ===
        true
    );
    assert.ok(maskMat, "Expected at least one MASK foliage material with exact-r coverage plane");

    // Every published material must pass CanonicalMaterial validation (including MASK coverageProfile alphaFactor === 1)
    for (const mat of loaded.materials) {
      compileCanonicalMaterial(mat);
    }

    // M3 off-screen CWBVH-8 GI surfaceSummary conservation: dielectric walls/streets/foliage must not emit metallic_factor === 1
    const texturedMats = loaded.materials.filter((m) => m.texture_albedo?.image_source !== undefined);
    const dielectricCount = texturedMats.filter((m) => m.metallic_factor === 0).length;
    const nonBlackHoleGiCount = texturedMats.filter((m) => m.metallic_factor < 0.85).length;
    const calibratedDiffuseCount = texturedMats.filter(
      (m) => m.diffuse_color.r < 0.99 || m.diffuse_color.g < 0.99 || m.diffuse_color.b < 0.99
    ).length;
    console.log("M3 GI Material Factor Summary:", JSON.stringify({ dielectricCount, nonBlackHoleGiCount, calibratedDiffuseCount, totalTextured: texturedMats.length }));
    assert.ok(
      dielectricCount >= 150,
      `Expected >= 150 pure dielectric Bistro slots for M3 GI bounce, got ${dielectricCount}`
    );
    assert.ok(
      nonBlackHoleGiCount >= 160,
      `Expected >= 160 non-full-metal Bistro slots for M3 GI bounce, got ${nonBlackHoleGiCount}`
    );
    assert.ok(
      calibratedDiffuseCount >= 150,
      `Expected >= 150 physical diffuse_color-calibrated Bistro slots for M3 GI, got ${calibratedDiffuseCount}`
    );

    // Specular-Glossiness -> Metallic-Roughness & BC5 missing-gloss regression checks
    const byName = (sub) => loaded.materials.find((m) => m.name.includes(sub));
    const cobble = byName("Cobblestone_Small_01");
    const curbs = byName("Paris_Curbstones_01");
    const plaster = byName("000000b_Plaster");
    const leafB = byName("00000a6_leaf_b");
    const chrome = byName("0000110_chrome");
    const forgeMetal = byName("000005c_Forge_Metal");
    const brushedMetal = byName("00001ad_Brushed_Metal");
    assert.ok(cobble && cobble.roughness_factor >= 0.75 && cobble.metallic_factor === 0);
    assert.ok(curbs && curbs.roughness_factor >= 0.75 && curbs.metallic_factor === 0);
    assert.ok(plaster && plaster.roughness_factor >= 0.4 && plaster.metallic_factor === 0);
    assert.ok(leafB && leafB.roughness_factor >= 0.4 && leafB.metallic_factor === 0);
    for (const metalMat of [chrome, forgeMetal, brushedMetal]) {
      assert.ok(metalMat, "Expected black-base metal slot");
      assert.ok(metalMat.metallic_factor >= 0.9, `${metalMat.name} must stay metallic`);
      const peak = Math.max(metalMat.diffuse_color.r, metalMat.diffuse_color.g, metalMat.diffuse_color.b);
      assert.ok(peak >= 0.25, `${metalMat.name} must preserve F0 reflectance instead of black (${peak})`);
    }

    // Spatial texture_emissive (zero-decode 128x128 bc7-rgb) must be bound on glowing CHF_EMI fixtures/signs
    const spatialEmissiveMats = loaded.materials.filter((m) => m.texture_emissive?.image_source !== undefined);
    assert.ok(
      spatialEmissiveMats.length >= 8,
      `Expected >= 8 spatially masked texture_emissive materials, got ${spatialEmissiveMats.length}`
    );
    const lantern = byName("Paris_Lantern_01");
    assert.ok(lantern?.texture_emissive?.image_source, "Paris_Lantern_01 must bind spatial texture_emissive");
    const emiDir = lantern.texture_emissive.image_source.directory;
    assert.equal(emiDir.schemaVersion, 6);
    assert.equal(emiDir.width, 128);
    assert.equal(emiDir.height, 128);
    assert.equal(emiDir.mipCount, 8);
    assert.equal(emiDir.planes[0]?.target, "bc7-rgb");
  } finally {
    loaded.dispose();
  }
});
