# Hello HDR + glTF

Venice Mask uses `loadCookedScene` and the production `loadAssetRelease` loader. Cells activate precompiled Model V2 geometry, materials and instances; the Renderer owns device residency and publication. No runtime geometry cook, Product dictionary or GPU command is assembled by this example. AVIF image payloads follow the canonical image preparation / GPU BC path. The local Venice Sunset HDR is assigned to `scene.lights.environment` for authored IBL and the visible background.

The sample follows Hello Cube's baseline: no extra light, HZB off, TAA/FSR3/jitter off, AO/VSM/Bloom off. Runtime controls are routed to renderer owners: exposure to Radiometry, tone mapping to Present's display LUT, and intensity/blur to the authored background pass only.

The upstream Venice Mask requires Draco and uses WebP textures. The checked-in GLB has Draco decompressed losslessly by gltf-transform, retaining WebP images supported by the browser image decoder. It is a preprocessed example asset; the engine loader itself does not claim Draco support.

Asset sources and licenses are recorded in `assets/SOURCE.md`.

## Runtime Assets And Offline Recook

The source GLB remains checked in as the provenance and recook input. To regenerate the runtime products, follow the pinned offline-cook prerequisites in the Bistro example and run:

```powershell
node engine/tools/build-image-resampler-native.mjs
npm run cook:hello-hdr-gltf --prefix examples
node engine/tools/verify-offline-scene.mjs .local/assets/hello-hdr-gltf
```

The dev server serves the release from `.local/assets/hello-hdr-gltf/`; without it the page stops at "读取场景资源" (the release request returns 404). If the cook reports `Cannot acquire immutable source lease: 5`, run the native tools from outside the repository: `node engine/tools/stage-native-tools.mjs`, then set the printed `EENGINE_NATIVE_TOOL_DIR` for the cook.

The asset plugin emits only the current `release.json` dependency closure, HDR and attribution. The source GLB remains available locally for provenance and recooking, but is not copied into static deployment. Retired loose geometry, scene manifests and texture directories are not runtime inputs.

The current package is a fixed High cook (`qualityEvaluated: false`), not a completed quality search. Omit `--fixed` to run the separate full search; successful encoding or package verification alone does not establish image quality. Spark kernels require explicit scoped sources and applicable redistribution rights; local evaluation does not grant production distribution. This sample is not a renderer benchmark or a claim of improved frame time.
