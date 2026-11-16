import { GPU_INSTANCE_RECORD_WGSL } from "../../.test-dist/gpu/GpuInstanceAbi.js";
import { worldInstanceReaderWgsl, worldInstanceLayout } from "../../.test-dist/gpu/WorldInstanceAbi.js";
import {
  viewInstanceLayout,
  VIEW_INSTANCE_VALUE_WGSL,
  viewInstanceBindingsWgsl
} from "../../.test-dist/gpu/ViewInstanceAbi.js";
import { WORLD_INSTANCE_DERIVE_WGSL } from "../../.test-dist/shaders/world_instance_derive.js";
import { VIEW_INSTANCE_PROJECTION_WGSL } from "../../.test-dist/shaders/view_instance_projection.js";
import { nativeExecutionClassifyWgsl } from "../../.test-dist/shaders/native_execution_bins.js";
import { viewGeometrySelectionWgsl } from "../../.test-dist/shaders/view_geometry_selection.js";
import { viewGeometryPacketWgsl } from "../../.test-dist/shaders/view_geometry_packet.js";
import { geometryQueryTransformsWgsl } from "../../.test-dist/shaders/geometry_query_instances.js";
import { XE_GTAO_TEMPORAL_WGSL } from "../../.test-dist/shaders/xegtao_temporal.js";
import { SHADOW_MESHLET_BOUNDS_WGSL } from "../../.test-dist/shaders/shadow_meshlet_bounds.js";
import { opaqueDirectionalLightWgsl } from "../../.test-dist/shaders/opaque_directional_light.js";
import { WORLD_INSTANCE_SNAPSHOT_WGSL } from "../../.test-dist/shaders/world_instance_snapshot.js";
import { WORLD_INSTANCE_UPLOAD_WGSL } from "../../.test-dist/shaders/world_instance_upload.js";
import { vsmExecutionTilesWgsl } from "../../.test-dist/shaders/vsm_execution_tiles.js";
import { surfelVisibilityWgsl } from "../../.test-dist/shaders/surfel_visibility.js";
import { verifyWorldInstancePublication } from "./world-instance-publication-fixture.mjs";

export async function runWorldViewInstanceGpuOracle(device) {
  const failures = [];
  const sources = [
    ["derive", WORLD_INSTANCE_DERIVE_WGSL],
    ["projection", VIEW_INSTANCE_PROJECTION_WGSL],
    ["bins", nativeExecutionClassifyWgsl(true)],
    ["selection", viewGeometrySelectionWgsl(4)],
    ["shadow selection", viewGeometrySelectionWgsl(4, true)],
    ["packet", viewGeometryPacketWgsl(4, false)],
    ["query", geometryQueryTransformsWgsl()],
    ["ao", XE_GTAO_TEMPORAL_WGSL],
    ["shadow-bounds", SHADOW_MESHLET_BOUNDS_WGSL],
    ["directional", opaqueDirectionalLightWgsl("pcf", false)],
    ["upload", WORLD_INSTANCE_UPLOAD_WGSL],
    ["snapshot", WORLD_INSTANCE_SNAPSHOT_WGSL],
    ["vsm-tiles", vsmExecutionTilesWgsl()],
    ["gi-receiver", surfelVisibilityWgsl()]
  ];
  for (const [name, code] of sources) {
    const info = await device.createShaderModule({ label: name, code }).getCompilationInfo();
    for (const message of info.messages)
      if (message.type === "error") failures.push({ name, message: message.message, line: message.lineNum });
  }
  if (failures.length) throw Error(JSON.stringify(failures));
  const n = 65;
  const wl = worldInstanceLayout(n),
    vl = viewInstanceLayout(n);
  const owned = [];
  const buffer = (label, bytes, usage, data) => {
    const b = device.createBuffer({ label, size: bytes, usage, mappedAtCreation: !!data });
    owned.push(b);
    if (data) {
      new Uint8Array(b.getMappedRange()).set(new Uint8Array(data.buffer ?? data));
      b.unmap();
    }
    return b;
  };
  const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
  try {
    const worldBytes = new Uint32Array(wl.bytes / 4);
    const f = new Float32Array(worldBytes.buffer);
    worldBytes.set([n, wl.boundsOffset / 4]);
    for (let i = 0; i < n; i++) {
      const at = 64 + i * 64;
      worldBytes[at + 2] = 1;
      worldBytes[at + 4] = 7;
      worldBytes[at + 7] = 1;
      worldBytes[at + 12] = 0xdeadbeef;
      worldBytes[at + 13] = 1;
      worldBytes[at + 15] = 1;
      const sx = i === 1 ? -2 : i === 2 ? 0 : 1,
        shear = i === 3 ? 0.4 : 0;
      f.set([sx, 0, 0, 0, shear, 1.5, 0, 0, 0, 0.2, 0.75, 0], at + 16);
      f.set([1, 0, 0, 0, 0.3, 2, 0, 0, 0, 0.1, 0.5, 0], at + 28);
      const bounds = wl.boundsOffset / 4 + i * 8;
      f.set([-0.5, -0.5, -0.5, 0, 0.5, 0.5, 0.5, 0], bounds);
    }
    const world = buffer("facts", wl.bytes, storage, worldBytes);
    const viewWords = new Uint32Array(vl.bytes / 4);
    viewWords.set([n, vl.clip / 4, vl.stamp / 4, 0, 3]);
    const view = buffer("view", vl.bytes, storage, viewWords);
    const cameraData = new Float32Array(156);
    cameraData.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 96);
    const camera = buffer("camera", 624, GPUBufferUsage.UNIFORM, cameraData);
    const settings = buffer("settings", 16, GPUBufferUsage.UNIFORM, new Uint32Array([n, 3, 0, 0]));
    const slots = buffer(
      "slots",
      n * 4,
      storage,
      Uint32Array.from({ length: n }, (_, i) => i)
    );
    const dirty = buffer(
      "dirty",
      (n + 1) * 4,
      storage,
      Uint32Array.from([n, ...Array.from({ length: n }, (_, i) => i)])
    );
    const derive = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module: device.createShaderModule({ code: WORLD_INSTANCE_DERIVE_WGSL }), entryPoint: "main" }
    });
    const admission = await device.createComputePipelineAsync({
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: VIEW_INSTANCE_PROJECTION_WGSL }),
        entryPoint: "main"
      }
    });
    const queryBytes = 256 + 128 * n;
    const snapshot = buffer("snapshot", queryBytes, storage, Uint32Array.of(n));
    const gather = await device.createComputePipelineAsync({
      layout: "auto",
      compute: {
        module: device.createShaderModule({ code: WORLD_INSTANCE_SNAPSHOT_WGSL }),
        entryPoint: "main"
      }
    });
    const read = buffer(
      "read",
      wl.bytes + vl.bytes + queryBytes,
      GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
    );
    const e = device.createCommandEncoder();
    let pass = e.beginComputePass();
    pass.setPipeline(derive);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: derive.getBindGroupLayout(0),
        entries: [world, dirty].map((buffer, binding) => ({ binding, resource: { buffer } }))
      })
    );
    pass.dispatchWorkgroups(2);
    pass.end();
    pass = e.beginComputePass();
    pass.setPipeline(admission);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: admission.getBindGroupLayout(0),
        entries: [camera, settings, world, slots, view].map((buffer, binding) => ({
          binding,
          resource: { buffer }
        }))
      })
    );
    pass.dispatchWorkgroups(2);
    pass.end();
    pass = e.beginComputePass();
    pass.setPipeline(gather);
    pass.setBindGroup(
      0,
      device.createBindGroup({
        layout: gather.getBindGroupLayout(0),
        entries: [world, slots, snapshot].map((buffer, binding) => ({ binding, resource: { buffer } }))
      })
    );
    pass.dispatchWorkgroups(2);
    pass.end();
    e.copyBufferToBuffer(world, 0, read, 0, wl.bytes);
    e.copyBufferToBuffer(view, 0, read, wl.bytes, vl.bytes);
    e.copyBufferToBuffer(snapshot, 0, read, wl.bytes + vl.bytes, queryBytes);
    device.queue.submit([e.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const words = new Uint32Array(read.getMappedRange());
    const floats = new Float32Array(words.buffer);
    for (let i = 0; i < n; i++) {
      const at = 64 + i * 64;
      const sx = i === 1 ? -2 : i === 2 ? 0 : 1;
      if (
        words[at + 4] !== 7 ||
        words[at + 12] !== 0xdeadbeef ||
        Math.abs(floats[at + 40] - 1.125) > 1e-6 ||
        Math.abs(floats[at + 43] - sx * 1.125) > 1e-6
      )
        throw Error("World ABI/cofactor mismatch");
      if (Math.abs(floats[at + 55] - 1) > 1e-6) throw Error("Motion cofactor mismatch");
      const query = (wl.bytes + vl.bytes) / 4 + 64 + i * 32;
      const bounds = wl.boundsOffset / 4 + i * 8;
      const expected = [
        words[at],
        words[at + 1],
        words[at + 2],
        7,
        words[at + 5],
        words[at + 6],
        1,
        0,
        ...words.subarray(at + 16, at + 28),
        ...words.subarray(bounds, bounds + 8),
        ...words.subarray(at + 12, at + 16)
      ];
      if (expected.some((value, word) => value !== words[query + word]))
        throw Error("Query source fields mismatch");
      if (words[wl.bytes / 4 + vl.stamp / 4 + i] !== 3) throw Error("View epoch mismatch");
    }
    read.unmap();
    const shiftedCamera = cameraData.slice();
    shiftedCamera[108] = 2;
    const otherCamera = buffer("second camera", 624, GPUBufferUsage.UNIFORM, shiftedCamera);
    const otherView = buffer("sparse second view", vl.bytes, storage, viewWords);
    const sparseSettings = buffer("sparse settings", 16, GPUBufferUsage.UNIFORM, Uint32Array.of(2, 3, 0, 0));
    const sparseSlots = buffer("sparse high slots", 8, storage, Uint32Array.of(64, 1));
    const replay = device.createCommandEncoder();
    const project = replay.beginComputePass();
    project.setPipeline(admission);
    project.setBindGroup(
      0,
      device.createBindGroup({
        layout: admission.getBindGroupLayout(0),
        entries: [otherCamera, sparseSettings, world, sparseSlots, otherView].map((buffer, binding) => ({
          binding,
          resource: { buffer }
        }))
      })
    );
    project.dispatchWorkgroups(1);
    project.end();
    replay.copyBufferToBuffer(view, 0, read, 0, vl.bytes);
    replay.copyBufferToBuffer(otherView, 0, read, vl.bytes, vl.bytes);
    device.queue.submit([replay.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const cameras = new Uint32Array(read.getMappedRange());
    const clips = new Float32Array(cameras.buffer);
    const second = vl.bytes / 4;
    for (let i = 0; i < n; i++) {
      if (
        cameras[vl.stamp / 4 + i] !== 3 ||
        cameras[second + vl.stamp / 4 + i] !== (i === 1 || i === 64 ? 3 : 0)
      ) {
        throw Error(`Wrong sparse view membership at physical slot ${i}`);
      }
    }
    if (clips[vl.clip / 4 + 64 * 16 + 12] !== 0 || clips[second + vl.clip / 4 + 64 * 16 + 12] !== 2) {
      throw Error("Camera projections aliased or ignored the second camera");
    }
    read.unmap();
    const publication = await verifyWorldInstancePublication(device);
    return {
      passed: true,
      instances: n,
      publication,
      compiled: sources.map(([name]) => name),
      worldBytes: wl.bytes,
      viewBytes: vl.bytes
    };
  } finally {
    for (const b of owned) b.destroy();
  }
}
