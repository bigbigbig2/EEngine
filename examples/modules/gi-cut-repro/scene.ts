import { BoxGeometry, Mesh, Scene, StandardMaterial } from "../../../engine/src/index.ts";

/**
 * Procedural stand-in for the Sponza courtyard, in the same world coordinates
 * as the Sponza "atrium" / "arcade" viewpoints: an open-sky well 5 m wide with a
 * covered arcade (roof at 3 m) on both long sides behind a row of pillars, and
 * solid walls up to 9 m. The arcade only receives sky and sun indirectly.
 */
function material(name: string, color: readonly [number, number, number], roughness: number): StandardMaterial {
  const value = new StandardMaterial();
  value.name = name;
  value.diffuse_color.set(color[0], color[1], color[2], 1);
  value.roughness_factor = roughness;
  value.metallic_factor = 0;
  return value;
}

export const REPRO_VIEWS = Object.freeze({
  atrium: { position: [-10.25, 4.99, 0.4], target: [-9.2524, 5.0597, 0.4056] },
  arcade: { position: [-9, 1.5, 3.75], target: [8, 1.8, 3.75] },
  upper: { position: [-9, 5, 3.5], target: [5, 2, 0] }
} satisfies Record<string, { position: readonly number[]; target: readonly number[] }>);

export type ReproView = keyof typeof REPRO_VIEWS;

export function createCourtyardScene(): { scene: Scene; meshes: number } {
  const scene = new Scene();
  const stone = material("Sandstone", [0.58, 0.5, 0.4], 0.85);
  const floor = material("Floor", [0.45, 0.42, 0.38], 0.9);
  const red = material("Red cloth", [0.6, 0.12, 0.1], 0.8);
  let meshes = 0;
  const add = (
    m: StandardMaterial,
    size: readonly [number, number, number],
    center: readonly [number, number, number],
    name: string
  ): void => {
    const mesh = Mesh.from(new BoxGeometry(size[0], size[1], size[2]), m);
    mesh.name = name;
    mesh.position.set(center[0], center[1], center[2]);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
    meshes++;
  };
  const LENGTH = 26; // x in [-13, 13]
  const ROOF = 3;
  const TOP = 9;
  add(floor, [LENGTH, 0.2, 10.8], [0, -0.1, 0], "Ground");
  for (const side of [1, -1]) {
    // Arcade roof slab (|z| 2.4..5.3) and the upper wall standing on its inner edge.
    add(stone, [LENGTH, 0.3, 2.9], [0, ROOF + 0.15, side * 3.85], `Arcade roof ${side}`);
    add(stone, [LENGTH, TOP - ROOF - 0.3, 0.4], [0, (TOP + ROOF + 0.3) / 2, side * 2.7], `Upper wall ${side}`);
    // Outer wall behind the arcade.
    add(stone, [LENGTH, TOP, 0.4], [0, TOP / 2, side * 5.2], `Outer wall ${side}`);
    // Pillars on the courtyard edge, 2.5 m apart.
    for (let x = -11.25; x <= 11.25; x += 2.5) {
      add(stone, [0.5, ROOF, 0.5], [x, ROOF / 2, side * 2.75], `Pillar ${side} ${x}`);
    }
  }
  // Closing end walls keep the courtyard a well, like Sponza.
  for (const end of [1, -1]) add(stone, [0.4, TOP, 10.8], [end * 13.2, TOP / 2, 0], `End wall ${end}`);
  // A coloured banner in the courtyard for visible colour bleeding.
  add(red, [6, 4, 0.1], [2, 5.5, 2.3], "Banner");
  return { scene, meshes };
}
