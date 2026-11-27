import assert from "node:assert/strict";
import { GI_CLEARANCE_LOOKUP_WGSL, GI_PROBE_CLEARANCE_OCTANTS } from "../../.test-dist/shaders/gi/gi_clearance.js";
import { GI_PROBE_TRANSPORT_WGSL } from "../../.test-dist/shaders/gi/gi_probe_transport.js";
import { GI_VIEW_LEVEL_GATHER_WGSL, GI_VIEW_REJECTION } from "../../.test-dist/shaders/gi/gi_view_gather.js";
import {
  GI_WORLD_DIRECTIONS,
  GI_WORLD_FIELD_SETTINGS_WGSL,
  GI_WORLD_GRID,
  GI_WORLD_LEVEL_PROBES,
  GI_WORLD_LEVELS,
} from "../../.test-dist/shaders/gi/gi_world_field.js";

// Synthetic World field through the production View level gather (gi_view_gather_receiver):
// level 0 origin 0, spacing 0.5 m; level 1 origin -2, spacing 1 m; level 2 origin -6, 2 m.
const LATTICE = [0, 0, 0, 0.5];
const POINT = [1.3, 1.3, 1.3];
const NORMAL = [0, 0, 1];
const ENDPOINT = [1.3, 1.3, 1.301];
const CLEAR_MOMENT = [100, 10001, 1, 0];
const INVALID_MOMENT = [0, 0, 0, 0];
const NO_LEVEL = GI_WORLD_LEVELS;

const WGSL = /* wgsl */ `
${GI_WORLD_FIELD_SETTINGS_WGSL}
${GI_PROBE_TRANSPORT_WGSL}
${GI_CLEARANCE_LOOKUP_WGSL}
struct GiViewLevelQuery {
  point: vec4f,
  normal: vec4f,
  endpoint: vec4f,
}

// Field snapshot
@group(0) @binding(0) var<uniform> field: GiFieldSettings;
@group(0) @binding(1) var<storage, read> probes: array<vec4f>;
@group(0) @binding(2) var<storage, read> placement: array<vec4f>;
@group(0) @binding(3) var<storage, read> clearance: array<vec4f>;
@group(0) @binding(4) var<storage, read> moments: array<vec4f>;
// Query and output
@group(0) @binding(5) var<storage, read> queries: array<GiViewLevelQuery>;
@group(0) @binding(6) var<storage, read_write> results: array<vec4u>;

${GI_VIEW_LEVEL_GATHER_WGSL}

@compute @workgroup_size(1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if id.x >= arrayLength(&queries) {
    return;
  }
  let query = queries[id.x];
  let finest = gi_field_level(query.point.xyz, field.lattice);
  let gathered = gi_view_gather_receiver(query.point.xyz, query.normal.xyz, query.endpoint.xyz, finest);
  results[id.x * 2u] = vec4u(bitcast<vec3u>(gathered.radiance), bitcast<u32>(gathered.confidence));
  results[id.x * 2u + 1u] = vec4u(gathered.found, gathered.reason, gathered.level, finest);
}
`;

function levelOrigin(level) {
  if (level === 0) {
    return LATTICE.slice(0, 3);
  }
  const spacing = LATTICE[3] * 2 ** level;
  return [0, 1, 2].map((axis) => {
    const center = LATTICE[axis] + (GI_WORLD_GRID - 1) * 0.5 * LATTICE[3];
    return (Math.floor(center / spacing) - (GI_WORLD_GRID / 2 - 1)) * spacing;
  });
}

function probePosition(level, coord) {
  const origin = levelOrigin(level);
  const spacing = LATTICE[3] * 2 ** level;
  return [0, 1, 2].map((axis) => origin[axis] + coord[axis] * spacing);
}

/** levels[L] = { support(position), value(position), moment, clear } for every probe of level L. */
function buildField(levels) {
  const probeCount = GI_WORLD_LEVELS * GI_WORLD_LEVEL_PROBES;
  const probes = new Float32Array(probeCount * GI_WORLD_DIRECTIONS * 4);
  const clearance = new Float32Array(probeCount * GI_PROBE_CLEARANCE_OCTANTS * 4);
  const moments = new Float32Array(probeCount * GI_WORLD_DIRECTIONS * 4);
  for (let level = 0; level < GI_WORLD_LEVELS; level++) {
    const spec = levels[level] ?? { support: () => 0, value: () => [0, 0, 0], moment: INVALID_MOMENT, clear: false };
    for (let index = 0; index < GI_WORLD_LEVEL_PROBES; index++) {
      const coord = [index % GI_WORLD_GRID, Math.floor(index / GI_WORLD_GRID) % GI_WORLD_GRID, Math.floor(index / GI_WORLD_GRID ** 2)];
      const probe = level * GI_WORLD_LEVEL_PROBES + index;
      const position = probePosition(level, coord);
      const value = spec.value(position);
      const support = spec.support(position);
      for (let bin = 0; bin < GI_WORLD_DIRECTIONS; bin++) {
        probes.set([...value, support], (probe * GI_WORLD_DIRECTIONS + bin) * 4);
        moments.set(spec.moment, (probe * GI_WORLD_DIRECTIONS + bin) * 4);
      }
      if (spec.clear) {
        for (let octant = 0; octant < GI_PROBE_CLEARANCE_OCTANTS; octant++) {
          clearance.set([100, 100, 100, 1], (probe * GI_PROBE_CLEARANCE_OCTANTS + octant) * 4);
        }
      }
    }
  }
  return { probes, clearance, moments, placement: new Float32Array(probeCount * 4) };
}

/** CPU mirror of gi_view_gather_level with every visibility 1 (clear moments) on one level. */
function expectedGather(level, spec) {
  const spacing = LATTICE[3] * 2 ** level;
  const origin = levelOrigin(level);
  const grid = POINT.map((value, axis) => (value - origin[axis]) / spacing);
  const cell = grid.map((value) => Math.min(Math.max(Math.floor(value), 0), GI_WORLD_GRID - 2));
  const fraction = grid.map((value, axis) => Math.min(Math.max(value - cell[axis], 0), 1));
  const radiance = [0, 0, 0];
  let weightSum = 0;
  for (let corner = 0; corner < 8; corner++) {
    const offset = [corner & 1, (corner >> 1) & 1, (corner >> 2) & 1];
    const position = probePosition(level, cell.map((value, axis) => value + offset[axis]));
    const support = spec.support(position);
    if (support < 0.5) {
      continue;
    }
    const delta = ENDPOINT.map((value, axis) => value - position[axis]);
    if (delta[0] * NORMAL[0] + delta[1] * NORMAL[1] + delta[2] * NORMAL[2] >= 0) {
      continue;
    }
    const length = Math.hypot(...delta);
    const axes = offset.map((bit, axis) => (bit === 1 ? fraction[axis] : 1 - fraction[axis]));
    const trilinear = Math.max(axes[0] * axes[1] * axes[2], 0.0001);
    const facing = (-(delta[0] * NORMAL[0] + delta[1] * NORMAL[1] + delta[2] * NORMAL[2]) / length + 1) * 0.5;
    const weight = trilinear * facing * facing * Math.min(support, 1);
    const value = spec.value(position);
    for (let channel = 0; channel < 3; channel++) {
      radiance[channel] += value[channel] * weight;
    }
    weightSum += weight;
  }
  return radiance.map((value) => value / weightSum);
}

const linear = (scale, bias) => (position) => position.map((value, axis) => value * scale[axis] + bias[axis]);
const supported = (support, value, clear = true) => ({ support: () => support, value, moment: CLEAR_MOMENT, clear });
const unsupported = { support: () => 0, value: () => [0, 0, 0], moment: INVALID_MOMENT, clear: false };

/**
 * Coverage fallback cases. Every level that is listed uses clear (certified empty) visibility
 * unless noted, so the expected value is the CPU trilinear mirror on the deciding level.
 */
const CASES = [
  { name: "finest-hit", levels: [supported(1, linear([1, 0.5, 1], [2, 3, 1])), supported(1, () => [9, 9, 9])],
    level: 0, found: true, valueLevel: 0, confidence: 1 },
  { name: "fallback-one", levels: [supported(0.4, () => [7, 7, 7]), supported(0.8, linear([0.5, 1, 2], [1, 2, 0.5]))],
    level: 1, found: true, valueLevel: 1, confidence: 0.8 },
  { name: "fallback-two", levels: [unsupported, unsupported, supported(1, linear([1, 1, 1], [8, 4, 2]))],
    level: 2, found: true, valueLevel: 2, confidence: 1 },
  // Finest level has support, but only behind the surface plane: wrongSide on level 0, no fallback.
  { name: "finest-wrong-side", levels: [{ ...supported(1, () => [5, 5, 5]), support: (position) => (position[2] < POINT[2] ? 1 : 0) },
    supported(1, () => [9, 9, 9])], level: 0, found: false, reason: GI_VIEW_REJECTION.wrongSide },
  // Finest level has same-side support without visibility evidence: stays unresolved, no fallback.
  { name: "finest-no-evidence", levels: [{ ...supported(1, () => [5, 5, 5], false), moment: INVALID_MOMENT },
    supported(1, () => [9, 9, 9])], level: 0, found: false, reason: GI_VIEW_REJECTION.needsLink },
  { name: "no-support", levels: [unsupported, unsupported, unsupported, unsupported],
    level: NO_LEVEL, found: false, reason: GI_VIEW_REJECTION.unknownTransport },
];

export async function runGiB1ViewLevelFallbackGpu(device) {
  const allocations = [];
  const buffer = (label, usage, data) => {
    const value = device.createBuffer({ label, size: Math.max(16, data.byteLength), usage });
    allocations.push(value);
    device.queue.writeBuffer(value, 0, data);
    return value;
  };
  const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  try {
    const module = device.createShaderModule({ code: WGSL });
    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
    const settings = new Float32Array(20);
    settings.set(LATTICE, 0);
    const query = Float32Array.of(...POINT, 0, ...NORMAL, 0, ...ENDPOINT, 0);
    const results = [];
    for (const testCase of CASES) {
      const field = buildField(testCase.levels);
      const output = device.createBuffer({ size: 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      const readback = device.createBuffer({ size: 32, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      allocations.push(output, readback);
      const group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: buffer("settings", GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, settings) } },
          { binding: 1, resource: { buffer: buffer("probes", storage, field.probes) } },
          { binding: 2, resource: { buffer: buffer("placement", storage, field.placement) } },
          { binding: 3, resource: { buffer: buffer("clearance", storage, field.clearance) } },
          { binding: 4, resource: { buffer: buffer("moments", storage, field.moments) } },
          { binding: 5, resource: { buffer: buffer("query", storage, query) } },
          { binding: 6, resource: { buffer: output } },
        ],
      });
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, 0, 32);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(readback.getMappedRange().slice(0));
      readback.unmap();
      const floats = new Float32Array(words.buffer);
      const record = {
        name: testCase.name,
        radiance: [floats[0], floats[1], floats[2]],
        confidence: floats[3],
        found: words[4] !== 0xffffffff,
        reason: words[5],
        level: words[6],
        finest: words[7],
      };
      results.push(record);
      assert.equal(record.finest, 0, `${testCase.name}: receiver finest level`);
      assert.equal(record.level, testCase.level, `${testCase.name}: verdict level`);
      assert.equal(record.found, testCase.found, `${testCase.name}: gathered`);
      if (testCase.found) {
        const expected = expectedGather(testCase.valueLevel, testCase.levels[testCase.valueLevel]);
        record.expected = expected;
        for (let channel = 0; channel < 3; channel++) {
          const error = Math.abs(record.radiance[channel] - expected[channel]);
          assert.ok(error <= 1e-4 * Math.max(1, Math.abs(expected[channel])),
            `${testCase.name}: radiance[${channel}] ${record.radiance[channel]} vs coarse interpolation ${expected[channel]}`);
        }
        assert.ok(Math.abs(record.confidence - testCase.confidence) <= 1e-5,
          `${testCase.name}: confidence ${record.confidence} vs ${testCase.confidence}`);
      } else {
        assert.equal(record.reason, testCase.reason, `${testCase.name}: rejection reason`);
      }
    }
    return { cases: results };
  } finally {
    await device.queue.onSubmittedWorkDone();
    for (const value of allocations) {
      value.destroy();
    }
  }
}
