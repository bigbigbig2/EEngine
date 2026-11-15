import type { ReleaseLocator } from "./ReleaseLocator.js";

export interface ReleaseStartupIndex {
  readonly schema: "eengine-release-startup-v1";
  readonly scene: string;
  readonly cells: readonly {
    readonly key: string;
    readonly blob: string;
    readonly count: number;
    readonly bounds: readonly number[];
    readonly blocks: readonly {
      readonly index: number;
      readonly model: number;
      readonly bounds: readonly number[];
      readonly dependencies: readonly string[];
    }[];
  }[];
  readonly locations: readonly ReleaseLocator[];
  readonly modelPayloads: readonly (readonly string[])[];
}

export interface ReleaseStartupPlan {
  readonly scene: string;
  readonly cells: ReleaseStartupIndex["cells"];
  readonly selected: readonly { readonly cell: number; readonly blocks: readonly number[] }[];
  readonly dependencies: readonly string[];
  readonly locations: readonly ReleaseLocator[];
  readonly totalBlocks: number;
  readonly selectedBlocks: number;
  readonly payloadDependencies: readonly string[];
}

export interface ReleaseStartupTask {
  readonly version: 14;
  readonly kind: "release-startup";
  readonly session: string;
  readonly task: number;
  readonly bytes: ArrayBuffer;
  readonly identity: string;
  readonly scene: string;
  readonly frustum: readonly number[];
  readonly marginMeters: number;
}

export type ReleaseStartupResult = Pick<ReleaseStartupTask, "version" | "kind" | "session" | "task"> &
  (
    | { readonly ok: true; readonly plan: ReleaseStartupPlan }
    | { readonly ok: false; readonly message: string }
  );

export function planReleaseStartup(
  index: ReleaseStartupIndex,
  frustum: readonly number[],
  margin: number,
): ReleaseStartupPlan {
  const hash = /^[a-f0-9]{64}$/;
  if (
    !index ||
    index.schema !== "eengine-release-startup-v1" ||
    !hash.test(index.scene) ||
    !Array.isArray(index.cells) ||
    index.cells.length > 65536 ||
    !Array.isArray(index.locations) ||
    index.locations.length > 65536 ||
    !Array.isArray(index.modelPayloads) ||
    index.modelPayloads.length > 65536 ||
    frustum.length !== 24 ||
    !frustum.every(Number.isFinite) ||
    !Number.isFinite(margin) ||
    margin < 0
  ) {
    throw new Error("Invalid release startup index/view capacity");
  }
  const intersects = (bounds: readonly number[]) => {
    if (
      !Array.isArray(bounds) ||
      bounds.length !== 6 ||
      !bounds.every(Number.isFinite) ||
      bounds.slice(0, 3).some((value, axis) => value > bounds[axis + 3]!)
    ) {
      throw new Error("Invalid startup block bounds");
    }
    for (let plane = 0; plane < 24; plane += 4) {
      const distance =
        frustum[plane + 3]! +
        [0, 1, 2].reduce((sum, axis) => {
          const normal = frustum[plane + axis]!;
          return sum + normal * bounds[normal >= 0 ? axis + 3 : axis]!;
        }, 0);
      const normalLength = Math.hypot(frustum[plane]!, frustum[plane + 1]!, frustum[plane + 2]!);
      if (distance < -margin * normalLength) {
        return false;
      }
    }
    return true;
  };
  const dependencies = new Set<string>();
  const payloadDependencies = new Set<string>();
  const selected: { cell: number; blocks: number[] }[] = [];
  let totalBlocks = 0;
  let selectedBlocks = 0;
  const keys = new Set<string>();
  const locations = new Set<string>();
  for (const location of index.locations) {
    if (
      !location ||
      !hash.test(location.id) ||
      locations.has(location.id) ||
      !Number.isSafeInteger(location.bytes) ||
      location.bytes < 1 ||
      location.bytes > 64 * 1024 ** 2 ||
      typeof location.uri !== "string" ||
      /[\\?#:]|^\//.test(location.uri) ||
      location.uri.split("/").some((part: string) => !part || part === "." || part === "..") ||
      typeof location.offset !== "string" ||
      !/^\d+$/.test(location.offset) ||
      typeof location.objectBytes !== "string" ||
      !/^\d+$/.test(location.objectBytes) ||
      BigInt(location.offset) + BigInt(location.bytes) > BigInt(location.objectBytes)
    ) {
      throw new Error("Invalid startup locator");
    }
    locations.add(location.id);
  }
  let edges = 0;
  for (const payloads of index.modelPayloads) {
    if (!Array.isArray(payloads)) {
      throw new Error("Invalid startup payload table");
    }
    edges += payloads.length;
    if (edges > 1_000_000 || payloads.some((id) => !hash.test(id) || !locations.has(id))) {
      throw new Error("Startup payload dependency missing/oversized");
    }
  }
  index.cells.forEach((cell, cellIndex) => {
    if (
      !cell ||
      typeof cell.key !== "string" ||
      !cell.key ||
      keys.has(cell.key) ||
      !locations.has(cell.blob) ||
      !Array.isArray(cell.blocks) ||
      cell.blocks.length > 65536 ||
      !Number.isSafeInteger(cell.count) ||
      cell.count < 1
    ) {
      throw new Error("Invalid startup cell domain");
    }
    keys.add(cell.key);
    intersects(cell.bounds);
    const blocks: number[] = [];
    cell.blocks.forEach(
      (block: ReleaseStartupIndex["cells"][number]["blocks"][number], blockIndex: number) => {
        if (
          !block ||
          block.index !== blockIndex ||
          !Number.isSafeInteger(block.model) ||
          block.model < 0 ||
          block.model >= index.modelPayloads.length ||
          !Array.isArray(block.dependencies) ||
          block.dependencies.length > 64
        ) {
          throw new Error("Invalid startup block dependencies");
        }
        totalBlocks++;
        edges += block.dependencies.length;
        if (edges > 1_000_000 || block.dependencies.some((id) => !hash.test(id) || !locations.has(id))) {
          throw new Error("Startup metadata dependency missing");
        }
        if (totalBlocks > 65536) {
          throw new RangeError("Startup block capacity exceeded");
        }
        if (intersects(block.bounds)) {
          blocks.push(block.index);
          for (const id of block.dependencies) {
            dependencies.add(id);
          }
          const payloads = index.modelPayloads[block.model];
          if (!payloads) {
            throw new Error("Startup model payload domain missing");
          }
          for (const id of payloads) {
            payloadDependencies.add(id);
          }
        }
      },
    );
    if (blocks.length) {
      selected.push({ cell: cellIndex, blocks });
      selectedBlocks += blocks.length;
    }
  });
  return {
    scene: index.scene,
    cells: index.cells,
    selected,
    dependencies: [...dependencies],
    locations: index.locations,
    totalBlocks,
    selectedBlocks,
    payloadDependencies: [...payloadDependencies],
  };
}
