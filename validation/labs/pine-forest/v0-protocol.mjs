const standardViews = [
  "trunk-near", "canopy-up", "dense-forest", "grass-near", "road-rock", "terrain-far",
  "needle-backlight", "lod-transition"
];
const staticFrames = 72;
const stepSeconds = 1 / 60;
const daylight = [0.39036003, 0.8922514, 0.22306285];
const backlight = [-0.63, 0.3, -0.716];
const topLight = [0, 1, 0];
const basis = ([east, north, up]) => [east, up, -north];
const mix = (start, end, fraction) => start.map((value, axis) => value + (end[axis] - value) * fraction);

function authoredPose(view) {
  const matrix = view.matrix_world;
  const eye = view.eye ?? matrix.slice(0, 3).map((row) => row[3]);
  const target = view.target ?? eye.map((value, axis) => value - matrix[axis][2] * 10);
  const fov = 2 * Math.atan(36 / (2 * (view.lens ?? 35)) / (16 / 9)) * 180 / Math.PI;
  if (![eye, target].every((point) => point.length === 3 && point.every(Number.isFinite)) ||
      eye.every((value, axis) => value === target[axis]) || !(fov > 0 && fov < 180)) {
    throw new Error(`Invalid authored view: ${view.id}`);
  }
  return { eye: basis(eye), target: basis(target), fov };
}

export function pineV0Protocol(authored, source) {
  const poses = Object.fromEntries(standardViews.map((id) => {
    const matches = authored.cameras.filter((candidate) => candidate.id === id);
    if (matches.length !== 1) throw new Error(`Expected exactly one authored view: ${id}`);
    return [id, authoredPose(matches[0])];
  }));
  const lowest = poses["canopy-up"];
  const dense = poses["dense-forest"];
  const slope = poses["terrain-far"];
  const farCanopy = poses["lod-transition"];
  const shots = Object.fromEntries(standardViews.map((id) => [id, {
    light: id === "needle-backlight" ? backlight : daylight,
    poses: Array.from({ length: staticFrames }, () => poses[id])
  }]));
  shots["ground-up"] = { light: daylight, poses: Array.from({ length: staticFrames }, () => ({
    ...lowest, eye: [lowest.eye[0], lowest.eye[1] - 0.7, lowest.eye[2]]
  })) };
  shots["dense-pan"] = { light: daylight, poses: Array.from({ length: staticFrames }, (_, frame) => ({
    ...dense, target: [dense.target[0], dense.target[1], dense.target[2] - 2 + 4 * frame / (staticFrames - 1)]
  })) };
  shots["dense-cut"] = { light: daylight, poses: Array.from({ length: staticFrames }, (_, frame) =>
    frame < 36 ? dense : { ...dense, target: [dense.eye[0], dense.target[1], dense.eye[2] + 10] }) };
  shots["far-slope-down"] = { light: topLight, poses: Array.from({ length: staticFrames }, () => ({
    ...slope, eye: [slope.eye[0], slope.eye[1] + 15, slope.eye[2]]
  })) };
  for (const [suffix, light] of [["front", daylight], ["back", backlight], ["top", topLight]]) {
    shots[`canopy-size-${suffix}`] = {
      light,
      poses: Array.from({ length: staticFrames }, (_, frame) => ({
        ...lowest,
        target: farCanopy.target,
        eye: mix(lowest.eye, farCanopy.eye, Math.floor(frame / 12) / 5)
      }))
    };
  }
  return {
    schema: "pine-vegetation-v0-protocol-v1",
    source,
    render: {
      width: 1920, height: 1080, pixelRatio: 1, scale: 1, exposure: 7,
      near: 0.05, far: 400, sse: 4, stepSeconds, taa: true, jitter: true, vsm: true,
      bloom: false, ao: false, ssr: false, gi: false, wind: false
    },
    shots: Object.fromEntries(Object.entries(shots).map(([id, shot]) => [id, {
      lightDirection: shot.light.map((component) => component / Math.hypot(...shot.light)),
      frames: shot.poses.map((pose, index) => ({ ...pose, index, seconds: index * stepSeconds }))
    }]))
  };
}
