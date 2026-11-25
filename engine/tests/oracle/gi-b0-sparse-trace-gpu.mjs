import { GI_B0_EXTENT, GI_B0_PANELS, GI_B0_RAYS } from "./fixtures/gi-b0.mjs";
import {
  GI_B0_TRACE,
  giB0PackRays,
  giB0SparseBuffers,
  giB0SparseTraceWgsl,
} from "./fixtures/gi-b0-sparse-trace.mjs";
import { giB0ExactHit, giB0ReferenceTriangles } from "./reference/gi-b0-reference.mjs";
import { giB0CookedBuffers } from "./fixtures/gi-b0-cooked.mjs";

const T = GI_B0_TRACE;
const FLOAT_TOLERANCE_METRES = 2e-5;
const MAX_BATCH_BYTES = 160 * 1024;

function check(condition, detail) {
  if (!condition) {
    throw new Error(`gi-b0-sparse-trace: ${detail}`);
  }
}

function seededRays() {
  let seed = 0x41c6ce57;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const triangles = giB0ReferenceTriangles(GI_B0_PANELS);
  return Array.from({ length: 512 }, (_, index) => {
    const origin = GI_B0_EXTENT.map((size) => Math.fround(0.125 + random() * (size - 0.25)));
    const vector = [2 * random() - 1, 2 * random() - 1, 2 * random() - 1];
    const length = Math.hypot(...vector);
    const direction = vector.map((value) => Math.fround(value / length));
    const t = Math.min(
      ...direction.map((value, axis) =>
        value === 0 ? Infinity : ((value > 0 ? GI_B0_EXTENT[axis] : 0) - origin[axis]) / value,
      ),
    );
    const hit = giB0ExactHit(triangles, origin, direction, t);
    return {
      name: `seeded-${index}`,
      origin,
      direction,
      limit: 12,
      skyBoundary: true,
      expected: hit ? { kind: "hit", ...hit } : { kind: "escape", t },
    };
  });
}

async function dispatch(device, pipeline, geometry, cases) {
  const packedRays = giB0PackRays(cases);
  const inputs = [geometry.cells, geometry.distances, geometry.panels, packedRays];
  const size = cases.length * T.resultWords * 4;
  const bytes = inputs.reduce((sum, input) => sum + input.byteLength, size * 2);
  check(bytes <= MAX_BATCH_BYTES, `buffer footprint ${bytes} exceeds ${MAX_BATCH_BYTES}`);
  const resources = [];
  try {
    for (const [index, input] of inputs.entries()) {
      const buffer = device.createBuffer({
        label: `GI B0 trace input ${index}`,
        size: input.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      resources.push(buffer);
      device.queue.writeBuffer(buffer, 0, input);
    }
    const output = device.createBuffer({
      label: "GI B0 trace output",
      size,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    resources.push(output);
    const staging = device.createBuffer({
      label: "GI B0 trace readback",
      size,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    resources.push(staging);
    const bindings = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: resources.slice(0, 5).map((buffer, binding) => ({ binding, resource: { buffer } })),
    });
    const encoder = device.createCommandEncoder({ label: "GI B0 trace oracle" });
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindings);
    pass.dispatchWorkgroups(Math.ceil(cases.length / T.workgroupSize));
    pass.end();
    encoder.copyBufferToBuffer(output, 0, staging, 0, size);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const copy = staging.getMappedRange().slice(0);
    staging.unmap();
    const words = new Uint32Array(copy);
    const floats = new Float32Array(copy);
    const counts = { hit: 0, clear: 0, escape: 0, unknown: 0 };
    const workMaximum = { steps: 0, distanceSamples: 0, refinements: 0, exactTests: 0 };
    for (const [index, ray] of cases.entries()) {
      const offset = index * T.resultWords;
      const expected = ray.expected;
      const [status, reason, identity, front] = words.subarray(offset, offset + 4);
      const [t, ...normal] = floats.subarray(offset + 4, offset + 8);
      const [steps, distanceSamples, refinements, exactTests] = words.subarray(offset + 8, offset + 12);
      const where = `${ray.name} at t=${t} (status=${status}, reason=${reason}, id=${identity})`;
      check(status === T.status[expected.kind] && reason === T.reason[expected.reason ?? "none"], where);
      check(Number.isFinite(t) && t >= 0 && t <= ray.limit, where);
      if (expected.t !== undefined) {
        check(Math.abs(t - expected.t) <= FLOAT_TOLERANCE_METRES, `${where}: expected t=${expected.t}`);
      }
      if (expected.kind === "hit") {
        check(identity === expected.id && front === Number(expected.front), `${where}: identity or side`);
        check(
          normal.every((value, axis) => value === expected.normal[axis]),
          `${where}: normal ${normal}`,
        );
        check(distanceSamples > 0 && exactTests > 0, `${where}: bypassed the sparse query`);
      } else {
        check(
          identity === 0 && front === 0 && normal.every((value) => value === 0),
          `${where}: invalid hit payload`,
        );
      }
      check(
        steps <= (ray.steps ?? T.maxSteps) &&
          distanceSamples <= steps &&
          refinements <= (ray.refinements ?? T.maxRefinements) &&
          exactTests <= refinements * T.maxCellPanels,
        `${where}: work exceeded its budget`,
      );
      if (ray.missing) {
        check(exactTests === 0 && distanceSamples === 0, `${where}: used unavailable data or a later hit`);
      }
      counts[expected.kind]++;
      for (const [key, observed] of Object.entries({ steps, distanceSamples, refinements, exactTests })) {
        workMaximum[key] = Math.max(workMaximum[key], observed);
      }
    }
    return { rays: cases.length, bytes, counts, workMaximum };
  } finally {
    for (const resource of resources) {
      resource.destroy();
    }
  }
}

export async function runGiB0SparseTraceGpu(device) {
  const module = device.createShaderModule({ label: "GI B0 sparse trace", code: giB0SparseTraceWgsl() });
  const compilation = await module.getCompilationInfo();
  const errors = compilation.messages.filter(({ type }) => type === "error");
  check(
    errors.length === 0,
    errors.map(({ lineNum, linePos, message }) => `${lineNum}:${linePos} ${message}`).join("\n"),
  );
  const pipeline = await device.createComputePipelineAsync({
    layout: "auto",
    compute: { module, entryPoint: "run" },
  });
  const geometry = giB0SparseBuffers(GI_B0_PANELS);
  const main = await dispatch(device, pipeline, geometry, [...GI_B0_RAYS, ...seededRays()]);
  const overflowing = Array.from({ length: T.maxCellPanels + 1 }, (_, index) => ({
    ...GI_B0_PANELS[0],
    id: index + 101,
    plane: 2.125 + index / 16,
  }));
  const pressure = await dispatch(device, pipeline, giB0SparseBuffers(overflowing), [
    {
      ...GI_B0_RAYS.find(({ name }) => name === "missing-front-page"),
      missing: false,
      name: "cell-capacity",
      expected: { kind: "unknown", reason: "capacity", t: 1.5 },
    },
  ]);
  const overlapping = [
    GI_B0_PANELS[0],
    { ...GI_B0_PANELS[0], id: 99 },
    { ...GI_B0_PANELS[0], id: 88, plane: 2.125 },
  ];
  const overlapRays = [
    {
      ...GI_B0_RAYS[5],
      name: "closer-than-ambiguous-pair",
      expected: { kind: "hit", id: 88, front: true, t: 1.625, normal: [-1, 0, 0] },
    },
    { ...GI_B0_RAYS[7], name: "ambiguous-pair", expected: { kind: "unknown", reason: "ambiguous", t: 0.75 } },
  ];
  const overlap = await dispatch(device, pipeline, giB0SparseBuffers(overlapping), overlapRays);
  const cookedFixture = await giB0CookedBuffers();
  const cookedRays = GI_B0_RAYS.filter(({ name }) =>
    ["back-wall", "inside-thin-edge", "outside-thin-edge", "missing-front-page"].includes(name),
  ).map((ray) => {
    const expected =
      ray.expected.kind === "hit" ? { ...ray.expected, id: ray.expected.id === 11 ? 81 : 82 } : ray.expected;
    return { ...ray, expected };
  });
  cookedRays.push(
    {
      name: "certified-empty",
      origin: [0.5, 3.75, 3.75],
      direction: [1, 0, 0],
      limit: 8,
      skyBoundary: true,
      expected: { kind: "escape", t: 5.5 },
    },
    {
      name: "excluded-mask-not-empty",
      origin: [3.5, 1.5, 1.75],
      direction: [1, 0, 0],
      limit: 5,
      skyBoundary: true,
      expected: { kind: "unknown", reason: "mask", t: 0.5 },
    },
    {
      name: "excluded-mask-neighborhood-uncertified",
      origin: [3.5, 0.25, 0.25],
      direction: [1, 0, 0],
      limit: 5,
      skyBoundary: true,
      expected: { kind: "unknown", reason: "mask", t: 0.5 },
    },
  );
  const worldReference = giB0ReferenceTriangles(cookedFixture.panels);
  for (const ray of cookedRays) {
    const hit = giB0ExactHit(worldReference, ray.origin, ray.direction, ray.limit);
    if (ray.expected.kind === "hit") {
      check(hit?.id === ray.expected.id && hit.t === ray.expected.t, `${ray.name}: cooked reference`);
    } else if (ray.name === "excluded-mask-not-empty") {
      check(hit?.id === 83, "the omitted MASK geometry actually crosses the tested ray");
    } else if (ray.name === "excluded-mask-neighborhood-uncertified" || ray.expected.kind === "escape") {
      check(hit === null, `${ray.name}: expected known geometry to be empty in the reference`);
    }
  }
  const cooked = await dispatch(device, pipeline, cookedFixture.geometry, cookedRays);
  return {
    residentBricks: geometry.residentBricks,
    maximumCandidates: geometry.maximumCandidates,
    main,
    pressure,
    overlap,
    cooked: { ...cooked, ...cookedFixture.evidence },
  };
}
