#!/usr/bin/env node
/**
 * EEngine Scheme-B Offline Tool: Reverse-Procedural Scene Analyzer & Hybrid Recipe Planner
 *
 * Inspects any `.glb` or `.gltf` scene and executes Steps 1-2 of the Hybrid Asset Pipeline:
 * 1. Deduplicates repeated/similar meshes into instanced prototypes (`InstanceSet`).
 * 2. Extracts geometric priors (metric dimensions, cardinal-axis alignment, lathe/radial
 *    symmetry, surface-area/volume fill, triangle density, texture byte footprint).
 * 3. Classifies every unique prototype into:
 *    - `parametric-cad-candidate`  (hard-surface CAD Builder via ProceduralGeometrySdk)
 *    - `natural-procedural-candidate` (stratified rock / conifer tree procedural generator)
 *    - `hero-oegpack-fallback`     (irreducible sculpted hero -> L3 OegPackV7 + AVIF/BC7)
 * 4. Maps material hints to L1 WebGPU Compute `ProceduralMaterialBaker` archetypes and emits
 *    a compact `scene-hybrid-recipe.json` + Coding-Agent reconstruction specifications.
 *
 * Usage:
 *   node tools/reverse-procedural/analyze-scene.mjs <path-to-scene.glb|gltf> [--out recipe.json]
 */

import { readFileSync, writeFileSync, statSync } from "node:fs";
import { dirname, resolve, basename, extname } from "node:path";

const COMPONENT_BYTES = {
  5120: 1, // BYTE
  5121: 1, // UNSIGNED_BYTE
  5122: 2, // SHORT
  5123: 2, // UNSIGNED_SHORT
  5125: 4, // UNSIGNED_INT
  5126: 4 // FLOAT
};

const TYPE_COMPONENTS = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16
};

export function loadGltfDocument(filePath) {
  const absPath = resolve(filePath);
  const raw = readFileSync(absPath);
  const ext = extname(absPath).toLowerCase();

  if (ext === ".glb") {
    if (raw.byteLength < 20 || raw.readUInt32LE(0) !== 0x46546c67) {
      throw new Error(`Invalid GLB magic header in ${absPath}`);
    }
    const jsonChunkLen = raw.readUInt32LE(12);
    const jsonChunkType = raw.readUInt32LE(16);
    if (jsonChunkType !== 0x4e4f534a) {
      throw new Error(`Missing JSON chunk in GLB ${absPath}`);
    }
    const jsonText = raw.subarray(20, 20 + jsonChunkLen).toString("utf8");
    const gltf = JSON.parse(jsonText);
    const binOffset = 20 + jsonChunkLen;
    let binBuffer = null;
    if (binOffset + 8 <= raw.byteLength) {
      const binLen = raw.readUInt32LE(binOffset);
      const binType = raw.readUInt32LE(binOffset + 4);
      if (binType === 0x004e4942) {
        binBuffer = raw.subarray(binOffset + 8, binOffset + 8 + binLen);
      }
    }
    return { gltf, buffers: binBuffer ? [binBuffer] : [], totalFileBytes: raw.byteLength, baseDir: dirname(absPath) };
  }

  const gltf = JSON.parse(raw.toString("utf8"));
  const baseDir = dirname(absPath);
  let totalFileBytes = raw.byteLength;
  const buffers = (gltf.buffers ?? []).map((buf) => {
    if (!buf.uri) {
      return Buffer.alloc(0);
    }
    if (buf.uri.startsWith("data:")) {
      const comma = buf.uri.indexOf(",");
      return Buffer.from(buf.uri.slice(comma + 1), "base64");
    }
    const binPath = resolve(baseDir, decodeURIComponent(buf.uri));
    const data = readFileSync(binPath);
    totalFileBytes += data.byteLength;
    return data;
  });
  return { gltf, buffers, totalFileBytes, baseDir };
}

function readAccessorFloat32(gltf, buffers, accessorIndex) {
  const acc = gltf.accessors?.[accessorIndex];
  if (!acc || acc.bufferView === undefined) {
    return null;
  }
  const view = gltf.bufferViews[acc.bufferView];
  const buf = buffers[view.buffer ?? 0];
  if (!buf) {
    return null;
  }
  const comps = TYPE_COMPONENTS[acc.type] ?? 1;
  const elemBytes = COMPONENT_BYTES[acc.componentType] ?? 4;
  const stride = view.byteStride ?? comps * elemBytes;
  const baseOffset = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const out = new Float32Array(acc.count * comps);

  for (let i = 0; i < acc.count; i++) {
    const rowOff = baseOffset + i * stride;
    for (let c = 0; c < comps; c++) {
      const off = rowOff + c * elemBytes;
      let v = 0;
      if (acc.componentType === 5126) {
        v = buf.readFloatLE(off);
      } else if (acc.componentType === 5123) {
        v = buf.readUInt16LE(off);
      } else if (acc.componentType === 5122) {
        v = buf.readInt16LE(off);
      } else if (acc.componentType === 5121) {
        v = buf.readUInt8(off);
      } else if (acc.componentType === 5120) {
        v = buf.readInt8(off);
      } else if (acc.componentType === 5125) {
        v = buf.readUInt32LE(off);
      }
      out[i * comps + c] = v;
    }
  }
  return { data: out, count: acc.count, components: comps };
}

function suggestProceduralMaterial(matName, materialDef) {
  const lower = (matName || "").toLowerCase();
  const metal = materialDef?.pbrMetallicRoughness?.metallicFactor ?? 0;
  const rough = materialDef?.pbrMetallicRoughness?.roughnessFactor ?? 0.7;

  if (/bark|trunk|wood|log|timber/.test(lower)) return "conifer_bark";
  if (/rock|stone|cliff|boulder|basalt|granite/.test(lower)) return "alpine_basalt";
  if (/moss|forest|humus|leaf|needle|dirt|mud/.test(lower)) return "forest_floor";
  if (/grass|meadow|turf|lawn/.test(lower)) return "meadow_turf";
  if (/gravel|sand|road|trail|path/.test(lower)) return "gravel_trail";
  if (/asphalt|tarmac|apron|pavement/.test(lower)) return "asphalt_apron";
  if (/concrete|cement|wall|plaster|brick|floor/.test(lower)) return "weathered_concrete";
  if (/corrugat|container|shed|roof|rib/.test(lower)) return "corrugated_steel";
  if (/paint|rust|barrel|crate|tank|hazard|hull/.test(lower)) return "painted_steel";
  if (/metal|steel|iron|alloy|chrome|alumin|titanium|tech|scifi|panel/.test(lower) || metal >= 0.55) {
    return rough < 0.45 ? "anodized_alloy" : "painted_steel";
  }
  return "weathered_concrete";
}

function analyzeMeshGeometry(gltf, buffers, meshIndex) {
  const mesh = gltf.meshes[meshIndex];
  const name = mesh.name || `mesh_${meshIndex}`;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let totalVertices = 0;
  let totalTriangles = 0;
  let rawGeometryBytes = 0;

  let cardinalNormals = 0;
  let bevelNormals = 0;
  let normalSamples = 0;
  const materialNames = new Set();
  const materialRecommendations = new Set();

  const sampledPositions = [];

  for (const prim of mesh.primitives ?? []) {
    const posAccIdx = prim.attributes?.POSITION;
    if (posAccIdx === undefined) continue;
    const pos = readAccessorFloat32(gltf, buffers, posAccIdx);
    if (!pos) continue;

    totalVertices += pos.count;
    rawGeometryBytes += pos.count * 12;
    if (prim.attributes.NORMAL !== undefined) rawGeometryBytes += pos.count * 12;
    if (prim.attributes.TEXCOORD_0 !== undefined) rawGeometryBytes += pos.count * 8;

    const idxAcc = prim.indices !== undefined ? gltf.accessors?.[prim.indices] : null;
    if (idxAcc) {
      totalTriangles += Math.floor(idxAcc.count / 3);
      rawGeometryBytes += idxAcc.count * (COMPONENT_BYTES[idxAcc.componentType] ?? 4);
    } else {
      totalTriangles += Math.floor(pos.count / 3);
    }

    const stride = Math.max(1, Math.floor(pos.count / 256));
    for (let i = 0; i < pos.count; i++) {
      const x = pos.data[i * 3];
      const y = pos.data[i * 3 + 1];
      const z = pos.data[i * 3 + 2];
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
      if (i % stride === 0) {
        sampledPositions.push([x, y, z]);
      }
    }

    if (prim.attributes.NORMAL !== undefined) {
      const nrm = readAccessorFloat32(gltf, buffers, prim.attributes.NORMAL);
      if (nrm) {
        for (let i = 0; i < nrm.count; i += stride) {
          const ax = Math.abs(nrm.data[i * 3]);
          const ay = Math.abs(nrm.data[i * 3 + 1]);
          const az = Math.abs(nrm.data[i * 3 + 2]);
          const maxA = Math.max(ax, ay, az);
          if (maxA >= 0.96) {
            cardinalNormals++;
          } else if (maxA >= 0.65 && maxA < 0.96) {
            bevelNormals++;
          }
          normalSamples++;
        }
      }
    }

    if (prim.material !== undefined && gltf.materials?.[prim.material]) {
      const mat = gltf.materials[prim.material];
      const matName = mat.name || `material_${prim.material}`;
      materialNames.add(matName);
      materialRecommendations.add(suggestProceduralMaterial(matName, mat));
    }
  }

  const sizeX = Number.isFinite(minX) ? Math.max(0.001, maxX - minX) : 0;
  const sizeY = Number.isFinite(minY) ? Math.max(0.001, maxY - minY) : 0;
  const sizeZ = Number.isFinite(minZ) ? Math.max(0.001, maxZ - minZ) : 0;
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;

  // Radial/cylindrical coherence score around Y axis (detects tanks, barrels, pillars, dishes).
  let radialScore = 0;
  if (sampledPositions.length >= 16) {
    const radii = sampledPositions.map(([x, , z]) => Math.hypot(x - cx, z - cz));
    const meanR = radii.reduce((s, r) => s + r, 0) / radii.length;
    const variance = radii.reduce((s, r) => s + (r - meanR) * (r - meanR), 0) / radii.length;
    const cv = meanR > 1e-4 ? Math.sqrt(variance) / meanR : 1;
    const xzRatio = Math.min(sizeX, sizeZ) / Math.max(sizeX, sizeZ);
    radialScore = xzRatio > 0.85 ? Math.max(0, Math.min(1, 1 - cv * 1.4)) : 0;
  }

  // Bilateral symmetry estimate along X and Z.
  let symMatches = 0;
  const tol = Math.max(sizeX, sizeY, sizeZ) * 0.08;
  const checkCount = Math.min(sampledPositions.length, 96);
  for (let i = 0; i < checkCount; i++) {
    const [px, py, pz] = sampledPositions[i];
    const mx = 2 * cx - px;
    let found = false;
    for (let j = 0; j < sampledPositions.length; j++) {
      const [qx, qy, qz] = sampledPositions[j];
      if (Math.abs(qx - mx) <= tol && Math.abs(qy - py) <= tol && Math.abs(qz - pz) <= tol) {
        found = true;
        break;
      }
    }
    if (found) symMatches++;
  }
  const symmetryScore = checkCount > 0 ? symMatches / checkCount : 0;

  const cardinalScore = normalSamples > 0 ? cardinalNormals / normalSamples : 0;
  const bevelScore = normalSamples > 0 ? bevelNormals / normalSamples : 0;
  const dimsSorted = [sizeX, sizeY, sizeZ].sort((a, b) => b - a);
  const aspectSignature = `${Math.round((dimsSorted[1] / dimsSorted[0]) * 10)}:${Math.round((dimsSorted[2] / dimsSorted[0]) * 10)}`;

  // Three-way Hybrid Pipeline Classification (L2 Procedural CAD / L2 Natural / L3 Hero OegPackV7).
  const lowerName = name.toLowerCase();
  const looksNaturalRock = /rock|boulder|cliff|stone/.test(lowerName);
  const looksNaturalTree = /tree|pine|fir|spruce|conifer|trunk|foliage/.test(lowerName);
  const looksHeroOrganic = /character|face|head|statue|sculpt|creature|animal|hand|cloth/.test(lowerName);

  let classification = "hero-oegpack-fallback";
  let recommendedPrimitives = ["OegPackV7 Meshlets (L3)"];
  let estimatedBuilderBytes = rawGeometryBytes;

  if (looksNaturalTree) {
    classification = "natural-procedural-candidate";
    recommendedPrimitives = ["buildProceduralConiferTree", "synthesizeConiferBoughAtlas", "OctahedralImpostor"];
    estimatedBuilderBytes = 420;
  } else if (looksNaturalRock) {
    classification = "natural-procedural-candidate";
    recommendedPrimitives = ["createStratifiedRockPart"];
    estimatedBuilderBytes = 260;
  } else if (!looksHeroOrganic && (cardinalScore >= 0.42 || radialScore >= 0.55 || (cardinalScore + bevelScore >= 0.65 && symmetryScore >= 0.55))) {
    classification = "parametric-cad-candidate";
    recommendedPrimitives = [];
    if (cardinalScore >= 0.35) recommendedPrimitives.push("createBeveledBoxPart");
    if (radialScore >= 0.45) recommendedPrimitives.push("createLathePart", "createCylinderPart");
    if (dimsSorted[0] / Math.max(0.01, dimsSorted[2]) > 6.0) recommendedPrimitives.push("createSteelHBeamPart", "createTubeSweepPart");
    if (recommendedPrimitives.length === 0) recommendedPrimitives.push("createBeveledBoxPart");
    estimatedBuilderBytes = Math.min(rawGeometryBytes, 380 + Math.round(Math.log2(Math.max(8, totalTriangles)) * 140));
  }

  return {
    meshIndex,
    name,
    vertices: totalVertices,
    triangles: totalTriangles,
    rawGeometryBytes,
    bounds: {
      size: [Number(sizeX.toFixed(3)), Number(sizeY.toFixed(3)), Number(sizeZ.toFixed(3))],
      center: [Number(cx.toFixed(3)), Number(cy.toFixed(3)), Number(cz.toFixed(3))]
    },
    priors: {
      cardinalScore: Number(cardinalScore.toFixed(3)),
      bevelScore: Number(bevelScore.toFixed(3)),
      radialScore: Number(radialScore.toFixed(3)),
      symmetryScore: Number(symmetryScore.toFixed(3)),
      aspectSignature
    },
    classification,
    recommendedPrimitives,
    recommendedL1Materials: [...materialRecommendations],
    sourceMaterials: [...materialNames],
    estimatedBuilderBytes
  };
}

/**
 * Analyzes a parsed GLTF/GLB document into a Hybrid Procedural Reconstruction Recipe.
 */
export function analyzeGltfForHybridProcedural(gltf, buffers, totalFileBytes, sceneLabel = "scene") {
  const meshAnalyses = (gltf.meshes ?? []).map((_, idx) => analyzeMeshGeometry(gltf, buffers, idx));

  // Count node instances per mesh index & extract lightweight placements.
  const placementsByMesh = new Map();
  for (let i = 0; i < (gltf.nodes ?? []).length; i++) {
    const node = gltf.nodes[i];
    if (node.mesh === undefined) continue;
    let list = placementsByMesh.get(node.mesh);
    if (!list) {
      list = [];
      placementsByMesh.set(node.mesh, list);
    }
    list.push({
      nodeName: node.name || `node_${i}`,
      translation: node.translation ?? [0, 0, 0],
      rotation: node.rotation ?? [0, 0, 0, 1],
      scale: node.scale ?? [1, 1, 1]
    });
  }

  // Geometric deduplication across distinct mesh indices sharing same signature & dimensions.
  const clusterKeyToPrototype = new Map();
  const prototypes = [];
  let deduplicatedMeshCount = 0;

  for (const m of meshAnalyses) {
    const placements = placementsByMesh.get(m.meshIndex) ?? [{ nodeName: m.name, translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] }];
    const dedupKey = `${m.classification}|${m.priors.aspectSignature}|${Math.round(m.bounds.size[0] * 4)}x${Math.round(m.bounds.size[1] * 4)}x${Math.round(m.bounds.size[2] * 4)}|${Math.round(m.triangles / 25)}`;
    const existing = clusterKeyToPrototype.get(dedupKey);
    if (existing) {
      existing.mergedMeshIndices.push(m.meshIndex);
      existing.instanceCount += placements.length;
      existing.placements.push(...placements);
      deduplicatedMeshCount++;
      continue;
    }
    const proto = {
      prototypeId: `proto_${prototypes.length}_${m.name.replace(/[^a-zA-Z0-9_-]/g, "_")}`,
      ...m,
      mergedMeshIndices: [m.meshIndex],
      instanceCount: placements.length,
      placements,
      agentPrompt:
        m.classification === "parametric-cad-candidate" || m.classification === "natural-procedural-candidate"
          ? `Rebuild "${m.name}" (${m.bounds.size.join("m x ")}m) using EEngine ProceduralGeometrySdk primitives [${m.recommendedPrimitives.join(", ")}] with L1 procedural material [${m.recommendedL1Materials.join(", ") || "weathered_concrete"}]. Preserve cardinal=${m.priors.cardinalScore}, radial=${m.priors.radialScore}, symmetry=${m.priors.symmetryScore}. Verify silhouette IoU >= 0.85 via ECP headless render before accepting.`
          : null
    };
    clusterKeyToPrototype.set(dedupKey, proto);
    prototypes.push(proto);
  }

  // Estimate image payload size in source scene.
  let sourceImageBytes = 0;
  for (const img of gltf.images ?? []) {
    if (img.bufferView !== undefined && gltf.bufferViews?.[img.bufferView]) {
      sourceImageBytes += gltf.bufferViews[img.bufferView].byteLength ?? 0;
    }
  }

  const l2CadCount = prototypes.filter((p) => p.classification === "parametric-cad-candidate").length;
  const l2NaturalCount = prototypes.filter((p) => p.classification === "natural-procedural-candidate").length;
  const l3HeroCount = prototypes.filter((p) => p.classification === "hero-oegpack-fallback").length;

  const totalRawGeometryBytes = meshAnalyses.reduce((s, m) => s + m.rawGeometryBytes, 0);
  const projectedProceduralBytes = prototypes
    .filter((p) => p.classification !== "hero-oegpack-fallback")
    .reduce((s, p) => s + p.estimatedBuilderBytes + p.instanceCount * 48, 0);
  const projectedL3Bytes = prototypes
    .filter((p) => p.classification === "hero-oegpack-fallback")
    .reduce((s, p) => s + Math.round(p.rawGeometryBytes * 0.32) + p.instanceCount * 48, 0);
  const projectedTotalBytes = projectedProceduralBytes + projectedL3Bytes + 2048; // + recipe header & L1 material params

  return {
    schema: "eengine-hybrid-procedural-recipe-v1",
    scene: sceneLabel,
    summary: {
      sourceFileBytes: totalFileBytes,
      sourceRawGeometryBytes: totalRawGeometryBytes,
      sourceEmbeddedImageBytes: sourceImageBytes,
      totalMeshes: meshAnalyses.length,
      uniquePrototypes: prototypes.length,
      deduplicatedMeshes: deduplicatedMeshCount,
      l2ParametricCadPrototypes: l2CadCount,
      l2NaturalProceduralPrototypes: l2NaturalCount,
      l3HeroFallbackPrototypes: l3HeroCount,
      projectedHybridBytes: projectedTotalBytes,
      estimatedReductionRatio:
        totalFileBytes > 0 ? Number((1 - Math.min(1, projectedTotalBytes / totalFileBytes)).toFixed(4)) : 0
    },
    l1MaterialLibrary: [...new Set(prototypes.flatMap((p) => p.recommendedL1Materials))],
    prototypes
  };
}

// CLI entrypoint when executed directly.
const isDirectRun = process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
if (isDirectRun) {
  const inputPath = process.argv[2];
  if (!inputPath) {
    console.error("Usage: node tools/reverse-procedural/analyze-scene.mjs <scene.glb|scene.gltf> [--out recipe.json]");
    process.exit(1);
  }
  const outIdx = process.argv.indexOf("--out");
  const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : null;
  const doc = loadGltfDocument(inputPath);
  const recipe = analyzeGltfForHybridProcedural(doc.gltf, doc.buffers, doc.totalFileBytes, basename(inputPath));

  if (outPath) {
    writeFileSync(resolve(outPath), JSON.stringify(recipe, null, 2), "utf8");
    console.log(`[reverse-procedural] Wrote hybrid recipe to ${resolve(outPath)}`);
  }
  console.log(JSON.stringify(recipe.summary, null, 2));
}
