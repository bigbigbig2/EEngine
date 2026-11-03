# Surfel GI V2

Desktop WebGPU only; no mobile adaptation. The performance target is 1080p.

Run `npm run demo:surfel-gi` from examples. Procedural Cornell, room and thin-wall/stacked-floor scenes use the new production owner only. No donor models or HDRs are redistributed.

Default: full-resolution resolve, 32768 capacity, 8 cascades, 4 base samples (16 unstable / 32 newborn), 8x8 guiding, MSME and 4x4 radial moments. Toggle Sun/camera/rigid motion separately. Guiding/radial disable controls intentionally alter the diagnostic workload.

## Camera And Lighting Diagnostics

The panel uses pinned Tweakpane 4.0.5 with the integrated examples' light palette
and a right-side collapsible header. Shared host, theme and scalar binding live
in `examples/shared/debug-panel.*`; GI and physical sky sections are reusable
`surfel-gi-controls.ts` / `physical-sky-controls.ts` modules. It no longer imports
another example's stylesheet or depends on fixed global control IDs.

Display/GI/Sun/Sky/Exposure/Camera/GPU sections preserve the original rendering
defaults. The header shows actual submitted frames, GI enabled state and output
dimensions, not an RAF-derived FPS estimate. Detailed GI memory/counters require
the explicit read button. DevTools remains a separate diagnostics/Views window;
effect parameter controls are not added there.

Edits commit at gesture end and send only the changed field to the actual owner.
Programmatic refresh never writes settings back. One visible-only 500ms timer
reads current scalar settings and lightweight header values; unchanged bindings
retain their DOM, focused edits are protected, and collapsed parameter groups
are skipped. Collapse/background/dispose stops the timer. No automatic GPU
readback, full report, material scan or per-control listen/timer is used. Current
settings have no universal engine change subscription, so external setter edits
are reflected on this bounded visible refresh. This is not an FPS improvement claim.

Left drag orbits, right/Shift drag pans, and the wheel zooms. WASD/arrows pan
the orbit target (this is not a first-person fly camera). Dragging or zooming
stops Auto camera orbit; Reset camera restores the original view. Panel typing
does not move the camera. The host uses actual Renderer submission notifications
and the shared interaction clock; asynchronous GI preparation cannot latch the
old synchronous-return flag and permanently stop camera updates. Completion
wakeups retry rendering without advancing input or animation again.

Sun / sky / exposure controls publish to the real physical environment and
exposure owners. Sun elevation/azimuth, Sun irradiance scale, Sky luminance scale,
fixed exposure and aerial perspective are separate from the existing GI
environment/direct/indirect transport multipliers. Defaults remain the original
Sun direction `[0.3, sqrt(.75), 0.4]`, irradiance `[1.474, 1.8504, 1.91198]`, sky
scale 1 and fixed exposure 1. No extra fill light, model/material change or GI
quality reduction is used to brighten the image.

Lighting view isolates sky background, diffuse, specular, direct Sun or aerial.
Diffuse means resolved GI when GI is enabled, and sky diffuse IBL when disabled;
it is not an extra IBL term added over GI. Selecting a lighting view clears the
GI debug override, and selecting a non-off GI debug view returns lighting view
to All. Restore sky / exposure defaults also returns to final shading, without
changing GI quality. Sky/Sun edits affect existing temporal GI over subsequent
frames, not an immediate cache reset. Read GPU exposure is an explicit one-shot
readback; normal rendering does not poll it.

Debug maps inspect the strongest contributing surfel at each receiver. Guiding and radial maps repeat its 8x8/4x4 tile; `guiding-atlas` / `radial-atlas` instead enumerate active surfels in 10-pixel tiles, without allocating a debug texture. Counters are explicitly requested for the next ordinary frame and mapped asynchronously after its fence, never used to schedule work. The Capture 24 GPU Frames button reports actual P50/P95 stage timings. DevTools native scopes expose lifecycle, spawn, grid stages, integrate and resolve; WorldRay/radial timing is included in Integrate, not an independent additive measurement.

Source: WebGIYA `0cd7f96859adc34e181f34a5d804e53fa94799cb`, MIT. Engine source manifest and notices own the exact mapping. This example is not a performance qualification.
