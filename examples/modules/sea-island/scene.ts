import { Scene, Mesh, BoxGeometry, StandardMaterial, TransparencyMode } from "../../../engine/src/index.ts";

function material(name: string, rgb: readonly [number, number, number], roughness: number) {
  const m = new StandardMaterial();
  m.name = name;
  m.diffuse_color.set(rgb[0], rgb[1], rgb[2], 1);
  m.roughness_factor = roughness;
  m.metallic_factor = 0;
  return m;
}

/** Scene inputs. The island, cliffs, seabed, rocks and vegetation come from the
 * offline release (prepare.mjs). Step 4 low-cost water: one large alpha-blended
 * plane over the cooked seabed (shallows show sand, depth darkens through the
 * seabed albedo), sky/IBL specular on the plane, and an opaque abyss floor below
 * the seabed's outer edge. No waves, refraction or absorption model yet (step 6). */
export function createSeaIslandScene() {
  const scene = new Scene();
  const box = new BoxGeometry(1, 1, 1);

  const water = material("Sea surface", [0.02, 0.1, 0.12], 0.04);
  water.transparency_mode = TransparencyMode.Transparent;
  water.diffuse_color.a = 0.62;
  const sea = Mesh.from(box, water);
  sea.name = "Sea surface";
  sea.position.set(0, -0.02, 0);
  sea.scale.set(60000, 0.04, 60000);
  sea.castShadow = false;

  const abyss = Mesh.from(box, material("Abyss floor", [0.01, 0.03, 0.05], 0.9));
  abyss.name = "Abyss floor";
  abyss.position.set(0, -80, 0);
  abyss.scale.set(60000, 1, 60000);
  abyss.castShadow = false;

  scene.add(sea, abyss);

  const fog = {
    enabled: true,
    visibilityKm: 45,
    baseHeight: 0,
    falloff: 0.006,
    g: 0.55,
    shadows: true,
    solar: true,
    scattering: [0.9, 0.94, 0.98] as [number, number, number],
    extinction: [1, 1, 1] as [number, number, number]
  };
  function applyFog() {
    const beta = 3.912 / (fog.visibilityKm * 1000);
    scene.volumetrics.configureHeight({
      enabled: fog.enabled,
      scattering: fog.scattering.map((c) => c * beta) as [number, number, number],
      extinction: fog.extinction.map((c) => c * beta) as [number, number, number],
      baseHeight: fog.baseHeight,
      heightFalloff: fog.falloff,
      maxDistance: 18000,
      g: fog.g,
      solarLighting: fog.solar,
      localLighting: false,
      shadows: fog.shadows
    });
  }
  /** Diagnostic: opaque water skips layered OIT entirely. */
  function setWaterTransparent(transparent: boolean) {
    water.transparency_mode = transparent ? TransparencyMode.Transparent : TransparencyMode.Opaque;
    water.diffuse_color.a = transparent ? 0.62 : 1;
  }
  return { scene, fog, applyFog, sea, water, setWaterTransparent };
}
