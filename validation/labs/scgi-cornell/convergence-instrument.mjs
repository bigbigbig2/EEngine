// Appended to the example module by the diagnostic host, never shipped in production.
import { ScgiRuntime as DiagnosticRuntime } from "/@fs/__ROOT__/engine/src/render/gi/ScgiRuntime.ts";
import { NativeSurface as DiagnosticSurface } from "/@fs/__ROOT__/engine/src/render/surface/NativeSurface.ts";
import { ScgiEstimator as DiagnosticEstimator } from "/@fs/__ROOT__/engine/src/render/gi/ScgiEstimator.ts";
import { unpackScgiIrradiance as diagnosticUnpack } from "/@fs/__ROOT__/engine/src/render/gi/ScgiAbi.ts";
import { GPUCommandContext as DiagnosticCommand } from "/@fs/__ROOT__/engine/src/framegraph/GPUCommandContext.ts";
import { readDevToolsFrames as diagnosticFrames } from "/@fs/__ROOT__/engine/src/devtools/FrameQueries.ts";

let diagnosticTransaction, diagnosticHdr, diagnosticEstimator;
let diagnosticResponse;
let diagnosticReplay;
let diagnosticMeasure = false,
  diagnosticTimes = [],
  diagnosticJobs = [];
const diagnosticCreate = DiagnosticCommand.create;
DiagnosticCommand.create = function (graphics, label) {
  const command = diagnosticCreate.call(this, graphics, label);
  if (diagnosticResponse) {
    const observation = diagnosticResponse;
    command.onBeforeFinish.addOne(() => {
      const tx = diagnosticTransaction;
      if (tx?.command !== command) return;
      const index = observation.rows.length;
      if (index >= observation.count) throw Error("Response reduction capacity exceeded");
      const row = {
        sampleSerial: tx.publication.sampleSerial,
        issuedAtHostMs: null,
        completedAtHostMs: null
      };
      observation.rows.push(row);
      const params = command.allocateTransientBufferAndLoad(
        new Uint32Array([
          observation.targets.length,
          observation.plan.world.ranges.patches.offset / 4,
          index,
          observation.plan.world.ranges.cacheState.offset / 4
        ]).buffer
      );
      const pass = command.beginComputePass({ label: "diagnostic/fixed-world response reduction" });
      pass.setPipeline(observation.pipeline);
      pass.setBindGroup(
        0,
        graphics.device.createBindGroup({
          layout: observation.pipeline.getBindGroupLayout(0),
          entries: [tx.publication.world.buffer, observation.targetBuffer, params, observation.output].map(
            (buffer, binding) => ({ binding, resource: { buffer } })
          )
        })
      );
      pass.dispatchWorkgroups(1);
      pass.end();
      command.observeSubmission({
        submitted: () => {
          row.issuedAtHostMs = performance.now() - observation.changedAt;
        },
        aborted: () => {
          throw Error("Response observation was aborted");
        },
        failed: (error) => {
          throw error;
        }
      });
      observation.jobs.push(
        command.gpuDone.then(() => {
          row.completedAtHostMs = performance.now() - observation.changedAt;
        })
      );
    });
  }
  if (!diagnosticMeasure) return command;
  const device = graphics.device,
    encoder = command.gpu_encoder;
  if (!device.features.has("timestamp-query")) throw new Error("Diagnostic requires timestamp-query");
  const query = device.createQuerySet({ type: "timestamp", count: 4096 }),
    passes = [];
  for (const method of ["beginComputePass", "beginRenderPass"]) {
    const begin = encoder[method].bind(encoder);
    encoder[method] = function (descriptor = {}) {
      const index = passes.length;
      if (index >= 2048) throw new Error("Diagnostic timestamp capacity exceeded");
      passes.push({ label: descriptor.label ?? "unlabeled", kind: method });
      return begin({
        ...descriptor,
        timestampWrites: {
          querySet: query,
          beginningOfPassWriteIndex: index * 2,
          endOfPassWriteIndex: index * 2 + 1
        }
      });
    };
  }
  let read, resolved;
  command.onBeforeFinish.addOne(() => {
    if (!passes.length) return;
    const size = passes.length * 16;
    resolved = device.createBuffer({ size, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    read = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    encoder.resolveQuerySet(query, 0, passes.length * 2, resolved, 0);
    encoder.copyBufferToBuffer(resolved, 0, read, 0, size);
  });
  const job = command.gpuDone
    .then(async () => {
      if (!read) return;
      await read.mapAsync(GPUMapMode.READ);
      const times = new BigUint64Array(read.getMappedRange());
      diagnosticTimes.push({
        label,
        passes: passes.map((pass, i) => ({ ...pass, ms: Number(times[i * 2 + 1] - times[i * 2]) / 1e6 }))
      });
      read.unmap();
    })
    .finally(() => {
      read?.destroy();
      resolved?.destroy();
      query.destroy();
    });
  diagnosticJobs.push(job);
  return command;
};
const encodeRuntime = DiagnosticRuntime.prototype.encode;
DiagnosticRuntime.prototype.encode = function (transaction) {
  diagnosticTransaction = transaction;
  return encodeRuntime.call(this, transaction);
};
const encodeSurface = DiagnosticSurface.prototype.encode;
DiagnosticSurface.prototype.encode = function (...args) {
  diagnosticHdr = this.hdr;
  return encodeSurface.apply(this, args);
};
const encodeEstimator = DiagnosticEstimator.prototype.encode;
DiagnosticEstimator.prototype.encode = function (...args) {
  diagnosticEstimator = this;
  if (!diagnosticReplay?.armed) return encodeEstimator.apply(this, args);
  const tx = args[0],
    encoder = tx.command.gpu_encoder,
    begin = encoder.beginComputePass;
  encoder.beginComputePass = function (descriptor = {}) {
    if (diagnosticReplay.armed && descriptor.label === "SCGI/estimator/shadow_reset") {
      diagnosticReplay.armed = false;
      const owner = diagnosticEstimator,
        p = tx.publication;
      diagnosticReplay.plan = tx.workset.plan;
      diagnosticReplay.arena = owner.arena;
      diagnosticReplay.profile = owner.profile;
      const sources = [
        p.world.buffer,
        p.previousNumeric.buffer,
        owner.buffer,
        p.privateScratch.buffer,
        owner.input.scene.receiverSnapshot.buffer
      ];
      diagnosticReplay.buffers = sources.map((source) =>
        renderer.device.createBuffer({
          size: source.size,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC | GPUBufferUsage.STORAGE
        })
      );
      sources.forEach((source, i) =>
        this.copyBufferToBuffer(source, 0, diagnosticReplay.buffers[i], 0, source.size)
      );
      diagnosticReplay.settings = {
        previous_valid: 1,
        lighting_epoch: owner.input.lightingEpoch,
        material_epoch: owner.input.scene.materials.source.revision,
        environment_epoch: owner.input.environmentEpoch,
        view_dependent: Number(owner.closest.viewDependent),
        view_epoch: p.viewEpoch,
        normal_cosine: owner.input.normalCosine,
        plane_scale: owner.input.planeDistanceScale
      };
    }
    return begin.call(this, descriptor);
  };
  try {
    return encodeEstimator.apply(this, args);
  } finally {
    encoder.beginComputePass = begin;
  }
};
const diagnosticEvaluate = (coefficients, normal) =>
  [0, 1, 2].map((c) =>
    Math.max(
      0,
      0.28209479177387814 * coefficients[c] +
        0.4886025119029199 *
          (normal[0] * coefficients[c + 3] +
            normal[1] * coefficients[c + 6] +
            normal[2] * coefficients[c + 9])
    )
  );
const diagnosticLuma = (rgb) => rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
function diagnosticPatchSupport(plan, world, scratch, index, patches) {
  const f = new Float32Array(world.buffer);
  const base = plan.world.ranges.patches.offset / 4;
  const state = plan.world.ranges.cacheState.offset / 4;
  const counts = plan.support.ranges.counts.offset / 4;
  const offsets = plan.support.ranges.offsets.offset / 4;
  const radiusCells = plan.profile.spatialRadius;
  const members = plan.support.ranges[radiusCells === 1 ? "narrow" : "wide"].offset / 4;
  const momentBase = plan.world.ranges.visibility.offset / 4;
  const resolution = plan.profile.resolution + 4;
  const cells = resolution ** 3 * plan.profile.cascades;
  const vector = (at) => [...f.subarray(at, at + 3)];
  const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const unit = (v) => v.map((x) => x / Math.hypot(...v));
  const valid = (slot) => {
    const at = base + slot * 76;
    return (
      world[state + slot * 4 + 3] !== 0 &&
      world[state + slot * 4 + 1] === 0 &&
      world[at + 39] > 0 &&
      [0, 1, 2, 3].every((i) => world[at + 64 + i] === world[4 + i])
    );
  };
  const visibility = (slot, normal, delta, scale) => {
    const distance = Math.hypot(...delta);
    if (distance <= scale * 1e-5) return 1;
    const direction = delta.map((x) => x / distance);
    const tangent = unit(cross(normal, Math.abs(normal[0]) > 0.99 ? [0, 0, 1] : [1, 0, 0]));
    const bitangent = unit(cross(normal, tangent));
    const local = [dot(tangent, direction), dot(bitangent, direction), Math.max(0, dot(normal, direction))];
    const denominator = Math.max(Math.abs(local[0]) + Math.abs(local[1]) + local[2], 1e-20);
    const p = local.slice(0, 2).map((x) => x / denominator);
    const uv = [p[0] + p[1], p[0] - p[1]].map((x) => Math.max(0, Math.min(3, (x * 0.5 + 0.5) * 4 - 0.5)));
    const low = uv.map(Math.floor),
      fraction = uv.map((x, i) => x - low[i]);
    const moment = [0, 0];
    for (let corner = 0; corner < 4; corner++) {
      const step = [corner & 1, corner >> 1];
      const pixel = low.map((x, i) => Math.min(3, x + step[i]));
      const weight = step.reduce((value, s, i) => value * (s ? fraction[i] : 1 - fraction[i]), 1);
      const at = momentBase + (slot * 16 + pixel[1] * 4 + pixel[0]) * 2;
      moment[0] += f[at] * weight;
      moment[1] += f[at + 1] * weight;
    }
    const normalized = distance / (scale * 2);
    if (normalized <= moment[0]) return 1;
    const variance = Math.abs(moment[1] - moment[0] ** 2);
    return (variance / Math.max(variance + (normalized - moment[0]) ** 2, 1e-30)) ** 3;
  };
  const rows = [];
  for (const target of patches) {
    if (!valid(target.slot)) continue;
    const c = target.cascade,
      scale = f[27 + c * 4];
    const signed = new Int32Array(world.buffer);
    const relative = target.position.map((x, i) => Math.floor(x / scale) - signed[40 + c * 4 + i] + 2);
    if (relative.some((x) => x < 0 || x >= resolution)) continue;
    const cell =
      (radiusCells === 1 ? 0 : cells) +
      c * resolution ** 3 +
      (relative[0] * resolution + relative[1]) * resolution +
      relative[2];
    let geometric = 0,
      accepted = 0,
      weightSum = 0,
      weightSquared = 0;
    for (let i = 0; i < index[counts + cell]; i++) {
      const slot = index[members + index[offsets + cell] + i],
        at = base + slot * 76;
      if (
        !valid(slot) ||
        ![0, 1, 2, 3, 4, 5, 6, 7, 9, 10, 11].every((lane) => world[at + 8 + lane] === target.identity[lane])
      )
        continue;
      const normal = vector(at + 4),
        position = vector(at);
      const delta = position.map((x, axis) => target.position[axis] - x);
      const tolerance = Math.max(f[at + 7], scale * 0.02),
        distance = dot(delta, delta),
        radius = scale * radiusCells;
      if (
        dot(normal, target.normal) < 0.9 ||
        Math.abs(dot(delta, normal)) > tolerance ||
        Math.abs(dot(delta, target.normal)) > tolerance ||
        distance > radius * radius
      )
        continue;
      const radial = Math.max(0, 1 - distance / (radius * radius)) ** 2;
      if (radial === 0) continue;
      geometric++;
      const weight = radial * visibility(slot, normal, delta, scale);
      if (weight > 0) {
        accepted++;
        weightSum += weight;
        weightSquared += weight * weight;
      }
    }
    rows.push({ geometric, accepted, effective: weightSum ** 2 / Math.max(weightSquared, 1e-30) });
  }
  const distribution = (key) => {
    const values = rows.map((row) => row[key]).sort((a, b) => a - b);
    return {
      minimum: values[0] ?? 0,
      p50: values[Math.floor(values.length * 0.5)] ?? 0,
      p95: values[Math.floor(values.length * 0.95)] ?? 0,
      maximum: values.at(-1) ?? 0
    };
  };
  return {
    scope:
      "Independent f64 replay of actual A1 world/index/moments on every current valid patch, not a capacity proxy or GPU timing",
    patches: rows.length,
    geometric: distribution("geometric"),
    visibilityAccepted: distribution("accepted"),
    effectiveContributors: distribution("effective"),
    singleSupport: rows.filter((row) => row.accepted === 1).length,
    zeroSupport: rows.filter((row) => row.accepted === 0).length
  };
}
function diagnosticImage(width, height, pixel) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d"),
    image = context.createImageData(width, height);
  for (let i = 0; i < width * height; i++) {
    const color = pixel(i);
    for (let c = 0; c < 3; c++) image.data[i * 4 + c] = Math.round(Math.max(0, Math.min(1, color[c])) * 255);
    image.data[i * 4 + 3] = 255;
  }
  context.putImageData(image, 0, 0);
  return canvas.toDataURL("image/png").split(",")[1];
}
async function diagnosticSnapshot(images) {
  await renderer.device.queue.onSubmittedWorkDone();
  const tx = diagnosticTransaction,
    p = tx.publication,
    plan = tx.workset.plan;
  if (p.anchors.length !== 1)
    throw new Error("Diagnostic requires the original single-segment 720p/1080p domain");
  const sources = [
    p.world.buffer,
    p.privateScratch.buffer,
    p.anchors[0].buffer,
    p.candidateWorldField.segments[0].buffer,
    diagnosticEstimator.buffer,
    p.supportIndex.buffer
  ];
  const readbacks = sources.map((source) =>
    renderer.device.createBuffer({
      size: source.size,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    })
  );
  const hdrRow = Math.ceil((diagnosticHdr.width * 8) / 256) * 256;
  const hdrRead = images
    ? renderer.device.createBuffer({
        size: hdrRow * diagnosticHdr.height,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
      })
    : null;
  const encoder = renderer.device.createCommandEncoder({ label: "SCGI diagnostic readback only" });
  sources.forEach((source, i) => encoder.copyBufferToBuffer(source, 0, readbacks[i], 0, source.size));
  if (hdrRead)
    encoder.copyTextureToBuffer({ texture: diagnosticHdr }, { buffer: hdrRead, bytesPerRow: hdrRow }, [
      diagnosticHdr.width,
      diagnosticHdr.height
    ]);
  renderer.device.queue.submit([encoder.finish()]);
  await Promise.all(readbacks.map((buffer) => buffer.mapAsync(GPUMapMode.READ)));
  const [world, scratch, anchors, field, estimate, supportIndex] = readbacks.map(
    (buffer) => new Uint32Array(buffer.getMappedRange().slice(0))
  );
  for (const buffer of readbacks) {
    buffer.unmap();
    buffer.destroy();
  }
  const wf = new Float32Array(world.buffer),
    sf = new Float32Array(scratch.buffer),
    af = new Float32Array(anchors.buffer);
  const patchBase = plan.world.ranges.patches.offset / 4,
    stateBase = plan.world.ranges.cacheState.offset / 4;
  const a1Base = plan.scratch.ranges.a1.offset / 4,
    control = plan.scratch.ranges.cacheControl.offset / 4;
  const rawBySlot = new Map();
  for (let i = 0; i < scratch[control + 28]; i++) {
    const slot = scratch[plan.scratch.ranges.updateList.offset / 4 + i];
    const at = plan.scratch.ranges.raw.offset / 4 + i * 16;
    rawBySlot.set(slot, {
      coefficients: [...sf.slice(at, at + 12)],
      valid: scratch[at + 14],
      fault: scratch[at + 15]
    });
  }
  const patches = [];
  for (let slot = 0; slot < plan.profile.patches; slot++) {
    if (!world[stateBase + slot * 4 + 3]) continue;
    const at = patchBase + slot * 76,
      normal = [...wf.slice(at + 4, at + 7)];
    const a0 = [...wf.slice(at + 40, at + 52)],
      a1 = [...sf.slice(a1Base + slot * 12, a1Base + slot * 12 + 12)],
      a2 = [...wf.slice(at + 52, at + 64)];
    patches.push({
      slot,
      position: [...wf.slice(at, at + 3)],
      normal,
      identity: [...world.slice(at + 8, at + 20)],
      cascade: world[at + 21],
      lifetime: world[at + 23],
      real: world[at + 24],
      serial: world[at + 25],
      effective: world[at + 39],
      sourcePhysical: world[at + 27],
      version: world[at + 31],
      updateAge: Math.max(0, world[19] - world[at + 29]),
      rank: world[at + 68],
      fault: world[at + 70],
      continuationMisses: world[at + 71],
      mean: [...wf.slice(at + 32, at + 35)],
      variance: [...wf.slice(at + 36, at + 39)],
      raw: rawBySlot.get(slot),
      a0,
      a1,
      a2,
      values: [a0, a1, a2].map((c) => diagnosticEvaluate(c, normal))
    });
  }
  const values = new Float32Array(plan.halfPixels * 3),
    probes = [];
  let valid = 0,
    receivers = 0,
    zero = 0;
  for (let i = 0; i < plan.halfPixels; i++) {
    if (af[i * 16 + 3] !== 1) continue;
    receivers++;
    const flags = field[i * 16 + 11];
    if ((flags & 3) !== 3) continue;
    valid++;
    const rgb = diagnosticEvaluate(
      diagnosticUnpack(field.subarray(i * 16, i * 16 + 8), 2 ** (((flags >>> 2) & 255) - 126)),
      af.subarray(i * 16 + 4, i * 16 + 7)
    );
    values.set(rgb, i * 3);
    if (diagnosticLuma(rgb) < 1e-6) zero++;
    if ((i % plan.halfWidth) % 4 === 0 && Math.floor(i / plan.halfWidth) % 4 === 0) {
      probes.push({
        i,
        position: [...af.slice(i * 16, i * 16 + 3)],
        normal: [...af.slice(i * 16 + 4, i * 16 + 7)],
        slot: anchors[i * 16 + 12],
        rgb
      });
    }
  }
  const result = {
    frame: renderer.frame_count,
    observedAtHostMs: performance.now(),
    receivers,
    valid,
    zero,
    epochs: [...world.slice(0, 8)],
    worldFault: world[15],
    estimator: [...estimate.slice(0, 32)],
    counters: [...scratch.slice(control, control + 64)],
    filterControl: [
      ...scratch.slice(
        plan.scratch.ranges.filterControl.offset / 4,
        plan.scratch.ranges.filterControl.offset / 4 + 16
      )
    ],
    supportControl: [...supportIndex.slice(0, 16)],
    patches,
    probes,
    observations: {
      patchSupport: images ? diagnosticPatchSupport(plan, world, scratch, supportIndex, patches) : null,
      selectedUpdates: scratch[control + 28],
      actualHemisphereRays: estimate[3],
      actualVisibilityRays: estimate[4],
      punctualOccluded: estimate[21],
      punctualVisible: estimate[22],
      continuationQueries: estimate[16],
      continuationHits: estimate[17],
      oldestUpdateAge: scratch[control + 33],
      completeCohorts: [...rawBySlot.values()].filter((raw) => raw.valid === 1).length,
      failedCohorts: [...rawBySlot.values()].filter((raw) => raw.valid !== 1).length,
      support: Array.from({ length: plan.profile.spatialRadius === 1 ? 1 : 2 }, (_, tier) => {
        const cells = (plan.profile.resolution + 4) ** 3 * plan.profile.cascades;
        const first = plan.support.ranges.counts.offset / 4 + tier * cells;
        const counts = [...supportIndex.slice(first, first + cells)].sort((a, b) => a - b);
        const nonempty = counts.filter((value) => value > 0);
        return {
          radiusCells: tier + 1,
          memberships: supportIndex[tier],
          cells,
          occupiedCells: nonempty.length,
          emptyCells: cells - nonempty.length,
          occupiedP50: nonempty[Math.floor(nonempty.length * 0.5)] ?? 0,
          occupiedP95: nonempty[Math.floor(nonempty.length * 0.95)] ?? 0,
          maximum: counts.at(-1) ?? 0
        };
      }),
      cascades: Array.from({ length: plan.profile.cascades }, (_, cascade) => ({
        cascade,
        live: patches.filter((patch) => patch.cascade === cascade).length,
        rank0: patches.filter((patch) => patch.cascade === cascade && patch.rank === 0).length,
        rank1: patches.filter((patch) => patch.cascade === cascade && patch.rank === 1).length
      }))
    }
  };
  if (images) {
    await hdrRead.mapAsync(GPUMapMode.READ);
    const words = new Uint16Array(hdrRead.getMappedRange());
    const half = (bits) => {
      const exponent = (bits >>> 10) & 31,
        fraction = bits & 1023;
      return (
        (bits & 32768 ? -1 : 1) *
        (exponent === 0
          ? fraction * 2 ** -24
          : exponent === 31
            ? fraction
              ? NaN
              : Infinity
            : (1 + fraction / 1024) * 2 ** (exponent - 15))
      );
    };
    let nonfinite = 0,
      maximum = 0;
    result.images = {
      hdr: diagnosticImage(diagnosticHdr.width, diagnosticHdr.height, (i) => {
        const at = (Math.floor(i / diagnosticHdr.width) * hdrRow) / 2 + (i % diagnosticHdr.width) * 4;
        return [0, 1, 2].map((c) => {
          const value = half(words[at + c]);
          if (!Number.isFinite(value)) nonfinite++;
          else maximum = Math.max(maximum, value);
          return value / (1 + value);
        });
      })
    };
    result.hdr = {
      nonfinite,
      maximum,
      encoding: "native rgba16float at fixed exposure1, x/(1+x) diagnostic display"
    };
    hdrRead.unmap();
    hdrRead.destroy();
    result.images = {
      ...result.images,
      field: diagnosticImage(plan.halfWidth, plan.halfHeight, (i) =>
        [...values.subarray(i * 3, i * 3 + 3)].map((x) => x / (1 + x))
      ),
      coverage: diagnosticImage(plan.halfWidth, plan.halfHeight, (i) =>
        af[i * 16 + 3] !== 1 ? [0, 0, 0] : (field[i * 16 + 11] & 3) === 3 ? [0, 1, 0] : [1, 0, 0]
      ),
      validZero: diagnosticImage(plan.halfWidth, plan.halfHeight, (i) =>
        af[i * 16 + 3] !== 1
          ? [0, 0, 0]
          : (field[i * 16 + 11] & 3) !== 3
            ? [1, 0, 1]
            : diagnosticLuma(values.subarray(i * 3, i * 3 + 3)) < 1e-6
              ? [1, 0, 0]
              : [0, 1, 0]
      )
    };
    result.images.confidence = diagnosticImage(plan.halfWidth, plan.halfHeight, (i) => {
      const value = ((field[i * 16 + 11] >>> 10) & 65535) / 65535;
      return [value, value, value];
    });
    // Orthographic world X/Z atlas for the floor. Unlike screen images, identical
    // world pixels remain comparable across camera poses and expose patch islands.
    const floor = patches.filter((p) => p.normal[1] > 0.99 && Math.abs(p.position[1]) < 0.01);
    for (const [stage, stageIndex] of [
      ["a0", 0],
      ["a1", 1],
      ["a2", 2],
      ["miss", 3]
    ]) {
      result.images[stage] = diagnosticImage(400, 400, (i) => {
        const x = ((i % 400) + 0.5) / 20 - 10,
          z = (Math.floor(i / 400) + 0.5) / 20 - 10;
        let nearest,
          d2 = Infinity;
        for (const p of floor) {
          const d = (x - p.position[0]) ** 2 + (z - p.position[2]) ** 2;
          if (d < d2) {
            nearest = p;
            d2 = d;
          }
        }
        if (!nearest || d2 > 0.18 ** 2) return [0, 0, 0];
        if (stage === "miss")
          return [
            nearest.continuationMisses / renderer.surfaceCacheGiSettings.hemisphereSamples,
            0.15,
            nearest.real / 128
          ];
        return nearest.values[stageIndex].map((x) => x / (1 + x));
      });
    }
  }
  return result;
}
window.__convergence = {
  async response(candela, count = 128) {
    const snapshot = await diagnosticSnapshot(false);
    const targets = [];
    for (let instance = 0; instance < 7; instance++) {
      const candidates = snapshot.patches.filter(
        (p) => p.rank === 0 && p.identity[2] === instance && p.real >= 16
      );
      for (let i = 0; i < Math.min(12, candidates.length); i++)
        targets.push(candidates[Math.floor((i * candidates.length) / Math.min(12, candidates.length))]);
    }
    if (targets.length === 0) throw Error("Response needs mature real fixed world points");
    const targetWords = new Uint32Array(targets.length * 20),
      targetFloats = new Float32Array(targetWords.buffer);
    targets.forEach((target, i) => {
      const at = i * 20;
      targetWords.set([target.slot, target.lifetime], at);
      targetFloats.set(target.position, at + 2);
      targetFloats.set(target.normal, at + 5);
      targetWords.set(target.identity, at + 8);
    });
    const device = renderer.device;
    const targetBuffer = device.createBuffer({
      size: targetWords.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    });
    const output = device.createBuffer({
      size: count * 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC
    });
    const read = device.createBuffer({
      size: count * 16,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    });
    device.queue.writeBuffer(targetBuffer, 0, targetWords);
    try {
      const pipeline = await device.createComputePipelineAsync({
        layout: "auto",
        compute: {
          entryPoint: "main",
          module: device.createShaderModule({
            code: `
@group(0) @binding(0) var<storage,read> world:array<u32>;
@group(0) @binding(1) var<storage,read> targets:array<u32>;
@group(0) @binding(2) var<uniform> params:vec4u;
@group(0) @binding(3) var<storage,read_write> output:array<vec4f>;
var<workgroup> sums:array<vec4f,64>;
fn f(at:u32)->f32{return bitcast<f32>(world[at]);}
fn irradiance(at:u32,offset:u32)->f32 {
  let n=vec3f(f(at+4u),f(at+5u),f(at+6u));
  var color=vec3f(0.0);
  for(var c=0u;c<3u;c++) {
    color[c]=max(0.0,0.28209479177387814*f(at+offset+c)+0.4886025119029199*
      (n.x*f(at+offset+3u+c)+n.y*f(at+offset+6u+c)+n.z*f(at+offset+9u+c)));
  }
  return dot(color,vec3f(.2126,.7152,.0722));
}
@compute @workgroup_size(64)
fn main(@builtin(local_invocation_index) lane:u32) {
  var sum=vec4f(0.0);
  for(var i=lane;i<params.x;i+=64u) {
    let record=i*20u;let slot=targets[record];let at=params.y+slot*76u;
    var matches=world[params.w+slot*4u+3u]!=0u&&world[at+23u]==targets[record+1u];
    for(var k=0u;k<3u;k++) {matches=matches&&world[at+k]==targets[record+2u+k]&&world[at+4u+k]==targets[record+5u+k];}
    for(var k=0u;k<12u;k++) {matches=matches&&world[at+8u+k]==targets[record+8u+k];}
    if(matches) {sum+=vec4f(irradiance(at,40u),irradiance(at,52u),1.0,0.0);}
  }
  sums[lane]=sum;workgroupBarrier();
  for(var stride=32u;stride>0u;stride>>=1u) {
    if(lane<stride) {sums[lane]+=sums[lane+stride];} workgroupBarrier();
  }
  if(lane==0u) {output[params.z]=vec4f(sums[0].xy/max(sums[0].z,1.0),sums[0].z,0.0);}
}`
          })
        }
      });
      const before = {
        a0: targets.reduce((sum, p) => sum + diagnosticLuma(p.values[0]), 0) / targets.length,
        a2: targets.reduce((sum, p) => sum + diagnosticLuma(p.values[2]), 0) / targets.length
      };
      const observation = {
        pipeline,
        targetBuffer,
        output,
        targets,
        count,
        plan: diagnosticTransaction.workset.plan,
        rows: [],
        jobs: [],
        changedAt: performance.now()
      };
      diagnosticResponse = observation;
      point.intensity = candela;
      await frames(count);
      diagnosticResponse = null;
      await Promise.all(observation.jobs);
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(output, 0, read, 0, read.size);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const values = new Float32Array(read.getMappedRange());
      const rows = observation.rows.map((row, i) => ({
        ...row,
        frame: i + 1,
        a0: values[i * 4],
        a2: values[i * 4 + 1],
        matched: values[i * 4 + 2]
      }));
      if (rows.length !== count || rows.some((row) => row.matched !== targets.length))
        throw Error("Response lost an exact fixed world point");
      read.unmap();
      return {
        candela,
        before,
        targets: targets.map((p) => ({
          slot: p.slot,
          position: p.position,
          normal: p.normal,
          identity: p.identity
        })),
        rows,
        scope:
          "Continuous production frame sequence with one diagnostic GPU reduction per command; no intermediate readback or CPU work control. Host submit/completion observations, not display latency. All exact point identities/positions/normals retained."
      };
    } finally {
      diagnosticResponse = null;
      targetBuffer.destroy();
      output.destroy();
      read.destroy();
    }
  },
  async measure(count = 32) {
    const runtime = renderer.devtools;
    const id = "scgi-complete-command";
    if (!runtime.profile(id))
      runtime.registerProfile(
        {
          id,
          mode: "live",
          groups: ["command-span"],
          timestampScopes: [227],
          timestampEveryAttempts: 1,
          maxGpuIntervals: 2,
          maxReadbackBytesPerSample: 32,
          experimentId: null
        },
        []
      );
    runtime.selectProfile(id);
    runtime.setMode("live");
    const commands = [];
    try {
      for (let i = 0; i < count; i++) {
        await frames(1);
        await renderer.device.queue.onSubmittedWorkDone();
        const deadline = performance.now() + 10000;
        let latest;
        do {
          latest = diagnosticFrames(runtime, 1)[0];
          if (latest?.timings.some((timing) => timing.scopeId === 227 && timing.status === "available"))
            break;
          if (performance.now() >= deadline) throw new Error("Complete command timing did not settle");
          await new Promise((resolve) => setTimeout(resolve, 0));
        } while (true);
        commands.push({
          frame: renderer.frame_count,
          timing: latest.timings.find((timing) => timing.scopeId === 227)
        });
      }
    } finally {
      runtime.setMode("off");
    }
    return {
      commands,
      evidence: renderer.surfaceCacheGiEvidence(),
      scope: "Complete command GPU span including copy/clear/present; serial diagnostic pacing, not wall FPS"
    };
  },
  async quality(divisor, updates, hemisphereSamples = 2) {
    renderer.setSurfaceCacheGiSettings({
      screenDivisor: divisor,
      updateMode: "bounded",
      updates,
      hemisphereSamples,
      batchRays: 0
    });
  },
  async light(candela) {
    point.intensity = candela;
  },
  async stop() {
    cancelAnimationFrame(raf);
    await frameTask;
    cameraDirty = false;
  },
  async run(count, images = false) {
    const before = renderer.frame_count;
    if (count >= 384) {
      await frames(count - 24);
      diagnosticTimes = [];
      diagnosticJobs = [];
      diagnosticMeasure = true;
      try {
        await frames(24);
      } finally {
        diagnosticMeasure = false;
      }
      await Promise.all(diagnosticJobs);
    } else await frames(count);
    if (renderer.frame_count !== before + count)
      throw new Error("Diagnostic requires exactly one submit per pose/frame");
    const snapshot = await diagnosticSnapshot(images);
    if (count >= 384) snapshot.timestamps = diagnosticTimes;
    return snapshot;
  },
  async pose(x, y, z) {
    camera.position.set(x, y, z);
    orbit.target.set(0, 7, 0);
    camera.lookAt({ x: 0, y: 7, z: 0 });
    camera.update();
    cameraDirty = false;
  },
  async configure(single) {
    input("multi").checked = !single;
    input("temporal").checked = false;
    element("view").value = "world-only";
    temporalRequested = false;
    applySettings();
    renderer.setSurfaceCacheGiSettings({ enabled: false });
    await draw();
    renderer.setSurfaceCacheGiSettings({
      ...defaults,
      enabled: true,
      multiBounce: !single,
      debug: "world-only"
    });
  },
  async view(name) {
    element("view").value = name;
    renderer.setSurfaceCacheGiSettings({ debug: name });
    await draw();
  },
  async fixed(count, move) {
    const series = [];
    let targets;
    for (let frame = 0; frame < count; frame++) {
      if (move && frame >= 64 && frame < 94) {
        const t = (frame - 63) / 30;
        await this.pose(8 * t, 10, 30 - 20 * t);
      }
      await frames(1);
      const snapshot = await diagnosticSnapshot(false);
      if (!targets) {
        targets = [];
        for (let instance = 0; instance < 7; instance++) {
          const patches = snapshot.patches.filter(
            (p) => p.rank === 0 && p.identity[2] === instance && p.real >= 16
          );
          for (let i = 0; i < Math.min(12, patches.length); i++) {
            const patch = patches[Math.floor((i * patches.length) / Math.min(12, patches.length))];
            targets.push({
              slot: patch.slot,
              lifetime: patch.lifetime,
              version: patch.version,
              position: patch.position,
              normal: patch.normal,
              identity: patch.identity
            });
          }
        }
      }
      const slots = new Map(snapshot.patches.map((p) => [p.slot, p]));
      series.push({
        frame: snapshot.frame,
        observedAtHostMs: snapshot.observedAtHostMs,
        observations: snapshot.observations,
        estimator: snapshot.estimator,
        counters: snapshot.counters,
        points: targets.map((target) => {
          const p = slots.get(target.slot);
          if (!p || p.lifetime !== target.lifetime || p.version !== target.version) return null;
          return p;
        })
      });
    }
    return { targets, series };
  },
  async captureSearch() {
    diagnosticReplay = { armed: true };
    await frames(1);
    await renderer.device.queue.onSubmittedWorkDone();
    if (diagnosticReplay.armed) throw new Error("Actual hemisphere query input was not captured");
    return {
      plan: diagnosticReplay.plan,
      arena: diagnosticReplay.arena,
      profile: diagnosticReplay.profile,
      settings: diagnosticReplay.settings
    };
  },
  searchInputs: () => diagnosticReplay,
  report: () => report()
};
