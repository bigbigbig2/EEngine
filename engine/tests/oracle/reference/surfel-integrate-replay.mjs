import assert from "node:assert/strict";
import { surfelIntegrateWgsl } from "../../../.test-dist/shaders/surfel_integrate.js";

const distribution = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    n: sorted.length
  };
};

// Cold, test-only shader instrumentation. Every trial restores the same GPU
// state. Replayed hits are checked against the exact frozen ray inputs. This
// measures whole-dispatch ablations, NOT additive function-local timestamps.
export async function replaySurfelIntegrate(device, world) {
  assert.ok(device.features.has("timestamp-query"));
  const owner = world.surfelGi,
    state = [...owner.views.values()][0],
    integrator = state.integrator;
  const layout = state.pool.layout,
    previous = state.parity,
    next = 1 - previous;
  const buffers = [],
    owned = [];
  const make = (label, size, usage) => {
    const b = device.createBuffer({ label, size, usage });
    buffers.push(b);
    return b;
  };
  const read = make("Replay/cold counters", 512, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
  let encoder = device.createCommandEncoder();
  encoder.copyBufferToBuffer(state.pool.control, 0, read, 0, 512);
  device.queue.submit([encoder.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const active = new Uint32Array(read.getMappedRange())[1];
  read.unmap();
  assert.ok(active > 0);
  const maxQueries = 89,
    queryWords = active * maxQueries * 24,
    materialBase = queryWords;
  const tape = make(
    "Replay/frozen query and albedo tape",
    (queryWords + active * 32 * 4) * 4,
    GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
  );
  const snapshot = make(
    "Replay/immutable initial pool",
    state.pool.buffer.size,
    GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
  );
  const frame = make(
    "Replay/frozen integration frame",
    112,
    GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
  );
  const result = make(
    "Replay/production output",
    state.pool.buffer.size,
    GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
  );
  const querySet = device.createQuerySet({ type: "timestamp", count: 2 });
  owned.push(querySet);
  const resolved = make(
    "Replay/timestamp resolve",
    256,
    GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
  );
  const times = make("Replay/timestamp read", 16, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
  const comparison = make(
    "Replay/semantic comparison",
    16,
    GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
  );
  try {
    encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(state.pool.buffer, 0, snapshot, 0, snapshot.size);
    device.queue.submit([encoder.finish()]);
    // Existing frame buffer lacks COPY_SRC. This frozen fixture deliberately
    // uses donor defaults at the next serial, with the current View/Scene Sun.
    // It measures the actual shader, not the timing of the preceding frame.
    const params = new ArrayBuffer(112),
      f = new Float32Array(params),
      u = new Uint32Array(params);
    const view = [...owner.views.keys()][0],
      camera = view.camera.camera.position;
    f.set([camera.x, camera.y, camera.z, 0.9], 0);
    f.set(
      [
        Math.floor(camera.x / 0.2) * 0.2 + 0.001,
        Math.floor(camera.y / 0.2) * 0.2 + 0.001,
        Math.floor(camera.z / 0.2) * 0.2 + 0.001,
        1
      ],
      4
    );
    const sun = view.environment.scene.physical_environment;
    f.set(sun.sunDirectionWorld, 8);
    f.set([...sun.sunIrradiance, 1], 12);
    f.set([1.2, 0.2, 0.25, 0.15], 16);
    f.set([1, 1, 1, 4], 20);
    u.set([previous, next, (state.frame + 1) >>> 0, 4], 24);
    device.queue.writeBuffer(frame, 0, params);
    const source = surfelIntegrateWgsl(
      layout,
      owner.query.plan,
      state.grid.cascades,
      owner.materials.source,
      owner.materials.virtualTextures,
      world.physical !== null,
      true
    );
    const tapeDeclarations = /* wgsl */ `
@group(1) @binding(4) var<storage, read_write> replay_tape: array<u32>;
var<private> replay_cursor: u32;
var<private> replay_errors: u32;
fn replay_store_hit(at: u32, hit: WorldRayResult) {
  replay_tape[at] = bitcast<u32>(hit.distance);
  replay_tape[at + 1u] = bitcast<u32>(hit.bary_u);
  replay_tape[at + 2u] = bitcast<u32>(hit.bary_v);
  replay_tape[at + 3u] = hit.status;
  for (var i = 0u; i < 4u; i++) {
    replay_tape[at + 4u + i] = hit.instance_primitive_generation_front[i];
    replay_tape[at + 8u + i] = hit.descriptor_page_material_flags[i];
  }
  replay_tape[at + 12u] = world_ray_nodes_visited;
  replay_tape[at + 13u] = world_ray_triangles_tested;
}
fn replay_load_hit(at: u32) -> WorldRayResult {
  var hit: WorldRayResult;
  hit.distance = bitcast<f32>(replay_tape[at]);
  hit.bary_u = bitcast<f32>(replay_tape[at + 1u]);
  hit.bary_v = bitcast<f32>(replay_tape[at + 2u]); hit.status = replay_tape[at + 3u];
  for (var i = 0u; i < 4u; i++) {
    hit.instance_primitive_generation_front[i] = replay_tape[at + 4u + i];
    hit.descriptor_page_material_flags[i] = replay_tape[at + 8u + i];
  }
  world_ray_nodes_visited = replay_tape[at + 12u]; world_ray_triangles_tested = replay_tape[at + 13u];
  return hit;
}
`;
    const wrappers = (mode) => /* wgsl */ `
fn worldRayClosest(ray: WorldRay, lane: u32, shadow: bool) -> WorldRayResult {
  let at = (lane * ${maxQueries}u + replay_cursor) * 24u; replay_cursor++;
  if (replay_cursor > ${maxQueries}u) { replay_errors++; var invalid: WorldRayResult; invalid.status = 5u; return invalid; }
  ${
    mode === "capture"
      ? `
  let hit = replay_actual_query(ray, lane, shadow); replay_store_hit(at, hit);
  for (var i = 0u; i < 3u; i++) {
    replay_tape[at + 16u + i] = bitcast<u32>(ray.origin[i]);
    replay_tape[at + 20u + i] = bitcast<u32>(ray.direction[i]);
  }
  replay_tape[at + 19u] = u32(shadow); return hit;
  `
      : `
  for (var i = 0u; i < 3u; i++) {
    replay_errors += u32(abs(ray.origin[i] - bitcast<f32>(replay_tape[at + 16u + i])) > 1e-6);
    replay_errors += u32(abs(ray.direction[i] - bitcast<f32>(replay_tape[at + 20u + i])) > 1e-6);
  }
  replay_errors += u32(u32(shadow) != replay_tape[at + 19u]);
  ${mode === "shadow-replay" ? "if (!shadow) { return replay_actual_query(ray, lane, shadow); }" : ""}
  ${mode === "gi-replay" ? "if (shadow) { return replay_actual_query(ray, lane, shadow); }" : ""}
  return replay_load_hit(at);
  `
  }
}
`;
    const storage = (binding) => ({
      binding,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: "storage" }
    });
    const cacheLayout = device.createBindGroupLayout({
      entries: [
        storage(0),
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: "read-only-storage" } },
        storage(2),
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
        storage(4)
      ]
    });
    const layouts = [
      integrator.pipeline.getBindGroupLayout(0),
      cacheLayout,
      integrator.pipeline.getBindGroupLayout(2),
      integrator.pipeline.getBindGroupLayout(3)
    ];
    const cacheGroup = device.createBindGroup({
      layout: cacheLayout,
      entries: [state.pool.buffer, state.grid.buffer, state.pool.control, frame, tape].map(
        (buffer, binding) => ({ binding, resource: { buffer } })
      )
    });
    const variants = [];
    for (const mode of [
      "capture",
      "baseline",
      "storage-stack",
      "function-guiding",
      "shadow-replay",
      "gi-replay",
      "all-replay",
      "all-replay-material"
    ]) {
      let code = source;
      if (mode === "storage-stack") {
        code = code.replace(
          `if (world_ray_depth < 16u) {
    world_ray_hot_stack[world_ray_depth * 32u + world_ray_lane % 32u] = value;
  } else { world_ray_stack[at] = value; }`,
          "world_ray_stack[at] = value;"
        );
        code = code.replace(
          `if (world_ray_depth < 16u) {
    return world_ray_hot_stack[world_ray_depth * 32u + world_ray_lane % 32u];
  }`,
          ""
        );
      } else if (mode === "function-guiding") {
        code = code
          .replaceAll("ptr<workgroup, SurfelGuiding>", "ptr<function, SurfelGuiding>")
          .replace(
            "let guiding = &surfel_guiding_workgroup[lane];",
            "var local_guiding: SurfelGuiding;\n  let guiding = &local_guiding;"
          );
      } else if (mode !== "baseline") {
        code = code.replace("fn worldRayClosest(", "fn replay_actual_query(");
        code += tapeDeclarations + wrappers(mode);
        const evaluation = "world_ray_material(route, point)";
        if (mode === "capture") {
          code = code.replace(
            `var albedo = clamp(${evaluation}, vec3f(0.0), vec3f(1.0));`,
            `
      let captured_albedo = ${evaluation};
      for (var c = 0u; c < 3u; c++) { replay_tape[${materialBase}u + (id.x * 32u + sample) * 4u + c] = bitcast<u32>(captured_albedo[c]); }
      var albedo = clamp(captured_albedo, vec3f(0.0), vec3f(1.0));`
          );
        } else if (mode === "all-replay-material") {
          code = code.replace(
            evaluation,
            `vec3f(bitcast<f32>(replay_tape[${materialBase}u + (id.x * 32u + sample) * 4u]),
            bitcast<f32>(replay_tape[${materialBase}u + (id.x * 32u + sample) * 4u + 1u]),
            bitcast<f32>(replay_tape[${materialBase}u + (id.x * 32u + sample) * 4u + 2u]))`
          );
        }
        code = code.replace(
          "  if (complete) {",
          "  if (replay_errors != 0u) { atomicAdd(&surfel_control[31], replay_errors); }\n  if (complete) {"
        );
      }
      if (mode !== "baseline") assert.notEqual(code, source, `${mode}: instrumentation applied`);
      const module = device.createShaderModule({ label: `Replay/${mode}`, code });
      const pipeline = await device.createComputePipelineAsync({
        label: `Replay/${mode}`,
        layout: device.createPipelineLayout({ bindGroupLayouts: layouts }),
        compute: { module, entryPoint: "surfel_integrate" }
      });
      variants.push({ mode, pipeline });
    }
    const compareModule = device.createShaderModule({
      code: `
@group(0) @binding(0) var<storage, read> actual: array<u32>;
@group(0) @binding(1) var<storage, read> expected: array<u32>;
@group(0) @binding(2) var<storage, read_write> errors: array<atomic<u32>>;
fn check(at: u32) {
  let a = bitcast<f32>(actual[at]); let b = bitcast<f32>(expected[at]);
  if (!(abs(a - b) <= 2e-5 + abs(b) * 2e-4)) {
    atomicAdd(&errors[0], 1u);
    let first = atomicCompareExchangeWeak(&errors[2], 0u, at);
    if (first.exchanged) { atomicStore(&errors[3], bitcast<u32>(a)); }
  }
}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= ${active}u) { return; }
  let slot = actual[${layout.active[next]}u + id.x];
  for (var i = 0u; i < 12u; i++) { check(${layout.moments[next]}u + slot * 12u + i); }
  for (var i = 0u; i < 72u; i++) { check(${layout.guiding}u + slot * 72u + i); }
  for (var i = 0u; i < 64u; i++) { check(${layout.radial[next]}u + slot * 64u + i); }
  if (actual[${layout.touched}u + slot] != expected[${layout.touched}u + slot]) { atomicAdd(&errors[1], 1u); }
}`
    });
    const compare = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: compareModule, entryPoint: "main" }
    });
    const compareGroup = device.createBindGroup({
      layout: compare.getBindGroupLayout(0),
      entries: [state.pool.buffer, result, comparison].map((buffer, binding) => ({
        binding,
        resource: { buffer }
      }))
    });
    const timings = new Map(variants.map((v) => [v.mode, []]));
    const trial = async (variant, capture = false, timed = false) => {
      const e = device.createCommandEncoder();
      e.copyBufferToBuffer(snapshot, 0, state.pool.buffer, 0, snapshot.size);
      e.copyBufferToBuffer(
        snapshot,
        layout.active[previous] * 4,
        state.pool.buffer,
        layout.active[next] * 4,
        active * 4
      );
      e.clearBuffer(state.pool.control, 80, 432);
      const pass = e.beginComputePass(
        timed ? { timestampWrites: { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } } : {}
      );
      pass.setPipeline(variant.pipeline);
      pass.setBindGroup(0, integrator.groups[0]);
      pass.setBindGroup(1, cacheGroup);
      pass.setBindGroup(2, integrator.groups[2]);
      pass.setBindGroup(3, integrator.groups[3]);
      pass.dispatchWorkgroups(Math.ceil(active / 32));
      pass.end();
      if (capture) e.copyBufferToBuffer(state.pool.buffer, 0, result, 0, result.size);
      else {
        e.clearBuffer(comparison);
        const p = e.beginComputePass();
        p.setPipeline(compare);
        p.setBindGroup(0, compareGroup);
        p.dispatchWorkgroups(Math.ceil(active / 64));
        p.end();
        e.copyBufferToBuffer(comparison, 0, read, 0, 16);
        e.copyBufferToBuffer(state.pool.control, 124, read, 16, 4);
      }
      if (timed) {
        e.resolveQuerySet(querySet, 0, 2, resolved, 0);
        e.copyBufferToBuffer(resolved, 0, times, 0, 16);
      }
      device.queue.submit([e.finish()]);
      if (!capture) {
        await read.mapAsync(GPUMapMode.READ);
        const errors = new Uint32Array(read.getMappedRange());
        assert.equal(
          errors[0],
          0,
          `${variant.mode}: full output state matches captured queries, word${errors[2]} actualBits${errors[3]}`
        );
        assert.equal(errors[1], 0, `${variant.mode}: importance matches`);
        assert.equal(errors[4], 0, `${variant.mode}: frozen rays match captured input`);
        read.unmap();
      }
      if (timed) {
        await times.mapAsync(GPUMapMode.READ);
        const t = new BigUint64Array(times.getMappedRange());
        timings.get(variant.mode).push(Number(t[1] - t[0]) / 1e6);
        times.unmap();
      }
    };
    await trial(variants[0], true);
    const diagnostic = device.createCommandEncoder();
    diagnostic.copyBufferToBuffer(state.pool.control, 0, read, 0, 512);
    device.queue.submit([diagnostic.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const counters = [...new Uint32Array(read.getMappedRange())];
    read.unmap();
    assert.equal(counters[8], 0, "captured grid/query publication is valid");
    assert.equal(counters[25], 0, "capture must not benchmark rejected cohorts");
    assert.equal(counters[31], 0, "capture fits complete query tape");
    assert.ok(counters[20] > 0, "capture includes actual GI queries");
    for (let round = 0; round < 18; round++)
      for (let offset = 0; offset < variants.length - 1; offset++) {
        const variant = variants[1 + ((offset + round) % (variants.length - 1))];
        await trial(variant, false, round >= 2);
      }
    return {
      active,
      tapeBytes: tape.size,
      capturedQueries: {
        gi: counters[20],
        probe: counters[21],
        sun: counters[22],
        hits: counters[23],
        nodes: counters[24],
        failedCohorts: counters[25]
      },
      modes: Object.fromEntries(
        [...timings].filter(([, v]) => v.length).map(([name, values]) => [name, distribution(values)])
      ),
      scope:
        "identical frozen pool/grid/rays/hits at next serial with donor defaults/current Sun; whole-dispatch ablations, not additive pure-function costs or thermal qualification"
    };
  } finally {
    await device.queue.onSubmittedWorkDone();
    const restore = device.createCommandEncoder();
    restore.copyBufferToBuffer(snapshot, 0, state.pool.buffer, 0, snapshot.size);
    device.queue.submit([restore.finish()]);
    await device.queue.onSubmittedWorkDone();
    for (const b of buffers) b.destroy();
    for (const o of owned) o.destroy();
  }
}
