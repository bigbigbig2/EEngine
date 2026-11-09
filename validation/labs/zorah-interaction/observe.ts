import { Renderer } from "../../../engine/src/index.ts";
import { ScenePublication } from "../../../engine/src/gpu/ScenePublication.ts";
import { GpuModelResidency } from "../../../engine/src/gpu/GpuModelResidency.ts";
import { GeometryProductMultiRuntimeV1 } from "../../../engine/src/gpu/GeometryProductMultiRuntime.ts";
import { VirtualGeometryResidency } from "../../../engine/src/gpu/VirtualGeometryResidency.ts";
import { GeometryProductBytePool } from "../../../engine/src/gpu/GeometryProductBytePool.ts";
import { cookedAssetPreparation } from "../../../engine/src/assets/codec/CookedAssetPreparation.ts";

// Isolated lab observer. Preserve the original Promise and scheduling; attach
// completion listeners without awaiting, retrying or admitting any work.
const active = new Map<number, unknown>();
const totals = new Map<string, { count: number; ms: number; max: number; failed: number }>();
const recent: unknown[] = [];
const owners = new WeakSet<object>();
let sequence = 0;
const observedMethods = new WeakSet<Function>();
function wrap(target: any, name: string, label: string) {
  const original = target[name];
  if (typeof original !== "function") throw new Error(`Observer method missing: ${label}`);
  if (observedMethods.has(original)) return;
  target[name] = function (...args: any[]) {
    const id = ++sequence,
      start = performance.now();
    active.set(id, { id, label, start });
    const finish = (error?: unknown) => {
      active.delete(id);
      const ms = performance.now() - start;
      const total = totals.get(label) ?? { count: 0, ms: 0, max: 0, failed: 0 };
      total.count++;
      total.ms += ms;
      total.max = Math.max(total.max, ms);
      total.failed += Number(error !== undefined);
      totals.set(label, total);
      recent.push({ id, label, start, ms, error: error === undefined ? undefined : String(error) });
      if (recent.length > 100) recent.shift();
    };
    try {
      const result = original.apply(this, args);
      if (result?.then)
        result.then(
          () => finish(),
          (e: unknown) => finish(e),
        );
      else finish();
      return result;
    } catch (e) {
      finish(e);
      throw e;
    }
  };
  observedMethods.add(target[name]);
}
for (const name of [
  "preparePublication",
  "serviceContentCapacityUntil",
  "prepareContentCapacity",
  "waitForPublicationContent",
  "prepareNativeScenePipelines",
  "prepareTextureProducts",
]) {
  wrap(Renderer.prototype, name, `renderer.${name}`);
}
for (const name of ["prepare", "build", "whenContentReady"])
  wrap(ScenePublication.prototype, name, `scene.${name}`);
for (const name of ["consume", "waitForShared"]) wrap(GpuModelResidency.prototype, name, `model.${name}`);
for (const name of ["load", "waitForPublication"])
  wrap(GeometryProductMultiRuntimeV1.prototype, name, `products.${name}`);
for (const name of ["retainAssets", "preparePageForUpload"])
  wrap(VirtualGeometryResidency.prototype, name, `residency.${name}`);
for (const name of ["reserveActivation", "waitForGrowth"])
  wrap(GeometryProductBytePool.prototype, name, `pool.${name}`);
for (const name of ["openGeometryMetadata", "prepareGeometryDescriptor"])
  wrap(cookedAssetPreparation(), name, `worker.${name}`);
(window as any).testTrace = () => ({
  active: [...active.values()],
  totals: Object.fromEntries(totals),
  recent: [...recent],
});
(window as any).testObserveOwner = (owner: any, names: string[], prefix: string) => {
  if (!owner || owners.has(owner)) return;
  owners.add(owner);
  for (const name of names) wrap(owner, name, `${prefix}.${name}`);
};
