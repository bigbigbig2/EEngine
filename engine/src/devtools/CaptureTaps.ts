// Capture taps: in-graph copies of transient products at their real write domain (refactoring plan V2 §2.2
// step 3, A2 / Q6).
//
// A frame-graph transient (e.g. the NativeTaa / Native TSR colour input) is recycled once the frame ends, so a
// readback after submit sees whatever reused the slot (the 2026-12-10 `pre_taa_hdr` defect: temporally stable,
// ≈ linear_hdr, not the jittered TAA input). A tap copies the product inside the consuming pass, before the
// transient can alias, into a staging texture owned here.
//
// Same contract as CaptureOverrides: each owner reads `captureTapArmed(id)` (one module-level boolean test).
// While nothing is armed — every normal run — owners encode nothing extra, no staging texture exists, and the
// production WGSL is unchanged (a tap is a copyTextureToTexture, not a shader). Armed taps are an altered
// workload by contract: their bytes and the armed set are reported with every capture.
//
// Frame identity: a tap records into a PENDING slot while the frame encodes; the owner promotes it on commit and
// drops it on abort. Readers get only committed records, each stamped with a monotonic commit serial.
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";

export const CAPTURE_TAP_IDS = Object.freeze(["taa.input", "taa.output", "physical.composite", "present.input"] as const);
export type CaptureTapId = (typeof CAPTURE_TAP_IDS)[number];

export interface CaptureTapRecord {
  readonly id: CaptureTapId;
  readonly texture: GPUTexture;
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
  readonly sourceLabel: string;
  /** Owner frame index the copy belongs to (NativeTaa frameIndex for taa.input / taa.output). */
  readonly ownerFrame: number;
  /** Monotonic serial of the commit that published this record. */
  readonly commitSerial: number;
}

interface Slot {
  readonly staging: [GPUTexture | null, GPUTexture | null];
  next: 0 | 1;
  pending: Omit<CaptureTapRecord, "commitSerial"> | null;
  committed: CaptureTapRecord | null;
  error: string | null;
}

const KNOWN: ReadonlySet<string> = new Set(CAPTURE_TAP_IDS);
let armed = false;
const slots = new Map<CaptureTapId, Slot>();
let commitSerial = 0;
let revision = 0;

/** Owner read: true only while the diagnostic capture has armed this tap. */
export function captureTapArmed(id: CaptureTapId): boolean {
  return armed && slots.has(id);
}

/** Arms exactly the given set (replaces the previous set, destroying its staging). Unknown ids are rejected. */
export function armCaptureTaps(ids: readonly string[]): ReturnType<typeof captureTapState> {
  const unknown = ids.filter((id) => !KNOWN.has(id));
  if (unknown.length) throw new Error(`Unknown capture tap(s): ${unknown.join(", ")}`);
  releaseAll();
  for (const id of ids) slots.set(id as CaptureTapId, { staging: [null, null], next: 0, pending: null, committed: null, error: null });
  armed = slots.size > 0;
  revision++;
  return captureTapState();
}

export function clearCaptureTaps(): ReturnType<typeof captureTapState> {
  releaseAll();
  armed = false;
  revision++;
  return captureTapState();
}

function releaseAll(): void {
  for (const s of slots.values()) for (const t of s.staging) t?.destroy();
  slots.clear();
}

export function captureTapState(): { armed: boolean; taps: CaptureTapId[]; revision: number; stagingBytes: number } {
  let bytes = 0;
  for (const s of slots.values()) for (const t of s.staging) if (t) bytes += t.width * t.height * bytesPerTexel(t.format);
  return { armed, taps: [...slots.keys()], revision, stagingBytes: bytes };
}

function bytesPerTexel(format: GPUTextureFormat): number {
  if (format.startsWith("rgba32")) return 16;
  if (format.startsWith("rgba16") || format.startsWith("rg32")) return 8;
  if (format.startsWith("rgba8") || format.startsWith("bgra8") || format.startsWith("r32") || format === "rg11b10ufloat" || format === "rgb10a2unorm") return 4;
  return 8;
}

/**
 * Encode a copy of `source` (the product as the consumer sees it in this pass) into the tap's staging texture.
 * Call before the consumer's own passes; the copy lands in the same command buffer.
 */
export function recordCaptureTap(command: GPUCommandContext, id: CaptureTapId, source: GPUTexture | null, ownerFrame: number): void {
  const slot = slots.get(id);
  if (!armed || !slot) return;
  if (!source) { slot.error = "no source texture this frame"; slot.pending = null; return; }
  if ((source.usage & GPUTextureUsage.COPY_SRC) === 0) { slot.error = `source ${source.label || "?"} lacks COPY_SRC`; slot.pending = null; return; }
  const i = slot.next;
  let staging = slot.staging[i];
  if (!staging || staging.width !== source.width || staging.height !== source.height || staging.format !== source.format) {
    staging?.destroy();
    staging = command.device.createTexture({
      label: `CaptureTap/${id}/${i}`,
      size: [source.width, source.height],
      format: source.format,
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
    });
    slot.staging[i] = staging;
  }
  command.copyTextureToTexture({ texture: source }, { texture: staging }, [source.width, source.height]);
  slot.pending = { id, texture: staging, width: source.width, height: source.height, format: source.format, sourceLabel: source.label ?? "", ownerFrame };
  slot.error = null;
}

/** Owner commit: publish this frame's pending copies. */
export function commitCaptureTaps(ids: readonly CaptureTapId[]): void {
  if (!armed) return;
  for (const id of ids) {
    const slot = slots.get(id);
    if (!slot?.pending) continue;
    commitSerial++;
    slot.committed = Object.freeze({ ...slot.pending, commitSerial });
    slot.next = slot.next === 0 ? 1 : 0;
    slot.pending = null;
  }
}

/** Owner abort: the frame never reached the GPU, drop its copies. */
export function abortCaptureTaps(ids: readonly CaptureTapId[]): void {
  for (const id of ids) {
    const slot = slots.get(id);
    if (slot) slot.pending = null;
  }
}

/** Committed record, or why there is none. */
export function captureTapRecord(id: CaptureTapId): { record: CaptureTapRecord | null; reason: string | null } {
  const slot = slots.get(id);
  if (!armed || !slot) return { record: null, reason: `capture tap ${id} is not armed (visual.set_capture_taps)` };
  if (slot.error) return { record: null, reason: `capture tap ${id}: ${slot.error}` };
  if (!slot.committed) return { record: null, reason: `capture tap ${id} armed but no frame committed since arming` };
  return { record: slot.committed, reason: null };
}
