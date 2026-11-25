import { giB0PanelCorners } from "../fixtures/gi-b0.mjs";

const dot = (left, right) => left[0] * right[0] + left[1] * right[1] + left[2] * right[2];
const minus = (left, right) => left.map((value, axis) => value - right[axis]);
const cross = (left, right) => [
  left[1] * right[2] - left[2] * right[1],
  left[2] * right[0] - left[0] * right[2],
  left[0] * right[1] - left[1] * right[0],
];
const normalize = (vector) => {
  const length = Math.hypot(...vector);
  return vector.map((value) => value / length);
};
const at = (origin, direction, t) => origin.map((value, axis) => value + direction[axis] * t);

export function giB0ReferenceTriangles(panels) {
  return panels.flatMap((panel) => {
    const corners = giB0PanelCorners(panel);
    const indices =
      panel.sign > 0
        ? [
            [0, 1, 2],
            [0, 2, 3],
          ]
        : [
            [0, 2, 1],
            [0, 3, 2],
          ];
    return indices.map(([first, second, third]) => {
      const origin = corners[first];
      const edgeFirst = minus(corners[second], origin);
      const edgeSecond = minus(corners[third], origin);
      return { origin, edgeFirst, edgeSecond, normal: normalize(cross(edgeFirst, edgeSecond)), panel };
    });
  });
}

export function giB0ExactHit(triangles, origin, direction, limit = Infinity) {
  let closest = null;
  for (const triangle of triangles) {
    const determinantAxis = cross(direction, triangle.edgeSecond);
    const determinant = dot(triangle.edgeFirst, determinantAxis);
    if (Math.abs(determinant) <= 1e-12) {
      continue;
    }
    const relative = minus(origin, triangle.origin);
    const first = dot(relative, determinantAxis) / determinant;
    const secondAxis = cross(relative, triangle.edgeFirst);
    const second = dot(direction, secondAxis) / determinant;
    if (first < 0 || second < 0 || first + second > 1) {
      continue;
    }
    const t = dot(triangle.edgeSecond, secondAxis) / determinant;
    if (t <= 1e-9 || t > limit || (closest && t >= closest.t)) {
      continue;
    }
    closest = {
      t,
      id: triangle.panel.id,
      front: determinant > 0,
      normal: triangle.normal,
      diffuse: triangle.panel.diffuse,
      emission: triangle.panel.emission ?? [0, 0, 0],
    };
  }
  return closest;
}

function randomFrom(seed) {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 2 ** 32;
  };
}

function cosineHemisphere(normal, random) {
  const tangent = normalize(cross(Math.abs(normal[0]) > 0.9 ? [0, 1, 0] : [1, 0, 0], normal));
  const bitangent = cross(normal, tangent);
  const radial = random();
  const phi = 2 * Math.PI * random();
  const tangentWeight = Math.sqrt(radial) * Math.cos(phi);
  const bitangentWeight = Math.sqrt(radial) * Math.sin(phi);
  const normalWeight = Math.sqrt(1 - radial);
  return normal.map(
    (value, axis) => value * normalWeight + tangent[axis] * tangentWeight + bitangent[axis] * bitangentWeight,
  );
}

export function giB0ReferenceBounce(panels, receiver, lighting, samplesPerPoint, skySamplesAtHit, seed) {
  const triangles = giB0ReferenceTriangles(panels);
  const primaryRandom = randomFrom(seed);
  const skyRandom = randomFrom(seed ^ 0xe98d12b3);
  const totals = { sky: [0, 0, 0], sunBounce: [0, 0, 0], skyBounce: [0, 0, 0], emission: [0, 0, 0] };
  const sampleCount = receiver.points.length * samplesPerPoint;
  for (const point of receiver.points) {
    const origin = at(point, receiver.normal, 1e-6);
    for (let sample = 0; sample < samplesPerPoint; sample++) {
      const direction = cosineHemisphere(receiver.normal, primaryRandom);
      const hit = giB0ExactHit(triangles, origin, direction);
      if (!hit) {
        lighting.sky.forEach((radiance, channel) => {
          totals.sky[channel] += radiance;
        });
        continue;
      }
      if (!hit.front) {
        continue;
      }
      const hitOrigin = at(at(origin, direction, hit.t), hit.normal, 1e-6);
      const sun = lighting.sun;
      const cosine = sun ? Math.max(0, dot(hit.normal, sun.direction)) : 0;
      const sunWeight =
        cosine > 0 && !giB0ExactHit(triangles, hitOrigin, sun.direction) ? cosine / Math.PI : 0;
      let escapes = 0;
      if (lighting.sky.some((value) => value !== 0)) {
        for (let skySample = 0; skySample < skySamplesAtHit; skySample++) {
          if (!giB0ExactHit(triangles, hitOrigin, cosineHemisphere(hit.normal, skyRandom))) {
            escapes++;
          }
        }
      }
      for (let channel = 0; channel < 3; channel++) {
        totals.sunBounce[channel] += hit.diffuse[channel] * sunWeight * (sun?.irradiance[channel] ?? 0);
        totals.skyBounce[channel] +=
          (hit.diffuse[channel] * lighting.sky[channel] * escapes) / skySamplesAtHit;
        totals.emission[channel] += hit.emission[channel];
      }
    }
  }
  const paths = Object.fromEntries(
    Object.entries(totals).map(([name, values]) => [name, values.map((value) => value / sampleCount)]),
  );
  const diffuse = paths.sky.map(
    (_, channel) =>
      paths.sky[channel] + paths.sunBounce[channel] + paths.skyBounce[channel] + paths.emission[channel],
  );
  return { diffuse, paths, sampleCount };
}
