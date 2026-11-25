import { GraphicsContext } from "../../.test-dist/gpu/GraphicsContext.js";
import { GPUCommandContext } from "../../.test-dist/framegraph/GPUCommandContext.js";
import { GI_B0_EXTENT, GI_B0_RED_WALL } from "./fixtures/gi-b0.mjs";
import { giB0CookedBuffers } from "./fixtures/gi-b0-cooked.mjs";
import { GI_B0_TRACE, giB0PackRays, giB0SparseBuffers } from "./fixtures/gi-b0-sparse-trace.mjs";
import {
  GI_B0_FIELD,
  giB0FieldWgsl,
  giB0LightingWgsl,
  giB0LinksWgsl,
} from "./fixtures/gi-b0-light-field.mjs";
import { giB0ExactHit, giB0ReferenceBounce, giB0ReferenceTriangles } from "./reference/gi-b0-reference.mjs";

const B = GI_B0_FIELD;
const T = GI_B0_TRACE;
const fixture = GI_B0_RED_WALL;
const receivers = fixture.receiver.points;
const up = fixture.receiver.normal;
const skyOnly = { sky: fixture.lighting.sky, sun: null };
const sunOnly = { ...fixture.lighting, sky: [0, 0, 0] };
const panel = fixture.panels[0];
const FIELD_PASSES = ["run", "shade_hits", "integrate", "gather", "compose", "visibility_links"];

function check(condition, message) {
  if (!condition) {
    throw new Error(`gi-b0-world-field: ${message}`);
  }
}

function close(actual, expected, tolerance, message) {
  check(
    actual.length === expected.length &&
      actual.every((value, axis) => Number.isFinite(value) && Math.abs(value - expected[axis]) <= tolerance),
    `${message}: actual=${actual}, expected=${expected}, tolerance=${tolerance}`,
  );
}

function packMaterials(panels) {
  const maximum = Math.max(0, ...panels.map(({ id }) => id));
  check(maximum <= B.maxMaterialId, "fixture material id overflow");
  const words = new Float32Array((maximum + 1) * 8);
  for (const material of panels) {
    if (material.diffuse) {
      words.set([...material.diffuse, 1, ...(material.emission ?? [0, 0, 0]), 0], material.id * 8);
    }
  }
  return words;
}

function ray(origin, direction, overrides = {}) {
  return { origin, direction, limit: B.rayLimit, skyBoundary: true, ...overrides };
}

function probeRays(probes, seed) {
  return probes.flatMap((origin) =>
    Array.from({ length: B.raysPerProbe }, (_, lane) => {
      const height = 1 - (2 * (lane + 0.5)) / B.raysPerProbe;
      const radial = Math.sqrt(1 - height * height);
      const azimuth = Math.PI * 2 * ((lane * (Math.sqrt(5) - 1)) / 2 + seed / 2 ** 32);
      return ray(origin, [radial * Math.cos(azimuth), height, radial * Math.sin(azimuth)]);
    }),
  );
}

function surface(position, identity = 1, normal = up, albedo = 0.5) {
  return [...position, identity, ...normal, albedo];
}

function view(width, height, positions, options = {}) {
  return {
    width,
    height,
    data: Float32Array.from(positions.flat()),
    useMoments: true,
    tileShift: 1,
    ...options,
  };
}

function makeView(epoch, rotated = false) {
  const anchor = rotated ? receivers[2] : receivers[0];
  const neighbour = rotated ? receivers[0] : receivers[2];
  return view(
    3,
    2,
    [
      surface(anchor),
      surface(anchor, 9),
      surface(neighbour),
      surface(anchor),
      surface(anchor),
      surface(neighbour),
    ],
    { epoch },
  );
}

async function buildPipelines(device) {
  const modules = [giB0LightingWgsl(), giB0FieldWgsl(), giB0LinksWgsl()].map((code, index) =>
    device.createShaderModule({ code, label: `GI B0 ${index ? "field" : "trace and lighting"}` }),
  );
  for (const module of modules) {
    const info = await module.getCompilationInfo();
    const errors = info.messages.filter(({ type }) => type === "error");
    check(!errors.length, errors.map(({ message, lineNum }) => `${lineNum}: ${message}`).join("\n"));
  }
  return Object.fromEntries(
    await Promise.all(
      FIELD_PASSES.map(async (name, index) => [
        name,
        await device.createComputePipelineAsync({
          layout: "auto",
          compute: { module: modules[index < 2 ? 0 : index < 5 ? 1 : 2], entryPoint: name },
        }),
      ]),
    ),
  );
}

function fixtureRun(
  device,
  graphics,
  pipelines,
  panels,
  probes,
  lighting,
  geometry = giB0SparseBuffers(panels),
  inputRays,
) {
  check(probes.length <= B.maxProbes, "too many probes");
  const hostRays = inputRays ?? probeRays(probes, fixture.seed);
  check(hostRays.length > 0 && hostRays.length <= B.maxProbes * B.raysPerProbe, "too many primary rays");
  const rays = new Uint32Array(hostRays.length * T.rayWords);
  for (let start = 0; start < hostRays.length; start += T.maxRays) {
    rays.set(giB0PackRays(hostRays.slice(start, start + T.maxRays)), start * T.rayWords);
  }
  let allocated = 0;
  let maxAllocated = 0;
  let published = null;
  let publishedOriginalGeometry = false;
  let viewSerial = -1;
  let viewSnapshot = null;
  let viewOriginalGeometry = false;
  let scheduledSerial = -1;
  let worldUpdates = 0;
  let aborts = 0;
  let retired = false;
  const owned = new Set();
  const makeBuffer = (label, source, usage = GPUBufferUsage.STORAGE, input = false) => {
    const size = typeof source === "number" ? source : source.byteLength;
    check(allocated + size <= B.maxBytes, "fixture exceeds peak GPU buffer budget");
    const value = device.createBuffer({
      label: `GI B0 ${label}`,
      size,
      usage: usage | (input ? GPUBufferUsage.COPY_DST : 0),
    });
    owned.add(value);
    allocated += size;
    maxAllocated = Math.max(maxAllocated, allocated);
    if (input) {
      device.queue.writeBuffer(value, 0, source);
    }
    return value;
  };
  function release(buffer) {
    if (owned.delete(buffer)) {
      allocated -= buffer.size;
      buffer.destroy();
    }
  }
  const uploaded = [geometry.cells, geometry.distances, geometry.panels, rays].map((data, index) =>
    makeBuffer(`query input ${index}`, data, GPUBufferUsage.STORAGE, true),
  );
  const hits = makeBuffer(
    "hit output",
    hostRays.length * T.resultWords * 4,
    GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  );
  const lit = makeBuffer("lit rays", hostRays.length * 32, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
  const materials = makeBuffer("material table", packMaterials(panels), GPUBufferUsage.STORAGE, true);
  const fieldBytes = Math.max(1, probes.length) * B.fieldWords * 4;
  const snapshots = [0, 1].map((slot) =>
    makeBuffer(`snapshot ${slot}`, fieldBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC),
  );
  const neutralSnapshot = makeBuffer("neutral snapshot", fieldBytes);
  const emptyLinks = makeBuffer("unused visibility links", 4);
  const snapshotFence = new Map();
  const initialLight = lighting;
  const uniform = (label, words) => makeBuffer(label, words, GPUBufferUsage.UNIFORM, true);
  const timer = device.features.has("timestamp-query")
    ? device.createQuerySet({ type: "timestamp", count: 24 })
    : null;
  const resolved = timer
    ? makeBuffer("timestamp resolve", 24 * 8, GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC)
    : null;
  const timing = [];

  function encode(command, name, bindings, counts, timed) {
    const pipeline = pipelines[name];
    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: bindings.map(([binding, buffer]) => ({ binding, resource: { buffer } })),
    });
    const query = timed && timer ? timing.length * 2 : -1;
    check(query < 24, "timestamp budget");
    const pass = command.gpu_encoder.beginComputePass(
      query < 0
        ? { label: name }
        : {
            label: name,
            timestampWrites: {
              querySet: timer,
              beginningOfPassWriteIndex: query,
              endOfPassWriteIndex: query + 1,
            },
          },
    );
    if (query >= 0) {
      timing.push(name);
    }
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.dispatchWorkgroups(...counts);
    pass.end();
  }

  async function frame({
    serial,
    epoch,
    update = false,
    abort = false,
    activeLight = initialLight,
    activePanels,
    views = [],
    readWorld = false,
    timed = false,
  }) {
    check(!retired, "disposed fixture attempted to encode another frame");
    if (serial !== viewSerial) {
      check(serial > viewSerial, "fixture frame serial went backwards");
      viewSerial = serial;
      viewSnapshot = published;
      viewOriginalGeometry = publishedOriginalGeometry;
    }
    const readSlot = viewSnapshot;
    const readOriginalGeometry = viewOriginalGeometry;
    const writeSlot = published === snapshots[0] ? snapshots[1] : snapshots[0];
    const doUpdate = update && scheduledSerial !== serial;
    if (doUpdate) {
      await snapshotFence.get(writeSlot);
    }
    timing.length = 0;
    const command = GPUCommandContext.create(graphics, "Renderer/visibility-frame");
    const scratch = [];
    const reads = [];
    let remainingLinks = B.maxLinks;
    let visibilityLinks = 0;
    const temporary = (resource) => {
      scratch.push(resource);
      return resource;
    };
    const stage = (source, label) => {
      const buffer = temporary(
        makeBuffer(label, source.size, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ),
      );
      command.gpu_encoder.copyBufferToBuffer(source, 0, buffer, 0, buffer.size);
      reads.push([label, buffer]);
    };
    try {
      if (doUpdate) {
        scheduledSerial = serial;
        command.observeSubmission({
          submitted(fence) {
            if (probes.length) {
              published = writeSlot;
              publishedOriginalGeometry = activePanels === undefined;
              snapshotFence.set(writeSlot, fence);
            }
            worldUpdates++;
          },
          aborted() {
            scheduledSerial = -1;
            aborts++;
          },
          failed() {
            scheduledSerial = -1;
          },
        });
        const groups = Math.ceil(hostRays.length / T.workgroupSize);
        const geometry = activePanels ? giB0SparseBuffers(activePanels) : null;
        const currentInputs = geometry
          ? [geometry.cells, geometry.distances, geometry.panels]
              .map((data, index) =>
                temporary(makeBuffer(`replacement query input ${index}`, data, GPUBufferUsage.STORAGE, true)),
              )
              .concat(uploaded[3])
          : uploaded;
        const currentMaterials = activePanels
          ? temporary(
              makeBuffer("replacement materials", packMaterials(activePanels), GPUBufferUsage.STORAGE, true),
            )
          : materials;
        encode(
          command,
          "run",
          [...currentInputs, hits].map((buffer, index) => [index, buffer]),
          [groups],
          timed,
        );
        const light = temporary(
          uniform(
            "lighting",
            new Float32Array([
              ...activeLight.sky,
              0,
              ...(activeLight.sun?.direction ?? [0, 0, 0]),
              0,
              ...(activeLight.sun?.irradiance ?? [0, 0, 0]),
              0,
            ]),
          ),
        );
        encode(
          command,
          "shade_hits",
          [...currentInputs, hits, currentMaterials, lit, light].map((buffer, index) => [index, buffer]),
          [groups],
          timed,
        );
        if (probes.length) {
          const generation = temporary(uniform("generation", Uint32Array.of(epoch, 0, 0, 0)));
          encode(
            command,
            "integrate",
            [
              [0, uploaded[3]],
              [1, hits],
              [2, lit],
              [3, writeSlot],
              [4, generation],
            ],
            [probes.length, B.directionCount],
            timed,
          );
        }
        if (readWorld) {
          stage(hits, "hits");
          stage(lit, "lighting");
          if (probes.length) {
            stage(writeSlot, "field");
          }
        }
      }
      if (views.length) {
        command.observeSubmission({
          submitted(fence) {
            if (readSlot) snapshotFence.set(readSlot, fence);
          },
          aborted() {},
          failed() {},
        });
        for (const [index, layout] of views.entries()) {
          const { width, height, data, useMoments, tileShift, minDistance, exactLinks } = layout;
          check(
            width * height <= B.maxPixels &&
              data.length === width * height * B.surfaceWords &&
              (tileShift === 1 || tileShift === 2),
            "view exceeds capacity",
          );
          const viewData = temporary(
            uniform(
              "view",
              Uint32Array.of(
                width,
                height,
                layout.epoch ?? epoch,
                Number(useMoments) |
                  (Number(!!minDistance) << 1) |
                  (Number(!!exactLinks) << 2) |
                  (tileShift << 8),
              ),
            ),
          );
          const surfaceData = temporary(
            makeBuffer("fixture opaque winners", data, GPUBufferUsage.STORAGE, true),
          );
          const lowWidth = Math.ceil(width / (1 << tileShift));
          const lowHeight = Math.ceil(height / (1 << tileShift));
          const lowOutput = temporary(
            makeBuffer(
              "low-rate D and sky",
              lowWidth * lowHeight * B.viewWords * 4,
              GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
            ),
          );
          const finalOutput = temporary(
            makeBuffer(
              "composed receiver",
              width * height * B.viewWords * 4,
              GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
            ),
          );
          let links = emptyLinks;
          if (exactLinks) {
            const linkCount = lowWidth * lowHeight * Math.max(1, probes.length);
            check(
              linkCount <= remainingLinks && (!readSlot || readOriginalGeometry),
              "near links exceed budget or lack the original geometry generation",
            );
            remainingLinks -= linkCount;
            visibilityLinks += linkCount;
            links = temporary(makeBuffer("visibility links", linkCount * 4));
            encode(
              command,
              "visibility_links",
              [
                [0, uploaded[0]],
                [1, uploaded[1]],
                [2, uploaded[2]],
                [5, readSlot ?? neutralSnapshot],
                [6, surfaceData],
                [7, links],
                [8, viewData],
              ],
              [Math.ceil(linkCount / T.workgroupSize)],
              timed,
            );
          }
          encode(
            command,
            "gather",
            [
              [5, readSlot ?? neutralSnapshot],
              [6, surfaceData],
              [7, lowOutput],
              [8, viewData],
              [10, links],
            ],
            [Math.ceil(lowWidth / 8), Math.ceil(lowHeight / 8)],
            timed,
          );
          encode(
            command,
            "compose",
            [
              [6, surfaceData],
              [7, finalOutput],
              [8, viewData],
              [9, lowOutput],
            ],
            [Math.ceil(width / 8), Math.ceil(height / 8)],
            timed,
          );
          stage(lowOutput, `low${index}`);
          stage(finalOutput, `view${index}`);
        }
      }
      if (abort) {
        command.abort();
        await device.queue.onSubmittedWorkDone();
        return {};
      }
      if (timing.length) {
        command.gpu_encoder.resolveQuerySet(timer, 0, timing.length * 2, resolved, 0);
        stage(resolved, "time");
      }
      command.finish();
      const values = await Promise.all(
        reads.map(async ([label, buffer]) => {
          await buffer.mapAsync(GPUMapMode.READ);
          const bytes = buffer.getMappedRange().slice(0);
          buffer.unmap();
          return [label, bytes];
        }),
      );
      await command.gpuDone;
      const outputs = Object.fromEntries(values);
      outputs.visibilityLinks = visibilityLinks;
      if (outputs.time) {
        const ticks = new BigUint64Array(outputs.time);
        outputs.phaseMilliseconds = timing.map((pass, index) => ({
          pass,
          ms: Number(ticks[index * 2 + 1] - ticks[index * 2]) / 1e6,
        }));
      }
      return outputs;
    } finally {
      if (!command.closed) {
        command.abort();
      }
      await device.queue.onSubmittedWorkDone();
      for (const buffer of scratch) {
        release(buffer);
      }
    }
  }

  return {
    frame,
    get evidence() {
      return { worldUpdates, aborts, peakBytes: maxAllocated, primaryRays: hostRays.length };
    },
    async dispose() {
      if (retired) {
        return;
      }
      retired = true;
      await device.queue.onSubmittedWorkDone();
      timer?.destroy();
      for (const buffer of owned) {
        release(buffer);
      }
      check(allocated === 0, "fixture left GPU buffer allocations");
    },
  };
}

const dataAt = (buffer, words, index) => Array.from(new Float32Array(buffer, index * words * 4, words));
const viewAt = (buffer, index = 0) => {
  const record = dataAt(buffer, B.viewWords, index);
  return {
    diffuse: record.slice(0, 3),
    valid: record[3],
    sky: record[4],
    skyValid: record[5],
    final: record.slice(8, 11),
  };
};

async function checkLighting(device, graphics, pipelines) {
  const red = {
    ...panel,
    plane: 4.25,
    span: [
      [1.25, 2.75],
      [1.25, 2.75],
    ],
  };
  const dark = {
    ...red,
    id: 32,
    span: [
      [0.5, 1],
      [1.25, 2.75],
    ],
    diffuse: [0, 0, 0],
  };
  const blocker = {
    ...red,
    id: 33,
    plane: 2.25,
    span: [
      [1, 2],
      [1, 2],
    ],
  };
  const noMaterial = {
    ...red,
    id: 34,
    span: [
      [3, 3.5],
      [1.25, 2.75],
    ],
    diffuse: undefined,
  };
  const litFixture = fixtureRun(
    device,
    graphics,
    pipelines,
    [red, dark, blocker, noMaterial],
    [],
    sunOnly,
    undefined,
    [
      ray([3.5, 2.5, 1.5], [1, 0, 0]),
      ray([3.5, 1.5, 1.5], [1, 0, 0]),
      ray([3.5, 0.75, 1.5], [1, 0, 0]),
      ray([3.5, 1.5, 1.5], [1, 0, 0], { missing: true }),
      ray([3.5, 3.25, 1.5], [1, 0, 0]),
      ray([3.5, 1.5, 0.25], [1, 0, 0]),
      ray([3.5, 1.5, 0.25], [1, 0, 0], { limit: 0.25, skyBoundary: false }),
    ],
  );
  try {
    const result = await litFixture.frame({ serial: 1, epoch: 1, update: true, readWorld: true });
    const expected = [
      [...red.diffuse, 1],
      [0, 0, 0, 1],
      [0, 0, 0, 1],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 1],
      [0, 0, 0, 0],
    ];
    for (const [index, value] of expected.entries()) {
      const observed = dataAt(result.lighting, 8, index);
      close(observed.slice(0, 4), value, 2e-6, `hit lighting lane ${index}`);
    }
    const flags = new Uint32Array(result.lighting);
    check(flags[3 * 8 + 5] === 1 && flags[3 * 8 + 6] === 1, "unknown sun keeps valid geometry but not D");
    check(flags[5 * 8 + 4] === 1 && flags[6 * 8 + 4] === 0, "only escape contributes sky");
    return litFixture.evidence;
  } finally {
    await litFixture.dispose();
  }
}

async function checkRedWall(device, graphics, pipelines) {
  const runtime = fixtureRun(device, graphics, pipelines, fixture.panels, receivers, fixture.lighting);
  const referenceAt = (panels, lighting) =>
    giB0ReferenceBounce(
      panels,
      fixture.receiver,
      lighting,
      fixture.samplesPerPoint,
      fixture.skySamplesAtHit,
      fixture.checkSeed,
    ).diffuse;
  try {
    const cold = await runtime.frame({
      serial: 10,
      epoch: 1,
      update: true,
      readWorld: true,
      views: [makeView(1)],
      timed: true,
    });
    check(viewAt(cold.view0).valid === 0, "encoded write leaked to same-frame View");
    const staticFrame = await runtime.frame({
      serial: 11,
      epoch: 1,
      views: [makeView(1), makeView(1, true)],
      timed: true,
    });
    const output = viewAt(staticFrame.view0);
    const other = viewAt(staticFrame.view1, 2);
    const reference = referenceAt(fixture.panels, fixture.lighting);
    close(output.diffuse, reference, 0.013, "cold offscreen red wall compared to independent one-bounce CPU");
    check(
      output.valid === 1 && output.skyValid === 1 && output.diffuse[0] > output.diffuse[1],
      "offscreen red bounce",
    );
    check(viewAt(staticFrame.view0, 1).valid === 0, "low-rate reconstruction borrowed a different surface");
    close(
      output.final,
      output.diffuse.map((value) => value * 0.5),
      1e-7,
      "diffuse albedo applied once",
    );
    close(output.diffuse, other.diffuse, 1e-7, "same world point after camera reorder");
    const abort = await runtime.frame({
      serial: 12,
      epoch: 2,
      update: true,
      abort: true,
      activeLight: sunOnly,
    });
    check(!abort.view0 && runtime.evidence.worldUpdates === 1, "aborted write became submitted");
    const same = await runtime.frame({ serial: 12, epoch: 2, views: [makeView(1), makeView(2)] });
    close(viewAt(same.view0).diffuse, output.diffuse, 0, "previous snapshot survived aborted command");
    check(viewAt(same.view1).valid === 0, "stale epoch passed compatibility check");
    await runtime.frame({ serial: 12, epoch: 2, update: true, activeLight: sunOnly });
    const repeatSerial = await runtime.frame({ serial: 12, epoch: 2, update: true, views: [makeView(2)] });
    check(
      runtime.evidence.worldUpdates === 2 && viewAt(repeatSerial.view0).valid === 0,
      "same serial used a new World snapshot or issued another update",
    );
    const sun = await runtime.frame({ serial: 13, epoch: 2, views: [makeView(2)] });
    const sunValue = viewAt(sun.view0).diffuse;
    close(sunValue, referenceAt(fixture.panels, sunOnly), 0.012, "sun-only D");
    await runtime.frame({ serial: 13, epoch: 3, update: true, activeLight: skyOnly });
    const sky = await runtime.frame({ serial: 14, epoch: 3, views: [makeView(3)] });
    const skyValue = viewAt(sky.view0).diffuse;
    close(
      output.diffuse,
      sunValue.map((value, axis) => value + skyValue[axis]),
      2e-6,
      "sun plus sky linearity",
    );
    const empty = view(
      5,
      3,
      Array.from({ length: 15 }, () => surface(receivers[0])),
      { epoch: 3 },
    );
    const resized = await runtime.frame({ serial: 15, epoch: 3, views: [empty] });
    close(viewAt(resized.view0, 14).diffuse, skyValue, 1e-7, "NPOT resize changed world light");
    const neutralPanels = [{ ...panel, plane: 4.125, diffuse: fixture.neutralDiffuse }];
    const patch = await runtime.frame({
      serial: 16,
      epoch: 4,
      update: true,
      activePanels: neutralPanels,
      views: [makeView(4)],
    });
    check(
      viewAt(patch.view0).valid === 0,
      "same-cell geometry and material patch reused the old lighting epoch",
    );
    const stable = await runtime.frame({ serial: 17, epoch: 4, views: [makeView(4)] });
    const patchValue = viewAt(stable.view0).diffuse;
    close(
      patchValue,
      referenceAt(neutralPanels, fixture.lighting),
      0.013,
      "same-cell geometry/material patch CPU reference",
    );
    check(
      viewAt(stable.view0).valid === 1 && patchValue[0] === patchValue[1],
      "new epoch did not publish neutral reflectance",
    );
    const stepped = Array.from({ length: 64 * 64 }, (_, index) =>
      surface(index % 4 < 2 ? receivers[0] : receivers[2], index % 4 < 2 ? 1 : 2),
    );
    const resolution = await runtime.frame({
      serial: 18,
      epoch: 4,
      views: [view(64, 64, stepped), view(64, 64, stepped, { tileShift: 2 })],
      timed: true,
    });
    const supported = (buffer) =>
      new Float32Array(buffer).filter((value, offset) => offset % B.viewWords === 3 && value === 1).length;
    const support = [supported(resolution.view0), supported(resolution.view1)];
    check(support[0] === 4096 && support[1] === 2048, `mixed-tile support was ${support}`);
    const awayFromWall = { ...sunOnly, sun: { ...sunOnly.sun, direction: [1, 0, 0] } };
    const turnedSun = await runtime.frame({
      serial: 19,
      epoch: 5,
      update: true,
      activeLight: awayFromWall,
      views: [makeView(5)],
    });
    check(viewAt(turnedSun.view0).valid === 0, "sun direction event exposed old indirect light");
    const relit = await runtime.frame({ serial: 20, epoch: 5, views: [makeView(5)] });
    check(viewAt(relit.view0).valid === 1, "valid black failed to publish after the light moved");
    close(viewAt(relit.view0).diffuse, [0, 0, 0], 1e-7, "sun behind the wall left a ghost bounce");
    const actualWork = new Uint32Array(cold.lighting)
      .filter((_, index) => index % 8 === 6)
      .reduce((sum, value) => sum + value, 0);
    check(actualWork > 0 && actualWork <= B.maxVisibilityQueries, "secondary ray budget");
    return {
      ...runtime.evidence,
      linearD: output.diffuse,
      reference,
      sunOnly: sunValue,
      skyOnly: skyValue,
      patch: patchValue,
      visibilityQueries: actualWork,
      singleViewMs: cold.phaseMilliseconds ?? null,
      twoViewsMs: staticFrame.phaseMilliseconds ?? null,
      sampleRateComparison: { support, ms: resolution.phaseMilliseconds ?? null },
    };
  } finally {
    await runtime.dispose();
  }
}

async function checkEmptySky(device, graphics, pipelines) {
  const lighting = { sky: [0.3, 0.3, 0.3], sun: null };
  const runtime = fixtureRun(device, graphics, pipelines, [], receivers, lighting);
  try {
    await runtime.frame({ serial: 1, epoch: 1, update: true });
    const frame = await runtime.frame({ serial: 2, epoch: 1, views: [makeView(1)] });
    const output = viewAt(frame.view0);
    check(output.valid === 1 && output.skyValid === 1 && output.sky === 1, "unoccluded white sky coverage");
    close(output.diffuse, lighting.sky, 0.001, "constant hemisphere must give D = L_env");
    return output.diffuse;
  } finally {
    await runtime.dispose();
  }
}

function windowWall(aperture) {
  const wall = {
    id: 45,
    axis: 0,
    plane: 3.25,
    span: [
      [0.125, 3.875],
      [0.125, 3.875],
    ],
    sign: -1,
    diffuse: [0, 0, 0],
  };
  if (!aperture) {
    return [wall];
  }
  const lower = 2 - aperture / 2;
  const upper = 2 + aperture / 2;
  return [
    { ...wall, span: [[0.125, lower], wall.span[1]] },
    { ...wall, id: 46, span: [[upper, 3.875], wall.span[1]] },
    {
      ...wall,
      id: 47,
      span: [
        [lower, upper],
        [0.125, lower],
      ],
    },
    {
      ...wall,
      id: 48,
      span: [
        [lower, upper],
        [upper, 3.875],
      ],
    },
  ];
}

async function checkWindow(device, graphics, pipelines, aperture) {
  const panels = windowWall(aperture);
  const probe = [2.5, 2, 2];
  const receiver = [2.55, 2, 2];
  const normal = [1, 0, 0];
  const lighting = { sky: [0.5, 0.5, 0.5], sun: null };
  const runtime = fixtureRun(device, graphics, pipelines, panels, [probe], lighting);
  try {
    await runtime.frame({ serial: 1, epoch: 1, update: true });
    const across = [4.5, 2, 2];
    const layout = view(
      4,
      2,
      Array.from({ length: 8 }, (_, index) =>
        index % 4 < 2 ? surface(receiver, 1, normal) : surface(across, 2, up),
      ),
    );
    const offWindow = [4.5, 2, 3.25];
    const offWindowLayout = view(
      2,
      2,
      Array.from({ length: 4 }, () => surface(offWindow, 3, up)),
    );
    const frame = await runtime.frame({
      serial: 2,
      epoch: 1,
      views: [
        layout,
        { ...layout, useMoments: false },
        offWindowLayout,
        { ...offWindowLayout, minDistance: true },
        { ...layout, minDistance: true },
      ],
    });
    const exact = await runtime.frame({
      serial: 3,
      epoch: 1,
      views: [
        { ...layout, exactLinks: true },
        { ...offWindowLayout, exactLinks: true },
      ],
      timed: true,
    });
    const reference = giB0ReferenceBounce(
      panels,
      { points: [receiver], normal },
      lighting,
      16384,
      4,
      fixture.checkSeed,
    ).diffuse;
    const energy = viewAt(frame.view0);
    const through = viewAt(frame.view0, 2);
    const noMoments = viewAt(frame.view1, 2);
    const visibilityReference =
      giB0ExactHit(giB0ReferenceTriangles(panels), probe, normal, across[0] - probe[0]) === null;
    const offVector = offWindow.map((value, axis) => value - probe[axis]);
    const offDistance = Math.hypot(...offVector);
    const offReference =
      giB0ExactHit(
        giB0ReferenceTriangles(panels),
        probe,
        offVector.map((value) => value / offDistance),
        offDistance,
      ) === null;
    check(
      viewAt(exact.view0, 2).valid === Number(visibilityReference) &&
        viewAt(exact.view1).valid === Number(offReference),
      "bounded short near segment disagrees with exact CPU visibility",
    );
    close(energy.diffuse, reference, 0.036, `window aperture ${aperture}`);
    check(energy.valid === 1, `window aperture ${aperture} lacked same-side data`);
    return {
      aperture,
      linearD: energy.diffuse[0],
      reference: reference[0],
      across: through.valid,
      acrossWithoutMoments: noMoments.valid,
      clearSegmentReference: visibilityReference,
      offAperture: {
        accepted: viewAt(frame.view2).valid,
        minAccepted: viewAt(frame.view3).valid,
        reference: offReference,
      },
      minAcross: viewAt(frame.view4, 2).valid,
      exactAcross: viewAt(exact.view0, 2).valid,
      exactOffAperture: viewAt(exact.view1).valid,
      linkQueries: exact.visibilityLinks,
      shortPathMs: exact.phaseMilliseconds,
    };
  } finally {
    await runtime.dispose();
  }
}

async function checkCookedConsumer(device, graphics, pipelines) {
  const cooked = await giB0CookedBuffers({ maskCoverage: true });
  const panels = cooked.panels.map((candidate) => ({ ...candidate, diffuse: [0.4, 0.2, 0.1] }));
  const point = [1.25, 1.6, 1.6];
  const cutout = panels.find(({ cutout }) => cutout);
  const maskReference = giB0ReferenceTriangles([
    {
      ...cutout,
      span: [
        [1, 1.5],
        [1, 2],
      ],
    },
  ]);
  const maskOrigins = [
    [3.5, 1.25, 1.65],
    [3.5, 1.75, 1.65],
  ];
  const maskResults = maskOrigins.map((origin) => giB0ExactHit(maskReference, origin, [1, 0, 0]));
  const reference = giB0ExactHit(giB0ReferenceTriangles(panels), point, [1, 0, 0]);
  check(reference?.id === 81, "cooked scene expected front asset placement");
  check(maskResults[0]?.id === 83 && maskResults[1] === null, "MASK fixture/reference is not half-open");
  const runtime = fixtureRun(device, graphics, pipelines, panels, [], sunOnly, cooked.geometry, [
    ray(point, [1, 0, 0]),
    ...maskOrigins.map((origin) => ray(origin, [1, 0, 0])),
  ]);
  try {
    const result = await runtime.frame({ serial: 1, epoch: 1, update: true, readWorld: true });
    const hits = new Uint32Array(result.hits);
    check(hits[2] === reference.id, "wrong cooked asset reaches lighting");
    check(
      hits[T.resultWords] === T.status.hit &&
        hits[T.resultWords + 2] === maskResults[0].id &&
        hits[2 * T.resultWords] === T.status.escape,
      "covered cutout did not block one ray and transmit the other",
    );
    close(dataAt(result.lighting, 8, 0).slice(0, 4), [0.4, 0.2, 0.1, 1], 2e-6, "cooked hit material mapping");
    return {
      ...cooked.evidence,
      maskTransmission: { blocked: 1, escaped: 1 },
      material: "analytic fixture attributes; production VT not used",
    };
  } finally {
    await runtime.dispose();
  }
}

async function checkBoundedLinks(device, graphics, pipelines) {
  const panels = windowWall(0.75);
  const lighting = { sky: [0.5, 0.5, 0.5], sun: null };
  const runtime = fixtureRun(device, graphics, pipelines, panels, [[2.5, 2, 2]], lighting);
  const positions = Array.from({ length: B.maxPixels }, (_, index) => {
    const column = index % 64;
    return surface([4.5, 2, column < 32 ? 2 : 3.25], column < 32 ? 1 : 2);
  });
  const layout = view(64, 64, positions, { exactLinks: true });
  try {
    await runtime.frame({ serial: 1, epoch: 1, update: true });
    const samples = [];
    for (let serial = 2; serial < 10; serial++) {
      const frame = await runtime.frame({ serial, epoch: 1, views: [layout], timed: true });
      check(
        frame.visibilityLinks === B.maxLinks &&
          viewAt(frame.view0).valid === 1 &&
          viewAt(frame.view0, 63).valid === 0,
        "short path pressure did not use its cap or changed aperture visibility",
      );
      samples.push(frame.phaseMilliseconds);
    }
    let refused = false;
    try {
      await runtime.frame({ serial: 10, epoch: 1, views: [layout, layout] });
    } catch (error) {
      refused = String(error).includes("near links exceed budget");
    }
    check(
      refused && runtime.evidence.worldUpdates === 1,
      "View overflow must not reschedule World or submit partial links",
    );
    return { queries: B.maxLinks, peakBytes: runtime.evidence.peakBytes, samples };
  } finally {
    await runtime.dispose();
  }
}

export async function runGiB0WorldFieldGpu(device) {
  const graphics = new GraphicsContext(device);
  try {
    const pipelines = await buildPipelines(device);
    const lighting = await checkLighting(device, graphics, pipelines);
    const emptySky = await checkEmptySky(device, graphics, pipelines);
    const redWall = await checkRedWall(device, graphics, pipelines);
    const windows = [];
    for (const aperture of [0, 0.25, 0.75]) {
      windows.push(await checkWindow(device, graphics, pipelines, aperture));
    }
    check(
      windows[0].across === 0 && windows[0].acrossWithoutMoments === 1 && !windows[0].clearSegmentReference,
      "closed wall must reject a probe that would pass the same-side and identity checks alone",
    );
    check(
      windows[2].linearD > windows[1].linearD && windows[1].linearD > windows[0].linearD,
      "window signal ignores aperture",
    );
    const cooked = await checkCookedConsumer(device, graphics, pipelines);
    const boundedLinks = await checkBoundedLinks(device, graphics, pipelines);
    return { budget: B, extent: GI_B0_EXTENT, lighting, emptySky, redWall, windows, cooked, boundedLinks };
  } finally {
    graphics.destroy();
  }
}
