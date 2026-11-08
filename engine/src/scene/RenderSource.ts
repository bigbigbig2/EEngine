import type { ChangeSignal } from "../core/Signal.js";
import type { ModelAsset } from "../assets/ModelAsset.js";
import { INSTANCE_CASTS_SHADOW, INSTANCE_RECEIVES_SHADOW } from "../core/InstanceShadowSemantics.js";

export const RENDER_SOURCE_FLAGS = Object.freeze({
  Visible: 1,
  CastsShadow: INSTANCE_CASTS_SHADOW,
  ReceivesShadow: INSTANCE_RECEIVES_SHADOW
});
export const RENDER_SOURCE_DEFAULT_FLAGS =
  RENDER_SOURCE_FLAGS.Visible | RENDER_SOURCE_FLAGS.CastsShadow | RENDER_SOURCE_FLAGS.ReceivesShadow;

/** Owned, column-major placement records. IDs are source-local safe integers,
 * never physical GPU slots. Each call returns independent array storage. */
export interface RenderSourceRecords {
  readonly models: readonly ModelAsset[];
  readonly ids: Float64Array;
  readonly modelIndices: Uint32Array;
  readonly transforms: Float32Array;
  readonly flags: Uint32Array;
}

export interface RenderSourceSnapshot extends RenderSourceRecords {
  readonly generation: number;
  readonly revision: number;
}

export type RenderSourceChanges =
  | Readonly<{ kind: "snapshot-required"; generation: number; revision: number }>
  | Readonly<{
      kind: "delta";
      generation: number;
      fromRevision: number;
      revision: number;
      upserts: RenderSourceRecords;
      removed: Float64Array;
    }>;

/** CPU-only integration seam. Writers keep content handles alive until capture;
 * consumers retain their own handles before asynchronous preparation. Reading
 * never acknowledges or consumes changes for another Scene/device reader. */
export interface RenderSource {
  /** External sources without a signal must call Scene.refreshSource after mutation. */
  readonly onChanged?: ChangeSignal;
  readonly generation: number;
  readonly revision: number;
  readonly disposed: boolean;
  snapshot(): RenderSourceSnapshot;
  changesSince(revision: number): RenderSourceChanges;
}

/** Capture external producer input before any await or cursor advancement.
 * The returned content leases are released by the candidate/publication owner. */
export function captureRenderSource(source: RenderSource): {
  readonly snapshot: RenderSourceSnapshot;
  release(): void;
} {
  if (source.disposed) {
    throw new Error("Cannot capture a disposed render source");
  }
  const generation = source.generation;
  const revision = source.revision;
  const input = source.snapshot();
  if (
    input.generation !== generation ||
    input.revision !== revision ||
    source.generation !== generation ||
    source.revision !== revision ||
    source.disposed
  ) {
    throw new Error("Render source changed during capture");
  }
  requireSourceInteger(generation, "generation");
  requireSourceInteger(revision, "revision");
  if (
    !(input.ids instanceof Float64Array) ||
    !(input.modelIndices instanceof Uint32Array) ||
    !(input.transforms instanceof Float32Array) ||
    !(input.flags instanceof Uint32Array) ||
    !Array.isArray(input.models)
  ) {
    throw new TypeError("Render source requires typed placement columns and a model dictionary");
  }
  const count = input.ids.length;
  if (
    input.modelIndices.length !== count ||
    input.transforms.length !== count * 16 ||
    input.flags.length !== count
  ) {
    throw new RangeError("Render source columns have inconsistent lengths");
  }
  const ids = input.ids.slice();
  const modelIndices = input.modelIndices.slice();
  const transforms = input.transforms.slice();
  const flags = input.flags.slice();
  const seen = new Set<number>();
  for (let i = 0; i < count; i++) {
    requireSourceInteger(ids[i]!, "placement ID");
    if (seen.has(ids[i]!)) {
      throw new RangeError("Render source contains duplicate placement IDs");
    }
    seen.add(ids[i]!);
    if (modelIndices[i]! >= input.models.length) {
      throw new RangeError("Render source model index is out of range");
    }
    validatePlacementMatrix(transforms, i * 16);
    validatePlacementFlags(flags[i]!);
  }
  const models: ModelAsset[] = [];
  try {
    for (const model of input.models) {
      models.push(model.acquire());
    }
  } catch (error) {
    for (const model of models) {
      model.release();
    }
    throw error;
  }
  let released = false;
  return {
    snapshot: Object.freeze({
      generation,
      revision,
      models: Object.freeze(models),
      ids,
      modelIndices,
      transforms,
      flags
    }),
    release() {
      if (!released) {
        released = true;
        for (const model of models) {
          model.release();
        }
      }
    }
  };
}

export function validatePlacementMatrix(values: Float32Array, offset: number): void {
  for (let lane = 0; lane < 16; lane++) {
    if (!Number.isFinite(values[offset + lane])) {
      throw new RangeError("Placement matrix must contain finite float32 values");
    }
  }
  if (
    values[offset + 3] !== 0 ||
    values[offset + 7] !== 0 ||
    values[offset + 11] !== 0 ||
    values[offset + 15] !== 1
  ) {
    throw new RangeError("Placement matrix must be affine");
  }
}

export function validatePlacementFlags(flags: number): void {
  if ((flags & ~RENDER_SOURCE_DEFAULT_FLAGS) !== 0) {
    throw new RangeError("Render source flags contain non-authoring bits");
  }
}

function requireSourceInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`Render source ${name} must be a nonnegative safe integer`);
  }
}
