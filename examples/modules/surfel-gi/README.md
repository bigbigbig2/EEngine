# Surfel GI V2

Desktop WebGPU only; no mobile adaptation. The performance target is 1080p.

Run `npm run demo:surfel-gi` from examples. Procedural Cornell, room and thin-wall/stacked-floor scenes use the new production owner only. No donor models or HDRs are redistributed.

Default: full-resolution resolve, 32768 capacity, 8 cascades, 4 base samples (16 unstable / 32 newborn), 8x8 guiding, MSME and 4x4 radial moments. Toggle Sun/camera/rigid motion separately. Guiding/radial disable controls intentionally alter the diagnostic workload.

Debug maps inspect the strongest contributing surfel at each receiver. Guiding and radial maps repeat its 8x8/4x4 tile; `guiding-atlas` / `radial-atlas` instead enumerate active surfels in 10-pixel tiles, without allocating a debug texture. Counters are explicitly requested for the next ordinary frame and mapped asynchronously after its fence, never used to schedule work. The Capture 24 GPU Frames button reports actual P50/P95 stage timings. DevTools native scopes expose lifecycle, spawn, grid stages, integrate and resolve; WorldRay/radial timing is included in Integrate, not an independent additive measurement.

Source: WebGIYA `0cd7f96859adc34e181f34a5d804e53fa94799cb`, MIT. Engine source manifest and notices own the exact mapping. This example is not a performance qualification.
