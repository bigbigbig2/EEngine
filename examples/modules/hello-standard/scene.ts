import {
  createBeveledBoxPart,
  createCylinderPart,
  finalizeProceduralGeometry,
  Mesh,
  Node3D,
  RectAreaLight,
  Scene,
  SpotLight,
  StandardMaterial,
  type ProceduralPart,
  type Vec3Tuple
} from "../../../engine/src/index.ts";
import type { ExampleCameraView } from "../../shared/example-app.ts";
import {
  createBeveledRingPart,
  createSculpturalTorusGeometry,
  createSmoothSpherePart,
  createTrackSpotFixtureGeometry,
  loadAtriumMaterialsFromRelease,
  type AtriumMaterialReleaseInfo
} from "./procedural-assets.ts";

export const HELLO_STANDARD_VIEWS: Readonly<Record<string, ExampleCameraView>> = Object.freeze({
  atrium: {
    label: "1 · 清水石材中庭全景（标准全栈 · 天窗光影与水镜）",
    position: [-4.15, 2.25, 9.4],
    target: [0.65, 3.45, -5.4],
    fovDegrees: 46
  },
  sculpture: {
    label: "2 · 光之墙与悬浮动态青铜雕塑（0.67× TSR + 水面 SSSR）",
    position: [3.2, 1.52, 1.0],
    target: [-0.35, 2.75, -8.2],
    fovDegrees: 40
  },
  mezzanine: {
    label: "3 · 二层悬挑回廊俯瞰（玻璃护栏、格栅天窗与悬浮阶梯）",
    position: [6.45, 6.25, 0.25],
    target: [-2.4, 2.45, -5.8],
    fovDegrees: 46
  },
  crystal: {
    label: "4 · 光学水晶棱柱、绯红清漆与胡桃木格栅（近景材质）",
    position: [-1.45, 1.55, 2.85],
    target: [-5.65, 1.32, -1.25],
    fovDegrees: 38
  },
  dusk: {
    label: "5 · 蓝调暮色美术馆（建筑洗墙面光 + 悬浮石阶 + 局部 PCSS）",
    position: [2.85, 2.15, 9.2],
    target: [0.35, 2.85, -4.4],
    fovDegrees: 46
  }
});

/** Sets a Node3D quaternion from intrinsic YXZ Euler angles (radians). */
function setEulerYXZ(node: Node3D, rx: number, ry: number, rz: number): void {
  const cx = Math.cos(rx * 0.5), sx = Math.sin(rx * 0.5);
  const cy = Math.cos(ry * 0.5), sy = Math.sin(ry * 0.5);
  const cz = Math.cos(rz * 0.5), sz = Math.sin(rz * 0.5);
  node.quaternion.set(
    sx * cy * cz + cx * sy * sz,
    cx * sy * cz - sx * cy * sz,
    cx * cy * sz - sx * sy * cz,
    cx * cy * cz + sx * sy * sz
  );
}

/**
 * Orients a Node3D (such as SpotLight, RectAreaLight, or track fixture) so its local +Z axis
 * points cleanly from `from` toward `to` with +Y aligned as close as possible to `upHint`.
 */
function aimNodePlusZ(
  node: Node3D,
  from: Vec3Tuple,
  to: Vec3Tuple,
  upHint: Vec3Tuple = [0, 1, 0]
): void {
  let fx = to[0] - from[0];
  let fy = to[1] - from[1];
  let fz = to[2] - from[2];
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl;
  fy /= fl;
  fz /= fl;

  // right = normalize(cross(upHint, forward)) for right-handed basis (R, U, F) with det = +1
  let rx = upHint[1] * fz - upHint[2] * fy;
  let ry = upHint[2] * fx - upHint[0] * fz;
  let rz = upHint[0] * fy - upHint[1] * fx;
  let rl = Math.hypot(rx, ry, rz);
  if (rl < 1e-4) {
    // Fallback up hint when aiming nearly vertically
    rx = 0 * fz - 1 * fy;
    ry = 1 * fx - 0 * fz;
    rz = 0 * fy - 0 * fx;
    rl = Math.hypot(rx, ry, rz) || 1;
  }
  rx /= rl;
  ry /= rl;
  rz /= rl;

  const ux = fy * rz - fz * ry;
  const uy = fz * rx - fx * rz;
  const uz = fx * ry - fy * rx;

  // Rotation matrix columns are R=(rx,ry,rz), U=(ux,uy,uz), F=(fx,fy,fz)
  const m00 = rx, m01 = ux, m02 = fx;
  const m10 = ry, m11 = uy, m12 = fy;
  const m20 = rz, m21 = uz, m22 = fz;
  const trace = m00 + m11 + m22;
  let qw: number, qx: number, qy: number, qz: number;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1.0) * 2;
    qw = 0.25 * s;
    qx = (m21 - m12) / s;
    qy = (m02 - m20) / s;
    qz = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1.0 + m00 - m11 - m22) * 2;
    qw = (m21 - m12) / s;
    qx = 0.25 * s;
    qy = (m01 + m10) / s;
    qz = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(1.0 + m11 - m00 - m22) * 2;
    qw = (m02 - m20) / s;
    qx = (m01 + m10) / s;
    qy = 0.25 * s;
    qz = (m12 + m21) / s;
  } else {
    const s = Math.sqrt(1.0 + m22 - m00 - m11) * 2;
    qw = (m10 - m01) / s;
    qx = (m02 + m20) / s;
    qy = (m12 + m21) / s;
    qz = 0.25 * s;
  }
  node.quaternion.set(qx, qy, qz, qw);
}

/** Canonical Hillaire 2020 top-of-atmosphere solar irradiance ratio. */
const HILLAIRE_SUN_BASE: readonly [number, number, number] = [1.474, 1.8504, 1.91198];

export interface HelloStandardSceneOptions {
  readonly releaseUrl?: string;
  readonly signal?: AbortSignal;
}

export interface HelloStandardSceneHandle {
  readonly scene: Scene;
  readonly updateAnimation: (elapsedSeconds: number, animateSculpture: boolean) => void;
  readonly setSunAngles: (elevationDeg: number, azimuthDeg: number) => void;
  readonly setClouds: (enabled: boolean, coverage: number) => void;
  readonly bakeSummary: { readonly bakeMs: number; readonly textureCount: number };
  readonly releaseSummary: AtriumMaterialReleaseInfo;
  readonly dispose: () => Promise<void>;
}

/**
 * Builds "Atelier Lumière" — a 360° fully enclosed modernist architectural museum atrium inspired
 * by Tadao Ando & Peter Zumthor's Therme Vals, engineered specifically for EEngine's calibrated
 * `preset: "standard"` pipeline:
 * - Prebaked offline AssetRelease PBR materials (board-formed cast concrete, honed Vals quartzite
 *   ashlar slabs, oiled smoked-walnut acoustic slats, dark basalt coping, warm clay plaster) with
 *   zero online procedural GPU bake or readback on startup
 * - Floating Tadao Ando "Light Wall" backed by an open perimeter skylight light-chamber (multi-bounce GI)
 * - 18-blade angled architectural skylight louvers casting crisp diagonal sunbeams & framing azure sky
 * - Two-story cantilevered mezzanine gallery with frameless low-iron glass balustrades & 20-tread
 *   cantilevered limestone floating staircase
 * - Sunken black-mirror reflecting canal with asymmetric floating stepping stones & recessed cove lights
 * - Suspended kinetic brushed-bronze & mirror-steel modernist pendulum sculpture (0.67× TSR thin edges)
 * - Optical crystal prism monoliths (solid-glass refraction & dispersion) + deep oxblood clearcoat torus
 * - Motivated Heitz LTC RectAreaLight linear architectural wall-washers + local VSM soft-pcss SpotLights
 */
export async function createHelloStandardScene(
  options?: HelloStandardSceneOptions
): Promise<HelloStandardSceneHandle> {
  const scene = new Scene();
  const mats = await loadAtriumMaterialsFromRelease(options?.releaseUrl, options?.signal);
  const releaseSummary = mats.release;
  if (!releaseSummary) {
    await mats.dispose?.();
    throw new Error("hello-standard scene requires an authenticated offline material release");
  }

  const addBox = (
    name: string,
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number,
    mat: StandardMaterial,
    bevel = 0.014,
    uvScale = 1.0,
    rot?: Vec3Tuple
  ): Mesh => {
    const mesh = Mesh.from(
      finalizeProceduralGeometry(`al-${name}`, createBeveledBoxPart(w, h, d, bevel, { uvScale, edgeWear: 0.1 })),
      mat
    );
    mesh.name = name;
    mesh.position.set(x, y, z);
    if (rot) setEulerYXZ(mesh, rot[0], rot[1], rot[2]);
    scene.add(mesh);
    return mesh;
  };

  // ==========================================================================
  // 1. Honed Vals Quartzite Court Deck & Sunken Black-Mirror Reflecting Canal
  // ==========================================================================
  // 4 watertight deck segments around canal recess X∈[-2.8, +2.8], Z∈[-10.0, +4.4] (top Y = 0.00)
  addBox("floor-west-promenade", 7.2, 0.36, 26.8, -6.4, -0.18, -1.4, mats.valsStoneFloor, 0.008);
  addBox("floor-east-promenade", 7.2, 0.36, 26.8, 6.4, -0.18, -1.4, mats.valsStoneFloor, 0.008);
  addBox("floor-south-court", 5.6, 0.36, 7.6, 0, -0.18, 8.2, mats.valsStoneFloor, 0.008);
  addBox("floor-north-lightwell", 5.6, 0.36, 4.8, 0, -0.18, -12.4, mats.valsStoneFloor, 0.008);

  // Recessed black-basalt canal basin & calm dark mirror water (water surface at Y = -0.05)
  addBox("canal-basin-floor", 5.76, 0.14, 14.56, 0, -0.30, -2.8, mats.darkBasalt, 0.004);
  addBox("canal-wall-west", 0.12, 0.32, 14.56, -2.84, -0.16, -2.8, mats.darkBasalt, 0.004);
  addBox("canal-wall-east", 0.12, 0.32, 14.56, 2.84, -0.16, -2.8, mats.darkBasalt, 0.004);
  addBox("canal-wall-north", 5.76, 0.32, 0.12, 0, -0.16, -10.04, mats.darkBasalt, 0.004);
  addBox("canal-wall-south", 5.76, 0.32, 0.12, 0, -0.16, 4.44, mats.darkBasalt, 0.004);
  addBox("canal-mirror-water", 5.58, 0.08, 14.38, 0, -0.09, -2.8, mats.canalWater, 0.002);

  // Flush dark-basalt perimeter coping + hairline brushed-bronze water-edge trim
  addBox("canal-coping-west", 0.22, 0.024, 14.84, -2.91, 0.012, -2.8, mats.darkBasalt, 0.004);
  addBox("canal-coping-east", 0.22, 0.024, 14.84, 2.91, 0.012, -2.8, mats.darkBasalt, 0.004);
  addBox("canal-coping-north", 6.04, 0.024, 0.22, 0, 0.012, -10.11, mats.darkBasalt, 0.004);
  addBox("canal-coping-south", 6.04, 0.024, 0.22, 0, 0.012, 4.51, mats.darkBasalt, 0.004);
  addBox("canal-bronze-inlay-w", 0.025, 0.026, 14.44, -2.80, 0.013, -2.8, mats.brushedBronze, 0.002);
  addBox("canal-bronze-inlay-e", 0.025, 0.026, 14.44, 2.80, 0.013, -2.8, mats.brushedBronze, 0.002);

  // Asymmetric cantilevered honed-limestone stepping slabs floating over the canal + warm under-glow strips
  const steppingSlabs: readonly { x: number; z: number; w: number; d: number }[] = [
    { x: -1.15, z: 3.15, w: 2.35, d: 0.92 },
    { x: 0.55, z: 1.75, w: 2.55, d: 0.92 },
    { x: -0.65, z: 0.35, w: 2.25, d: 0.92 },
    // Dramatic full-span minimalist bridge slab crossing the mid-canal
    { x: 0.0, z: -4.25, w: 5.38, d: 1.32 }
  ];
  for (let i = 0; i < steppingSlabs.length; i++) {
    const s = steppingSlabs[i]!;
    addBox(`canal-step-pier-${i}`, s.w - 0.52, 0.24, s.d - 0.42, s.x, -0.14, s.z, mats.darkBasalt, 0.004);
    addBox(`canal-step-slab-${i}`, s.w, 0.095, s.d, s.x, 0.032, s.z, mats.flutedLimestone, 0.010);
    // Recessed smooth continuous warm architectural cove tucked cleanly under each stepping slab overhang
    addBox(`canal-step-glow-${i}`, s.w - 0.24, 0.028, 0.045, s.x, -0.022, s.z + s.d * 0.5 - 0.06, mats.warmLinearDiffuser, 0.003);
  }

  // Submerged dark basalt reflection island directly under the North kinetic sculpture
  addBox("sculpture-canal-island", 2.35, 0.26, 2.35, 0, -0.14, -7.45, mats.darkBasalt, 0.008);
  addBox("sculpture-island-trim-n", 2.40, 0.016, 0.035, 0, -0.004, -8.62, mats.brushedBronze, 0.002);
  addBox("sculpture-island-trim-s", 2.40, 0.016, 0.035, 0, -0.004, -6.28, mats.brushedBronze, 0.002);
  addBox("sculpture-island-trim-w", 0.035, 0.016, 2.40, -1.175, -0.004, -7.45, mats.brushedBronze, 0.002);
  addBox("sculpture-island-trim-e", 0.035, 0.016, 2.40, 1.175, -0.004, -7.45, mats.brushedBronze, 0.002);

  // ==========================================================================
  // 2. 360° Watertight Board-Formed Concrete Enclosure & Tadao Ando Light Wall
  // ==========================================================================
  // Outer structural enclosure shell (zero exterior void leaks from any angle or reflection!)
  addBox("shell-north-back-wall", 20.6, 11.4, 0.55, 0, 5.55, -14.55, mats.archConcrete, 0.012);
  addBox("shell-south-back-wall", 20.6, 11.4, 0.55, 0, 5.55, 11.85, mats.archConcrete, 0.012);
  addBox("shell-west-outer-wall", 0.55, 11.4, 26.8, -9.85, 5.55, -1.35, mats.archConcrete, 0.012);
  addBox("shell-east-outer-wall", 0.55, 11.4, 26.8, 9.85, 5.55, -1.35, mats.archConcrete, 0.012);

  // Recessed architectural dark-gunmetal floor shadow-gap reveal strips along perimeter walls
  addBox("shadow-gap-west", 0.08, 0.055, 25.8, -9.54, 0.028, -1.35, mats.darkGunmetal, 0.002);
  addBox("shadow-gap-east", 0.08, 0.055, 25.8, 9.54, 0.028, -1.35, mats.darkGunmetal, 0.002);
  addBox("shadow-gap-south", 19.2, 0.055, 0.08, 0, 0.028, 11.54, mats.darkGunmetal, 0.002);

  // Monumental Floating Tadao Ando "Light Wall" (Z = -11.35, levitating 0.42 m above floor, flanked by vertical light slits!)
  addBox("north-light-wall-monolith", 10.6, 8.85, 0.54, 0, 4.845, -11.35, mats.archConcrete, 0.018);
  addBox("north-light-wall-pier-w", 0.42, 0.44, 0.44, -3.55, 0.21, -11.35, mats.darkBasalt, 0.006);
  addBox("north-light-wall-pier-e", 0.42, 0.44, 0.44, 3.55, 0.21, -11.35, mats.darkBasalt, 0.006);
  // Hairline bronze reveal bands framing the vertical edges of the floating concrete monolith
  addBox("north-light-wall-trim-w", 0.035, 8.85, 0.56, -5.31, 4.845, -11.35, mats.brushedBronze, 0.003);
  addBox("north-light-wall-trim-e", 0.035, 8.85, 0.56, 5.31, 4.845, -11.35, mats.brushedBronze, 0.003);
  addBox("north-light-wall-trim-b", 10.64, 0.035, 0.56, 0, 0.42, -11.35, mats.brushedBronze, 0.003);
  // Concealed warm architectural linear wash diffuser behind bottom of Light Wall (casts subtle glow on rear wall)
  addBox("north-rear-uplight-diffuser", 9.6, 0.03, 0.14, 0, 0.03, -12.45, mats.warmLinearDiffuser, 0.004);

  // South wall architectural walnut baffle paneling + subtle recessed gallery cornice (beautiful reflections in water!)
  const southSlats: ProceduralPart[] = [];
  for (let i = 0; i < 34; i++) {
    const sx = -8.25 + i * 0.5;
    southSlats.push(
      createBeveledBoxPart(0.065, 8.4, 0.16, 0.005, {
        transform: { position: [sx, 4.4, 11.48] }
      })
    );
  }
  const southSlatsMesh = Mesh.from(finalizeProceduralGeometry("al-south-walnut-slats", southSlats), mats.smokedWalnut);
  southSlatsMesh.name = "south-wall-walnut-slats";
  scene.add(southSlatsMesh);
  addBox("south-wall-backing", 17.6, 8.5, 0.06, 0, 4.4, 11.56, mats.acousticFelt, 0.004);
  addBox("south-wall-cove-glow", 16.4, 0.04, 0.10, 0, 8.72, 11.42, mats.warmLinearDiffuser, 0.003);

  // ==========================================================================
  // 3. West Double-Height Smoked-Walnut Acoustic Gallery & Warm Clay Niche
  // ==========================================================================
  // 4 monumental concrete architectural buttress piers along West wall creating deep gallery bays
  const westPierZs = [-9.4, -3.4, 2.4, 8.2] as const;
  for (let i = 0; i < westPierZs.length; i++) {
    const pz = westPierZs[i]!;
    addBox(`west-buttress-${i}`, 1.15, 10.4, 0.62, -9.02, 5.2, pz, mats.archConcrete, 0.014);
    addBox(`west-buttress-collar-b-${i}`, 1.17, 0.04, 0.64, -9.02, 0.03, pz, mats.darkGunmetal, 0.003);
    addBox(`west-buttress-collar-t-${i}`, 1.17, 0.04, 0.64, -9.02, 10.18, pz, mats.darkGunmetal, 0.003);
  }

  // Center-North Smoked-Walnut Vertical Acoustic Slat Wall (54 precision timber slats: VBAO & TSR hero!)
  addBox("west-acoustic-backing", 0.06, 8.85, 11.2, -9.52, 4.55, -3.5, mats.acousticFelt, 0.004);
  const westWalnutSlats: ProceduralPart[] = [];
  for (let i = 0; i < 54; i++) {
    const sz = -8.9 + i * 0.205;
    // Skip right behind the center buttress pier at Z = -3.4
    if (Math.abs(sz - -3.4) < 0.36) continue;
    westWalnutSlats.push(
      createBeveledBoxPart(0.15, 8.65, 0.055, 0.005, {
        transform: { position: [-9.42, 4.52, sz] }
      })
    );
  }
  const westSlatsMesh = Mesh.from(finalizeProceduralGeometry("al-west-walnut-slats", westWalnutSlats), mats.smokedWalnut);
  westSlatsMesh.name = "west-walnut-acoustic-slats";
  scene.add(westSlatsMesh);

  // Recessed warm linear architectural cove trough along the top of the West walnut slatted wall
  addBox("west-cove-hood", 0.56, 0.32, 11.4, -9.28, 9.15, -3.5, mats.archConcrete, 0.010);
  addBox("west-cove-diffuser", 0.14, 0.03, 10.8, -9.32, 8.98, -3.5, mats.warmLinearDiffuser, 0.003);

  // Muted Warm Clay-Sienna Recessed Reading/Sculpture Niche (Z ∈ [2.75, 7.85]) — tasteful warm GI bounce!
  addBox("west-clay-niche-panel", 0.14, 8.75, 5.15, -9.50, 4.50, 5.30, mats.warmClayAccent, 0.008);
  addBox("west-clay-cove-hood", 0.62, 0.34, 5.2, -9.26, 9.15, 5.30, mats.archConcrete, 0.010);
  addBox("west-clay-cove-diffuser", 0.14, 0.03, 4.8, -9.28, 8.97, 5.30, mats.warmLinearDiffuser, 0.003);

  // Long cantilevered honed-limestone museum gallery bench facing the reflecting canal
  addBox("west-bench-seat", 0.72, 0.11, 4.4, -7.25, 0.455, -5.85, mats.flutedLimestone, 0.012);
  addBox("west-bench-blade-n", 0.52, 0.40, 0.09, -7.25, 0.20, -7.35, mats.darkGunmetal, 0.005);
  addBox("west-bench-blade-s", 0.52, 0.40, 0.09, -7.25, 0.20, -4.35, mats.darkGunmetal, 0.005);
  addBox("west-bench-cushion", 0.60, 0.045, 3.9, -7.25, 0.532, -5.85, mats.smokedWalnut, 0.010);

  // ==========================================================================
  // 4. East Two-Story Cantilevered Mezzanine, Glass Balustrades & Floating Staircase
  // ==========================================================================
  // 4 monumental fluted rectangular warm-limestone structural piers with bronze shadow collars
  const eastPierZs = [-8.6, -3.4, 1.8, 7.0] as const;
  for (let i = 0; i < eastPierZs.length; i++) {
    const pz = eastPierZs[i]!;
    addBox(`east-pier-${i}`, 0.66, 10.4, 1.06, 4.72, 5.2, pz, mats.flutedLimestone, 0.014);
    addBox(`east-pier-base-reveal-${i}`, 0.68, 0.045, 1.08, 4.72, 0.025, pz, mats.darkGunmetal, 0.003);
    addBox(`east-pier-mid-collar-${i}`, 0.70, 0.055, 1.10, 4.72, 4.42, pz, mats.brushedBronze, 0.004);
    addBox(`east-pier-top-reveal-${i}`, 0.68, 0.045, 1.08, 4.72, 10.18, pz, mats.darkGunmetal, 0.003);
  }

  // Cantilevered Upper Mezzanine Deck (top surface Y = 4.64, underside Y = 4.22)
  // Cut cleanly around the open East double-height stairwell void (X ∈ [7.35, 9.6], Z ∈ [0.95, 8.6])!
  addBox("mezzanine-deck-north", 5.65, 0.42, 11.65, 6.975, 4.43, -4.875, mats.archConcrete, 0.012);
  addBox("mezzanine-deck-south-walk", 3.22, 0.42, 10.85, 5.76, 4.43, 6.375, mats.archConcrete, 0.012);
  addBox("mezzanine-deck-south-end", 2.55, 0.42, 3.2, 8.55, 4.43, 10.15, mats.archConcrete, 0.012);
  // Crisp continuous brushed-bronze mezzanine edge fascia + recessed shadow-gap soffit trim
  addBox("mezzanine-bronze-fascia", 0.055, 0.42, 22.4, 4.14, 4.43, 0.5, mats.brushedBronze, 0.004);

  // Smoked-walnut acoustic ceiling slats under mezzanine soffit (cleanly separated from linear cove slots!)
  const soffitSlats: ProceduralPart[] = [];
  for (let i = 0; i < 42; i++) {
    const sz = -10.2 + i * 0.52;
    const isStairVoid = sz > 0.8 && sz < 8.5;
    // Leave clean continuous light-cove gap at X ∈ [5.15, 5.55] and X ∈ [8.75, 9.25] so slats NEVER chop the LED bar!
    const width = isStairVoid ? 1.55 : 3.05;
    const cx = isStairVoid ? 6.45 : 7.15;
    soffitSlats.push(
      createBeveledBoxPart(width, 0.055, 0.065, 0.004, {
        transform: { position: [cx, 4.19, sz] }
      })
    );
  }
  const soffitMesh = Mesh.from(finalizeProceduralGeometry("al-mezz-soffit-slats", soffitSlats), mats.smokedWalnut);
  soffitMesh.name = "mezzanine-walnut-soffit";
  scene.add(soffitMesh);
  // Continuous recessed linear warm architectural coves running cleanly alongside the walnut soffit field
  addBox("mezzanine-soffit-cove-n", 0.16, 0.032, 10.2, 9.05, 4.205, -4.8, mats.warmLinearDiffuser, 0.003);
  addBox("mezzanine-soffit-cove-edge", 0.12, 0.030, 21.0, 5.32, 4.205, 0.5, mats.warmLinearDiffuser, 0.003);

  // Frameless Low-Iron Architectural Glass Balustrades along the entire mezzanine overlook (Y = 4.64 .. 5.74)
  const balusterChannel = addBox("mezz-glass-channel", 0.075, 0.065, 22.1, 4.24, 4.675, 0.5, mats.darkGunmetal, 0.004);
  balusterChannel.name = "mezzanine-glass-base-channel";
  addBox("mezz-bronze-handrail", 0.055, 0.042, 22.1, 4.24, 5.76, 0.5, mats.brushedBronze, 0.006);
  const glassBayBounds: readonly [number, number][] = [
    [-10.4, -9.15],
    [-8.05, -3.95],
    [-2.85, 1.25],
    [2.35, 6.45],
    [7.55, 11.4]
  ];
  for (let i = 0; i < glassBayBounds.length; i++) {
    const [z0, z1] = glassBayBounds[i]!;
    const len = z1 - z0;
    const cz = (z0 + z1) * 0.5;
    addBox(`mezz-glass-panel-${i}`, 0.028, 1.028, len - 0.06, 4.24, 5.2235, cz, mats.balustradeGlass, 0.003);
  }
  // Return glass guardrail guarding the open stairwell edge at X = 7.34, Z ∈ [0.95, 8.55]
  addBox("stairwell-guard-channel", 0.07, 0.06, 7.6, 7.34, 4.675, 4.75, mats.darkGunmetal, 0.004);
  addBox("stairwell-guard-glass", 0.028, 1.031, 7.48, 7.34, 5.2225, 4.75, mats.balustradeGlass, 0.003);
  addBox("stairwell-guard-rail", 0.05, 0.04, 7.6, 7.34, 5.76, 4.75, mats.brushedBronze, 0.005);

  // Floating Cantilevered Architectural Staircase ascending cleanly inside the stairwell void
  // 20 honed limestone treads from (Z = 7.65, Y = 0.22) up to (Z = 1.38, Y = 4.42) landing flush onto mezzanine Y = 4.64!
  const stairSteps = 20;
  const stairStartZ = 7.65;
  const stairStepRun = 0.33;
  const stairStepRise = 4.64 / (stairSteps + 1);
  const treadParts: ProceduralPart[] = [];
  const stairGlowParts: ProceduralPart[] = [];
  for (let i = 0; i < stairSteps; i++) {
    const ty = (i + 1) * stairStepRise;
    const tz = stairStartZ - i * stairStepRun;
    treadParts.push(
      createBeveledBoxPart(1.96, 0.088, 0.34, 0.008, {
        transform: { position: [8.55, ty - 0.044, tz] }
      })
    );
    stairGlowParts.push(
      createBeveledBoxPart(1.76, 0.016, 0.024, 0.002, {
        transform: { position: [8.55, ty - 0.095, tz + 0.14] }
      })
    );
  }
  const treadsMesh = Mesh.from(finalizeProceduralGeometry("al-floating-stair-treads", treadParts), mats.flutedLimestone);
  treadsMesh.name = "floating-limestone-stair-treads";
  const stairGlowMesh = Mesh.from(finalizeProceduralGeometry("al-stair-led-strips", stairGlowParts), mats.warmLinearDiffuser);
  stairGlowMesh.name = "floating-stair-under-tread-glow";
  scene.add(treadsMesh, stairGlowMesh);

  // Inclined twin dark-bronze steel spine stringer + continuous inclined glass balustrade along the stair
  const stairDxZ = stairSteps * stairStepRun;
  const stairDy = stairSteps * stairStepRise;
  const stairSlopeLen = Math.hypot(stairDxZ, stairDy);
  const stairPitch = Math.atan2(stairDy, stairDxZ);
  const stairMidZ = stairStartZ - stairDxZ * 0.5;
  const stairMidY = stairDy * 0.5;
  addBox("stair-spine-west", 0.14, 0.24, stairSlopeLen, 7.92, stairMidY - 0.18, stairMidZ, mats.darkGunmetal, 0.006, 1.0, [
    stairPitch,
    0,
    0
  ]);
  addBox("stair-spine-east", 0.14, 0.24, stairSlopeLen, 9.18, stairMidY - 0.18, stairMidZ, mats.darkGunmetal, 0.006, 1.0, [
    stairPitch,
    0,
    0
  ]);
  addBox("stair-glass-rail-panel", 0.026, 0.96, stairSlopeLen, 7.56, stairMidY + 0.56, stairMidZ, mats.balustradeGlass, 0.003, 1.0, [
    stairPitch,
    0,
    0
  ]);
  addBox("stair-bronze-handrail", 0.048, 0.038, stairSlopeLen + 0.2, 7.56, stairMidY + 1.06, stairMidZ, mats.brushedBronze, 0.005, 1.0, [
    stairPitch,
    0,
    0
  ]);

  // Upper Mezzanine Architectural Bronze & Honed-Stone Relief Triptych (East Gallery Wall X = +9.46, Y = 6.9)
  for (let i = 0; i < 3; i++) {
    const rz = -7.6 + i * 3.0;
    addBox(`mezz-relief-frame-${i}`, 0.10, 2.55, 2.05, 9.52, 7.05, rz, mats.darkGunmetal, 0.006);
    addBox(`mezz-relief-slab-${i}`, 0.08, 2.38, 1.88, 9.46, 7.05, rz, mats.flutedLimestone, 0.008);
    // Minimalist geometric brushed-bronze architectural bars on each gallery relief panel
    addBox(`mezz-relief-bar-a-${i}`, 0.06, 1.85, 0.055, 9.40, 7.05, rz - 0.35 + i * 0.22, mats.brushedBronze, 0.004);
    addBox(`mezz-relief-bar-b-${i}`, 0.06, 0.055, 1.32, 9.40, 6.75 + i * 0.28, rz, mats.brushedBronze, 0.004);
  }

  // ==========================================================================
  // 5. Monumental Coffered Concrete Roof & 18 Angled Skylight Louvers (Y = 10.2 .. 11.4)
  // ==========================================================================
  // Thick solid perimeter roof slabs framing central open skylight X∈[-5.0, +4.4], Z∈[-10.4, +6.6]
  // plus rear North light-well sky slot X∈[-9.4, +9.4], Z∈[-14.2, -11.8]
  addBox("roof-west-wing", 5.2, 0.92, 23.6, -7.6, 10.66, 0.2, mats.archConcrete, 0.015);
  addBox("roof-east-wing", 5.8, 0.92, 23.6, 7.3, 10.66, 0.2, mats.archConcrete, 0.015);
  addBox("roof-south-wing", 10.0, 0.92, 5.6, -0.3, 10.66, 9.4, mats.archConcrete, 0.015);
  addBox("roof-north-bridge", 19.8, 0.92, 1.65, 0, 10.66, -11.05, mats.archConcrete, 0.015);

  // 4 deep primary structural concrete cross-beams spanning the central sky aperture
  for (const bz of [-10.0, -4.6, 0.8, 6.2]) {
    addBox(`skylight-beam-${bz}`, 9.6, 0.86, 0.44, -0.3, 10.62, bz, mats.archConcrete, 0.012);
    addBox(`skylight-beam-trim-${bz}`, 9.6, 0.03, 0.46, -0.3, 10.18, bz, mats.darkGunmetal, 0.003);
  }
  // 14 spacious angled smoked-walnut sun-baffle louvers slicing crisp skylight shafts while framing bright azure sky!
  const louverParts: ProceduralPart[] = [];
  for (let i = 0; i < 14; i++) {
    const lz = -9.2 + i * 1.16;
    if (Math.abs(lz - -4.6) < 0.42 || Math.abs(lz - 0.8) < 0.42) continue;
    louverParts.push(
      createBeveledBoxPart(9.45, 0.44, 0.075, 0.006, {
        transform: { position: [-0.3, 10.74, lz], rotation: [0.22, 0, 0] }
      })
    );
  }
  const louversMesh = Mesh.from(finalizeProceduralGeometry("al-skylight-louvers", louverParts), mats.smokedWalnut);
  louversMesh.name = "skylight-walnut-louvers";
  scene.add(louversMesh);

  // Perimeter gunmetal skylight frame mullions
  addBox("skylight-mullion-w", 0.09, 0.92, 17.2, -5.0, 10.66, -1.9, mats.darkGunmetal, 0.004);
  addBox("skylight-mullion-e", 0.09, 0.92, 17.2, 4.4, 10.66, -1.9, mats.darkGunmetal, 0.004);

  // ==========================================================================
  // 6. Hero Kinetic Modernist Sculpture ("Solstice Pendulum") & Gallery Artworks
  // ==========================================================================
  // Suspended cleanly from the skylight beam over the black reflecting canal at [0, 3.65, -7.45]
  const suspensionRod = Mesh.from(
    finalizeProceduralGeometry(
      "al-pendulum-rod",
      createCylinderPart(0.016, 0.016, 5.35, 16, 0.003, { transform: { position: [0, 7.95, -7.45] } })
    ),
    mats.darkGunmetal
  );
  suspensionRod.name = "sculpture-suspension-shaft";
  scene.add(suspensionRod);

  const sculpturePivot = new Node3D();
  sculpturePivot.name = "solstice-pendulum-pivot";
  sculpturePivot.position.set(0, 3.65, -7.45);
  scene.add(sculpturePivot);

  // Outer sleek vertical architectural brushed-bronze elliptical meridian frame
  const outerRingNode = new Node3D();
  outerRingNode.name = "pendulum-outer-ring-node";
  sculpturePivot.add(outerRingNode);
  const outerRing = Mesh.from(
    finalizeProceduralGeometry("al-pendulum-outer", [
      createBeveledRingPart(1.62, 0.088, 0.056, 0.006, 96, { transform: { rotation: [Math.PI * 0.5, 0, 0] } }),
      // Minimalist counterweight vertical bronze plumb spire beneath the ring
      createCylinderPart(0.005, 0.024, 0.88, 16, 0.003, { transform: { position: [0, -2.04, 0] } })
    ]),
    mats.brushedBronze
  );
  outerRing.name = "pendulum-outer-meridian";
  outerRingNode.add(outerRing);

  // Counter-rotating canted inner brushed-bronze elliptical arc ring
  const midRingNode = new Node3D();
  midRingNode.name = "pendulum-mid-ring-node";
  outerRingNode.add(midRingNode);
  const midRing = Mesh.from(
    finalizeProceduralGeometry(
      "al-pendulum-mid",
      createBeveledRingPart(1.24, 0.105, 0.044, 0.006, 96, { transform: { rotation: [Math.PI * 0.5, 0, 0] } })
    ),
    mats.brushedBronze
  );
  midRing.name = "pendulum-mid-ring";
  midRingNode.add(midRing);

  // Inner slim mirror-polished stainless steel ring + hovering mirror-steel focal orb
  const innerRingNode = new Node3D();
  innerRingNode.name = "pendulum-inner-ring-node";
  midRingNode.add(innerRingNode);
  const innerRing = Mesh.from(
    finalizeProceduralGeometry(
      "al-pendulum-inner",
      createBeveledRingPart(0.84, 0.044, 0.026, 0.004, 84)
    ),
    mats.mirrorSteel
  );
  innerRing.name = "pendulum-inner-steel-ring";
  innerRingNode.add(innerRing);

  const focalOrb = Mesh.from(
    finalizeProceduralGeometry("al-pendulum-focal-orb", createSmoothSpherePart(0.32, 36, 56)),
    mats.mirrorSteel
  );
  focalOrb.name = "pendulum-mirror-focal-orb";
  sculpturePivot.add(focalOrb);

  // (Artwork A) Optical Crystal Prism Monolith Installation — West Poolside Terrace [-4.35, 0, -1.35]
  // Low monolithic honed-basalt island with recessed bronze reveal shadow-base
  addBox("crystal-island-sub", 2.02, 0.08, 0.94, -4.35, 0.04, -1.35, mats.darkGunmetal, 0.004);
  addBox("crystal-island-plinth", 2.28, 0.34, 1.12, -4.35, 0.25, -1.35, mats.darkBasalt, 0.010);
  addBox("crystal-island-trim", 2.30, 0.018, 1.14, -4.35, 0.422, -1.35, mats.brushedBronze, 0.002);

  // 3 staggered thick chamfered optical crystal monolith slabs + solid crystal lens sphere
  addBox("crystal-monolith-tall", 0.54, 1.34, 0.14, -4.75, 0.43 + 0.67, -1.45, mats.opticalCrystal, 0.018, 1.0, [0, 0.22, 0]);
  addBox("crystal-monolith-mid", 0.48, 0.98, 0.13, -4.18, 0.43 + 0.49, -1.16, mats.opticalCrystal, 0.016, 1.0, [0, -0.34, 0]);
  addBox("crystal-monolith-low", 0.42, 0.68, 0.12, -4.48, 0.43 + 0.34, -0.98, mats.opticalCrystal, 0.014, 1.0, [0, 0.56, 0]);

  const lensRing = Mesh.from(
    finalizeProceduralGeometry("al-crystal-lens-ring", createBeveledRingPart(0.24, 0.036, 0.042, 0.005, 64)),
    mats.brushedBronze
  );
  lensRing.name = "crystal-lens-bronze-collar";
  lensRing.position.set(-3.65, 0.452, -1.42);
  const crystalOrb = Mesh.from(
    finalizeProceduralGeometry("al-crystal-lens-sphere", createSmoothSpherePart(0.28, 36, 56)),
    mats.opticalCrystal
  );
  crystalOrb.name = "optical-crystal-lens-sphere";
  crystalOrb.position.set(-3.65, 0.71, -1.42);
  scene.add(lensRing, crystalOrb);

  // (Artwork B) Deep Oxblood Clearcoat Lacquer Sculptural Torus Monolith — South-West Warm Clay Alcove [-7.25, 0, +4.45]
  addBox("torus-plinth-sub", 1.56, 0.08, 0.88, -7.25, 0.04, 4.45, mats.darkGunmetal, 0.004);
  addBox("torus-plinth", 1.76, 0.36, 1.04, -7.25, 0.26, 4.45, mats.darkBasalt, 0.010);
  addBox("torus-cradle-bar", 0.46, 0.06, 0.24, -7.25, 0.47, 4.45, mats.brushedBronze, 0.005);
  const oxbloodTorus = Mesh.from(
    createSculpturalTorusGeometry("al-oxblood-torus", 0.62, 0.19, 0.145, 84, 42),
    mats.oxbloodLacquer
  );
  oxbloodTorus.name = "sculpture-oxblood-lacquer-torus";
  oxbloodTorus.position.set(-7.25, 1.22, 4.45);
  setEulerYXZ(oxbloodTorus, 0, 0.68, 0);
  scene.add(oxbloodTorus);

  // ==========================================================================
  // 7. Motivated Architectural Lighting (Heitz LTC RectAreaLights + Local PCSS SpotLights)
  // ==========================================================================
  // Sleek anodized gunmetal gallery lighting track rails mounted on soffit & upper beams
  addBox("gallery-track-west", 0.06, 0.045, 16.5, -5.35, 10.15, -1.5, mats.darkGunmetal, 0.003);
  addBox("gallery-track-east-upper", 0.06, 0.045, 14.0, 6.65, 10.15, -3.5, mats.darkGunmetal, 0.003);

  const areaLights: {
    light: RectAreaLight;
    dayIntensity: number;
    duskIntensity: number;
    dayColor: Vec3Tuple;
    duskColor: Vec3Tuple;
  }[] = [];
  const addCoveAreaLight = (
    name: string,
    pos: Vec3Tuple,
    aimAt: Vec3Tuple,
    width: number,
    height: number,
    dayColor: Vec3Tuple,
    dayIntensity: number,
    duskIntensity: number,
    distance: number,
    duskColor: Vec3Tuple = dayColor
  ): void => {
    const light = new RectAreaLight();
    light.name = name;
    light.width = width;
    light.height = height;
    light.distance = distance;
    light.casts_shadow = false;
    // Retain the authored architectural role. R3 admits every Rect as a real local light; its role no longer changes range or radiometry.
    light.areaRole = "ambientFill";
    light.color.set(dayColor[0], dayColor[1], dayColor[2], 1);
    light.intensity = dayIntensity;
    light.position.set(pos[0], pos[1], pos[2]);
    aimNodePlusZ(light, pos, aimAt);
    scene.add(light);
    areaLights.push({ light, dayIntensity, duskIntensity, dayColor, duskColor });
  };

  // (0) Gentle physical skylight portal fill: subtle cool sky-bounce fill without washing out GI/sun contrast
  addCoveAreaLight(
    "skylight-portal-fill",
    [-0.3, 9.85, -2.4],
    [-0.3, 0.0, -2.4],
    8.8,
    14.5,
    [0.78, 0.88, 1.0],
    14,
    10,
    22.0,
    [0.36, 0.52, 0.94]
  );
  // (1) Warm 2700K architectural linear wall-washer grazing down the smoked-walnut slatted gallery wall
  addCoveAreaLight("cove-west-walnut", [-8.75, 8.75, -3.5], [-8.95, 2.2, -3.5], 9.8, 0.28, [1.0, 0.76, 0.46], 64, 155, 13.5);
  // (2) Warm linear mezzanine soffit cove illuminating the shaded ground-floor East colonnade
  addCoveAreaLight("cove-east-soffit", [6.8, 4.08, -3.8], [6.6, 0.0, -3.8], 10.4, 0.30, [1.0, 0.78, 0.52], 58, 140, 10.5);
  // (3) Warm rear light-chamber floor graze illuminating behind the floating Tadao Ando Light Wall
  addCoveAreaLight("cove-north-lightwall", [0, 0.35, -12.4], [0, 5.8, -14.1], 9.2, 0.32, [1.0, 0.80, 0.54], 54, 155, 15.0);

  // Precision Museum Gallery Track SpotLights (`casts_shadow = true` -> Local VSM `soft-pcss`!)
  const fixtureGeo = createTrackSpotFixtureGeometry("al-track-spot-fixture");
  const spotLights: { light: SpotLight; dayIntensity: number; duskIntensity: number }[] = [];
  const addTrackSpot = (
    name: string,
    pos: Vec3Tuple,
    target: Vec3Tuple,
    angle: number,
    dayIntensity: number,
    duskIntensity: number,
    distance: number,
    color: Vec3Tuple = [1.0, 0.84, 0.62]
  ): void => {
    const fixture = Mesh.from(fixtureGeo, mats.darkGunmetal);
    fixture.name = `${name}-fixture`;
    fixture.position.set(pos[0], pos[1], pos[2]);
    aimNodePlusZ(fixture, pos, target);
    scene.add(fixture);

    const spot = new SpotLight();
    spot.name = `${name}-light`;
    spot.color.set(color[0], color[1], color[2], 1);
    spot.intensity = dayIntensity;
    spot.angle = angle;
    spot.penumbra = 0.52;
    spot.distance = distance;
    spot.casts_shadow = true;
    spot.position.set(pos[0], pos[1], pos[2]);
    aimNodePlusZ(spot, pos, target);
    scene.add(spot);
    spotLights.push({ light: spot, dayIntensity, duskIntensity });
  };

  // Spot 1: Raking gallery spotlight sculpting the Hero Kinetic Bronze Pendulum over the dark canal
  addTrackSpot("spot-hero-pendulum", [2.6, 9.95, -4.6], [0, 3.65, -7.45], 0.48, 175, 320, 18.0);
  // Spot 2: Crisp museum spot grazing the Optical Crystal Prism Monoliths & bronze collar
  addTrackSpot("spot-crystal-prisms", [-5.35, 9.95, 0.9], [-4.35, 0.95, -1.35], 0.36, 95, 210, 15.0);
  // Spot 3: Warm key spotlight revealing the dual-lobe Oxblood Lacquer Sculptural Torus
  addTrackSpot("spot-oxblood-torus", [-5.35, 9.95, 6.2], [-7.25, 1.2, 4.45], 0.42, 105, 225, 15.0);
  // Spot 4: Upper mezzanine relief wall spot + floating staircase warm highlight
  addTrackSpot("spot-mezz-relief", [6.65, 9.95, -4.6], [9.4, 6.9, -4.6], 0.58, 68, 180, 14.0);
  // Spot 5: Dedicated architectural downlight sculpting the floating cantilevered limestone staircase
  addTrackSpot("spot-floating-stairs", [6.65, 9.95, 5.2], [8.55, 2.2, 4.4], 0.52, 95, 235, 15.0);

  // ==========================================================================
  // 8. Calibrated Physical Atmosphere, Skylight Sun Shafts & Crisp Cumulus Clouds
  // ==========================================================================
  const setSunAngles = (elevationDeg: number, azimuthDeg: number): void => {
    const elev = (elevationDeg * Math.PI) / 180;
    const azim = (azimuthDeg * Math.PI) / 180;
    const cosE = Math.cos(elev);
    const dir: Vec3Tuple = [Math.sin(azim) * cosE, Math.sin(elev), Math.cos(azim) * cosE];

    const duskFactor = Math.max(0, Math.min(1, (16 - elevationDeg) / 11));
    const sunGain = 1.22 - duskFactor * 0.34;
    scene.physical_environment.setSource("physical");
    scene.physical_environment.setSolarEnabled(true);
    scene.physical_environment.setSkyLuminanceScale(1.22 + duskFactor * 0.22);
    scene.physical_environment.setSun(dir, [
      HILLAIRE_SUN_BASE[0] * sunGain,
      HILLAIRE_SUN_BASE[1] * sunGain,
      HILLAIRE_SUN_BASE[2] * sunGain
    ]);

    // Smoothly balance practical museum lighting against daylight vs blue-hour twilight
    const emissiveGain = 1.0 + duskFactor * 0.95;
    mats.warmLinearDiffuser.emissive_factor.set(5.4 * emissiveGain, 3.65 * emissiveGain, 1.95 * emissiveGain);
    for (const a of areaLights) {
      a.light.intensity = a.dayIntensity + (a.duskIntensity - a.dayIntensity) * duskFactor;
      a.light.color.set(
        a.dayColor[0] + (a.duskColor[0] - a.dayColor[0]) * duskFactor,
        a.dayColor[1] + (a.duskColor[1] - a.dayColor[1]) * duskFactor,
        a.dayColor[2] + (a.duskColor[2] - a.dayColor[2]) * duskFactor,
        1
      );
    }
    for (const s of spotLights) {
      s.light.intensity = s.dayIntensity + (s.duskIntensity - s.dayIntensity) * duskFactor;
    }
  };

  const setClouds = (enabled: boolean, coverage: number): void => {
    scene.physical_environment.weather.configure({
      enabled,
      quality: "balanced",
      coverage: Math.max(0, Math.min(1, coverage)),
      cloudType: 0.42,
      cirrusCoverage: enabled ? 0.32 : 0.0,
      cloudBaseAltitude: 1850,
      cloudThickness: 2600,
      densityScale: 0.062,
      erosionStrength: 0.72,
      curlStrength: 0.52,
      multiScatterBoost: 0.80,
      multiScatterExtinction: 0.30,
      ambientGroundMultiplier: 0.48,
      wind: [6, 2]
    });
  };

  // Dramatic oblique afternoon sun (44° elev, 32° azim): pours right through the 18 skylight louvers
  // onto the walnut gallery wall, optical crystal monoliths, stone stairs, and reflecting canal!
  setSunAngles(44, 32);
  // Keep volumetric clouds OFF by default inside the enclosed gallery atrium (toggleable in panel):
  // avoids ~25% uncontrolled solar attenuation on indoor walls and unnecessary full-stack cloud/BSM GPU burn.
  setClouds(false, 0.38);

  // Lightweight analytic atmospheric air depth (zero heavy Froxel SDF/SHaRC burn inside low-optical-depth interior).
  scene.volumetrics.configureHeight({
    enabled: true,
    scattering: [0.0012, 0.00115, 0.00105],
    extinction: [0.0014, 0.00135, 0.00125],
    g: 0.68,
    baseHeight: 0.0,
    heightFalloff: 0.06,
    maxDistance: 48,
    solarLighting: true,
    localLighting: false,
    shadows: false,
    froxelEnabled: false,
    froxelQuality: "balanced",
    froxelNear: 0.5,
    froxelMaxDistance: 36,
    temporalBlend: 0.88,
    noiseStrength: 0.0,
    skyContribution: 0.32,
    maxOpacity: 0.10,
    inscatterColor: [1.0, 0.95, 0.88]
  });

  const updateAnimation = (elapsedSeconds: number, animateSculpture: boolean): void => {
    if (!animateSculpture) return;
    // Calm, hypnotic modernist museum pendulum precession (showcases 0.67× TSR thin bronze edges & SSR)
    setEulerYXZ(outerRingNode, 0, elapsedSeconds * 0.18, 0.04 * Math.sin(elapsedSeconds * 0.35));
    setEulerYXZ(midRingNode, 0.34, -elapsedSeconds * 0.28, 0.14 * Math.cos(elapsedSeconds * 0.42));
    setEulerYXZ(innerRingNode, 0.22 * Math.sin(elapsedSeconds * 0.36), elapsedSeconds * 0.42, 0.18);
  };

  return {
    scene,
    updateAnimation,
    setSunAngles,
    setClouds,
    bakeSummary: { bakeMs: mats.bakeMs, textureCount: mats.textureCount },
    releaseSummary,
    dispose: mats.dispose ?? (async () => {})
  };
}
