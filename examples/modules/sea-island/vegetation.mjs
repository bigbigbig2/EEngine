// Sea Island vegetation, generated offline. Geometric bamboo clumps (segmented
// culms, twig prisms, folded lanceolate leaves) and pre-baked 10 m x 10 m meadow
// tiles. Leaves and blades are real double-sided geometry, so no alpha textures
// are needed. Each clump/tile is one mesh; repeated glTF nodes become instance
// placements in the cooked release (a few hundred, never one per blade).
import { TAU, smooth, mix, noise, rng, add, sub, mul, cross, length, normalize } from "./mesh.mjs";
import { builder, vert, tri, quad, doubleSided, finish } from "./mesh.mjs";
import { islandSurfaceHeight, islandRadialFraction, islandSurfaceNormal } from "./island.mjs";

export const VEGETATION_REVISION = "sea-island-vegetation-2";

/** Bamboo groves: [x, z, radius] in metres. One sits in the meadow camera's view. */
const GROVES = [
  [-95, -55, 30],
  [-50, 5, 14],
  [-25, -78, 22],
  [40, 30, 30],
  [115, -20, 24],
  [-135, 35, 20],
  [65, -88, 18],
  [150, 55, 16]
];
/** Keep culms out of the authored ground cameras. */
const CLEARINGS = [
  [-30, 40, 8],
  [-62, -22, 6]
];

/** Tube along `centers`; rings perpendicular to the local tangent. */
function tube(m, centers, radii, colorAt, sides, cap = true) {
  const n = centers.length,
    start = m.p.length / 3,
    tangents = [];
  for (let i = 0; i < n; i++) {
    const T = normalize(sub(centers[Math.min(n - 1, i + 1)], centers[Math.max(0, i - 1)]));
    const U = normalize(cross(T, Math.abs(T[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0])),
      V = cross(T, U);
    tangents.push(T);
    for (let j = 0; j < sides; j++) {
      const a = (j / sides) * TAU;
      const offset = add(mul(U, Math.cos(a) * radii[i]), mul(V, Math.sin(a) * radii[i]));
      vert(m, add(centers[i], offset), colorAt(i), [j / sides, i / (n - 1)]);
    }
  }
  for (let i = 0; i + 1 < n; i++) {
    const mid = mul(add(centers[i], centers[i + 1]), 0.5);
    for (let j = 0; j < sides; j++) {
      const a = start + i * sides + j,
        b = start + i * sides + ((j + 1) % sides);
      quad(m, a, b, b + sides, a + sides, (p) => sub(p, mid));
    }
  }
  if (cap) {
    const T = tangents[n - 1],
      last = start + (n - 1) * sides;
    const tip = vert(m, add(centers[n - 1], mul(T, radii[n - 1] * 0.6)), colorAt(n - 1), [0.5, 1]);
    for (let j = 0; j < sides; j++) tri(m, last + j, last + ((j + 1) % sides), tip, () => T);
  }
}

function addLeaf(m, r, p, tangent) {
  const h = r() * TAU;
  const d = normalize([
    tangent[0] * 0.6 + Math.cos(h) * 0.9,
    tangent[1] * 0.6 - 0.5 - 0.4 * r(),
    tangent[2] * 0.6 + Math.sin(h) * 0.9
  ]);
  const L = 0.15 + 0.12 * r(),
    W = L * (0.11 + 0.04 * r());
  let side = cross(d, [0, 1, 0]);
  side = length(side) < 1e-4 ? [1, 0, 0] : normalize(side);
  const up = cross(side, d);
  // u along the leaf, v across it; the tip droops and the midrib is folded up.
  const at = (u, v, lift) =>
    add(add(p, mul(d, u * L)), add(add(mul(side, v * W), mul(up, lift)), [0, -0.18 * L * u * u, 0]));
  const points = [p, at(0.32, 0.5, 0), at(0.35, 0, 0.006), at(0.32, -0.5, 0), at(1, 0, 0)];
  const tip = r() < 0.07 ? [0.25, 0.22, 0.07] : mix([0.06, 0.13, 0.025], [0.12, 0.21, 0.04], r());
  const base = tip.map((v) => v * 0.75);
  doubleSided(
    m,
    points,
    [base, tip, tip, tip, tip],
    [
      [0, 0],
      [0, 0.5],
      [0.5, 0.5],
      [1, 0.5],
      [0.5, 1]
    ],
    [
      [0, 1, 2],
      [0, 2, 3],
      [1, 4, 2],
      [2, 4, 3]
    ]
  );
}

function addCulm(culm, leaves, r, { base, height: H, radius, out, lean, bow, age }) {
  const axis = (s) => {
    const drift = H * Math.sin(lean) * s + bow * H * s * s;
    return [base[0] + out[0] * drift, base[1] + H * Math.cos(lean) * s, base[2] + out[2] * drift];
  };
  // Internodes: short at the base, longest mid-culm, shorter again near the top.
  const nodes = [];
  for (let y = 0; ; ) {
    const s = y / H;
    y += (0.2 + 0.26 * smooth(0, 0.35, s) - 0.08 * smooth(0.7, 1, s)) * (0.9 + 0.2 * r());
    if (y >= H - 0.1) break;
    nodes.push(y);
  }
  const body = mix([0.16, 0.26, 0.06], [0.3, 0.29, 0.11], age * 0.7),
    crown = [0.22, 0.3, 0.08],
    powder = [0.34, 0.35, 0.24];
  // [s, radius factor, powder band] — a swollen node ring with a pale band below it.
  const specs = [[0, 1.06, 0]];
  for (const y of nodes)
    for (const [dy, k, band] of [
      [-0.02, 1, 0.5],
      [0, 1.12, 0],
      [0.02, 1, 0]
    ])
      specs.push([(y + dy) / H, k, band]);
  specs.push([1, 0.8, 0]);
  tube(
    culm,
    specs.map(([s]) => axis(s)),
    specs.map(([s, k]) => radius * (1 - 0.6 * s) * k),
    (i) => {
      const [s, k, band] = specs[i];
      let c = mix(body, crown, smooth(0.3, 1, s));
      if (k > 1.1) c = c.map((v) => v * 0.7);
      return mix(c, powder, band * 0.5);
    },
    8
  );

  let yaw = r() * TAU;
  nodes.forEach((y) => {
    const s = y / H;
    if (s < 0.33) return;
    yaw += Math.PI * (0.85 + 0.3 * r());
    const count = r() < 0.35 ? 3 : 2;
    for (let b = 0; b < count; b++) {
      const by = yaw + b * (0.7 + 0.4 * r());
      const el = ((30 + 20 * r()) * Math.PI) / 180;
      const len = (0.7 + 0.9 * r()) * (1 - 0.5 * smooth(0.75, 1, s));
      const dir = [Math.cos(by) * Math.cos(el), Math.sin(el), Math.sin(by) * Math.cos(el)];
      const start = axis(s);
      const at = (t) => [
        start[0] + dir[0] * len * t,
        start[1] + dir[1] * len * t - 0.3 * len * t * t,
        start[2] + dir[2] * len * t
      ];
      const ts = [0, 0.25, 0.5, 0.75, 1];
      tube(
        culm,
        ts.map(at),
        ts.map((t) => 0.007 * (1 - 0.6 * t)),
        () => crown,
        3,
        false
      );
      for (const [t, k] of [
        [0.3, 3],
        [0.45, 4],
        [0.6, 5],
        [0.75, 6],
        [0.9, 7],
        [1, 6]
      ]) {
        const p = at(t),
          tangent = normalize(sub(at(Math.min(1, t + 0.05)), at(t - 0.05)));
        for (let l = 0; l < k; l++) addLeaf(leaves, r, p, tangent);
      }
    }
  });
}

/** One clump of 11-16 culms within ~1.9 m; returns [culm primitive, leaf primitive]. */
function buildBambooClump(seed) {
  const r = rng(seed),
    culm = builder(),
    leaves = builder();
  const count = 11 + Math.floor(r() * 6);
  for (let i = 0; i < count; i++) {
    const a = r() * TAU,
      d = 1.9 * Math.sqrt(r());
    addCulm(culm, leaves, r, {
      base: [Math.cos(a) * d, -0.3, Math.sin(a) * d],
      height: (7 + 6 * r()) * (1 - 0.35 * (d / 1.9)),
      radius: 0.035 + 0.025 * r(),
      out: normalize([Math.cos(a) + (r() - 0.5) * 0.6, 0, Math.sin(a) + (r() - 0.5) * 0.6]),
      lean: 0.03 + 0.11 * r(),
      bow: 0.015 + 0.04 * r(),
      age: r()
    });
  }
  return [finish(culm), finish(leaves, 0.3)];
}

/** 10 m x 10 m meadow tile centred on the origin, ~1700 tufted blades. */
function buildGrassTile(seed, dry) {
  const r = rng(seed),
    m = builder();
  for (let n = 0; n < 1700; ) {
    const x = (r() - 0.5) * 10,
      z = (r() - 0.5) * 10;
    const tuft = noise(x / 1.3 + seed, z / 1.3 + 7);
    if (r() > 0.3 + 0.7 * tuft) continue;
    n++;
    const yaw = r() * TAU,
      h = (0.28 + 0.42 * r()) * (0.65 + 0.45 * tuft),
      w = 0.022 + 0.018 * r();
    const lean = (0.1 + 0.4 * r()) * h;
    const side = [Math.cos(yaw), 0, Math.sin(yaw)],
      fwd = [-Math.sin(yaw), 0, Math.cos(yaw)];
    const tip =
      r() < (dry ? 0.3 : 0.06) ? [0.3, 0.26, 0.1] : [0.1 + 0.06 * r(), 0.19 + 0.06 * r(), 0.035 + 0.02 * r()];
    const root = [0.025, 0.05, 0.012];
    const center = (s) => [x + fwd[0] * lean * s * s, h * s - 0.04, z + fwd[2] * lean * s * s];
    const points = [],
      colors = [],
      uvs = [];
    for (const s of [0, 0.4, 0.75]) {
      const c = center(s),
        half = (w / 2) * (1 - s) ** 0.7,
        color = mix(root, tip, s ** 0.7);
      points.push(add(c, mul(side, -half)), add(c, mul(side, half)));
      colors.push(color, color);
      uvs.push([0, s], [1, s]);
    }
    points.push(center(1));
    colors.push(tip);
    uvs.push([0.5, 1]);
    doubleSided(m, points, colors, uvs, [
      [0, 1, 3],
      [0, 3, 2],
      [2, 3, 5],
      [2, 5, 4],
      [4, 5, 6]
    ]);
  }
  return finish(m, 0.6);
}

const quatYaw = (a) => [0, Math.sin(a / 2), 0, Math.cos(a / 2)];
/** Rotation taking +Y to the unit vector n. */
function quatTilt(n) {
  const ax = n[2],
    az = -n[0],
    s = Math.hypot(ax, az);
  if (s < 1e-6) return [0, 0, 0, 1];
  const angle = Math.acos(Math.min(1, n[1])),
    k = Math.sin(angle / 2) / s;
  return [ax * k, 0, az * k, Math.cos(angle / 2)];
}
function qmul(a, b) {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]
  ];
}

/** Materials, meshes (material referenced by name) and placement nodes (mesh index local to `meshes`). */
export function createVegetation() {
  const materials = [
    { name: "Meadow grass", roughness: 0.85 },
    { name: "Bamboo culm", roughness: 0.55 },
    { name: "Bamboo leaf", roughness: 0.7 }
  ];
  const meshes = [
    { name: "Meadow tile A", primitives: [{ material: "Meadow grass", ...buildGrassTile(11, false) }] },
    { name: "Meadow tile B", primitives: [{ material: "Meadow grass", ...buildGrassTile(29, true) }] },
    ...[101, 202, 303].map((seed, i) => {
      const [culm, leaf] = buildBambooClump(seed);
      return {
        name: `Bamboo clump ${i + 1}`,
        primitives: [
          { material: "Bamboo culm", ...culm },
          { material: "Bamboo leaf", ...leaf }
        ]
      };
    })
  ];
  const nodes = [],
    r = rng(7);
  let tiles = 0,
    clumps = 0;
  // Meadow tiles: 10 m grid, wholly inside the cliff lip, tilted to the slope,
  // quarter-turn yaw so neighbouring squares still tile.
  for (let gx = -215; gx < 220; gx += 10)
    for (let gz = -165; gz < 165; gz += 10) {
      const cx = gx + 5,
        cz = gz + 5;
      const inside = [
        [0, 0],
        [-5, -5],
        [5, -5],
        [-5, 5],
        [5, 5]
      ].every(([dx, dz]) => islandRadialFraction(cx + dx, cz + dz) < 0.955);
      if (!inside) continue;
      const yaw = Math.floor(r() * 4) * (Math.PI / 2);
      nodes.push({
        name: `meadow-${tiles++}`,
        mesh: noise(cx / 70 + 40, cz / 70) > 0.58 ? 1 : 0,
        translation: [cx, islandSurfaceHeight(cx, cz) - 0.1, cz],
        rotation: qmul(quatTilt(islandSurfaceNormal(cx, cz)), quatYaw(yaw)),
        scale: [1, 1, 1]
      });
    }
  for (const [gx, gz, radius] of GROVES)
    for (let x = gx - radius; x <= gx + radius; x += 5.5)
      for (let z = gz - radius; z <= gz + radius; z += 5.5) {
        const px = x + (r() - 0.5) * 3.6,
          pz = z + (r() - 0.5) * 3.6;
        const d = Math.hypot(px - gx, pz - gz) / radius;
        const keep = r() < 0.92 * (1 - smooth(0.5, 1, d));
        const variant = Math.floor(r() * 3),
          yaw = r() * TAU,
          s = 0.85 + 0.3 * r();
        if (!keep || !(islandRadialFraction(px, pz) < 0.86)) continue;
        if (CLEARINGS.some(([cx, cz, cr]) => Math.hypot(px - cx, pz - cz) < cr)) continue;
        nodes.push({
          name: `bamboo-${clumps++}`,
          mesh: 2 + variant,
          translation: [px, islandSurfaceHeight(px, pz) - 0.05, pz],
          rotation: quatYaw(yaw),
          scale: [s, s, s]
        });
      }
  return { materials, meshes, nodes, counts: { meadowTiles: tiles, bambooClumps: clumps } };
}
