// GI P3-S1 surface-card capture (docs/design/eengine-gi-2026-11.md, "P3"; tmp plan S5).
//
// One capture-role ViewGeometryExecution selects the opaque/MASK world once per frame
// (orthographic hull of every card captured this frame), then each card draws that
// packet into its atlas rect through its own orthographic view slot (complete Native
// material evaluation, native_card_capture). Decision B1=c: every card redraws the
// whole selection; the per-frame texel budget bounds the cost.
import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { GraphicsContext } from "../../gpu/GraphicsContext.js";
import type { GpuRenderWorldRuntime } from "../../gpu/GpuRenderWorld.js";
import type { GpuNativeMaterialPublication } from "../../gpu/GpuNativeMaterialPublication.js";
import type { ResourceHandle } from "../../gpu/ResourceAccounting.js";
import { GPU_INSTANCE_FLAGS } from "../../gpu/GpuInstanceAbi.js";
import type { GeometryHierarchyOrthographicView } from "../../geometry/GeometryHierarchy.js";
import { ViewGeometryExecution } from "../ViewGeometryExecution.js";
import { GI_CARD_CAPTURE_DEPTH_FORMAT } from "../../gpu/NativePacketPipelines.js";
import type { GiCardInstance, GiSurfaceCache } from "./GiSurfaceCache.js";
import {
  GI_CARD_CAPTURE_MAX_CARDS,
  GI_CARD_CAPTURE_TEXEL_BUDGET,
  GI_CARD_MAX_TEXELS
} from "./GiSurfaceCacheLayout.js";

/** NativeVisibilityView bytes (clip_from_world, view_matrix, camera_position, payload). */
export const GI_CARD_VIEW_BYTES = 160;

/** Pending cards captured this frame, in card order, within the texel and slot budget. */
export function planGiCardCapture(
  cards: readonly GiCardInstance[],
  texelBudget = GI_CARD_CAPTURE_TEXEL_BUDGET,
  maxCards = GI_CARD_CAPTURE_MAX_CARDS
): GiCardInstance[] {
  const chosen: GiCardInstance[] = [];
  let texels = 0;
  for (const card of cards) {
    if (card.lastCaptureFrame >= 0) continue;
    const size = card.atlasRect.size * card.atlasRect.size;
    if (texels + size > texelBudget || chosen.length >= maxCards) break;
    texels += size;
    chosen.push(card);
  }
  return chosen;
}

function invertAffine(m: ArrayLike<number>): Float64Array {
  const a = m[0]!, b = m[1]!, c = m[2]!, d = m[4]!, e = m[5]!, f = m[6]!, g = m[8]!, h = m[9]!, i = m[10]!;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-30) throw new RangeError("GI card instance transform is singular");
  const r = 1 / det;
  const out = new Float64Array(16);
  out[0] = A * r; out[1] = -(b * i - c * h) * r; out[2] = (b * f - c * e) * r;
  out[4] = B * r; out[5] = (a * i - c * g) * r; out[6] = -(a * f - c * d) * r;
  out[8] = C * r; out[9] = -(a * h - b * g) * r; out[10] = (a * e - b * d) * r;
  for (let row = 0; row < 3; row++) {
    out[12 + row] = -(out[row]! * m[12]! + out[4 + row]! * m[13]! + out[8 + row]! * m[14]!);
  }
  out[15] = 1;
  return out;
}

function multiply(l: ArrayLike<number>, r: ArrayLike<number>): Float64Array {
  const out = new Float64Array(16);
  for (let col = 0; col < 4; col++)
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += l[k * 4 + row]! * r[col * 4 + k]!;
      out[col * 4 + row] = sum;
    }
  return out;
}

/**
 * Orthographic card view (column-major): asset-space box face `desc.axis` mapped to clip
 * x, y in [-1, 1] and reverse-Z depth in [0, 1] (1 at the card face). The minus faces mirror
 * x so that outward faces stay counter-clockwise for back-face culling.
 */
export function giCardClipFromAsset(card: Pick<GiCardInstance, "desc">): Float64Array {
  const { axis, boxMin, boxMax } = card.desc;
  const a = axis >> 1, negative = (axis & 1) === 1;
  const u = (a + 1) % 3, v = (a + 2) % 3;
  const extent = (k: number) => Math.max(boxMax[k]! - boxMin[k]!, 1e-6);
  const m = new Float64Array(16);
  const sx = (negative ? -2 : 2) / extent(u);
  m[u * 4] = sx;
  m[12] = negative ? 1 + (2 * boxMin[u]!) / extent(u) : -1 - (2 * boxMin[u]!) / extent(u);
  m[v * 4 + 1] = 2 / extent(v);
  m[13] = -1 - (2 * boxMin[v]!) / extent(v);
  m[a * 4 + 2] = (negative ? -1 : 1) / extent(a);
  m[14] = negative ? boxMax[a]! / extent(a) : -boxMin[a]! / extent(a);
  m[15] = 1;
  return m;
}

/** 160 B NativeVisibilityView of one card in world space. */
export function giCardView(card: Pick<GiCardInstance, "desc" | "transform">): Float32Array {
  const worldToAsset = invertAffine(card.transform);
  const clip = multiply(giCardClipFromAsset(card), worldToAsset);
  const out = new Float32Array(GI_CARD_VIEW_BYTES / 4);
  out.set(clip, 0);
  out.set(worldToAsset, 16);
  // Eye on the outward side of the face, one box extent away (view-dependent inputs).
  const { axis, boxMin, boxMax } = card.desc;
  const a = axis >> 1;
  const eye = [0, 1, 2].map((k) => (boxMin[k]! + boxMax[k]!) / 2);
  eye[a] = (axis & 1) === 0 ? 2 * boxMax[a]! - boxMin[a]! : 2 * boxMin[a]! - boxMax[a]!;
  const t = card.transform;
  for (let row = 0; row < 3; row++) out[32 + row] = t[row]! * eye[0]! + t[4 + row]! * eye[1]! + t[8 + row]! * eye[2]! + t[12 + row]!;
  out[35] = 1;
  return out;
}

/** World AABB of a card's box. */
function cardWorldBounds(card: GiCardInstance, lo: number[], hi: number[]): void {
  const m = card.transform;
  const { boxMin, boxMax } = card.desc;
  for (let corner = 0; corner < 8; corner++) {
    const p = [corner & 1 ? boxMax[0] : boxMin[0], corner & 2 ? boxMax[1] : boxMin[1], corner & 4 ? boxMax[2] : boxMin[2]];
    for (let k = 0; k < 3; k++) {
      const w = m[k]! * p[0]! + m[4 + k]! * p[1]! + m[8 + k]! * p[2]! + m[12 + k]!;
      lo[k] = Math.min(lo[k]!, w);
      hi[k] = Math.max(hi[k]!, w);
    }
  }
}

export interface GiCardCaptureFrame {
  readonly serial: number;
  readonly publication: GpuNativeMaterialPublication;
  readonly runtime: GpuRenderWorldRuntime;
}

export interface GiCardCaptureEvidence {
  readonly captureRoutes: number;
  readonly capturedCards: number;
  readonly capturedTexels: number;
  readonly lastFrameCards: number;
  readonly lastFrameTexels: number;
  readonly depthBytes: number;
  readonly ready: boolean;
}

export class GiCardCapture {
  #execution: ViewGeometryExecution | null = null;
  #key: { publication: GpuNativeMaterialPublication; runtime: GpuRenderWorldRuntime; epoch: unknown } | null = null;
  #preparing: { publication: GpuNativeMaterialPublication; done: boolean; failed: unknown } | null = null;
  #camera: GPUBuffer | null = null;
  #depth: GPUTexture | null = null;
  #depthHandle: ResourceHandle | undefined;
  #zeros: Uint8Array<ArrayBuffer> | null = null;
  #generation = 0;
  #destroyed = false;
  #evidence = { capturedCards: 0, capturedTexels: 0, lastFrameCards: 0, lastFrameTexels: 0 };

  constructor(
    private readonly graphics: GraphicsContext,
    readonly cache: GiSurfaceCache
  ) {}

  /** Encodes this frame's budgeted pending cards; returns the cards encoded (marked captured). */
  encode(command: GPUCommandContext, frame: GiCardCaptureFrame): readonly GiCardInstance[] {
    if (this.#destroyed) throw new Error("GI card capture has retired");
    this.#evidence.lastFrameCards = 0;
    this.#evidence.lastFrameTexels = 0;
    const { publication, runtime } = frame;
    if (publication.captureDirectory === null || !runtime.virtualGeometry) return [];
    const cards = planGiCardCapture(this.cache.cards);
    if (cards.length === 0) return [];
    const execution = this.#ensureExecution(command, publication, runtime);
    if (execution === null || execution.captureViews === null) return [];
    this.cache.ensureAtlas();
    const albedo = this.cache.albedo!, normal = this.cache.normal!, emissive = this.cache.emissive!;
    const device = this.graphics.device;
    const depth = this.#ensureDepth();
    // Per-card views and clears (queue operations precede this frame's command).
    const views = new Float32Array(cards.length * (ViewGeometryExecution.CAPTURE_VIEW_STRIDE / 4));
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    this.#zeros ??= new Uint8Array(GI_CARD_MAX_TEXELS * GI_CARD_MAX_TEXELS * 4);
    let texels = 0;
    cards.forEach((card, slot) => {
      views.set(giCardView(card), slot * (ViewGeometryExecution.CAPTURE_VIEW_STRIDE / 4));
      cardWorldBounds(card, lo, hi);
      const { x, y, size } = card.atlasRect;
      texels += size * size;
      for (const texture of [albedo, normal, emissive]) {
        device.queue.writeTexture({ texture, origin: [x, y] }, this.#zeros!, { bytesPerRow: size * 4 }, [size, size]);
      }
    });
    device.queue.writeBuffer(execution.captureViews, 0, views);
    // Selection: orthographic hull of every card box (world AABB planes), one LOD scale.
    const extent = Math.max(hi[0]! - lo[0]!, hi[1]! - lo[1]!, hi[2]! - lo[2]!, 1e-3);
    const hull: GeometryHierarchyOrthographicView = {
      kind: "orthographic",
      cameraPosition: [(lo[0]! + hi[0]!) / 2, (lo[1]! + hi[1]!) / 2, (lo[2]! + hi[2]!) / 2],
      viewportHeight: GI_CARD_MAX_TEXELS,
      verticalWorldSize: extent,
      frustumPlanes: [
        [1, 0, 0, -lo[0]!], [-1, 0, 0, hi[0]!],
        [0, 1, 0, -lo[1]!], [0, -1, 0, hi[1]!],
        [0, 0, 1, -lo[2]!], [0, 0, -1, hi[2]!]
      ]
    };
    if (this.#generation >= 0xfffffffe) this.#generation = 0;
    const generation = ++this.#generation;
    execution.begin(command, {
      hierarchyView: hull,
      viewportWidth: GI_CARD_MAX_TEXELS,
      coneEnabled: false,
      sse: 1,
      generation,
      feedbackFrame: frame.serial,
      previousHzb: null,
      requiredFlags: 0,
      excludedFlags: GPU_INSTANCE_FLAGS.Transparent,
      demandFlags: 0
    });
    const colors = [albedo, normal, emissive].map((texture) => texture.createView());
    const depthView = depth.createView();
    execution.encodeCapturePackets(command, (first) => {
      const pass = command.gpu_encoder.beginRenderPass({
        label: "GI/card capture",
        colorAttachments: colors.map((view) => ({ view, loadOp: "load" as const, storeOp: "store" as const })),
        depthStencilAttachment: {
          view: depthView,
          depthLoadOp: first ? "clear" : "load",
          depthStoreOp: "store",
          depthClearValue: 0
        }
      });
      cards.forEach((card, slot) => {
        execution.encodeCapture(pass, [card.atlasRect.x, card.atlasRect.y, card.atlasRect.size], slot);
      });
      pass.end();
    });
    this.cache.markCaptured(cards, frame.serial);
    command.onAborted.addOne(() => {
      for (const card of cards) if (card.lastCaptureFrame === frame.serial) card.lastCaptureFrame = -1;
    });
    this.#evidence.lastFrameCards = cards.length;
    this.#evidence.lastFrameTexels = texels;
    this.#evidence.capturedCards += cards.length;
    this.#evidence.capturedTexels += texels;
    return cards;
  }

  /** Builds the capture execution once its pipelines are compiled (never waits). */
  #ensureExecution(
    command: GPUCommandContext,
    publication: GpuNativeMaterialPublication,
    runtime: GpuRenderWorldRuntime
  ): ViewGeometryExecution | null {
    const epoch = runtime.virtualGeometry!.bindingEpoch;
    const key = this.#key;
    if (key !== null && key.publication === publication && key.runtime === runtime && key.epoch === epoch) {
      return this.#execution;
    }
    if (this.#preparing?.publication !== publication) {
      const state = { publication, done: false, failed: undefined as unknown };
      this.#preparing = state;
      void Promise.all([
        ViewGeometryExecution.preparePipelines(this.graphics),
        ViewGeometryExecution.prepareCapturePipelines(this.graphics, publication)
      ]).then(
        () => { state.done = true; },
        (error) => { state.failed = error; }
      );
    }
    const preparing = this.#preparing!;
    if (preparing.failed !== undefined) throw preparing.failed;
    if (!preparing.done) return null;
    this.#camera ??= this.graphics.device.createBuffer({
      label: "GI card capture selection camera",
      size: 512,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    });
    const previous = this.#execution;
    const scene = this.graphics.gpu_scene.queryBindings(command);
    this.#execution = new ViewGeometryExecution(
      this.graphics,
      runtime,
      scene,
      this.#camera,
      undefined,
      true,
      previous ?? undefined,
      "capture"
    );
    this.#key = { publication, runtime, epoch };
    if (previous !== null) command.destroyAfterGpuDone({ destroy: () => previous.destroy() });
    return this.#execution;
  }

  #ensureDepth(): GPUTexture {
    if (this.#depth !== null) return this.#depth;
    const size = this.cache.tier.size;
    this.#depth = this.graphics.device.createTexture({
      label: "GI/card capture depth",
      size: [size, size],
      format: GI_CARD_CAPTURE_DEPTH_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT
    });
    this.#depthHandle = this.graphics.resource_accounting.created(
      { kind: "texture", owner: "GI/card-capture", category: "resident", bytes: size * size * 4, label: this.#depth.label },
      this.#depth
    );
    return this.#depth;
  }

  evidence(): GiCardCaptureEvidence {
    return Object.freeze({
      captureRoutes: this.#execution?.captureRouteCount ?? 0,
      ...this.#evidence,
      depthBytes: this.#depth === null ? 0 : this.cache.tier.size * this.cache.tier.size * 4,
      ready: this.#execution !== null
    });
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#execution?.destroy();
    this.#execution = null;
    this.#camera?.destroy();
    this.#depth?.destroy();
    if (this.#depthHandle !== undefined) this.graphics.resource_accounting.destroyed(this.#depthHandle);
  }
}
