import { Mesh } from "../../../engine/src/index.ts";
import { runExampleApp } from "../../shared/example-app.ts";
import { createBasicCubeScene } from "./scene.ts";

/**
 * EEngine Quickstart · Minimal OpenPBR Baseline (`preset: "minimal"`).
 * Demonstrates the canonical minimal entry: build geometry, return Scene, pass `preset: "minimal"`.
 */
runExampleApp({
  id: "hello-cube",
  title: "Hello Cube · 最小管线范例",
  mode: "procedural",
  renderer: { preset: "minimal" },
  camera: {
    near: 0.05,
    far: 100,
    fovDegrees: 45,
    position: [8.5, 6.2, 9.5],
    target: [0, 0.8, 0]
  },
  controls: {
    kind: "orbit",
    enableDamping: true,
    dampingFactor: 0.08,
    minDistance: 4.5,
    maxDistance: 24
  },
  panel: {
    subtitle: "Minimal OpenPBR Baseline",
    nativeBaseline: true,
    modules: []
  },
  setup({ panel }) {
    const { scene, cube, metadata } = createBasicCubeScene();

    let extra: Mesh | undefined;
    if (panel) {
      const folder = panel.group("场景", "示例操作", true);
      const stateNote = panel.note(folder, `${metadata.instances} meshes · ${metadata.triangles} triangles`);
      panel.action(folder, "移动立方体", () => {
        cube.position.x = cube.position.x === 0 ? 1.5 : 0;
      });
      panel.action(folder, "增减共享几何实例", () => {
        if (extra) {
          scene.remove(extra);
          extra = undefined;
        } else {
          extra = new Mesh(cube.geometry, cube.material);
          extra.position.set(-2.5, 1, 0);
          scene.add(extra);
        }
        stateNote.textContent = `${extra ? 3 : 2} meshes · shared immutable geometry`;
      });
    }

    return {
      scene,
      framing: () => ({ center: [0, 0.8, 0], radius: 4.5 })
    };
  }
});
