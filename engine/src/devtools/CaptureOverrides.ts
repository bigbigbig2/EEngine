/** Optional explicitly altered-workload diagnostics used by actual live owners.
 * Normal production never arms these switches. All 27 historical `revert.*` flags were retired in S0. */
export const CAPTURE_OVERRIDE_IDS = Object.freeze([
  "vt.bc7-transcode-rate",
  "vt.feedback-rate",
  "geometry.page-streaming-mod8",
  "ao.vbao-noise-rotation",
  "t2.mip-bias-zero",
  "t2.taa-passthrough",
] as const);

export type CaptureOverrideId = (typeof CAPTURE_OVERRIDE_IDS)[number];

const KNOWN: ReadonlySet<string> = new Set(CAPTURE_OVERRIDE_IDS);
let armed = false;
const off = new Set<CaptureOverrideId>();
let revision = 0;

/** Owner read: true only while the diagnostic capture has armed this switch. */
export function captureAmortizationOff(id: CaptureOverrideId): boolean {
  return armed && off.has(id);
}

/** Arms exactly the given set (replaces any previous set). Unknown ids are rejected, not ignored. */
export function armCaptureOverrides(ids: readonly string[]): { armed: boolean; off: CaptureOverrideId[]; revision: number } {
  const unknown = ids.filter((id) => !KNOWN.has(id));
  if (unknown.length) throw new Error(`Unknown capture override(s): ${unknown.join(", ")}`);
  off.clear();
  for (const id of ids) off.add(id as CaptureOverrideId);
  armed = off.size > 0;
  revision++;
  return captureOverrideState();
}

export function clearCaptureOverrides(): { armed: boolean; off: CaptureOverrideId[]; revision: number } {
  off.clear();
  armed = false;
  revision++;
  return captureOverrideState();
}

export function captureOverrideState(): { armed: boolean; off: CaptureOverrideId[]; revision: number } {
  return { armed, off: [...off], revision };
}

export function captureOverrideRevision(): number {
  return revision;
}
