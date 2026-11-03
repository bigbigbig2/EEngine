import assert from "node:assert/strict";
import { surfelVisibilityWgsl } from "../../../.test-dist/shaders/surfel_visibility.js";
import { decodeFloat16 } from "../../../.test-dist/core/Float16.js";
import { pinnedSurfelWgsl, PINNED_SCREEN_LOOKUP_WGSL } from "./surfel-pinned-facade.mjs";

// Freeze the real production pool/grid/Visibility frame. Reconstruct the same
// receivers but resolve them with the donor reference, in linear D before
// Surface albedo, exposure or tone mapping can hide an error.
export async function compareProductionResolve(device, state) {
  const screen = state.screen,
    k = state.pool.layout.capacity,
    owned = [];
  const make = (label, size, usage) => {
    const b = device.createBuffer({ label, size, usage });
    owned.push(b);
    return b;
  };
  const mapped = make(
    "Parity/captured production pool",
    state.pool.buffer.size,
    GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  );
  const donor = [32, 160, 288, 512, 4].map((stride, i) =>
    make(`Parity/captured role ${i}`, k * stride, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)
  );
  const reference = device.createTexture({
    label: "Parity/pinned linear image",
    size: [screen.width, screen.height],
    format: "rgba16float",
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC
  });
  const row = Math.ceil((screen.width * 8) / 256) * 256,
    imageBytes = row * screen.height;
  const read = make(
    "Parity/actual-reference images",
    imageBytes * 2,
    GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
  );
  try {
    let encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(state.pool.buffer, 0, mapped, 0, mapped.size);
    device.queue.submit([encoder.finish()]);
    await mapped.mapAsync(GPUMapMode.READ);
    const snapshot = mapped.getMappedRange().slice(0);
    mapped.unmap();
    const u = new Uint32Array(snapshot),
      f = new Float32Array(snapshot),
      layout = state.pool.layout;
    const spatial = new Float32Array(k * 8),
      moments = new Float32Array(k * 40),
      radial = new Float32Array(k * 128);
    for (let s = 0; s < k; s++) {
      spatial.set(f.subarray(layout.spatial + s * 8, layout.spatial + s * 8 + 8), s * 8);
      spatial[s * 8 + 3] = u[layout.spatial + s * 8 + 3];
      moments.set(
        f.subarray(layout.moments[state.parity] + s * 12, layout.moments[state.parity] + s * 12 + 12),
        s * 20
      );
      radial.set(
        f.subarray(layout.radial[state.parity] + s * 64, layout.radial[state.parity] + s * 64 + 64),
        s * 64
      );
    }
    device.queue.writeBuffer(donor[0], 0, spatial);
    device.queue.writeBuffer(donor[1], 0, moments);
    device.queue.writeBuffer(donor[3], 0, radial);
    const code = `${surfelVisibilityWgsl(true)}
${pinnedSurfelWgsl(k)}
${PINNED_SCREEN_LOOKUP_WGSL}
@group(2) @binding(0) var output: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= settings.dimensions.xy)) { return; }
  let receiver = surfel_receiver(id.xy);
  var value = vec3f(0.0);
  if (receiver.valid) {
    let origin = floor(settings.camera_position_exposure.xyz / 0.2) * 0.2 + 0.001;
    value = pinned_screen_lookup(receiver.position, receiver.normal, settings.camera_position_exposure.xyz,
      origin, settings.frame).xyz;
  }
  textureStore(output, vec2i(id.xy), vec4f(value, 1.0));
}`;
    const layout1 = device.createBindGroupLayout({
      entries: [0, 1, 2, 3, 4, 5].map((binding) => ({
        binding,
        visibility: GPUShaderStage.COMPUTE,
        buffer: { type: binding === 0 || binding === 5 ? "read-only-storage" : "storage" }
      }))
    });
    const layout2 = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: "write-only", format: "rgba16float" }
        }
      ]
    });
    const module = device.createShaderModule({ code });
    const info = await module.getCompilationInfo();
    assert.deepEqual(
      info.messages.filter((m) => m.type === "error").map((m) => m.message),
      []
    );
    const pipeline = await device.createComputePipelineAsync({
      layout: device.createPipelineLayout({
        bindGroupLayouts: [screen.geometryLayout, layout1, layout2]
      }),
      compute: { module, entryPoint: "main" }
    });
    const group1 = device.createBindGroup({
      layout: layout1,
      entries: [...donor, state.grid.buffer].map((buffer, binding) => ({
        binding,
        resource: { buffer }
      }))
    });
    encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, screen.oracleGeometry);
    pass.setBindGroup(1, group1);
    pass.setBindGroup(
      2,
      device.createBindGroup({ layout: layout2, entries: [{ binding: 0, resource: reference.createView() }] })
    );
    pass.dispatchWorkgroups(Math.ceil(screen.width / 8), Math.ceil(screen.height / 8));
    pass.end();
    encoder.copyTextureToBuffer({ texture: screen.diffuse }, { buffer: read, bytesPerRow: row }, [
      screen.width,
      screen.height
    ]);
    encoder.copyTextureToBuffer(
      { texture: reference },
      { buffer: read, offset: imageBytes, bytesPerRow: row },
      [screen.width, screen.height]
    );
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const image = new Uint16Array(read.getMappedRange());
    let maximum = 0,
      squared = 0,
      lit = 0;
    for (let y = 0; y < screen.height; y++)
      for (let x = 0; x < screen.width; x++)
        for (let c = 0; c < 3; c++) {
          const at = (y * row) / 2 + x * 4 + c;
          const actual = decodeFloat16(image[at]),
            expected = decodeFloat16(image[imageBytes / 2 + at]);
          const error = Math.abs(actual - expected);
          maximum = Math.max(maximum, error);
          squared += error * error;
          if (expected > 1e-5) lit++;
          // One binary16 rounding step, not a relaxed estimator tolerance.
          assert.ok(
            Number.isFinite(actual) && error <= 1e-5 + Math.abs(expected) / 1024,
            `production linear image/${x}/${y}/${c}: ${actual} != pinned ${expected}`
          );
        }
    assert.ok(lit > 0);
    read.unmap();
    return {
      width: screen.width,
      height: screen.height,
      maximum,
      rmse: Math.sqrt(squared / (screen.width * screen.height * 3)),
      litChannels: lit,
      scope:
        "same captured production cache/grid/Visibility; resolve parity, not independent full donor simulation"
    };
  } finally {
    reference.destroy();
    for (const b of owned) b.destroy();
  }
}
