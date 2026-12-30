import { ATMOSPHERE_LUMINANCE_SCALE } from "../../engine/src/render/environment/PhysicalEnvironmentState.ts";
import type { QuadraticSmoothProfile } from "../../engine/src/light/InternalLightRadiometry.ts";

export type Vec3 = readonly [number, number, number];

/**
 * First-principles SI radiometric unit conversion from EEngine's EV100-normalized Hillaire
 * physical atmosphere (`1 unit = 1 / ATMOSPHERE_LUMINANCE_SCALE ≈ 75,717.3 cd/m² or lux`)
 * to Blender Cycles `ShaderNodeTexSky` (`SINGLE_SCATTERING`/`NISHITA`/`MULTIPLE_SCATTERING`),
 * which outputs radiometric W/(sr·m²) / W/m² (`1 unit = 683 cd/m² or lux`, matching all other
 * Blender lights & HDR environment maps imported 1:1 into EEngine).
 */
export const BLENDER_PHYSICAL_SKY_UNIT_SCALE = 1 / (683 * ATMOSPHERE_LUMINANCE_SCALE);

interface BlenderCameraMeta {
  readonly id: string;
  readonly label: string;
  readonly active: boolean;
  readonly position: Vec3;
  readonly target: Vec3;
  readonly fovDegrees: number;
  readonly near: number;
  readonly far: number;
  readonly projection?: string;
  readonly sensorFit?: string;
  readonly shift?: readonly [number, number];
  readonly shiftNdc?: readonly [number, number];
  readonly up?: Vec3;
  readonly dof?: boolean;
}

interface BlenderLightMeta {
  readonly name: string;
  readonly type: "point" | "spot" | "rect";
  readonly position: Vec3;
  readonly direction?: Vec3;
  readonly right?: Vec3;
  readonly up?: Vec3;
  readonly width?: number;
  readonly height?: number;
  readonly color: Vec3;
  readonly intensity: number;
  readonly angle?: number;
  readonly penumbra?: number;
  readonly castsShadow?: boolean;
  readonly radius?: number;
  readonly radiometricFalloff?: QuadraticSmoothProfile;
}

export interface BlenderSceneMeta {
  readonly resolution: readonly [number, number];
  readonly pixelAspect?: readonly [number, number];
  readonly unitScale?: number;
  readonly sourceIssues?: readonly string[];
  /** Private exact authored material input; C may only admit a complete transport implementation. */
  readonly directionalPortalProfiles?: readonly unknown[];
  readonly authoredPortalBinding?: import("./authored-portal-plan.ts").PortalProductBinding;
  readonly sourceMaterialContracts?: readonly import("./source-material-plan.ts").SourceMaterialEnvelope[];
  readonly sourceMaterialBinding?: import("./source-material-plan.ts").SourceMaterialBinding;
  readonly authoredHeightProducts?: readonly import("./source-material-plan.ts").AuthoredHeightProduct[];
  readonly cook?: {readonly source?: {readonly sha256?:string}};
  readonly viewSettings?: { viewTransform: string; look: string; gamma: number; exposure: number };
  readonly sceneId: string;
  readonly blendFile: string;
  readonly blenderVersion?: string;
  readonly sun?: {
    readonly name: string;
    readonly directionToSun: Vec3;
    readonly color: Vec3;
    readonly energy: number;
    readonly angularDiameter?: number;
  } | null;
  readonly world?: {
    readonly kind: string;
    readonly file?: string;
    readonly color?: Vec3;
    readonly strength?: number;
    readonly skyType?: string;
    readonly bgStrength?: number;
    readonly sunIntensity?: number;
    readonly directionToSun?: Vec3;
    readonly sunElevationDeg?: number;
    readonly sunRotationDeg?: number;
  };
  readonly lights: readonly BlenderLightMeta[];
  readonly cameras: readonly BlenderCameraMeta[];
  readonly exportStats?: {
    readonly uniqueMeshes: number;
    readonly exportedInstances: number;
    readonly exportedTriangles: number;
    readonly glbBytes: number;
  };
}

function radiance(color: Vec3, strength: number): Vec3 {
  const rgb = color.map(channel => channel * strength);
  if (rgb.length !== 3 || !rgb.every(value => Number.isFinite(value) && value >= 0) || strength < 0) {
    throw new RangeError("Invalid source radiometry");
  }
  return [rgb[0]!, rgb[1]!, rgb[2]!];
}

export function sourceFrame(info: BlenderSceneMeta, width: number, height: number) {
  const [pixelWidth, pixelHeight] = info.pixelAspect ?? [1, 1];
  const [sourceWidth, sourceHeight] = info.resolution;
  if (![sourceWidth, sourceHeight, pixelWidth, pixelHeight].every(value => Number.isFinite(value) && value > 0)) {
    throw new RangeError("Invalid source gate");
  }
  const aspect = sourceWidth * pixelWidth / (sourceHeight * pixelHeight);
  return { aspect, width: Math.max(1, Math.round(Math.min(width, height * aspect))),
    height: Math.max(1, Math.round(Math.min(height, width / aspect))) };
}

export function sourceCamera(info: BlenderSceneMeta, id: string) {
  const view = info.cameras.find(camera => camera.id === id);
  if (!view || !(view.near > 0 && view.far > view.near && view.fovDegrees > 0 && view.fovDegrees < 180)) {
    throw new Error("Invalid source camera: " + id);
  }
  if (view.projection && view.projection !== "PERSP") throw new Error("Unsupported projection: " + view.projection);
  const differences = ["infinite-reverse-z-far"];
  if (!view.up || !view.shift) differences.push("legacy-pose-unverified");
  if (view.dof) differences.push("source-dof");
  if (view.up) {
    const forwardX = view.target[0] - view.position[0];
    const forwardZ = view.target[2] - view.position[2];
    if (view.up[1] < 0 || Math.abs(forwardZ * view.up[0] - forwardX * view.up[2]) > 1e-6) differences.push("roll");
  }
  const [sw, sh] = info.resolution ?? [16, 9];
  const [pw, ph] = info.pixelAspect ?? [1, 1];
  const aspect = (sw * pw) / Math.max(1e-6, sh * ph);
  let shiftNdc: readonly [number, number] = [0, 0];
  if (view.shiftNdc && view.shiftNdc.length === 2 && view.shiftNdc.every(Number.isFinite)) {
    shiftNdc = [view.shiftNdc[0]!, view.shiftNdc[1]!];
  } else if (view.shift && view.shift.length === 2 && view.shift.every(Number.isFinite)) {
    const fit = view.sensorFit ?? "AUTO";
    const verticalFit = fit === "VERTICAL" || (fit === "AUTO" && aspect < 1);
    shiftNdc = verticalFit
      ? [(2 * view.shift[0]!) / aspect, 2 * view.shift[1]!]
      : [2 * view.shift[0]!, 2 * view.shift[1]! * aspect];
  }
  return { view, shiftNdc, differences };
}

export function sourceLighting(info: BlenderSceneMeta) {
  const differences = [...(info.sourceIssues ?? ["legacy-export-unverified"])];
  if (info.unitScale !== 1) differences.push("unit-scale-unverified");
  const world = info.world;
  const envFile = world?.kind === "environment-map" && world.file ? world.file : null;
  const envStrength = world?.kind === "environment-map" ? (world.strength ?? 1) : 1;
  const sky = world?.kind === "physical-sky" && (world.bgStrength ?? 1) > 0;
  let background: Vec3 | null = null;
  if (!sky && !envFile) {
    if (world?.kind === "background" && world.color && world.strength !== undefined) {
      background = radiance(world.color, world.strength);
    } else if (world?.kind === "physical-sky" && world.bgStrength === 0) {
      background = [0, 0, 0];
    } else throw new Error("Unsupported or missing world; export the source environment first");
    if (background.some(value => value > 65504)) throw new RangeError("World exceeds RGBA16F");
  } else if (sky) {
    differences.push("sky-proxy:" + world.skyType, "coupled-atmospheric-sun");
  }
  if (info.sun) differences.push("sun-disc-profile");
  const isBlenderPhysicalSky =
    sky && (world.skyType === "SINGLE_SCATTERING" || world.skyType === "NISHITA" || world.skyType === "MULTIPLE_SCATTERING");
  let skyDirection = sky ? world.directionToSun : undefined;
  if (
    isBlenderPhysicalSky &&
    Number.isFinite(world.sunElevationDeg) &&
    Number.isFinite(world.sunRotationDeg)
  ) {
    // Blender Cycles Nishita/Single-Scattering azimuth: 0° = +Y (North), 90° = +X (East), 180° = -Y (South).
    // Converted to EEngine Y-up via b2e_vec(x, y, z) = (x, z, -y).
    const elev = (world.sunElevationDeg! * Math.PI) / 180;
    const rot = (world.sunRotationDeg! * Math.PI) / 180;
    const cosE = Math.cos(elev);
    const sx = Math.sin(rot) * cosE;
    const sy = Math.sin(elev);
    const sz = -Math.cos(rot) * cosE;
    const inv = 1 / (Math.hypot(sx, sy, sz) || 1);
    skyDirection = [sx * inv, sy * inv, sz * inv];
  }
  const direction = info.sun?.directionToSun ?? skyDirection;
  if (sky && !direction) throw new Error("Missing sky direction");
  const direct = info.sun ? radiance(info.sun.color, info.sun.energy) : null;
  const skyUnitScale = isBlenderPhysicalSky ? BLENDER_PHYSICAL_SKY_UNIT_SCALE : 1;
  const skySunScale = sky ? (world.sunIntensity ?? 1) * (world.bgStrength ?? 1) * skyUnitScale : 0;
  if (!Number.isFinite(skySunScale) || skySunScale < 0) throw new RangeError("Invalid sky intensity");
  if (!Number.isFinite(envStrength) || envStrength < 0) throw new RangeError("Invalid environment strength");
  const sunAngularDiameter =
    info.sun && Number.isFinite(info.sun.angularDiameter) && info.sun.angularDiameter! > 0
      ? info.sun.angularDiameter!
      : undefined;
  return { background, envFile, envStrength, direction, direct, sunAngularDiameter, skySunScale, differences, sourceDisplay: "offline-only", viewSettings: info.viewSettings };
}
