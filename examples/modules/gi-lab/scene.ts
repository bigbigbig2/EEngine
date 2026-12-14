import { BoxGeometry, DrawSide, Mesh, PointLight, Scene, StandardMaterial } from "../../../engine/src/index.ts";
import { Attribute } from "../../../engine/src/geometry/Attribute.ts";
import { Geometry } from "../../../engine/src/geometry/Geometry.ts";
import { GeometryAttribute } from "../../../engine/src/geometry/GeometryAttribute.ts";
import { GeometryBuilder } from "../../../engine/src/geometry/GeometryBuilder.ts";

type Triple = readonly [number, number, number];

export type GiLabViewId = "cornell" | "alcove" | "specular" | "pillars" | "thinwall" | "shutter";

export interface GiLabCameraPose {
  readonly label: string;
  readonly position: Triple;
  readonly target: Triple;
}

export const GI_LAB_VIEWS: Readonly<Record<GiLabViewId, GiLabCameraPose>> = Object.freeze({
  cornell: {
    label: "1. Cornell 主厅全景",
    position: [-0.35, 2.65, 8.1],
    target: [0.65, 2.2, -1.6]
  },
  alcove: {
    label: "2. 暗室与局部光（G3b）",
    position: [3.2, 2.05, 1.35],
    target: [9.2, 1.85, -0.35]
  },
  specular: {
    label: "3. 粗糙镜面阶梯（G4a）",
    position: [-5.1, 2.25, 3.65],
    target: [-8.6, 1.0, -1.5]
  },
  pillars: {
    label: "4. 细柱折角与双面布幔",
    position: [-2.8, 2.3, -1.8],
    target: [-0.5, 2.05, -7.8]
  },
  thinwall: {
    label: "5. 薄墙漏光检查（0.22 m）",
    position: [-3.2, 1.55, -7.2],
    target: [-3.2, 1.45, -10.5]
  },
  shutter: {
    label: "6. 动态天窗与运动盒（G3a）",
    position: [-3.6, 3.35, 5.4],
    target: [0.5, 2.35, -0.5]
  }
});

export type GiLabMotionMode = "off" | "pillar-disocclusion" | "fast-pan" | "random-whip" | "orbit";

export type GiLabLightColor = "warm" | "cyan" | "magenta" | "off";

export interface GiLabDynamicState {
  shutterOpen: number;
  shutterAuto: boolean;
  movingBox: boolean;
  alcoveLightEnabled: boolean;
  alcoveLightOrbit: boolean;
  alcoveLightColor: GiLabLightColor;
  alcoveLightIntensity: number;
  emissivePanel: boolean;
  specularRibbonSweep?: boolean;
}

function makeMaterial(
  name: string,
  color: Triple,
  roughness: number,
  metallic = 0,
  doubleSided = false
): StandardMaterial {
  const mat = new StandardMaterial();
  mat.name = name;
  mat.diffuse_color.set(color[0], color[1], color[2], 1);
  mat.roughness_factor = roughness;
  mat.metallic_factor = metallic;
  if (doubleSided) mat.draw_side = DrawSide.Double;
  return mat;
}

function createSphereGeometry(): Geometry {
  const cols = 40;
  const rows = 20;
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (let row = 0; row <= rows; row++) {
    const phi = (row / rows) * Math.PI;
    for (let col = 0; col <= cols; col++) {
      const theta = (col / cols) * Math.PI * 2;
      const x = Math.sin(phi) * Math.cos(theta);
      const y = Math.cos(phi);
      const z = Math.sin(phi) * Math.sin(theta);
      positions.push(x, y, z);
      normals.push(x, y, z);
      uvs.push(col / cols, row / rows);
    }
  }
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const a = row * (cols + 1) + col;
      const b = a + cols + 1;
      if (row > 0) indices.push(a, a + 1, b);
      if (row < rows - 1) indices.push(a + 1, b + 1, b);
    }
  }
  const builder = new GeometryBuilder();
  builder.name = "GI Lab sphere";
  builder.index = Attribute.from(new Uint32Array(indices), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(positions), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(normals), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(uvs), 2, GeometryAttribute.Uv0));
  builder.ensureNormals();
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: "gi-lab-sphere" }));
}

function createCylinderGeometry(segments = 24): Geometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i <= segments; i++) {
    const u = i / segments;
    const theta = u * Math.PI * 2;
    const nx = Math.cos(theta);
    const nz = Math.sin(theta);
    positions.push(nx, -0.5, nz, nx, 0.5, nz);
    normals.push(nx, 0, nz, nx, 0, nz);
    uvs.push(u, 0, u, 1);
  }
  for (let i = 0; i < segments; i++) {
    const b0 = i * 2;
    const t0 = b0 + 1;
    const b1 = b0 + 2;
    const t1 = b0 + 3;
    // Outward-facing CCW winding around +Y (theta increases from +X toward +Z).
    indices.push(b0, t0, b1, t0, t1, b1);
  }
  const builder = new GeometryBuilder();
  builder.name = "GI Lab cylinder";
  builder.index = Attribute.from(new Uint32Array(indices), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(positions), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(normals), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(uvs), 2, GeometryAttribute.Uv0));
  builder.ensureNormals();
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: "gi-lab-cylinder" }));
}

function createThinSheetGeometry(): Geometry {
  // Single-plane double-sided cloth banner (tests native_face_normal GI sampling on both sides).
  const positions = new Float32Array([
    -0.5, -0.5, 0,
    0.5, -0.5, 0,
    0.5, 0.5, 0,
    -0.5, 0.5, 0
  ]);
  const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  const indices = new Uint32Array([0, 1, 2, 0, 2, 3]);
  const builder = new GeometryBuilder();
  builder.name = "GI Lab double-sided banner";
  builder.index = Attribute.from(indices, 1, "index");
  builder.addAttribute(Attribute.from(positions, 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(normals, 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(uvs, 2, GeometryAttribute.Uv0));
  builder.ensureNormals();
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: "gi-lab-banner" }));
}

export function createGiLabScene() {
  const scene = new Scene();
  const unitBox = new BoxGeometry(1, 1, 1);
  const unitSphere = createSphereGeometry();
  const unitCylinder = createCylinderGeometry(28);
  const unitSheet = createThinSheetGeometry();
  let meshCount = 0;

  const addMesh = (
    name: string,
    geometry: Geometry,
    size: Triple,
    position: Triple,
    material: StandardMaterial,
    yawDegrees = 0
  ): Mesh => {
    const mesh = Mesh.from(geometry, material);
    mesh.name = name;
    mesh.position.set(position[0], position[1], position[2]);
    mesh.localTransform.scale.set(size[0], size[1], size[2]);
    if (yawDegrees !== 0) {
      const half = (yawDegrees * Math.PI) / 360;
      mesh.localTransform.quaternion.set(0, Math.sin(half), 0, Math.cos(half));
    }
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.updateMatrices();
    scene.add(mesh);
    meshCount++;
    return mesh;
  };

  const box = (name: string, size: Triple, pos: Triple, mat: StandardMaterial, yaw = 0) =>
    addMesh(name, unitBox, size, pos, mat, yaw);
  const ball = (name: string, radius: number, pos: Triple, mat: StandardMaterial) =>
    addMesh(name, unitSphere, [radius, radius, radius], pos, mat);
  const cylinder = (name: string, radius: number, height: number, pos: Triple, mat: StandardMaterial) =>
    addMesh(name, unitCylinder, [radius, height, radius], pos, mat);

  // Core architectural materials
  const plaster = makeMaterial("Plaster neutral", [0.66, 0.64, 0.6], 0.88);
  const floorStone = makeMaterial("Floor stone", [0.54, 0.52, 0.48], 0.84);
  const darkSlate = makeMaterial("Dark slate", [0.1, 0.11, 0.13], 0.8);
  const sandstone = makeMaterial("Courtyard sandstone", [0.76, 0.67, 0.54], 0.86);
  const cornellRed = makeMaterial("Cornell red wall", [0.68, 0.08, 0.06], 0.9);
  const cornellGreen = makeMaterial("Cornell green wall", [0.09, 0.54, 0.12], 0.9);
  const whiteMatte = makeMaterial("Matte white block", [0.78, 0.77, 0.74], 0.9);
  const cobaltBoxMat = makeMaterial("Dynamic cobalt bounce block", [0.12, 0.38, 0.86], 0.82);
  const darkRoomMat = makeMaterial("Dark alcove plaster", [0.46, 0.45, 0.43], 0.9);
  const bannerBlue = makeMaterial("Double-sided royal blue banner", [0.09, 0.24, 0.72], 0.85, 0, true);
  const bannerCrimson = makeMaterial("Double-sided crimson banner", [0.72, 0.1, 0.09], 0.85, 0, true);

  const emissivePanelMat = makeMaterial("Alcove emissive panel", [0.18, 0.16, 0.14], 0.65);
  emissivePanelMat.emissive_factor.set(4.5, 2.2, 0.6, 1);

  const bulbMat = makeMaterial("Alcove point bulb", [0.95, 0.92, 0.86], 0.3);
  bulbMat.emissive_factor.set(6.0, 4.4, 2.2, 1);

  const specOverheadMat = makeMaterial("Specular gallery light strip", [0.95, 0.96, 1.0], 0.4);
  specOverheadMat.emissive_factor.set(2.2, 2.0, 1.7, 1);

  // =========================================================================
  // ZONE A: Classic Cornell Sun Hall (x in [-5.2, 5.2], y in [0, 5.4], z in [-5.2, 8.6])
  // All architectural slabs meet flush back-to-back with zero coplanar overlap
  // so VisibilityKey / Halton jitter never produces Z-fighting or temporal flicker.
  // =========================================================================
  box("Main hall floor", [10.4, 0.3, 13.77], [0, -0.15, 1.685], floorStone);
  // South wall behind camera (enclosed interior, spans outer width x in [-5.38, 5.38])
  box("South back wall", [10.76, 6.02, 0.36], [0, 2.71, 8.75], plaster);
  // Ceiling around a 3.8 x 3.8 m central skylight opening (x in [-1.9, 1.9], z in [-1.9, 1.9], y in [5.40, 5.72])
  box("Ceiling north strip", [10.76, 0.32, 3.56], [0, 5.56, -3.68], plaster);
  box("Ceiling south strip", [10.76, 0.32, 6.67], [0, 5.56, 5.235], plaster);
  box("Ceiling west strip", [3.48, 0.32, 3.8], [-3.64, 5.56, 0.0], plaster);
  box("Ceiling east strip", [3.48, 0.32, 3.8], [3.64, 5.56, 0.0], plaster);
  // Skylight frame parapet seated cleanly on top of the ceiling slab (y in [5.72, 6.14])
  box("Skylight curb north", [4.16, 0.42, 0.18], [0, 5.93, -1.99], darkSlate);
  box("Skylight curb south", [4.16, 0.42, 0.18], [0, 5.93, 1.99], darkSlate);
  box("Skylight curb west", [0.18, 0.42, 3.8], [-1.99, 5.93, 0.0], darkSlate);
  box("Skylight curb east", [0.18, 0.42, 3.8], [1.99, 5.93, 0.0], darkSlate);

  // Left red wall (x in [-5.38, -5.02]) with 2.6 x 3.2 m portal at z in [-1.3, 1.3] into Zone D (Specular Wing)
  box("Red wall north", [0.36, 5.4, 3.64], [-5.2, 2.7, -3.12], cornellRed);
  box("Red wall south", [0.36, 5.4, 7.27], [-5.2, 2.7, 4.935], cornellRed);
  box("Red wall lintel", [0.36, 2.2, 2.6], [-5.2, 4.3, 0.0], cornellRed);

  // Right green wall (x in [5.02, 5.38]) with 2.6 x 3.2 m portal at z in [-1.3, 1.3] into Zone C (Dark Alcove)
  box("Green wall north", [0.36, 5.4, 3.64], [5.2, 2.7, -3.12], cornellGreen);
  box("Green wall south", [0.36, 5.4, 7.27], [5.2, 2.7, 4.935], cornellGreen);
  box("Green wall lintel", [0.36, 2.2, 2.6], [5.2, 4.3, 0.0], cornellGreen);

  // North colonnade header beam & side piers separating Zone A from sunlit Zone E (z in [-5.46, -4.94])
  box("North colonnade lintel", [10.76, 1.4, 0.52], [0, 4.7, -5.2], plaster);
  box("North pier west", [1.53, 4.0, 0.52], [-4.615, 2.0, -5.2], plaster);
  box("North pier east", [1.53, 4.0, 0.52], [4.615, 2.0, -5.2], plaster);

  // Classic Cornell interior blocks + central color-bleed reference sphere
  box("Cornell tall box", [1.5, 2.85, 1.5], [-1.55, 1.425, -1.15], whiteMatte, 19);
  box("Cornell short box", [1.45, 1.4, 1.45], [1.45, 0.7, 0.65], whiteMatte, -22);
  box("Center reference plinth", [1.05, 0.24, 1.05], [-0.05, 0.12, -0.35], darkSlate);
  ball("Center color-bleed sphere", 0.55, [-0.05, 0.79, -0.35], whiteMatte);

  // =========================================================================
  // ZONE B: Dynamic Shutter + Moving Colored Bounce Block (G3a Local Invalidation)
  // =========================================================================
  const shutterMesh = box("Dynamic skylight shutter", [4.16, 0.18, 4.16], [-4.2, 6.23, 0.0], darkSlate);
  const movingBoxMesh = box("Dynamic bounce block", [1.05, 1.65, 1.05], [-3.4, 0.825, 3.1], cobaltBoxMat);

  // =========================================================================
  // ZONE C: Dark Alcove & Local Lights (x in [5.38, 11.44], y in [0, 4.4], z in [-4.24, 4.24])
  // =========================================================================
  box("Alcove floor", [6.6, 0.36, 9.2], [8.5, -0.18, 0.0], floorStone);
  box("Alcove ceiling", [6.42, 0.36, 9.2], [8.59, 4.58, 0.0], darkRoomMat);
  box("Alcove east wall", [0.36, 4.4, 8.48], [11.62, 2.2, 0.0], darkRoomMat);
  box("Alcove south wall", [6.42, 4.4, 0.36], [8.59, 2.2, 4.42], darkRoomMat);
  // North wall has a narrow 0.35 m vertical slit (stress-tests dark-room firefly & skyVis containment)
  box("Alcove north wall west", [2.52, 4.4, 0.36], [6.64, 2.2, -4.42], darkRoomMat);
  box("Alcove north wall east", [3.55, 4.4, 0.36], [10.025, 2.2, -4.42], darkRoomMat);
  box("Alcove north slit lintel", [0.35, 1.9, 0.36], [8.075, 3.45, -4.42], darkRoomMat);
  box("Alcove north slit sill", [0.35, 1.2, 0.36], [8.075, 0.6, -4.42], darkRoomMat);
  // Interior bounce baffle & reference blocks inside dark alcove
  box("Alcove divider baffle", [0.3, 3.2, 2.4], [8.1, 1.6, 1.85], plaster);
  box("Alcove corner crate", [1.1, 1.1, 1.1], [10.4, 0.55, -2.8], whiteMatte, 14);
  ball("Alcove matte sphere", 0.55, [9.5, 0.55, 0.4], whiteMatte);
  const emissivePanelMesh = box("Alcove emissive panel", [0.1, 1.7, 1.7], [11.38, 2.05, 0.0], emissivePanelMat);
  emissivePanelMesh.castShadow = false;

  const alcoveLight = new PointLight();
  alcoveLight.name = "Alcove dynamic point light";
  alcoveLight.color.set(1.0, 0.72, 0.38, 1);
  alcoveLight.intensity = 18;
  alcoveLight.distance = 14;
  alcoveLight.localTransform.position.set(8.6, 2.45, -0.35);
  alcoveLight.updateMatrices();
  scene.add(alcoveLight);
  const bulbMesh = ball("Alcove point bulb", 0.14, [8.6, 2.45, -0.35], bulbMat);
  bulbMesh.castShadow = false;

  // =========================================================================
  // ZONE D: Rough Specular Ramp Wing (x in [-11.44, -5.38], y in [0, 4.4], z in [-4.24, 4.24])
  // =========================================================================
  box("Specular floor base", [6.6, 0.36, 9.2], [-8.5, -0.18, 0.0], darkSlate);
  box("Specular ceiling", [6.42, 0.36, 9.2], [-8.59, 4.58, 0.0], darkRoomMat);
  box("Specular west wall", [0.36, 4.4, 8.48], [-11.62, 2.2, 0.0], darkRoomMat);
  box("Specular north wall", [6.42, 4.4, 0.36], [-8.59, 2.2, -4.42], plaster);
  box("Specular south wall", [6.42, 4.4, 0.36], [-8.59, 2.2, 4.42], darkRoomMat);
  const specStrip = box("Specular overhead ribbon", [4.4, 0.08, 0.18], [-8.5, 4.34, -0.8], specOverheadMat);
  specStrip.castShadow = false;

  const roughnessSteps = [0.05, 0.25, 0.5, 0.75, 0.95] as const;
  for (let i = 0; i < roughnessSteps.length; i++) {
    const r = roughnessSteps[i]!;
    const x = -6.3 - i * 1.12;
    const laneMat = makeMaterial(`Floor metallic r=${r}`, [0.58, 0.6, 0.64], r, 0.85);
    box(`Roughness floor lane ${i}`, [1.06, 0.06, 7.6], [x, 0.03, 0.0], laneMat);

    const metalMat = makeMaterial(`Metal sphere r=${r}`, [0.85, 0.82, 0.76], r, 1.0);
    const dielectricMat = makeMaterial(`Dielectric sphere r=${r}`, [0.7, 0.68, 0.65], r, 0.0);
    box(`Metal plinth ${i}`, [0.76, 0.28, 0.76], [x, 0.2, -2.5], darkSlate);
    ball(`Metal sphere ${i}`, 0.38, [x, 0.72, -2.5], metalMat);
    box(`Dielectric plinth ${i}`, [0.76, 0.28, 0.76], [x, 0.2, -0.9], darkSlate);
    ball(`Dielectric sphere ${i}`, 0.38, [x, 0.72, -0.9], dielectricMat);
  }

  // =========================================================================
  // ZONE E: Sunlit Courtyard, Thin Pillars, 90° Plinths, Double-Sided Banners & Thin-Wall Room
  // =========================================================================
  box("Courtyard ground", [13.22, 0.3, 7.21], [0, -0.15, -8.805], sandstone);
  box("Courtyard north bounce wall", [13.22, 6.2, 0.42], [0, 3.1, -12.2], sandstone);
  box("Courtyard west wall", [0.42, 6.2, 6.79], [-6.4, 3.1, -8.595], sandstone);
  box("Courtyard east wall", [0.42, 6.2, 6.79], [6.4, 3.1, -8.595], sandstone);

  // Row of 5 foreground pillars at z = -5.2 (thin cylindrical + square with 90° plinths/capitals)
  const pillarXs = [-3.0, -1.5, 0.0, 1.5, 3.0] as const;
  for (let i = 0; i < pillarXs.length; i++) {
    const px = pillarXs[i]!;
    // 90° stepped plinth & capital (stress-tests corner Halton jitter + upsample fallback)
    box(`Pillar plinth ${i}`, [0.68, 0.32, 0.68], [px, 0.16, -5.2], plaster);
    box(`Pillar capital ${i}`, [0.72, 0.24, 0.72], [px, 3.88, -5.2], plaster);
    if (i % 2 === 0) {
      cylinder(`Thin round pillar ${i}`, 0.18, 3.44, [px, 2.04, -5.2], sandstone);
    } else {
      box(`Square pillar ${i}`, [0.44, 3.44, 0.44], [px, 2.04, -5.2], plaster);
    }
  }

  // Double-sided hanging cloth banners between pillars (tests front-facing native_face_normal GI)
  addMesh("Double-sided blue banner", unitSheet, [1.05, 2.2, 1.0], [-2.25, 2.45, -5.2], bannerBlue);
  addMesh("Double-sided crimson banner", unitSheet, [1.05, 2.2, 1.0], [2.25, 2.45, -5.2], bannerCrimson);

  // Large close foreground disocclusion column inside courtyard (for walk-behind disocclusion test)
  box("Disocclusion monolith", [1.05, 4.4, 1.05], [2.1, 2.2, -3.1], sandstone);

  // Thin-Wall Light-Leak Test Box inside the sunlit courtyard (0.22 m walls & roof, south doorway)
  // Walls and roof butt flush with exact 0.22 m thickness and zero coplanar overlap.
  const twX = -3.2;
  const twZ = -9.9;
  const wallT = 0.22;
  box("Thin-wall room roof", [3.0, wallT, 3.0], [twX, 2.8 + wallT * 0.5, twZ], plaster);
  box("Thin-wall room north", [3.0, 2.8, wallT], [twX, 1.4, twZ - 1.5 + wallT * 0.5], plaster);
  box("Thin-wall room west", [wallT, 2.8, 2.56], [twX - 1.5 + wallT * 0.5, 1.4, twZ], plaster);
  box("Thin-wall room east", [wallT, 2.8, 2.56], [twX + 1.5 - wallT * 0.5, 1.4, twZ], plaster);
  // South wall with 1.2 m viewing entrance (x in [twX - 0.6, twX + 0.6], y in [0, 2.1])
  box("Thin-wall room south L", [0.9, 2.8, wallT], [twX - 1.05, 1.4, twZ + 1.5 - wallT * 0.5], plaster);
  box("Thin-wall room south R", [0.9, 2.8, wallT], [twX + 1.05, 1.4, twZ + 1.5 - wallT * 0.5], plaster);
  box("Thin-wall room lintel", [1.2, 0.7, wallT], [twX, 2.45, twZ + 1.5 - wallT * 0.5], plaster);
  box("Thin-wall interior target", [0.9, 0.9, 0.9], [twX, 0.45, twZ - 0.3], whiteMatte, 25);

  const LIGHT_COLORS: Record<GiLabLightColor, Triple> = {
    warm: [1.0, 0.72, 0.38],
    cyan: [0.22, 0.85, 1.0],
    magenta: [1.0, 0.25, 0.72],
    off: [0, 0, 0]
  };

  let lastEmissiveOn = true;

  function updateDynamic(seconds: number, state: GiLabDynamicState): void {
    // 1) Skylight shutter: open=1 slides completely aside (x=-4.2), open=0 seals skylight (x=0.0)
    const open = state.shutterAuto ? 0.5 + 0.5 * Math.sin(seconds * 0.65) : state.shutterOpen;
    shutterMesh.position.set(-4.2 * Math.max(0, Math.min(1, open)), 6.23, 0.0);
    shutterMesh.updateMatrices();

    // 2) Moving colored bounce block (G3a dynamic classifier + local SDF invalidation)
    const boxX = state.movingBox ? Math.sin(seconds * 0.85) * 3.0 : -3.4;
    movingBoxMesh.position.set(boxX, 0.825, 3.1);
    movingBoxMesh.updateMatrices();

    // 3) Alcove dynamic point light (G3b GiLightGrid)
    const rgb = state.alcoveLightEnabled ? LIGHT_COLORS[state.alcoveLightColor] : LIGHT_COLORS.off;
    const intensity = state.alcoveLightEnabled && state.alcoveLightColor !== "off" ? state.alcoveLightIntensity : 0;
    const lx = state.alcoveLightOrbit ? 8.6 + Math.cos(seconds * 0.9) * 1.6 : 8.6;
    const lz = state.alcoveLightOrbit ? Math.sin(seconds * 0.9) * 2.1 : -0.35;
    alcoveLight.color.set(rgb[0], rgb[1], rgb[2], 1);
    alcoveLight.intensity = intensity;
    alcoveLight.localTransform.position.set(lx, 2.45, lz);
    alcoveLight.updateMatrices();

    bulbMesh.position.set(lx, 2.45, lz);
    bulbMesh.updateMatrices();
    const bulbScale = intensity > 0 ? 5.0 : 0.0;
    bulbMat.emissive_factor.set(rgb[0] * bulbScale, rgb[1] * bulbScale, rgb[2] * bulbScale, 1);

    // 4) Emissive wall panel toggle (surface cache emissive bounce)
    if (state.emissivePanel !== lastEmissiveOn) {
      lastEmissiveOn = state.emissivePanel;
      if (state.emissivePanel) emissivePanelMat.emissive_factor.set(4.5, 2.2, 0.6, 1);
      else emissivePanelMat.emissive_factor.set(0, 0, 0, 1);
    }

    // 5) Moving overhead emissive ribbon in Zone D Specular Wing (Card H/M7 mirrored-object-move T1):
    // Sweeps above the r=0.05 mirror floor lane AND convex chrome spheres when enabled; stays at
    // its exact authored [-8.5, 4.34, -0.8] position when false (zero static pose mutation).
    const ribbonZ = state.specularRibbonSweep ? -0.8 + Math.sin(seconds * 3.5) * 2.2 : -0.8;
    specStrip.position.set(-8.5, 4.34, ribbonZ);
    specStrip.updateMatrices();
  }

  return {
    scene,
    meshCount,
    updateDynamic,
    bounds: [-12, -0.3, -12.5, 12, 6.4, 9.0] as const
  };
}

/** Deterministic camera trajectories for reproducing disocclusion & pan stability issues. */
export function sampleGiLabMotion(mode: Exclude<GiLabMotionMode, "off">, seconds: number): {
  position: Triple;
  target: Triple;
} {
  if (mode === "pillar-disocclusion") {
    // Strafe smoothly behind & past the foreground disocclusion monolith looking into the shaded room/pillars
    const u = Math.sin(seconds * 0.75);
    const x = 2.1 + u * 2.5;
    const z = -1.45;
    return {
      position: [x, 2.05, z],
      target: [1.5 - u * 0.9, 1.9, -6.5]
    };
  }
  if (mode === "fast-pan") {
    // Rapid left-right yaw sweep across red wall -> sunlit pillars -> dark alcove doorway
    const yaw = Math.sin(seconds * 2.2) * 1.35;
    const pos: Triple = [0.0, 2.25, 2.2];
    return {
      position: pos,
      target: [pos[0] + Math.sin(yaw) * 8.0, 2.0, pos[2] - Math.cos(yaw) * 8.0]
    };
  }
  if (mode === "random-whip") {
    // High-velocity back-and-forth yaw/pitch flicks + strafing replicating aggressive interactive mouse whips
    const yaw =
      Math.sin(seconds * 3.1) * 1.85 +
      Math.sin(seconds * 7.3 + 0.9) * 0.72 +
      Math.cos(seconds * 1.3) * 0.45;
    const pitch = Math.sin(seconds * 4.7 + 0.4) * 0.38 + Math.cos(seconds * 2.1) * 0.12;
    const pos: Triple = [
      Math.sin(seconds * 1.6) * 2.4,
      2.15 + Math.sin(seconds * 2.3) * 0.35,
      2.6 + Math.cos(seconds * 1.1) * 2.4
    ];
    const cosP = Math.cos(pitch);
    return {
      position: pos,
      target: [
        pos[0] + Math.sin(yaw) * cosP * 8.0,
        pos[1] + Math.sin(pitch) * 8.0,
        pos[2] - Math.cos(yaw) * cosP * 8.0
      ]
    };
  }
  // Smooth hall orbit
  const angle = seconds * 0.45;
  return {
    position: [Math.sin(angle) * 3.8, 2.55, 3.0 + Math.cos(angle) * 2.8],
    target: [0.0, 1.85, -1.2]
  };
}
