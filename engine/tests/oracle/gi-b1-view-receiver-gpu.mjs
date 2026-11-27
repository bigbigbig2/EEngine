import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { GI_VIEW_RECEIVER_BYTES, GI_VIEW_RECEIVER_WORKGROUP, GI_VIEW_WINNERS_WGSL } from "../../.test-dist/shaders/gi/gi_view_receiver.js";

export async function runGiB1ViewReceiverGpu() {
  const renderer = new Renderer({
    globalIllumination: { enabled: false },
    screenSpaceReflections: { enabled: false },
    ambientOcclusion: { enabled: false },
    enableVsm: false,
    autoExposure: false,
  });
  const scene = new Scene();
  const camera = new PerspectiveCamera();
  const material = new StandardMaterial();
  const matrix = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  scene.add(Mesh.from(new BoxGeometry(2, 2, 1), material, matrix));
  camera.position.set(0, 0, 4);
  camera.lookAt({ x: 0, y: 0, z: 0 });
  const resources = [];
  const errors = [];
  try {
    await renderer.initialize();
    const device = renderer.device;
    device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    renderer.fsr3_enabled = false;
    renderer.temporal_jitter_enabled = false;
    renderer.bloom_enabled = false;
    renderer.resize(65, 47);
    const module = device.createShaderModule({ code: GI_VIEW_WINNERS_WGSL });
    const information = await module.getCompilationInfo();
    assert.deepEqual(information.messages.filter((message) => message.type === "error").map((message) => message.message), []);
    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "gi_view_recover" } });
    const surface = renderer._defaultViewState.surface;
    const prepare = surface.prepareFrameNow.bind(surface);
    let frame;
    surface.prepareFrameNow = (input) => {
      frame = input;
      return prepare(input);
    };
    const nativeEncode = surface.encode.bind(surface);
    let capture;
    surface.encode = (encoder) => {
      nativeEncode(encoder);
      if (capture !== undefined) return;
      const halfWidth = Math.ceil(frame.width / 2);
      const halfHeight = Math.ceil(frame.height / 2);
      const size = halfWidth * halfHeight * GI_VIEW_RECEIVER_BYTES;
      const keyPitch = Math.ceil(frame.width * 8 / 256) * 256;
      const receivers = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      const result = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const winner = device.createBuffer({ size: keyPitch * frame.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      resources.push(receivers, result, winner);
      const geometry = frame.geometry;
      const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
        ...[frame.camera, geometry.instances, geometry.residentClusters, ...geometry.banks].map((buffer, binding) => ({ binding, resource: { buffer } })),
        { binding: 7, resource: frame.visibility.createView() },
        { binding: 8, resource: frame.depth.createView({ aspect: "depth-only" }) },
        { binding: 9, resource: { buffer: receivers } },
      ] });
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(halfWidth / GI_VIEW_RECEIVER_WORKGROUP), Math.ceil(halfHeight / GI_VIEW_RECEIVER_WORKGROUP));
      pass.end();
      encoder.copyBufferToBuffer(receivers, 0, result, 0, size);
      encoder.copyTextureToBuffer({ texture: frame.visibility }, { buffer: winner, bytesPerRow: keyPitch }, [frame.width, frame.height]);
      capture = { result, winner, keyPitch, halfWidth, halfHeight, width: frame.width, height: frame.height };
    };
    await renderer.prepare(scene);
    const deadline = performance.now() + 15_000;
    while (capture === undefined && performance.now() < deadline) {
      renderer.render(scene, camera);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(capture, "native winner did not render");
    await Promise.all([capture.result, capture.winner].map((buffer) => buffer.mapAsync(GPUMapMode.READ)));
    const result = capture.result.getMappedRange();
    const floats = new Float32Array(result);
    const words = new Uint32Array(result);
    const keys = new Uint32Array(capture.winner.getMappedRange());
    const size = capture.halfWidth * capture.halfHeight;
    let valid = 0;
    let candidates = 0;
    for (let tile = 0; tile < size; tile++) {
      const at = tile * GI_VIEW_RECEIVER_BYTES / 4;
      const baseX = (tile % capture.halfWidth) * 2;
      const baseY = Math.floor(tile / capture.halfWidth) * 2;
      let anyWinner = false;
      for (let lane = 0; lane < 4; lane++) {
        const pixelX = baseX + (lane & 1);
        const pixelY = baseY + (lane >> 1);
        if (pixelX >= capture.width || pixelY >= capture.height) continue;
        const keyAt = pixelY * capture.keyPitch / 4 + pixelX * 2;
        anyWinner ||= keys[keyAt] !== 0xffffffff;
      }
      candidates += Number(anyWinner);
      if (!(floats[at + 3] > 0)) continue;
      valid++;
      const [pixelX, pixelY] = words.subarray(at + 10, at + 12);
      assert.ok(pixelX >= baseX && pixelX <= baseX + 1 && pixelX < capture.width);
      assert.ok(pixelY >= baseY && pixelY <= baseY + 1 && pixelY < capture.height);
      const keyAt = pixelY * capture.keyPitch / 4 + pixelX * 2;
      assert.deepEqual([...words.subarray(at + 8, at + 10)], [...keys.subarray(keyAt, keyAt + 2)]);
      assert.ok(Math.abs(floats[at + 2] - 0.5) < 1e-3, "front plane must resolve to cooked world position");
      assert.ok(floats[at + 6] > 0.99, "front plane orientation");
    }
    capture.result.unmap();
    capture.winner.unmap();
    assert.ok(valid > 10 && valid === candidates && valid < size);
    assert.deepEqual(errors, []);
    return { tiles: size, valid, winners: candidates, halfExtent: [capture.halfWidth, capture.halfHeight] };
  } finally {
    await renderer.device?.queue.onSubmittedWorkDone();
    for (const resource of resources) resource.destroy();
    renderer.destroy();
  }
}
