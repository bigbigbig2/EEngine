import assert from "node:assert/strict";
import { Renderer } from "../../.test-dist/render/pipeline/RendererCore.js";
import { Scene } from "../../.test-dist/scene/Scene.js";
import { Mesh } from "../../.test-dist/scene/Mesh.js";
import { BoxGeometry } from "../../.test-dist/geometry/BoxGeometry.js";
import { StandardMaterial } from "../../.test-dist/material/StandardMaterial.js";
import { DirectionalLight } from "../../.test-dist/light/DirectionalLight.js";
import { PerspectiveCamera } from "../../.test-dist/camera/PerspectiveCamera.js";
import { decodeFloat16 } from "../../.test-dist/core/Float16.js";

/** Lit authored directional-only scene, no Physical Sun, point/spot, IBL or
 * emissive shortcut. Actual HDR must respond to numeric light edits. */
export async function runAuthoredDirectionalGpu() {
  const renderer = new Renderer({ autoExposure: false, fixedExposure: 1,
    enableVsm: false, enablePhysicalEnvironment: false, ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false }, globalIllumination: { enabled: false } });
  const scene = new Scene(), material = new StandardMaterial(), camera = new PerspectiveCamera();
  const light = new DirectionalLight();
  light.position.set(0, 0, 4); light.lookAt({ x: 0, y: 0, z: 0 }); light.casts_shadow = false;
  scene.add(new Mesh(new BoxGeometry(1, 1, 1), material), light);
  camera.position.set(0, 0, 4); camera.lookAt({ x: 0, y: 0, z: 0 }); camera.aspect = 1; camera.update();
  const owned = [], errors = [];
  let capture;
  try {
    await renderer.initialize(); renderer.resize(128, 128);
    renderer.fsr3_enabled = false; renderer.bloom_enabled = false; renderer.temporal_jitter_enabled = false;
    const device = renderer.device;
    device.addEventListener("uncapturederror", event => errors.push(event.error.message));
    const surface = renderer._defaultViewState.surface, encode = surface.encode.bind(surface);
    surface.encode = encoder => {
      encode(encoder);
      if (!capture || capture.buffer) return;
      const buffer = device.createBuffer({ size: 128 * 128 * 8, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
      owned.push(buffer); capture.buffer = buffer;
      encoder.copyTextureToBuffer({ texture: surface.hdr }, { buffer, bytesPerRow: 128 * 8 }, [128, 128]);
    };
    await renderer.prepare(scene);
    const inspect = async intensity => {
      light.intensity = intensity;
      capture = {};
      const started = performance.now();
      while (!capture.buffer) {
        if (performance.now() - started > 30000) throw new Error("Directional-only normal frame timed out");
        renderer.render(scene, camera);
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      const buffer = capture.buffer; capture = undefined;
      await buffer.mapAsync(GPUMapMode.READ);
      const halves = new Uint16Array(buffer.getMappedRange());
      let sum = 0, nonzero = 0;
      for (let pixel = 0; pixel < 128 * 128; pixel++) {
        for (let channel = 0; channel < 3; channel++) {
          const value = decodeFloat16(halves[pixel * 4 + channel]);
          assert.ok(Number.isFinite(value) && value >= 0);
          sum += value; nonzero += Number(value > 0);
        }
      }
      buffer.unmap();
      return { intensity, sum, nonzero };
    };
    const dark = await inspect(0), one = await inspect(1), two = await inspect(2);
    assert.equal(dark.sum, 0, "zero authored irradiance remains black");
    assert.ok(one.nonzero > 1000 && one.sum > 1, "directional-only lit Surface must receive nonzero light");
    assert.ok(Math.abs(two.sum / one.sum - 2) < 0.005, "HDR follows doubled authored intensity before tone mapping");
    scene.remove(light);
    const removed = await inspect(2);
    assert.equal(removed.sum, 0, "removing the last directional light retires the direct-light profile");
    assert.deepEqual(errors, []);
    return { passed: true, dark, one, two, removed, physicalEnvironment: false, localPointSpotCount: 0 };
  } finally {
    await renderer.releaseScene(scene); renderer.destroy();
    for (const buffer of owned) buffer.destroy();
  }
}
