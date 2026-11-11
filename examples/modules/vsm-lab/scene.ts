import { BoxGeometry, Mesh, StandardMaterial } from "../../../engine/src/index.ts";
import {
  createGroundGridPreviewTexture,
  createSkyScene,
  GROUND_HALF_EXTENT,
  GROUND_SCENE_DEFAULTS,
  SKY_SCENE_DEFAULTS
} from "../../shared/mesa-scene.ts";
import { geometry } from "../../shared/showcase-geometry.ts";

export const VSM_SUITES = [
  "ground-only",
  "contact",
  "thin",
  "overlap",
  "offscreen",
  "clip-ladder",
  "page-grid",
  "scale",
  "motion"
] as const;
export type VsmSuite = (typeof VSM_SUITES)[number];
export type CasterCount = 1 | 8 | 32 | 128;

export function createVsmScene(suite: VsmSuite, casterCount: CasterCount = 32) {
  const environment = createSkyScene();
  const { scene } = environment;
  const extent = GROUND_HALF_EXTENT;
  const groundMaterial = new StandardMaterial();
  groundMaterial.texture_albedo = createGroundGridPreviewTexture(GROUND_SCENE_DEFAULTS);
  environment.attachMaterials([groundMaterial]);
  const ground = Mesh.from(
    geometry(
      "Mesa ground / two triangles",
      [-extent, 0, -extent, extent, 0, -extent, extent, 0, extent, -extent, 0, extent],
      [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
      [0, 0, 1, 0, 1, 1, 0, 1],
      [0, 2, 1, 0, 3, 2]
    ),
    groundMaterial
  );
  ground.name = "Mesa ground";
  ground.castShadow = false;
  ground.receiveShadow = true;
  scene.add(ground);
  const casterGeometry = new BoxGeometry(1, 1, 1);
  const casterMaterial = new StandardMaterial();
  casterMaterial.name = "Shared neutral opaque caster";
  casterMaterial.diffuse_color.set(0.42, 0.47, 0.52, 1);
  casterMaterial.roughness_factor = 0.8;
  casterMaterial.metallic_factor = 0;
  const casters: Mesh[] = [];
  const box = (
    name: string,
    size: readonly [number, number, number],
    position: readonly [number, number, number]
  ) => {
    const mesh = Mesh.from(casterGeometry, casterMaterial);
    mesh.name = name;
    mesh.scale.set(...size);
    mesh.position.set(...position);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
    casters.push(mesh);
    return mesh;
  };
  if (suite === "contact" || suite === "motion") {
    box("Contact box / 1.2 m", [1.2, 1.2, 1.2], [0, 0.6, 0]);
  } else if (suite === "thin") {
    for (let index = 0; index < 8; index++) {
      box(`Pole ${index + 1} / 5 cm`, [0.05, 1.8, 0.05], [-1.4 + index * 0.4, 0.9, 0]);
    }
    box("Rail / 5 cm", [3, 0.05, 0.05], [0, 1.5, 0]);
  } else if (suite === "overlap") {
    for (const side of [-1, 1]) box("Arch column", [0.3, 2.4, 0.4], [side * 1.2, 1.2, -0.7]);
    box("Arch lintel", [2.7, 0.3, 0.4], [0, 2.4, -0.7]);
    box("Raised slab", [2.2, 0.08, 1.6], [0.1, 1.3, 0.4]);
    box("Lower blocker", [0.7, 0.7, 0.7], [-0.3, 0.35, 0.5]);
  } else if (suite === "offscreen") {
    const height = 18;
    const azimuth = (SKY_SCENE_DEFAULTS.sunAzimuth * Math.PI) / 180;
    const elevation = (SKY_SCENE_DEFAULTS.sunElevation * Math.PI) / 180;
    const offset = height / Math.tan(elevation);
    box(
      "Elevated sunward caster / shadow at origin",
      [1.2, 1, 1.2],
      [Math.sin(azimuth) * offset, height, Math.cos(azimuth) * offset]
    );
  } else if (suite === "clip-ladder") {
    for (const distance of [2, 4, 8, 16, 32, 64, 128, 256]) {
      box(`Distance marker ${distance} m`, [0.12, 2, 0.12], [0, 1, -distance]);
      box(`Cross beam ${distance} m`, [2, 0.12, 0.12], [0, 1.8, -distance]);
    }
  } else if (suite === "page-grid" || suite === "scale") {
    const count = suite === "page-grid" ? 64 : casterCount;
    const columns = Math.ceil(Math.sqrt(count));
    for (let index = 0; index < count; index++) {
      box(
        `Grid caster ${index + 1}`,
        [0.65, 1.2, 0.65],
        [
          ((index % columns) - (columns - 1) / 2) * 2,
          0.6,
          (Math.floor(index / columns) - (columns - 1) / 2) * 2
        ]
      );
    }
  }
  return {
    ...environment,
    casters,
    casterOrigins: casters.map(
      (caster) => [caster.position.x, caster.position.y, caster.position.z] as const
    ),
    metadata: Object.freeze({
      suite,
      units: "metres",
      instances: 1 + casters.length,
      triangles: 2 + casters.length * 12,
      casterCount: casters.length,
      groundSource: "shared-procedural",
      groundHalfExtentMetres: extent,
      geometryPath: "GeometryProduct V1 / ordinary production preparation",
      materials: casters.length ? 2 : 1,
      purpose:
        suite === "offscreen"
          ? "Sunward caster casts onto origin; hero camera is the offscreen fixture"
          : suite
    })
  };
}
