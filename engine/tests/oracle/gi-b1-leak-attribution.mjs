/**
 * GI B1 leak attribution (diagnostic only, never a gate). CPU replica of the View gather in
 * gi_view_gather.ts (gi_view_gather_receiver, gi_choose_links, gi_publish_view) over read-back
 * World snapshot buffers, so every gathered interior tile of the sealed room splits into
 * per-corner shares (level, probe position against the walls, relocation, visibility path).
 * Link segments are resolved analytically against the room slabs instead of traced.
 */
const GRID = 8;
const LEVELS = 4;
const LEVEL_PROBES = GRID ** 3;
const SIDE = 6;
const BINS = SIDE * SIDE;
const OCTANTS = 8;
const MIN_SUPPORT = 0.5;
const RISK_SPREAD = 0.5;
const NEAR_WALL = 0.2;

const luminance = (rgb) => 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const addScaled = (a, b, scale) => [a[0] + b[0] * scale, a[1] + b[1] * scale, a[2] + b[2] * scale];
const saturate = (value) => Math.min(Math.max(value, 0), 1);
const signOf = (value) => (value >= 0 ? 1 : -1);

function encode(direction) {
  const l1 = Math.abs(direction[0]) + Math.abs(direction[1]) + Math.abs(direction[2]);
  const x = direction[0] / l1;
  const y = direction[1] / l1;
  if (direction[2] >= 0) {
    return [x, y];
  }
  return [(1 - Math.abs(y)) * signOf(x), (1 - Math.abs(x)) * signOf(y)];
}

function binCenter(bin) {
  const x = ((bin % SIDE) + 0.5) * (2 / SIDE) - 1;
  const y = (Math.floor(bin / SIDE) + 0.5) * (2 / SIDE) - 1;
  const z = 1 - Math.abs(x) - Math.abs(y);
  const xy = z < 0 ? [(1 - Math.abs(y)) * signOf(x), (1 - Math.abs(x)) * signOf(y)] : [x, y];
  const length = Math.hypot(xy[0], xy[1], z);
  return [xy[0] / length, xy[1] / length, z / length];
}

// Nearest slab entry along a ray (Infinity when it escapes the room geometry).
function firstHit(slabs, origin, direction) {
  let best = Infinity;
  for (const [size, center] of slabs) {
    let low = 0.0001;
    let high = Infinity;
    for (let axis = 0; axis < 3; axis++) {
      const min = center[axis] - size[axis] / 2;
      const max = center[axis] + size[axis] / 2;
      if (Math.abs(direction[axis]) < 1e-12) {
        if (origin[axis] < min || origin[axis] > max) {
          low = Infinity;
        }
        continue;
      }
      const t0 = (min - origin[axis]) / direction[axis];
      const t1 = (max - origin[axis]) / direction[axis];
      low = Math.max(low, Math.min(t0, t1));
      high = Math.min(high, Math.max(t0, t1));
    }
    if (low <= high && low < best) {
      best = low;
    }
  }
  return best;
}

function binOf(direction) {
  const e = encode(direction);
  const cell = e.map((value) => Math.floor(Math.min(Math.max((value * 0.5 + 0.5) * SIDE, 0), SIDE - 0.001)));
  return cell[1] * SIDE + cell[0];
}

export function attributeLeak(input) {
  const { lattice, field, moments, placement, clearance, shift, half, thick, slabs } = input;
  const spacingOf = (level) => lattice[3] * 2 ** level;
  const levelOrigin = (level) => {
    if (level === 0) {
      return [lattice[0], lattice[1], lattice[2]];
    }
    const spacing = spacingOf(level);
    return [0, 1, 2].map((axis) => (Math.floor((lattice[axis] + (GRID - 1) * 0.5 * lattice[3]) / spacing) - (GRID / 2 - 1)) * spacing);
  };
  const coordOf = (probe) => {
    const index = probe % LEVEL_PROBES;
    return [index % GRID, Math.floor(index / GRID) % GRID, Math.floor(index / (GRID * GRID))];
  };
  const indexOf = (level, coord) => level * LEVEL_PROBES + (coord[2] * GRID + coord[1]) * GRID + coord[0];
  const latticePosition = (probe) => {
    const level = Math.floor(probe / LEVEL_PROBES);
    return addScaled(levelOrigin(level), coordOf(probe), spacingOf(level));
  };
  const originOf = (probe) => (placement[probe * 4 + 3] === 1
    ? [placement[probe * 4], placement[probe * 4 + 1], placement[probe * 4 + 2]]
    : latticePosition(probe));
  const gridOf = (point, level) => sub(point, levelOrigin(level)).map((value) => value / spacingOf(level));
  const contains = (point, level) => gridOf(point, level).every((value) => value >= 0 && value <= GRID - 1);
  const finestOf = (point) => {
    for (let level = 0; level < LEVELS; level++) {
      if (contains(point, level)) {
        return level;
      }
    }
    return LEVELS;
  };
  const cellOf = (point, level) => gridOf(point, level).map((value) => Math.min(Math.max(Math.floor(value), 0), GRID - 2));
  const weightOf = (probe, bin) => field[(probe * BINS + bin) * 4 + 3];
  const cornerProbe = (cell, corner, level) => indexOf(level, [cell[0] + (corner & 1), cell[1] + ((corner >> 1) & 1), cell[2] + ((corner >> 2) & 1)]);
  const supported = (point, level, bin) => {
    const cell = cellOf(point, level);
    for (let corner = 0; corner < 8; corner++) {
      if (weightOf(cornerProbe(cell, corner, level), bin) >= MIN_SUPPORT) {
        return true;
      }
    }
    return false;
  };
  const decisionLevel = (point, finest, bin) => {
    for (let level = finest; level < LEVELS; level++) {
      if (contains(point, level) && supported(point, level, bin)) {
        return level;
      }
    }
    return LEVELS;
  };
  const valueOf = (probe, direction) => {
    const p = encode(direction).map((value) => Math.min(Math.max((value * 0.5 + 0.5) * SIDE - 0.5, 0), SIDE - 1));
    const a = p.map((value) => Math.min(Math.floor(value), SIDE - 2));
    const f = [p[0] - a[0], p[1] - a[1]];
    const read = (x, y) => {
      const at = (probe * BINS + y * SIDE + x) * 4;
      return [field[at], field[at + 1], field[at + 2], field[at + 3]];
    };
    const mix = (u, v, t) => u.map((value, i) => value + (v[i] - value) * t);
    return mix(mix(read(a[0], a[1]), read(a[0] + 1, a[1]), f[0]), mix(read(a[0], a[1] + 1), read(a[0] + 1, a[1] + 1), f[0]), f[1]);
  };
  const deadProbe = (probe) => {
    for (let bin = 0; bin < BINS; bin++) {
      if (weightOf(probe, bin) > 0) {
        return false;
      }
    }
    return true;
  };
  const classOf = (point) => {
    const local = sub(point, shift).map(Math.abs);
    const extent = Math.max(local[0], local[1], local[2]);
    if (extent > half + thick) {
      return "outside";
    }
    if (extent > half) {
      return "inWall";
    }
    return half - extent < NEAR_WALL ? "nearWall" : "interior";
  };
  // Any slab crossing the segment [tmin, far] blocks it (link rules: any opaque hit).
  const segmentBlocked = (origin, direction, far) => {
    for (const [size, center] of slabs) {
      let low = 0.0001;
      let high = far;
      for (let axis = 0; axis < 3; axis++) {
        const min = center[axis] - size[axis] / 2;
        const max = center[axis] + size[axis] / 2;
        if (Math.abs(direction[axis]) < 1e-12) {
          if (origin[axis] < min || origin[axis] > max) {
            low = Infinity;
          }
          continue;
        }
        const t0 = (min - origin[axis]) / direction[axis];
        const t1 = (max - origin[axis]) / direction[axis];
        low = Math.max(low, Math.min(t0, t1));
        high = Math.min(high, Math.max(t0, t1));
      }
      if (low <= high) {
        return true;
      }
    }
    return false;
  };
  return { spacingOf, finestOf, decisionLevel, cellOf, gridOf, cornerProbe, weightOf, originOf, latticePosition,
    valueOf, deadProbe, classOf, segmentBlocked, clearance, moments };
}

// Receiver per View tile (top-left pixel of the 2x2 block, as gi_view_tile for uniform keys):
// the camera ray through that pixel against the room slabs, nearest hit, plane facing the camera.
export function tileReceivers(inverseViewProjection, eye, width, height, slabs) {
  const unproject = (x, y, z) => {
    const m = inverseViewProjection;
    const v = [0, 1, 2, 3].map((row) => m[row] * x + m[4 + row] * y + m[8 + row] * z + m[12 + row]);
    return [v[0] / v[3], v[1] / v[3], v[2] / v[3]];
  };
  const receivers = [];
  const tileWidth = Math.ceil(width / 2);
  const tileHeight = Math.ceil(height / 2);
  for (let row = 0; row < tileHeight; row++) {
    for (let column = 0; column < tileWidth; column++) {
      const ndcX = (column * 2 + 0.5) / width * 2 - 1;
      const ndcY = 1 - (row * 2 + 0.5) / height * 2;
      const near = unproject(ndcX, ndcY, 1);
      const deep = unproject(ndcX, ndcY, 0.5);
      const ray = sub(deep, near);
      const length = Math.hypot(ray[0], ray[1], ray[2]);
      const direction = ray.map((value) => value / length);
      let best = Infinity;
      let normal = null;
      for (const [size, center] of slabs) {
        let low = 0.0001;
        let high = Infinity;
        let lowAxis = -1;
        for (let axis = 0; axis < 3; axis++) {
          const min = center[axis] - size[axis] / 2;
          const max = center[axis] + size[axis] / 2;
          if (Math.abs(direction[axis]) < 1e-12) {
            if (eye[axis] < min || eye[axis] > max) {
              low = Infinity;
            }
            continue;
          }
          const t0 = (min - eye[axis]) / direction[axis];
          const t1 = (max - eye[axis]) / direction[axis];
          if (Math.min(t0, t1) > low) {
            low = Math.min(t0, t1);
            lowAxis = axis;
          }
          high = Math.min(high, Math.max(t0, t1));
        }
        if (low <= high && low < best && lowAxis >= 0) {
          best = low;
          normal = [0, 0, 0];
          normal[lowAxis] = -signOf(direction[lowAxis]);
        }
      }
      if (normal === null) {
        receivers.push(null);
        continue;
      }
      const position = addScaled(eye, direction, best);
      receivers.push({ position, normal, viewDepth: best * dot(direction, sub(unproject(0, 0, 0.5), eye))
        / Math.hypot(...sub(unproject(0, 0, 0.5), eye)) });
    }
  }
  return receivers;
}

// Replica of gi_view_gather_level for one receiver: per-corner record of the decision.
function gatherCorners(ctx, receiver) {
  const point = receiver.position;
  const normal = receiver.normal;
  const offset = Math.min(Math.max(receiver.viewDepth * 0.002, 0.0005), 0.02);
  const endpoint = addScaled(point, normal, offset);
  const bin = binOf(normal);
  const finest = ctx.finestOf(point);
  if (finest >= LEVELS) {
    return { level: LEVELS, corners: [], endpoint, bin, offset };
  }
  const level = ctx.decisionLevel(point, finest, bin);
  if (level >= LEVELS) {
    return { level, corners: [], endpoint, bin, offset };
  }
  const spacing = ctx.spacingOf(level);
  const cell = ctx.cellOf(point, level);
  const grid = ctx.gridOf(point, level);
  const fraction = grid.map((value, axis) => saturate(value - cell[axis]));
  const corners = [];
  for (let corner = 0; corner < 8; corner++) {
    const bits = [corner & 1, (corner >> 1) & 1, (corner >> 2) & 1];
    const probe = ctx.cornerProbe(cell, corner, level);
    const record = { probe, level, support: 0, rejected: null, visible: 0, weight: 0, path: null, value: [0, 0, 0, 0] };
    corners.push(record);
    const raw = ctx.weightOf(probe, bin);
    if (raw < MIN_SUPPORT) {
      record.rejected = ctx.deadProbe(probe) ? "dead" : "unsupported";
      continue;
    }
    record.support = Math.min(raw, 1);
    const origin = ctx.originOf(probe);
    const delta = sub(endpoint, origin);
    const distance = dot(delta, delta);
    if (dot(delta, normal) >= 0 || distance <= 1e-8) {
      record.rejected = "wrongSide";
      continue;
    }
    const octant = (delta[0] < 0 ? 1 : 0) | (delta[1] < 0 ? 2 : 0) | (delta[2] < 0 ? 4 : 0);
    const at = (probe * OCTANTS + octant) * 4;
    const region = [ctx.clearance[at], ctx.clearance[at + 1], ctx.clearance[at + 2], ctx.clearance[at + 3]];
    let visible = 1;
    record.path = "clearance";
    if (!(region[3] > 0 && Math.abs(delta[0]) < region[0] && Math.abs(delta[1]) < region[1] && Math.abs(delta[2]) < region[2])) {
      record.path = "chebyshev";
      const biased = addScaled(delta, normal, 0.25 * spacing);
      const toReceiver = Math.hypot(biased[0], biased[1], biased[2]);
      const momentAt = (probe * BINS + binOf(biased.map((value) => value / toReceiver))) * 4;
      const mean = ctx.moments[momentAt];
      const square = ctx.moments[momentAt + 1];
      if (!(ctx.moments[momentAt + 2] > 0)) {
        record.rejected = "noMoments";
        continue;
      }
      const variance = Math.max(square - mean * mean, 0.0001 * spacing);
      const excess = toReceiver - mean;
      visible = excess > 0 ? saturate(variance / (variance + excess * excess)) ** 3 : 1;
    }
    record.visible = visible;
    if (visible <= 0) {
      record.rejected = "occluded";
      continue;
    }
    const axes = bits.map((bit, axis) => (bit === 1 ? fraction[axis] : 1 - fraction[axis]));
    const trilinear = Math.max(axes[0] * axes[1] * axes[2], 0.0001);
    const facing = (dot(delta.map((value) => -value / Math.sqrt(distance)), normal) + 1) * 0.5;
    record.weight = trilinear * visible * visible * facing * facing;
    record.distance = distance;
    record.value = ctx.valueOf(probe, normal);
  }
  return { level, corners, endpoint, bin, offset };
}

/**
 * Splits the gathered interior D of every tile into per-corner luminance shares, including the
 * link path (unproven tiles link to the nearest same-side supported corner; risky ones are
 * confirmed or rejected by the segment). Returns the replica mean (to check against the GPU
 * read-back) and the share of each category in the summed leak.
 */
export function attributeView(ctx, receivers) {
  const shares = new Map();
  const add = (key, amount) => shares.set(key, (shares.get(key) ?? 0) + amount);
  let total = 0;
  let tiles = 0;
  let valid = 0;
  const probeShares = new Map();
  for (const receiver of receivers) {
    tiles++;
    if (receiver === null) {
      continue;
    }
    const gathered = gatherCorners(ctx, receiver);
    const used = gathered.corners.filter((corner) => corner.weight > 0);
    let weightSum = 0;
    let minVisible = 1;
    let maxVisible = 0;
    for (const corner of gathered.corners) {
      if (corner.rejected === null || corner.rejected === "occluded") {
        minVisible = Math.min(minVisible, corner.visible);
        maxVisible = Math.max(maxVisible, corner.visible);
      }
    }
    for (const corner of used) {
      weightSum += corner.weight * corner.support;
    }
    // Link candidate: nearest supported same-side corner on the decision level.
    let linked = null;
    for (const corner of gathered.corners) {
      if (corner.support <= 0 || corner.rejected === "wrongSide") {
        continue;
      }
      const delta = sub(gathered.endpoint, ctx.originOf(corner.probe));
      const length = Math.hypot(delta[0], delta[1], delta[2]);
      if (length > 0.0001 && (linked === null || length < linked.length)) {
        linked = { corner, length, delta };
      }
    }
    const linkClear = () => {
      const origin = ctx.originOf(linked.corner.probe);
      const direction = linked.delta.map((value) => value / linked.length);
      return !ctx.segmentBlocked(origin, direction, Math.max(linked.length - 2 * gathered.offset, 0));
    };
    const contributions = [];
    if (used.length > 0) {
      const risky = maxVisible - minVisible > RISK_SPREAD;
      if (risky && linked !== null && !linkClear()) {
        continue;
      }
      valid++;
      for (const corner of used) {
        contributions.push({ corner, amount: luminance(corner.value) * corner.weight * corner.support / weightSum,
          route: risky ? "riskyConfirmed" : "gather" });
      }
    } else if (linked !== null && linkClear()) {
      valid++;
      const at = (linked.corner.probe * BINS + gathered.bin) * 4;
      const raw = [ctx.field[at], ctx.field[at + 1], ctx.field[at + 2]];
      contributions.push({ corner: linked.corner, amount: luminance(raw), route: "link" });
    } else {
      continue;
    }
    for (const { corner, amount, route } of contributions) {
      total += amount;
      const origin = ctx.originOf(corner.probe);
      const home = ctx.latticePosition(corner.probe);
      const moved = Math.hypot(...sub(origin, home)) > 1e-4;
      const side = ctx.classOf(origin);
      add(`level:${corner.level}`, amount);
      add(`side:${side}`, amount);
      add(`home:${ctx.classOf(home)}`, amount);
      add(`relocated:${moved}`, amount);
      add(`path:${corner.path ?? "link"}`, amount);
      add(`route:${route}`, amount);
      add(`homeToSide:${ctx.classOf(home)}>${side}`, amount);
      const entry = probeShares.get(corner.probe) ?? { probe: corner.probe, level: corner.level, origin, home, side,
        homeSide: ctx.classOf(home), amount: 0, tiles: 0, visible: 0, path: corner.path ?? "link" };
      entry.amount += amount;
      entry.tiles++;
      entry.visible = Math.max(entry.visible, corner.visible);
      probeShares.set(corner.probe, entry);
    }
  }
  const fractions = {};
  for (const [key, amount] of [...shares.entries()].sort()) {
    fractions[key] = total > 0 ? amount / total : 0;
  }
  const topProbes = [...probeShares.values()].sort((a, b) => b.amount - a.amount).slice(0, 16).map((entry) => ({
    ...entry, share: total > 0 ? entry.amount / total : 0,
    origin: entry.origin.map((value) => +value.toFixed(3)), home: entry.home.map((value) => +value.toFixed(3)),
  }));
  return { meanD: total / Math.max(tiles, 1), tiles, valid, fractions, topProbes };
}

/**
 * Replica of gi_field_irradiance (World multi-bounce) at sample points on the room's inner wall
 * faces, where World probe rays hit inside the sealed room. Splits the gathered irradiance by
 * corner class, level and Chebyshev visibility band, so the corners that inject outside light
 * into the room are separated from interior corners that only pass it on.
 */
export function attributeWorldBounce(ctx, room, step = 0.1) {
  const { shift, half } = room;
  const shares = new Map();
  const add = (key, amount) => shares.set(key, (shares.get(key) ?? 0) + amount);
  const injectors = new Map();
  let total = 0;
  let samples = 0;
  let supported = 0;
  const faces = [];
  for (let axis = 0; axis < 3; axis++) {
    for (const sign of [-1, 1]) {
      faces.push({ axis, sign });
    }
  }
  const count = Math.floor((2 * half - step) / step) + 1;
  for (const { axis, sign } of faces) {
    const normal = [0, 0, 0];
    normal[axis] = -sign;
    const u = (axis + 1) % 3;
    const v = (axis + 2) % 3;
    for (let i = 0; i < count; i++) {
      for (let j = 0; j < count; j++) {
        const point = [0, 0, 0];
        point[axis] = shift[axis] + sign * half;
        point[u] = shift[u] - half + step / 2 + i * step;
        point[v] = shift[v] - half + step / 2 + j * step;
        samples++;
        const level = ctx.finestOf(point);
        if (level >= 4) {
          continue;
        }
        const spacing = ctx.spacingOf(level);
        const grid = ctx.gridOf(point, level);
        const cell = ctx.cellOf(point, level);
        const fraction = grid.map((value, k) => saturate(value - cell[k]));
        const corners = [];
        let weightSum = 0;
        for (let corner = 0; corner < 8; corner++) {
          const bits = [corner & 1, (corner >> 1) & 1, (corner >> 2) & 1];
          const probe = ctx.cornerProbe(cell, corner, level);
          const value = ctx.valueOf(probe, normal);
          if (value[3] < MIN_SUPPORT) {
            continue;
          }
          const origin = ctx.originOf(probe);
          const biased = sub(addScaled(point, normal, 0.25 * spacing), origin);
          const toPoint = Math.hypot(biased[0], biased[1], biased[2]);
          if (toPoint <= 0.0001 || dot(sub(point, origin), normal) >= 0) {
            continue;
          }
          let visible = 1;
          const at = (probe * BINS + binOf(biased.map((x) => x / toPoint))) * 4;
          const mean = ctx.moments[at];
          const square = ctx.moments[at + 1];
          const variance = Math.max(square - mean * mean, 0.0001 * spacing);
          if (ctx.moments[at + 2] > 0) {
            const excess = toPoint - mean;
            visible = excess > 0 ? saturate(variance / (variance + excess * excess)) ** 3 : 1;
          }
          const axes = bits.map((bit, k) => (bit === 1 ? fraction[k] : 1 - fraction[k]));
          const facing = (dot(biased.map((x) => -x / toPoint), normal) + 1) * 0.5;
          const w = Math.max(axes[0] * axes[1] * axes[2], 0.0001) * visible * (facing * facing + 0.2) * Math.min(value[3], 1);
          weightSum += w;
          corners.push({ probe, level, origin, w, visible, value, mean, toPoint, sigma: Math.sqrt(variance),
            direction: biased.map((x) => x / toPoint) });
        }
        if (weightSum <= 0.000001) {
          continue;
        }
        supported++;
        for (const corner of corners) {
          const amount = luminance(corner.value) * corner.w / weightSum;
          total += amount;
          const side = ctx.classOf(corner.origin);
          const band = corner.visible >= 0.999 ? "1" : corner.visible >= 0.5 ? "0.5-1" : corner.visible >= 0.05 ? "0.05-0.5" : "<0.05";
          add(`side:${side}`, amount);
          add(`level:${corner.level}`, amount);
          add(`visible:${band}`, amount);
          add(`sideVisible:${side}/${band}`, amount);
          add(`face:${axis}${sign > 0 ? "+" : "-"}`, amount);
          if (side === "outside" || side === "inWall") {
            const entry = injectors.get(corner.probe) ?? { probe: corner.probe, level: corner.level, side,
              origin: corner.origin.map((x) => +x.toFixed(3)), amount: 0, samples: 0, maxVisible: 0, mean: 0, sigma: 0, toPoint: 0,
              queryHit: 0, centerHit: 0, centerAngle: 0 };
            entry.amount += amount;
            entry.samples++;
            if (corner.visible > entry.maxVisible) {
              entry.maxVisible = corner.visible;
              entry.mean = +corner.mean.toFixed(3);
              entry.sigma = +corner.sigma.toFixed(3);
              entry.toPoint = +corner.toPoint.toFixed(3);
              // Analytic first hit along the query direction and along its bin centre.
              const center = binCenter(binOf(corner.direction));
              entry.queryHit = +firstHit(room.slabs, corner.origin, corner.direction).toFixed(3);
              entry.centerHit = +firstHit(room.slabs, corner.origin, center).toFixed(3);
              entry.centerAngle = +(Math.acos(Math.min(1, dot(center, corner.direction))) * 180 / Math.PI).toFixed(1);
            }
            injectors.set(corner.probe, entry);
          }
        }
      }
    }
  }
  const fractions = {};
  for (const [key, amount] of [...shares.entries()].sort()) {
    fractions[key] = total > 0 ? amount / total : 0;
  }
  const topInjectors = [...injectors.values()].sort((a, b) => b.amount - a.amount).slice(0, 10)
    .map((entry) => ({ ...entry, share: total > 0 ? entry.amount / total : 0 }));
  return { meanIrradiance: total / Math.max(supported, 1), samples, supported, fractions, topInjectors };
}

export { BINS, OCTANTS, MIN_SUPPORT, RISK_SPREAD, binOf, luminance, dot, sub, addScaled, saturate };
