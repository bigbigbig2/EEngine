# Example Shared Hosts & Debug Panel Architecture

EEngine examples use exactly two unified lifecycle hosts and one unified UI panel:

1. **`examples/shared/example-app.ts` (`runExampleApp`)** — standard host for Quickstarts and Showcases.
   - Resolves `RendererConfig` via `examples/shared/example-config.ts` (`preset: "standard" | "minimal"` + uniform URL overrides `?quality=`, `?renderScale=`, `?gi=`, `?vsm=`, `?ao=`, `?ssr=`, `?exposure=`, `?fixedExposure=`).
   - Owns WebGPU bootstrap, `ResizeObserver`, Orbit / First-Person controls, camera view presets (`1`–`9`), panel toggle (`H`), DevTools / ECP attachment, `ExampleLoadingScreen`, and clean teardown.
2. **`examples/shared/range-app.ts` (`runRangeApp`)** — deterministic Proving-Ground host for `lighting-parity` and M0–M6 calibration ranges (`range-*`).
   - Owns fixed-exposure calibration defaults, URL bisection switches, `mountRangeHud` (`examples/shared/range-hud.ts`), Cycles T1 texture export (`__EENGINE_T1_TEXTURE_SOURCES__`), and `window[hookName]` automation hooks (`report`, `setView`, `setCamera`, `setLightPreset`, `setSun`, `setDynamics`, `frames`, `release`).
3. **`examples/shared/debug-panel.ts` (`ExampleDebugPanel`) + `examples/shared/panel-runtime.ts` (`mountLibraryPanel`)** — unified 2nd-generation smoked-glass/alabaster debug drawer.
   - Directly binds to engine domain owners (`Renderer`, `Scene.weather`, `Scene.postProcess`, `Scene.contactShadows`, `Scene.physical_environment`).
   - Never mutates engine settings during refresh; closed tabs do zero work.
   - All examples share the single root `examples/vite.config.ts` and `examples/tsconfig.json`.
