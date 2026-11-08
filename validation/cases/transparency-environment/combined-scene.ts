import {
  BoxGeometry,
  DrawSide,
  Geometry,
  Mesh,
  Scene,
  StandardMaterial,
  TransparencyMode
} from "../../../engine/src/index.ts";
import { createValleyMedia } from "./combined-media.ts";
import { Attribute } from "../../../engine/src/geometry/Attribute.ts";
import { GeometryBuilder } from "../../../engine/src/geometry/GeometryBuilder.ts";
import { GeometryAttribute } from "../../../engine/src/geometry/GeometryAttribute.ts";

// Historical full combined workload, now owned by this regression case.
// The independent showcases do not import or construct this fixture.
// Local deterministic value noise for the authored demonstration landscape.
function noise(x: number, z: number): number {
  const hash = (a: number, b: number) => {
    let v = Math.imul(a, 374761393) ^ Math.imul(b, 668265263);
    v = Math.imul(v ^ (v >>> 13), 1274126177);
    return ((v ^ (v >>> 16)) >>> 0) / 4294967295;
  };
  const ix = Math.floor(x),
    iz = Math.floor(z);
  const fx = x - ix,
    fz = z - iz;
  const u = fx * fx * (3 - 2 * fx),
    v = fz * fz * (3 - 2 * fz);
  const top = hash(ix, iz) * (1 - u) + hash(ix + 1, iz) * u;
  const bottom = hash(ix, iz + 1) * (1 - u) + hash(ix + 1, iz + 1) * u;
  return top * (1 - v) + bottom * v;
}

/** Metres; flat valley floor around the independent horizontal gallery. */
export function terrainHeight(x: number, z: number): number {
  const distance = Math.hypot(x, z);
  const t = Math.min(1, Math.max(0, (distance - 320) / 1100));
  const ridge = (px: number, pz: number, width: number, height: number) =>
    height * Math.exp(-(((x - px) / width) ** 2 + ((z - pz) / (width * 0.6)) ** 2));
  const mountains =
    ridge(-3800, -4700, 2800, 1700) +
    ridge(1800, -6600, 3100, 2100) +
    ridge(6400, -3900, 2300, 1300) +
    ridge(-6800, 1800, 2600, 1100);
  const folded = 1 - Math.abs(2 * noise(x / 1300, z / 1300) - 1);
  const detail = 130 * noise(x / 700, z / 700) + 55 * noise(x / 230, z / 230) + 18 * noise(x / 85, z / 85);
  return t * t * (3 - 2 * t) * (mountains * (0.55 + 0.45 * folded) + detail - 65);
}

function geometry(
  name: string,
  positions: number[],
  normals: number[],
  uv: number[],
  indices: number[],
  colors?: number[]
): Geometry {
  const builder = new GeometryBuilder();
  builder.name = name;
  builder.index = Attribute.from(new Uint32Array(indices), 1, "index");
  builder.addAttribute(Attribute.from(new Float32Array(positions), 3, GeometryAttribute.Position));
  builder.addAttribute(Attribute.from(new Float32Array(normals), 3, GeometryAttribute.Normal));
  builder.addAttribute(Attribute.from(new Float32Array(uv), 2, GeometryAttribute.Uv0));
  if (colors) {
    builder.addAttribute(Attribute.from(new Float32Array(colors), 3, GeometryAttribute.Color));
  }
  builder.computeTangents();
  return new Geometry(builder.toSourceGeometry({ sourceId: name }));
}

function terrainTile(tileX: number, tileZ: number): Geometry {
  const positions: number[] = [],
    normals: number[] = [],
    uv: number[] = [],
    indices: number[] = [],
    colors: number[] = [];
  const cells = 512,
    size = 24000;
  for (let row = 0; row <= cells; row++) {
    for (let column = 0; column <= cells; column++) {
      const x = tileX * size - 12000 + (column * size) / cells;
      const z = tileZ * size - 12000 + (row * size) / cells;
      const dx = (terrainHeight(x + 1, z) - terrainHeight(x - 1, z)) / 2;
      const dz = (terrainHeight(x, z + 1) - terrainHeight(x, z - 1)) / 2;
      const length = Math.hypot(dx, 1, dz);
      const height = terrainHeight(x, z);
      positions.push(x, height, z);
      const slope = 1 - 1 / length;
      const rock = Math.min(1, Math.max(slope * 3.5, (height - 650) / 800));
      const snow = Math.min(1, Math.max(0, (height - 1550) / 350)) * Math.max(0, 1 - slope * 2);
      const variation = 0.83 + 0.22 * noise(x / 120, z / 120);
      const grass = [0.17, 0.235, 0.095],
        stone = [0.34, 0.31, 0.265],
        summit = [0.73, 0.77, 0.79];
      for (let c = 0; c < 3; c++) {
        colors.push(
          ((grass[c]! * (1 - rock) + stone[c]! * rock) * (1 - snow) + summit[c]! * snow) * variation
        );
      }
      normals.push(-dx / length, 1 / length, -dz / length);
      uv.push(column / cells, row / cells);
      if (row < cells && column < cells) {
        const a = row * (cells + 1) + column,
          b = a + cells + 1;
        indices.push(a, b, a + 1, a + 1, b, b + 1);
      }
    }
  }
  return geometry(`Weather terrain ${tileX}/${tileZ}`, positions, normals, uv, indices, colors);
}

// Reuses the latitude/longitude construction from the local sky-atmosphere
// example, including pole triangle exclusion and the same outward winding.
function sphere(): Geometry {
  const positions: number[] = [],
    normals: number[] = [],
    uv: number[] = [],
    indices: number[] = [];
  const rings = 64,
    segments = 96;
  for (let ring = 0; ring <= rings; ring++) {
    const phi = (ring / rings) * Math.PI;
    for (let segment = 0; segment <= segments; segment++) {
      const theta = (segment / segments) * Math.PI * 2;
      const n = [Math.sin(phi) * Math.cos(theta), Math.cos(phi), Math.sin(phi) * Math.sin(theta)];
      positions.push(...n);
      normals.push(...n);
      uv.push(segment / segments, ring / rings);
    }
  }
  for (let ring = 0; ring < rings; ring++) {
    for (let segment = 0; segment < segments; segment++) {
      const a = ring * (segments + 1) + segment,
        b = a + segments + 1;
      if (ring > 0) {
        indices.push(a, a + 1, b);
      }
      if (ring < rings - 1) {
        indices.push(a + 1, b + 1, b);
      }
    }
  }
  return geometry("Weather shared sphere", positions, normals, uv, indices);
}

function material(name: string, rgb: readonly number[], roughness: number, metallic = 0): StandardMaterial {
  const m = new StandardMaterial();
  m.name = name;
  m.diffuse_color.set(rgb[0]!, rgb[1]!, rgb[2]!, 1);
  m.roughness_factor = roughness;
  m.metallic_factor = metallic;
  return m;
}

export const GALLERY_CAMERA = {
  position: [225, 127, 335],
  target: [32, 43, -22]
} as const;

export function createWeatherScene() {
  const scene = new Scene();
  const media = createValleyMedia(scene);
  const terrain = material("Slate grass terrain", [1, 1, 1], 0.94);
  let triangles = 0,
    instances = 0;
  const gallery: Mesh[] = [];
  let terrainReady = false;
  const add = (mesh: Mesh): Mesh => {
    if (terrainReady) {
      gallery.push(mesh);
    } else {
      scene.add(mesh);
    }
    instances++;
    triangles += mesh.geometry.getIndexCount() / 3;
    return mesh;
  };
  add(Mesh.from(terrainTile(0, 0), terrain));
  terrainReady = true;
  const stone = material("Warm limestone", [0.42, 0.38, 0.3], 0.76);
  const platform = add(Mesh.from(new BoxGeometry(260, 3, 160), stone));
  platform.position.set(0, 2, 0);
  const detailBox = new BoxGeometry(1, 1, 1);
  const basalt = material("Basalt architectural trim", [0.055, 0.075, 0.072], 0.72);
  const brass = material("Satin brass inlay", [0.58, 0.35, 0.11], 0.28, 0.8);
  const box = (
    name: string,
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    m: StandardMaterial
  ) => {
    const mesh = add(Mesh.from(detailBox, m));
    mesh.name = name;
    mesh.position.set(x, y, z);
    mesh.scale.set(sx, sy, sz);
    return mesh;
  };
  box("Floating dark plinth", 0, -0.5, 0, 266, 2, 166, basalt);
  for (const x of [-70, 0, 70]) {
    box("Inset sphere pedestal", x, 4, -12, 51, 1, 51, basalt);
    box("Brass pedestal edge", x, 4.6, 13, 48, 0.22, 0.7, brass);
  }
  box("Front brass reveal", 0, 3.55, 78, 254, 0.16, 0.6, brass);
  // Minimal architectural backdrop creates depth and real sun occlusion in fog.
  for (const x of [-150, 150]) {
    box("Valley light column", x, 35, -100, 5, 70, 5, basalt);
    box("Brass cap", x, 70.5, -100, 6, 1, 6, brass);
  }
  // Open stone ribs are ordinary shadow-casting geometry. Sunlight through
  // their gaps forms real volumetric shafts in the shared height/local fog.
  for (let i = 0; i < 6; i++) {
    box("Sun court stone rib", -245 + i * 76, 96, -365, 17, 192, 28, stone);
  }
  box("Sun court lintel", -55, 193, -365, 414, 9, 31, stone);
  const lamp = material("Warm lamp aperture", [0.7, 0.42, 0.12], 0.4);
  lamp.emissive_factor.set(2.2, 1.25, 0.35);
  box("Spotlight support", -120, 35, -85, 3, 70, 3, basalt);
  box("Amber light aperture", -120, 73, -85, 8, 4, 8, brass);
  box("Amber aperture face", -120, 70.8, -85, 5, 0.4, 5, lamp);
  const ball = sphere();
  const rough = material("Rough ivory ceramic", [0.72, 0.65, 0.49], 0.85);
  const smooth = material("Glazed jade ceramic", [0.08, 0.3, 0.24], 0.08);
  smooth.clearcoat_factor = 1;
  smooth.clearcoat_roughness_factor = 0.05;
  const metal = material("Polished metal", [0.82, 0.85, 0.89], 0.06, 1);
  for (const [i, m] of [rough, smooth, metal].entries()) {
    const mesh = add(Mesh.from(ball, m));
    mesh.scale.set(22, 22, 22);
    mesh.position.set(-70 + i * 70, 26, -12);
  }
  const mirror = add(Mesh.from(new BoxGeometry(90, 1, 55), metal));
  mirror.position.set(45, 5, 53);
  const pane = geometry(
    "Weather shared transparent plane",
    [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0],
    [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    [0, 0, 1, 0, 1, 1, 0, 1],
    [0, 1, 2, 0, 2, 3]
  );
  const transparentMaterials = [
    [0.68, 0.2, 0.08],
    [0.04, 0.48, 0.34],
    [0.12, 0.3, 0.65]
  ].map((rgb, i) => {
    const m = material(`Transparent ${i}`, rgb, 0.18);
    m.transparency_mode = TransparencyMode.Transparent;
    m.draw_side = DrawSide.Double;
    m.diffuse_color.a = 0.55;
    return m;
  });
  const nearPanels = transparentMaterials.map((m, i) => {
    const mesh = add(Mesh.from(pane, m));
    mesh.scale.set(28, 24, 1);
    mesh.position.set(-66 + i * 17, 29, 53 - i * 7);
    const angle = (i - 1) * 0.55;
    mesh.quaternion.set(0, Math.sin(angle / 2), 0, Math.cos(angle / 2));
    mesh.castShadow = false;
    return mesh;
  });
  const transparentBall = add(Mesh.from(ball, transparentMaterials[1]!));
  transparentBall.position.set(104, 24, 23);
  transparentBall.scale.set(18, 18, 18);
  transparentBall.castShadow = false;
  scene.physical_environment.weather.configure({
    enabled: true,
    coverage: 0.38,
    layers: scene.physical_environment.weather.snapshot().layers.map((l, i) => ({
      ...l,
      altitude: [3300, 7200, 11000][i]!,
      thickness: [1600, 1300, 350][i]!,
      density: [0.018, 0.008, 0.002][i]!
    }))
  });
  const updateMotion = (time: number, enabled: boolean) => {
    nearPanels[0]!.position.x = -66 + (enabled ? Math.sin(time * 0.6) * 30 : 0);
    transparentBall.position.x = 104 + (enabled ? Math.sin(time * 0.4) * 18 : 0);
  };
  // Keep every display object in the same horizontal frame,20m above the valley.
  for (const mesh of gallery) {
    mesh.position.y += 20;
  }
  return {
    scene,
    media,
    rough,
    smooth,
    metal,
    transparentMaterials,
    updateMotion,
    // Admit the complete terrain Product first. Concurrent tiny gallery
    // Products must not choose the initial geometry window for the landscape.
    attachGallery() {
      scene.add(...gallery);
      media.attach();
    },
    setOpacity(alpha: number) {
      for (const m of transparentMaterials) {
        m.diffuse_color.a = alpha;
      }
    },
    metadata: { terrainSizeMetres: 24000, terrainCells: 512, terrainProducts: 1, instances, triangles }
  };
}
