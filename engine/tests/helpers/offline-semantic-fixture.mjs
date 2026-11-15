import { modelGlbFixture, opaquePixelPng } from "./model-glb-fixture.mjs";

/** Shared node plus EXT placements, distinct material slots and source domains. */
export function offlineSemanticFixture({
  placements = 100,
  uv1 = 0,
  liveUv1 = false,
  tangent = 1,
  edit = () => {}
} = {}) {
  return modelGlbFixture((document, accessor) => {
    delete document.animations;
    document.scene = 0;
    document.scenes = [{ nodes: [0, 1] }];
    const translations = accessor(
      Float32Array.from({ length: (placements - 1) * 3 }, (_, i) => (i % 3 === 0 ? (i / 3) * 2 : 0)),
      "VEC3"
    );
    document.nodes = [
      { mesh: 0, translation: [0, 3, 0] },
      { mesh: 0, extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: translations } } } }
    ];
    const texcoord = accessor(new Float32Array([uv1, 0, 1, 0, uv1, 1]), "VEC2");
    const tangents = accessor(
      new Float32Array([tangent, 0, 0, 1, tangent, 0, 0, 1, tangent, 0, 0, 1]),
      "VEC4"
    );
    document.materials = [0, 1, 2].map((i) => ({
      pbrMetallicRoughness: {
        baseColorFactor: [i === 0 ? 1 : 0, i === 1 ? 1 : 0, i === 2 ? 1 : 0, 1],
        ...(liveUv1 ? { baseColorTexture: { index: 0, texCoord: 1 } } : {})
      }
    }));
    if (liveUv1) {
      document.images = [{ uri: "fixture.png" }];
      document.textures = [{ source: 0 }];
    }
    document.meshes[0].primitives = [0, 1, 2].map((material) => ({
      attributes: {
        POSITION: accessor(new Float32Array([0, 0, material, 1, 0, material, 0, 1, material]), "VEC3"),
        TEXCOORD_1: texcoord,
        TANGENT: tangents
      },
      material
    }));
    edit(document, accessor);
  }, opaquePixelPng);
}
