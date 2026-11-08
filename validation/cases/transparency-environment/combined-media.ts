import {
  PointLight,
  SpotLight,
  type Scene,
  type ParticipatingMediaVolume
} from "../../../engine/src/index.ts";

export type AtmosphereLook = "morning" | "clear" | "shafts";
export type FogTint = "pearl" | "blue" | "amber";
const FOG_TINTS: Record<FogTint, readonly [number, number, number]> = {
  pearl: [0.88, 0.93, 1],
  blue: [0.48, 0.73, 1],
  amber: [1, 0.72, 0.4]
};

/** Example inputs only: real M4 Scene volumes and ordinary lights, no fake beam meshes. */
export function createValleyMedia(scene: Scene) {
  const settings = {
    heightEnabled: true,
    visibilityKm: 18,
    baseHeight: 5,
    falloff: 0.005,
    anisotropy: 0.55,
    maxDistance: 6000,
    localEnabled: true,
    localDensity: 0.7,
    localHeight: 75,
    localZ: -190,
    tint: "pearl" as FogTint,
    localLights: false,
    shadows: true,
    lampPower: 1
  };
  const makeVolume = (x: number, z: number, width: number, depth: number): ParticipatingMediaVolume => ({
    transform: { matrix: new Float32Array([width, 0, 0, 0, 0, 180, 0, 0, 0, 0, depth, 0, x, 42, z, 1]) },
    particle_spec: { scattering: [0, 0, 0], extinction: [0, 0, 0], g: 0.35, radius: 0.00001 },
    fade_distance: 25,
    density: settings.localDensity
  });
  const volumes = [makeVolume(-100, -135, 320, 270), makeVolume(30, -290, 500, 420)];
  const spot = new SpotLight();
  spot.name = "Gallery amber volumetric spotlight";
  spot.color.set(1, 0.73, 0.4);
  spot.position.set(-120, 93, -85);
  spot.lookAt({ x: 50, y: 25, z: -170 });
  spot.angle = Math.PI / 7;
  spot.penumbra = 0.5;
  spot.distance = 450;
  spot.radius = 2;
  spot.casts_shadow = false;
  const point = new PointLight();
  point.name = "Gallery cool fill";
  point.color.set(0.36, 0.67, 1);
  point.position.set(130, 48, -115);
  point.distance = 250;
  point.radius = 3;
  point.casts_shadow = false;
  let attached = false;
  let volumesAttached = false;
  let lightsAttached = false;
  function apply(): void {
    const beta = 3.912 / (settings.visibilityKm * 1000);
    scene.volumetrics.configureHeight({
      enabled: settings.heightEnabled,
      scattering: [beta * 0.88, beta * 0.92, beta * 0.98],
      extinction: [beta, beta, beta],
      baseHeight: settings.baseHeight,
      heightFalloff: settings.falloff,
      maxDistance: settings.maxDistance,
      g: settings.anisotropy,
      solarLighting: true,
      localLighting: settings.localLights,
      shadows: settings.shadows
    });
    const tint = FOG_TINTS[settings.tint];
    for (let i = 0; i < volumes.length; i++) {
      const volume = volumes[i]!;
      const color = i === 0 ? tint : [tint[0] * 0.82, tint[1] * 0.94, tint[2]];
      volume.particle_spec.scattering = color.map((c) => c * 0.00095);
      volume.particle_spec.extinction = [0.0012, 0.0012, 0.0012];
      volume.density = settings.localDensity;
      volume.particle_spec.g = settings.anisotropy;
      volume.transform.matrix[13] = settings.localHeight;
      volume.transform.matrix[14] = settings.localZ - i * 80;
    }
    if (attached && settings.localEnabled !== volumesAttached) {
      for (const volume of volumes) {
        if (settings.localEnabled) {
          scene.volumetrics.add(volume);
        } else {
          scene.volumetrics.remove(volume);
        }
      }
      volumesAttached = settings.localEnabled;
    }
    if (attached && settings.localLights !== lightsAttached) {
      if (settings.localLights) {
        scene.add(spot, point);
      } else {
        scene.remove(spot, point);
      }
      lightsAttached = settings.localLights;
    }
    spot.intensity = 14000 * settings.lampPower;
    point.intensity = 300 * settings.lampPower;
  }
  apply();
  return {
    settings,
    apply,
    attach() {
      attached = true;
      apply();
    },
    setLook(look: AtmosphereLook) {
      Object.assign(
        settings,
        look === "clear"
          ? { heightEnabled: false, localEnabled: false, localLights: false, shadows: false }
          : look === "shafts"
            ? {
                heightEnabled: true,
                localEnabled: true,
                localLights: false,
                shadows: true,
                visibilityKm: 30,
                falloff: 0.006,
                localDensity: 0.8,
                lampPower: 1,
                tint: "pearl",
                anisotropy: 0.5
              }
            : {
                heightEnabled: true,
                localEnabled: true,
                localLights: false,
                shadows: true,
                visibilityKm: 18,
                falloff: 0.005,
                localDensity: 0.7,
                lampPower: 1,
                tint: "pearl",
                anisotropy: 0.55
              }
      );
      apply();
    }
  };
}
