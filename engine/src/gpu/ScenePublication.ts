import { GPU_INSTANCE_FLAGS } from "./GpuInstanceAbi.js";
import { shadingGeometryProfileKey } from "./GeometryShadingInputs.js";
import { GeometryPublicationColumns } from "./GeometryPublicationColumns.js";
import type { ModelInstanceContent } from "../scene/ModelInstance.js";
import type { Scene } from "../scene/Scene.js";
import type { RenderSource, RenderSourceRecords } from "../scene/RenderSource.js";
import type { ModelAsset } from "../assets/ModelAsset.js";
import type { ResidentModelLease, ResidentModelPart } from "./GpuModelResidency.js";
import type {
  GpuRenderWorld,
  PackedScenePatchBatch,
  VirtualGeometrySceneSource,
  VirtualGeometryGeometryProfile,
} from "./GpuRenderWorld.js";
import type { GPUCommandContext } from "../framegraph/GPUCommandContext.js";
import type { VirtualGeometryResidency } from "./VirtualGeometryResidency.js";
import { ModelInstance, modelGeometryContent } from "../scene/ModelInstance.js";
import { Mesh } from "../scene/Mesh.js";
import { Geometry } from "../geometry/Geometry.js";
import {
  captureRenderSource,
  validatePlacementFlags,
  validatePlacementMatrix,
} from "../scene/RenderSource.js";
import { mat4Multiply } from "../core/math/Mat4.js";
import { StandardMaterial } from "../material/StandardMaterial.js";
import { TransparencyMode } from "../material/enums.js";
import { createProceduralModel, proceduralModelKey } from "../assets/geometry-product/ProceduralModel.js";
import { geometryProductWorkload } from "../assets/geometry-product/GeometryProductWorkload.js";
import { GpuModelResidency } from "./GpuModelResidency.js";
import type { Texture } from "../texture/Texture.js";
import { publishGeometrySceneDelta, type GeometryRowEdit } from "./GeometrySceneDelta.js";
import { WorldModelDirectory } from "./WorldModelDirectory.js";
import {
  SW_OMM_HEADER_WORDS,
  materialBaseColorUvAffine,
  textureWrapToAddressMode,
  withOpacityMicromapBinding,
  type SparseOpacityMicromapN3
} from "../geometry/SparseOpacityMicromap.js";
import { bytesToHex } from "../assets/GeometryAbiV5.js";
import type {
  SceneAdmissionEvidence,
  SceneStreamingEvidence,
  SceneViewAdmission
} from "./SceneViewAdmission.js";

interface MaterialCapture {
  readonly revision: number;
  readonly textures: ReadonlyMap<Texture, number>;
}

function captureMaterial(material: StandardMaterial): MaterialCapture {
  return {
    revision: material.onStructureChanged.generation,
    textures: new Map(material.textures.map((texture) => [texture, texture.onChanged.generation])),
  };
}

function materialIsCurrent(material: StandardMaterial, capture: MaterialCapture): boolean {
  return (
    material.onStructureChanged.generation === capture.revision &&
    [...capture.textures].every(([texture, revision]) => texture.onChanged.generation === revision)
  );
}

interface Placement {
  readonly key: string;
  readonly content: ModelInstanceContent;
  readonly primitives: readonly Primitive[];
  readonly material?: StandardMaterial;
  readonly source?: RenderSource;
}
interface Primitive {
  readonly id: number;
  readonly geometry: number;
  readonly material: number;
  readonly transform: Float32Array;
  readonly flags: number;
  readonly content?: ModelInstanceContent;
  readonly boundsSphere?: readonly [number, number, number, number];
  readonly impostorLayer?: number;
  readonly impostorBoundsSphere?: readonly [number, number, number, number];
  readonly opacityMicromap?: SparseOpacityMicromapN3;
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
  /** Undefined after content retirement; the authored row identity survives. */
  readonly part?: ResidentModelPart;
  readonly localAsset: number;
  readonly profile: VirtualGeometryGeometryProfile;
  readonly material: StandardMaterial;
}
function authoredRowFlags(row: Row): number {
  return row.primitive.flags;
}
interface Candidate {
  readonly revision: number;
  readonly appearanceRevision: number;
  readonly sources: Map<RenderSource, SourceCursor>;
  readonly sourceRevisions: Map<RenderSource, { readonly generation: number; readonly revision: number }>;
  readonly nodes: Map<Mesh | ModelInstance, Placement>;
  readonly retained: (() => void)[];
  readonly procedural: Map<string, ModelAsset>;
  readonly materials: Map<StandardMaterial, MaterialCapture>;
  readonly directoryEdits: Map<string, Placement | undefined>;
  readonly directoryNodeEdits: Map<Mesh | ModelInstance, Placement | undefined>;
  readonly wanted: Map<object, ModelInstanceContent>;
  readonly admitted: Map<object, ModelInstanceContent>;
  readonly cancel: AbortController;
  released: boolean;
  membershipRevision: number;
  rollbackAuthoring?: () => void;
  rollbackColumns?: () => void;
  rollbackRows?: () => void;
  release(): void;
}
interface PreparedPublication {
  readonly source: VirtualGeometrySceneSource;
  readonly retained: Int32Array;
  isCurrent(): boolean;
  isSuperseded(): boolean;
  commitEmpty(retirement: Promise<void>): void;
  commit(command: GPUCommandContext, retirement?: Promise<void>): void;
}
const DEFAULT_FLAGS = 7;

let deformationAnchorGeometry: Geometry | null = null;
let deformationAnchorMaterial: StandardMaterial | null = null;

function obtainDeformationAnchor(): { readonly geometry: Geometry; readonly material: StandardMaterial } {
  if (deformationAnchorGeometry === null || deformationAnchorMaterial === null) {
    deformationAnchorGeometry = new Geometry({
      sourceId: "ScenePublication/deformation-world-anchor",
      indices: new Uint32Array([0, 1, 2]),
      attributes: [
        {
          semantic: "position",
          componentCount: 3,
          normalized: false,
          data: new Float32Array([0, 0, 0, 1e-5, 0, 0, 0, 0, 1e-5])
        },
        {
          semantic: "normal",
          componentCount: 3,
          normalized: false,
          data: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0])
        }
      ],
      materialRanges: [{ firstTriangle: 0, triangleCount: 1, materialId: 0, alphaMode: "opaque", doubleSided: false }]
    });
    deformationAnchorMaterial = new StandardMaterial();
  }
  return { geometry: deformationAnchorGeometry, material: deformationAnchorMaterial };
}

/**
 * Validates and stamps a candidate `SparseOpacityMicromapN3` for one published scene instance (R1.07).
 * Rejects triangle-count mismatches, wrong productId/assetId/generation bindings, non-MASK materials,
 * and standard-material cutoff/UV/wrap/affine drift so wrong mappings never cause false skips.
 */
function resolveVerifiedInstanceOmm(
  row: Row,
  geometryIndex: number
): { readonly omm?: SparseOpacityMicromapN3; readonly rejected: boolean } {
  // Coverage is authored for a primitive/asset UV chart, never for material identity alone.
  // A material can be shared by two equal-triangle-count but different geometries.
  const candidate = row.primitive.opacityMicromap ?? row.part?.appearance.opacityMicromaps?.[row.localAsset];
  if (candidate === undefined || candidate.packedWords.length === 0) {
    return { rejected: (row.material.opacity_micromap?.packedWords.length ?? 0) > 0 };
  }
  if (row.part === undefined || row.material.transparency_mode !== TransparencyMode.AlphaTested) {
    return { rejected: true };
  }
  const shard = row.part.shard;
  const assetOffset = row.localAsset * 128;
  const assetRecords = shard.descriptor.assetRecords;
  if (assetOffset + 128 > assetRecords.byteLength) {
    return { rejected: true };
  }
  const record = new DataView(assetRecords.buffer, assetRecords.byteOffset + assetOffset, 128);
  const sourceTriangleCount = record.getUint32(104, true);
  if (
    sourceTriangleCount === 0 ||
    candidate.packedWords.length < SW_OMM_HEADER_WORDS ||
    candidate.triangleCount !== sourceTriangleCount ||
    candidate.packedWords[0] !== sourceTriangleCount
  ) {
    return { rejected: true };
  }
  const binding = candidate.binding;
  if (binding !== undefined) {
    if (binding.sourceTriangleCount !== undefined && binding.sourceTriangleCount !== sourceTriangleCount) {
      return { rejected: true };
    }
    if (binding.assetIndex !== undefined && binding.assetIndex !== row.localAsset) {
      return { rejected: true };
    }
    if (binding.productId !== undefined && binding.productId !== bytesToHex(shard.descriptor.productId)) {
      return { rejected: true };
    }
    if (
      binding.assetId !== undefined &&
      binding.assetId !== bytesToHex(assetRecords.subarray(assetOffset, assetOffset + 32))
    ) {
      return { rejected: true };
    }
    if (binding.productGeneration !== undefined && binding.productGeneration !== shard.productGeneration) {
      return { rejected: true };
    }
    if (binding.productTableSlot !== undefined && binding.productTableSlot !== shard.productTableSlot) {
      return { rejected: true };
    }
    if (binding.geometryIndex !== undefined && binding.geometryIndex !== geometryIndex) {
      return { rejected: true };
    }
    if (row.material.appearance_definition == null) {
      const expectedCutoff = row.material.alpha_cutoff ?? 0.5;
      if (binding.alphaCutoff !== undefined && Math.abs(binding.alphaCutoff - expectedCutoff) > 1e-4) {
        return { rejected: true };
      }
      if (binding.uvSet !== undefined && binding.uvSet !== row.material.base_color_uv_set) {
        return { rejected: true };
      }
      const albedo = row.material.texture_albedo;
      if (albedo !== undefined) {
        if (binding.addressU !== undefined && binding.addressU !== textureWrapToAddressMode(albedo.wrapS)) {
          return { rejected: true };
        }
        if (binding.addressV !== undefined && binding.addressV !== textureWrapToAddressMode(albedo.wrapT)) {
          return { rejected: true };
        }
        if (binding.uvAffine !== undefined) {
          const matAffine = materialBaseColorUvAffine(
            row.material.base_color_uv_offset,
            row.material.base_color_uv_scale,
            row.material.base_color_uv_rotation
          );
          for (let k = 0; k < 6; k++) {
            if (Math.abs(binding.uvAffine[k]! - matAffine[k]!) > 1e-3) {
              return { rejected: true };
            }
          }
        }
      }
    }
  }
  return {
    rejected: false,
    omm: withOpacityMicromapBinding(candidate, {
      ...(binding ?? {}),
      sourceTriangleCount,
      productTableSlot: shard.productTableSlot,
      productGeneration: shard.productGeneration,
      geometryIndex
    })
  };
}
/** A source change while row construction yields is retryable even
 * before build returns its prepared transaction. Preserve the frozen witness
 * across row rollback; ordinary command or data failures remain terminal. */
export class ScenePublicationSupersededError extends Error {
  constructor(readonly isSuperseded: () => boolean) {
    super("Publication was superseded during row construction");
    this.name = "ScenePublicationSupersededError";
  }
}
/** CPU truth/cursors for exactly one Scene. Content residency is device-shared;
 * membership, placement keys and committed motion remain world-local. */
export class ScenePublication {
  readonly scene: Scene;
  private readonly content: GpuModelResidency;
  private revision = -1;
  private appearanceRevision = 0;
  private sources = new Map<RenderSource, SourceCursor>();
  private nodes = new Map<Mesh | ModelInstance, Placement>();
  private procedural = new Map<string, ModelAsset>();
  private leases = new Map<object, ResidentModelLease>();
  private rows: Row[] = [];
  private readonly rowsByPlacement = new Map<string, readonly Row[]>();
  private readonly rowsByMaterial = new Map<StandardMaterial, Set<string>>();
  private materialIndices = new Map<StandardMaterial, number>();
  private readonly directoryDirty = new Set<string>();
  private rowsPending = false;
  private committedRowResolver:
    | ((key: string) => { readonly index: number; readonly row: Row } | undefined)
    | undefined;
  private readonly partRefCounts = new Map<ResidentModelPart, number>();
  private readonly depthRefCounts = new Map<number, number>();
  private workTotals = { traversal: 0, visible: 0, raster: 0, rootWork: 0 };
  private publishedSource: VirtualGeometrySceneSource | undefined;
  private readonly columns = new GeometryPublicationColumns();
  private rowByKey = new Map<string, number>();
  private readonly unsettledMotion = new Map<string, number>();
  private readonly namespaces = new WeakMap<object, number>();
  private readonly productKeys = new WeakMap<object, string>();
  private rowKey(placement: Placement, primitive: Primitive, part: ResidentModelPart, asset: number): string {
    const descriptor = part.shard.descriptor;
    let key = this.productKeys.get(descriptor);
    if (key === undefined) {
      key =
        Array.from(descriptor.productId, (byte) => byte.toString(16).padStart(2, "0")).join("") +
        "/" +
        descriptor.revision;
      this.productKeys.set(descriptor, key);
    }
    return `${placement.key}:${primitive.id}:${key}:${asset}`;
  }
  private namespace = 0;
  private contentRevisions = new Map<object, number>();
  private disposed = false;
  private readonly cancellation = new AbortController();
  get signal(): AbortSignal {
    return this.cancellation.signal;
  }
  /** Stop unsubmitted work before waiting on publication or reader fences. */
  cancelPreparation(reason: unknown): void {
    if (this.signal.aborted) return;
    this.cancellation.abort(reason);
    this.fail(reason);
  }
  private candidate: Candidate | undefined;
  private pending = false;
  private failure: unknown;
  private lastAdmission: SceneAdmissionEvidence | null = null;
  private lastStreaming: SceneStreamingEvidence | null = null;
  private streamingBatchCount = 0;
  private streamingBatchTotalMs = 0;
  private streamingBatchMaxMs = 0;
  private fields: { batch: PackedScenePatchBatch; commit(): void; motionOnly?: boolean } | undefined;
  private readonly dirtyMaterials = new Set<StandardMaterial>();
  private readonly dirtySources = new Set<RenderSource>();
  private contentDirty = false;
  private readonly arrivedModels = new Set<object>();
  private arrivalsChanged: (() => void) | undefined;
  readonly modelDirectory: WorldModelDirectory;
  private membershipRevision = 0;
  private publishedMembershipRevision = -1;
  private publishedModels = new Set<object>();
  private pendingModelCount: number | undefined;
  private directoryPlacements = new Map<string, Placement>();
  /**
   * World-space camera position for streaming publication batches. When set,
   * bounded batches admit the models that look largest from here first.
   */
  streamingFocus: readonly [number, number, number] | undefined = undefined;
  private readonly placementsByContent = new Map<object, Set<Placement>>();
  private readonly directoryNodes = new Map<Mesh | ModelInstance, Placement>();
  private readonly directorySourceKeys = new Map<RenderSource, Set<string>>();
  get pendingModels(): number {
    if (!this.modelDirectory.isReady) {
      return 1;
    }
    if (this.publishedMembershipRevision === this.membershipRevision) {
      return this.modelDirectory.modelCount - this.publishedModels.size;
    }
    if (this.pendingModelCount !== undefined) {
      return this.pendingModelCount;
    }
    let pending = 0;
    for (const identity of this.modelDirectory.coarseIdentities)
      if (!this.publishedModels.has(identity)) pending++;
    this.pendingModelCount = pending;
    return pending;
  }
  get admissionEvidence(): SceneAdmissionEvidence | null {
    return this.lastAdmission;
  }
  get streamingEvidence(): SceneStreamingEvidence | null {
    return this.lastStreaming;
  }
  /** True until every coarse model known to this world has been published. */
  hasUnpublishedModels(): boolean {
    if (!this.modelDirectory.isReady) return true;
    // Membership may change ahead of a commit; only a matching revision lets
    // the committed count prove completeness without walking the directory.
    return this.publishedMembershipRevision !== this.membershipRevision ||
      this.publishedModels.size !== this.modelDirectory.modelCount;
  }
  private readonly materialSubscriptions = new Map<StandardMaterial, () => void>();
  private readonly materialSubscriptionCaptures = new WeakMap<StandardMaterial, MaterialCapture>();
  private readonly leaseSubscriptions = new Map<object, () => void>();
  private readonly sourceChanged = (source: RenderSource) => {
    this.dirtySources.add(source);
    this.candidate?.cancel.abort(new Error("Render source superseded its preparation"));
  };
  private trackLease(identity: object, lease: ResidentModelLease): void {
    this.leases.set(identity, lease);
    if (lease.complete) this.arrivedModels.add(identity);
    this.leaseSubscriptions.set(
      identity,
      lease.onChanged.subscribe(() => {
        this.contentDirty = true;
        if (lease.complete) this.arrivedModels.add(identity);
        if (lease.error !== undefined) this.failure = lease.error;
        this.arrivalsChanged?.();
      }),
    );
  }
  constructor(scene: Scene, content: GpuModelResidency) {
    this.scene = scene;
    this.content = content;
    this.modelDirectory = new WorldModelDirectory(() => {
      this.membershipRevision++;
      this.pendingModelCount = undefined;
      this.contentDirty = true;
      this.cancelUnpublishedModels();
    });
    this.content.registerWorld(this, (identity) => this.modelDirectory.contains(identity));
    this.scene.onRenderSourceChanged.add(this.sourceChanged);
  }
  get error() {
    return this.failure;
  }
  fail(error: unknown, fence: Promise<void> = Promise.resolve()): void {
    this.failure = error;
    this.candidate?.release();
    this.candidate = undefined;
    for (const [identity, lease] of this.leases) {
      if (!this.contentRevisions.has(identity)) {
        this.leases.delete(identity);
        this.arrivedModels.delete(identity);
        this.leaseSubscriptions.get(identity)?.();
        this.leaseSubscriptions.delete(identity);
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
      this.dirtySources.size !== 0 ||
      this.dirtyMaterials.size !== 0 ||
      this.contentDirty ||
      this.publishedMembershipRevision !== this.membershipRevision
    );
  }

  get products() {
    const result = new Set<VirtualGeometryResidency>();
    for (const row of this.rows) {
      if (row.part) result.add(row.part.shard.residency);
    }
    return [...result];
  }
  /** A structural candidate must not consume authoring journals in old-world
   * frames. Its committed motion can still settle after the first sample, even
   * while a background streaming batch is constructing candidate rows. */
  capturePublishedMotion(frameId: number): void {
    const indices: number[] = [];
    const transforms: number[] = [];
    const settled: [string, number][] = [];
    for (const [key, changedFrame] of this.unsettledMotion) {
      if (changedFrame === frameId) {
        continue;
      }
      let index: number | undefined;
      let row: Row | undefined;
      if (this.rowsPending) {
        const resolved = this.committedRowResolver?.(key);
        index = resolved?.index;
        row = resolved?.row;
      } else {
        index = this.rowByKey.get(key);
        row = index === undefined ? undefined : this.rows[index];
      }
      if (index === undefined || row === undefined) {
        continue;
      }
      indices.push(index);
      for (const value of row.primitive.transform) {
        transforms.push(value);
      }
      settled.push([key, changedFrame]);
    }
    this.fields = {
      batch: {
        frameId,
        transforms: indices.length
          ? { indices: Uint32Array.from(indices), transforms: Float32Array.from(transforms) }
          : undefined,
      },
      motionOnly: true,
      commit: () => {
        for (const [key, changedFrame] of settled) {
          if (this.unsettledMotion.get(key) === changedFrame) {
            this.unsettledMotion.delete(key);
          }
        }
      },
    };
  }
  /** Hot path reads only journal deltas. New identities/content/visibility
   * changes go through cold preparation; no source snapshot or recook on move. */
  captureFields(frameId: number): boolean {
    this.fields = undefined;
    // CPU columns have a unique mutation lease during structural preparation.
    // Old frames consume GpuScene's committed records; only motion settling may
    // proceed until this candidate commits or restores its sparse journal.
    if (this.rowsPending || this.columns.hasCandidate) return false;
    const liveSources = this.scene.sources;
    if (liveSources.length !== this.sources.size) {
      return false;
    }
    if (this.dirtyMaterials.size !== 0) return false;
    const change = this.scene.changesSince(this.revision);
    if (change.fullResyncRequired || change.instanceStructureChanged || change.changedMeshMaterials.length) {
      return false;
    }
    if (this.contentDirty || this.publishedMembershipRevision !== this.membershipRevision) {
      return false;
    }
    if (
      change.revision === this.revision &&
      this.dirtySources.size === 0 &&
      this.unsettledMotion.size === 0
    ) {
      return true;
    }
    const updates: { cursor: SourceCursor; revision: number; values: Map<number, Placement> }[] = [];
    const nodeUpdates = new Map<Mesh | ModelInstance, Placement>();
    const changedPlacements: Placement[] = [];
    for (const source of this.dirtySources) {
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
        () => {},
        source,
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
              (p.flags & 1) !== (value.primitives[i]!.flags & 1),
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
        const impostorLayer = (node.impostor ?? node.geometry.impostor)?.layerIndex;
        const opacityMicromap = node.geometry.opacityMicromap;
        if (
          old.primitives[0]!.impostorLayer !== impostorLayer ||
          old.primitives[0]!.opacityMicromap !== opacityMicromap
        ) {
          return false;
        }
        next = {
          ...old,
          primitives: [
            {
              ...old.primitives[0]!,
              transform: Float32Array.from(node.worldMatrix),
              flags:
                1 |
                (node.castShadow ? 2 : 0) |
                (node.receiveShadow ? 4 : 0) |
                (impostorLayer !== undefined ? GPU_INSTANCE_FLAGS.HasImpostor : 0),
              ...(impostorLayer !== undefined ? { impostorLayer } : {}),
              ...(opacityMicromap !== undefined ? { opacityMicromap } : {}),
            },
          ],
        };
      } else {
        const primitives: Primitive[] = [];
        node.forEachPrimitive((geometry, material, transform, _nodeId, id, flags) => {
          const defPrim = node.definition.primitives[id]!;
          primitives.push({
            id,
            geometry,
            material,
            transform: transform.slice(),
            flags,
            content: node._primitiveRenderContent(id, material),
            boundsSphere: defPrim.boundsSphere,
            ...(defPrim.impostorLayer !== undefined ? { impostorLayer: defPrim.impostorLayer } : {}),
            ...(defPrim.opacityMicromap !== undefined ? { opacityMicromap: defPrim.opacityMicromap } : {}),
          });
        });
        if (
          primitives.length !== old.primitives.length ||
          primitives.some(
            (p, i) =>
              p.id !== old.primitives[i]!.id ||
              p.geometry !== old.primitives[i]!.geometry ||
              p.material !== old.primitives[i]!.material ||
              p.content?.identity !== old.primitives[i]!.content?.identity,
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
      const primitives = new Map(placement.primitives.map((primitive) => [primitive.id, primitive]));
      for (const old of this.rowsByPlacement.get(placement.key) ?? []) {
        const primitive = primitives.get(old.primitive.id);
        if (!primitive) return false;
        const at = this.rowByKey.get(old.key)!;
        if (primitive.transform.some((value, index) => value !== old.primitive.transform[index])) {
          indices.push(at);
          moved.add(old.key);
          for (const value of primitive.transform) transforms.push(value);
        }
        const nextRow={...old,placement,primitive};
        const oldFlags=authoredRowFlags(old),nextFlags=authoredRowFlags(nextRow);
        if(nextFlags!==oldFlags){flagIndices.push(at);flags.push(old.part?nextFlags:nextFlags|GPU_INSTANCE_FLAGS.GeometryPending);}
        rowUpdates.set(at,nextRow);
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
        : undefined,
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
        for (const source of this.dirtySources) {
          if (this.sources.get(source)?.revision === source.revision) this.dirtySources.delete(source);
        }
        for (const [node, value] of nodeUpdates) {
          this.nodes.set(node, value);
        }
        for (const [at, row] of rowUpdates) {
          this.rows[at] = row;
          this.publishedSource?.currentTransforms.set(row.primitive.transform, at * 16);
          if (this.publishedSource?.flags)
            this.publishedSource.flags[at] = row.part
              ? row.primitive.flags
              : row.primitive.flags | GPU_INSTANCE_FLAGS.GeometryPending;
        }
        for (const placement of changedPlacements) {
          const prior = this.rowsByPlacement.get(placement.key);
          if (prior) {
            this.rowsByPlacement.set(
              placement.key,
              prior.map((row) => this.rows[this.rowByKey.get(row.key)!]!),
            );
          }
        }
        for (const placement of changedPlacements) {
          const old = this.directoryPlacements.get(placement.key);
          if (old) this.indexDirectoryPlacement(old, false);
          this.indexDirectoryPlacement(placement, true);
          this.directoryPlacements.set(placement.key, placement);
        }
      },
    };
    return true;
  }
  encodeFields(world: GpuRenderWorld, command: GPUCommandContext) {
    const fields = this.fields;
    if (!fields?.motionOnly && (this.rowsPending || this.columns.hasCandidate)) {
      this.fields = undefined;
      return null;
    }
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
      },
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
    // Model arrivals are not authored world mutations. The committed maps are
    // private snapshots, and the light directory already retains every content
    // incarnation. No Node/source Map copy or all-placement retain on a turn.
    if (changes.revision === this.revision && !this.dirtySources.size && !this.dirtyMaterials.size) {
      const candidate: Candidate = {
        revision: this.revision,
        appearanceRevision: this.appearanceRevision,
        sources: this.sources,
        sourceRevisions: new Map(
          [...this.sources].map(([source, cursor]) => [
            source,
            {
              generation: cursor.generation,
              revision: cursor.revision,
            },
          ]),
        ),
        nodes: this.nodes,
        retained: [],
        directoryEdits: new Map(),
        directoryNodeEdits: new Map(),
        procedural: new Map(),
        wanted: new Map(),
        admitted: new Map(),
        cancel: new AbortController(),
        released: false,
        materials: new Map(),
        membershipRevision: this.membershipRevision,
        release: () => {
          if (candidate.released) return;
          candidate.released = true;
          candidate.cancel.abort();
          candidate.rollbackColumns?.();
          candidate.rollbackColumns = undefined;
          candidate.rollbackRows?.();
          candidate.rollbackRows = undefined;
          this.cancelUnpublishedModels();
        },
      };
      return candidate;
    }
    const sources = this.sources;
    const sourceUndo = new Map<RenderSource, SourceCursor | undefined>();
    const placementUndo = new Map<Map<number, Placement>, Map<number, Placement | undefined>>();
    const rememberSource = (source: RenderSource): void => {
      if (!sourceUndo.has(source)) sourceUndo.set(source, sources.get(source));
    };
    const rememberPlacement = (values: Map<number, Placement>, id: number): void => {
      let undo = placementUndo.get(values);
      if (!undo) placementUndo.set(values, (undo = new Map()));
      if (!undo.has(id)) undo.set(id, values.get(id));
    };
    const nodes = this.nodes;
    const nodeUndo = new Map<Mesh | ModelInstance, Placement | undefined>();
    const rememberNode = (node: Mesh | ModelInstance): void => {
      if (!nodeUndo.has(node)) nodeUndo.set(node, nodes.get(node));
    };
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
      appearanceRevision: this.appearanceRevision,
      sources,
      sourceRevisions: new Map(),
      nodes,
      retained,
      directoryEdits: new Map(),
      directoryNodeEdits: new Map(),
      rollbackAuthoring: () => {
        for (const [values, undo] of placementUndo) {
          for (const [id, old] of undo) {
            if (old) values.set(id, old);
            else values.delete(id);
          }
        }
        for (const [source, old] of sourceUndo) {
          if (old) sources.set(source, old);
          else sources.delete(source);
        }
        for (const [node, old] of nodeUndo) {
          if (old) nodes.set(node, old);
          else nodes.delete(node);
        }
      },
      procedural,
      materials: new Map(),
      wanted: new Map(),
      admitted: new Map(),
      cancel: new AbortController(),
      released: false,
      membershipRevision: this.membershipRevision,
      release: () => {
        if (candidate.released) return;
        candidate.released = true;
        candidate.cancel.abort();
        candidate.rollbackAuthoring?.();
        candidate.rollbackAuthoring = undefined;
        candidate.rollbackColumns?.();
        candidate.rollbackColumns = undefined;
        candidate.rollbackRows?.();
        candidate.rollbackRows = undefined;
        for (const release of retained.splice(0)) {
          release();
        }
        this.cancelUnpublishedModels();
      },
    };
    try {
      const liveSources = this.scene.sources;
      const edits = candidate.directoryEdits;
      const recordSource = (source: RenderSource, next: ReadonlyMap<number, Placement>): void => {
        const keys = new Set([...next.values()].map((placement) => placement.key));
        for (const key of this.directorySourceKeys.get(source) ?? [])
          if (!keys.has(key)) edits.set(key, undefined);
        for (const placement of next.values()) edits.set(placement.key, placement);
      };
      for (const [source, keys] of this.directorySourceKeys)
        if (!liveSources.includes(source)) {
          for (const key of keys) edits.set(key, undefined);
        }
      for (const source of sources.keys()) {
        if (!liveSources.includes(source)) {
          rememberSource(source);
          sources.delete(source);
        }
      }
      for (const source of liveSources) {
        const old = this.sources.get(source);
        const prefix = this.prefix(source) + ":" + source.generation;
        let placements: Map<number, Placement>;
        if (!old || old.generation !== source.generation) {
          rememberSource(source);
          const capture = captureRenderSource(source);
          retained.push(capture.release);
          placements = this.sourcePlacements(prefix, capture.snapshot, retain, source);
          recordSource(source, placements);
          sources.set(source, {
            generation: capture.snapshot.generation,
            revision: capture.snapshot.revision,
            placements,
          });
        } else if (old.revision === source.revision) {
          sources.set(source, old);
        } else {
          rememberSource(source);
          const delta = source.changesSince(old.revision);
          if (delta.kind === "snapshot-required") {
            const capture = captureRenderSource(source);
            retained.push(capture.release);
            placements = this.sourcePlacements(prefix, capture.snapshot, retain, source);
            recordSource(source, placements);
            sources.set(source, {
              generation: capture.snapshot.generation,
              revision: capture.snapshot.revision,
              placements,
            });
          } else {
            if (
              delta.fromRevision !== old.revision ||
              delta.generation !== source.generation ||
              delta.revision !== source.revision
            ) {
              throw new Error("Render source delta changed during capture");
            }
            placements = old.placements;
            for (const id of delta.removed) {
              if (!Number.isSafeInteger(id) || id < 0) {
                throw new Error("Invalid removed placement identity");
              }
              const prior = placements.get(id);
              rememberPlacement(placements, id);
              if (prior) edits.set(prior.key, undefined);
              placements.delete(id);
            }
            for (const [id, placement] of this.sourcePlacements(prefix, delta.upserts, retain, source)) {
              rememberPlacement(placements, id);
              placements.set(id, placement);
              edits.set(placement.key, placement);
            }
            sources.set(source, { generation: delta.generation, revision: delta.revision, placements });
          }
        }
      }
      const all = changes.fullResyncRequired || this.revision < 0;
      const changed = new Set<Mesh | ModelInstance>();
      if (all) {
        for (const [node, placement] of this.directoryNodes) {
          edits.set(placement.key, undefined);
          candidate.directoryNodeEdits.set(node, undefined);
        }
        for (const [node, placement] of nodes) {
          rememberNode(node);
          edits.set(placement.key, undefined);
        }
        nodes.clear();
        for (const node of this.scene.instances.nodes) {
          if (node instanceof Mesh || node instanceof ModelInstance) {
            changed.add(node);
          }
        }
      } else {
        for (const node of changes.changedInstanceNodes) {
          if (!(node instanceof Mesh || node instanceof ModelInstance)) continue;
          if (this.scene.instances.has(node)) changed.add(node);
          else {
            rememberNode(node);
            const old = nodes.get(node) ?? this.directoryNodes.get(node);
            if (old) edits.set(old.key, undefined);
            candidate.directoryNodeEdits.set(node, undefined);
            nodes.delete(node);
          }
        }
        for (const { node } of changes.transformedNodes) {
          if (node instanceof Mesh || node instanceof ModelInstance) {
            changed.add(node);
          }
        }
        for (const mesh of [
          ...changes.changedMeshBounds,
          ...changes.changedMeshMaterials,
          ...changes.changedMeshShadowSemantics,
        ]) {
          changed.add(mesh);
        }
        for (const [node, placement] of nodes) {
          if (node instanceof Mesh && placement.material && this.dirtyMaterials.has(placement.material)) {
            changed.add(node);
          }
        }
      }
      for (const node of changed) {
        rememberNode(node);
        if (!this.scene.instances.has(node)) {
          const old = nodes.get(node) ?? this.directoryNodes.get(node);
          if (old) edits.set(old.key, undefined);
          candidate.directoryNodeEdits.set(node, undefined);
          nodes.delete(node);
          continue;
        }
        const key = this.prefix(node);
        if (node instanceof ModelInstance) {
          const content = node._renderContent;
          retain(content);
          const primitives: Primitive[] = [];
          node.forEachPrimitive((geometry, material, transform, _nodeId, id, flags) => {
            const primitiveContent = node._primitiveRenderContent(id, material);
            retain(primitiveContent);
            const defPrim = node.definition.primitives[id]!;
            const impostorLayer = defPrim.impostorLayer;
            primitives.push({
              id,
              geometry,
              material,
              transform: transform.slice(),
              flags: flags | (impostorLayer !== undefined ? GPU_INSTANCE_FLAGS.HasImpostor : 0),
              content: primitiveContent,
              boundsSphere: defPrim.boundsSphere,
              ...(impostorLayer !== undefined ? { impostorLayer } : {}),
              ...(defPrim.opacityMicromap !== undefined ? { opacityMicromap: defPrim.opacityMicromap } : {}),
            });
          });
          if (primitives.length === 0 && node.definition.deformationPrimitives.length > 0) {
            const anchor = obtainDeformationAnchor();
            candidate.materials.set(anchor.material, captureMaterial(anchor.material));
            const contentKey = proceduralModelKey(anchor.geometry, anchor.material);
            let anchorAsset = this.procedural.get(contentKey) ?? procedural.get(contentKey);
            if (!anchorAsset) {
              anchorAsset = createProceduralModel(anchor.geometry, anchor.material);
              retained.push(() => anchorAsset!.release());
            }
            procedural.set(contentKey, anchorAsset);
            const anchorContent = anchorAsset._renderContent;
            retain(anchorContent);
            nodes.set(node, {
              key,
              content: anchorContent,
              material: anchor.material,
              primitives: [
                {
                  id: 0,
                  geometry: 0,
                  material: 0,
                  transform: Float32Array.from(node.worldMatrix),
                  flags: 1,
                  content: anchorContent,
                  boundsSphere: [...anchor.geometry.bounds.sphere] as [number, number, number, number]
                }
              ]
            });
          } else {
            nodes.set(node, { key, content, primitives });
          }
        } else {
          const material = node.material;
          if (!(material instanceof StandardMaterial)) {
            throw new TypeError("Mesh requires a StandardMaterial");
          }
          candidate.materials.set(material, captureMaterial(material));
          const contentKey = proceduralModelKey(node.geometry, material);
          let asset = this.procedural.get(contentKey) ?? procedural.get(contentKey);
          if (!asset) {
            asset = createProceduralModel(node.geometry, material);
            retained.push(() => asset!.release());
          }
          procedural.set(contentKey, asset);
          const content = asset._renderContent;
          retain(content);
          const impostorLayer = (node.impostor ?? node.geometry.impostor)?.layerIndex;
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
                flags:
                  1 |
                  (node.castShadow ? 2 : 0) |
                  (node.receiveShadow ? 4 : 0) |
                  (impostorLayer !== undefined ? GPU_INSTANCE_FLAGS.HasImpostor : 0),
                boundsSphere: [...node.geometry.bounds.sphere] as [number, number, number, number],
                ...(impostorLayer !== undefined ? { impostorLayer } : {}),
                ...(node.geometry.opacityMicromap !== undefined
                  ? { opacityMicromap: node.geometry.opacityMicromap }
                  : {}),
              },
            ],
          });
        }
      }
      for (const node of changed) {
        const placement = nodes.get(node);
        if (!placement) continue;
        edits.set(placement.key, placement);
        candidate.directoryNodeEdits.set(node, placement);
        if (placement.material && !candidate.materials.has(placement.material)) {
          candidate.materials.set(placement.material, captureMaterial(placement.material));
        }
        retain(placement.content);
        for (const primitive of placement.primitives) {
          if (primitive.content) {
            retain(primitive.content);
          }
        }
      }
      for (const [source, cursor] of sources) {
        candidate.sourceRevisions.set(source, { generation: cursor.generation, revision: cursor.revision });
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
    retain: (content: ModelInstanceContent) => void,
    source: RenderSource,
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
      const primitives = definition.primitives.map((primitive, ordinal) => {
        const impostorLayer = primitive.impostorLayer;
        return {
          content: modelGeometryContent(content, primitive.geometryIndex),
          id: ordinal,
          geometry: primitive.geometryIndex,
          material: primitive.materialSlot,
          flags:
            (records.flags[i]! & (primitive.flags ?? DEFAULT_FLAGS)) |
            (impostorLayer !== undefined ? GPU_INSTANCE_FLAGS.HasImpostor : 0) |
            (impostorLayer !== undefined && primitive.impostorFollower
              ? GPU_INSTANCE_FLAGS.ImpostorProxyFollower
              : 0) |
            (impostorLayer !== undefined && primitive.impostorForce
              ? GPU_INSTANCE_FLAGS.ForceImpostor
              : 0) |
            (impostorLayer !== undefined && primitive.impostorDisableSwitch
              ? GPU_INSTANCE_FLAGS.DisableImpostorSwitch
              : 0),
          boundsSphere: primitive.boundsSphere,
          ...(impostorLayer !== undefined ? { impostorLayer } : {}),
          ...(primitive.impostorBoundsSphere !== undefined
            ? { impostorBoundsSphere: primitive.impostorBoundsSphere }
            : {}),
          ...(primitive.opacityMicromap !== undefined ? { opacityMicromap: primitive.opacityMicromap } : {}),
          transform: mat4Multiply(
            new Float32Array(16),
            root,
            mat4Multiply(
              new Float32Array(16),
              definition.node(primitive.nodeId).defaultWorldMatrix,
              primitive.localMatrix,
            ),
          ),
        };
      });
      placements.set(id, { key: `${prefix}:${id}`, content, primitives, source });
    }
    return placements;
  }
  /**
   * Orders pending coarse models by the angular size of their nearest
   * placement seen from `focus` (surface distance over world radius), so a
   * streaming world fills in around the camera first. O(placements); runs
   * once per bounded publication batch.
   */
  private nearestFirst<T extends { readonly identity: object }>(
    contents: readonly T[],
    focus: readonly [number, number, number]
  ): T[] {
    const score = new Map<object, number>();
    for (const placement of this.directoryPlacements.values()) {
      for (const primitive of placement.primitives) {
        const sphere = primitive.boundsSphere;
        if (sphere === undefined) {
          continue;
        }
        const transform = primitive.transform;
        const x = transform[0]! * sphere[0] + transform[4]! * sphere[1] + transform[8]! * sphere[2] + transform[12]! - focus[0];
        const y = transform[1]! * sphere[0] + transform[5]! * sphere[1] + transform[9]! * sphere[2] + transform[13]! - focus[1];
        const z = transform[2]! * sphere[0] + transform[6]! * sphere[1] + transform[10]! * sphere[2] + transform[14]! - focus[2];
        const scale = Math.max(
          Math.hypot(transform[0]!, transform[1]!, transform[2]!),
          Math.hypot(transform[4]!, transform[5]!, transform[6]!),
          Math.hypot(transform[8]!, transform[9]!, transform[10]!)
        );
        const radius = Math.max(sphere[3] * scale, 1e-3);
        const value = Math.max(0, Math.hypot(x, y, z) - radius) / radius;
        const identity = (primitive.content ?? placement.content).identity;
        const previous = score.get(identity);
        if (previous === undefined || value < previous) {
          score.set(identity, value);
        }
      }
    }
    return [...contents].sort(
      (left, right) => (score.get(left.identity) ?? Infinity) - (score.get(right.identity) ?? Infinity)
    );
  }

  /** Preparation does not acknowledge source journals or change membership. */
  async prepare(
    metadataOnly = false,
    preload = true,
    admission?: SceneViewAdmission,
    maxModels?: number
  ): Promise<void> {
    this.signal.throwIfAborted();
    if (this.disposed || this.pending) {
      throw new Error("Scene publication is disposed or already preparing");
    }
    this.pending = true;
    this.failure = undefined;
    this.candidate?.release();
    this.candidate = undefined;
    const batchStarted = performance.now();
    if (admission !== undefined || maxModels === undefined) {
      this.streamingBatchCount = 0;
      this.streamingBatchTotalMs = 0;
      this.streamingBatchMaxMs = 0;
    }
    try {
      for (;;) {
        this.signal.throwIfAborted();
        const candidate = this.capture();
        this.candidate = candidate;
        this.publishDirectory(candidate);
        candidate.membershipRevision = this.membershipRevision;
        const wanted = candidate.wanted;
        const coarseContents = [...this.modelDirectory.coarseContents()];
        let visibleContents: Set<object> | null = null;
        if (admission) {
          const started = performance.now();
          const placements = this.directoryPlacements.values();
          const visible = new Set<object>();
          let totalPlacements = 0;
          let visiblePlacements = 0;
          for (const placement of placements) {
            totalPlacements++;
            let intersects = placement.primitives.length === 0;
            if (intersects) {
              visible.add(placement.content.identity);
            }
            for (const primitive of placement.primitives) {
              if (
                primitive.boundsSphere !== undefined &&
                !admission.intersectsBounds(primitive.transform, primitive.boundsSphere)
              ) {
                continue;
              }
              intersects = true;
              visible.add((primitive.content ?? placement.content).identity);
            }
            if (!intersects) continue;
            visiblePlacements++;
          }
          let visibleModels = 0;
          for (const content of coarseContents) {
            if (visible.has(content.identity)) visibleModels++;
          }
          const fallbackAll = visible.size === 0 || visibleModels === 0;
          visibleContents = fallbackAll ? null : visible;
          this.lastAdmission = {
            policy: "visible-first",
            totalModels: coarseContents.length,
            visibleModels: fallbackAll ? coarseContents.length : visibleModels,
            totalPlacements,
            visiblePlacements: fallbackAll ? totalPlacements : visiblePlacements,
            fallbackAll,
            cullMs: performance.now() - started,
            marginMeters: admission.marginMeters ?? 0
          };
        }
        for (const content of coarseContents) {
          if (this.publishedModels.has(content.identity)) {
            wanted.set(content.identity, content);
          }
        }
        const allPendingContents = coarseContents.filter((content) => !this.publishedModels.has(content.identity));
        let pendingContents = allPendingContents.filter(
          (content) =>
            (visibleContents === null || visibleContents.has(content.identity))
        );
        if (maxModels !== undefined && this.streamingFocus !== undefined && pendingContents.length > maxModels) {
          pendingContents = this.nearestFirst(pendingContents, this.streamingFocus);
        }
        const batchContents =
          maxModels === undefined
            ? pendingContents
            : pendingContents.slice(0, Math.max(0, maxModels));
        for (const content of batchContents) wanted.set(content.identity, content);
        const publishedCount = coarseContents.reduce(
          (count, content) => count + Number(this.publishedModels.has(content.identity)),
          0
        );
        this.lastStreaming = {
          totalModels: coarseContents.length,
          publishedModels: publishedCount,
          batchModels: batchContents.length,
          remainingModels: allPendingContents.length - batchContents.length,
          batchMs: 0,
          batchCount: this.streamingBatchCount,
          totalBatchMs: this.streamingBatchTotalMs,
          maxBatchMs: this.streamingBatchMaxMs
        };
        for (const [identity, content] of wanted) {
          if (!this.leases.has(identity)) this.trackLease(identity, this.content.acquire(content));
        }
        const leases = [...wanted.keys()].map((identity) => this.leases.get(identity)!);
        const ready = leases.filter((lease) => lease.complete);
        const waiting = leases.filter((lease) => !lease.complete);
        for (const lease of leases) if (lease.error !== undefined) throw lease.error;
        const needsDelta =
          candidate.revision !== this.revision ||
          this.dirtySources.size > 0 ||
          this.dirtyMaterials.size > 0 ||
          candidate.membershipRevision !== this.publishedMembershipRevision ||
          ready.some((lease) => this.contentRevisions.get(lease.content.identity) !== lease.revision);
        const settle = (lease: ResidentModelLease): Promise<PromiseSettledResult<void>> =>
          lease.ready.then(
            (value) => ({ status: "fulfilled" as const, value }),
            (reason) => ({ status: "rejected" as const, reason }),
          );
        // Publish complete Models in arrival batches. A first spatial shard is
        // never substituted for its Model's complete authored source coverage.
        const completed =
          preload || !metadataOnly
            ? Promise.all(leases.map(settle))
            : waiting.length && (!ready.length || !needsDelta)
              ? Promise.race(waiting.map(settle)).then((result) => [result])
              : Promise.resolve([] as PromiseSettledResult<void>[]);
        let wake!: () => void;
        const superseded = new Promise<undefined>((resolve) => {
          wake = () => resolve(undefined);
        });
        candidate.cancel.signal.addEventListener("abort", wake, { once: true });
        if (candidate.cancel.signal.aborted) wake();
        const results = await Promise.race([completed, superseded]);
        candidate.cancel.signal.removeEventListener("abort", wake);
        this.signal.throwIfAborted();
        if (this.disposed) throw new Error("Scene was released during preparation");
        if (!results || !this.isCurrent(candidate)) {
          candidate.release();
          if (this.candidate === candidate) this.candidate = undefined;
          this.cancelUnpublishedModels();
          continue;
        }
        for (const result of results) if (result.status === "rejected") throw result.reason;
        if (metadataOnly && !preload && waiting.length) {
          // Amortize whole-world native preparation over real Model arrivals.
          // Wake on enough complete Models, the final tail, failure or abort;
          // never wait to fill a batch indefinitely or delay stable frames.
          await new Promise<void>((resolve) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const finish = () => {
              clearTimeout(timer);
              candidate.cancel.signal.removeEventListener("abort", finish);
              this.arrivalsChanged = undefined;
              resolve();
            };
            const changed = () => {
              if (
                this.failure !== undefined ||
                this.arrivedModels.size >= 32 ||
                leases.every((lease) => lease.complete)
              )
                finish();
            };
            this.arrivalsChanged = changed;
            candidate.cancel.signal.addEventListener("abort", finish, { once: true });
            timer = setTimeout(finish, 128);
            if (candidate.cancel.signal.aborted) finish();
            else changed();
          });
          if (!this.isCurrent(candidate)) {
            candidate.release();
            continue;
          }
          for (const lease of leases) if (lease.error !== undefined) throw lease.error;
        }
        for (const [identity, content] of wanted)
          if (this.leases.get(identity)!.complete) candidate.admitted.set(identity, content);
        const batchMs = performance.now() - batchStarted;
        if (maxModels !== undefined) {
          this.streamingBatchCount++;
          this.streamingBatchTotalMs += batchMs;
          this.streamingBatchMaxMs = Math.max(this.streamingBatchMaxMs, batchMs);
        }
        const settledPublishedCount = coarseContents.reduce(
          (count, content) => count + Number(this.publishedModels.has(content.identity)),
          0
        );
        this.lastStreaming = {
          totalModels: coarseContents.length,
          publishedModels: settledPublishedCount,
          batchModels: this.lastStreaming?.batchModels ?? 0,
          remainingModels: coarseContents.length - settledPublishedCount,
          batchMs,
          batchCount: this.streamingBatchCount,
          totalBatchMs: this.streamingBatchTotalMs,
          maxBatchMs: this.streamingBatchMaxMs
        };
        return;
      }
    } catch (error) {
      this.fail(error);
      throw error;
    } finally {
      this.pending = false;
    }
  }

  private cancelUnpublishedModels(): void {
    for (const [identity, lease] of this.leases) {
      if (this.candidate && !this.candidate.released && this.candidate.wanted.has(identity)) continue;
      if (this.contentRevisions.has(identity) || this.modelDirectory.contains(lease.content.identity))
        continue;
      this.leases.delete(identity);
      this.arrivedModels.delete(identity);
      this.leaseSubscriptions.get(identity)?.();
      this.leaseSubscriptions.delete(identity);
      void lease.release(Promise.resolve()).catch((error) => {
        this.failure = error;
      });
    }
  }
  async whenContentReady(): Promise<void> {
    const admitted = this.candidate?.admitted;
    await Promise.all(
      [...this.leases.values()]
        .filter((lease) =>
          admitted
            ? admitted.has(lease.content.identity)
            : this.modelDirectory.contains(lease.content.identity),
        )
        .map((lease) => lease.ready),
    );
  }
  private isCurrent(candidate: Candidate): boolean {
    return !candidate.released && !candidate.cancel.signal.aborted && this.isSourceCurrent(candidate);
  }
  /** Command abort releases its candidate, but does not change authoring.
   * Retry only a genuinely newer source/demand, never the same failed command. */
  private isSourceCurrent(candidate: Candidate): boolean {
    return (
      !this.disposed &&
      !this.scene.disposed &&
      // Freeze complete published coarse coverage while additional Models
      // arrive. Only real source withdrawal may remove an existing member.
      [...this.modelDirectory.coarseIdentities].every(
        (identity) =>
          !this.publishedModels.has(identity) ||
          (this.rowsPending ? candidate.admitted.has(identity) : candidate.wanted.has(identity)),
      ) &&
      this.scene.changeRevision === candidate.revision &&
      this.appearanceRevision === candidate.appearanceRevision &&
      [...candidate.materials].every(
        ([material, capture]) =>
          this.materialSubscriptions.has(material) || materialIsCurrent(material, capture),
      ) &&
      this.scene.sources.length === candidate.sourceRevisions.size &&
      this.scene.sources.every((source) => {
        const cursor = candidate.sourceRevisions.get(source);
        return (
          cursor &&
          !source.disposed &&
          cursor.generation === source.generation &&
          cursor.revision === source.revision
        );
      })
    );
  }

  private publishDirectory(candidate: Candidate): void {
    if (!candidate.directoryEdits.size && this.modelDirectory.hasDirectory) {
      return;
    }
    const upserts: import("./WorldModelDirectory.js").WorldModelDirectoryRow[] = [];
    const removed: string[] = [];
    for (const [key, next] of candidate.directoryEdits) {
      const previous = this.directoryPlacements.get(key);
      if (previous === next) continue;
      this.directoryDirty.add(key);
      const nextIds = new Set(next?.primitives.map((primitive) => primitive.id));
      for (const primitive of previous?.primitives ?? []) {
        if (!nextIds.has(primitive.id)) removed.push(key + ":" + primitive.id);
      }
      for (const primitive of next?.primitives ?? [])
        upserts.push({
          key: key + ":" + primitive.id,
          content: primitive.content ?? next!.content,
        });
    }
    this.modelDirectory.patch(upserts, removed);
    void this.content.pruneCache().catch((error) => {
      this.failure = error;
    });
    for (const [key, next] of candidate.directoryEdits) {
      const previous = this.directoryPlacements.get(key);
      if (previous === next) continue;
      if (previous?.source) {
        const keys = this.directorySourceKeys.get(previous.source)!;
        keys.delete(key);
        if (!keys.size) this.directorySourceKeys.delete(previous.source);
      }
      if (next?.source) {
        let keys = this.directorySourceKeys.get(next.source);
        if (!keys) this.directorySourceKeys.set(next.source, (keys = new Set()));
        keys.add(key);
      }
      if (previous) this.indexDirectoryPlacement(previous, false);
      if (next) {
        this.directoryPlacements.set(key, next);
        this.indexDirectoryPlacement(next, true);
      } else this.directoryPlacements.delete(key);
    }
    for (const [node, placement] of candidate.directoryNodeEdits) {
      if (placement) this.directoryNodes.set(node, placement);
      else this.directoryNodes.delete(node);
    }
  }

  private indexDirectoryPlacement(placement: Placement, add: boolean): void {
    for (const primitive of placement.primitives) {
      const identity = (primitive.content ?? placement.content).identity;
      let values = this.placementsByContent.get(identity);
      if (add) {
        if (!values) this.placementsByContent.set(identity, (values = new Set()));
        values.add(placement);
      } else if (values) {
        values.delete(placement);
        if (!values.size) this.placementsByContent.delete(identity);
      }
    }
  }

  private *demandedPlacements(wanted: ReadonlyMap<object, ModelInstanceContent>): Iterable<Placement> {
    const visited = new Set<Placement>();
    for (const identity of wanted.keys()) {
      for (const placement of this.placementsByContent.get(identity) ?? []) {
        if (visited.has(placement)) continue;
        visited.add(placement);
        yield placement;
      }
    }
  }

  /** Private CPU columns feed sparse GPU reconcile under one mutation lease.
   * Old frames use committed GPU records while candidate construction yields. */
  async build(frameId: () => number, budgetedStartup = false): Promise<PreparedPublication> {
    const candidate = this.candidate;
    if (!candidate || this.pending || this.disposed) {
      throw new Error("Scene publication is not prepared");
    }
    if (this.rowsPending) throw new Error("Publication rows already have a candidate owner");
    const contentRevisions = new Map(
      [...this.leases]
        .filter(([id]) => candidate.admitted.has(id))
        .map(([id, lease]) => [id, lease.revision]),
    );
    // Freeze this witness before row construction. Abort restores rowsPending,
    // but cannot turn a withdrawn ready model into a valid frozen publication.
    const preservesPublishedCoverage = () =>
      [...this.modelDirectory.coarseIdentities].every(
        (identity) => !this.publishedModels.has(identity) || contentRevisions.has(identity),
      );
    const isSuperseded = () => !this.isSourceCurrent(candidate) || !preservesPublishedCoverage();
    const affected = new Set(this.directoryDirty);
    for (const identity of new Set([...this.contentRevisions.keys(), ...contentRevisions.keys()])) {
      if (this.contentRevisions.get(identity) === contentRevisions.get(identity)) continue;
      for (const placement of this.placementsByContent.get(identity) ?? []) affected.add(placement.key);
    }
    const rows = this.rows;
    const previousSource = this.publishedSource;
    const oldCount = rows.length;
    const rowUndo = new Map<number, Row>();
    const keyUndo = new Map<string, number | undefined>();
    const placementUndo = new Map<string, readonly Row[] | undefined>();
    const materialUndo: { material: StandardMaterial; key: string; added: boolean }[] = [];
    const touched = new Set<number>();
    const changedKeys = new Set<string>();
    const parts = this.partRefCounts;
    const depths = this.depthRefCounts;
    const partUndo = new Map<ResidentModelPart, number | undefined>();
    const depthUndo = new Map<number, number | undefined>();
    const totals = { ...this.workTotals };
    const rememberRow = (index: number) => {
      if (index < oldCount && !rowUndo.has(index)) rowUndo.set(index, rows[index]!);
      touched.add(index);
    };
    const rememberKey = (key: string) => {
      if (!keyUndo.has(key)) keyUndo.set(key, this.rowByKey.get(key));
    };
    const previousIndex = (key: string) => (keyUndo.has(key) ? keyUndo.get(key) : this.rowByKey.get(key));
    const previousRow = (key: string) => {
      const index = previousIndex(key);
      return index === undefined ? undefined : (rowUndo.get(index) ?? rows[index]);
    };
    const adjustCount = <T,>(
      map: Map<T, number>,
      key: T,
      delta: number,
      undo: Map<T, number | undefined>,
    ) => {
      if (!undo.has(key)) undo.set(key, map.get(key));
      const count = (map.get(key) ?? 0) + delta;
      if (count < 0) throw new Error("Publication contribution reference count underflow");
      if (count) map.set(key, count);
      else map.delete(key);
    };
    const contribute = (row: Row, delta: 1 | -1) => {
      if (row.part) {
        const work = geometryProductWorkload(row.part.shard.descriptor).assets[row.localAsset]!;
        totals.traversal += delta * work.maxFrontier;
        totals.visible += delta * work.visibleGroups;
        totals.raster += delta * work.meshlets;
        totals.rootWork += delta * work.rootMeshlets;
        adjustCount(parts, row.part, delta, partUndo);
        adjustCount(depths, work.maxDepth, delta, depthUndo);
      }
      let keys = this.rowsByMaterial.get(row.material);
      if (delta > 0) {
        if (!keys) this.rowsByMaterial.set(row.material, (keys = new Set()));
        if (keys.has(row.key)) throw new Error("Publication contains a duplicate material row");
        keys.add(row.key);
      } else {
        if (!keys?.delete(row.key)) throw new Error("Publication lost a material row");
        if (!keys.size) this.rowsByMaterial.delete(row.material);
      }
      materialUndo.push({ material: row.material, key: row.key, added: delta > 0 });
    };
    const remove = (row: Row) => {
      const index = this.rowByKey.get(row.key);
      if (index === undefined) throw new Error("Publication lost a placement row");
      const tail = rows.length - 1;
      rememberRow(index);
      rememberRow(tail);
      rememberKey(row.key);
      this.rowByKey.delete(row.key);
      if (index !== tail) {
        const moved = rows[tail]!;
        rememberKey(moved.key);
        rows[index] = moved;
        this.rowByKey.set(moved.key, index);
      }
      rows.pop();
      contribute(row, -1);
    };
    const append = (row: Row) => {
      if (this.rowByKey.has(row.key)) throw new Error("Publication contains duplicate row identity");
      const index = rows.length;
      rememberRow(index);
      rememberKey(row.key);
      rows.push(row);
      this.rowByKey.set(row.key, index);
      changedKeys.add(row.key);
      contribute(row, 1);
    };
    const update = (row: Row) => {
      const index = this.rowByKey.get(row.key);
      if (index === undefined) {
        append(row);
        return;
      }
      rememberRow(index);
      contribute(rows[index]!, -1);
      rows[index] = row;
      changedKeys.add(row.key);
      contribute(row, 1);
    };
    let rowsClosed = false;
    this.rowsPending = true;
    this.committedRowResolver = (key: string) => {
      const index = previousIndex(key);
      if (index === undefined || index >= oldCount) return undefined;
      const row = rowUndo.get(index) ?? rows[index];
      return row === undefined ? undefined : { index, row };
    };
    candidate.rollbackRows = () => {
      if (rowsClosed) return;
      rowsClosed = true;
      rows.length = oldCount;
      for (const [index, row] of rowUndo) rows[index] = row;
      for (const [key, index] of keyUndo) {
        if (index === undefined) this.rowByKey.delete(key);
        else this.rowByKey.set(key, index);
      }
      for (const [key, prior] of placementUndo) {
        if (prior === undefined) this.rowsByPlacement.delete(key);
        else this.rowsByPlacement.set(key, prior);
      }
      for (let index = materialUndo.length - 1; index >= 0; index--) {
        const { material, key, added } = materialUndo[index]!;
        let keys = this.rowsByMaterial.get(material);
        if (added) {
          keys!.delete(key);
          if (!keys!.size) this.rowsByMaterial.delete(material);
        } else {
          if (!keys) this.rowsByMaterial.set(material, (keys = new Set()));
          keys.add(key);
        }
      }
      for (const [part, count] of partUndo) {
        if (count === undefined) parts.delete(part);
        else parts.set(part, count);
      }
      for (const [depth, count] of depthUndo) {
        if (count === undefined) depths.delete(depth);
        else depths.set(depth, count);
      }
      this.rowsPending = false;
      this.committedRowResolver = undefined;
    };
    let sliceAt = performance.now();
    let visited = 0;
    for (const key of affected) {
      const prior = this.rowsByPlacement.get(key);
      placementUndo.set(key, prior);
      const placement = this.directoryPlacements.get(key);
      const expanded: Row[] = [];
      if (placement)
        for (const primitive of placement.primitives) {
          if (!candidate.admitted.has((primitive.content ?? placement.content).identity)) {
            // Residency readiness is a field, not authored membership. Keep
            // known child-asset ordinals while releasing their GPU/source lease.
            for (const row of prior ?? []) {
              if (
                row.primitive.id !== primitive.id ||
                (row.primitive.content ?? row.placement.content).identity !==
                  (primitive.content ?? placement.content).identity
              )
                continue;
              const pending = { ...row, placement, primitive, part: undefined };
              expanded.push(pending);
              update(pending);
            }
            continue;
          }
          const lease = this.leases.get((primitive.content ?? placement.content).identity)!;
          for (const part of lease.parts) {
            for (const asset of part.localAssets) {
              if (part.geometryIndices[asset] !== primitive.geometry) continue;
              const material = placement.material ?? part.appearance.materials[primitive.material];
              if (!material) throw new Error("Model primitive references an unavailable material slot");
              const row: Row = {
                key: this.rowKey(placement, primitive, part, asset),
                placement,
                primitive,
                part,
                localAsset: asset,
                profile: part.appearance.profiles[asset]!,
                material,
              };
              expanded.push(row);
              update(row);
            }
          }
          if ((budgetedStartup || ++visited % 128 === 0) && performance.now() - sliceAt >= 2) {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            sliceAt = performance.now();
            if (!this.isCurrent(candidate)) {
              throw new ScenePublicationSupersededError(isSuperseded);
            }
          }
        }
      const kept = new Set(expanded.map((row) => row.key));
      for (const row of prior ?? []) if (!kept.has(row.key)) remove(row);
      if (expanded.length) this.rowsByPlacement.set(key, expanded);
      else this.rowsByPlacement.delete(key);
    }
    const materialDomainChanged =
      !previousSource ||
      materialUndo.some(
        ({ material }) => this.materialIndices.has(material) !== this.rowsByMaterial.has(material),
      );
    // At most 64 immutable attribute combinations; GPU asset references may
    // recycle independently without invalidating a pending row's appearance.
    let profiles = previousSource?.geometryProfiles ?? [];
    const profileIndices = new Map(
      profiles.map((profile, index) => [shadingGeometryProfileKey(profile), index]),
    );
    let nextProfiles: VirtualGeometryGeometryProfile[] | undefined;
    for (const key of changedKeys) {
      const row = rows[this.rowByKey.get(key)!];
      if (!row) continue;
      const profileKey = shadingGeometryProfileKey(row.profile);
      if (!profileIndices.has(profileKey)) {
        nextProfiles ??= [...profiles];
        profileIndices.set(profileKey, nextProfiles.length);
        nextProfiles.push(row.profile);
      }
    }
    if (nextProfiles) profiles = Object.freeze(nextProfiles);
    const appearanceUnchanged =
      !!previousSource &&
      !materialDomainChanged &&
      profiles === previousSource.geometryProfiles &&
      !this.dirtyMaterials.size;
    let materials = previousSource?.materials ?? [];
    let materialIndices = this.materialIndices;
    if (materialDomainChanged) {
      // Compact the material dictionary with tail moves. Only rows of a moved
      // material need new indices; disappearing materials retain no GPU lease.
      const nextMaterials = previousSource ? [...previousSource.materials] : [];
      for (let index = 0; index < nextMaterials.length; ) {
        if (this.rowsByMaterial.has(nextMaterials[index]!)) {
          index++;
          continue;
        }
        nextMaterials[index] = nextMaterials[nextMaterials.length - 1]!;
        nextMaterials.pop();
      }
      materialIndices = new Map(nextMaterials.map((material, index) => [material, index]));
      for (const material of this.rowsByMaterial.keys()) {
        if (!materialIndices.has(material)) {
          materialIndices.set(material, nextMaterials.length);
          nextMaterials.push(material);
        }
        if (!candidate.materials.has(material))
          candidate.materials.set(
            material,
            !this.dirtyMaterials.has(material) && this.materialSubscriptionCaptures.has(material)
              ? this.materialSubscriptionCaptures.get(material)!
              : captureMaterial(material),
          );
      }
      const previousMaterials = this.materialIndices;
      for (const [material, index] of materialIndices) {
        if (previousMaterials.get(material) !== index) {
          for (const key of this.rowsByMaterial.get(material)!) changedKeys.add(key);
        }
      }

      materials = nextMaterials;
    }
    if (!appearanceUnchanged)
      for (const material of materials) {
        if (!candidate.materials.has(material))
          candidate.materials.set(
            material,
            !this.dirtyMaterials.has(material) && this.materialSubscriptionCaptures.has(material)
              ? this.materialSubscriptionCaptures.get(material)!
              : captureMaterial(material),
          );
      }
    const count = rows.length;
    const changed = [...changedKeys].flatMap((key) => {
      const index = this.rowByKey.get(key);
      return index === undefined ? [] : [index];
    });
    for (const index of changed) touched.add(index);
    const edits: GeometryRowEdit[] = [];
    for (const index of touched) {
      if (index >= count) continue;
      const row = rows[index]!;
      edits.push({ index, previous: previousIndex(row.key) ?? -1, changed: changedKeys.has(row.key) });
    }
    const removed = Uint32Array.from(
      [...keyUndo].flatMap(([key, old]) => (old !== undefined && !this.rowByKey.has(key) ? [old] : [])),
    );
    const changedIndices = Uint32Array.from(changed);
    const maxDepth = depths.size ? Math.max(...depths.keys()) : 0;
    const { traversal, visible, raster, rootWork } = totals;
    const columnTransaction = this.columns.beginDelta(count, edits, removed);
    const retainedIndices = columnTransaction.retained;
    candidate.rollbackColumns = columnTransaction.abort;
    const {
      geometryIndices,
      geometryProfileIndices,
      productTableSlots,
      productGenerations,
      instanceMaterials,
      currentTransforms,
      flags,
      boundsSpheres,
      boundsMin,
      boundsMax,
    } = columnTransaction.columns;
    for (const i of changed) {
      const row = rows[i]!;
      instanceMaterials[i] = materialIndices.get(row.material)!;
      geometryProfileIndices[i] = profileIndices.get(shadingGeometryProfileKey(row.profile))!;
      currentTransforms.set(row.primitive.transform, i * 16);
      if (!row.part) {
        geometryIndices[i] = 0;
        productTableSlots[i] = 0;
        productGenerations[i] = 0;
        flags[i] = authoredRowFlags(row) | GPU_INSTANCE_FLAGS.GeometryPending;
        continue;
      }
      const shard = row.part.shard;
      geometryIndices[i] = shard.assetReferenceBegin + row.localAsset;
      productTableSlots[i] = shard.productTableSlot;
      productGenerations[i] = shard.productGeneration;
      flags[i] = authoredRowFlags(row);
      const record = new DataView(
        shard.descriptor.assetRecords.buffer,
        shard.descriptor.assetRecords.byteOffset + row.localAsset * 128,
        128,
      );
      const sphereOverride = row.primitive.impostorBoundsSphere;
      if (sphereOverride !== undefined) {
        for (let k = 0; k < 4; k++) {
          boundsSpheres[i * 4 + k] = sphereOverride[k]!;
        }
      } else {
        for (let k = 0; k < 4; k++) {
          boundsSpheres[i * 4 + k] = record.getFloat32(32 + k * 4, true);
        }
      }
      for (let k = 0; k < 3; k++) {
        boundsMin[i * 3 + k] = record.getFloat32(48 + k * 4, true);
        boundsMax[i * 3 + k] = record.getFloat32(60 + k * 4, true);
      }
      if ((budgetedStartup || i % 128 === 127) && performance.now() - sliceAt >= 2) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        sliceAt = performance.now();
        if (this.disposed) {
          throw new Error("Scene was released during publication construction");
        }
      }
    }
    let impostorLayers: Map<number, number> | undefined;
    let instanceOmms: Array<SparseOpacityMicromapN3 | undefined> | undefined;
    let rejectedOmmCount = 0;
    for (let i = 0; i < count; i++) {
      const row = rows[i]!;
      const layer = row.primitive.impostorLayer;
      if (layer !== undefined && row.part !== undefined) {
        impostorLayers ??= new Map<number, number>();
        impostorLayers.set(geometryIndices[i]!, layer);
      }
      const resolvedOmm = resolveVerifiedInstanceOmm(row, geometryIndices[i]!);
      if (resolvedOmm.rejected) {
        rejectedOmmCount++;
      } else if (resolvedOmm.omm !== undefined) {
        instanceOmms ??= new Array(count);
        instanceOmms[i] = resolvedOmm.omm;
      }
    }
    const source: VirtualGeometrySceneSource = {
      count,
      materials,
      geometryProfiles: profiles,
      assetCount: Math.max(
        1,
        previousSource?.assetCount ?? 0,
        ...[...partUndo.keys()]
          .filter((part) => parts.has(part))
          .map((part) => part.shard.assetReferenceBegin + part.shard.assetCount),
      ),
      hierarchyMaxDepth: maxDepth,
      hierarchyTraversalCapacity: Math.max(1, traversal),
      hierarchyVisibleClusterCapacity: Math.max(1, visible),
      hierarchyRasterWorkCapacity: Math.max(1, raster),
      hierarchyRootWorkCapacity: rootWork,
      geometryIndices,
      geometryProfileIndices,
      materialIndices: instanceMaterials,
      currentTransforms,
      productTableSlots,
      productGenerations,
      flags,
      boundsSpheres,
      boundsMin,
      boundsMax,
      validatedInstanceOmms: true,
      ...(rejectedOmmCount > 0 ? { rejectedOmmCount } : {}),
      ...(impostorLayers !== undefined ? { impostorLayers } : {}),
      ...(instanceOmms !== undefined ? { instanceOmms } : {}),
    };
    if (previousSource)
      publishGeometrySceneDelta(source, {
        previous: previousSource,
        changed: changedIndices,
        edits,
        removed,
        ...(appearanceUnchanged ? { appearanceUnchanged: true as const } : {}),
      });
    const publish = (fence: Promise<void>) => {
      columnTransaction.commit();
      candidate.rollbackColumns = undefined;
      for (const key of this.unsettledMotion.keys()) {
        if (!this.rowByKey.has(key)) {
          this.unsettledMotion.delete(key);
        }
      }
      for (const index of touched) {
        if (index >= count) continue;
        const row = rows[index]!;
        const old = previousRow(row.key);
        if (old === undefined || row.primitive.transform.some((v, i) => v !== old.primitive.transform[i])) {
          this.unsettledMotion.set(row.key, frameId());
        }
      }
      rowsClosed = true;
      this.rowsPending = false;
      this.committedRowResolver = undefined;
      candidate.rollbackRows = undefined;
      this.workTotals = totals;
      for (const key of affected) this.directoryDirty.delete(key);
      this.revision = candidate.revision;
      this.publishedMembershipRevision = candidate.membershipRevision;
      this.publishedModels = new Set(contentRevisions.keys());
      this.pendingModelCount = undefined;
      if (this.lastStreaming !== null) {
        const published = this.modelDirectory.isReady ? this.modelDirectory.modelCount - this.pendingModels : 0;
        this.lastStreaming = Object.freeze({
          ...this.lastStreaming,
          publishedModels: published,
          remainingModels: Math.max(0, this.lastStreaming.totalModels - published)
        });
      }
      candidate.rollbackAuthoring = undefined;
      this.nodes = candidate.nodes;
      this.sources = candidate.sources;
      this.rows = rows;
      this.publishedSource = source;
      this.materialIndices = materialIndices;
      if (!appearanceUnchanged) {
        for (const [material, unsubscribe] of this.materialSubscriptions) {
          const capture = this.materialSubscriptionCaptures.get(material)!;
          if (!materialIndices.has(material) || !materialIsCurrent(material, capture)) {
            unsubscribe();
            this.materialSubscriptions.delete(material);
            this.materialSubscriptionCaptures.delete(material);
          }
        }
        for (const material of materials) {
          // Never acknowledge a mutation which arrived after candidate capture.
          if (materialIsCurrent(material, candidate.materials.get(material)!))
            this.dirtyMaterials.delete(material);
          if (this.materialSubscriptions.has(material)) continue;
          const changed = () => {
            this.appearanceRevision++;
            this.dirtyMaterials.add(material);
          };
          material.onStructureChanged.add(changed);
          const textures = material.textures;
          for (const texture of textures) texture.onChanged.add(changed);
          this.materialSubscriptions.set(material, () => {
            material.onStructureChanged.remove(changed);
            for (const texture of textures) texture.onChanged.remove(changed);
          });
          this.materialSubscriptionCaptures.set(material, captureMaterial(material));
        }
        for (const material of this.dirtyMaterials) {
          if (!materialIndices.has(material)) this.dirtyMaterials.delete(material);
        }
      }
      for (const source of this.dirtySources) {
        if (candidate.sources.get(source)?.revision === source.revision) this.dirtySources.delete(source);
      }
      this.contentDirty =
        [...contentRevisions].some(([id, revision]) => this.leases.get(id)?.revision !== revision) ||
        [...candidate.wanted.keys()].some((id) => !candidate.admitted.has(id));
      this.contentRevisions = contentRevisions;
      for (const [identity, revision] of contentRevisions) {
        if (this.leases.get(identity)?.revision === revision) this.arrivedModels.delete(identity);
      }
      for (const [id, lease] of this.leases) {
        const revision = contentRevisions.get(id);
        if (revision !== undefined) lease.publish(revision, fence);
      }
      for (const [key, asset] of candidate.procedural) {
        if (!this.procedural.has(key)) {
          this.procedural.set(key, asset.acquire());
        }
      }
      for (const [key, asset] of this.procedural) {
        if (!this.modelDirectory.contains(asset._contentIdentity)) {
          this.procedural.delete(key);
          asset.release();
        }
      }
      for (const [id, lease] of this.leases) {
        if (!this.modelDirectory.contains(id)) {
          this.leases.delete(id);
          this.arrivedModels.delete(id);
          this.leaseSubscriptions.get(id)?.();
          this.leaseSubscriptions.delete(id);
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
      retained: retainedIndices,
      isCurrent: () =>
        this.isCurrent(candidate) &&
        preservesPublishedCoverage() &&
        [...contentRevisions].every(([id, revision]) => this.leases.get(id)?.revision === revision),
      isSuperseded,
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
          },
        });
      },
    };
  }
  async dispose(fence: Promise<void>): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.cancelPreparation(new Error("Scene publication was released"));
    this.disposed = true;
    this.scene.onRenderSourceChanged.remove(this.sourceChanged);
    for (const unsubscribe of this.materialSubscriptions.values()) unsubscribe();
    for (const unsubscribe of this.leaseSubscriptions.values()) unsubscribe();
    this.materialSubscriptions.clear();
    this.leaseSubscriptions.clear();
    this.candidate?.release();
    this.candidate = undefined;
    const leases = [...this.leases.values()];
    this.leases.clear();
    this.arrivedModels.clear();
    this.nodes.clear();
    this.sources.clear();
    this.rows = [];
    this.rowsByPlacement.clear();
    this.rowsByMaterial.clear();
    this.materialIndices.clear();
    this.directoryDirty.clear();
    this.partRefCounts.clear();
    this.depthRefCounts.clear();
    this.workTotals = { traversal: 0, visible: 0, raster: 0, rootWork: 0 };
    this.directoryPlacements.clear();
    this.placementsByContent.clear();
    this.directoryNodes.clear();
    this.directorySourceKeys.clear();
    this.publishedSource = undefined;
    this.columns.clear();
    this.rowByKey.clear();
    this.unsettledMotion.clear();
    this.rowsPending = false;
    this.committedRowResolver = undefined;
    for (const asset of this.procedural.values()) {
      asset.release();
    }
    this.procedural.clear();
    await Promise.all(leases.map((lease) => lease.release(fence)));
    await this.content.releaseWorld(this, fence);
    await this.modelDirectory.dispose(fence);
    this.directoryPlacements.clear();
  }
}
