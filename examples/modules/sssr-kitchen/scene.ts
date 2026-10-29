import {
  BoxGeometry,
  DirectionalLight,
  Mesh,
  Scene,
  StandardShadeMaterial
} from "../../../OEngine/src/index.ts";

function material(
  name: string,
  color: readonly [number, number, number],
  roughness: number,
  metallic = 0,
  emissive: readonly [number, number, number] = [0, 0, 0]
): StandardShadeMaterial {
  const value = new StandardShadeMaterial();
  value.name = name;
  value.diffuse_color.set(...color, 1);
  value.roughness_factor = roughness;
  value.metallic_factor = metallic;
  value.emissive_factor.set(...emissive, 1);
  return value;
}

export function createSssrScene(): { scene: Scene; meshCount: number } {
  const scene = new Scene();
  const instances: Mesh[] = [];
  const addBox = (
    name: string,
    size: readonly [number, number, number],
    position: readonly [number, number, number],
    surface: StandardShadeMaterial
  ) => {
    const mesh = Mesh.from(new BoxGeometry(...size), surface);
    mesh.name = name;
    mesh.position.set(...position);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.updateMatrices();
    instances.push(mesh);
  };

  const floor = material("Reflective ground · roughness 0.18", [0.22, 0.25, 0.28], 0.18, 0.35);
  const wall = material("Matte charcoal wall", [0.12, 0.15, 0.17], 0.92);
  const blue = material("Blue roughness study", [0.035, 0.19, 0.82], 0.12, 0.12);
  const ochre = material("Ochre roughness study", [0.92, 0.31, 0.045], 0.42, 0.05);
  ochre.clearcoat_factor = 0.75;
  ochre.clearcoat_roughness_factor = 0.16;
  const green = material("Green roughness study", [0.08, 0.52, 0.26], 0.72, 0);
  const silver = material("Brushed metal", [0.72, 0.76, 0.8], 0.22, 0.86);
  const mirror = material("Mirror panel", [0.86, 0.9, 0.95], 0.08, 0.96);
  const warm = material("Warm luminous reflector", [0.9, 0.52, 0.17], 0.3, 0.18, [3.5, 1.1, 0.18]);

  addBox("Floor", [12, 0.12, 12], [0, -0.06, 0], floor);
  addBox("Back wall", [12, 5, 0.16], [0, 2.5, -4.8], wall);
  addBox("Left wall", [0.16, 5, 9.6], [-5.9, 2.5, 0], wall);
  addBox("Mirror panel", [2.8, 3.3, 0.12], [0, 2.1, -4.65], mirror);
  addBox("Blue low-roughness block", [1.35, 1.65, 1.25], [-2.6, 0.825, -1.8], blue);
  addBox("Ochre medium-roughness block", [1.5, 0.95, 1.3], [0, 0.475, -0.5], ochre);
  addBox("Green diffuse block", [1.1, 2.15, 1.1], [2.55, 1.075, -2.15], green);
  addBox("Brushed metal block", [0.72, 1.25, 0.82], [1.3, 0.625, 1.55], silver);
  addBox("Luminous panel", [1.5, 1.15, 0.12], [-2.8, 2.5, -4.65], warm);
  addBox("Warm reflection block", [0.8, 1.1, 0.8], [3.1, 0.55, 0.25], ochre);
  addBox("Blue reflection block", [0.8, 0.8, 1.2], [-0.7, 0.4, 2.5], blue);

  const key = new DirectionalLight();
  key.name = "Soft warm key";
  key.color.set(1, 0.94, 0.84, 1);
  key.intensity = 2.6;
  key.casts_shadow = false;
  key.transform_local.position.set(3.5, 7, 4.5);
  key.transform_local.lookAt({ x: 0, y: 0.8, z: -0.6 });
  key.updateMatrices();
  scene.add([...instances, key]);
  return { scene, meshCount: instances.length };
}
