// Reprojected D flicker shared by the GI motion module check (gi-screen-motion-gpu.mjs)
// and the Sponza closure session (validation/labs/gi-visual/closure-page.mjs).
//
// The "same texel" flicker compares D at one texel in two frames; under camera motion
// that texel shows another surface point, so the scene's own spatial variation is
// counted too. Here each current D texel is unprojected with its linear depth (D.a),
// projected with the previous frame's view-projection, and compared with the previous
// D at the same surface point when the depths agree (2 % + 2 cm, as the temporal pass).

const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** Inverse of a column-major 4x4 matrix. */
export function invert(m) {
  const inv = new Float64Array(16);
  inv[0] = m[5] * m[10] * m[15] - m[5] * m[11] * m[14] - m[9] * m[6] * m[15] + m[9] * m[7] * m[14] + m[13] * m[6] * m[11] - m[13] * m[7] * m[10];
  inv[4] = -m[4] * m[10] * m[15] + m[4] * m[11] * m[14] + m[8] * m[6] * m[15] - m[8] * m[7] * m[14] - m[12] * m[6] * m[11] + m[12] * m[7] * m[10];
  inv[8] = m[4] * m[9] * m[15] - m[4] * m[11] * m[13] - m[8] * m[5] * m[15] + m[8] * m[7] * m[13] + m[12] * m[5] * m[11] - m[12] * m[7] * m[9];
  inv[12] = -m[4] * m[9] * m[14] + m[4] * m[10] * m[13] + m[8] * m[5] * m[14] - m[8] * m[6] * m[13] - m[12] * m[5] * m[10] + m[12] * m[6] * m[9];
  inv[1] = -m[1] * m[10] * m[15] + m[1] * m[11] * m[14] + m[9] * m[2] * m[15] - m[9] * m[3] * m[14] - m[13] * m[2] * m[11] + m[13] * m[3] * m[10];
  inv[5] = m[0] * m[10] * m[15] - m[0] * m[11] * m[14] - m[8] * m[2] * m[15] + m[8] * m[3] * m[14] + m[12] * m[2] * m[11] - m[12] * m[3] * m[10];
  inv[9] = -m[0] * m[9] * m[15] + m[0] * m[11] * m[13] + m[8] * m[1] * m[15] - m[8] * m[3] * m[13] - m[12] * m[1] * m[11] + m[12] * m[3] * m[9];
  inv[13] = m[0] * m[9] * m[14] - m[0] * m[10] * m[13] - m[8] * m[1] * m[14] + m[8] * m[2] * m[13] + m[12] * m[1] * m[10] - m[12] * m[2] * m[9];
  inv[2] = m[1] * m[6] * m[15] - m[1] * m[7] * m[14] - m[5] * m[2] * m[15] + m[5] * m[3] * m[14] + m[13] * m[2] * m[7] - m[13] * m[3] * m[6];
  inv[6] = -m[0] * m[6] * m[15] + m[0] * m[7] * m[14] + m[4] * m[2] * m[15] - m[4] * m[3] * m[14] - m[12] * m[2] * m[7] + m[12] * m[3] * m[6];
  inv[10] = m[0] * m[5] * m[15] - m[0] * m[7] * m[13] - m[4] * m[1] * m[15] + m[4] * m[3] * m[13] + m[12] * m[1] * m[7] - m[12] * m[3] * m[5];
  inv[14] = -m[0] * m[5] * m[14] + m[0] * m[6] * m[13] + m[4] * m[1] * m[14] - m[4] * m[2] * m[13] - m[12] * m[1] * m[6] + m[12] * m[2] * m[5];
  inv[3] = -m[1] * m[6] * m[11] + m[1] * m[7] * m[10] + m[5] * m[2] * m[11] - m[5] * m[3] * m[10] - m[9] * m[2] * m[7] + m[9] * m[3] * m[6];
  inv[7] = m[0] * m[6] * m[11] - m[0] * m[7] * m[10] - m[4] * m[2] * m[11] + m[4] * m[3] * m[10] + m[8] * m[2] * m[7] - m[8] * m[3] * m[6];
  inv[11] = -m[0] * m[5] * m[11] + m[0] * m[7] * m[9] + m[4] * m[1] * m[11] - m[4] * m[3] * m[9] - m[8] * m[1] * m[7] + m[8] * m[3] * m[5];
  inv[15] = m[0] * m[5] * m[10] - m[0] * m[6] * m[9] - m[4] * m[1] * m[10] + m[4] * m[2] * m[9] + m[8] * m[1] * m[6] - m[8] * m[2] * m[5];
  const det = m[0] * inv[0] + m[1] * inv[4] + m[2] * inv[8] + m[3] * inv[12];
  return inv.map((v) => v / det);
}

const transform = (m, v) => [0, 1, 2, 3].map((r) => m[r] * v[0] + m[4 + r] * v[1] + m[8 + r] * v[2] + m[12 + r] * v[3]);

/** Camera snapshot: { vp, inverse, position, forward } from a view-projection, position and unit forward. */
export function viewOf(viewProjection, position, forward) {
  const vp = Float64Array.from(viewProjection);
  const length = Math.hypot(...forward);
  return { vp, inverse: invert(vp), position: [...position], forward: forward.map((v) => v / length) };
}

/**
 * Fraction of sampled D texels (every `stride`-th) whose luminance changes by more
 * than 20 % against the reprojected previous D, or null without a comparable pair.
 * `d` / `previous`: { width, height, color (rgb), depth (linear) }; width / height: internal extent.
 * `detail` (optional, W6 flicker source analysis) accumulates compared / flickering
 * texels split by depth edge (a 4-neighbour of the current D differs by more than
 * 2 % + 2 cm) vs interior, near (< 8 m) vs far, and brighter vs darker; the return
 * value does not depend on it.
 */
export function flickerDetail() {
  const bucket = () => ({ compared: 0, flicker: 0 });
  return { edge: bucket(), interior: bucket(), near: bucket(), far: bucket(), brighter: 0, darker: 0 };
}

export function reprojectedFlicker(previous, previousView, d, view, width, height, stride = 3, detail = null) {
  if (!previous || !previousView || previous.width !== d.width) return null;
  const shift = width / d.width;
  let mean = 0, n = 0;
  for (let k = 0; k < d.depth.length; k++) if (d.depth[k] > 0) { mean += lum(d.color[k * 3], d.color[k * 3 + 1], d.color[k * 3 + 2]); n++; }
  mean /= Math.max(1, n);
  let compared = 0, flicker = 0;
  for (let k = 0; k < d.depth.length; k += stride) {
    const depth = d.depth[k];
    if (!(depth > 0)) continue;
    const x = k % d.width, y = Math.floor(k / d.width);
    const ndc = [((x * shift + 0.5) / width) * 2 - 1, 1 - ((y * shift + 0.5) / height) * 2];
    const far = transform(view.inverse, [ndc[0], ndc[1], 0.5, 1]);
    const ray = [0, 1, 2].map((a) => far[a] / far[3] - view.position[a]);
    const along = ray[0] * view.forward[0] + ray[1] * view.forward[1] + ray[2] * view.forward[2];
    const world = view.position.map((v, a) => v + (ray[a] * depth) / along);
    const clip = transform(previousView.vp, [...world, 1]);
    if (!(clip[3] > 0)) continue;
    const u = (clip[0] / clip[3]) * 0.5 + 0.5, v = (clip[1] / clip[3]) * -0.5 + 0.5;
    const px = Math.round((u * width - 0.5) / shift), py = Math.round((v * height - 0.5) / shift);
    if (px < 0 || py < 0 || px >= d.width || py >= d.height) continue;
    const j = py * d.width + px;
    const expected = world.reduce((sum, c, a) => sum + (c - previousView.position[a]) * previousView.forward[a], 0);
    if (!(previous.depth[j] > 0) || Math.abs(previous.depth[j] - expected) > 0.02 * expected + 0.02) continue;
    const la = lum(d.color[k * 3], d.color[k * 3 + 1], d.color[k * 3 + 2]);
    const lb = lum(previous.color[j * 3], previous.color[j * 3 + 1], previous.color[j * 3 + 2]);
    compared++;
    const flickering = Math.abs(la - lb) / Math.max(la, lb, 0.02 * mean, 1e-6) > 0.2;
    if (flickering) flicker++;
    if (detail) {
      let edge = false;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= d.width || ny >= d.height) continue;
        const other = d.depth[ny * d.width + nx];
        if (!(other > 0) || Math.abs(other - depth) > 0.02 * depth + 0.02) edge = true;
      }
      for (const b of [edge ? detail.edge : detail.interior, depth < 8 ? detail.near : detail.far]) {
        b.compared++;
        if (flickering) b.flicker++;
      }
      if (flickering) la > lb ? detail.brighter++ : detail.darker++;
    }
  }
  return compared ? flicker / compared : null;
}
