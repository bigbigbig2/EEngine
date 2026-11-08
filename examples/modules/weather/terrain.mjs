// Local scene composition, seed 71. Reuses the old demo's value-noise basis.
// This is an authored height field, not a hydraulic erosion algorithm/port.
export const TERRAIN_REVISION = "atmospheric-valley-4";
export const TERRAIN_CELLS = 448;
const clamp = (x) => Math.min(1, Math.max(0, x));
function noise(x, z) {
  const hash = (a, b) => {
    let v = Math.imul(a + 71, 374761393) ^ Math.imul(b, 668265263);
    v = Math.imul(v ^ (v >>> 13), 1274126177);
    return ((v ^ (v >>> 16)) >>> 0) / 4294967295;
  };
  const ix = Math.floor(x),
    iz = Math.floor(z);
  const fx = x - ix,
    fz = z - iz;
  const u = fx * fx * (3 - 2 * fx),
    v = fz * fz * (3 - 2 * fz);
  return (
    (hash(ix, iz) * (1 - u) + hash(ix + 1, iz) * u) * (1 - v) +
    (hash(ix, iz + 1) * (1 - u) + hash(ix + 1, iz + 1) * u) * v
  );
}
export function terrainHeight(x, z) {
  const wx = x + 650 * (noise(x / 4100 + 9, z / 3900) - 0.5);
  const wz = z + 450 * (noise(x / 3600, z / 4100 + 3) - 0.5);
  const valley = 500 * Math.sin(z / 3500) - 650;
  const side = Math.abs(wx - valley);
  const ridge = (cx, cz, sx, sz, h) => h * Math.exp(-(((wx - cx) / sx) ** 2 + ((wz - cz) / sz) ** 2));
  const mass =
    ridge(-3900, -1800, 2300, 4200, 2350) +
    ridge(4400, -6000, 2800, 5200, 2800) +
    ridge(-5300, -11500, 3500, 2900, 2900) +
    ridge(1100, -18500, 4600, 3300, 3350) +
    ridge(-6500, -24500, 4800, 3100, 3100) +
    ridge(7500, -28000, 6000, 4600, 3450) +
    ridge(2600, 5200, 3800, 2700, 1000);
  const fold = 1 - Math.abs(noise(wx / 1350, wz / 2100) * 2 - 1);
  const channel = Math.pow(1 - Math.abs(noise(wx / 850 + noise(wx / 2400, wz / 1900), wz / 1700) * 2 - 1), 2);
  const valleyMask = 0.28 + 0.72 * clamp(side / 2400);
  const detail = 46 * noise(x / 620, z / 620) + 17 * noise(x / 180, z / 210) + 5 * noise(x / 70, z / 90);
  return 120 + (mass * (0.78 + 0.22 * fold) - Math.min(135, mass * 0.08) * channel) * valleyMask + detail;
}
export function terrainColor(x, z, height, slope) {
  const rock = clamp((slope - 0.17) * 2.7 + (height - 1300) / 2300);
  const snow = clamp((height - 2650) / 650) * clamp(1 - slope * 1.5);
  const meadow = noise(x / 360, z / 380);
  const variation = 0.8 + noise(x / 100, z / 130) * 0.3;
  const grass = [0.105 + meadow * 0.045, 0.14 + meadow * 0.045, 0.065 + meadow * 0.03];
  const stone = [0.25, 0.235, 0.21];
  return grass.map(
    (c, i) => ((c * (1 - rock) + stone[i] * rock) * (1 - snow) + [0.56, 0.59, 0.61][i] * snow) * variation
  );
}
export function createTerrainArrays() {
  const n = TERRAIN_CELLS,
    vertices = (n + 1) ** 2;
  const positions = new Float32Array(vertices * 3),
    normals = new Float32Array(vertices * 3);
  const colors = new Float32Array(vertices * 3),
    uv = new Float32Array(vertices * 2);
  const tangents = new Float32Array(vertices * 4),
    indices = new Uint32Array(n * n * 6);
  for (let row = 0; row <= n; row++) {
    for (let col = 0; col <= n; col++) {
      const u = (col / n) * 2 - 1;
      const x = 2500 * u + 15500 * u ** 3;
      const v = row / n;
      const z = 8000 - 7000 * v - 35000 * v ** 4;
      const y = terrainHeight(x, z),
        at = row * (n + 1) + col;
      const dx = (terrainHeight(x + 2, z) - terrainHeight(x - 2, z)) / 4;
      const dz = (terrainHeight(x, z + 2) - terrainHeight(x, z - 2)) / 4;
      const length = Math.hypot(dx, 1, dz),
        tl = Math.hypot(1, dx);
      positions.set([x, y, z], at * 3);
      normals.set([-dx / length, 1 / length, -dz / length], at * 3);
      // U grows east, V grows south: N cross T points north => handedness -1.
      tangents.set([1 / tl, dx / tl, 0, -1], at * 4);
      uv.set([x / 80, z / 80], at * 2);
      colors.set(terrainColor(x, z, y, 1 - 1 / length), at * 3);
      if (row < n && col < n) {
        const b = at + n + 1;
        indices.set([at, at + 1, b, at + 1, b + 1, b], (row * n + col) * 6);
      }
    }
  }
  return { positions, normals, colors, uv, tangents, indices };
}
