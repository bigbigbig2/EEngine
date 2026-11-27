// Fixed fixtures of the GI B1 one-bounce acceptance (gi-b1-bounce-reference-gpu.mjs). No engine
// imports: the CPU reference can be evaluated on its own, before any GPU run.
// Box: [size, centre, albedo, emission]. ROI predicates take a receiver { position, normal } and
// keep the stable interior of one opaque face (>= 0.2 m from its edges, so no 2x2 tile spans two
// faces). Every value is linear.

const GREY = [0.3, 0.3, 0.3];
const BLACK = [0, 0, 0];
const near = (value, target) => Math.abs(value - target) < 0.01;
const facing = (normal, axis, sign) => normal[axis] === sign;

// --- Window room: the gi-b1-leak room (3 m interior, 0.2 m slabs) with grey walls, so the
// one-bounce reference and the multi-bounce bracket stay close; uniform sky, no sun.
const HALF = 1.5;
const THICK = 0.2;
export const GI_B1_WINDOW_APERTURE = 0.75;

export function giB1WindowRoom(aperture) {
  const wallX = HALF + THICK / 2;
  const side = 2 * HALF + 2 * THICK;
  const a = aperture / 2;
  const east = aperture === 0 ? [[[THICK, 2 * HALF, side], [wallX, 0, 0]]] : [
    [[THICK, HALF - a, side], [wallX, -(HALF + a) / 2, 0]],
    [[THICK, HALF - a, side], [wallX, (HALF + a) / 2, 0]],
    [[THICK, aperture, (side - aperture) / 2], [wallX, 0, -(side + aperture) / 4]],
    [[THICK, aperture, (side - aperture) / 2], [wallX, 0, (side + aperture) / 4]],
  ];
  const slabs = [
    [[side, THICK, side], [0, HALF + THICK / 2, 0]],
    [[side, THICK, side], [0, -HALF - THICK / 2, 0]],
    ...east,
    [[THICK, 2 * HALF, side], [-HALF - THICK / 2, 0, 0]],
    [[2 * HALF, 2 * HALF, THICK], [0, 0, HALF + THICK / 2]],
    [[2 * HALF, 2 * HALF, THICK], [0, 0, -HALF - THICK / 2]],
  ];
  return slabs.map(([size, centre]) => [size, centre, GREY, BLACK]);
}

const inner = (value) => Math.abs(value) < HALF - 0.2;
const outsideWindow = (p) => Math.abs(p[1]) > GI_B1_WINDOW_APERTURE / 2 + 0.2 || Math.abs(p[2]) > GI_B1_WINDOW_APERTURE / 2 + 0.2;

export const GI_B1_WINDOW = {
  name: "window-room",
  sky: [0.5, 0.5, 0.5],
  sun: null,
  latticeCenter: [1.5, 0, 0],
  views: {
    exterior: { from: [4.5, 0.3, 0.4], to: [0, 0, 0] },
    // gi-b1-leak interior pose: faces the window wall from inside.
    interior: { from: [-1.2, 0.2, 0.3], to: [HALF, 0, 0] },
    // Inside, turned back to the west wall, and looking down at the floor.
    interiorBack: { from: [1.1, 0.2, 0.3], to: [-HALF, -0.2, 0] },
    interiorDown: { from: [0.2, 1.2, 0.3], to: [0.4, -HALF, -0.2] },
  },
  rois: [
    // Outer face of the window wall (window square excluded): sees only sky.
    { name: "exterior-wall", view: "exterior", bright: true,
      test: (p, n) => facing(n, 0, 1) && near(p[0], HALF + THICK) && Math.abs(p[1]) < HALF && Math.abs(p[2]) < HALF && outsideWindow(p) },
    // Inner face of the window wall around the opening (same region open and closed).
    { name: "interior-window-wall", view: "interior", interior: true,
      test: (p, n) => facing(n, 0, -1) && near(p[0], HALF) && inner(p[1]) && inner(p[2]) && outsideWindow(p) },
    { name: "interior-west-wall", view: "interiorBack", interior: true,
      test: (p, n) => facing(n, 0, 1) && near(p[0], -HALF) && inner(p[1]) && inner(p[2]) },
    { name: "interior-floor", view: "interiorDown", interior: true,
      test: (p, n) => facing(n, 1, 1) && near(p[1], -HALF) && inner(p[0]) && inner(p[2]) },
  ],
};

// --- Sun gallery: a roofed gallery open to the east. A sunlit red wall stands behind the camera
// (off-screen); the roof shadows the gallery floor, the back wall faces away from the sun, so
// every receiver gets only indirect light (red wall, sunlit floor outside, sky).
const RED = [0.8, 0.1, 0.1];
const SUN = [-0.6, 0.8, 0];

export const GI_B1_GALLERY = {
  name: "sun-gallery",
  sky: [0.1, 0.15, 0.25],
  sun: { direction: SUN, irradiance: [3, 3, 3] },
  latticeCenter: [0, 1, 0],
  boxes: [
    [[12, 0.2, 12], [0, -0.1, 0], GREY, BLACK],
    [[0.2, 2.5, 6], [-2.1, 1.25, 0], GREY, BLACK],
    [[2.4, 0.2, 6], [-1.1, 2.6, 0], GREY, BLACK],
    [[0.2, 2.5, 4], [3.1, 1.25, 0], RED, BLACK],
  ],
  views: {
    gallery: { from: [0.6, 1.3, 0.2], to: [-2, 1, 0] },
    // Turned around: the sunlit red wall on screen. Its D must hold only indirect light; a
    // re-added direct sun (0.8 / pi * 3 * 0.6 = 0.46 red) would fail by far.
    sunlit: { from: [0.4, 1.3, 0.2], to: [3, 1.1, 0] },
  },
  rois: [
    { name: "back-wall", view: "gallery", bright: true,
      test: (p, n) => facing(n, 0, 1) && near(p[0], -2) && p[1] > 0.2 && p[1] < 2.2 && Math.abs(p[2]) < 2 },
    { name: "shaded-floor", view: "gallery",
      test: (p, n) => facing(n, 1, 1) && near(p[1], 0) && p[0] > -1.8 && p[0] < -0.4 && Math.abs(p[2]) < 2 },
    { name: "sunlit-red-wall", view: "sunlit", direct: true,
      test: (p, n) => facing(n, 0, -1) && near(p[0], 3) && p[1] > 0.2 && p[1] < 2.3 && Math.abs(p[2]) < 1.8 },
  ],
};

// --- Emissive panel: black emitter behind the camera lights a grey corner under a dim sky.
export const GI_B1_EMISSIVE = {
  name: "emissive-panel",
  sky: [0.02, 0.02, 0.03],
  sun: null,
  latticeCenter: [0, 1, 0],
  boxes: [
    [[8, 0.2, 8], [0, -0.1, 0], GREY, BLACK],
    [[0.2, 2.5, 6], [-2.1, 1.25, 0], GREY, BLACK],
    [[0.1, 1.5, 2], [1.55, 1.25, 0], BLACK, [2, 1.6, 1]],
  ],
  views: { corner: { from: [0.8, 1.3, 0.2], to: [-2, 0.8, 0] } },
  rois: [
    { name: "lit-wall", view: "corner", bright: true,
      test: (p, n) => facing(n, 0, 1) && near(p[0], -2) && p[1] > 0.2 && p[1] < 2.2 && Math.abs(p[2]) < 2 },
    { name: "lit-floor", view: "corner",
      test: (p, n) => facing(n, 1, 1) && near(p[1], 0) && p[0] > -1.8 && p[0] < 0.6 && Math.abs(p[2]) < 2 },
  ],
};
