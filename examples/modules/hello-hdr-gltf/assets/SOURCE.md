# Example assets

## Venice Mask

- Source: three.js `examples/models/gltf/venice_mask.glb`
- Upstream URL: https://github.com/mrdoob/three.js/blob/dev/examples/models/gltf/venice_mask.glb
- Author: DailyArt (credited by the three.js example)
- License: CC BY-NC 4.0, as credited by the three.js model/example attribution.
- Preparation: Draco geometry decompressed with glTF Transform CLI `copy`; image payloads retained. No three.js runtime dependency is used.

## Venice Sunset HDR

- Source: three.js `examples/textures/equirectangular/venice_sunset_1k.hdr`
- Upstream URL: https://github.com/mrdoob/three.js/blob/dev/examples/textures/equirectangular/venice_sunset_1k.hdr
- Creator/source credited in the example: HDRI Haven (Poly Haven).
- License: CC0, as stated by Poly Haven for its HDRIs.
- Repository copy was already present under `examples/assets/three/rendering-lab/`; this module owns its independent local copy.

## Pre-cooked runtime products

- Runtime products are generated from `venice_mask.glb` with `npm run cook:hello-hdr-gltf --prefix examples`. Intermediates stay in `.local/assets/hello-hdr-gltf/.cook/`; the verified release is published directly into `.local/assets/hello-hdr-gltf/`.
- `.local/assets/hello-hdr-gltf/release.json` owns the immutable runtime closure in `locators/` and `shards/`: Model V2, Geometry/Query, Material/Instance and Image5 products. The plugin keeps the browser route `modules/hello-hdr-gltf/assets/cooked/` unchanged. Image payloads are AVIF; BC7 is the GPU residency target, not the stored image codec. The fixed High cook records `qualityEvaluated: false` and does not claim completed quality selection.
- Source GLB SHA-256: `fe5873882034b3071fab964d72b58f8184b8a86f8b20dc539dfb8da75f0227be`.

- The source GLB is retained for provenance and regeneration, not emitted in the static runtime package. Cooked geometry is the repository's Native Offline GeometryProduct; geometry profile and conversion limits remain those of that cooker.

