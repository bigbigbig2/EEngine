// Capture taps: in-graph copies of transient products at their real write domain,
// isolated per Renderer/View owner via WeakMap so multiple renderers/views never cross-contaminate.
//
// While nothing is armed, owners encode nothing extra, no staging texture exists, and production
// WGSL is unchanged. Armed taps add explicit GPU copyTextureToTexture workload reported via captureTapState().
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
  readonly ownerFrame: number;
  readonly commitSerial: number;
}

interface Slot {
  readonly staging: [GPUTexture | null, GPUTexture | null];
  next: 0 | 1;
  pending: Omit<CaptureTapRecord, "commitSerial"> | null;
  committed: CaptureTapRecord | null;
  error: string | null;
}

interface TapStore {
  armed: boolean;
  readonly slots: Map<CaptureTapId, Slot>;
  commitSerial: number;
  revision: number;
}

const KNOWN: ReadonlySet<string> = new Set(CAPTURE_TAP_IDS);
const defaultStore: TapStore = {
  armed: false,
  slots: new Map<CaptureTapId, Slot>(),
  commitSerial: 0,
  revision: 0
};
const ownerStores = new WeakMap<object, TapStore>();

function resolveStore(owner?: object | null): TapStore {
  if (!owner) {
    return defaultStore;
  }
  let store = ownerStores.get(owner);
  if (!store) {
    store = {
      armed: false,
      slots: new Map<CaptureTapId, Slot>(),
      commitSerial: 0,
      revision: 0
    };
    ownerStores.set(owner, store);
  }
  return store;
}

function releaseStore(store: TapStore): void {
  for (const s of store.slots.values()) {
    for (const t of s.staging) {
      t?.destroy();
    }
  }
  store.slots.clear();
}

/** Owner read: true only while the diagnostic capture has armed this tap. */
export function captureTapArmed(id: CaptureTapId, owner?: object | null): boolean {
  const store = resolveStore(owner);
  return store.armed && store.slots.has(id);
}

/** Arms exactly the given set (replaces the previous set, destroying its staging). Unknown ids are rejected. */
export function armCaptureTaps(
  ids: readonly string[],
  owner?: object | null
): ReturnType<typeof captureTapState> {
  const unknown = ids.filter((id) => !KNOWN.has(id));
  if (unknown.length > 0) {
    throw new Error(`Unknown capture tap(s): ${unknown.join(", ")}`);
  }
  const store = resolveStore(owner);
  releaseStore(store);
  for (const id of ids) {
    store.slots.set(id as CaptureTapId, {
      staging: [null, null],
      next: 0,
      pending: null,
      committed: null,
      error: null
    });
  }
  store.armed = store.slots.size > 0;
  store.revision += 1;
  return captureTapState(owner);
}

export function clearCaptureTaps(owner?: object | null): ReturnType<typeof captureTapState> {
  const store = resolveStore(owner);
  releaseStore(store);
  store.armed = false;
  store.revision += 1;
  return captureTapState(owner);
}

export function disposeCaptureTapsOwner(owner: object): void {
  const store = ownerStores.get(owner);
  if (!store) {
    return;
  }
  releaseStore(store);
  store.armed = false;
  ownerStores.delete(owner);
}

export function captureTapState(owner?: object | null): {
  armed: boolean;
  taps: CaptureTapId[];
  revision: number;
  stagingBytes: number;
} {
  const store = resolveStore(owner);
  let bytes = 0;
  for (const s of store.slots.values()) {
    for (const t of s.staging) {
      if (t) {
        bytes += t.width * t.height * bytesPerTexel(t.format);
      }
    }
  }
  return {
    armed: store.armed,
    taps: [...store.slots.keys()],
    revision: store.revision,
    stagingBytes: bytes
  };
}

function bytesPerTexel(format: GPUTextureFormat): number {
  if (format.startsWith("rgba32")) {
    return 16;
  }
  if (format.startsWith("rgba16") || format.startsWith("rg32")) {
    return 8;
  }
  if (
    format.startsWith("rgba8") ||
    format.startsWith("bgra8") ||
    format.startsWith("r32") ||
    format === "rg11b10ufloat" ||
    format === "rgb10a2unorm"
  ) {
    return 4;
  }
  return 8;
}

/**
 * Encode a copy of `source` (the product as the consumer sees it in this pass) into the tap's staging texture.
 * Call before the consumer's own passes; the copy lands in the same command buffer.
 */
export function recordCaptureTap(
  command: GPUCommandContext,
  id: CaptureTapId,
  source: GPUTexture | null,
  ownerFrame: number,
  owner?: object | null
): void {
  const store = resolveStore(owner);
  const slot = store.slots.get(id);
  if (!store.armed || !slot) {
    return;
  }
  if (!source) {
    slot.error = "no source texture this frame";
    slot.pending = null;
    return;
  }
  if ((source.usage & GPUTextureUsage.COPY_SRC) === 0) {
    slot.error = `source ${source.label || "?"} lacks COPY_SRC`;
    slot.pending = null;
    return;
  }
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
  slot.pending = {
    id,
    texture: staging,
    width: source.width,
    height: source.height,
    format: source.format,
    sourceLabel: source.label ?? "",
    ownerFrame
  };
  slot.error = null;
}

/** Owner commit: publish this frame's pending copies. */
export function commitCaptureTaps(ids: readonly CaptureTapId[], owner?: object | null): void {
  const store = resolveStore(owner);
  if (!store.armed) {
    return;
  }
  for (const id of ids) {
    const slot = store.slots.get(id);
    if (!slot?.pending) {
      continue;
    }
    store.commitSerial += 1;
    slot.committed = Object.freeze({ ...slot.pending, commitSerial: store.commitSerial });
    slot.next = slot.next === 0 ? 1 : 0;
    slot.pending = null;
  }
}

/** Owner abort: the frame never reached the GPU, drop its copies. */
export function abortCaptureTaps(ids: readonly CaptureTapId[], owner?: object | null): void {
  const store = resolveStore(owner);
  for (const id of ids) {
    const slot = store.slots.get(id);
    if (slot) {
      slot.pending = null;
    }
  }
}

/** Committed record, or why there is none. */
export function captureTapRecord(
  id: CaptureTapId,
  owner?: object | null
): { record: CaptureTapRecord | null; reason: string | null } {
  const store = resolveStore(owner);
  const slot = store.slots.get(id);
  if (!store.armed || !slot) {
    return { record: null, reason: `capture tap ${id} is not armed (visual.set_capture_taps)` };
  }
  if (slot.error) {
    return { record: null, reason: `capture tap ${id}: ${slot.error}` };
  }
  if (!slot.committed) {
    return { record: null, reason: `capture tap ${id} armed but no frame committed since arming` };
  }
  return { record: slot.committed, reason: null };
}
