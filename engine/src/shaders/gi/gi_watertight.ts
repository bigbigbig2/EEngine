export const GI_WATERTIGHT_WGSL = /* wgsl */ `
struct GiWatertightSetup {
  origin: vec3f,
  shearX: vec3f,
  shearY: vec3f,
  shearZ: vec3f,
}

fn gi_watertight_setup(origin: vec3f, direction: vec3f) -> GiWatertightSetup {
  let magnitude = abs(direction);
  let zIsX = magnitude.x > magnitude.y && magnitude.x > magnitude.z;
  let zIsY = !zIsX && magnitude.y > magnitude.z;
  let axisZ = select(select(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 1.0, 0.0), zIsY), vec3f(1.0, 0.0, 0.0), zIsX);
  var axisX = axisZ.zxy;
  var axisY = axisX.zxy;
  let directionZ = dot(direction, axisZ);
  if directionZ < 0.0 {
    let swapped = axisX;
    axisX = axisY;
    axisY = swapped;
  }
  let shearX = dot(direction, axisX) / directionZ;
  let shearY = dot(direction, axisY) / directionZ;
  let shearZ = 1.0 / directionZ;
  return GiWatertightSetup(origin, axisX - shearX * axisZ, axisY - shearY * axisZ, shearZ * axisZ);
}

fn gi_watertight_edge(start: vec2f, end: vec2f) -> f32 {
  let reversed = start.x > end.x || (start.x == end.x && start.y > end.y);
  let first = select(start, end, reversed);
  let second = select(end, start, reversed);
  let ordered = select(second.x * first.y - second.y * first.x, 0.0, all(first == second));
  return select(ordered, -ordered, reversed);
}

struct GiWatertightHit {
  accepted: bool,
  unknown: bool,
  front: bool,
  t: f32,
  barycentrics: vec2f,
}

fn gi_watertight_intersect(vertex0: vec3f, vertex1: vec3f, vertex2: vec3f,
  setup: GiWatertightSetup, tMin: f32, tMax: f32) -> GiWatertightHit {
  var miss: GiWatertightHit;
  let relative0 = vertex0 - setup.origin;
  let relative1 = vertex1 - setup.origin;
  let relative2 = vertex2 - setup.origin;
  let projected0 = vec2f(dot(relative0, setup.shearX), dot(relative0, setup.shearY));
  let projected1 = vec2f(dot(relative1, setup.shearX), dot(relative1, setup.shearY));
  let projected2 = vec2f(dot(relative2, setup.shearX), dot(relative2, setup.shearY));
  let weight0 = gi_watertight_edge(projected1, projected2);
  let weight1 = gi_watertight_edge(projected2, projected0);
  let weight2 = gi_watertight_edge(projected0, projected1);
  if !gi_leaf_finite(weight0) || !gi_leaf_finite(weight1) || !gi_leaf_finite(weight2) {
    miss.unknown = true;
    return miss;
  }
  if (weight0 < 0.0 || weight1 < 0.0 || weight2 < 0.0) && (weight0 > 0.0 || weight1 > 0.0 || weight2 > 0.0) {
    return miss;
  }
  let determinant = weight0 + weight1 + weight2;
  if determinant == 0.0 {
    return miss;
  }
  let scaledT = weight0 * dot(relative0, setup.shearZ) + weight1 * dot(relative1, setup.shearZ) +
    weight2 * dot(relative2, setup.shearZ);
  let inverseDeterminant = 1.0 / determinant;
  let t = scaledT * inverseDeterminant;
  if !gi_leaf_finite(determinant) || !gi_leaf_finite(t) || !gi_leaf_finite(inverseDeterminant) {
    miss.unknown = true;
    return miss;
  }
  if t < tMin || t > tMax {
    return miss;
  }
  return GiWatertightHit(true, false, determinant > 0.0, t, vec2f(weight1, weight2) * inverseDeterminant);
}
`;
