import { modelGlbFixture, opaquePixelPng } from "./model-glb-fixture.mjs";

/** Wedge-heavy surface: dead per-face UV/tangent must not constrain LOD; color stays live. */
export function geometryLivenessFixture(variant = 0, liveUv1 = false, allLive = false, edit = () => {}) {
  return modelGlbFixture((document, accessor) => {
    delete document.animations;
    document.scene = 0;
    document.scenes = [{ nodes: [0] }];
    document.nodes = [{ mesh: 0 }];
    const positions = [],
      uv1 = [],
      tangents = [],
      normals = [],
      uv0 = [],
      colors = [],
      indices = [];
    const size = 40;
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const base = positions.length / 3;
        for (const [dx, dy] of [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 1]
        ]) {
          const px = x + dx,
            py = y + dy;
          positions.push(px, py, allLive ? 0 : Math.fround(Math.sin(px * 0.2) * Math.cos(py * 0.2) * 0.2));
          uv1.push(
            ...(allLive
              ? [-px / size, py / size]
              : [((x * 13 + y * 17 + variant) % 23) + dx, ((x * 7 + y * 11 + variant) % 19) + dy])
          );
          tangents.push(allLive ? -1 : variant ? -1 : 1, 0, 0, allLive ? -1 : (x + y) % 2 ? -1 : 1);
          normals.push(0, 0, 1);
          uv0.push(px / size, py / size);
          colors.push((x % 5) / 4, (y % 7) / 6, 0, 1);
        }
        indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }
    const attributes = {
      POSITION: accessor(new Float32Array(positions), "VEC3"),
      TEXCOORD_1: accessor(new Float32Array(uv1), "VEC2"),
      TANGENT: accessor(new Float32Array(tangents), "VEC4"),
      COLOR_0: accessor(new Float32Array(colors), "VEC4")
    };
    if (allLive) {
      attributes.NORMAL = accessor(new Float32Array(normals), "VEC3");
      attributes.TEXCOORD_0 = accessor(new Float32Array(uv0), "VEC2");
    }
    document.meshes = [
      {
        primitives: [{ attributes, indices: accessor(new Uint32Array(indices), "SCALAR", 5125), material: 0 }]
      }
    ];
    document.materials = [
      {
        pbrMetallicRoughness: {
          ...(liveUv1 ? { baseColorTexture: { index: 0, texCoord: allLive ? 0 : 1 } } : {})
        },
        ...(allLive ? { normalTexture: { index: 0, texCoord: 1 } } : {})
      }
    ];
    if (liveUv1) {
      document.images = [{ uri: "unused.png" }];
      document.textures = [{ source: 0 }];
    }
    edit(document, accessor);
  }, opaquePixelPng);
}
