// Vegetation assembly manifest (docs/design/eengine-vegetation-implementation-2026-11.md §5.2).
//
// One manifest describes, for one glTF scene, which placements become plants of an
// assembly, which become scatter placements (cut into patches by cook stage A), and
// which glTF nodes those placements replace. Everything not replaced stays an
// ordinary instance. Producers: tools/pine-forest-pipeline/derive-vegetation-manifest.mjs
// (Pine, from the frozen identity sidecar) and engine/tools/vegetation/scene-assembly-input.mjs
// (generic glTF). Consumer: engine/tools/cook-offline-scene.mjs --vegetation (M1-8).
import { createHash } from "node:crypto";

export const ASSEMBLY_MANIFEST_SCHEMA = "eengine-vegetation-assembly-manifest-v1";
export const ASSEMBLY_CLASSES = Object.freeze(["tree", "foliageOnly", "solid"]);

/** plants.bin: assembly u32, seed u32, tint u32, flags u32, sourceKey u32×2, reserved u32×2, transform f32×16. */
export const PLANT_ROW_BYTES = 96;
export const PLANT_ROW_FIELDS =
  "assembly u32, seed u32, tint u32, flags u32, sourceA u32, sourceB u32, reserved u32x2, transform f32x16";
/** scatter placements: sourceRow u32, sourceA u32, seed u32, reserved u32, transform f32×16. */
export const SCATTER_ROW_BYTES = 80;
export const SCATTER_ROW_FIELDS = "sourceRow u32, sourceA u32, seed u32, reserved u32, transform f32x16";
/** Default tint: white, dryness 0. */
export const DEFAULT_PLANT_TINT = 0x00ffffff;

/**
 * Scatter rule shared by every manifest producer (decision log M1-2, M1-6): a single-component
 * prototype placed at least minRoots times, p95 world radius ≤ maxRadiusMetres and at most
 * maxTriangles source triangles per instance. The triangle cap is the patch triangle budget
 * divided by the minimum patch size (cells.mjs PATCH_LIMITS: 262,144 / 64), so 64 instances of
 * any scatter prototype always fit one patch; heavier props stay ordinary instances.
 */
export const SCATTER_RULE = Object.freeze({ minRoots: 32, maxRadiusMetres: 1.5, maxTriangles: 4096 });

export function isScatterCandidate({ roots, p95RadiusMetres, triangles }) {
  return roots >= SCATTER_RULE.minRoots && p95RadiusMetres <= SCATTER_RULE.maxRadiusMetres && triangles <= SCATTER_RULE.maxTriangles;
}

export function meshTriangles(gltf, mesh) {
  // Non-indexed primitives (allowed by glTF) draw POSITION.count / 3 triangles.
  return gltf.meshes[mesh].primitives.reduce((s, p) =>
    s + (p.indices !== undefined ? gltf.accessors[p.indices].count : gltf.accessors[p.attributes.POSITION].count) / 3, 0);
}

/** Deterministic 32-bit seed from a stable source key (FNV-1a over the two words). */
export function plantSeed(a, b) {
  let h = 0x811c9dc5;
  for (const word of [a >>> 0, b >>> 0]) {
    for (let i = 0; i < 4; ++i) {
      h ^= (word >>> (i * 8)) & 0xff;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return h >>> 0;
}

/** Column-major 4×4 multiply in f64. */
export function mul4(a, b) {
  const out = new Array(16);
  for (let c = 0; c < 4; ++c) {
    for (let r = 0; r < 4; ++r) {
      let s = 0;
      for (let k = 0; k < 4; ++k) s += a[k * 4 + r] * b[c * 4 + k];
      out[c * 4 + r] = s;
    }
  }
  return out;
}

/** Inverse of a column-major affine 4×4 (last row 0 0 0 1) in f64. */
export function invertAffine(m) {
  const [a, b, c, d, e, f, g, h, i] = [m[0], m[4], m[8], m[1], m[5], m[9], m[2], m[6], m[10]];
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (!Number.isFinite(det) || Math.abs(det) < 1e-30) throw new RangeError("Singular placement transform");
  const inv = [
    (e * i - f * h) / det, (c * h - b * i) / det, (b * f - c * e) / det,
    (f * g - d * i) / det, (a * i - c * g) / det, (c * d - a * f) / det,
    (d * h - e * g) / det, (b * g - a * h) / det, (a * e - b * d) / det
  ];
  const t = [m[12], m[13], m[14]];
  const out = [inv[0], inv[3], inv[6], 0, inv[1], inv[4], inv[7], 0, inv[2], inv[5], inv[8], 0, 0, 0, 0, 1];
  for (let r = 0; r < 3; ++r) out[12 + r] = -(out[r] * t[0] + out[4 + r] * t[1] + out[8 + r] * t[2]);
  return out;
}

/** World placement of one part: plant (f32) × part (f32), composed in f64, rounded to f32. */
export function composePlacement(plantTransform, partTransform) {
  return mul4(plantTransform, partTransform).map(Math.fround);
}

export function matrixError(a, b) {
  let linear = 0, translation = 0;
  for (let i = 0; i < 16; ++i) {
    const d = Math.abs(a[i] - b[i]);
    if (i >= 12 && i < 15) translation = Math.max(translation, d);
    else linear = Math.max(linear, d);
  }
  return { linear, translation };
}

/** Transform tolerance for restoring a placement from plant × part (see the decision log, M1-2). */
export function placementWithinTolerance(error, reference) {
  const scale = Math.max(1, Math.abs(reference[12]), Math.abs(reference[13]), Math.abs(reference[14]));
  return error.linear <= 4e-6 && error.translation <= 2e-6 * scale;
}

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Structural validation independent of the producer. `binaries` maps uri -> bytes.
 * Returns summary counts; throws on the first violation.
 */
export function validateAssemblyManifest(manifest, binaries, gltf) {
  const fail = (message) => {
    throw new RangeError(`Assembly manifest: ${message}`);
  };
  if (manifest.schema !== ASSEMBLY_MANIFEST_SCHEMA) fail("unknown schema");
  const meshes = gltf.meshes ?? [];
  const primitiveExists = (mesh, primitive) =>
    Number.isInteger(mesh) && Number.isInteger(primitive) && meshes[mesh]?.primitives?.[primitive] !== undefined;
  const names = new Set();
  manifest.assemblies.forEach((assembly, index) => {
    if (typeof assembly.name !== "string" || names.has(assembly.name)) fail(`assembly ${index} name missing or duplicate`);
    names.add(assembly.name);
    if (!ASSEMBLY_CLASSES.includes(assembly.class)) fail(`assembly ${assembly.name} class`);
    if (!Array.isArray(assembly.parts) || assembly.parts.length < 2) fail(`assembly ${assembly.name} needs at least 2 parts`);
    const seen = new Set();
    for (const part of assembly.parts) {
      if (!primitiveExists(part.mesh, part.primitive)) fail(`assembly ${assembly.name} part references a missing primitive`);
      if (!Array.isArray(part.transform) || part.transform.length !== 16 || !part.transform.every(Number.isFinite)) {
        fail(`assembly ${assembly.name} part transform`);
      }
      const key = `${part.sourceNode}/${part.mesh}/${part.primitive}`;
      if (seen.has(key)) fail(`assembly ${assembly.name} duplicates part ${key}`);
      seen.add(key);
    }
    for (const field of ["lodScale", "cullDistance"]) {
      const v = assembly[field];
      if (v !== null && !(Number.isFinite(v) && v >= 0)) fail(`assembly ${assembly.name} ${field}`);
    }
  });
  const plants = binaries.get(manifest.plants.uri);
  if (manifest.plants.stride !== PLANT_ROW_BYTES || manifest.plants.fields !== PLANT_ROW_FIELDS) fail("plant row format");
  if (!plants || plants.length !== manifest.plants.count * PLANT_ROW_BYTES || sha256(plants) !== manifest.plants.sha256) {
    fail("plants binary size or hash");
  }
  const view = new DataView(plants.buffer, plants.byteOffset, plants.byteLength);
  const perAssembly = new Array(manifest.assemblies.length).fill(0);
  for (let i = 0; i < manifest.plants.count; ++i) {
    const assembly = view.getUint32(i * PLANT_ROW_BYTES, true);
    if (assembly >= manifest.assemblies.length) fail(`plant ${i} assembly out of range`);
    if (view.getUint32(i * PLANT_ROW_BYTES + 24, true) !== 0 || view.getUint32(i * PLANT_ROW_BYTES + 28, true) !== 0) {
      fail(`plant ${i} reserved words`);
    }
    perAssembly[assembly]++;
  }
  if (perAssembly.some((n) => n === 0)) fail("every assembly needs at least one plant");
  let scatterPlacements = 0;
  for (const scatter of manifest.scatter) {
    if (
      !Array.isArray(scatter.primitives) ||
      scatter.primitives.length === 0 ||
      new Set(scatter.primitives).size !== scatter.primitives.length ||
      !scatter.primitives.every((p) => primitiveExists(scatter.mesh, p))
    ) {
      fail(`scatter ${scatter.name} primitives`);
    }
    const bytes = binaries.get(scatter.placements.uri);
    if (scatter.placements.stride !== SCATTER_ROW_BYTES || scatter.placements.fields !== SCATTER_ROW_FIELDS) fail("scatter row format");
    if (!bytes || bytes.length !== scatter.placements.count * SCATTER_ROW_BYTES || sha256(bytes) !== scatter.placements.sha256) {
      fail(`scatter ${scatter.name} binary size or hash`);
    }
    scatterPlacements += scatter.placements.count;
  }
  if (manifest.terrain !== null && !primitiveExists(manifest.terrain.mesh, manifest.terrain.primitive)) fail("terrain primitive");
  const nodes = gltf.nodes ?? [];
  let previous = -1;
  for (const node of manifest.replacedNodes) {
    if (!Number.isInteger(node) || node <= previous || node >= nodes.length) fail("replacedNodes must be sorted unique node indices");
    previous = node;
  }
  return { assemblies: manifest.assemblies.length, plants: manifest.plants.count, perAssembly, scatterPlacements };
}

/** Class from material alpha modes: all MASK -> foliageOnly, no MASK -> solid, mixed -> tree. */
export function classifyAssembly(gltf, parts) {
  const masks = parts.map((p) => gltf.materials?.[gltf.meshes[p.mesh].primitives[p.primitive].material]?.alphaMode === "MASK");
  if (masks.every(Boolean)) return "foliageOnly";
  if (!masks.some(Boolean)) return "solid";
  return "tree";
}
