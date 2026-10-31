import { BoxGeometry, DirectionalLight, Mesh, Scene, StandardMaterial } from "../../../engine/src/index.ts";
import { Attribute } from "../../../engine/src/geometry/Attribute.ts";
import { GeometryBuilder } from "../../../engine/src/geometry/GeometryBuilder.ts";
import { Geometry } from "../../../engine/src/geometry/Geometry.ts";
import { GeometryAttribute } from "../../../engine/src/geometry/GeometryAttribute.ts";

type Triple = readonly [number, number, number];

function material(name: string, color: Triple, roughness: number, metallic = 0): StandardMaterial {
  const value = new StandardMaterial();
  value.name = name;
  value.diffuse_color.set(...color, 1);
  value.roughness_factor = roughness;
  value.metallic_factor = metallic;
  return value;
}

function emitter(name: string, color: Triple, intensity: number): StandardMaterial {
  const value = material(name, color, 0.8);
  value.emissive_factor.set(color[0] * intensity, color[1] * intensity, color[2] * intensity, 1);
  return value;
}

// Same Geometry -> canonical source -> GeometryProduct route as the SCGI lab.
// All spheres share this geometry; each instance supplies its own scale.
function sphere(): Geometry {
  const columns = 48;
  const rows = 24;
  const positions: number[] = [];
  const normals: number[] = [];
  const uv: number[] = [];
  const indices: number[] = [];
  for (let row = 0; row <= rows; row++) {
    const phi = (row / rows) * Math.PI;
    for (let column = 0; column <= columns; column++) {
      const theta = (column / columns) * Math.PI * 2;
      const x = Math.sin(phi) * Math.cos(theta);
      const y = Math.cos(phi);
      const z = Math.sin(phi) * Math.sin(theta);
      positions.push(x, y, z);
      normals.push(x, y, z);
      uv.push(column / columns, row / rows);
    }
  }
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const a = row * (columns + 1) + column;
      const b = a + columns + 1;
      if (row > 0) indices.push(a, a + 1, b);
      if (row < rows - 1) indices.push(a + 1, b + 1, b);
    }
  }
  const source = new GeometryBuilder();
  source.name = "Reflection gallery smooth sphere";
  source.index = Attribute.from(new Uint32Array(indices), 1, "index");
  source.addAttribute(Attribute.from(new Float32Array(positions), 3, GeometryAttribute.Position));
  source.addAttribute(Attribute.from(new Float32Array(normals), 3, GeometryAttribute.Normal));
  source.addAttribute(Attribute.from(new Float32Array(uv), 2, GeometryAttribute.Uv0));
  source.ensureNormals();
  source.computeTangents();
  return new Geometry(source.toSourceGeometry({ sourceId: source.name || "procedural" }));
}

export function createSssrScene() {
  const scene = new Scene();
  const instances: Mesh[] = [];
  const unitBox = new BoxGeometry(1, 1, 1);
  const unitSphere = sphere();
  const add = (
    name: string,
    geometry: Geometry,
    size: Triple,
    position: Triple,
    surface: StandardMaterial
  ): Mesh => {
    const mesh = Mesh.from(geometry, surface);
    mesh.name = name;
    mesh.position.set(...position);
    mesh.localTransform.scale.set(...size);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.updateMatrices();
    instances.push(mesh);
    return mesh;
  };
  const box = (name: string, size: Triple, position: Triple, surface: StandardMaterial) =>
    add(name, unitBox, size, position, surface);
  const ball = (name: string, radius: number, position: Triple, surface: StandardMaterial) =>
    add(name, unitSphere, [radius, radius, radius], position, surface);

  const charcoal = material("Charcoal architecture", [0.035, 0.045, 0.055], 0.88);
  const plaster = material("Warm matte plaster", [0.24, 0.22, 0.19], 0.88);
  const trim = material("Dark matte trim", [0.018, 0.024, 0.03], 0.76);
  const porcelain = material("Ivory porcelain", [0.72, 0.68, 0.58], 0.7);
  const chrome = material("Chrome / r 0.06", [0.85, 0.88, 0.92], 0.06, 1);
  const brushed = material("Brushed silver / r 0.26", [0.7, 0.75, 0.8], 0.26, 1);
  const gold = material("Gold / r 0.16", [0.92, 0.59, 0.19], 0.16, 1);
  const red = material("Red enamel / base r 0.38, coat r 0.10", [0.65, 0.025, 0.018], 0.38);
  red.clearcoat_factor = 1;
  red.clearcoat_roughness_factor = 0.1;
  const blue = material("Blue satin", [0.02, 0.16, 0.65], 0.45);
  const orange = material("Orange satin", [0.85, 0.18, 0.025], 0.5);
  const teal = material("Teal satin", [0.015, 0.46, 0.29], 0.48);
  const amberLight = emitter("Amber light geometry", [1, 0.32, 0.045], 2.5);
  const cyanLight = emitter("Cyan light geometry", [0.025, 0.65, 1], 2.5);
  const whiteLight = emitter("White light geometry", [0.9, 0.95, 1], 2);

  box("Foundation", [13, 0.22, 13], [0, -0.14, 0], trim);
  // Three strips reflect the same objects, with only roughness changing.
  for (let lane = 0; lane < 3; lane++) {
    const roughness = [0.07, 0.2, 0.4][lane]!;
    const floor = material(`Floor strip / r ${roughness}`, [0.4, 0.44, 0.48], roughness, 0.8);
    box(`Floor roughness strip ${lane + 1}`, [4.12, 0.08, 12.6], [-4.2 + lane * 4.2, -0.02, 0], floor);
  }
  box("Back wall", [13, 4.8, 0.22], [0, 2.4, -5.8], charcoal);
  box("Side wall", [0.22, 4.8, 11.6], [-6.4, 2.4, 0], plaster);
  box("Back skirting", [12.8, 0.18, 0.15], [0, 0.09, -5.58], trim);
  box("Overhead lintel", [12.8, 0.24, 0.55], [0, 4.6, -5.48], trim);
  box("Overhead light ribbon", [10.8, 0.07, 0.07], [-0.5, 4.42, -5.14], whiteLight);

  // Narrow bright bars reveal hit rejection, blur and ghost trails.
  for (let i = 0; i < 9; i++) {
    box(
      `Back colour bar ${i + 1}`,
      [0.2 + (i % 3) * 0.12, 2.4 + (i % 2) * 0.7, 0.15],
      [-5.45 + i * 0.55, 1.9, -5.57],
      i % 2 === 0 ? cyanLight : amberLight
    );
  }
  box("Mirror frame", [4.3, 3.5, 0.25], [3.55, 2.25, -5.56], trim);
  box("Vertical mirror", [3.95, 3.15, 0.07], [3.55, 2.25, -5.38], chrome);
  for (let i = 0; i < 6; i++) {
    box(
      `Mirror edge marker ${i}`,
      [0.15, 0.23, 0.05],
      [1.58, 0.9 + i * 0.53, -5.3],
      i % 2 === 0 ? whiteLight : charcoal
    );
  }

  const finishes = [chrome, brushed, gold];
  for (let i = 0; i < 3; i++) {
    const x = -4.1 + i * 3.5;
    box(`Sphere pedestal ${i + 1}`, [1.7, 0.3, 1.7], [x, 0.15, -2.15], charcoal);
    ball(`Metal study sphere ${i + 1}`, 0.8, [x, 1.1, -2.15], finishes[i]!);
    box(`Pedestal light ${i + 1}`, [1.45, 0.035, 0.04], [x, 0.28, -1.28], i === 1 ? amberLight : cyanLight);
  }

  box("Polished display table", [3.8, 0.16, 1.8], [-2.25, 1.15, 1.15], brushed);
  for (const x of [-3.8, -0.7]) {
    for (const z of [0.55, 1.75]) {
      box(`Table leg ${x}/${z}`, [0.12, 1.05, 0.12], [x, 0.525, z], trim);
    }
  }
  ball("Red clearcoat sphere", 0.62, [-2.8, 1.85, 1.1], red);
  ball("Blue porcelain sphere", 0.4, [-1.3, 1.63, 1.2], blue);
  box("Ivory table card", [0.08, 0.65, 0.65], [-3.85, 1.56, 1.15], porcelain);
  box("Teal tower", [0.9, 2.3, 0.85], [3.55, 1.15, -0.4], teal);
  box("Orange stack lower", [1.15, 0.65, 1.15], [2.1, 0.325, 1.7], orange);
  box("Orange stack upper", [0.8, 0.85, 0.8], [2.1, 1.075, 1.7], porcelain);
  ball("Gold foreground sphere", 0.55, [0.15, 0.55, 3.05], gold);
  for (let i = 0; i < 5; i++) {
    box(`Thin occluder ${i}`, [0.09, 1.3, 0.09], [4.4 + i * 0.24, 0.65, 2.65], trim);
  }
  box("Occluder light target", [1.5, 0.9, 0.09], [4.85, 1.6, 1.8], amberLight);
  const movingTarget = ball("Moving cyan reflection target", 0.24, [0, 0.85, -0.1], cyanLight);

  const key = new DirectionalLight();
  key.name = "Gallery key";
  key.color.set(1, 0.93, 0.82, 1);
  key.intensity = 3;
  key.casts_shadow = false;
  key.localTransform.position.set(2.5, 7, 4.5);
  key.localTransform.lookAt({ x: 0, y: 0.8, z: -0.6 });
  key.updateMatrices();
  scene.add(...instances, key);
  return {
    scene,
    meshCount: instances.length,
    updateTarget(seconds: number) {
      movingTarget.position.set(Math.sin(seconds * 0.7) * 2.5, 0.85, -0.1);
      movingTarget.updateMatrices();
    }
  };
}
