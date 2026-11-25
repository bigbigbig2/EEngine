import { GI_B0_EXTENT, GI_B0_MASK_SPLIT } from "./gi-b0.mjs";

export const GI_B0_TRACE = Object.freeze({
  workgroupSize: 64,
  rayWords: 12,
  resultWords: 12,
  cellWords: 4,
  panelWords: 8,
  samplesPerAxis: 8,
  band: 4 / 7,
  stepGuard: 1e-5,
  refineDistance: 1 / 16,
  maxRays: 1024,
  maxPanels: 16,
  maxCellPanels: 4,
  maxSteps: 128,
  maxRefinements: 8,
  status: { hit: 1, clear: 2, escape: 3, unknown: 4 },
  reason: { none: 0, missing: 1, steps: 2, refinements: 3, boundary: 4, capacity: 5, mask: 6, ambiguous: 7 },
  flags: { sky: 1, missing: 2 },
});

const T = GI_B0_TRACE;
const brickWords = T.samplesPerAxis ** 3 / 4;
const missingCell = [2, 1, 1];
const noBrick = 0xffffffff;

function panelDistance(panel, position) {
  const across = position[panel.axis] - panel.plane;
  const outside = panel.span.map(([lower, upper], index) => {
    const coordinate = position[(panel.axis + 1 + index) % 3];
    return Math.max(lower - coordinate, coordinate - upper, 0);
  });
  return Math.hypot(across, ...outside);
}

export function giB0SparseBuffers(panels, distanceAt = panelDistance) {
  if (panels.length > T.maxPanels) {
    throw new RangeError("GI B0 panel capacity exceeded");
  }
  const [width, height, depth] = GI_B0_EXTENT;
  const cells = new Uint32Array(width * height * depth * T.cellWords);
  const panelBytes = new ArrayBuffer(Math.max(1, panels.length) * T.panelWords * 4);
  const panelFloats = new Float32Array(panelBytes);
  const panelWords = new Uint32Array(panelBytes);
  const panelBounds = panels.map((panel, index) => {
    const firstAxis = (panel.axis + 1) % 3;
    const secondAxis = (panel.axis + 2) % 3;
    const minimum = [],
      maximum = [];
    minimum[panel.axis] = maximum[panel.axis] = panel.plane;
    [minimum[firstAxis], maximum[firstAxis]] = panel.span[0];
    [minimum[secondAxis], maximum[secondAxis]] = panel.span[1];
    if (minimum.some((value, axis) => value <= 0 || maximum[axis] >= GI_B0_EXTENT[axis])) {
      throw new RangeError("GI B0 panel must be contained strictly within the test world");
    }
    const offset = index * T.panelWords;
    panelFloats.set(
      [minimum[firstAxis], maximum[firstAxis], minimum[secondAxis], maximum[secondAxis], panel.plane],
      offset,
    );
    panelWords.set([panel.axis, (panel.sign > 0 ? 1 : 0) | (panel.cutout ? 2 : 0), panel.id], offset + 5);
    return { minimum, maximum };
  });
  const bricks = [];
  let maximumCandidates = 0;
  for (let zz = 0; zz < depth; zz++) {
    for (let yy = 0; yy < height; yy++) {
      for (let xx = 0; xx < width; xx++) {
        const coord = [xx, yy, zz];
        const cell = ((zz * height + yy) * width + xx) * T.cellWords;
        const candidates = panels
          .map((panel, index) => ({ panel, index }))
          .filter(({ index }) => {
            const { minimum, maximum } = panelBounds[index];
            return coord.every(
              (position, axis) => position <= maximum[axis] && position + 1 >= minimum[axis],
            );
          });
        maximumCandidates = Math.max(maximumCandidates, candidates.length);
        cells[cell] = noBrick;
        if (candidates.length === 0) {
          continue;
        }
        cells[cell + 2] = candidates.length;
        if (candidates.length > T.maxCellPanels) {
          continue;
        }
        if (candidates.some(({ panel }) => panel.maskExcluded)) {
          cells[cell + 3] = T.reason.mask;
          continue;
        }
        cells[cell] = bricks.length;
        cells[cell + 1] = candidates.reduce((mask, { index }) => mask | (1 << index), 0);
        cells[cell + 3] = coord.every((value, axis) => value === missingCell[axis]) ? T.reason.missing : 0;
        const packed = new Uint32Array(brickWords);
        const samples = T.samplesPerAxis;
        for (let index = 0; index < samples ** 3; index++) {
          const position = [
            index % samples,
            Math.floor(index / samples) % samples,
            Math.floor(index / samples ** 2),
          ].map((local, axis) => coord[axis] + local / (samples - 1));
          const distance = Math.min(...candidates.map(({ panel }) => distanceAt(panel, position)));
          const quantized = Math.min(255, Math.floor(distance * (255 / T.band)));
          packed[index >>> 2] |= quantized << ((index & 3) << 3);
        }
        bricks.push(packed);
      }
    }
  }
  const distances = new Uint32Array(Math.max(1, bricks.length) * brickWords);
  for (const [index, brick] of bricks.entries()) {
    distances.set(brick, index * brickWords);
  }
  return { cells, distances, panels: panelWords, residentBricks: bricks.length, maximumCandidates };
}

export function giB0PackRays(rays) {
  if (rays.length === 0 || rays.length > T.maxRays) {
    throw new RangeError("GI B0 ray capacity exceeded");
  }
  const words = new Uint32Array(rays.length * T.rayWords);
  const floats = new Float32Array(words.buffer);
  for (const [index, ray] of rays.entries()) {
    const offset = index * T.rayWords;
    floats.set([...ray.origin, ray.limit, ...ray.direction], offset);
    words.set(
      [
        ray.steps ?? T.maxSteps,
        ray.refinements ?? T.maxRefinements,
        (ray.skyBoundary ? T.flags.sky : 0) | (ray.missing ? T.flags.missing : 0),
      ],
      offset + 8,
    );
  }
  return words;
}

export function giB0SparseTraceWgsl(continuation = "") {
  const [width, height, depth] = GI_B0_EXTENT;
  return /* wgsl */ `
const EXTENT = vec3i(${width}, ${height}, ${depth});
const STATUS_HIT = ${T.status.hit}u;
const STATUS_CLEAR = ${T.status.clear}u;
const STATUS_ESCAPE = ${T.status.escape}u;
const STATUS_UNKNOWN = ${T.status.unknown}u;
const NO_BRICK = 0xffffffffu;
const AXIS_SAMPLES = ${T.samplesPerAxis}u;
const SAMPLE_SPAN = f32(AXIS_SAMPLES - 1u);
const STEP_GUARD = ${T.stepGuard};

struct Ray {
  origin_limit: vec4f,
  direction: vec4f,
  budget: vec4u,
}

struct Panel {
  bounds: vec4f,
  plane: f32,
  axis: u32,
  flags: u32,
  identity: u32,
}

struct TraceResult {
  classification: vec4u,
  distance_normal: vec4f,
  work: vec4u,
}

@group(0) @binding(0) var<storage, read> cells: array<vec4u>;
@group(0) @binding(1) var<storage, read> distances: array<u32>;
@group(0) @binding(2) var<storage, read> panels: array<Panel>;
@group(0) @binding(3) var<storage, read> rays: array<Ray>;
@group(0) @binding(4) var<storage, read_write> results: array<TraceResult>;

fn terminate(status: u32, reason: u32, distance: f32, work: vec4u) -> TraceResult {
  return TraceResult(vec4u(status, reason, 0u, 0u), vec4f(distance, 0.0, 0.0, 0.0), work);
}

fn distance_lower_bound(brick: u32, local: vec3f) -> f32 {
  let cell = vec3u(min(floor(clamp(local, vec3f(0.0), vec3f(1.0)) * SAMPLE_SPAN), vec3f(SAMPLE_SPAN - 1.0)));
  var lower = 0.0;
  for (var corner = 0u; corner < 8u; corner++) {
    let vertex = cell + vec3u(corner & 1u, (corner >> 1u) & 1u, corner >> 2u);
    let index = (vertex.z * AXIS_SAMPLES + vertex.y) * AXIS_SAMPLES + vertex.x;
    let packed = distances[brick * ${brickWords}u + (index >> 2u)];
    let quantized = (packed >> ((index & 3u) << 3u)) & 255u;
    let sample_distance = f32(quantized) * ${T.band / 255};
    lower = max(lower, sample_distance - length(local - vec3f(vertex) / SAMPLE_SPAN));
  }
  return max(0.0, lower - STEP_GUARD);
}

fn coplanar_overlap(ray: Ray, panel: Panel, near: f32, far: f32) -> bool {
  if (abs(ray.origin_limit[panel.axis] - panel.plane) > STEP_GUARD) {
    return false;
  }
  var enter = near;
  var exit = far;
  for (var span = 0u; span < 2u; span++) {
    let axis = (panel.axis + span + 1u) % 3u;
    let origin = ray.origin_limit[axis];
    let speed = ray.direction[axis];
    let lower = panel.bounds[span * 2u] - STEP_GUARD;
    let upper = panel.bounds[span * 2u + 1u] + STEP_GUARD;
    if (speed == 0.0) {
      if (origin < lower || origin > upper) {
        return false;
      }
      continue;
    }
    let first = (lower - origin) / speed;
    let second = (upper - origin) / speed;
    enter = max(enter, min(first, second));
    exit = min(exit, max(first, second));
  }
  return enter <= exit;
}

fn refine(ray: Ray, input_mask: u32, near: f32, far: f32, work: vec4u) -> TraceResult {
  var result = terminate(STATUS_CLEAR, 0u, far, work);
  var mask = input_mask;
  var tied = false;
  for (var candidate = 0u; candidate < ${T.maxCellPanels}u && mask != 0u; candidate++) {
    let panel_index = firstTrailingBit(mask);
    mask &= mask - 1u;
    let panel = panels[panel_index];
    result.work.w++;
    let axis_speed = ray.direction[panel.axis];
    if (axis_speed == 0.0) {
      if (coplanar_overlap(ray, panel, near, far)) {
        return terminate(STATUS_UNKNOWN, ${T.reason.ambiguous}u, near, result.work);
      }
      continue;
    }
    let distance = (panel.plane - ray.origin_limit[panel.axis]) / axis_speed;
    if (distance < near - STEP_GUARD || distance > far || distance > result.distance_normal.x + STEP_GUARD || distance <= 0.0) {
      continue;
    }
    let position = ray.origin_limit.xyz + ray.direction.xyz * distance;
    let first = position[(panel.axis + 1u) % 3u];
    let second = position[(panel.axis + 2u) % 3u];
    if (first < panel.bounds.x || first > panel.bounds.y || second < panel.bounds.z || second > panel.bounds.w) {
      continue;
    }
    if ((panel.flags & 2u) != 0u && first > mix(panel.bounds.x, panel.bounds.y, ${GI_B0_MASK_SPLIT})) {
      continue;
    }
    let sign_normal = select(-1.0, 1.0, (panel.flags & 1u) != 0u);
    var normal = vec3f(0.0);
    normal[panel.axis] = sign_normal;
    let front = select(0u, 1u, sign_normal * axis_speed < 0.0);
    if (result.classification.x == STATUS_HIT && abs(distance - result.distance_normal.x) <= STEP_GUARD) {
      tied = true;
      result.distance_normal.x = min(distance, result.distance_normal.x);
      continue;
    }
    tied = false;
    result.classification = vec4u(STATUS_HIT, 0u, panel.identity, front);
    result.distance_normal = vec4f(distance, normal);
  }
  if (tied) {
    return terminate(STATUS_UNKNOWN, ${T.reason.ambiguous}u, result.distance_normal.x, result.work);
  }
  return result;
}

fn trace(ray: Ray) -> TraceResult {
  let origin = ray.origin_limit.xyz;
  let direction = ray.direction.xyz;
  let limit = ray.origin_limit.w;
  let wants_sky = (ray.budget.z & ${T.flags.sky}u) != 0u;
  let test_missing = (ray.budget.z & ${T.flags.missing}u) != 0u;
  let direction_step = vec3i(sign(direction));
  var coord = vec3i(floor(origin)) - select(vec3i(0), vec3i(1), (direction < vec3f(0.0)) & (origin == floor(origin)));
  var work = vec4u(0u);
  var distance = 0.0;
  let step_limit = min(ray.budget.x, ${T.maxSteps}u);
  let refine_limit = min(ray.budget.y, ${T.maxRefinements}u);

  for (var step = 0u; step < step_limit; step++) {
    if (any(coord < vec3i(0)) || any(coord >= EXTENT)) {
      if (step > 0u && wants_sky) {
        return terminate(STATUS_ESCAPE, 0u, distance, work);
      }
      return terminate(STATUS_UNKNOWN, ${T.reason.boundary}u, distance, work);
    }
    var exits = vec3f(1e20);
    for (var axis = 0u; axis < 3u; axis++) {
      if (direction[axis] != 0.0) {
        let edge = f32(coord[axis] + select(0, 1, direction[axis] > 0.0));
        exits[axis] = (edge - origin[axis]) / direction[axis];
      }
    }
    let cell_exit = min(exits.x, min(exits.y, exits.z));
    let interval_end = min(cell_exit, limit);
    let index = u32((coord.z * EXTENT.y + coord.y) * EXTENT.x + coord.x);
    let cell = cells[index];
    work.x++;
    if (cell.z > ${T.maxCellPanels}u) {
      return terminate(STATUS_UNKNOWN, ${T.reason.capacity}u, distance, work);
    }
    if (cell.w == ${T.reason.mask}u || (test_missing && cell.w == ${T.reason.missing}u)) {
      return terminate(STATUS_UNKNOWN, cell.w, distance, work);
    }
    if (cell.x != NO_BRICK) {
      work.y++;
      let local = origin + direction * distance - vec3f(coord);
      let lower = distance_lower_bound(cell.x, local);
      if (lower <= ${T.refineDistance}) {
        if (work.z == refine_limit) {
          return terminate(STATUS_UNKNOWN, ${T.reason.refinements}u, distance, work);
        }
        work.z++;
        let refined = refine(ray, cell.y, distance, interval_end, work);
        if (refined.classification.x != STATUS_CLEAR) {
          return refined;
        }
        work = refined.work;
      } else if (lower < interval_end - distance) {
        distance += lower;
        continue;
      }
    }
    distance = interval_end;
    if (limit < cell_exit) {
      if (wants_sky) {
        return terminate(STATUS_UNKNOWN, ${T.reason.boundary}u, distance, work);
      }
      return terminate(STATUS_CLEAR, 0u, distance, work);
    }
    coord += select(vec3i(0), direction_step, exits == vec3f(cell_exit));
    if (any(coord < vec3i(0)) || any(coord >= EXTENT)) {
      if (wants_sky) {
        return terminate(STATUS_ESCAPE, 0u, distance, work);
      }
      if (limit == cell_exit) {
        return terminate(STATUS_CLEAR, 0u, distance, work);
      }
      return terminate(STATUS_UNKNOWN, ${T.reason.boundary}u, distance, work);
    }
    if (distance == limit) {
      if (wants_sky) {
        return terminate(STATUS_UNKNOWN, ${T.reason.boundary}u, distance, work);
      }
      return terminate(STATUS_CLEAR, 0u, distance, work);
    }
  }
  return terminate(STATUS_UNKNOWN, ${T.reason.steps}u, distance, work);
}

@compute @workgroup_size(${T.workgroupSize})
fn run(@builtin(global_invocation_id) invocation: vec3u) {
  if (invocation.x >= arrayLength(&rays)) {
    return;
  }
  results[invocation.x] = trace(rays[invocation.x]);
}
${continuation}
`;
}
