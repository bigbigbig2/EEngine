import {
  ModelDefinition,
  type ModelNodeInput,
  type ModelPrimitiveInput
} from "../../assets/ModelDefinition.js";
import { readGlbAnimationClips } from "./gltfAnimations.js";
import {
  nodeLocalMatrix,
  type GlbSceneCatalog,
  type GlbCookMaterialDomain,
  type GltfCatalogDocument
} from "./streaming/GlbSceneCatalog.js";
import type { GlbRangeReadableSource } from "./streaming/GlbRangeSource.js";

export async function readGlbModelDefinition(
  source: GlbRangeReadableSource,
  catalog: GlbSceneCatalog,
  maxBytes = 32 * 1024 * 1024
): Promise<ModelDefinition> {
  const doc = source.json as GltfCatalogDocument & {
    nodes?: readonly (NonNullable<GltfCatalogDocument["nodes"]>[number] & {
      name?: string;
      camera?: number;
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
  const primitives: ModelPrimitiveInput[] = [];
  const instancesByMesh = new Map<number, GlbSceneCatalog["instances"][number][]>();
  for (const instance of catalog.instances) {
    const instances = instancesByMesh.get(instance.meshIndex) ?? [];
    instances.push(instance);
    instancesByMesh.set(instance.meshIndex, instances);
  }
  for (let geometryIndex = 0; geometryIndex < catalog.primitives.length; geometryIndex++) {
    const primitive = catalog.primitives[geometryIndex]!;
    let materialSlot = slots.get(primitive.materialIndex);
    if (materialSlot === undefined) {
      materialSlot = materials.length;
      materials.push(primitive.material);
      slots.set(primitive.materialIndex, materialSlot);
    }
    for (const instance of instancesByMesh.get(primitive.meshIndex) ?? []) {
      if (fixedBytes + (primitives.length + 1) * 128 > maxBytes)
        throw new RangeError("Model primitive bindings exceed metadata byte budget");
      primitives.push({
        nodeId: instance.nodeIndex,
        geometryIndex,
        materialSlot,
        boundsSphere: primitive.boundsSphere,
        localMatrix: instance.localMatrix
      });
    }
  }
  const animations = await readGlbAnimationClips(
    source,
    ids,
    maxBytes - fixedBytes - primitives.length * 128
  );
  return new ModelDefinition({ nodes, primitives, materials, textures: catalog.textures, animations });
}
