// Shared synthetic room of the GI screen-probe module checks (equivalence, motion):
// floor, back wall, side wall, half roof, a pillar and a thin rod. Screen hits at the
// wall base, the pillar edge and the rod; world hits; sky through the roof opening.
export const ROOM_BOXES = Object.freeze([
  { min: [-20, -0.2, -20], max: [20, 0, 20], albedo: 0.5 },
  { min: [-0.3, 0, -3.3], max: [0, 3, 3.3], albedo: [0.7, 0.55, 0.45] },
  { min: [-0.3, 0, -3.3], max: [4, 3, -3], albedo: [0.3, 0.55, 0.3] },
  { min: [-0.3, 2.6, -3.3], max: [1.6, 2.8, 3.3], albedo: 0.6 },
  { min: [0.8, 0, -0.6], max: [1.2, 2.6, -0.2], albedo: [0.75, 0.1, 0.08] },
  { min: [1.5, 0, 0.6], max: [1.55, 2.2, 0.65], albedo: 0.8 }
]);
export const ROOM_POSE = Object.freeze([[3.4, 1.3, 0.9], [0, 0.8, -0.4]]);
const normalize = (v) => {
  const l = Math.hypot(...v);
  return v.map((x) => x / l);
};
export const ROOM_SUN = Object.freeze({ direction: normalize([0.45, 0.8, 0.35]), irradiance: [3.0, 2.7, 2.25] });
export const ROOM_SKY = Object.freeze([0.25, 0.4, 0.8]);

/** Room plus a colonnade and floor clutter: many depth / normal edges in screen,
 * so probes anchored to screen tiles hop between surfaces while the camera moves
 * (the Sponza arcade situation). Used by the motion check. */
export const COLONNADE_BOXES = Object.freeze([
  ...ROOM_BOXES,
  ...Array.from({ length: 8 }, (_, i) => ({ min: [1.9, 0, -2.95 + i * 0.7], max: [2.15, 2.6, -2.7 + i * 0.7], albedo: 0.65 })),
  ...Array.from({ length: 10 }, (_, i) => ({ min: [0.3 + (i % 5) * 0.32, 0, -1.9 + Math.floor(i / 5) * 2.6],
    max: [0.5 + (i % 5) * 0.32, 0.25 + (i % 3) * 0.15, -1.7 + Math.floor(i / 5) * 2.6], albedo: [0.55, 0.45, 0.35] }))
]);
