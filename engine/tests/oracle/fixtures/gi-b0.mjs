export const GI_B0_EXTENT = Object.freeze([6, 4, 4]);
export const GI_B0_MASK_SPLIT = 0.5;

export function giB0PanelCorners(panel) {
  const point = (first, second) => {
    const position = [0, 0, 0];
    position[panel.axis] = panel.plane;
    position[(panel.axis + 1) % 3] = panel.span[0][first];
    position[(panel.axis + 2) % 3] = panel.span[1][second];
    return position;
  };
  return [point(0, 0), point(1, 0), point(1, 1), point(0, 1)];
}

export const GI_B0_PANELS = Object.freeze([
  {
    id: 11,
    axis: 0,
    plane: 2.25,
    span: [
      [1, 2],
      [1, 2],
    ],
    sign: -1,
    diffuse: [0.75, 0.08, 0.04],
  },
  {
    id: 22,
    axis: 0,
    plane: 3.125,
    span: [
      [0.5, 3.5],
      [0.5, 3.5],
    ],
    sign: -1,
    diffuse: [0.2, 0.2, 0.2],
  },
]);

const forward = [1, 0, 0];
const backward = [-1, 0, 0];

export const GI_B0_RAYS = Object.freeze([
  {
    name: "clear-to-sky",
    origin: [0.5, 0.25, 0.25],
    direction: forward,
    limit: 8,
    skyBoundary: true,
    expected: { kind: "escape", t: 5.5 },
  },
  {
    name: "bounded-clear",
    origin: [0.5, 1.5, 1.75],
    direction: forward,
    limit: 1.5,
    expected: { kind: "clear", t: 1.5 },
  },
  {
    name: "truncated-not-sky",
    origin: [0.5, 1.5, 1.75],
    direction: forward,
    limit: 1.5,
    skyBoundary: true,
    expected: { kind: "unknown", reason: "boundary", t: 1.5 },
  },
  {
    name: "uncertified-boundary",
    origin: [0.5, 0.25, 0.25],
    direction: forward,
    limit: 8,
    expected: { kind: "unknown", reason: "boundary", t: 5.5 },
  },
  {
    name: "back-wall",
    origin: [0.5, 2.5, 1.5],
    direction: forward,
    limit: 8,
    skyBoundary: true,
    expected: { kind: "hit", t: 2.625, id: 22, front: true, normal: [-1, 0, 0] },
  },
  {
    name: "inside-thin-edge",
    origin: [0.5, 2 - 1 / 1024, 1.75],
    direction: forward,
    limit: 8,
    expected: { kind: "hit", t: 1.75, id: 11, front: true, normal: [-1, 0, 0] },
  },
  {
    name: "outside-thin-edge",
    origin: [0.5, 2 + 1 / 1024, 1.75],
    direction: forward,
    limit: 8,
    expected: { kind: "hit", t: 2.625, id: 22, front: true, normal: [-1, 0, 0] },
  },
  {
    name: "reverse-from-grid-plane",
    origin: [3, 1.25, 1.5],
    direction: backward,
    limit: 3,
    expected: { kind: "hit", t: 0.75, id: 11, front: false, normal: [-1, 0, 0] },
  },
  {
    name: "diagonal-cell-tie",
    origin: [0.5, 0.5, 1.75],
    direction: [Math.SQRT1_2, Math.SQRT1_2, 0],
    limit: 7,
    expected: { kind: "hit", t: 2.625 / Math.SQRT1_2, id: 22, front: true, normal: [-1, 0, 0] },
  },
  {
    name: "missing-front-page",
    origin: [0.5, 1.5, 1.75],
    direction: forward,
    limit: 8,
    missing: true,
    skyBoundary: true,
    expected: { kind: "unknown", reason: "missing", t: 1.5 },
  },
  {
    name: "step-limit",
    origin: [0.5, 1.5, 1.75],
    direction: forward,
    limit: 8,
    steps: 1,
    skyBoundary: true,
    expected: { kind: "unknown", reason: "steps", t: 0.5 },
  },
  {
    name: "refinement-limit",
    origin: [2.125, 1.5, 1.5],
    direction: forward,
    limit: 3,
    refinements: 0,
    expected: { kind: "unknown", reason: "refinements" },
  },
  {
    name: "coplanar-is-not-clear",
    origin: [2.25, 1.25, 0.5],
    direction: [0, 0, 1],
    limit: 3,
    expected: { kind: "unknown", reason: "ambiguous" },
  },
  {
    name: "parallel-beside-thin-edge",
    origin: [2.25, 2 + 1 / 1024, 0.5],
    direction: [0, 0, 1],
    limit: 3,
    expected: { kind: "clear", t: 3 },
  },
]);

export const GI_B0_RED_WALL = Object.freeze({
  panels: [
    {
      id: 31,
      axis: 0,
      plane: 4,
      span: [
        [0.5, 3],
        [1.5, 2.5],
      ],
      sign: -1,
      diffuse: [0.75, 0.08, 0.04],
    },
  ],
  neutralDiffuse: [0.28, 0.28, 0.28],
  receiver: {
    points: [
      [2, 1, 1.875],
      [2, 1, 2],
      [2, 1, 2.125],
    ],
    normal: [0, 1, 0],
  },
  camera: { eye: [2, 1.5, 4], forward: [0, 0, -1], tanHalfFov: Math.tan(Math.PI / 6) },
  lighting: {
    sky: [0.12, 0.12, 0.12],
    sun: { direction: [-1, 0, 0], irradiance: [Math.PI, Math.PI, Math.PI] },
  },
  samplesPerPoint: 8192,
  skySamplesAtHit: 16,
  seed: 0x41c6ce57,
  checkSeed: 0x15795d45,
});
