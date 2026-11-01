import { SURFACE_CACHE_GI_PRESETS, surfaceCacheGiSettings } from "../../../engine/src/index.ts";

export const SPONZA_CENTER = [-0.484151390183456, 5.211963168697533, -0.3095244287641208] as const;

// Balanced transport, with a 23 m outer support radius covering the original
// ~30 x 12 x 18 m model. Focus never substitutes for the real shading camera.
export const SPONZA_GI = surfaceCacheGiSettings({
  ...SURFACE_CACHE_GI_PRESETS.balanced,
  resolution: 24,
  cacheFocus: SPONZA_CENTER,
  gather: false
});

export const SPONZA_RESOURCE_BUDGET = Object.freeze({
  geometryCapacityBytes: 512 * 1024 ** 2,
  metadataBytes: 32 * 1024 ** 2,
  note: "Explicit capacity, not a 4 GB adapter guarantee; effect and retirement bytes are additional"
});

export const SPONZA_VIEWS = Object.freeze({
  // three.js XYZ Euler (1.6505, -1.5008, 1.6507), transformed local -Z.
  atrium: {
    position: [-10.25, 4.99, 0.4],
    target: [-9.252448742839027, 5.059717150238534, 0.40556850960120605]
  },
  arcade: { position: [-9, 1.5, 3.5], target: [8, 1.8, 3.5] },
  upper: { position: [-9, 5, 3.5], target: [5, 2, 0] }
} satisfies Record<string, { position: [number, number, number]; target: [number, number, number] }>);
