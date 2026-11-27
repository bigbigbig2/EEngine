import {
  MESH_SDF_BAND_BRIXELS_V1,
  MESH_SDF_BRICK_BRIXELS_V1,
  MESH_SDF_BRICK_SPAN_V1,
} from "../../assets/MeshSdfFormatV1.js";

export function giAssetDistanceWgsl(group: number, firstBinding: number): string {
  return /* wgsl */ `
@group(${group}) @binding(${firstBinding}) var<storage, read> gi_distance_index: array<u32>;
@group(${group}) @binding(${firstBinding + 1}) var<storage, read> gi_distance_pages: array<u32>;
var<private> gi_distance_index_base: u32;
var<private> gi_distance_page_base: u32;

fn gi_distance_word(word: u32) -> u32 {
  return gi_distance_index[gi_distance_index_base + word];
}

fn gi_distance_lower_bound(local: vec3f) -> f32 {
  let center = bitcast<vec3f>(vec3u(gi_distance_word(0), gi_distance_word(1), gi_distance_word(2)));
  let h = bitcast<f32>(gi_distance_word(3));
  let dimensions = vec3u(gi_distance_word(4), gi_distance_word(5), gi_distance_word(6));
  let coordinate = (local - center) / h;
  let grid = floor(coordinate / ${MESH_SDF_BRICK_SPAN_V1}.0);
  if any(grid < vec3f(0.0)) || any(grid >= vec3f(dimensions)) {
    return 0.0;
  }
  let brick = vec3u(grid);
  let key = (brick.z * dimensions.y + brick.y) * dimensions.x + brick.x;
  var begin = 0u;
  var end = gi_distance_word(7);
  while begin < end {
    let middle = (begin + end) >> 1u;
    if gi_distance_word(8u + 2u * middle) < key {
      begin = middle + 1u;
    } else {
      end = middle;
    }
  }
  let inBrick = coordinate - grid * ${MESH_SDF_BRICK_SPAN_V1}.0;
  let nearest = clamp(round(inBrick), vec3f(0.0), vec3f(${MESH_SDF_BRICK_SPAN_V1}.0));
  let sampleIndex = vec3u(nearest);
  var quantized = 255u;
  if begin < gi_distance_word(7) && gi_distance_word(8u + 2u * begin) == key {
    let side = ${MESH_SDF_BRICK_BRIXELS_V1}u;
    let byte = gi_distance_word(9u + 2u * begin) + (sampleIndex.z * side + sampleIndex.y) * side + sampleIndex.x;
    let word = gi_distance_page_base + (byte >> 2u);
    if word >= arrayLength(&gi_distance_pages) {
      return 0.0;
    }
    quantized = (gi_distance_pages[word] >> ((byte & 3u) * 8u)) & 255u;
  }
  let samplePosition = center + (grid * ${MESH_SDF_BRICK_SPAN_V1}.0 + nearest) * h;
  let numericMargin = 1.0e-6 * (length(local) + length(center) + length(samplePosition) + h);
  let distance = f32(quantized) * (${MESH_SDF_BAND_BRIXELS_V1}.0 / 255.0) * h;
  return max(0.0, distance - length(local - samplePosition) - numericMargin);
}

fn gi_distance_empty_prefix(origin: vec3f, direction: vec3f, interval: vec2f, steps: u32) -> f32 {
  let speed = length(direction);
  if !gi_leaf_finite(speed) || !(speed > 0.0) {
    return interval.x;
  }
  var cursor = interval.x;
  for (var step = 0u; step < min(steps, 32u); step++) {
    let distance = gi_distance_lower_bound(origin + direction * cursor);
    let advance = 0.99 * distance / speed;
    let next = cursor + advance;
    if !(next > cursor && next - cursor <= distance / speed) {
      break;
    }
    cursor = next;
    if cursor > interval.y {
      break;
    }
  }
  return cursor;
}
`;
}
