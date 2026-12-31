import {
  BoxGeometry,
  DrawSide,
  Mesh,
  Node3D,
  PointLight,
  RectAreaLight,
  Scene,
  StandardMaterial,
  Texture,
  TextureImage,
  TransparencyMode,
  type Vec3Tuple
} from "../../../engine/src/index.ts";
import { encodeFloat16 } from "../../../engine/src/core/Float16.ts";
import { Sampler2D } from "../../../engine/src/texture/Sampler2D.ts";
import { DEMO_CAPTURE_BUDGET } from "../../shared/devtools-host.ts";
import { runExampleApp } from "../../shared/example-app.ts";
import { exampleImageKernels } from "../../shared/image-kernels.ts";
import { geometry, sphere } from "../../shared/showcase-geometry.ts";

export interface TruthMaterialSpec {
  readonly baseColor?: readonly [number, number, number];
  readonly roughness?: number;
  readonly metallic?: number;
  readonly lambert?: boolean;
  readonly emission?: readonly [number, number, number];
  readonly transmission?: number;
  readonly ior?: number;
  readonly thickness?: number;
  readonly attenuationColor?: readonly [number, number, number];
  readonly attenuationDistance?: number;
  readonly doubleSided?: boolean;
  /** Optional procedural alpha-cutout checkerboard (N x N cells, 50% open) for alpha-shadow testing. */
  readonly alphaCheckerCells?: number;
}

export interface TruthObjectSpec {
  readonly type: "plane" | "box" | "sphere";
  readonly center: readonly [number, number, number];
  readonly size?: readonly number[];
  readonly radius?: number;
  readonly normalAxis?: "+y" | "-y" | "+z" | "-z" | "+x" | "-x";
  readonly inward?: boolean;
  readonly material: string;
  readonly castShadow?: boolean;
}

export interface TruthSceneSpec {
  readonly name: string;
  readonly camera: {
    readonly position: readonly [number, number, number];
    readonly target: readonly [number, number, number];
    readonly fovDegrees?: number;
    readonly near?: number;
    readonly far?: number;
    readonly width?: number;
    readonly height?: number;
  };
  readonly sky?: { readonly radiance: readonly [number, number, number] };
  readonly sun?: {
    readonly irradiance: readonly [number, number, number];
    readonly elevationDeg: number;
    readonly azimuthDeg: number;
    readonly angularDiameterDeg?: number;
  };
  readonly points?: ReadonlyArray<{
    readonly position: readonly [number, number, number];
    readonly power_w: number;
    readonly color?: readonly [number, number, number];
    readonly radius?: number;
    readonly castsShadow?: boolean;
  }>;
  readonly rects?: ReadonlyArray<{
    readonly position: readonly [number, number, number];
    readonly direction: readonly [number, number, number];
    readonly right?: readonly [number, number, number];
    readonly width: number;
    readonly height: number;
    readonly power_w: number;
    readonly color?: readonly [number, number, number];
    readonly twoSided?: boolean;
    readonly castsShadow?: boolean;
  }>;
  readonly materials: Readonly<Record<string, TruthMaterialSpec>>;
  readonly objects: ReadonlyArray<TruthObjectSpec>;
}

const DEFAULT_SCENE: TruthSceneSpec = {
  name: "T0-sun-plane",
  camera: { position: [0, 4, 6], target: [0, 0, 0], fovDegrees: 40, width: 320, height: 180 },
  sky: { radiance: [0, 0, 0] },
  sun: { irradiance: [3, 3, 3], elevationDeg: 45, azimuthDeg: 30, angularDiameterDeg: 0.53 },
  materials: { ground: { baseColor: [0.5, 0.5, 0.5], roughness: 1, lambert: true } },
  objects: [{ type: "plane", center: [0, 0, 0], size: [200, 200], normalAxis: "+y", material: "ground" }]
};

declare global {
  interface Window {
    __TRUTH_SCENE__?: TruthSceneSpec;
    __TRUTH_READY__?: boolean;
    __TRUTH_SET_RUNNING__?: (running: boolean) => void;
  }
}

function resolveSceneSpec(query: URLSearchParams): TruthSceneSpec {
  if (window.__TRUTH_SCENE__) return window.__TRUTH_SCENE__;
  const raw = query.get("sceneJson");
  if (raw) return JSON.parse(raw) as TruthSceneSpec;
  return DEFAULT_SCENE;
}

function orientNodePlusZ(node: Node3D, forward: readonly [number, number, number], rightHint?: readonly [number, number, number]): void {
  let fx = forward[0], fy = forward[1], fz = forward[2];
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl; fy /= fl; fz /= fl;
  let rx: number, ry: number, rz: number;
  if (rightHint) {
    const d = rightHint[0] * fx + rightHint[1] * fy + rightHint[2] * fz;
    rx = rightHint[0] - d * fx;
    ry = rightHint[1] - d * fy;
    rz = rightHint[2] - d * fz;
  } else {
    rx = fz; ry = 0; rz = -fx;
  }
  let rl = Math.hypot(rx, ry, rz);
  if (rl < 1e-4) {
    rx = -fy; ry = fx; rz = 0;
    rl = Math.hypot(rx, ry, rz) || 1;
  }
  rx /= rl; ry /= rl; rz /= rl;
  const ux = fy * rz - fz * ry;
  const uy = fz * rx - fx * rz;
  const uz = fx * ry - fy * rx;
  const m00 = rx, m01 = ux, m02 = fx;
  const m10 = ry, m11 = uy, m12 = fy;
  const m20 = rz, m21 = uz, m22 = fz;
  const trace = m00 + m11 + m22;
  let qw: number, qx: number, qy: number, qz: number;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1.0) * 2;
    qw = 0.25 * s; qx = (m21 - m12) / s; qy = (m02 - m20) / s; qz = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1.0 + m00 - m11 - m22) * 2;
    qw = (m21 - m12) / s; qx = 0.25 * s; qy = (m01 + m10) / s; qz = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(1.0 + m11 - m00 - m22) * 2;
    qw = (m02 - m20) / s; qx = (m01 + m10) / s; qy = 0.25 * s; qz = (m12 + m21) / s;
  } else {
    const s = Math.sqrt(1.0 + m22 - m00 - m11) * 2;
    qw = (m10 - m01) / s; qx = (m02 + m20) / s; qy = (m12 + m21) / s; qz = 0.25 * s;
  }
  node.quaternion.set(qx, qy, qz, qw);
}

function makePlaneGeometry(name: string, sx: number, sz: number, axis: NonNullable<TruthObjectSpec["normalAxis"]>) {
  // Basis (U, V, N) with U x V = N matching truth_cycles.py add_plane.
  const bases: Record<string, { u: Vec3Tuple; v: Vec3Tuple; n: Vec3Tuple }> = {
    "+y": { u: [1, 0, 0], v: [0, 0, -1], n: [0, 1, 0] },
    "-y": { u: [1, 0, 0], v: [0, 0, 1], n: [0, -1, 0] },
    "+z": { u: [1, 0, 0], v: [0, 1, 0], n: [0, 0, 1] },
    "-z": { u: [-1, 0, 0], v: [0, 1, 0], n: [0, 0, -1] },
    "+x": { u: [0, 0, -1], v: [0, 1, 0], n: [1, 0, 0] },
    "-x": { u: [0, 0, 1], v: [0, 1, 0], n: [-1, 0, 0] }
  };
  const { u, v, n } = bases[axis]!;
  const hx = sx * 0.5;
  const hz = sz * 0.5;
  const corners: readonly [number, number][] = [
    [-hx, -hz],
    [hx, -hz],
    [hx, hz],
    [-hx, hz]
  ];
  const positions: number[] = [];
  const normals: number[] = [];
  for (const [cu, cv] of corners) {
    positions.push(cu * u[0] + cv * v[0], cu * u[1] + cv * v[1], cu * u[2] + cv * v[2]);
    normals.push(n[0], n[1], n[2]);
  }
  const uv = [0, 0, 1, 0, 1, 1, 0, 1];
  const indices = [0, 1, 2, 0, 2, 3];
  return geometry(name, positions, normals, uv, indices);
}

function makeInwardBoxGeometry(name: string, sx: number, sy: number, sz: number) {
  const hx = sx * 0.5, hy = sy * 0.5, hz = sz * 0.5;
  const faces: Array<{ c: Vec3Tuple; u: Vec3Tuple; v: Vec3Tuple; n: Vec3Tuple; hu: number; hv: number }> = [
    { c: [0, -hy, 0], u: [1, 0, 0], v: [0, 0, -1], n: [0, 1, 0], hu: hx, hv: hz },
    { c: [0, hy, 0], u: [1, 0, 0], v: [0, 0, 1], n: [0, -1, 0], hu: hx, hv: hz },
    { c: [-hx, 0, 0], u: [0, 0, -1], v: [0, 1, 0], n: [1, 0, 0], hu: hz, hv: hy },
    { c: [hx, 0, 0], u: [0, 0, 1], v: [0, 1, 0], n: [-1, 0, 0], hu: hz, hv: hy },
    { c: [0, 0, -hz], u: [1, 0, 0], v: [0, 1, 0], n: [0, 0, 1], hu: hx, hv: hy },
    { c: [0, 0, hz], u: [-1, 0, 0], v: [0, 1, 0], n: [0, 0, -1], hu: hx, hv: hy }
  ];
  const positions: number[] = [];
  const normals: number[] = [];
  const uv: number[] = [];
  const indices: number[] = [];
  let base = 0;
  for (const f of faces) {
    const pts: readonly [number, number][] = [[-f.hu, -f.hv], [f.hu, -f.hv], [f.hu, f.hv], [-f.hu, f.hv]];
    for (const [pu, pv] of pts) {
      positions.push(f.c[0] + pu * f.u[0] + pv * f.v[0], f.c[1] + pu * f.u[1] + pv * f.v[1], f.c[2] + pu * f.u[2] + pv * f.v[2]);
      normals.push(f.n[0], f.n[1], f.n[2]);
    }
    uv.push(0, 0, 1, 0, 1, 1, 0, 1);
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    base += 4;
  }
  return geometry(name, positions, normals, uv, indices);
}

function makeAlphaCheckerTexture(baseColor: readonly [number, number, number], cells: number): Texture {
  const size = 256;
  const sampler = Sampler2D.uint8(4, size, size);
  const toSrgbByte = (lin: number) => {
    const c = Math.max(0, Math.min(1, lin));
    const s = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
    return Math.round(s * 255);
  };
  const r = toSrgbByte(baseColor[0]);
  const g = toSrgbByte(baseColor[1]);
  const b = toSrgbByte(baseColor[2]);
  const dst = sampler.data;
  for (let y = 0; y < size; y++) {
    const cy = Math.floor((y / size) * cells);
    for (let x = 0; x < size; x++) {
      const cx = Math.floor((x / size) * cells);
      const opaque = ((cx + cy) & 1) === 0;
      const off = (y * size + x) * 4;
      dst[off] = r;
      dst[off + 1] = g;
      dst[off + 2] = b;
      dst[off + 3] = opaque ? 255 : 0;
    }
  }
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = 1; // sRGB
  const tex = Texture.from(image);
  tex.label = `alpha-checker-${cells}`;
  return tex;
}

function makeConstantSkyTexture(radiance: readonly [number, number, number]): Texture {
  const sampler = Sampler2D.uint16(4, 16, 16);
  const px = [
    encodeFloat16(Math.max(0, radiance[0])),
    encodeFloat16(Math.max(0, radiance[1])),
    encodeFloat16(Math.max(0, radiance[2])),
    encodeFloat16(1)
  ];
  for (let i = 0; i < sampler.data.length; i++) {
    sampler.data[i] = px[i % 4]!;
  }
  const image = TextureImage.fromSampler2D(sampler);
  image.color_space = 2; // linear float16 HDR
  const tex = Texture.from(image);
  tex.label = "truth-constant-sky";
  return tex;
}

const initialSpec = resolveSceneSpec(new URLSearchParams(location.search));

runExampleApp({
  id: "truth-lab",
  title: `Truth-Lab · ${initialSpec.name}`,
  mode: "procedural",
  panel: false,
  renderer: async (query) => {
    const captureEnabled = query.get("ecp") === "1" || query.get("devtools") !== "0";
    return {
      preset: "standard",
      renderScale: 1,
      autoExposure: false,
      fixedExposure: 1,
      ...(captureEnabled ? { devtoolsBudget: DEMO_CAPTURE_BUDGET } : {}),
      imageTextureKernels: await exampleImageKernels()
    };
  },
  camera: {
    near: initialSpec.camera.near ?? 0.01,
    far: initialSpec.camera.far ?? 1000,
    fovDegrees: initialSpec.camera.fovDegrees ?? 45,
    position: initialSpec.camera.position as Vec3Tuple,
    target: initialSpec.camera.target as Vec3Tuple
  },
  controls: { kind: "orbit", enableDamping: false },
  async setup({ renderer, camera, setRunning }) {
    window.__TRUTH_SET_RUNNING__ = setRunning;
    const spec = resolveSceneSpec(new URLSearchParams(location.search));
    const scene = new Scene();

    // Disable bloom, film grain, vignette, RCAS, and aerial perspective so physical_composite
    // and viewport stay purely radiometric.
    scene.postProcess.set({
      bloom: { enabled: false },
      localExposure: { enabled: false },
      filmFinish: {
        rcasSharpness: 0,
        vignetteIntensity: 0,
        chromaticAberration: 0,
        filmGrainIntensity: 0,
        dithering: false
      }
    });

    // Sky: authored constant radiance (1:1 with Cycles Background Color * Strength).
    const skyRad = spec.sky?.radiance ?? [0, 0, 0];
    scene.lights.environment = makeConstantSkyTexture(skyRad);
    scene.physical_environment.setSource("authored");
    scene.physical_environment.aerialPerspectiveEnabled = false;
    scene.physical_environment.skyLuminanceScale = 1;
    scene.physical_environment.skyIblScale = 1;

    // Sun: authored solar irradiance (ground transmittance = 1.0, exact W/m^2 match with Cycles Sun).
    if (spec.sun) {
      const el = (spec.sun.elevationDeg * Math.PI) / 180;
      const az = (spec.sun.azimuthDeg * Math.PI) / 180;
      const toSun: [number, number, number] = [
        Math.cos(el) * Math.sin(az),
        Math.sin(el),
        Math.cos(el) * Math.cos(az)
      ];
      scene.physical_environment.setSun(toSun, spec.sun.irradiance);
      scene.physical_environment.setSolarEnabled(spec.sun.irradiance.some((v) => v > 0));
      const angDeg = spec.sun.angularDiameterDeg ?? 0.53;
      const angRad = (angDeg * Math.PI) / 180;
      const lightSize = Math.max(0.1, Math.min(16.0, Math.tan(angRad * 0.5) / 0.00465));
      renderer.setVsmSettings({ lightSize });
    } else {
      scene.physical_environment.setSun([0, 1, 0], [0, 0, 0]);
      scene.physical_environment.setSolarEnabled(false);
    }

    // Point lights: Cycles power_w / (4 * pi) == EEngine intensity (cd).
    for (let i = 0; i < (spec.points?.length ?? 0); i++) {
      const pSpec = spec.points![i]!;
      const p = new PointLight();
      p.name = `pt${i}`;
      const c = pSpec.color ?? [1, 1, 1];
      p.color.set(c[0], c[1], c[2], 1);
      p.intensity = pSpec.power_w / (4 * Math.PI);
      p.distance = 0;
      p.radius = pSpec.radius ?? 0;
      p.casts_shadow = pSpec.castsShadow ?? true;
      p.position.set(pSpec.position[0], pSpec.position[1], pSpec.position[2]);
      scene.add(p);
    }

    // Rect area lights: Cycles power_w (flux Phi) == EEngine RectAreaLight.intensity!
    for (let i = 0; i < (spec.rects?.length ?? 0); i++) {
      const rSpec = spec.rects![i]!;
      const r = new RectAreaLight();
      r.name = `rect${i}`;
      const c = rSpec.color ?? [1, 1, 1];
      r.color.set(c[0], c[1], c[2], 1);
      r.width = rSpec.width;
      r.height = rSpec.height;
      r.intensity = rSpec.power_w;
      r.twoSided = rSpec.twoSided ?? false;
      r.distance = 0;
      r.casts_shadow = rSpec.castsShadow ?? true;
      r.position.set(rSpec.position[0], rSpec.position[1], rSpec.position[2]);
      orientNodePlusZ(r, rSpec.direction, rSpec.right);
      scene.add(r);
    }

    // Materials
    const mats = new Map<string, StandardMaterial>();
    for (const [name, mSpec] of Object.entries(spec.materials)) {
      const m = new StandardMaterial();
      m.name = name;
      const bc = mSpec.baseColor ?? [0.8, 0.8, 0.8];
      if (mSpec.alphaCheckerCells && mSpec.alphaCheckerCells > 0) {
        m.diffuse_color.set(1, 1, 1, 1);
        m.texture_albedo = makeAlphaCheckerTexture(bc, mSpec.alphaCheckerCells);
        m.transparency_mode = TransparencyMode.AlphaTested;
        m.alpha_cutoff = 0.5;
        m.draw_side = DrawSide.Double;
      } else {
        m.diffuse_color.set(bc[0], bc[1], bc[2], 1);
      }
      m.roughness_factor = mSpec.roughness ?? 1.0;
      m.metallic_factor = mSpec.metallic ?? 0.0;
      m.diffuse_roughness_factor = 0.0;
      if (mSpec.lambert) {
        m.specular_factor = 0.0;
      }
      if (mSpec.emission) {
        m.emissive_factor.set(mSpec.emission[0], mSpec.emission[1], mSpec.emission[2]);
      }
      if (mSpec.transmission && mSpec.transmission > 0) {
        m.transmission_factor = mSpec.transmission;
        m.ior_factor = mSpec.ior ?? 1.5;
        m.thickness_factor = mSpec.thickness ?? 0.0;
        if (mSpec.attenuationColor) {
          m.attenuation_color.set(
            mSpec.attenuationColor[0],
            mSpec.attenuationColor[1],
            mSpec.attenuationColor[2]
          );
        }
        if (mSpec.attenuationDistance !== undefined) {
          m.attenuation_distance = mSpec.attenuationDistance;
        }
      }
      if (mSpec.doubleSided) {
        m.draw_side = DrawSide.Double;
      }
      mats.set(name, m);
    }

    // Geometry
    const sharedSphere = sphere();
    for (let i = 0; i < spec.objects.length; i++) {
      const o = spec.objects[i]!;
      const mat = mats.get(o.material);
      if (!mat) throw new Error(`Unknown material '${o.material}' on object #${i}`);
      let mesh: Mesh;
      if (o.type === "plane") {
        const sx = o.size?.[0] ?? 10;
        const sz = o.size?.[1] ?? 10;
        const geo = makePlaneGeometry(`plane_${i}`, sx, sz, o.normalAxis ?? "+y");
        mesh = Mesh.from(geo, mat);
        mesh.position.set(o.center[0], o.center[1], o.center[2]);
      } else if (o.type === "box") {
        const sx = o.size?.[0] ?? 1;
        const sy = o.size?.[1] ?? 1;
        const sz = o.size?.[2] ?? 1;
        const geo = o.inward ? makeInwardBoxGeometry(`box_in_${i}`, sx, sy, sz) : new BoxGeometry(sx, sy, sz);
        mesh = Mesh.from(geo, mat);
        mesh.position.set(o.center[0], o.center[1], o.center[2]);
      } else if (o.type === "sphere") {
        const r = o.radius ?? 1;
        mesh = Mesh.from(sharedSphere, mat);
        mesh.position.set(o.center[0], o.center[1], o.center[2]);
        mesh.scale.set(r, r, r);
      } else {
        throw new Error(`Unsupported object type ${(o as { type: string }).type}`);
      }
      mesh.name = `${o.type}_${i}_${o.material}`;
      if (o.castShadow === false) mesh.castShadow = false;
      scene.add(mesh);
    }

    camera.fovDegrees = spec.camera.fovDegrees ?? 45;
    camera.near = spec.camera.near ?? 0.01;
    camera.far = spec.camera.far ?? 1000;
    camera.update();

    return {
      scene,
      onReady() {
        window.__TRUTH_READY__ = true;
      }
    };
  }
});
