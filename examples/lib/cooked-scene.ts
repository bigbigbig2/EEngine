import { loadAssetRelease } from "../../engine/src/loaders/loadAssetRelease.ts";
import type { Renderer, Scene } from "../../engine/src/index.ts";
import type { StandardMaterial } from "../../engine/src/material/StandardMaterial.ts";

/** Examples consume the same production release loader as applications. */
export async function loadCookedScene(
  renderer: Renderer,
  scene: Scene,
  base: string,
  signal: AbortSignal,
  phase: (value: string) => void,
  _geometryCapacityBytes = 1024 ** 3,
  configureMaterials?: (materials: readonly StandardMaterial[]) => void,
  onFraming?: (framing: { center: [number, number, number]; radius: number }) => void,
  prepareScene?: (renderer: Renderer, scene: Scene) => Promise<void>,
  startupView?: () => { frustum: readonly number[]; marginMeters: number }
) {
  const lifetime = new AbortController();
  signal = AbortSignal.any([signal, lifetime.signal]);
  const started = performance.now();
  phase("Reading immutable asset release");
  const source = await loadAssetRelease(
    new URL("release.json", base).href,
    signal,
    undefined,
    startupView ? { rangeConcurrency: 8 } : undefined
  );
  const attached: string[] = [];
  let disposed = false;
  let streaming = false;
  const catalogReady = performance.now();
  const manifest = source.product as typeof source.product & {
    framing?: { center: [number, number, number]; radius: number };
    playground?: unknown;
  };
  const bounds = source.product.bounds;
  const center = [0, 1, 2].map((axis) => (bounds[axis]! + bounds[axis + 3]!) / 2) as [number, number, number];
  const framing = manifest.framing ?? {
    center,
    radius: Math.hypot(...[0, 1, 2].map((axis) => (bounds[axis + 3]! - bounds[axis]!) / 2))
  };
  try {
    onFraming?.(framing);
    const view = startupView?.();
    const plan = view ? await source.prepareStartup(view.frustum, view.marginMeters, signal) : undefined;
    const remaining: {
      cell: import("../../engine/src/loaders/loadAssetRelease.ts").AssetReleaseCellEntry;
      blocks: number[];
    }[] = [];
    if (plan) {
      await source.release.prefetchStartup(plan.dependencies, signal);
      for (const [cellIndex, cell] of plan.cells.entries()) {
        const selected = plan.selected.find((entry) => entry.cell === cellIndex)?.blocks ?? [];
        const wanted = new Set(selected);
        for (let first = 0; first < selected.length; first += 32) {
          const key = await source.activateCellBlocks(
            { ...cell, bounds: [...cell.bounds] },
            selected.slice(first, first + 32),
            scene,
            signal
          );
          attached.push(key);
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
        const blocks = cell.blocks.map((block) => block.index).filter((index) => !wanted.has(index));
        if (blocks.length) remaining.push({ cell: { ...cell, bounds: [...cell.bounds] }, blocks });
      }
    } else {
      for await (const cell of source.cells(signal)) {
        await source.activateCell(cell, scene, signal);
        attached.push(cell.key);
      }
    }
    configureMaterials?.(source.materials);
    const activationReady = performance.now();
    phase("Preparing shared models, materials and resident textures");
    await (prepareScene ? prepareScene(renderer, scene) : renderer.prepare(scene));
    const ready = performance.now();
    return {
      manifest,
      releaseId: source.release.root.releaseId,
      get materials() {
        return source.materials;
      },
      startupEvidence: () => source.startupEvidence(),
      streamNext: async () => {
        if (disposed || streaming) throw new Error("Cooked scene is disposed or already streaming");
        signal.throwIfAborted();
        streaming = true;
        try {
          source.release.prioritizeStartup([]);
          const next = remaining[0];
          if (!next) return false;
          const blocks = next.blocks.slice(0, 8);
          const key = await source.activateCellBlocks(next.cell, blocks, scene, signal);
          attached.push(key);
          next.blocks.splice(0, blocks.length);
          if (!next.blocks.length) remaining.shift();
          configureMaterials?.(source.materials);
          return true;
        } finally {
          streaming = false;
        }
      },
      framing,
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        lifetime.abort(new Error("Cooked scene disposed"));
        for (const key of attached) source.deactivateCell(key);
        const errors: unknown[] = [];
        try {
          await renderer.releaseScene(scene);
        } catch (error) {
          errors.push(error);
        }
        try {
          await source.close();
        } catch (error) {
          errors.push(error);
        }
        if (errors.length) throw new AggregateError(errors, "Cooked scene retirement failed");
      },
      settled: () => {
        if (remaining.length || streaming) throw new Error("Cooked scene membership is not fully streamed");
        return renderer.whenSceneSettled(scene, signal);
      },
      initialization: Object.freeze({
        catalogStartedAtMs: started,
        catalogReadyAtMs: catalogReady,
        navigationTimeOriginMs: performance.timeOrigin,
        cellActivationReadyAtMs: activationReady,
        scenePreparationStartedAtMs: activationReady,
        scenePublicationReadyAtMs: ready,
        bootstrapReadyAtMs: ready,
        textureAliases: source.product.images.length,
        uniqueTextureProducts: source.product.images.length
      })
    };
  } catch (error) {
    lifetime.abort(error);
    for (const key of attached) source.deactivateCell(key);
    const errors: unknown[] = [error];
    try {
      await renderer.releaseScene(scene);
    } catch (retirementError) {
      errors.push(retirementError);
    }
    try {
      await source.close();
    } catch (retirementError) {
      errors.push(retirementError);
    }
    if (errors.length > 1) throw new AggregateError(errors, "Cooked scene loading and cleanup failed");
    throw error;
  }
}
