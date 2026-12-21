// Capture-only lighting-term output (lighting / shading architecture M0, composition contract C0; approved 2026-12-10).
//
// While armed, the deferred env-gi pass (OpaqueDeferredLightingPass, Pass 2B) compiles a variant that also writes
// every deferred pixel's lighting terms { emit, sun, local, diffInd, specInd } to a storage buffer, computed by the
// same statements that produce the HDR pixel (no diagnostic mode switch, no re-convergence). The production
// variant is byte-identical WGSL; the only production cost is one module-level boolean read per frame.
// Armed only by the ECP diagnostic capture (`visual.set_lighting_terms`); not part of the external ABI.

let armed = false;
let revision = 0;
let sunShadowAudit = false;

/** Owner read (OpaqueDeferredLightingPass): true only while the diagnostic capture has armed the term output. */
export function lightingTermsCaptureArmed(): boolean {
  return armed;
}

export function setLightingTermsCapture(on: boolean): { armed: boolean; revision: number } {
  if (armed !== on) {
    armed = on;
    revision++;
  }
  return { armed, revision };
}

/** Diagnostic-only unaliased sun_shadow AOV copy gate (strictly 0 B / 0 Pass when uncalled). */
export function sunShadowAuditCaptureArmed(): boolean {
  return sunShadowAudit || armed;
}

export function setSunShadowAuditCapture(on: boolean): boolean {
  sunShadowAudit = on;
  return sunShadowAudit;
}
