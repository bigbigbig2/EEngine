import {
  createDefaultWebGeometryCookerModule,
  encodeWebCanonicalGeometryV1,
  encodeWebGeometryCookRecipeV1,
  WEB_GEOMETRY_ATTRIBUTE_POSITION,
  WEB_GEOMETRY_ATTRIBUTE_UV0,
  WEB_GEOMETRY_MESHLET_CASTS_SHADOW,
  WEB_GEOMETRY_MESHLET_MASK,
  WEB_GEOMETRY_MESHLET_OPAQUE,
  WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS,
} from "../../../.test-dist/assets/web-cook/wasm/WebGeometryCookerAbi.js";
import { cookWasmGeometryProductRevisionV1 } from "../../../.test-dist/assets/geometry-product/WasmGeometryProductV1.js";
import {
  meshSdfBrickBytesV1,
  meshSdfSourceFromPagesV1,
} from "../../../.test-dist/assets/geometry-product/GeometryMeshSdfSourceV1.js";
import {
  MESH_SDF_ASSET_FLAGS,
  MESH_SDF_BAND_BRIXELS_V1,
  MESH_SDF_BRICK_BRIXELS_V1,
  MESH_SDF_BRICK_SPAN_V1,
  MESH_SDF_BRICKS_PER_PAGE_V1,
} from "../../../.test-dist/assets/MeshSdfFormatV1.js";
import { GI_B0_MASK_SPLIT, giB0PanelCorners } from "./gi-b0.mjs";
import { giB0SparseBuffers } from "./gi-b0-sparse-trace.mjs";
import { encodeEcov } from "../../../.test-dist/material/AlphaCoverage.js";

const localPanel = {
  axis: 0,
  plane: 0,
  span: [
    [-0.5, 0.5],
    [-0.5, 0.5],
  ],
  sign: -1,
};
const instances = [
  { id: 81, asset: 0, translation: [2.25, 1.5, 1.5], scale: [0.5, 1, 1] },
  { id: 82, asset: 0, translation: [3.125, 2, 2], scale: [1, 3, 3] },
  { id: 83, asset: 1, translation: [4.25, 1.5, 1.5], scale: [1, 1, 1] },
];

function domain(materialId, flags) {
  const corners = giB0PanelCorners(localPanel);
  const vertices = new Float32Array(corners.length * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS);
  for (const [index, corner] of corners.entries()) {
    const offset = index * WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS;
    vertices.set(corner, offset);
    vertices.set([corner[1] + 0.5, corner[2] + 0.5], offset + 10);
  }
  return {
    materialId,
    vertices,
    indices: new Uint32Array([0, 2, 1, 0, 3, 2]),
    generateNormals: true,
    meshletFlags: flags | WEB_GEOMETRY_MESHLET_CASTS_SHADOW,
    attributeMask: WEB_GEOMETRY_ATTRIBUTE_POSITION | WEB_GEOMETRY_ATTRIBUTE_UV0,
  };
}

export async function giB0CookedBuffers({ maskCoverage = false } = {}) {
  const module = await createDefaultWebGeometryCookerModule();
  const revision = await cookWasmGeometryProductRevisionV1(
    module,
    encodeWebCanonicalGeometryV1([
      domain(0, WEB_GEOMETRY_MESHLET_OPAQUE),
      domain(1, WEB_GEOMETRY_MESHLET_MASK),
    ]),
    encodeWebGeometryCookRecipeV1(),
    {
      producerId: "gi-b0-oracle",
      producerVersion: "1",
      revision: 0,
      sourceIdentityKind: "content-sha256",
      sourceIdentityHash: new Uint8Array(32),
      maxDecodedProductBytes: 4 * 262144,
    },
  );
  let source;
  try {
    const ecov = maskCoverage
      ? encodeEcov({
          width: 2,
          height: 2,
          uvSet: 0,
          wrapU: 1,
          wrapV: 1,
          cutoff: GI_B0_MASK_SPLIT,
          affine: [1, 0, 0, 1, 0, 0],
          texels: Uint8Array.of(255, 0, 255, 0),
        })
      : null;
    const sdf = await revision.buildMeshSdf({ maxInstanceScales: [3, 1], maskCoverages: [null, ecov] });
    source = meshSdfSourceFromPagesV1(
      sdf.sectionBytes.slice(),
      2,
      sdf.pages.map((page) => page.slice(0)),
    );
  } finally {
    revision.release();
  }
  const { section } = source;
  const flag = maskCoverage ? MESH_SDF_ASSET_FLAGS.maskCoverage : MESH_SDF_ASSET_FLAGS.maskExcluded;
  if (
    !section.assets[0].brickCount[0] ||
    !(section.assets[1].flags & flag) ||
    (maskCoverage && !section.assets[1].brickCount[0])
  ) {
    throw new Error("GI B0 expected explicit MASK coverage or exclusion from the cooker");
  }
  const pages = new Map();
  const decoded = [];
  for (const asset of section.assets) {
    const bricks = new Map();
    for (let index = asset.firstBrick[0]; index < asset.firstBrick[0] + asset.brickCount[0]; index++) {
      const pageIndex = Math.floor(index / MESH_SDF_BRICKS_PER_PAGE_V1);
      if (!pages.has(pageIndex)) {
        pages.set(pageIndex, await source.readPage(pageIndex));
      }
      const key = section.brickCoords.subarray(index * 3, index * 3 + 3).join(",");
      bricks.set(key, meshSdfBrickBytesV1(pages.get(pageIndex), index));
    }
    decoded.push(bricks);
  }
  const panels = instances.map((instance) => ({
    ...localPanel,
    ...instance,
    plane: instance.translation[0],
    span: localPanel.span.map((range, axis) =>
      range.map((value) => value * instance.scale[axis + 1] + instance.translation[axis + 1]),
    ),
    maskExcluded: (section.assets[instance.asset].flags & MESH_SDF_ASSET_FLAGS.maskExcluded) !== 0,
    cutout: instance.asset === 1 && maskCoverage,
  }));
  let cookedSampleLookups = 0;
  const stride = MESH_SDF_BRICK_BRIXELS_V1;
  const span = MESH_SDF_BRICK_SPAN_V1;
  const unpack = (panel, world) => {
    const asset = section.assets[panel.asset];
    const spacing = asset.brixelSize;
    const local = world.map((value, axis) => (value - panel.translation[axis]) / panel.scale[axis]);
    const sample = local.map((value, axis) => Math.round((value - asset.origin[axis]) / spacing));
    const brick = sample.map((value, axis) =>
      Math.min(Math.floor(value / span), asset.gridBricks[0][axis] - 1),
    );
    if (
      brick.some((value) => value < 0) ||
      sample.some((value, axis) => value > asset.gridBricks[0][axis] * span)
    ) {
      return 0;
    }
    const values = decoded[panel.asset].get(brick.join(","));
    if (!values) {
      return 0;
    }
    cookedSampleLookups++;
    const inBrick = sample.map((value, axis) => value - brick[axis] * span);
    const texel = values[(inBrick[2] * stride + inBrick[1]) * stride + inBrick[0]];
    const offset = local.map((value, axis) => value - (asset.origin[axis] + sample[axis] * spacing));
    const lower = Math.max(
      0,
      (texel * spacing * MESH_SDF_BAND_BRIXELS_V1) / 255 - Math.hypot(...offset) - 1e-7,
    );
    return lower * Math.min(...panel.scale);
  };
  const geometry = giB0SparseBuffers(panels, unpack);
  if (!cookedSampleLookups || !pages.size) {
    throw new Error("GI B0 could not read any real cooked distance samples");
  }
  return {
    geometry,
    panels,
    evidence: {
      pages: pages.size,
      sourceBricks: decoded.reduce((sum, bricks) => sum + bricks.size, 0),
      cookedSampleLookups,
      decodedPageBytes: [...pages.values()].reduce((sum, page) => sum + page.byteLength, 0),
      assetPlacements: instances.length,
      maskExcluded: !maskCoverage,
    },
  };
}
