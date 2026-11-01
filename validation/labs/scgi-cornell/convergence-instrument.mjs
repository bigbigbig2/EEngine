// Appended to the example module by the diagnostic host, never shipped in production.
import { ScgiRuntime as DiagnosticRuntime } from "/@fs/__ROOT__/engine/src/render/gi/ScgiRuntime.ts";
import { NativeSurface as DiagnosticSurface } from "/@fs/__ROOT__/engine/src/render/surface/NativeSurface.ts";
import { ScgiEstimator as DiagnosticEstimator } from "/@fs/__ROOT__/engine/src/render/gi/ScgiEstimator.ts";
import { unpackScgiIrradiance as diagnosticUnpack } from "/@fs/__ROOT__/engine/src/render/gi/ScgiAbi.ts";
import { GPUCommandContext as DiagnosticCommand } from "/@fs/__ROOT__/engine/src/framegraph/GPUCommandContext.ts";

let diagnosticTransaction, diagnosticHdr, diagnosticEstimator;
let diagnosticReplay;
let diagnosticMeasure = false,
  diagnosticTimes = [],
  diagnosticJobs = [];
const diagnosticCreate = DiagnosticCommand.create;
DiagnosticCommand.create = function (graphics, label) {
  const command = diagnosticCreate.call(this, graphics, label);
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
    diagnosticEstimator.buffer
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
  const [world, scratch, anchors, field, estimate] = readbacks.map(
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
    receivers,
    valid,
    zero,
    epochs: [...world.slice(0, 8)],
    estimator: [...estimate.slice(0, 32)],
    counters: [...scratch.slice(control, control + 64)],
    patches,
    probes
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
    applySettings();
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
