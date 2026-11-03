import assert from "node:assert/strict";
import { SurfelGiPool, surfelGiPoolWgsl } from "../../.test-dist/render/gi/surfel/SurfelGiPool.js";
import { SURFEL_SAMPLING_WGSL } from "../../.test-dist/shaders/surfel_sampling.js";
import { SURFEL_RADIAL_DEPTH_WGSL } from "../../.test-dist/shaders/surfel_radial_depth.js";
import { SURFEL_GRID_MATH_WGSL } from "../../.test-dist/shaders/surfel_grid.js";
import { surfelLookupWgsl } from "../../.test-dist/shaders/surfel_lookup.js";
import { pinnedSurfelWgsl, PINNED_SCREEN_LOOKUP_WGSL } from "./reference/surfel-pinned-facade.mjs";

export async function runSurfelGiParityGpu(device) {
  const capacity = 96,
    cells = 262144,
    width = 64,
    height = 32;
  const count = width * height;
  const pool = new SurfelGiPool(device, capacity);
  const buffers = [];
  const buffer = (label, size, usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST) => {
    const b = device.createBuffer({ label, size, usage });
    buffers.push(b);
    return b;
  };
  const input = buffer("Parity/receivers", count * 48);
  const grid = buffer("Parity/frozen cell lists", (cells + 1 + capacity * 64) * 4);
  const output = buffer("Parity/linear D", count * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
  const read = buffer(
    "Parity/readback",
    output.size + capacity * 4,
    GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  );
  const donor = [
    buffer("Donor/spatial", capacity * 32),
    buffer("Donor/moments", capacity * 80 * 2),
    buffer("Donor/guiding", capacity * 288),
    buffer("Donor/radial", capacity * 256 * 2),
    buffer(
      "Donor/touched",
      capacity * 4,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    ),
    grid
  ];
  const io = /* wgsl */ `
struct Receiver { position: vec4f, normal: vec4f, camera: vec4f, }
@group(2) @binding(0) var<storage, read> receivers: array<Receiver>;
@group(2) @binding(1) var<storage, read_write> output: array<vec4f>;
`;
  const localCode = `${surfelGiPoolWgsl(pool.layout)}
@group(1) @binding(1) var<storage, read> surfel_grid: array<u32>;
${SURFEL_SAMPLING_WGSL}
${SURFEL_RADIAL_DEPTH_WGSL}
${SURFEL_GRID_MATH_WGSL}
fn surfel_radial_enabled() -> bool { return true; }
${surfelLookupWgsl(8)}
${io}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let r = receivers[id.x];
  output[id.x] = surfel_lookup(r.position.xyz, r.normal.xyz, r.camera.xyz,
    vec3f(0.001, 0.001, 2.001), 0u, u32(r.position.w), r.normal.w != 0.0,
    vec4f(1.2, 0.2, 0.25, 0.15));
}`;
  const donorCode = `${pinnedSurfelWgsl(capacity)}
${PINNED_SCREEN_LOOKUP_WGSL}
${io}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let r = receivers[id.x];
  if (r.normal.w != 0.0) {
    output[id.x] = pinned_screen_lookup(r.position.xyz, r.normal.xyz, r.camera.xyz,
      vec3f(0.001, 0.001, 2.001), u32(r.position.w));
  } else {
    output[id.x] = vec4f(lookupSurfelGI(r.position.xyz, r.normal.xyz, r.camera.xyz,
      vec3f(0.001, 0.001, 2.001), 0u, vec4f(1.2, 0.2, 0.25, 0.15)), 0.0);
  }
}`;
  const storage = (binding, writable = true) => ({
    binding,
    visibility: GPUShaderStage.COMPUTE,
    buffer: { type: writable ? "storage" : "read-only-storage" }
  });
  try {
    const empty = device.createBindGroupLayout({ entries: [] });
    const localLayout = device.createBindGroupLayout({
      entries: [storage(0), storage(1, false), storage(2)]
    });
    const donorLayout = device.createBindGroupLayout({
      entries: donor.map((_, i) => storage(i, i !== 0 && i !== 5))
    });
    const ioLayout = device.createBindGroupLayout({ entries: [storage(0, false), storage(1)] });
    const pipelines = [];
    for (const [code, layout] of [
      [localCode, localLayout],
      [donorCode, donorLayout]
    ]) {
      const module = device.createShaderModule({ code });
      const info = await module.getCompilationInfo();
      assert.deepEqual(
        info.messages.filter((m) => m.type === "error").map((m) => m.message),
        []
      );
      pipelines.push(
        await device.createComputePipelineAsync({
          layout: device.createPipelineLayout({
            bindGroupLayouts: [empty, layout, ioLayout]
          }),
          compute: { module, entryPoint: "main" }
        })
      );
    }
    const bind = (layout, resources) =>
      device.createBindGroup({
        layout,
        entries: resources.map((buffer, binding) => ({ binding, resource: { buffer } }))
      });
    const groups = [bind(localLayout, [pool.buffer, grid, pool.control]), bind(donorLayout, donor)];
    const ioGroup = bind(ioLayout, [input, output]);
    const emptyGroup = bind(empty, []);
    const receivers = new Float32Array(count * 12);
    const cases = [
      { name: "open-interior", depth: 0 },
      { name: "thin-wall-2cm", depth: 0.02 },
      { name: "corner", depth: 0.04, corner: true },
      { name: "stacked-planes", depth: 0.03, stacked: true },
      { name: "partial-radial-bins", depth: 0.04, partial: true },
      { name: "newborn-fade", depth: 0, age: 1 },
      { name: "tiny-positive-weight", depth: 0, tiny: true },
      { name: "ordered-list-over-64", depth: 0, crowded: true },
      { name: "bounce-point-radial", depth: 0.04, bounce: true },
      { name: "bounce-tiny-weight", depth: 0, tiny: true, bounce: true }
    ];
    const results = [];
    for (const fixture of cases) {
      const used = fixture.crowded ? 96 : fixture.tiny ? 1 : 4;
      const spatial = new Float32Array(capacity * 8);
      const moments = new Float32Array(capacity * 40);
      const radial = new Float32Array(capacity * 128);
      const local = new Uint32Array(pool.layout.words),
        floats = new Float32Array(local.buffer);
      for (let s = 0; s < used; s++) {
        const p = fixture.tiny ? [0, 0, 0] : [(s % 2) * 0.1 - 0.05, Math.floor((s % 4) / 2) * 0.1 - 0.05, 0];
        if (fixture.stacked && s >= 2) p[2] = 0.04;
        const n = fixture.corner && s >= 2 ? [1, 0, 0] : [0, 0, 1];
        spatial.set([...p, 0, ...n, 0], s * 8);
        floats.set([...p, 0, ...n, 0], pool.layout.spatial + s * 8);
        const m = [s >= 64 ? 100 : 1 + s * 0.25, 0.2 + s * 0.05, 0.5, 32];
        moments.set(m, s * 20);
        floats.set(m, pool.layout.moments[0] + s * 12);
        for (let i = 0; i < 16; i++) {
          if (fixture.partial && i % 3 !== 0) continue;
          const d = fixture.depth;
          const powers = [d, d * d, d ** 3, d ** 4];
          radial.set(powers, s * 64 + i * 4);
          floats.set(powers, pool.layout.radial[0] + s * 64 + i * 4);
        }
      }
      // Give each queried cell the same explicitly ordered list. Grid
      // membership itself is independently covered by the pool/grid oracle.
      const gridWords = new Uint32Array(cells + 1 + used * 64);
      const queried = new Set();
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
          const p = fixture.tiny
            ? [0.05, 0.05, 0.02]
            : [((x + 0.5) / width) * 0.4 - 0.2, ((y + 0.5) / height) * 0.4 - 0.2, 0.02];
          const i = y * width + x;
          const normal = fixture.tiny ? [1, 0, 1e-7] : [0, 0, 1];
          receivers.set([...p, fixture.age ?? 80, ...normal, fixture.bounce ? 0 : 1, 0, 0, 2, 0], i * 12);
          const coord = p.map((v, a) => Math.floor((v - [0.001, 0.001, 2.001][a]) / 0.2));
          const cf = Math.log2(Math.max(...coord.map((v) => Math.abs(v + 0.5))) / 16);
          const c = Math.max(0, Math.min(7, Math.ceil(Math.max(0, cf))));
          const q = coord.map((v) => Math.max(0, Math.min(31, (v >> c) + 16)));
          queried.add(q[0] + q[1] * 32 + q[2] * 1024 + c * 32768);
        }
      let cursor = 0;
      for (let c = 0; c < cells; c++) {
        gridWords[c] = cursor;
        if (queried.has(c)) {
          for (let s = 0; s < used; s++) gridWords[cells + 1 + cursor++] = s;
        }
      }
      gridWords[cells] = cursor;
      device.queue.writeBuffer(grid, 0, gridWords);
      device.queue.writeBuffer(input, 0, receivers);
      device.queue.writeBuffer(pool.buffer, 0, local);
      device.queue.writeBuffer(pool.control, 0, new Uint32Array(128));
      for (const [b, data] of [
        [donor[0], spatial],
        [donor[1], moments],
        [donor[3], radial]
      ])
        device.queue.writeBuffer(b, 0, data);
      const outputs = [],
        touches = [];
      for (let version = 0; version < 2; version++) {
        device.queue.writeBuffer(donor[4], 0, new Uint32Array(capacity));
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipelines[version]);
        pass.setBindGroup(0, emptyGroup);
        pass.setBindGroup(1, groups[version]);
        pass.setBindGroup(2, ioGroup);
        pass.dispatchWorkgroups(count / 64);
        pass.end();
        encoder.copyBufferToBuffer(output, 0, read, 0, output.size);
        encoder.copyBufferToBuffer(
          version === 0 ? pool.buffer : donor[4],
          version === 0 ? pool.layout.touched * 4 : 0,
          read,
          output.size,
          capacity * 4
        );
        device.queue.submit([encoder.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const mapped = read.getMappedRange();
        outputs.push(new Float32Array(mapped.slice(0, output.size)));
        touches.push(new Uint32Array(mapped.slice(output.size)));
        read.unmap();
      }
      let maxError = 0,
        squared = 0,
        energy = 0;
      for (let i = 0; i < count; i++)
        for (let c = 0; c < 3; c++) {
          const expected = outputs[1][i * 4 + c],
            actual = outputs[0][i * 4 + c];
          const error = Math.abs(actual - expected);
          assert.ok(
            Number.isFinite(actual) && error <= 3e-5 + Math.abs(expected) * 1e-4,
            `${fixture.name}/${i}/${c}: ${actual} != pinned ${expected}`
          );
          maxError = Math.max(maxError, error);
          squared += error * error;
          energy += expected;
        }
      assert.deepEqual(touches[0], touches[1], `${fixture.name}: importance/touched`);
      if (fixture.tiny && !fixture.bounce)
        assert.ok(energy > 0, "tiny screen weights are attenuated, not discarded");
      if (fixture.tiny && fixture.bounce) assert.equal(energy, 0, "tiny bounce weights are discarded");
      results.push({
        name: fixture.name,
        receivers: count,
        maxError,
        rmse: Math.sqrt(squared / (count * 3)),
        mean: energy / (count * 3)
      });
    }
    assert.ok(results[1].mean < results[0].mean * 0.1, "learned 2cm wall rejects cross-wall irradiance");
    return {
      reference: "33 pinned upstream WGSL blocks; screen TSL translated literally",
      width,
      height,
      results
    };
  } finally {
    pool.destroy();
    for (const b of buffers) b.destroy();
  }
}
