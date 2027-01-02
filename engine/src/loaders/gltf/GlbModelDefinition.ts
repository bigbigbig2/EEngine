import {
  ModelDefinition,
  type ModelDeformationPrimitiveInput,
  type ModelNodeInput,
  type ModelPrimitiveInput
} from "../../assets/ModelDefinition.js";
import { readGlbAccessorValues } from "../../assets/web-cook/gltf/GlbPrimitiveCanonicalizer.js";
import { instanceShadowFlagsFromExtras } from "../../core/InstanceShadowSemantics.js";
import { readGlbAnimationClips } from "./gltfAnimations.js";
import {
  glbAccessorInfo,
  glbMaterialInfo,
  nodeLocalMatrix,
  type GlbCookAccessor,
  type GlbSceneCatalog,
  type GlbCookMaterialDomain,
  type GltfCatalogDocument
} from "./streaming/GlbSceneCatalog.js";
import type { GlbRangeReadableSource } from "./streaming/GlbRangeSource.js";

interface RawDeformGltfPrimitive {
  readonly attributes: Readonly<Record<string, number>>;
  readonly indices?: number;
  readonly material?: number;
  readonly mode?: number;
  readonly targets?: readonly Readonly<Record<string, number>>[];
}

interface RawDeformGltfSkin {
  readonly joints?: readonly number[];
  readonly inverseBindMatrices?: number;
}

async function readUnsignedAccessorValues(
  accessor: GlbCookAccessor,
  source: GlbRangeReadableSource
): Promise<Uint32Array> {
  const total = accessor.count * accessor.componentCount;
  const out = new Uint32Array(total);
  if (accessor.byteLength > 0) {
    const bytes = await source.readBufferRange(accessor.bufferIndex, accessor.byteOffset, accessor.byteLength);
    const view = new DataView(bytes);
    const compBytes = accessor.componentType === 5121 ? 1 : accessor.componentType === 5123 ? 2 : 4;
    for (let i = 0; i < accessor.count; i++) {
      const base = i * accessor.byteStride;
      for (let c = 0; c < accessor.componentCount; c++) {
        const off = base + c * compBytes;
        out[i * accessor.componentCount + c] =
          accessor.componentType === 5121
            ? view.getUint8(off)
            : accessor.componentType === 5123
              ? view.getUint16(off, true)
              : view.getUint32(off, true);
      }
    }
  }
  return out;
}

function buildFallbackNormals(positions: Float32Array, indices: Uint32Array, vertexCount: number): Float32Array {
  const normals = new Float32Array(vertexCount * 3);
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const i0 = indices[t]!;
    const i1 = indices[t + 1]!;
    const i2 = indices[t + 2]!;
    const p0x = positions[i0 * 3]!, p0y = positions[i0 * 3 + 1]!, p0z = positions[i0 * 3 + 2]!;
    const e1x = positions[i1 * 3]! - p0x, e1y = positions[i1 * 3 + 1]! - p0y, e1z = positions[i1 * 3 + 2]! - p0z;
    const e2x = positions[i2 * 3]! - p0x, e2y = positions[i2 * 3 + 1]! - p0y, e2z = positions[i2 * 3 + 2]! - p0z;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    for (const idx of [i0, i1, i2]) {
      normals[idx * 3]! += nx;
      normals[idx * 3 + 1]! += ny;
      normals[idx * 3 + 2]! += nz;
    }
  }
  for (let v = 0; v < vertexCount; v++) {
    const nx = normals[v * 3]!, ny = normals[v * 3 + 1]!, nz = normals[v * 3 + 2]!;
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-8) {
      normals[v * 3] = nx / len;
      normals[v * 3 + 1] = ny / len;
      normals[v * 3 + 2] = nz / len;
    } else {
      normals[v * 3] = 0;
      normals[v * 3 + 1] = 1;
      normals[v * 3 + 2] = 0;
    }
  }
  return normals;
}

function buildFallbackTangents(
  positions: Float32Array,
  normals: Float32Array,
  uvs: Float32Array | null,
  indices: Uint32Array,
  vertexCount: number
): Float32Array {
  const tangents = new Float32Array(vertexCount * 4);
  if (uvs !== null) {
    const tan1 = new Float32Array(vertexCount * 3);
    const tan2 = new Float32Array(vertexCount * 3);
    for (let t = 0; t + 2 < indices.length; t += 3) {
      const i0 = indices[t]!, i1 = indices[t + 1]!, i2 = indices[t + 2]!;
      const x1 = positions[i1 * 3]! - positions[i0 * 3]!;
      const y1 = positions[i1 * 3 + 1]! - positions[i0 * 3 + 1]!;
      const z1 = positions[i1 * 3 + 2]! - positions[i0 * 3 + 2]!;
      const x2 = positions[i2 * 3]! - positions[i0 * 3]!;
      const y2 = positions[i2 * 3 + 1]! - positions[i0 * 3 + 1]!;
      const z2 = positions[i2 * 3 + 2]! - positions[i0 * 3 + 2]!;
      const s1 = uvs[i1 * 2]! - uvs[i0 * 2]!;
      const t1 = uvs[i1 * 2 + 1]! - uvs[i0 * 2 + 1]!;
      const s2 = uvs[i2 * 2]! - uvs[i0 * 2]!;
      const t2 = uvs[i2 * 2 + 1]! - uvs[i0 * 2 + 1]!;
      const denom = s1 * t2 - s2 * t1;
      if (Math.abs(denom) <= 1e-10) continue;
      const r = 1 / denom;
      const sx = (t2 * x1 - t1 * x2) * r, sy = (t2 * y1 - t1 * y2) * r, sz = (t2 * z1 - t1 * z2) * r;
      const tx = (s1 * x2 - s2 * x1) * r, ty = (s1 * y2 - s2 * y1) * r, tz = (s1 * z2 - s2 * z1) * r;
      for (const idx of [i0, i1, i2]) {
        tan1[idx * 3]! += sx; tan1[idx * 3 + 1]! += sy; tan1[idx * 3 + 2]! += sz;
        tan2[idx * 3]! += tx; tan2[idx * 3 + 1]! += ty; tan2[idx * 3 + 2]! += tz;
      }
    }
    for (let v = 0; v < vertexCount; v++) {
      const nx = normals[v * 3]!, ny = normals[v * 3 + 1]!, nz = normals[v * 3 + 2]!;
      const tx = tan1[v * 3]!, ty = tan1[v * 3 + 1]!, tz = tan1[v * 3 + 2]!;
      const ndott = nx * tx + ny * ty + nz * tz;
      let ox = tx - nx * ndott, oy = ty - ny * ndott, oz = tz - nz * ndott;
      const olen = Math.hypot(ox, oy, oz);
      if (olen > 1e-6) {
        ox /= olen; oy /= olen; oz /= olen;
        const cx = ny * tz - nz * ty, cy = nz * tx - nx * tz, cz = nx * ty - ny * tx;
        const sign = cx * tan2[v * 3]! + cy * tan2[v * 3 + 1]! + cz * tan2[v * 3 + 2]! < 0 ? -1 : 1;
        tangents[v * 4] = ox; tangents[v * 4 + 1] = oy; tangents[v * 4 + 2] = oz; tangents[v * 4 + 3] = sign;
        continue;
      }
      const upX = Math.abs(ny) < 0.999 ? 0 : 1;
      const upY = Math.abs(ny) < 0.999 ? 1 : 0;
      const bx = upY * nz, by = -upX * nz, bz = upX * ny - upY * nx;
      const bl = Math.max(1e-6, Math.hypot(bx, by, bz));
      tangents[v * 4] = bx / bl; tangents[v * 4 + 1] = by / bl; tangents[v * 4 + 2] = bz / bl; tangents[v * 4 + 3] = 1;
    }
    return tangents;
  }
  for (let v = 0; v < vertexCount; v++) {
    const nx = normals[v * 3]!, ny = normals[v * 3 + 1]!, nz = normals[v * 3 + 2]!;
    const upX = Math.abs(ny) < 0.999 ? 0 : 1;
    const upY = Math.abs(ny) < 0.999 ? 1 : 0;
    const bx = upY * nz, by = -upX * nz, bz = upX * ny - upY * nx;
    const bl = Math.max(1e-6, Math.hypot(bx, by, bz));
    tangents[v * 4] = bx / bl; tangents[v * 4 + 1] = by / bl; tangents[v * 4 + 2] = bz / bl; tangents[v * 4 + 3] = 1;
  }
  return tangents;
}

export async function readGlbModelDefinition(
  source: GlbRangeReadableSource,
  catalog: GlbSceneCatalog,
  maxBytes = 32 * 1024 * 1024
): Promise<ModelDefinition> {
  const doc = source.json as GltfCatalogDocument & {
    skins?: readonly RawDeformGltfSkin[];
    nodes?: readonly (NonNullable<GltfCatalogDocument["nodes"]>[number] & {
      name?: string;
      camera?: number;
      skin?: number;
      weights?: readonly number[];
      extras?: unknown;
      extensions?: { KHR_lights_punctual?: { light: number } };
    })[];
    cameras?: readonly Readonly<Record<string, unknown>>[];
    extensions?: { KHR_lights_punctual?: { lights: readonly Readonly<Record<string, unknown>>[] } };
  };
  const nodes: ModelNodeInput[] = [],
    ids = new Set<number>();
  const visit = (id: number, parentId: number | null): void => {
    const node = doc.nodes?.[id] as
      | (NonNullable<GltfCatalogDocument["nodes"]>[number] & {
          name?: string;
          camera?: number;
          mesh?: number;
          weights?: readonly number[];
          extensions?: { KHR_lights_punctual?: { light: number } };
        })
      | undefined;
    if (!node || ids.has(id)) throw new Error("Selected model hierarchy is missing a node or is not a tree");
    ids.add(id);
    const lightIndex = node.extensions?.KHR_lights_punctual?.light;
    const camera = node.camera === undefined ? undefined : doc.cameras?.[node.camera];
    const light =
      lightIndex === undefined ? undefined : doc.extensions?.KHR_lights_punctual?.lights[lightIndex];
    if ((node.camera !== undefined && !camera) || (lightIndex !== undefined && !light))
      throw new Error("Model camera/light definition is missing");
    const meshWeights =
      node.mesh !== undefined
        ? ((doc.meshes?.[node.mesh] as { weights?: readonly number[] } | undefined)?.weights ?? undefined)
        : undefined;
    const defaultWeights = node.weights ?? meshWeights;
    nodes.push({
      id,
      parentId,
      name: node.name,
      localMatrix: nodeLocalMatrix(node, id),
      camera,
      light,
      ...(node.skin !== undefined ? { skinIndex: node.skin } : {}),
      ...(defaultWeights !== undefined ? { defaultWeights } : {}),
      ...(node.matrix === undefined
        ? {
            trs: {
              translation: (node.translation ?? [0, 0, 0]) as number[],
              rotation: (node.rotation ?? [0, 0, 0, 1]) as number[],
              scale: (node.scale ?? [1, 1, 1]) as number[]
            }
          }
        : {})
    });
    for (const child of node.children ?? []) visit(child, id);
  };
  for (const root of catalog.scenes) visit(root, null);
  const fixedBytes = source.jsonBytes.byteLength + nodes.length * 256 + catalog.instances.length * 128;
  if (fixedBytes > maxBytes) throw new RangeError("Model definition exceeds metadata byte budget");
  const materials: GlbCookMaterialDomain[] = [],
    slots = new Map<number, number>();
  const ensureMaterialSlot = (domain: GlbCookMaterialDomain): number => {
    let slot = slots.get(domain.materialIndex);
    if (slot === undefined) {
      slot = materials.length;
      materials.push(domain);
      slots.set(domain.materialIndex, slot);
    }
    return slot;
  };
  const primitives: ModelPrimitiveInput[] = [];
  const instancesByMesh = new Map<number, GlbSceneCatalog["instances"][number][]>();
  for (const instance of catalog.instances) {
    const instances = instancesByMesh.get(instance.meshIndex) ?? [];
    instances.push(instance);
    instancesByMesh.set(instance.meshIndex, instances);
  }
  for (let geometryIndex = 0; geometryIndex < catalog.primitives.length; geometryIndex++) {
    const primitive = catalog.primitives[geometryIndex]!;
    const materialSlot = ensureMaterialSlot(primitive.material);
    for (const instance of instancesByMesh.get(primitive.meshIndex) ?? []) {
      if (fixedBytes + (primitives.length + 1) * 128 > maxBytes)
        throw new RangeError("Model primitive bindings exceed metadata byte budget");
      primitives.push({
        nodeId: instance.nodeIndex,
        geometryIndex,
        materialSlot,
        boundsSphere: primitive.boundsSphere,
        localMatrix: instance.localMatrix,
        flags: instance.flags
      });
    }
  }

  // Extract dynamic skinning & morph-target primitives directly for GPU deformation loop.
  const deformationPrimitives: ModelDeformationPrimitiveInput[] = [];
  const accessors = doc.accessors ?? [];
  const views = doc.bufferViews ?? [];
  const buffers = doc.buffers ?? [];
  const rangeReader = {
    readRange: (range: { readonly bufferIndex: number; readonly byteOffset: number; readonly byteLength: number }) =>
      source.readBufferRange(range.bufferIndex, range.byteOffset, range.byteLength)
  };
  for (const nodeInput of nodes) {
    const rawNode = doc.nodes?.[nodeInput.id];
    if (!rawNode || rawNode.mesh === undefined) continue;
    const rawMesh = doc.meshes?.[rawNode.mesh] as
      | { readonly primitives?: readonly RawDeformGltfPrimitive[]; readonly weights?: readonly number[] }
      | undefined;
    if (!rawMesh?.primitives) continue;
    const hasNodeSkin = rawNode.skin !== undefined;
    const skin = hasNodeSkin ? doc.skins?.[rawNode.skin!] : undefined;
    if (hasNodeSkin && !skin) {
      throw new Error(`GLB node ${nodeInput.id} references missing skin ${rawNode.skin}`);
    }
    const jointList = skin?.joints ?? [];
    for (const jointId of jointList) {
      if (!ids.has(jointId)) {
        throw new Error(`GLB skin joint node ${jointId} is outside the selected scene hierarchy`);
      }
    }
    let skinIbms: Float32Array | null = null;
    const getSkinIbms = async (): Promise<Float32Array> => {
      if (skinIbms !== null) return skinIbms;
      const jointCount = Math.max(1, jointList.length);
      skinIbms = new Float32Array(jointCount * 16);
      for (let j = 0; j < jointCount; j++) {
        skinIbms[j * 16 + 0] = 1;
        skinIbms[j * 16 + 5] = 1;
        skinIbms[j * 16 + 10] = 1;
        skinIbms[j * 16 + 15] = 1;
      }
      if (skin?.inverseBindMatrices !== undefined) {
        const ibmAcc = glbAccessorInfo(accessors, views, buffers, skin.inverseBindMatrices);
        const ibmVals = await readGlbAccessorValues(ibmAcc, rangeReader);
        const copyCount = Math.min(jointList.length, ibmAcc.count) * 16;
        skinIbms.set(ibmVals.subarray(0, copyCount), 0);
      }
      return skinIbms;
    };

    for (const rawPrim of rawMesh.primitives) {
      const rawTargets = rawPrim.targets ?? [];
      const morphCount = Math.min(8, rawTargets.length);
      if (!hasNodeSkin && morphCount === 0) {
        continue;
      }
      if ((rawPrim.mode ?? 4) !== 4) {
        throw new Error(`GLB deformed primitive on node ${nodeInput.id} must use TRIANGLES mode`);
      }
      const posIdx = rawPrim.attributes.POSITION;
      if (posIdx === undefined) {
        throw new Error(`GLB deformed primitive on node ${nodeInput.id} is missing POSITION`);
      }
      const posAcc = glbAccessorInfo(accessors, views, buffers, posIdx);
      const vertexCount = posAcc.count;
      const positions = await readGlbAccessorValues(posAcc, rangeReader);

      let indices: Uint32Array;
      if (rawPrim.indices !== undefined) {
        const idxAcc = glbAccessorInfo(accessors, views, buffers, rawPrim.indices);
        indices = await readUnsignedAccessorValues(idxAcc, source);
      } else {
        indices = new Uint32Array(vertexCount);
        for (let v = 0; v < vertexCount; v++) indices[v] = v;
      }

      const nrmIdx = rawPrim.attributes.NORMAL;
      const normals =
        nrmIdx !== undefined
          ? await readGlbAccessorValues(glbAccessorInfo(accessors, views, buffers, nrmIdx), rangeReader)
          : buildFallbackNormals(positions, indices, vertexCount);

      const uv0Idx = rawPrim.attributes.TEXCOORD_0;
      const uvs =
        uv0Idx !== undefined
          ? await readGlbAccessorValues(glbAccessorInfo(accessors, views, buffers, uv0Idx), rangeReader)
          : null;

      const tanIdx = rawPrim.attributes.TANGENT;
      const tangents =
        tanIdx !== undefined
          ? await readGlbAccessorValues(glbAccessorInfo(accessors, views, buffers, tanIdx), rangeReader)
          : buildFallbackTangents(positions, normals, uvs, indices, vertexCount);

      // 64 B/vtx (16 floats): [pos.xyz, windWeight=0, normal.xyz, 0, tangent.xyz, sign, uv0.xy, 0, 0]
      const baseVertices = new Float32Array(vertexCount * 16);
      for (let v = 0; v < vertexCount; v++) {
        const dst = v * 16;
        baseVertices[dst + 0] = positions[v * 3 + 0]!;
        baseVertices[dst + 1] = positions[v * 3 + 1]!;
        baseVertices[dst + 2] = positions[v * 3 + 2]!;
        baseVertices[dst + 3] = 0;
        baseVertices[dst + 4] = normals[v * 3 + 0]!;
        baseVertices[dst + 5] = normals[v * 3 + 1]!;
        baseVertices[dst + 6] = normals[v * 3 + 2]!;
        baseVertices[dst + 7] = 0;
        baseVertices[dst + 8] = tangents[v * 4 + 0]!;
        baseVertices[dst + 9] = tangents[v * 4 + 1]!;
        baseVertices[dst + 10] = tangents[v * 4 + 2]!;
        baseVertices[dst + 11] = tangents[v * 4 + 3]! >= 0 ? 1 : -1;
        baseVertices[dst + 12] = uvs !== null ? uvs[v * 2 + 0]! : 0;
        baseVertices[dst + 13] = uvs !== null ? uvs[v * 2 + 1]! : 0;
        baseVertices[dst + 14] = 0;
        baseVertices[dst + 15] = 0;
      }

      const jointsIdx = rawPrim.attributes.JOINTS_0;
      const weightsIdx = rawPrim.attributes.WEIGHTS_0;
      const enableSkinning = hasNodeSkin && jointsIdx !== undefined && weightsIdx !== undefined && jointList.length > 0;
      const skinData = new ArrayBuffer(Math.max(1, vertexCount) * 32);
      const skinView = new DataView(skinData);
      if (enableSkinning) {
        const joints = await readUnsignedAccessorValues(glbAccessorInfo(accessors, views, buffers, jointsIdx!), source);
        const weights = await readGlbAccessorValues(glbAccessorInfo(accessors, views, buffers, weightsIdx!), rangeReader);
        const maxJoint = Math.max(0, jointList.length - 1);
        for (let v = 0; v < vertexCount; v++) {
          const off = v * 32;
          const j0 = Math.min(maxJoint, joints[v * 4 + 0]!);
          const j1 = Math.min(maxJoint, joints[v * 4 + 1]!);
          const j2 = Math.min(maxJoint, joints[v * 4 + 2]!);
          const j3 = Math.min(maxJoint, joints[v * 4 + 3]!);
          let w0 = weights[v * 4 + 0]!, w1 = weights[v * 4 + 1]!, w2 = weights[v * 4 + 2]!, w3 = weights[v * 4 + 3]!;
          const wSum = w0 + w1 + w2 + w3;
          if (wSum > 1e-6) {
            w0 /= wSum; w1 /= wSum; w2 /= wSum; w3 /= wSum;
          } else {
            w0 = 1; w1 = 0; w2 = 0; w3 = 0;
          }
          skinView.setUint32(off + 0, j0, true);
          skinView.setUint32(off + 4, j1, true);
          skinView.setUint32(off + 8, j2, true);
          skinView.setUint32(off + 12, j3, true);
          skinView.setFloat32(off + 16, w0, true);
          skinView.setFloat32(off + 20, w1, true);
          skinView.setFloat32(off + 24, w2, true);
          skinView.setFloat32(off + 28, w3, true);
        }
      } else {
        for (let v = 0; v < vertexCount; v++) {
          skinView.setFloat32(v * 32 + 16, 1, true);
        }
      }

      const morphDeltas = new Float32Array(Math.max(1, morphCount) * vertexCount * 4);
      const defaultMorphWeights = new Float32Array(morphCount);
      const defaultW = nodeInput.defaultWeights ?? rawMesh.weights ?? [];
      for (let m = 0; m < morphCount; m++) {
        defaultMorphWeights[m] = Number(defaultW[m] ?? 0);
        const targetPosIdx = rawTargets[m]?.POSITION;
        if (targetPosIdx !== undefined) {
          const deltaAcc = glbAccessorInfo(accessors, views, buffers, targetPosIdx);
          const deltas = await readGlbAccessorValues(deltaAcc, rangeReader);
          const n = Math.min(vertexCount, deltaAcc.count);
          for (let v = 0; v < n; v++) {
            const dst = (m * vertexCount + v) * 4;
            morphDeltas[dst + 0] = deltas[v * 3 + 0]!;
            morphDeltas[dst + 1] = deltas[v * 3 + 1]!;
            morphDeltas[dst + 2] = deltas[v * 3 + 2]!;
          }
        }
      }

      const matDomain = glbMaterialInfo(
        doc.materials ?? [],
        rawPrim.material,
        doc.textures ?? [],
        doc.samplers ?? []
      );
      const materialSlot = ensureMaterialSlot(matDomain);
      const ibms = enableSkinning ? await getSkinIbms() : new Float32Array(16);
      if (!enableSkinning) {
        ibms[0] = 1; ibms[5] = 1; ibms[10] = 1; ibms[15] = 1;
      }

      deformationPrimitives.push({
        nodeId: nodeInput.id,
        materialSlot,
        flags: instanceShadowFlagsFromExtras(rawNode.extras),
        vertexCount,
        baseVertices,
        skinData,
        indices,
        morphCount,
        morphDeltas,
        defaultMorphWeights,
        enableSkinning,
        enableMorph: morphCount > 0,
        jointNodeIds: enableSkinning ? Uint32Array.from(jointList) : new Uint32Array(0),
        inverseBindMatrices: ibms
      });
    }
  }

  const animations = await readGlbAnimationClips(
    source,
    ids,
    Math.max(1024, maxBytes - fixedBytes - primitives.length * 128)
  );
  return new ModelDefinition({
    nodes,
    primitives,
    deformationPrimitives,
    materials,
    textures: catalog.textures,
    animations
  });
}
