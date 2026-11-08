import { Scene, PointLight, type ParticipatingMediaVolume } from "../../../engine/src/index.ts";
import { terrainHeight } from "./terrain.mjs";

/** Scene inputs only. Terrain is loaded through the existing immutable release loader. */
export function createWeatherScene() {
  const scene = new Scene();
  const local: ParticipatingMediaVolume = {
    transform: {
      matrix: new Float32Array([3400, 0, 0, 0, 0, 450, 0, 0, 0, 0, 6200, 0, -600, 360, -6800, 1])
    },
    particle_spec: {
      scattering: [0.00023, 0.00025, 0.00027],
      extinction: [0.0003, 0.0003, 0.0003],
      g: 0.35,
      radius: 0.00001
    },
    fade_distance: 200,
    density: 0.24
  };
  // Optional diagnostic light, not present in default views. No fake beam mesh.
  const lamp = new PointLight();
  lamp.position.set(-600, terrainHeight(-600, -1600) + 30, -1600);
  lamp.color.set(1, 0.7, 0.36);
  lamp.intensity = 2000;
  lamp.distance = 900;
  lamp.casts_shadow = false;
  const fog = {
    enabled: false,
    visibilityKm: 70,
    baseHeight: 350,
    falloff: 0.004,
    g: 0.35,
    local: false,
    localDensity: 0.15,
    shadows: true,
    solar: true,
    localLights: false,
    scattering: [0.88, 0.93, 0.98],
    extinction: [1, 1, 1]
  };
  let localAttached = false,
    lampAttached = false;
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
      localLighting: fog.localLights,
      shadows: fog.shadows
    });
    local.density = fog.localDensity;
    local.particle_spec.g = fog.g;
    if (localAttached !== fog.local) {
      if (fog.local) scene.volumetrics.add(local);
      else scene.volumetrics.remove(local);
      localAttached = fog.local;
    }
    if (lampAttached !== fog.localLights) {
      if (fog.localLights) scene.add(lamp);
      else scene.remove(lamp);
      lampAttached = fog.localLights;
    }
  }
  return { scene, fog, applyFog, terrainHeight };
}
