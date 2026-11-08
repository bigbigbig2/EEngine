import {
  Scene,
  Mesh,
  BoxGeometry,
  StandardMaterial,
  DrawSide,
  TransparencyMode
} from "../../../engine/src/index.ts";
import { sphere, pane } from "../../shared/showcase-geometry.ts";

export const TRANSPARENCY_PRESETS = {
  gallery: "Glass Gallery",
  layers: "Layered Colors",
  crossing: "Crossing Surfaces",
  alpha: "High Alpha",
  stress: "Overdraw Stress"
} as const;
export type TransparencyPreset = keyof typeof TRANSPARENCY_PRESETS;
export const GALLERY_CAMERA = { position: [17, 10, 23], target: [0, 3.1, -1] } as const;

export function createTransparencyScene() {
  const scene = new Scene();
  scene.physical_environment.weather.configure({ enabled: false });
  const sunLength = Math.hypot(0.45, 0.65, 0.61);
  scene.physical_environment.setSun(
    [0.45 / sunLength, 0.65 / sunLength, 0.61 / sunLength],
    [1.474, 1.8504, 1.91198]
  );
  const box = new BoxGeometry(1, 1, 1);
  function material(name: string, rgb: readonly number[], roughness: number, metallic = 0) {
    const m = new StandardMaterial();
    m.name = name;
    m.diffuse_color.set(rgb[0]!, rgb[1]!, rgb[2]!, 1);
    m.roughness_factor = roughness;
    m.metallic_factor = metallic;
    return m;
  }
  const basalt = material("Honed charcoal stone", [0.055, 0.059, 0.057], 0.68);
  const ceramic = material("Warm white ceramic", [0.64, 0.61, 0.54], 0.7);
  const bronze = material("Brushed bronze", [0.48, 0.31, 0.16], 0.25, 0.85);
  const dark = material("Contrast ink", [0.012, 0.015, 0.016], 0.85);
  const metal = material("Polished steel", [0.72, 0.77, 0.8], 0.12, 1);
  const addBox = (name: string, p: readonly number[], scale: readonly number[], m: StandardMaterial) => {
    const mesh = Mesh.from(box, m);
    mesh.name = name;
    mesh.position.set(p[0]!, p[1]!, p[2]!);
    mesh.scale.set(scale[0]!, scale[1]!, scale[2]!);
    scene.add(mesh);
    return mesh;
  };
  addBox("Quiet architectural ground", [0, -0.85, 0], [1600, 0.2, 1600], basalt);
  addBox("Pavilion foundation", [0, -0.35, 0], [28, 0.7, 23], basalt);
  addBox("Ceramic exhibition floor", [0, 0.02, 0], [25, 0.08, 20], ceramic);
  addBox("Freestanding stone backdrop", [0, 4, -7], [25, 8, 0.45], basalt);
  addBox("Upper bronze reveal", [0, 8, -6.7], [25, 0.07, 0.1], bronze);
  addBox("Side wall", [-12, 2.5, -2], [0.4, 5, 10], basalt);
  for (let i = 0; i < 12; i++) {
    addBox(
      "Backlit contrast rhythm",
      [-10.8 + i * 1.95, 3.7, -6.72],
      [0.36, 6.3, 0.12],
      i % 2 ? ceramic : bronze
    );
  }
  for (const x of [-7.5, 0, 7.5]) {
    addBox("Monolithic exhibit plinth", [x, 0.65, 0], [5.6, 1.2, 6.5], basalt);
    addBox("Bronze plinth reveal", [x, 1.27, 0], [5.4, 0.06, 6.3], bronze);
  }
  addBox("Reflective foreground inset", [1, 0.09, 6.3], [13, 0.06, 3.5], metal);
  const ball = sphere();
  for (const [x, m] of [
    [-8, ceramic],
    [0, metal],
    [8, bronze]
  ] as const) {
    const mesh = Mesh.from(ball, m);
    mesh.position.set(x, 2.5, -1.5);
    mesh.scale.set(1.2, 1.2, 1.2);
    scene.add(mesh);
  }
  // Shared geometry and fixed material set. Presets select actual visible objects,
  // not alpha=0 fragments that still pay OIT/fragment costs.
  const palette = [
    [0.16, 0.52, 0.43],
    [0.7, 0.3, 0.14],
    [0.22, 0.38, 0.7],
    [0.6, 0.49, 0.22],
    [0.5, 0.2, 0.38],
    [0.25, 0.58, 0.64]
  ];
  const materials = palette.map((rgb, i) => {
    const m = material(`Alpha blend tint ${i}`, rgb, 0.16);
    m.transparency_mode = TransparencyMode.Transparent;
    m.draw_side = DrawSide.Double;
    m.diffuse_color.a = 0.38;
    return m;
  });
  const plane = pane();
  const panels = Array.from({ length: 32 }, (_, i) => {
    const mesh = Mesh.from(plane, materials[i % materials.length]!);
    mesh.name = `OIT panel ${i}`;
    mesh.castShadow = false; // BLEND does not cast transmissive sun shadows.
    return mesh;
  });
  const sculpture = Mesh.from(ball, materials[0]!);
  sculpture.name = "Alpha blend sphere (two visible surface layers)";
  sculpture.castShadow = false;
  sculpture.position.set(8, 3.6, 0);
  sculpture.scale.set(2.1, 2.1, 2.1);
  let attached: Mesh[] = [];
  const settings = {
    preset: "gallery" as TransparencyPreset,
    alpha: 0.38,
    layers: 8,
    roughness: 0.16,
    metallic: 0,
    moving: false
  };
  function setMaterial() {
    for (const m of materials) {
      m.diffuse_color.a = settings.alpha;
      m.roughness_factor = settings.roughness;
      m.metallic_factor = settings.metallic;
    }
  }
  function layout() {
    scene.remove(...attached);
    const count = settings.preset === "gallery" ? 6 : settings.layers;
    attached = panels.slice(0, count);
    for (const [i, mesh] of attached.entries()) {
      const gallery = settings.preset === "gallery";
      const cross = settings.preset === "crossing" || settings.preset === "alpha";
      const angle = gallery ? ((i % 3) - 1) * 0.32 : cross ? (i % 2 ? 1 : -1) * 0.72 : 0;
      mesh.position.set(
        gallery ? -8 + Math.floor(i / 3) * 7.5 + (i % 3) * 0.4 : cross ? ((i % 3) - 1) * 0.7 : 0,
        3.9,
        gallery ? 1.1 - (i % 3) * 0.85 : 2 - i * 0.19
      );
      mesh.scale.set(gallery ? 1.7 : 4.3, gallery ? 2.5 : 2.6, 1);
      mesh.quaternion.set(0, Math.sin(angle / 2), 0, Math.cos(angle / 2));
    }
    if (settings.preset === "gallery") attached.push(sculpture);
    scene.add(...attached);
  }
  function setPreset(preset: TransparencyPreset) {
    if (!(preset in TRANSPARENCY_PRESETS)) throw new Error("Unknown transparency preset");
    Object.assign(settings, {
      preset,
      alpha: preset === "alpha" ? 0.96 : preset === "stress" ? 0.22 : 0.38,
      layers: preset === "stress" ? 32 : 8,
      roughness: 0.16,
      metallic: 0,
      moving: false
    });
    setMaterial();
    layout();
  }
  setPreset("gallery");
  return {
    scene,
    settings,
    setPreset,
    setMaterial,
    layout,
    update(time: number) {
      if (!settings.moving) return;
      for (const [i, mesh] of attached.entries()) {
        const angle = Math.sin(time * 0.45 + i * 0.4) * 0.8;
        mesh.quaternion.set(0, Math.sin(angle / 2), 0, Math.cos(angle / 2));
      }
    },
    evidence: () => ({
      visibleBlendObjects: attached.length,
      activePanels: attached.filter((m) => m !== sculpture).length,
      nearLayers: 4,
      farTail: "weighted optical-depth accumulation",
      refractiveTransmission: false,
      transparentShadowCasting: false
    })
  };
}
