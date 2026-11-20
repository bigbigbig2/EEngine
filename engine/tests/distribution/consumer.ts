import {
  BoxGeometry,
  Mesh,
  ModelAsset,
  ModelInstance,
  PerspectiveCamera,
  Renderer,
  Scene,
  StandardMaterial,
  Texture,
  loadModel,
  type RendererConfig
} from "eengine";
import {
  createDefaultWebGeometryCookerModule,
  createWebCookSceneSourceAsync,
  load_gltf,
  resolveWebCookRuntimeProfile
} from "eengine/assets";
import { RENDER_SOURCE_FLAGS, type RenderSource } from "eengine/integration";
import { parseCaptureJson } from "eengine/devtools";
// Copied beside this standalone consumer by verify-distribution, never imported from source runtime.
import { modelGlbFixture } from "./model-glb-fixture.mjs";

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function declarationBoundary(renderer: Renderer) {
  // @ts-expect-error GPU ownership is not part of the application SDK.
  void renderer.graphics;
  // @ts-expect-error Capture mutations use devtoolsPort, not the mutable store.
  void renderer.devtools;
}
void declarationBoundary;

export async function runDistributionConsumer() {
  check(RENDER_SOURCE_FLAGS.Visible === 1 && typeof parseCaptureJson === "function", "subpath resolution");
  const acceptSource = (_source: RenderSource) => {};
  void acceptSource;
  const errors: string[] = [];
  const imageTextureKernels: RendererConfig["imageTextureKernels"] = await (
    await fetch("./image-kernels.json")
  ).json();
  const renderer = new Renderer({
    imageTextureKernels,
    enableVsm: false,
    enablePhysicalEnvironment: false,
    ambientOcclusion: { enabled: false },
    screenSpaceReflections: { enabled: false }
  });
  const scene = new Scene();
  let model: ModelAsset | undefined;
  let instance: ModelInstance | undefined;
  try {
    await renderer.initialize();
    renderer.device.addEventListener("uncapturederror", (event) => errors.push(event.error.message));
    renderer.resize(32, 32);
    renderer.fsr3_enabled = false;
    renderer.bloom_enabled = false;
    const material = new StandardMaterial();
    material.is_unlit = true;
    scene.add(new Mesh(new BoxGeometry(1, 1, 1), material));
    // Procedural geometry exercises main-thread dynamic module + WASM URLs.
    await renderer.prepare(scene);
    const cooker = await createDefaultWebGeometryCookerModule();
    check(cooker._eengine_web_geometry_cook_abi_version() === 10, "asset entry resolves the real ABI10 WASM");
    // No Worker injection: use the installed package's actual pool/pthread entrypoints.
    for (const runtimeProfile of ["portable-pool", "isolated-pthreads"] as const) {
      check(
        resolveWebCookRuntimeProfile(runtimeProfile).selected === runtimeProfile,
        `actual ${runtimeProfile} capability`
      );
      const variant = await loadModel(modelGlbFixture().blob, {
        cook: { runtimeProfile, budgets: { maxConcurrentWorkers: 2 } }
      });
      try {
        await variant.whenContentReady();
      } finally {
        variant.release();
        await variant.released;
      }
    }
    model = await loadModel(modelGlbFixture().blob, { cook: { runtimeProfile: "portable-single" } });
    check(model instanceof ModelAsset, "loadModel and root share ModelAsset identity");
    instance = model.instantiate();
    check(instance instanceof ModelInstance, "shared ModelInstance identity");
    scene.add(instance);
    await renderer.prepare(scene);
    await model.whenContentReady();
    await renderer.prepare(scene);
    const camera = new PerspectiveCamera();
    camera.position.z = 5;
    for (let tries = 0; tries < 1000 && renderer.frame_count < 2; tries++) {
      renderer.render(scene, camera);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    check(renderer.frame_count === 2, "built package renders actual frames");
    await renderer.device.queue.onSubmittedWorkDone();

    const canvas = new OffscreenCanvas(4, 4);
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#83a45e";
    context.fillRect(0, 0, 4, 4);
    const png = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
    const textured = modelGlbFixture((document: any, accessor: any) => {
      document.meshes[0].primitives[0].attributes.TEXCOORD_0 = accessor(
        new Float32Array([0, 0, 1, 0, 0, 1]),
        "VEC2"
      );
      document.images = [{}];
      document.textures = [{ source: 0 }];
      document.materials[0].pbrMetallicRoughness.baseColorTexture = { index: 0 };
    }, png);
    const session = load_gltf(textured.blob);
    try {
      for await (const revision of session.revisions()) {
        try {
          const mapped = await createWebCookSceneSourceAsync(
            session.catalog!,
            revision.descriptor,
            (index, signal) => session.readImageSource(index, signal)
          );
          const appearance = mapped.materials[0]!;
          check(
            appearance instanceof StandardMaterial,
            "asset mapper and root share material class/cache modules"
          );
          check(appearance.texture_albedo instanceof Texture, "image mapper shares Texture identity");
          // Real encoded image import/resampling/codec Worker and GPU upload, not just URL presence.
          appearance.is_unlit = true;
          scene.add(new Mesh(new BoxGeometry(1, 1, 1), appearance));
          await renderer.prepare(scene);
          break;
        } finally {
          revision.release();
        }
      }
    } finally {
      session.dispose();
    }
    for (let tries = 0; tries < 1000 && renderer.frame_count < 3; tries++) {
      renderer.render(scene, camera);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    check(Number(renderer.frame_count) === 3, "textured native frame must submit");
    await renderer.device.queue.onSubmittedWorkDone();
    check(errors.length === 0, errors.join("\n"));
    // Installed-package GI exercises the voxel world build (WorldRay source/
    // material bindings), screen probes and the public settings API.
    const giMaterial = new StandardMaterial();
    giMaterial.diffuse_color.set(0.7, 0.3, 0.1, 1);
    const giMesh = Mesh.from(new BoxGeometry(2, 2, 2), giMaterial);
    giMesh.position.x = 1;
    scene.add(giMesh);
    renderer.setGlobalIlluminationSettings({ enabled: true, profile: "performance" });
    await renderer.prepare(scene);
    const target = renderer.frame_count + 3;
    // Frames never wait for the GI world; it becomes live in the background.
    for (
      let tries = 0;
      tries < 3000 && (renderer.frame_count < target || renderer.globalIlluminationEvidence(scene)?.worldReady !== true);
      tries++
    ) {
      renderer.render(scene, camera);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    check(renderer.frame_count >= target, "installed GI frame must submit");
    await renderer.device.queue.onSubmittedWorkDone();
    check(
      renderer.globalIlluminationEvidence(scene)?.worldReady === true,
      "installed GI world live"
    );
    check(errors.length === 0, errors.join("\n"));
    return {
      frames: renderer.frame_count,
      workerProfiles: ["portable-single", "portable-pool", "isolated-pthreads"],
      dynamicWasm: true,
      imageGpu: true,
      globalIllumination: true,
      errors
    };
  } finally {
    await renderer.releaseScene(scene);
    if (instance) scene.remove(instance);
    instance?.dispose();
    model?.release();
    renderer.destroy();
    scene.dispose();
  }
}

Object.assign(globalThis, {
  distributionResult: runDistributionConsumer().then(
    (result) => ({ ok: true, result }),
    (error) => ({ ok: false, error: String(error), stack: error.stack })
  )
});
