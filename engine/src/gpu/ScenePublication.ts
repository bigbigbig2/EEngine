import type { ModelInstanceContent } from "../scene/ModelInstance.js";
import type { Scene } from "../scene/Scene.js";
import type { RenderSource, RenderSourceRecords } from "../scene/RenderSource.js";
import type { ModelAsset } from "../assets/ModelAsset.js";
import type { ResidentModelLease, ResidentModelPart } from "./GpuModelResidency.js";
import type {
  GpuRenderWorld,
  PackedScenePatchBatch,
  VirtualGeometrySceneSource,
  VirtualGeometryGeometryProfile
} from "./GpuRenderWorld.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { VirtualGeometryResidency } from "./VirtualGeometryResidency.js";
import { ModelInstance } from "../scene/ModelInstance.js";
import { Mesh } from "../scene/Mesh.js";
import {
  captureRenderSource,
  validatePlacementFlags,
  validatePlacementMatrix
} from "../scene/RenderSource.js";
import { mat4Multiply } from "../core/math/Mat4.js";
import { StandardMaterial } from "../material/StandardMaterial.js";
import { createProceduralModel, proceduralModelKey } from "../assets/geometry-product/ProceduralModel.js";
import { geometryProductWorkload } from "../assets/geometry-product/GeometryProductWorkload.js";
import { GpuModelResidency } from "./GpuModelResidency.js";

interface Placement {
  readonly key: string;
  readonly content: ModelInstanceContent;
  readonly primitives: readonly Primitive[];
  readonly material?: StandardMaterial;
}
interface Primitive {
  readonly id: number;
  readonly geometry: number;
  readonly material: number;
  readonly transform: Float32Array;
  readonly flags: number;
  readonly content?: ModelInstanceContent;
}
interface SourceCursor {
  generation: number;
  revision: number;
  placements: Map<number, Placement>;
}
interface Row {
  readonly key: string;
  readonly placement: Placement;
  readonly primitive: Primitive;
  readonly part: ResidentModelPart;
  readonly localAsset: number;
}
interface Candidate {
  readonly revision: number;
  readonly sources: Map<RenderSource, SourceCursor>;
  readonly nodes: Map<Mesh | ModelInstance, Placement>;
  readonly retained: (() => void)[];
  readonly procedural: Map<string, ModelAsset>;
  release(): void;
}
interface PreparedPublication {
  readonly source: VirtualGeometrySceneSource;
  readonly retained: Int32Array;
  isCurrent(): boolean;
  commitEmpty(retirement: Promise<void>): void;
  commit(command: GPUCommandContext, retirement?: Promise<void>): void;
}
const DEFAULT_FLAGS = 7;
const EMPTY_PROFILE: VirtualGeometryGeometryProfile = Object.freeze({
  hasAuthoredVertexColor: false,
  hasUv0: false,
  hasUv1: false,
  hasUv2: false,
  hasNormal: true,
  hasTangent: false
});
/** CPU truth/cursors for exactly one Scene. Content residency is device-shared;
 * membership, placement keys and committed motion remain world-local. */
export class ScenePublication {
  readonly scene: Scene;
  private readonly content: GpuModelResidency;
  private revision = -1;
  private sources = new Map<RenderSource, SourceCursor>();
  private nodes = new Map<Mesh | ModelInstance, Placement>();
  private procedural = new Map<string, ModelAsset>();
  private leases = new Map<object, ResidentModelLease>();
  private rows: Row[] = [];
  private rowByKey = new Map<string, number>();
  private readonly unsettledMotion = new Map<string, number>();
  private readonly namespaces = new WeakMap<object, number>();
  private namespace = 0;
  private contentRevisions = new Map<object, number>();
  private disposed = false;
  private candidate: Candidate | undefined;
  private pending = false;
  private failure: unknown;
  private fields: { batch: PackedScenePatchBatch; commit(): void } | undefined;
  private readonly materialShapes = new Map<StandardMaterial, readonly unknown[]>();
  constructor(scene: Scene, content: GpuModelResidency) {
    this.scene = scene;
    this.content = content;
  }
  get error() {
    return this.failure ?? [...this.leases.values()].find((lease) => lease.error !== undefined)?.error;
  }
  fail(error: unknown, fence: Promise<void> = Promise.resolve()): void {
    this.failure = error;
    this.candidate?.release();
    this.candidate = undefined;
    for (const [identity, lease] of this.leases) {
      if (!this.contentRevisions.has(identity)) {
        this.leases.delete(identity);
        void lease.release(fence).catch((releaseError) => {
          this.failure = new AggregateError([error, releaseError], "Scene candidate and retirement failed");
        });
      }
    }
  }
  get preparing() {
    return this.pending;
  }
  /** Device recovery retains CPU source leases, not physical GPU checkpoints. */
  retainContent(): () => void {
    const retained = [...this.procedural.values()].map((asset) => asset._renderContent.retain());
    return () => {
      for (const release of retained.splice(0)) {
        release();
      }
    };
  }
  get dirty() {
    return (
      this.revision !== this.scene.changeRevision ||
      this.scene.sources.some((source) => {
        const cursor = this.sources.get(source);
        return !cursor || cursor.generation !== source.generation || cursor.revision !== source.revision;
      }) ||
      [...this.leases].some(([id, lease]) => lease.revision !== this.contentRevisions.get(id))
    );
  }
  get products() {
    const result = new Set<VirtualGeometryResidency>();
    for (const row of this.rows) {
      result.add(row.part.shard.residency);
    }
    return [...result];
  }
  /** A structural candidate must not consume authoring journals in old-world
   * frames. Its committed motion can still settle after the first sample. */
  capturePublishedMotion(frameId: number): void {
    const indices: number[] = [];
    const transforms: number[] = [];
    const settled: [string, number][] = [];
    for (const [key, changedFrame] of this.unsettledMotion) {
      if (changedFrame === frameId) {
        continue;
      }
      const index = this.rowByKey.get(key)!;
      indices.push(index);
      for (const value of this.rows[index]!.primitive.transform) {
        transforms.push(value);
      }
      settled.push([key, changedFrame]);
    }
    this.fields = {
      batch: {
        frameId,
        transforms: indices.length
          ? { indices: Uint32Array.from(indices), transforms: Float32Array.from(transforms) }
          : undefined
      },
      commit: () => {
        for (const [key, changedFrame] of settled) {
          if (this.unsettledMotion.get(key) === changedFrame) {
            this.unsettledMotion.delete(key);
          }
        }
      }
    };
  }
  /** Hot path reads only journal deltas. New identities/content/visibility
   * changes go through cold preparation; no source snapshot or recook on move. */
  captureFields(frameId: number): boolean {
    this.fields = undefined;
    const liveSources = this.scene.sources;
    if (liveSources.length !== this.sources.size) {
      return false;
    }
    for (const [material, shape] of this.materialShapes) {
      const next = materialShape(material);
      if (next.some((value, i) => value !== shape[i]!)) {
        return false;
      }
    }
    const change = this.scene.changesSince(this.revision);
    if (change.fullResyncRequired || change.instanceStructureChanged || change.changedMeshMaterials.length) {
      return false;
    }
    if ([...this.leases].some(([id, lease]) => lease.revision !== this.contentRevisions.get(id))) {
      return false;
    }
    const updates: { cursor: SourceCursor; revision: number; values: Map<number, Placement> }[] = [];
    const nodeUpdates = new Map<Mesh | ModelInstance, Placement>();
    const changedPlacements: Placement[] = [];
    for (const source of liveSources) {
      if (
        source.disposed ||
        !Number.isSafeInteger(source.generation) ||
        source.generation < 0 ||
        !Number.isSafeInteger(source.revision) ||
        source.revision < 0
      ) {
        throw new Error("Render source has an invalid current lifetime or revision");
      }
      const cursor = this.sources.get(source);
      if (!cursor || cursor.generation !== source.generation) {
        return false;
      }
      if (cursor.revision === source.revision) {
        continue;
      }
      const delta = source.changesSince(cursor.revision);
      if (
        delta.kind !== "delta" ||
        delta.removed.length ||
        delta.fromRevision !== cursor.revision ||
        delta.generation !== source.generation ||
        delta.revision !== source.revision
      ) {
        return false;
      }
      const values = this.sourcePlacements(
        this.prefix(source) + ":" + source.generation,
        delta.upserts,
        () => {}
      );
      for (const [id, value] of values) {
        const old = cursor.placements.get(id);
        if (
          !old ||
          old.content.identity !== value.content.identity ||
          old.primitives.length !== value.primitives.length ||
          old.primitives.some(
            (p, i) =>
              p.geometry !== value.primitives[i]!.geometry ||
              p.material !== value.primitives[i]!.material ||
              (p.flags & 1) !== (value.primitives[i]!.flags & 1)
          )
        ) {
          return false;
        }
        changedPlacements.push(value);
      }
      updates.push({ cursor, revision: delta.revision, values });
    }
    const changedNodes = new Set<Mesh | ModelInstance>();
    for (const { node } of change.transformedNodes) {
      if (node instanceof Mesh || node instanceof ModelInstance) {
        changedNodes.add(node);
      }
    }
    for (const mesh of change.changedMeshShadowSemantics) {
      changedNodes.add(mesh);
    }
    for (const node of changedNodes) {
      const old = this.nodes.get(node);
      if (!old) {
        return false;
      }
      let next;
      if (node instanceof Mesh) {
        if (old.material !== node.material) {
          return false;
        }
        next = {
          ...old,
          primitives: [
            {
              ...old.primitives[0]!,
              transform: Float32Array.from(node.worldMatrix),
              flags: 1 | (node.castShadow ? 2 : 0) | (node.receiveShadow ? 4 : 0)
            }
          ]
        };
      } else {
        const primitives: Primitive[] = [];
        node.forEachPrimitive((geometry, material, transform, _nodeId, id, flags) =>
          primitives.push({
            id,
            geometry,
            material,
            transform: transform.slice(),
            flags,
            content: node._primitiveRenderContent(id, material)
          })
        );
        if (
          primitives.length !== old.primitives.length ||
          primitives.some(
            (p, i) =>
              p.id !== old.primitives[i]!.id ||
              p.geometry !== old.primitives[i]!.geometry ||
              p.material !== old.primitives[i]!.material ||
              p.content?.identity !== old.primitives[i]!.content?.identity
          )
        ) {
          return false;
        }
        next = { ...old, primitives };
      }
      nodeUpdates.set(node, next);
      changedPlacements.push(next);
    }
    const indices = [],
      transforms = [],
      flagIndices = [],
      flags = [];
    const rowUpdates = new Map<number, Row>();
    const moved = new Set<string>();
    for (const placement of changedPlacements) {
      for (const primitive of placement.primitives) {
        const lease = this.leases.get((primitive.content ?? placement.content).identity)!;
        for (const part of lease.parts) {
          if (!(primitive.flags & 1)) {
            continue;
          }
          for (let asset = 0; asset < part.geometryIndices.length; asset++) {
            if (part.geometryIndices[asset]! !== primitive.geometry) {
              continue;
            }
            const key = `${placement.key}:${primitive.id}:${part.shard.productTableSlot}:${part.shard.productGeneration}:${asset}`;
            const at = this.rowByKey.get(key);
            if (at === undefined) {
              return false;
            }
            const old = this.rows[at]!;
            if (primitive.transform.some((v, i) => v !== old.primitive.transform[i]!)) {
              indices.push(at);
              moved.add(key);
              for (const v of primitive.transform) {
                transforms.push(v);
              }
            }
            if (primitive.flags !== old.primitive.flags) {
              flagIndices.push(at);
              flags.push(primitive.flags);
            }
            rowUpdates.set(at, { ...old, placement, primitive });
          }
        }
      }
    }
    const settled: string[] = [];
    for (const [key, changedFrame] of this.unsettledMotion) {
      if (changedFrame !== frameId && !moved.has(key)) {
        const at = this.rowByKey.get(key)!;
        indices.push(at);
        for (const value of this.rows[at]!.primitive.transform) {
          transforms.push(value);
        }
        settled.push(key);
      }
    }
    const batch = {
      frameId,
      transforms: indices.length
        ? { indices: Uint32Array.from(indices), transforms: Float32Array.from(transforms) }
        : undefined,
      visibility: flagIndices.length
        ? { indices: Uint32Array.from(flagIndices), flags: Uint32Array.from(flags) }
        : undefined
    };
    this.fields = {
      batch,
      commit: () => {
        for (const key of settled) {
          this.unsettledMotion.delete(key);
        }
        for (const key of moved) {
          this.unsettledMotion.set(key, frameId);
        }
        this.revision = change.revision;
        for (const update of updates) {
          update.cursor.revision = update.revision;
          for (const [id, value] of update.values) {
            update.cursor.placements.set(id, value);
          }
        }
        for (const [node, value] of nodeUpdates) {
          this.nodes.set(node, value);
        }
        for (const [at, row] of rowUpdates) {
          this.rows[at] = row;
        }
      }
    };
    return true;
  }
  encodeFields(world: GpuRenderWorld, command: GPUCommandContext) {
    const fields = this.fields;
    if (!fields) {
      return null;
    }
    this.fields = undefined;
    world.queuePatch(this.scene, fields.batch);
    const result = world.encodePendingPatch(this.scene, command);
    command.observeSubmission({
      submitted: () => fields.commit(),
      aborted: () => {},
      failed: (error) => {
        this.failure = error;
      }
    });
    return result;
  }
  private prefix(owner: object): string {
    let id = this.namespaces.get(owner);
    if (id === undefined) {
      if (this.namespace === Number.MAX_SAFE_INTEGER) {
        throw new RangeError("Scene source namespace exhausted");
      }
      id = ++this.namespace;
      this.namespaces.set(owner, id);
    }
    return String(id);
  }
  /** All arrays, material/content references are captured before the first await. */
  private capture(): Candidate {
    this.scene.updateMatrices();
    const changes = this.scene.changesSince(this.revision);
    const sources = new Map<RenderSource, SourceCursor>();
    const nodes = new Map(this.nodes);
    const retained: (() => void)[] = [];
    const procedural = new Map<string, ModelAsset>();
    const pinned = new Set<object>();
    const retain = (value: ModelInstanceContent) => {
      if (!pinned.has(value.identity)) {
        pinned.add(value.identity);
        retained.push(value.retain());
      }
    };
    const candidate: Candidate = {
      revision: changes.revision,
      sources,
      nodes,
      retained,
      procedural,
      release: () => {
        for (const release of retained.splice(0)) {
          release();
        }
      }
    };
    try {
      const liveSources = this.scene.sources;
      for (const source of liveSources) {
        const old = this.sources.get(source);
        const prefix = this.prefix(source) + ":" + source.generation;
        let placements: Map<number, Placement>;
        if (!old || old.generation !== source.generation) {
          const capture = captureRenderSource(source);
          retained.push(capture.release);
          placements = this.sourcePlacements(prefix, capture.snapshot, retain);
          sources.set(source, {
            generation: capture.snapshot.generation,
            revision: capture.snapshot.revision,
            placements
          });
        } else if (old.revision === source.revision) {
          sources.set(source, old);
          for (const placement of old.placements.values()) {
            retain(placement.content);
          }
        } else {
          const delta = source.changesSince(old.revision);
          if (delta.kind === "snapshot-required") {
            const capture = captureRenderSource(source);
            retained.push(capture.release);
            placements = this.sourcePlacements(prefix, capture.snapshot, retain);
            sources.set(source, {
              generation: capture.snapshot.generation,
              revision: capture.snapshot.revision,
              placements
            });
          } else {
            if (
              delta.fromRevision !== old.revision ||
              delta.generation !== source.generation ||
              delta.revision !== source.revision
            ) {
              throw new Error("Render source delta changed during capture");
            }
            placements = new Map(old.placements);
            for (const id of delta.removed) {
              if (!Number.isSafeInteger(id) || id < 0) {
                throw new Error("Invalid removed placement identity");
              }
              placements.delete(id);
            }
            for (const [id, placement] of this.sourcePlacements(prefix, delta.upserts, retain)) {
              placements.set(id, placement);
            }
            sources.set(source, { generation: delta.generation, revision: delta.revision, placements });
            for (const placement of placements.values()) {
              retain(placement.content);
            }
          }
        }
      }
      const all = changes.instanceStructureChanged || changes.fullResyncRequired || this.revision < 0;
      const changed = new Set<Mesh | ModelInstance>();
      if (all) {
        nodes.clear();
        for (const node of this.scene.instances.nodes) {
          if (node instanceof Mesh || node instanceof ModelInstance) {
            changed.add(node);
          }
        }
      } else {
        for (const { node } of changes.transformedNodes) {
          if (node instanceof Mesh || node instanceof ModelInstance) {
            changed.add(node);
          }
        }
        for (const mesh of [
          ...changes.changedMeshBounds,
          ...changes.changedMeshMaterials,
          ...changes.changedMeshShadowSemantics
        ]) {
          changed.add(mesh);
        }
        for (const [node, placement] of nodes) {
          if (node instanceof Mesh && placement.material && this.materialShapes.has(placement.material)) {
            const shape = this.materialShapes.get(placement.material)!;
            if (materialShape(placement.material).some((value, i) => value !== shape[i]!)) {
              changed.add(node);
            }
          }
        }
      }
      for (const node of changed) {
        const key = this.prefix(node);
        if (node instanceof ModelInstance) {
          const content = node._renderContent;
          retain(content);
          const primitives: Primitive[] = [];
          node.forEachPrimitive((geometry, material, transform, _nodeId, id, flags) => {
            const primitiveContent = node._primitiveRenderContent(id, material);
            retain(primitiveContent);
            primitives.push({
              id,
              geometry,
              material,
              transform: transform.slice(),
              flags,
              content: primitiveContent
            });
          });
          nodes.set(node, { key, content, primitives });
        } else {
          const material = node.material;
          if (!(material instanceof StandardMaterial)) {
            throw new TypeError("Mesh requires a StandardMaterial");
          }
          const contentKey = proceduralModelKey(node.geometry, material);
          let asset = this.procedural.get(contentKey) ?? procedural.get(contentKey);
          if (!asset) {
            asset = createProceduralModel(node.geometry, material);
            retained.push(() => asset!.release());
          }
          procedural.set(contentKey, asset);
          const content = asset._renderContent;
          retain(content);
          nodes.set(node, {
            key,
            content,
            material,
            primitives: [
              {
                id: 0,
                geometry: 0,
                material: 0,
                transform: Float32Array.from(node.worldMatrix),
                flags: 1 | (node.castShadow ? 2 : 0) | (node.receiveShadow ? 4 : 0)
              }
            ]
          });
        }
      }
      for (const placement of nodes.values()) {
        retain(placement.content);
        for (const primitive of placement.primitives) {
          if (primitive.content) {
            retain(primitive.content);
          }
        }
      }
      return candidate;
    } catch (error) {
      candidate.release();
      throw error;
    }
  }
  private sourcePlacements(
    prefix: string,
    records: RenderSourceRecords,
    retain: (content: ModelInstanceContent) => void
  ): Map<number, Placement> {
    if (
      !(records.ids instanceof Float64Array) ||
      !(records.modelIndices instanceof Uint32Array) ||
      !(records.transforms instanceof Float32Array) ||
      !(records.flags instanceof Uint32Array) ||
      records.modelIndices.length !== records.ids.length ||
      records.flags.length !== records.ids.length ||
      records.transforms.length !== records.ids.length * 16
    ) {
      throw new Error("Invalid render source columns");
    }
    const placements = new Map<number, Placement>();
    for (let i = 0; i < records.ids.length; i++) {
      const id = records.ids[i]!;
      if (!Number.isSafeInteger(id) || id < 0 || placements.has(id)) {
        throw new Error("Invalid placement identity");
      }
      validatePlacementMatrix(records.transforms, i * 16);
      validatePlacementFlags(records.flags[i]!);
      const content = records.models[records.modelIndices[i]!]!._renderContent;
      retain(content);
      const definition = content.definition;
      const root = records.transforms.subarray(i * 16, i * 16 + 16);
      const primitives = definition.primitives.map((primitive, ordinal) => ({
        id: ordinal,
        geometry: primitive.geometryIndex,
        material: primitive.materialSlot,
        flags: records.flags[i]! & (primitive.flags ?? DEFAULT_FLAGS),
        transform: mat4Multiply(
          new Float32Array(16),
          root,
          mat4Multiply(
            new Float32Array(16),
            definition.node(primitive.nodeId).defaultWorldMatrix,
            primitive.localMatrix
          )
        )
      }));
      placements.set(id, { key: `${prefix}:${id}`, content, primitives });
    }
    return placements;
  }
  /** Preparation does not acknowledge source journals or change membership. */
  async prepare(metadataOnly = false): Promise<void> {
    if (this.disposed || this.pending) {
      throw new Error("Scene publication is disposed or already preparing");
    }
    this.pending = true;
    this.failure = undefined;
    this.candidate?.release();
    try {
      this.candidate = this.capture();
      const wanted = new Map<object, ModelInstanceContent>();
      for (const content of this.contents(this.candidate)) {
        wanted.set(content.identity, content);
      }
      for (const [identity, content] of wanted) {
        if (!this.leases.has(identity)) {
          this.leases.set(identity, this.content.acquire(content));
        }
      }
      await Promise.all(
        [...wanted.keys()].map((identity) =>
          metadataOnly ? this.leases.get(identity)!.metadataReady : this.leases.get(identity)!.ready
        )
      );
      if (this.disposed) {
        throw new Error("Scene was released during preparation");
      }
      // Streaming frontiers normally stay immutable until publication. Avoid
      // traversing/retaining the same world a second time in that common case.
      if (this.isCurrent(this.candidate)) {
        return;
      }
      // Merge actual authoring edits without cancelling shared content work.
      const latest = this.capture();
      this.candidate.release();
      this.candidate = latest;
      for (const content of this.contents(latest)) {
        if (!this.leases.has(content.identity)) {
          this.leases.set(content.identity, this.content.acquire(content));
        }
      }
      await Promise.all(
        [...this.contents(latest)].map((content) =>
          metadataOnly
            ? this.leases.get(content.identity)!.metadataReady
            : this.leases.get(content.identity)!.ready
        )
      );
    } catch (error) {
      this.fail(error);
      throw error;
    } finally {
      this.pending = false;
    }
  }
  async whenContentReady(): Promise<void> {
    await Promise.all([...this.leases.values()].map((lease) => lease.ready));
  }
  private *placements(candidate: Candidate): Iterable<Placement> {
    yield* candidate.nodes.values();
    for (const source of candidate.sources.values()) {
      yield* source.placements.values();
    }
  }
  private *contents(candidate: Candidate): Iterable<ModelInstanceContent> {
    for (const placement of this.placements(candidate)) {
      for (const primitive of placement.primitives) {
        yield primitive.content ?? placement.content;
      }
    }
  }
  private isCurrent(candidate: Candidate): boolean {
    return (
      !this.disposed &&
      !this.scene.disposed &&
      this.scene.changeRevision === candidate.revision &&
      this.scene.sources.length === candidate.sources.size &&
      this.scene.sources.every((source) => {
        const cursor = candidate.sources.get(source);
        return (
          cursor &&
          !source.disposed &&
          cursor.generation === source.generation &&
          cursor.revision === source.revision
        );
      })
    );
  }

  /** Complete immutable columns feed the existing sparse GPU reconcile. Yield
   * CPU construction while the committed world keeps drawing between slices. */
  async build(frameId: () => number): Promise<PreparedPublication> {
    const candidate = this.candidate;
    if (!candidate || this.pending || this.disposed) {
      throw new Error("Scene publication is not prepared");
    }
    const rows: Row[] = [];
    const contentRevisions = new Map([...this.leases].map(([id, lease]) => [id, lease.revision]));
    const profiles: VirtualGeometryGeometryProfile[] = [];
    const materials: StandardMaterial[] = [];
    const materialIndices = new Map<StandardMaterial, number>();
    const retained = [];
    const profiledParts = new Set<ResidentModelPart>();
    let sliceAt = performance.now();
    let visited = 0;
    let maxDepth = 0,
      traversal = 0,
      visible = 0,
      raster = 0;
    for (const placement of this.placements(candidate)) {
      for (const primitive of placement.primitives) {
        const lease = this.leases.get((primitive.content ?? placement.content).identity)!;
        for (const part of lease.parts) {
          const workload = geometryProductWorkload(part.shard.descriptor);
          if (!profiledParts.has(part)) {
            profiledParts.add(part);
            for (let asset = 0; asset < part.shard.assetCount; asset++) {
              profiles[part.shard.assetReferenceBegin + asset] = part.appearance.profiles[asset]!;
            }
          }
          if ((primitive.flags & 1) === 0) {
            continue;
          }
          for (let asset = 0; asset < part.geometryIndices.length; asset++) {
            if (part.geometryIndices[asset]! !== primitive.geometry) {
              continue;
            }
            const key = `${placement.key}:${primitive.id}:${part.shard.productTableSlot}:${part.shard.productGeneration}:${asset}`;
            rows.push({ key, placement, primitive, part, localAsset: asset });
            retained.push(this.rowByKey.get(key) ?? -1);
            const work = workload.assets[asset]!;
            maxDepth = Math.max(maxDepth, work.maxDepth);
            traversal += work.maxFrontier;
            visible += work.visibleGroups;
            raster += work.meshlets;
            const material = placement.material ?? part.appearance.materials[primitive.material]!;
            if (!material) {
              throw new Error("Model primitive references an unavailable material slot");
            }
            if (!materialIndices.has(material)) {
              materialIndices.set(material, materials.length);
              materials.push(material);
            }
          }
        }
        if (++visited % 128 === 0 && performance.now() - sliceAt >= 2) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          sliceAt = performance.now();
          if (this.disposed) {
            throw new Error("Scene was released during publication construction");
          }
        }
      }
    }
    // Keep existing compact ordinals where possible. Only tail survivors or
    // new rows fill removed holes; a middle unload must not shift the world.
    const ordered = new Array<Row>(rows.length);
    const displaced: Row[] = [];
    for (const row of rows) {
      const prior = this.rowByKey.get(row.key);
      if (prior !== undefined && prior < ordered.length) {
        ordered[prior] = row;
      } else {
        displaced.push(row);
      }
    }
    let displacedIndex = 0;
    for (let i = 0; i < ordered.length; i++) {
      rows[i] = ordered[i] ?? displaced[displacedIndex++]!;
      retained[i] = this.rowByKey.get(rows[i]!.key) ?? -1;
    }
    for (let i = 0; i < profiles.length; i++) {
      profiles[i] ??= EMPTY_PROFILE;
    }
    const count = rows.length;
    const geometryIndices = new Uint32Array(count),
      productTableSlots = new Uint32Array(count),
      productGenerations = new Uint32Array(count),
      instanceMaterials = new Uint32Array(count),
      currentTransforms = new Float32Array(count * 16),
      flags = new Uint32Array(count),
      boundsSpheres = new Float32Array(count * 4),
      boundsMin = new Float32Array(count * 3),
      boundsMax = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const row = rows[i]!,
        shard = row.part.shard;
      geometryIndices[i] = shard.assetReferenceBegin + row.localAsset;
      productTableSlots[i] = shard.productTableSlot;
      productGenerations[i] = shard.productGeneration;
      instanceMaterials[i] = materialIndices.get(
        row.placement.material ?? row.part.appearance.materials[row.primitive.material]!
      )!;
      currentTransforms.set(row.primitive.transform, i * 16);
      flags[i] = row.primitive.flags;
      const record = new DataView(
        shard.descriptor.assetRecords.buffer,
        shard.descriptor.assetRecords.byteOffset + row.localAsset * 128,
        128
      );
      for (let k = 0; k < 4; k++) {
        boundsSpheres[i * 4 + k] = record.getFloat32(32 + k * 4, true);
      }
      for (let k = 0; k < 3; k++) {
        boundsMin[i * 3 + k] = record.getFloat32(48 + k * 4, true);
        boundsMax[i * 3 + k] = record.getFloat32(60 + k * 4, true);
      }
      if (i % 128 === 127 && performance.now() - sliceAt >= 2) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        sliceAt = performance.now();
        if (this.disposed) {
          throw new Error("Scene was released during publication construction");
        }
      }
    }
    const source: VirtualGeometrySceneSource = {
      count,
      materials,
      geometryProfiles: profiles,
      assetCount: profiles.length,
      hierarchyMaxDepth: maxDepth,
      hierarchyTraversalCapacity: Math.max(1, traversal),
      hierarchyVisibleClusterCapacity: Math.max(1, visible),
      hierarchyRasterWorkCapacity: Math.max(1, raster),
      geometryIndices,
      materialIndices: instanceMaterials,
      currentTransforms,
      productTableSlots,
      productGenerations,
      flags,
      boundsSpheres,
      boundsMin,
      boundsMax
    };
    const publish = (fence: Promise<void>) => {
      const liveKeys = new Set(rows.map((row) => row.key));
      for (const key of this.unsettledMotion.keys()) {
        if (!liveKeys.has(key)) {
          this.unsettledMotion.delete(key);
        }
      }
      for (const row of rows) {
        const old = this.rowByKey.get(row.key);
        if (
          old === undefined ||
          row.primitive.transform.some((v, i) => v !== this.rows[old]!.primitive.transform[i])
        ) {
          this.unsettledMotion.set(row.key, frameId());
        }
      }
      this.revision = candidate.revision;
      this.nodes = candidate.nodes;
      this.sources = candidate.sources;
      this.rows = rows;
      this.materialShapes.clear();
      for (const material of materials) {
        this.materialShapes.set(material, materialShape(material));
      }
      this.rowByKey = new Map(rows.map((row, index) => [row.key, index]));
      this.contentRevisions = contentRevisions;
      for (const [id, lease] of this.leases) {
        lease.publish(contentRevisions.get(id)!, fence);
      }
      const used = new Set([...this.contents(candidate)].map((content) => content.identity));
      for (const [key, asset] of candidate.procedural) {
        if (!this.procedural.has(key)) {
          this.procedural.set(key, asset.acquire());
        }
      }
      for (const [key, asset] of this.procedural) {
        if (!used.has(asset._contentIdentity)) {
          this.procedural.delete(key);
          asset.release();
        }
      }
      for (const [id, lease] of this.leases) {
        if (!used.has(id)) {
          this.leases.delete(id);
          void lease.release(fence).catch((error) => {
            this.failure = error;
          });
        }
      }
      candidate.release();
      if (this.candidate === candidate) {
        this.candidate = undefined;
      }
    };
    return {
      source,
      retained: Int32Array.from(retained),
      isCurrent: () =>
        this.isCurrent(candidate) &&
        [...this.leases].every(([id, lease]) => lease.revision === contentRevisions.get(id)),
      commitEmpty: (retirement) => {
        if (source.count) {
          throw new Error("Nonempty publication requires a GPU transaction");
        }
        publish(retirement);
      },
      commit: (command, retirement = command.gpuDone) => {
        command.observeSubmission({
          submitted: () => {
            publish(retirement);
          },
          aborted: () => {
            candidate.release();
            if (this.candidate === candidate) {
              this.candidate = undefined;
            }
          },
          failed: (error) => {
            this.failure = error;
          }
        });
      }
    };
  }
  async dispose(fence: Promise<void>): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.candidate?.release();
    this.candidate = undefined;
    const leases = [...this.leases.values()];
    this.leases.clear();
    this.nodes.clear();
    this.sources.clear();
    this.rows = [];
    this.rowByKey.clear();
    this.unsettledMotion.clear();
    for (const asset of this.procedural.values()) {
      asset.release();
    }
    this.procedural.clear();
    await Promise.all(leases.map((lease) => lease.release(fence)));
  }
}
function materialShape(material: StandardMaterial): readonly unknown[] {
  const roles = [
    "base_color",
    "normal",
    "orm",
    "occlusion",
    "emissive",
    "specular",
    "specular_color",
    "clearcoat",
    "clearcoat_roughness",
    "clearcoat_normal"
  ] as const;
  return [
    material.appearance_definition,
    material.is_unlit,
    material.clearcoat_factor > 0,
    material.transparency_mode,
    material.draw_side,
    material.texture_albedo,
    material.texture_normal,
    material.texture_orm,
    material.texture_occlusion,
    material.texture_emissive,
    material.texture_specular,
    material.texture_specular_color,
    material.texture_clearcoat,
    material.texture_clearcoat_roughness,
    material.texture_clearcoat_normal,
    ...roles.flatMap((role) => [
      material[`${role}_uv_set`]!,
      ...material[`${role}_uv_scale`]!,
      ...material[`${role}_uv_offset`],
      material[`${role}_uv_rotation`]
    ]),
    ...material.textures.flatMap((texture) => [
      texture.image,
      texture.image_source,
      texture.flags,
      texture.minFilter,
      texture.magFilter,
      texture.mipmapFilter,
      texture.wrapS,
      texture.wrapT,
      texture.wrapR,
      texture.dimensions,
      texture.mipmapGenerationFilter,
      texture.image?.color_space
    ])
  ];
}
