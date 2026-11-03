import { BoxGeometry, Mesh, Scene, StandardMaterial } from "../../../engine/src/index.ts";

export type SurfelScene = "cornell" | "showcase" | "thin-geometry";

/** Procedural equivalent, not a redistribution of donor models/HDR assets. */
export function createSurfelScene(kind: SurfelScene): { scene: Scene; moving: Mesh } {
  const scene = new Scene();
  const make = (
    name: string,
    size: [number, number, number],
    position: [number, number, number],
    color: [number, number, number]
  ) => {
    const material = new StandardMaterial();
    material.name = name;
    material.diffuse_color.set(...color, 1);
    material.roughness_factor = 1;
    const mesh = Mesh.from(new BoxGeometry(...size), material);
    mesh.name = name;
    mesh.position.set(...position);
    scene.add(mesh);
    return mesh;
  };
  const neutral: [number, number, number] = [0.72, 0.69, 0.63];
  make("Floor", [8, 0.12, 8], [0, -0.06, 0], neutral);
  make("Red wall", [0.12, 5, 8], [-4, 2.5, 0], [0.65, 0.06, 0.035]);
  make("Green wall", [0.12, 5, 8], [4, 2.5, 0], [0.04, 0.52, 0.12]);
  make("Back", [8, 5, 0.12], [0, 2.5, -4], neutral);
  // Open roof strip admits Physical Sun without emissive-light sampling.
  make("Ceiling left", [2.7, 0.12, 8], [-2.65, 5, 0], neutral);
  make("Ceiling right", [2.7, 0.12, 8], [2.65, 5, 0], neutral);
  const moving = make("Rigid moving box", [1.5, 2.6, 1.5], [-1.25, 1.3, -0.8], neutral);
  moving.quaternion.set(0, Math.sin(0.15), 0, Math.cos(0.15));
  make("Short box", [1.7, 1.4, 1.7], [1.25, 0.7, 1], neutral).quaternion.set(
    0,
    Math.sin(-0.2),
    0,
    Math.cos(-0.2)
  );
  if (kind === "showcase") {
    make("Blue sofa", [2.6, 0.6, 1.1], [0.6, 0.6, -2.7], [0.035, 0.18, 0.48]);
    make("Sofa back", [2.6, 1.1, 0.3], [0.6, 0.95, -3.2], [0.035, 0.18, 0.48]);
    make("Wood table", [2, 0.1, 1.2], [0.4, 1, -0.5], [0.42, 0.22, 0.08]);
    for (const x of [-0.4, 1.2])
      for (const z of [-0.9, -0.1]) make("Table leg", [0.1, 1, 0.1], [x, 0.5, z], [0.3, 0.15, 0.05]);
  }
  if (kind === "thin-geometry") {
    make("Thin separator 2cm", [0.02, 3.8, 4], [0, 1.9, -1], neutral);
    make("Stacked floor", [3.5, 0.03, 2.2], [1.8, 2.6, -1.5], neutral);
    make("Corner return", [2.5, 2.4, 0.02], [-1.25, 1.2, -2], [0.5, 0.22, 0.03]);
  }
  scene.physical_environment.setSun([0.3, 0.8660254037844386, 0.4], [1.474, 1.8504, 1.91198]);
  return { scene, moving };
}
