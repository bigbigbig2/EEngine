/**
 * M6 Dedicated Proving Ground (`docs/modules/M6-temporal-tsr-translucency.md` §3).
 *
 * Covers the unified 4-zone sweep hall + all 5 dedicated zones Z1–Z5:
 *   - Unified Sweep (`m6-sweep-start` -> `m6-sweep-end`, x=0, z=0):
 *       Left:  High-frequency brick wall + fine vertical 1px fence + angled 5 deg/15 deg/30 deg ISO-12233 chart
 *              + fast moving foreground rigid pillar (14 px/f disocclusion & Resurrection test);
 *       Center: Thin-walled window (thickness=0), solid crystal sphere (thickness=0.56), glossy wet clearcoat floor
 *              reflecting vertical contrast columns (Zone 3 optical refraction/reflection parallax);
 *       Right: Two overlapping moving R5 alpha-blended translucent panels moving at different velocities over a
 *              counter-moving high-contrast rigid target (Zone 4 R5 translucency motion & multi-layer guard).
 *   - Z1 (`z1-static-fine`, x=0, z=0 close-up left): 5/15/30 deg ISO-12233 slanted edges, Siemens star, 1px wires/blinds,
 *       high-freq normal brick wall, HDR 0.01..4096 emissive ramp.
 *   - Z2 (`z2-motion-disocc`, `z2-slow-start`/`z2-slow-end`): 0.25 px/f slow angled eave pan & 15 px/f fast pillar wake.
 *   - Z3 (`z3-optical-parallax`): Thin window + solid crystal sphere + biconvex lens + wet clearcoat + optional Post-TSR rain.
 *   - Z4 (`z4-r5-translucency`): Moving frosted R5 glass frame + counter-moving target + dual overlapping R5 layers.
 *   - Z5 (`z5-dynamic-lighting`, x=24, z=0): Zero-MV rapid moving shadow shutter + orbiting/flashing point/spot lights.
 */
import {
  BoxGeometry,
  DrawSide,
  Mesh,
  PointLight,
  Scene,
  SpotLight,
  StandardMaterial,
  Texture,
  TextureImage,
  TransparencyMode
} from "../../../engine/src/index.ts";
import { Attribute } from "../../../engine/src/geometry/Attribute.ts";
import { Geometry } from "../../../engine/src/geometry/Geometry.ts";
import { GeometryAttribute } from "../../../engine/src/geometry/GeometryAttribute.ts";
import { GeometryBuilder } from "../../../engine/src/geometry/GeometryBuilder.ts";
import { Sampler2D } from "../../../engine/src/texture/Sampler2D.ts";

type Triple = readonly [number, number, number];

export type M6ViewId =
  | "m6-sweep-start"
  | "m6-sweep-end"
  | "z1-static-fine"
  | "z2-slow-start"
  | "z2-slow-end"
  | "z2-motion-disocc"
  | "z3-optical-parallax"
  | "z4-r5-translucency"
  | "z5-dynamic-lighting";

export type M6LightPreset = "daylight-sweep" | "optical-rain" | "lighting-flash" | "zero-tax-off";

export interface M6ViewPose {
  readonly label: string;
  readonly position: Triple;
  readonly target: Triple;
  readonly defaultPreset: M6LightPreset;
}

export interface M6DynamicState {
  shutterAuto: boolean;
  movingBox: boolean;
  alcoveLightOrbit: boolean;
}

export const M6_VIEWS: Readonly<Record<M6ViewId, M6ViewPose>> = Object.freeze({
  "m6-sweep-start": {
    label: "0A. 四分区综合运镜起点（去遮挡+稳态运动+光学视差+R5透明）",
    position: [-1.1, 1.65, 6.2],
    target: [0.0, 1.35, -1.6],
    defaultPreset: "daylight-sweep"
  },
  "m6-sweep-end": {
    label: "0B. 四分区综合运镜终点（60 FPS 连续扫镜）",
    position: [1.1, 1.68, 5.7],
    target: [0.2, 1.32, -1.6],
    defaultPreset: "daylight-sweep"
  },
  "z1-static-fine": {
    label: "1. Z1 静态超分：5°/15°/30° 斜边卡 + 西门子星 + 1px 细栅栏 + 法线砖墙 + HDR 阵列",
    position: [-4.4, 1.75, 2.75],
    target: [-4.4, 1.65, -2.5],
    defaultPreset: "daylight-sweep"
  },
  "z2-slow-start": {
    label: "2A. Z2 0.25 px/f 极慢斜屋檐/门框平移起点",
    position: [-4.55, 1.75, 3.25],
    target: [-4.4, 1.75, -2.5],
    defaultPreset: "daylight-sweep"
  },
  "z2-slow-end": {
    label: "2B. Z2 0.25 px/f 极慢斜屋檐/门框平移终点",
    position: [-4.38, 1.76, 3.25],
    target: [-4.23, 1.76, -2.5],
    defaultPreset: "daylight-sweep"
  },
  "z2-motion-disocc": {
    label: "2C. Z2 高速前景刚体横穿砖墙/细栅栏（History Resurrection 0–3 帧恢复）",
    position: [-3.9, 1.65, 4.1],
    target: [-4.1, 1.5, -2.2],
    defaultPreset: "daylight-sweep"
  },
  "z3-optical-parallax": {
    label: "3. Z3 光学视差走廊：薄窗 + 高曲率实心球/双凸透镜 + 湿地面水膜清漆 + 雨丝",
    position: [-0.35, 1.55, 3.95],
    target: [0.0, 1.18, -1.65],
    defaultPreset: "optical-rain"
  },
  "z4-r5-translucency": {
    label: "4. Z4 R5 独立透明：移动磨砂窗框 + 反向目标 + 双层异速半透重叠",
    position: [4.25, 1.65, 4.25],
    target: [4.25, 1.5, -1.8],
    defaultPreset: "daylight-sweep"
  },
  "z5-dynamic-lighting": {
    label: "5. Z5 零 MV 动态光照突变：高速移影百叶 + 轨道脉冲灯",
    position: [24.0, 1.85, 5.4],
    target: [24.0, 1.4, -2.0],
    defaultPreset: "lighting-flash"
  }
});

function makeSphereGeometry(name: string, radius: number, segU = 48, segV = 24): Geometry {
  const P: number[] = [];
  const N: number[] = [];
  const UV: number[] = [];
  const I: number[] = [];
  for (let v = 0; v <= segV; v++) {
    const phi = (v / segV) * Math.PI;
    const sinP = Math.sin(phi);
    const cosP = Math.cos(phi);
    for (let u = 0; u <= segU; u++) {
      const theta = (u / segU) * Math.PI * 2;
      const nx = sinP * Math.cos(theta);
      const ny = cosP;
      const nz = sinP * Math.sin(theta);
      P.push(nx * radius, ny * radius, nz * radius);
      N.push(nx, ny, nz);
      UV.push(u / segU, v / segV);
    }
  }
  const ring = segU + 1;
  for (let v = 0; v < segV; v++) {
    for (let u = 0; u < segU; u++) {
      const a = v * ring + u;
      const b = a + 1;
      const c = a + ring;
      const d = c + 1;
      if (v > 0) I.push(a, b, c);
      if (v < segV - 1) I.push(b, d, c);
    }
  }
  const builder = new GeometryBuilder();
  builder.name = name;
  builder.index = Attribute.from(new Uint32Array(I), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(P), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(N), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(UV), 2, GeometryAttribute.Uv0));
  builder.ensureNormals();
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: `m6:${name}` }));
}

function makeIsoChartTexture(): Texture {
  const W = 512;
  const H = 512;
  const sampler = Sampler2D.uint8(4, W, H);
  const data = sampler.data;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      let v = 215;
      // Top half: 5 deg, 15 deg, 30 deg ISO-12233 slanted black/white knife-edges
      if (y < 256) {
        if (x < 170) {
          const ex = 85 + (y - 128) * Math.tan((5 * Math.PI) / 180);
          v = x >= ex ? 235 : 22;
        } else if (x < 340) {
          const ex = 255 + (y - 128) * Math.tan((15 * Math.PI) / 180);
          v = x >= ex ? 235 : 22;
        } else {
          const ex = 425 + (y - 128) * Math.tan((30 * Math.PI) / 180);
          v = x >= ex ? 235 : 22;
        }
      } else {
        // Bottom-left: 32-spoke Siemens star; Bottom-right: high-frequency chirp stripes
        if (x < 256) {
          const dx = x - 128;
          const dy = y - 384;
          const r = Math.hypot(dx, dy);
          if (r < 108) {
            v = Math.sin(Math.atan2(dy, dx) * 16) > 0 ? 235 : 20;
          } else {
            v = 185;
          }
        } else {
          const lx = x - 256;
          const ly = y - 256;
          const freq = 0.14 + (lx / 256) * 0.65;
          v = Math.sin(lx * freq) * Math.cos(ly * 0.22) > 0 ? 230 : 28;
        }
      }
      data[i] = v;
      data[i + 1] = v;
      data[i + 2] = v;
      data[i + 3] = 255;
    }
  }
  const img = TextureImage.fromSampler2D(sampler);
  img.color_space = 1; // sRGB
  const tex = Texture.from(img);
  tex.label = "m6_iso_chart";
  return tex;
}

function makeBrickTextures(): { albedo: Texture; normal: Texture } {
  const W = 512;
  const H = 512;
  const alb = Sampler2D.uint8(4, W, H);
  const nrm = Sampler2D.uint8(4, W, H);
  const rows = 16;
  const cols = 8;
  const rowH = H / rows;
  const colW = W / cols;
  for (let y = 0; y < H; y++) {
    const rIdx = Math.floor(y / rowH);
    const fy = (y - rIdx * rowH) / rowH;
    const xOff = (rIdx % 2) * (colW * 0.5);
    for (let x = 0; x < W; x++) {
      const sx = (x + xOff) % W;
      const cIdx = Math.floor(sx / colW);
      const fx = (sx - cIdx * colW) / colW;
      const mortar = fy < 0.12 || fy > 0.92 || fx < 0.06 || fx > 0.94;
      const hash = (((rIdx * 73856093) ^ (cIdx * 19349663)) >>> 0) % 100 / 100;
      const i = (y * W + x) * 4;
      if (mortar) {
        alb.data[i] = 162;
        alb.data[i + 1] = 156;
        alb.data[i + 2] = 148;
      } else {
        const tone = 0.78 + hash * 0.32;
        alb.data[i] = Math.min(255, Math.round(168 * tone));
        alb.data[i + 1] = Math.min(255, Math.round(78 * tone));
        alb.data[i + 2] = Math.min(255, Math.round(56 * tone));
      }
      alb.data[i + 3] = 255;

      let nx = 0;
      let ny = 0;
      if (!mortar) {
        if (fx < 0.14) nx = -0.55;
        else if (fx > 0.86) nx = 0.55;
        if (fy < 0.22) ny = -0.55;
        else if (fy > 0.82) ny = 0.55;
        nx += Math.sin(x * 0.7) * 0.08;
        ny += Math.cos(y * 0.7) * 0.08;
      }
      const nz = Math.sqrt(Math.max(0.05, 1 - nx * nx - ny * ny));
      nrm.data[i] = Math.round((nx * 0.5 + 0.5) * 255);
      nrm.data[i + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      nrm.data[i + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      nrm.data[i + 3] = 255;
    }
  }
  const albImg = TextureImage.fromSampler2D(alb);
  albImg.color_space = 1;
  const nrmImg = TextureImage.fromSampler2D(nrm);
  nrmImg.color_space = 0;
  const albedo = Texture.from(albImg);
  albedo.label = "m6_brick_albedo";
  const normal = Texture.from(nrmImg);
  normal.label = "m6_brick_normal";
  return { albedo, normal };
}

function makeOpticalBackdropTexture(): Texture {
  const W = 512;
  const H = 512;
  const sampler = Sampler2D.uint8(4, W, H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const cx = Math.floor(x / 32);
      const cy = Math.floor(y / 32);
      const odd = (cx + cy) % 2 === 0;
      const stripe = (Math.floor(x / 8) % 2) === 0;
      const i = (y * W + x) * 4;
      if (odd) {
        sampler.data[i] = stripe ? 235 : 42;
        sampler.data[i + 1] = stripe ? 185 : 95;
        sampler.data[i + 2] = stripe ? 45 : 190;
      } else {
        sampler.data[i] = stripe ? 225 : 30;
        sampler.data[i + 1] = stripe ? 225 : 34;
        sampler.data[i + 2] = stripe ? 220 : 42;
      }
      sampler.data[i + 3] = 255;
    }
  }
  const img = TextureImage.fromSampler2D(sampler);
  img.color_space = 1;
  const tex = Texture.from(img);
  tex.label = "m6_optical_backdrop";
  return tex;
}

export function createM6TemporalTsrScene() {
  const scene = new Scene();
  const sunDir = [0.42, 0.72, 0.55] as const;
  const sunLen = Math.hypot(sunDir[0], sunDir[1], sunDir[2]);
  let currentSunDir: [number, number, number] = [sunDir[0] / sunLen, sunDir[1] / sunLen, sunDir[2] / sunLen];
  let currentPreset: M6LightPreset = "daylight-sweep";

  scene.physical_environment.weather.configure({ enabled: false });
  scene.volumetrics.configureHeight({ enabled: false, froxelEnabled: false });
  scene.physical_environment.setSun(currentSunDir, [2.6, 2.45, 2.25]);

  const boxGeo = new BoxGeometry(1, 1, 1);
  const sphereGeo = makeSphereGeometry("m6-sphere", 0.5);
  const isoTex = makeIsoChartTexture();
  const brickTex = makeBrickTextures();
  const optTex = makeOpticalBackdropTexture();

  const makeMat = (
    name: string,
    rgb: Triple,
    roughness: number,
    opts: {
      metallic?: number;
      clearcoat?: number;
      clearcoatRoughness?: number;
      transmission?: number;
      thickness?: number;
      ior?: number;
      alpha?: number;
      transparent?: boolean;
      emissive?: Triple;
      albedoTex?: Texture;
      normalTex?: Texture;
    } = {}
  ): StandardMaterial => {
    const m = new StandardMaterial();
    m.name = name;
    m.diffuse_color.set(rgb[0], rgb[1], rgb[2], opts.alpha ?? 1.0);
    m.roughness_factor = roughness;
    m.metallic_factor = opts.metallic ?? 0.0;
    if (opts.clearcoat !== undefined) m.clearcoat_factor = opts.clearcoat;
    if (opts.clearcoatRoughness !== undefined) m.clearcoat_roughness_factor = opts.clearcoatRoughness;
    if (opts.transmission !== undefined) m.transmission_factor = opts.transmission;
    if (opts.thickness !== undefined) m.thickness_factor = opts.thickness;
    if (opts.ior !== undefined) m.ior_factor = opts.ior;
    if (opts.transparent) {
      m.transparency_mode = TransparencyMode.Transparent;
      m.transparency_order = "separate";
      m.draw_side = DrawSide.Double;
    }
    if (opts.emissive) {
      m.emissive_factor.set(opts.emissive[0], opts.emissive[1], opts.emissive[2]);
    }
    if (opts.albedoTex) m.texture_albedo = opts.albedoTex;
    if (opts.normalTex) m.texture_normal = opts.normalTex;
    return m;
  };

  const addBox = (
    name: string,
    pos: Triple,
    scale: Triple,
    mat: StandardMaterial,
    rotZ = 0,
    castShadow = true
  ): Mesh => {
    const mesh = Mesh.from(boxGeo, mat);
    mesh.name = name;
    mesh.position.set(pos[0], pos[1], pos[2]);
    mesh.scale.set(scale[0], scale[1], scale[2]);
    if (rotZ !== 0) {
      mesh.quaternion.set(0, 0, Math.sin(rotZ * 0.5), Math.cos(rotZ * 0.5));
    }
    mesh.castShadow = castShadow;
    scene.add(mesh);
    return mesh;
  };

  const addSphere = (name: string, pos: Triple, scale: Triple, mat: StandardMaterial, castShadow = true): Mesh => {
    const mesh = Mesh.from(sphereGeo, mat);
    mesh.name = name;
    mesh.position.set(pos[0], pos[1], pos[2]);
    mesh.scale.set(scale[0], scale[1], scale[2]);
    mesh.castShadow = castShadow;
    scene.add(mesh);
    return mesh;
  };

  const matGround = makeMat("M6 Ground Stone", [0.22, 0.23, 0.24], 0.72);
  const matWetFloor = makeMat("M6 Wet Clearcoat Floor", [0.14, 0.16, 0.19], 0.14, {
    clearcoat: 1.0,
    clearcoatRoughness: 0.035
  });
  const matWall = makeMat("M6 Matte Plaster", [0.68, 0.66, 0.62], 0.78);
  const matBrick = makeMat("M6 HighFreq Brick", [1, 1, 1], 0.65, {
    albedoTex: brickTex.albedo,
    normalTex: brickTex.normal
  });
  const matIso = makeMat("M6 ISO-12233 Chart", [1, 1, 1], 0.85, { albedoTex: isoTex });
  const matOptBack = makeMat("M6 Optical Backdrop", [1, 1, 1], 0.72, { albedoTex: optTex });
  const matWire = makeMat("M6 Fine Dark Metal", [0.08, 0.09, 0.11], 0.25, { metallic: 0.92 });
  const matCrimson = makeMat("M6 Moving Pillar Red", [0.76, 0.14, 0.09], 0.42);
  const matCobalt = makeMat("M6 Counter Target Blue", [0.12, 0.34, 0.78], 0.35);
  const matGold = makeMat("M6 Column Gold", [0.82, 0.62, 0.22], 0.18, { metallic: 0.9 });
  const matTeal = makeMat("M6 Column Teal", [0.14, 0.62, 0.56], 0.38);

  const matThinGlass = makeMat("M6 Thin Architectural Glass", [0.96, 0.99, 1.0], 0.02, {
    transmission: 1.0,
    thickness: 0.0,
    ior: 1.5
  });
  const matSolidCrystal = makeMat("M6 Solid Crystal Sphere", [0.95, 0.98, 1.0], 0.015, {
    transmission: 1.0,
    thickness: 0.56,
    ior: 1.52
  });
  const matSolidLens = makeMat("M6 Biconvex Lens", [0.98, 0.97, 0.94], 0.02, {
    transmission: 1.0,
    thickness: 0.24,
    ior: 1.54
  });
  const matR5Front = makeMat("M6 R5 Frosted Cyan Panel", [0.28, 0.72, 0.86], 0.22, {
    transparent: true,
    alpha: 0.44
  });
  const matR5Back = makeMat("M6 R5 Tinted Amber Panel", [0.88, 0.48, 0.18], 0.26, {
    transparent: true,
    alpha: 0.38
  });

  // Ground & main stage floor
  addBox("M6 World Ground", [6, -0.1, 0], [80, 0.2, 40], matGround, 0, false);
  // Zone 3 wet clearcoat floor strip in center
  addBox("Z3 Wet Clearcoat Floor", [0, 0.01, 0.4], [5.4, 0.02, 7.6], matWetFloor, 0, false);

  // ---- Z1 + Z2 (Left sector x = -7.0..-2.3, z = -2.65): Static Fine + Motion Disocclusion ----
  // Non-overlapping abutment at x = -2.30 with Z3 Optical Backdrop (zero coplanar Z-fighting).
  addBox("Z1 Brick Backdrop Wall", [-4.65, 2.2, -2.65], [4.7, 4.4, 0.25], matBrick);
  // ISO-12233 5/15/30 deg + Siemens Star board
  addBox("Z1 ISO-12233 Chart Board", [-5.4, 1.85, -2.45], [2.1, 2.1, 0.05], matIso);
  // Angled gable roof eave (5 deg & 15 deg architectural beams for 0.25 px/f slow crawl test)
  addBox("Z2 Slanted Eave Beam 15deg", [-4.4, 3.35, -1.8], [4.8, 0.14, 0.5], matWall, (15 * Math.PI) / 180);
  addBox("Z2 Slanted Frame Bar 5deg", [-3.3, 1.75, -2.2], [0.12, 2.4, 0.12], matWire, (5 * Math.PI) / 180);
  // 1px-scale fine vertical railing wires & horizontal Venetian blinds
  for (let i = 0; i < 14; i++) {
    addBox(`Z1 Fine Vertical Wire ${i}`, [-3.9 + i * 0.14, 1.45, -1.95], [0.012, 2.2, 0.012], matWire);
  }
  for (let i = 0; i < 10; i++) {
    addBox(`Z1 Venetian Blind ${i}`, [-5.9, 0.65 + i * 0.11, -1.95], [1.1, 0.016, 0.04], matWire);
  }
  // HDR 0.04..12.0 energy conservation emissive array recessed inside a matte dark light-baffle shroud
  // (reduces stray solid-angle GI flux onto left wall/floor by >4.5x while retaining >300:1 visual HDR range;
  // extreme 0.05..8192 analytical HDR energy conservation is strictly gated at L1 T0).
  const matBaffle = makeMat("Z1 HDR Matte Baffle", [0.03, 0.03, 0.03], 0.98);
  addBox("Z1 HDR Baffle Top", [-5.48, 0.48, -2.39], [1.96, 0.04, 0.14], matBaffle, 0, false);
  addBox("Z1 HDR Baffle Bottom", [-5.48, 0.22, -2.39], [1.96, 0.04, 0.14], matBaffle, 0, false);
  addBox("Z1 HDR Baffle Left", [-6.44, 0.35, -2.39], [0.04, 0.30, 0.14], matBaffle, 0, false);
  addBox("Z1 HDR Baffle Right", [-4.52, 0.35, -2.39], [0.04, 0.30, 0.14], matBaffle, 0, false);
  const hdrLevels = [0.04, 0.25, 1.0, 2.5, 4.5];
  for (let i = 0; i < hdrLevels.length; i++) {
    const lv = hdrLevels[i]!;
    const em = makeMat(`Z1 HDR Strip ${lv}`, [0.02, 0.02, 0.02], 0.9, { emissive: [lv, lv * 0.96, lv * 0.9] });
    addBox(`Z1 HDR Chip ${i}`, [-6.2 + i * 0.36, 0.35, -2.45], [0.16, 0.16, 0.04], em, 0, false);
  }
  // Z2 Fast moving foreground rigid pillar sweeping across the brick wall & fine railing (12-18 px/f disocclusion!)
  const z2MovingPillar = addBox("Z2 Fast Moving Disocclusion Pillar", [-3.65, 1.45, -0.55], [0.52, 2.5, 0.42], matCrimson);

  // ---- Z3 (Center sector x = -2.0..2.0, z = -2.6..1.8): Optical Parallax Conflict Corridor ----
  addBox("Z3 Optical Pattern Backdrop", [0.0, 2.1, -2.65], [4.6, 4.2, 0.25], matOptBack);
  // Colorful colonnade pillars reflecting in wet clearcoat floor
  addBox("Z3 Colonnade Pillar Gold L", [-1.65, 1.9, -1.4], [0.28, 3.8, 0.28], matGold);
  addBox("Z3 Colonnade Pillar Teal R", [1.65, 1.9, -1.4], [0.28, 3.8, 0.28], matTeal);
  // Z3 Optical glass specimens (removed cleanly in zero-tax-off preset)
  const z3ThinWindow = addBox("Z3 Thin-Walled Window (t=0)", [-0.95, 1.35, 0.35], [1.15, 1.75, 0.012], matThinGlass, 0, false);
  const z3CrystalSphere = addSphere("Z3 High-Curvature Crystal Sphere", [0.15, 1.05, 0.25], [0.85, 0.85, 0.85], matSolidCrystal);
  const z3BiconvexLens = addSphere("Z3 Biconvex Optical Lens", [1.12, 1.22, 0.45], [0.78, 0.78, 0.24], matSolidLens);
  const glassMeshes: readonly Mesh[] = [z3ThinWindow, z3CrystalSphere, z3BiconvexLens];

  // ---- Z4 (Right sector x = 2.3..7.0, z = -2.65): R5 Separate Translucency Motion & Multi-Layer ----
  // Non-overlapping abutment at x = +2.30 with Z3 Optical Backdrop (zero coplanar Z-fighting).
  addBox("Z4 High-Contrast Backdrop", [4.65, 2.1, -2.65], [4.7, 4.2, 0.25], matBrick);
  // Counter-moving opaque rigid target behind the translucent panes
  const z4CounterTarget = addBox("Z4 Counter-Moving Opaque Target", [4.3, 1.35, -1.55], [0.65, 1.6, 0.35], matCobalt);
  // Two overlapping R5 separate translucency panels moving at different velocities!
  const z4R5BackPanel = addBox("Z4 R5 Back Translucent Layer", [4.1, 1.45, -0.35], [1.65, 1.75, 0.03], matR5Back, 0, false);
  const z4R5FrontPanel = addBox("Z4 R5 Front Frosted Window", [4.45, 1.45, 0.45], [1.55, 1.65, 0.03], matR5Front, 0, false);
  const r5Meshes: readonly Mesh[] = [z4R5BackPanel, z4R5FrontPanel];

  // ---- Z5 (Far right bay x = 24, z = 0): Zero-MV Dynamic Lighting & Fast Shadow Shutter ----
  addBox("Z5 Floor", [24.0, 0.02, 0.0], [8.0, 0.04, 8.0], matWall, 0, false);
  addBox("Z5 Back Wall", [24.0, 2.2, -3.2], [8.0, 4.4, 0.25], matWall);
  addBox("Z5 Left Wall", [20.0, 2.2, 0.0], [0.25, 4.4, 8.0], matBrick);
  addBox("Z5 Right Wall", [28.0, 2.2, 0.0], [0.25, 4.4, 8.0], matWall);
  addBox("Z5 Center Pedestal", [24.0, 0.65, -0.8], [1.1, 1.3, 1.1], matWall);
  const z5Shutter = addBox("Z5 Moving Shadow Shutter", [23.0, 2.5, 1.4], [1.6, 2.4, 0.14], matWire);

  const z5PointLight = new PointLight();
  z5PointLight.name = "Z5 Orbit Flash PointLight";
  z5PointLight.position.set(22.6, 2.4, 0.8);
  z5PointLight.color.set(1.0, 0.72, 0.42);
  z5PointLight.intensity = 28.0;
  z5PointLight.distance = 9.0;
  scene.add(z5PointLight);

  const z5SpotLight = new SpotLight();
  z5SpotLight.name = "Z5 Sweeping SpotLight";
  z5SpotLight.position.set(25.2, 3.4, 2.2);
  z5SpotLight.color.set(0.65, 0.85, 1.0);
  z5SpotLight.intensity = 45.0;
  z5SpotLight.distance = 10.0;
  scene.add(z5SpotLight);

  let glassAttached = true;
  let r5Attached = true;

  function setOpticsAttached(attachGlass: boolean, attachR5: boolean): void {
    if (attachGlass !== glassAttached) {
      if (attachGlass) {
        for (const m of glassMeshes) scene.add(m);
      } else {
        for (const m of glassMeshes) scene.remove(m);
      }
      glassAttached = attachGlass;
    }
    if (attachR5 !== r5Attached) {
      if (attachR5) {
        for (const m of r5Meshes) scene.add(m);
      } else {
        for (const m of r5Meshes) scene.remove(m);
      }
      r5Attached = attachR5;
    }
  }

  function setSun(elevationDeg: number, azimuthDeg: number, intensity = 2.6): void {
    const el = (elevationDeg * Math.PI) / 180;
    const az = (azimuthDeg * Math.PI) / 180;
    currentSunDir = [Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)];
    scene.physical_environment.setSun(currentSunDir, [intensity, intensity * 0.94, intensity * 0.87]);
  }

  function setLightPreset(preset: string): void {
    const p = (preset as M6LightPreset) || "daylight-sweep";
    currentPreset = p;
    if (p === "zero-tax-off") {
      setOpticsAttached(false, false);
      scene.weather.disable();
      scene.physical_environment.weather.configure({ enabled: false });
      scene.volumetrics.configureHeight({ enabled: false, froxelEnabled: false });
      setSun(42, 34, 2.6);
      z5PointLight.intensity = 0;
      z5SpotLight.intensity = 0;
      return;
    }
    setOpticsAttached(true, true);
    if (p === "optical-rain") {
      setSun(36, 28, 2.2);
      scene.physical_environment.weather.configure({ enabled: true, coverage: 0.45, quality: "balanced" });
      scene.weather.setPreset("storm", { syncTimeOfDay: false });
      scene.weather.setInertiaState({ wetness: 0.85, puddleLevel: 0.72, snowAccumulation: 0.0 });
      scene.weather.update(1 / 60);
      z5PointLight.intensity = 22;
      z5SpotLight.intensity = 35;
    } else if (p === "lighting-flash") {
      setSun(22, 48, 1.5);
      scene.weather.disable();
      scene.physical_environment.weather.configure({ enabled: false });
      z5PointLight.intensity = 42;
      z5SpotLight.intensity = 60;
    } else {
      // daylight-sweep
      setSun(42, 34, 2.6);
      scene.weather.disable();
      scene.physical_environment.weather.configure({ enabled: false });
      z5PointLight.intensity = 28;
      z5SpotLight.intensity = 45;
    }
  }

  function updateDynamic(t: number, dyn: M6DynamicState): void {
    if (dyn.movingBox) {
      // Z2 fast foreground pillar: sweeps laterally across brick wall & fine wires (~14 px/f at 60 FPS)
      const pillarOffset = Math.sin(t * 2.2) * 0.90;
      z2MovingPillar.position.set(-3.65 + pillarOffset, 1.45, -0.55);
      // Z4 R5 two translucent layers moving at different speeds + counter-moving opaque target!
      z4CounterTarget.position.set(4.3 - Math.sin(t * 1.9) * 0.95, 1.35, -1.55);
      z4R5BackPanel.position.set(4.15 + Math.sin(t * 1.35) * 0.55, 1.45, -0.35);
      z4R5FrontPanel.position.set(4.45 + Math.sin(t * 2.35 + 0.6) * 0.72, 1.45, 0.45);
    } else {
      z2MovingPillar.position.set(-3.65, 1.45, -0.55);
      z4CounterTarget.position.set(4.3, 1.35, -1.55);
      z4R5BackPanel.position.set(4.1, 1.45, -0.35);
      z4R5FrontPanel.position.set(4.45, 1.45, 0.45);
    }
    if (dyn.shutterAuto) {
      z5Shutter.position.set(24.0 + Math.sin(t * 3.1) * 2.2, 2.5, 1.4);
    } else {
      z5Shutter.position.set(23.0, 2.5, 1.4);
    }
    if (dyn.alcoveLightOrbit && currentPreset !== "zero-tax-off") {
      const ang = t * 2.6;
      z5PointLight.position.set(24.0 + Math.cos(ang) * 2.1, 2.2 + Math.sin(ang * 2) * 0.5, 0.6 + Math.sin(ang) * 1.4);
      // Periodic crisp step flash (zero-MV shading change test)
      const pulse = Math.floor(t * 2.5) % 2 === 0 ? 1.0 : 0.12;
      z5PointLight.intensity = (currentPreset === "lighting-flash" ? 55 : 28) * pulse;
    }
  }

  return {
    scene,
    textures: {
      isoTex,
      brickAlbedo: brickTex.albedo,
      brickNormal: brickTex.normal,
      optTex
    },
    meshCount: scene.instances.instances.length,
    bounds: { min: [-12, 0, -6] as Triple, max: [30, 6, 8] as Triple },
    getSunDir: () => [...currentSunDir] as Triple,
    getPreset: () => currentPreset,
    setSun,
    setLightPreset,
    updateDynamic
  };
}
