import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { loadAssetRelease } from "../../.test-dist/loaders/loadAssetRelease.js";
import { geometryQueryCut } from "../../.test-dist/gpu/GeometryQueryCut.js";
import { decodeGeometryProductPageRecordV1 } from "../../.test-dist/assets/geometry-product/GeometryProductV1.js";
import { MESH_SDF_ASSET_FLAGS } from "../../.test-dist/assets/MeshSdfFormatV1.js";
import { giAssetDistanceMip } from "../../.test-dist/render/gi/GiAssetDistance.js";
import { evaluationImageKernels } from "./texture-fixture.mjs";

export async function runGiB1ProductBudgetGpu() {
  const release = await loadAssetRelease("/.local/assets/sponza/release.json");
  const scene = new Scene();
  const renderer = new Renderer({
    globalIllumination: { enabled: false },
    imageTextureKernels: await evaluationImageKernels(),
  });
  let attachment;
  try {
    attachment = await release.attach(scene);
    await renderer.initialize();
    renderer.resize(64, 64);
    await renderer.prepare(scene);
    const products = renderer._publications.get(scene).products;
    assert.ok(products.length > 0);
    const evidence = {
      products: products.length, assets: 0, triangles: 0, clusters: 0,
      exactPages: 0, exactBytes: 0, missingExactBytes: 0,
      exactMetadataLowerBound: 0, sdfBytes: [0, 0, 0], sdfEligible: [0, 0, 0],
      maskOrBlendAssets: 0, assetsWithoutSdf: 0, maxTrianglesInAsset: 0,
    };
    for (const product of products) {
      const descriptor = product.descriptor;
      const cut = geometryQueryCut(descriptor, undefined, "exact");
      const assets = descriptor.assetRecords.byteLength / 128;
      evidence.assets += assets;
      evidence.triangles += cut.primitiveCount;
      evidence.clusters += cut.clusters.length;
      evidence.exactMetadataLowerBound += 36 + cut.clusters.length * 116 + cut.primitiveCount * 4;
      evidence.exactPages += cut.pages.length;
      for (const page of cut.pages) {
        const bytes = decodeGeometryProductPageRecordV1(descriptor, page).decodedBytes;
        evidence.exactBytes += bytes;
        if (!product.pageLocation(page) || !product.queryPageReady(page)) evidence.missingExactBytes += bytes;
      }
      const sdf = await product.openMeshSdf();
      if (sdf === null) evidence.assetsWithoutSdf += assets;
      for (let asset = 0; asset < assets; asset++) {
        const demand = Array.from({ length: assets }, (_, index) => ({ active: index === asset, domain: null, maximumError: 0 }));
        const local = geometryQueryCut(descriptor, demand, "exact");
        evidence.maxTrianglesInAsset = Math.max(evidence.maxTrianglesInAsset, local.primitiveCount);
        if (sdf === null) continue;
        const record = sdf.section.assets[asset];
        if ((record.flags & (MESH_SDF_ASSET_FLAGS.maskExcluded | MESH_SDF_ASSET_FLAGS.maskCoverage |
          MESH_SDF_ASSET_FLAGS.blendExcluded)) !== 0) evidence.maskOrBlendAssets++;
        for (let mip = 0; mip < 3; mip++) {
          const candidate = giAssetDistanceMip(sdf, asset, mip, 96 * 1024 * 1024);
          if (candidate === null) continue;
          evidence.sdfEligible[mip]++;
          evidence.sdfBytes[mip] += candidate.pageBytes + candidate.index.byteLength;
        }
      }
    }
    assert.ok(evidence.triangles > 100_000 && evidence.maskOrBlendAssets > 0);
    return evidence;
  } finally {
    attachment?.detach();
    await renderer.releaseScene(scene);
    await release.close();
    renderer.destroy();
  }
}
