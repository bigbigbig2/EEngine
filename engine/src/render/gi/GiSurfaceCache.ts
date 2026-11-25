// GI P3-S1: GPU owner of the surface cache (docs/design/eengine-gi-2026-11.md, "P3").
//
// Owns the card atlas textures (albedo + opacity, octahedral normal + depth, emissive), the card
// table and the instance -> card side table. Planning is GiSurfaceCacheLayout.ts.
//
// Lifetime contract (same as GiSdfWorld):
//   - prepare() is host-only and runs in the GiWorld background pump with the SDF plan: it derives
//     the cards of every asset (cached per asset key), admits them by camera distance into a fresh
//     deterministic allocation and diffs it against the published one (unchanged cards keep their
//     capture; changed or new ones are `pending`). Cards that are not admitted are evicted.
//   - encode() runs on the frame command: it applies a prepared plan with queue writes (they land
//     before this frame's command) and observes the command for the fenced retirement.
//   - The byte ceiling is giCardAtlasBytes(tier); exceeding it (or the card / instance capacity)
//     throws RangeError, which GiRenderer turns into GI inactive with the reason (L1 contract).
// S1 does not shade from the cache: no consumer binds it except the capture pass and oracles.

import type { GPUCommandContext } from "../../framegraph/GPUCommandContext.js";
import type { ResourceAccounting, ResourceHandle } from "../../gpu/ResourceAccounting.js";
import { GiGpuOwner } from "./GiGpuOwner.js";
import type { GiSdfAssetInput, GiSdfInstanceInput } from "./GiSdfLayout.js";
import {
  GI_CARD_ATLAS_TIERS,
  GI_CARD_MAX_CARDS,
  GI_CARD_MAX_INSTANCES,
  GI_CARD_RECORD_BYTES,
  deriveGiAssetCards,
  giCardAtlasBytes,
  planGiCardAdmission,
  type GiCardAtlasTier,
  type GiCardDesc
} from "./GiSurfaceCacheLayout.js";
import { GiCardAtlasAllocator } from "./GiSurfaceCacheLayout.js";

/** Card flag bits (record word 12). */
export const GI_CARD_FLAG_PENDING = 1;

export const GI_CARD_ATLAS_FORMATS = Object.freeze({
  albedo: "rgba8unorm",
  normal: "rgba8unorm",
  // Emissive is rgba8unorm with a fixed-scale encoding: stored = radiance / GI_CARD_EMISSIVE_SCALE,
  // decoded as stored * GI_CARD_EMISSIVE_SCALE. rgba16float would push the 2048² tier past the
  // gi-screen 120 MiB world+screen budget (see docs/workstreams/gi.md decision log, 2026-11-25).
  emissive: "rgba8unorm"
} as const);

/** Fixed HDR range of the rgba8unorm emissive atlas (encode divides, decode multiplies). */
export const GI_CARD_EMISSIVE_SCALE = 16;

const TEXEL_BYTES = { albedo: 4, normal: 4, emissive: 4 } as const;
const BUFFER_USAGE = 0x80 /* STORAGE */ | 0x08 /* COPY_DST */ | 0x04; /* COPY_SRC (oracles) */
const TEXTURE_USAGE = 0x04 /* TEXTURE_BINDING */ | 0x10 /* RENDER_ATTACHMENT */ | 0x02 /* COPY_DST (capture) */ | 0x01; /* COPY_SRC (oracles) */

export interface GiSurfaceCachePrepareInput {
  readonly assets: readonly GiSdfAssetInput[];
  readonly instances: readonly GiSdfInstanceInput[];
  readonly camera: readonly [number, number, number];
}

/** One admitted card on the host (mirror of the GPU record). */
export interface GiCardInstance {
  /** Index into the SDF instance table of the same plan. */
  readonly instance: number;
  /** Asset-local card index (into the asset's derived cards). */
  readonly cardDesc: number;
  readonly desc: GiCardDesc;
  readonly atlasRect: { readonly x: number; readonly y: number; readonly size: number };
  /** Asset -> world of the card's instance (column-major affine), for the capture view. */
  readonly transform: ArrayLike<number>;
  /** Frame serial of the last capture; -1 = pending. */
  lastCaptureFrame: number;
}

export interface GiSurfaceCacheEvidence {
  readonly tier: number;
  readonly cards: number;
  readonly pendingCards: number;
  readonly rejectedCards: number;
  readonly instancesWithCards: number;
  readonly assetsWithCards: number;
  readonly derivedCards: number;
  readonly allocatedTexels: number;
  /** allocatedTexels / atlas texels. */
  readonly atlasOccupancy: number;
  /** Mean projected brick coverage of the admitted cards (derivation quality). */
  readonly meanCardCoverage: number;
  readonly usedPages: number;
  readonly textureBytes: number;
  readonly bufferBytes: number;
  readonly maximumBytes: number;
  readonly plans: number;
  readonly lastPrepareMs: number;
  readonly maxPrepareMs: number;
}

interface PreparedCards {
  readonly cards: GiCardInstance[];
  readonly keys: string[];
  readonly instanceCount: number;
  readonly rejected: number;
  readonly allocatedTexels: number;
  readonly usedPages: number;
  readonly prepareMs: number;
}

function cardKey(instance: GiSdfInstanceInput, asset: string, card: number, size: number): string {
  return `${asset}#${card}@${size}:${Array.from(instance.transform).join(",")}`;
}

/** Distance from `camera` to the world AABB of the instance's object bounds (or its origin). */
function instanceDistance(instance: GiSdfInstanceInput, camera: readonly [number, number, number]): number {
  const m = instance.transform;
  const lo = instance.boundsMin;
  const hi = instance.boundsMax;
  if (lo === undefined || hi === undefined) {
    return Math.hypot(m[12]! - camera[0], m[13]! - camera[1], m[14]! - camera[2]);
  }
  const wlo = [Infinity, Infinity, Infinity];
  const whi = [-Infinity, -Infinity, -Infinity];
  for (let corner = 0; corner < 8; corner++) {
    const p = [corner & 1 ? hi[0]! : lo[0]!, corner & 2 ? hi[1]! : lo[1]!, corner & 4 ? hi[2]! : lo[2]!];
    for (let a = 0; a < 3; a++) {
      const w = m[a]! * p[0]! + m[4 + a]! * p[1]! + m[8 + a]! * p[2]! + m[12 + a]!;
      wlo[a] = Math.min(wlo[a]!, w);
      whi[a] = Math.max(whi[a]!, w);
    }
  }
  let d2 = 0;
  for (let a = 0; a < 3; a++) {
    const d = Math.max(wlo[a]! - camera[a]!, 0, camera[a]! - whi[a]!);
    d2 += d * d;
  }
  return Math.sqrt(d2);
}

export class GiSurfaceCache extends GiGpuOwner {
  readonly tier: GiCardAtlasTier;
  #albedo: GPUTexture | null = null;
  #normal: GPUTexture | null = null;
  #emissive: GPUTexture | null = null;
  readonly #createAtlas: () => void;
  readonly cardTable: GPUBuffer;
  /** Per SDF instance: (firstCard, cardCount) into the card table. */
  readonly instanceCards: GPUBuffer;
  readonly textureBytes: number;
  readonly #handles: (ResourceHandle | undefined)[] = [];
  readonly #assetCards = new Map<string, GiCardDesc[]>();
  #cards: GiCardInstance[] = [];
  #byKey = new Map<string, GiCardInstance>();
  #plan: PreparedCards | null = null;
  #preparing = false;
  #instanceCount = 0;
  #evidence = { plans: 0, rejected: 0, allocatedTexels: 0, usedPages: 0, lastPrepareMs: 0, maxPrepareMs: 0 };

  constructor(device: GPUDevice, tier: GiCardAtlasTier = GI_CARD_ATLAS_TIERS.performance, accounting?: ResourceAccounting) {
    const maximumBytes = giCardAtlasBytes(tier);
    const textureBytes = tier.size * tier.size * (TEXEL_BYTES.albedo + TEXEL_BYTES.normal + TEXEL_BYTES.emissive);
    const bufferBytes = GI_CARD_MAX_CARDS * GI_CARD_RECORD_BYTES + GI_CARD_MAX_INSTANCES * 8;
    if (tier.size > device.limits.maxTextureDimension2D) {
      throw new RangeError(`GI surface cache atlas ${tier.size} exceeds maxTextureDimension2D=${device.limits.maxTextureDimension2D}`);
    }
    if (textureBytes + bufferBytes > maximumBytes) {
      throw new RangeError(`GI surface cache needs ${textureBytes + bufferBytes} B over its ceiling ${maximumBytes} B`);
    }
    // The buffer share of the ceiling; the textures are checked above and accounted below.
    super(device, "GI/surface-cache", maximumBytes - textureBytes, accounting);
    this.tier = tier;
    this.textureBytes = textureBytes;
    const texture = (name: keyof typeof GI_CARD_ATLAS_FORMATS): GPUTexture => {
      const value = device.createTexture({
        label: `GI/surface-cache/${name}`,
        size: [tier.size, tier.size],
        format: GI_CARD_ATLAS_FORMATS[name],
        usage: TEXTURE_USAGE
      });
      this.#handles.push(
        accounting?.created(
          { kind: "texture", owner: "GI/surface-cache", category: "resident", bytes: tier.size * tier.size * TEXEL_BYTES[name], label: value.label },
          value
        )
      );
      return value;
    };
    // Deferred: the atlas is allocated when the first plan admits a card (a scene without cards,
    // or GI never planning, costs only the tables).
    this.#createAtlas = () => {
      this.#albedo = texture("albedo");
      this.#normal = texture("normal");
      this.#emissive = texture("emissive");
    };
    this.cardTable = this.allocate("cards", GI_CARD_MAX_CARDS * GI_CARD_RECORD_BYTES, BUFFER_USAGE);
    this.instanceCards = this.allocate("instance-cards", GI_CARD_MAX_INSTANCES * 8, BUFFER_USAGE);
    this.releases.push(() => {
      this.#albedo?.destroy();
      this.#normal?.destroy();
      this.#emissive?.destroy();
      for (const handle of this.#handles) if (handle !== undefined) accounting!.destroyed(handle);
    });
  }

  /** Atlas textures; null until the first capture needs them (ensureAtlas). */
  get albedo(): GPUTexture | null {
    return this.#albedo;
  }

  get normal(): GPUTexture | null {
    return this.#normal;
  }

  get emissive(): GPUTexture | null {
    return this.#emissive;
  }

  /** Bytes of the atlas textures actually allocated (0 before the first capture). */
  get allocatedTextureBytes(): number {
    return this.#albedo === null ? 0 : this.textureBytes;
  }

  /** Allocates the atlas once; called by the capture pass when a pending card is captured. */
  ensureAtlas(): void {
    if (!this.valid) {
      throw new Error("GI surface cache is unavailable");
    }
    if (this.#albedo === null) {
      this.#createAtlas();
    }
  }

  get cards(): readonly GiCardInstance[] {
    return this.#cards;
  }

  get instanceCount(): number {
    return this.#instanceCount;
  }

  get hasPreparedPlan(): boolean {
    return this.#plan !== null;
  }

  /** Host step of the background pump, with the SDF plan's assets and instances. */
  prepare(input: GiSurfaceCachePrepareInput): boolean {
    if (!this.valid) throw new Error("GI surface cache is unavailable");
    if (this.#preparing || this.#plan !== null) return false;
    this.#preparing = true;
    try {
      const started = performance.now();
      const live = new Set<string>();
      const assetCards: GiCardDesc[][] = input.assets.map((asset) => {
        live.add(asset.key);
        let cards = this.#assetCards.get(asset.key);
        if (cards === undefined) {
          cards = deriveGiAssetCards(asset.section, asset.asset);
          this.#assetCards.set(asset.key, cards);
        }
        return cards;
      });
      for (const key of [...this.#assetCards.keys()]) if (!live.has(key)) this.#assetCards.delete(key);
      const demand = [];
      let instancesWithCards = 0;
      for (let index = 0; index < input.instances.length; index++) {
        const instance = input.instances[index]!;
        const cards = assetCards[instance.asset]?.length ?? 0;
        if (cards === 0) continue;
        instancesWithCards++;
        demand.push({ instance: index, cards, distance: instanceDistance(instance, input.camera) });
      }
      if (input.instances.length > GI_CARD_MAX_INSTANCES && instancesWithCards > 0) {
        throw new RangeError(`GI surface cache instances ${input.instances.length} exceed ${GI_CARD_MAX_INSTANCES}`);
      }
      const { admitted, rejected } = planGiCardAdmission(demand, this.tier);
      // Group by instance (the side table is a range per instance), then allocate in that order.
      admitted.sort((a, b) => a.instance - b.instance || a.card - b.card);
      const allocator = new GiCardAtlasAllocator(this.tier);
      const cards: GiCardInstance[] = [];
      const keys: string[] = [];
      for (const entry of admitted) {
        const rect = allocator.allocate(entry.size);
        if (rect === null) throw new Error("GI surface cache admission disagrees with its allocation");
        const instance = input.instances[entry.instance]!;
        const asset = input.assets[instance.asset]!;
        const key = cardKey(instance, asset.key, entry.card, entry.size);
        keys.push(key);
        const previous = this.#byKey.get(key);
        const moved = previous === undefined || previous.atlasRect.x !== rect.x || previous.atlasRect.y !== rect.y;
        cards.push({
          instance: entry.instance,
          cardDesc: entry.card,
          desc: assetCards[instance.asset]![entry.card]!,
          atlasRect: rect,
          transform: instance.transform,
          lastCaptureFrame: moved ? -1 : previous.lastCaptureFrame
        });
      }
      const prepareMs = performance.now() - started;
      this.#plan = {
        cards,
        keys,
        instanceCount: input.instances.length,
        rejected,
        allocatedTexels: allocator.allocatedTexels,
        usedPages: allocator.usedPages,
        prepareMs
      };
      return true;
    } finally {
      this.#preparing = false;
    }
  }

  /** Frame step: applies a prepared plan (queue writes) and observes the command. */
  encode(command: GPUCommandContext): void {
    if (!this.valid) throw new Error("GI surface cache is unavailable");
    this.observe(command);
    const plan = this.#plan;
    if (plan === null) return;
    this.#plan = null;
    this.#cards = plan.cards;
    this.#byKey = new Map();
    plan.cards.forEach((card, index) => this.#byKey.set(plan.keys[index]!, card));
    this.#instanceCount = plan.instanceCount;
    this.#evidence.plans++;
    this.#evidence.rejected = plan.rejected;
    this.#evidence.allocatedTexels = plan.allocatedTexels;
    this.#evidence.usedPages = plan.usedPages;
    this.#evidence.lastPrepareMs = plan.prepareMs;
    this.#evidence.maxPrepareMs = Math.max(this.#evidence.maxPrepareMs, plan.prepareMs);
    this.#writeTables();
  }

  /** Marks cards captured in `frame` (called by the capture pass once encoded). */
  markCaptured(cards: readonly GiCardInstance[], frame: number): void {
    for (const card of cards) card.lastCaptureFrame = frame;
    this.#writeTables();
  }

  /** Material publication changed: every card is re-captured (pending), none is evicted. */
  invalidateMaterials(): void {
    // A plan prepared against the old publication is invalidated too.
    for (const card of this.#plan?.cards ?? []) card.lastCaptureFrame = -1;
    if (this.#cards.length === 0) return;
    for (const card of this.#cards) card.lastCaptureFrame = -1;
    this.#writeTables();
  }

  #writeTables(): void {
    const table = new ArrayBuffer(Math.max(16, this.#cards.length * GI_CARD_RECORD_BYTES));
    const f32 = new Float32Array(table);
    const u32 = new Uint32Array(table);
    const ranges = new Uint32Array(Math.max(2, Math.min(this.#instanceCount, GI_CARD_MAX_INSTANCES) * 2));
    this.#cards.forEach((card, index) => {
      const o = index * (GI_CARD_RECORD_BYTES / 4);
      f32.set(card.desc.boxMin, o);
      u32[o + 3] = card.desc.axis;
      f32.set(card.desc.boxMax, o + 4);
      f32[o + 7] = card.desc.coverage;
      u32[o + 8] = card.atlasRect.x;
      u32[o + 9] = card.atlasRect.y;
      u32[o + 10] = card.atlasRect.size;
      u32[o + 11] = card.instance;
      u32[o + 12] = card.lastCaptureFrame < 0 ? GI_CARD_FLAG_PENDING : 0;
      u32[o + 13] = card.cardDesc;
      if (ranges[card.instance * 2 + 1] === 0) ranges[card.instance * 2] = index;
      ranges[card.instance * 2 + 1] = ranges[card.instance * 2 + 1]! + 1;
    });
    this.device.queue.writeBuffer(this.cardTable, 0, table);
    this.device.queue.writeBuffer(this.instanceCards, 0, ranges);
  }

  evidence(): GiSurfaceCacheEvidence {
    const cards = this.#cards;
    const instances = new Set(cards.map((card) => card.instance));
    let coverage = 0;
    for (const card of cards) coverage += card.desc.coverage;
    let derived = 0;
    for (const list of this.#assetCards.values()) derived += list.length;
    return Object.freeze({
      tier: this.tier.size,
      cards: cards.length,
      pendingCards: cards.filter((card) => card.lastCaptureFrame < 0).length,
      rejectedCards: this.#evidence.rejected,
      instancesWithCards: instances.size,
      assetsWithCards: [...this.#assetCards.values()].filter((list) => list.length > 0).length,
      derivedCards: derived,
      allocatedTexels: this.#evidence.allocatedTexels,
      atlasOccupancy: this.#evidence.allocatedTexels / (this.tier.size * this.tier.size),
      meanCardCoverage: cards.length === 0 ? 0 : coverage / cards.length,
      usedPages: this.#evidence.usedPages,
      textureBytes: this.allocatedTextureBytes,
      bufferBytes: this.byteLength,
      maximumBytes: giCardAtlasBytes(this.tier),
      plans: this.#evidence.plans,
      lastPrepareMs: this.#evidence.lastPrepareMs,
      maxPrepareMs: this.#evidence.maxPrepareMs
    });
  }
}
