# Hello HDR + glTF

Venice Mask uses `loadModel("/…/venice_mask.glb")`, `model.instantiate()`, `scene.add(instance)` and `renderer.prepare(scene)`. The model owns reusable CPU content and a bounded geometry Worker; the Renderer owns device residency and publication. No Product dictionary or GPU command is assembled by this example. Encoded images follow the canonical image import / GPU BC path during preparation. The local Venice Sunset HDR is assigned to `scene.lights.environment` for authored IBL and the visible background.

The sample follows Hello Cube's baseline: no extra light, HZB off, TAA/FSR3/jitter off, AO/VSM/Bloom off. Runtime controls are routed to renderer owners: exposure to Radiometry, tone mapping to Present's display LUT, and intensity/blur to the authored background pass only.

The upstream Venice Mask requires Draco and uses WebP textures. The checked-in GLB has Draco decompressed losslessly by gltf-transform, retaining WebP images supported by the browser image decoder. It is a preprocessed example asset; the engine loader itself does not claim Draco support.

Asset sources and licenses are recorded in `assets/SOURCE.md`.

## Runtime Assets And Optional Offline Recook

The source GLB remains checked in as the provenance and recook input. To regenerate the runtime products, follow the pinned offline-cook prerequisites in the Bistro example and run:

```powershell
node engine/tools/build-image-resampler-native.mjs
node engine/tools/cook-offline-scene.mjs examples/modules/hello-hdr-gltf/assets/venice_mask.glb .local/models/hello-hdr-gltf-cooked 4
node engine/tools/verify-offline-scene.mjs .local/models/hello-hdr-gltf-cooked
```

The current hello asset plugin emits the source GLB, HDR and attribution; it does not require the offline scene package. The optional recook above remains useful for asset tools, but its output is not this example's runtime input. Spark kernels require explicit scoped sources and applicable redistribution rights; local evaluation does not grant production distribution. This sample is not a renderer benchmark or a claim of improved frame time.
