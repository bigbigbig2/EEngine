import {
  createBeveledBoxPart,
  createCylinderPart,
  finalizeProceduralGeometry,
  Mesh,
  PointLight,
  Scene,
  StandardMaterial,
  type ProceduralPart
} from "../../../engine/src/index.ts";
import type { ExampleCameraView } from "../../shared/example-app.ts";

export const HELLO_STANDARD_VIEWS: Readonly<Record<string, ExampleCameraView>> = Object.freeze({
  courtyard: {
    label: "1 · 阳光庭院全景（VSM + GI + 反射）",
    position: [1.4, 2.55, 8.8],
    target: [-1.1, 1.55, -1.2]
  },
  materials: {
    label: "2 · OpenPBR 材质与镜面水池",
    position: [2.8, 1.85, 5.2],
    target: [-0.4, 1.35, -0.4]
  },
  alcove: {
    label: "3 · 色彩溢光壁龛（多跳 GI + 32-bit VBAO）",
    position: [-3.2, 2.2, 5.6],
    target: [0.6, 1.5, -2.8]
  }
});

function createSphereGeometry(id: string, radius: number, stacks = 32, slices = 48) {
  const vertCount = (stacks + 1) * (slices + 1);
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const colors = new Float32Array(vertCount * 3).fill(1);
  const indices: number[] = [];
  let v = 0;
  for (let i = 0; i <= stacks; i++) {
    const phi = (i / stacks) * Math.PI;
    const sp = Math.sin(phi), cp = Math.cos(phi);
    for (let j = 0; j <= slices; j++) {
      const theta = (j / slices) * Math.PI * 2;
      const nx = sp * Math.cos(theta), ny = cp, nz = sp * Math.sin(theta);
      positions[v * 3] = nx * radius;
      positions[v * 3 + 1] = ny * radius;
      positions[v * 3 + 2] = nz * radius;
      normals[v * 3] = nx;
      normals[v * 3 + 1] = ny;
      normals[v * 3 + 2] = nz;
      uvs[v * 2] = j / slices;
      uvs[v * 2 + 1] = i / stacks;
      v++;
    }
  }
  const stride = slices + 1;
  for (let i = 0; i < stacks; i++) {
    for (let j = 0; j < slices; j++) {
      const a = i * stride + j, b = (i + 1) * stride + j;
      indices.push(a, a + 1, b, a + 1, b + 1, b);
    }
  }
  const part: ProceduralPart = { positions, normals, uvs, colors, colorChannels: 3, indices: new Uint32Array(indices) };
  return finalizeProceduralGeometry(id, part);
}

function createTorusGeometry(id: string, major: number, minor: number, segs = 64, tube = 24) {
  const vertCount = (segs + 1) * (tube + 1);
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const colors = new Float32Array(vertCount * 3).fill(1);
  const indices: number[] = [];
  let v = 0;
  for (let i = 0; i <= segs; i++) {
    const u = (i / segs) * Math.PI * 2;
    const cu = Math.cos(u), su = Math.sin(u);
    for (let j = 0; j <= tube; j++) {
      const w = (j / tube) * Math.PI * 2;
      const cw = Math.cos(w), sw = Math.sin(w);
      const r = major + minor * cw;
      positions[v * 3] = r * cu;
      positions[v * 3 + 1] = minor * sw;
      positions[v * 3 + 2] = r * su;
      normals[v * 3] = cw * cu;
      normals[v * 3 + 1] = sw;
      normals[v * 3 + 2] = cw * su;
      uvs[v * 2] = i / segs;
      uvs[v * 2 + 1] = j / tube;
      v++;
    }
  }
  const stride = tube + 1;
  for (let i = 0; i < segs; i++) {
    for (let j = 0; j < tube; j++) {
      const a = i * stride + j, b = (i + 1) * stride + j;
      indices.push(a, b, a + 1, a + 1, b, b + 1);
    }
  }
  const part: ProceduralPart = { positions, normals, uvs, colors, colorChannels: 3, indices: new Uint32Array(indices) };
  return finalizeProceduralGeometry(id, part);
}

function pbr(
  name: string,
  color: readonly [number, number, number],
  roughness: number,
  metallic = 0,
  extra: Partial<{ clearcoat: number; clearcoatRoughness: number; transmission: number; ior: number; thickness: number }> = {}
): StandardMaterial {
  const m = new StandardMaterial();
  m.name = name;
  m.diffuse_color.set(color[0], color[1], color[2], 1);
  m.roughness_factor = roughness;
  m.metallic_factor = metallic;
  if (extra.clearcoat !== undefined) {
    m.clearcoat_factor = extra.clearcoat;
    m.clearcoat_roughness_factor = extra.clearcoatRoughness ?? 0.06;
  }
  if (extra.transmission !== undefined) {
    m.transmission_factor = extra.transmission;
    m.ior_factor = extra.ior ?? 1.5;
    m.thickness_factor = extra.thickness ?? 0.45;
  }
  return m;
}

/**
 * Zero-download procedural courtyard showcasing EEngine's `preset: "standard"` out of the box:
 * Physical Sky + VSM soft penumbra + Multi-Bounce GI color bleed + 32-bit VBAO + Hybrid Reflections + 0.67× Native TSR v2.
 */
export function createHelloStandardScene(): {
  scene: Scene;
  kineticRing: Mesh;
  sunLamp: PointLight;
  setSunAngles: (elevationDeg: number, azimuthDeg: number) => void;
} {
  const scene = new Scene();

  const plasterMat = pbr("Warm Plaster", [0.84, 0.81, 0.76], 0.86);
  const stoneMat = pbr("Travertine Stone", [0.68, 0.65, 0.6], 0.72);
  const terracottaMat = pbr("Terracotta Wall", [0.76, 0.24, 0.14], 0.82);
  const tealMat = pbr("Teal Alcove Wall", [0.11, 0.46, 0.52], 0.8);
  const poolMat = pbr("Polished Slate Pool", [0.06, 0.08, 0.1], 0.05, 0.0, { clearcoat: 0.9, clearcoatRoughness: 0.03 });
  const brassMat = pbr("Brushed Gold", [0.95, 0.74, 0.32], 0.18, 1.0);
  const lacquerMat = pbr("Crimson Clearcoat", [0.58, 0.06, 0.08], 0.28, 0.0, { clearcoat: 1.0, clearcoatRoughness: 0.04 });
  const chromeMat = pbr("Mirror Chrome", [0.92, 0.94, 0.97], 0.06, 1.0);
  const ceramicMat = pbr("Satin Ceramic", [0.88, 0.86, 0.82], 0.34, 0.0);
  const glassMat = pbr("Crystal Sphere", [0.94, 0.98, 1.0], 0.03, 0.0, { transmission: 0.96, ior: 1.52, thickness: 0.9 });

  const addBox = (
    name: string,
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number,
    mat: StandardMaterial,
    bevel = 0.03
  ) => {
    const mesh = Mesh.from(finalizeProceduralGeometry(`hs-${name}`, createBeveledBoxPart(w, h, d, bevel)), mat);
    mesh.name = name;
    mesh.position.set(x, y, z);
    scene.add(mesh);
    return mesh;
  };

  // Expansive travertine plaza + recessed glossy reflecting pool
  addBox("courtyard-floor", 180, 0.4, 180, 0, -0.2, 0, stoneMat, 0.02);
  addBox("reflecting-pool", 9.6, 0.06, 5.2, 0, 0.03, 0.2, poolMat, 0.01);

  // Back plaster gallery wall + terracotta & teal color-bleed wings + overhead pergola louvers
  addBox("back-wall", 11.4, 4.8, 0.35, 0, 2.4, -4.4, plasterMat);
  addBox("left-terracotta-wall", 0.35, 4.8, 7.6, -5.6, 2.4, -0.8, terracottaMat);
  addBox("right-teal-wall", 0.35, 4.8, 7.6, 5.6, 2.4, -0.8, tealMat);
  addBox("roof-beam-left", 0.45, 0.45, 8.2, -5.6, 4.95, -0.8, plasterMat);
  addBox("roof-beam-right", 0.45, 0.45, 8.2, 5.6, 4.95, -0.8, plasterMat);

  // Slatted pergola casting crisp VSM + penumbra light stripes across floor and spheres
  const louverGeo = finalizeProceduralGeometry("hs-louver", createBeveledBoxPart(11.6, 0.16, 0.28, 0.015));
  for (let i = 0; i < 6; i++) {
    const louver = Mesh.from(louverGeo, plasterMat);
    louver.name = `pergola-louver-${i}`;
    louver.position.set(0, 4.95, -3.6 + i * 1.15);
    scene.add(louver);
  }

  // Classical colonnade columns along the back alcove (VBAO crevices + soft shadows)
  const colGeo = finalizeProceduralGeometry("hs-column", createCylinderPart(0.24, 0.28, 4.6, 28, 0.02));
  const plinthGeo = finalizeProceduralGeometry("hs-col-plinth", createBeveledBoxPart(0.76, 0.26, 0.76, 0.02));
  for (const x of [-4.0, -1.6, 1.6, 4.0]) {
    const col = Mesh.from(colGeo, plasterMat);
    col.name = `column-${x}`;
    col.position.set(x, 2.45, -3.55);
    const base = Mesh.from(plinthGeo, stoneMat);
    base.position.set(x, 0.13, -3.55);
    scene.add(col, base);
  }

  // Five OpenPBR hero spheres on beveled stone pedestals over the reflecting pool
  const pedGeo = finalizeProceduralGeometry("hs-pedestal", createBeveledBoxPart(0.86, 0.85, 0.86, 0.025));
  const sphereGeo = createSphereGeometry("hs-sphere", 0.56);
  const heroMaterials = [brassMat, lacquerMat, chromeMat, ceramicMat, glassMat];
  heroMaterials.forEach((mat, idx) => {
    const x = (idx - 2) * 1.85;
    const ped = Mesh.from(pedGeo, stoneMat);
    ped.position.set(x, 0.45, -0.4);
    const sphere = Mesh.from(sphereGeo, mat);
    sphere.name = `hero-sphere-${idx}`;
    sphere.position.set(x, 1.46, -0.4);
    scene.add(ped, sphere);
  });

  // Gentle kinetic brass ring floating above center chrome sphere (proves 0.67× TSR temporal clarity)
  const kineticRing = Mesh.from(createTorusGeometry("hs-kinetic-ring", 1.12, 0.065), brassMat);
  kineticRing.name = "kinetic-brass-ring";
  kineticRing.position.set(0, 2.75, -0.4);
  scene.add(kineticRing);

  // Subtle warm accent lamp inside the back alcove to showcase local light + multi-bounce GI
  const sunLamp = new PointLight();
  sunLamp.name = "Alcove Warm Lamp";
  sunLamp.color.set(1.0, 0.74, 0.46, 1);
  sunLamp.intensity = 18;
  sunLamp.distance = 10;
  sunLamp.position.set(-2.8, 2.8, -3.0);
  scene.add(sunLamp);

  const setSunAngles = (elevationDeg: number, azimuthDeg: number): void => {
    const elev = (elevationDeg * Math.PI) / 180;
    const azim = (azimuthDeg * Math.PI) / 180;
    const cosE = Math.cos(elev);
    scene.physical_environment.setSource("physical");
    scene.physical_environment.setSolarEnabled(true);
    scene.physical_environment.setSun(
      [Math.sin(azim) * cosE, Math.sin(elev), Math.cos(azim) * cosE],
      [4.2, 4.9, 5.1]
    );
  };
  setSunAngles(32, 38);

  return { scene, kineticRing, sunLamp, setSunAngles };
}
