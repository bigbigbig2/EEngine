import type { AnimationClip } from "../animation/AnimationClip.js";
import { ReadonlyNumericView } from "../core/math/ReadonlyNumericView.js";
import { Transform3D } from "../core/math/Transform3D.js";
import { mat4Identity, mat4Multiply } from "../core/math/Mat4.js";
import type { GlbCookMaterialDomain, GlbCookTextureInfo } from "../loaders/gltf/streaming/GlbSceneCatalog.js";
import type { SparseOpacityMicromapN3 } from "../geometry/SparseOpacityMicromap.js";

export interface ModelNodeInput {
  readonly id: number;
  readonly parentId: number | null;
  readonly name?: string;
  readonly localMatrix: ArrayLike<number>;
  readonly trs?: {
    readonly translation: readonly number[];
    readonly rotation: readonly number[];
    readonly scale: readonly number[];
  };
  readonly camera?: Readonly<Record<string, unknown>>;
  readonly light?: Readonly<Record<string, unknown>>;
  readonly skinIndex?: number;
  readonly defaultWeights?: readonly number[];
}

export interface ModelNodeDefinition {
  readonly id: number;
  readonly parentId: number | null;
  readonly name: string;
  readonly localMatrix: ReadonlyNumericView;
  readonly defaultWorldMatrix: ReadonlyNumericView;
  readonly translation: readonly number[];
  readonly rotation: readonly number[];
  readonly scale: readonly number[];
  readonly isTrs: boolean;
  readonly camera?: Readonly<Record<string, unknown>>;
  readonly light?: Readonly<Record<string, unknown>>;
  readonly skinIndex?: number;
  readonly defaultWeights?: readonly number[];
}

export interface ModelPrimitiveInput {
  readonly nodeId: number;
  readonly geometryIndex: number;
  readonly materialSlot: number;
  readonly localMatrix?: ArrayLike<number>;
  readonly flags?: number;
  /** Offline source primitive ordinal; query triangle IDs remain domain-local. */
  readonly sourcePrimitive?: number;
  /** Conservative geometry-local sphere for model demand before page metadata.
   * Missing bounds remain explicitly unbounded, never silently culled. */
  readonly boundsSphere?: readonly [number, number, number, number];
  /** Optional pre-baked OctahedralImpostorAtlas layer index bound to this primitive's geometry. */
  readonly impostorLayer?: number;
  /** Optional shared whole-tree bounding sphere overriding the primitive sphere for synchronized impostor switching. */
  readonly impostorBoundsSphere?: readonly [number, number, number, number];
  /** Multi-primitive tree follower: exits VG with its master without emitting a duplicate billboard. */
  readonly impostorFollower?: boolean;
  /** Diagnostic/comparison override: always routes this instance to its Octahedral Impostor when impostors are enabled. */
  readonly impostorForce?: boolean;
  /** Diagnostic/comparison override: retains 16^3 canopy volume AO while never switching away from 3D geometry. */
  readonly impostorDisableSwitch?: boolean;
  /** Optional offline/runtime-baked N=3 SW-OMM for MASK foliage/cutout primitives. */
  readonly opacityMicromap?: SparseOpacityMicromapN3;
}

export interface ModelPrimitiveDefinition extends Omit<ModelPrimitiveInput, "localMatrix"> {
  readonly localMatrix: ReadonlyNumericView;
}

export interface ModelDeformationPrimitiveInput {
  readonly nodeId: number;
  readonly materialSlot: number;
  readonly localMatrix?: ArrayLike<number>;
  readonly flags?: number;
  readonly vertexCount: number;
  /** 64 B/vtx (16 floats): [pos.xyz, windWeight, normal.xyz, 0, tangent.xyz, sign, uv0.xy, 0, 0]. */
  readonly baseVertices: Float32Array;
  /** 32 B/vtx: [joints u32x4, weights f32x4]. */
  readonly skinData: ArrayBuffer;
  readonly indices: Uint32Array;
  readonly morphCount: number;
  readonly morphDeltas: Float32Array;
  readonly defaultMorphWeights: Float32Array;
  readonly enableSkinning: boolean;
  readonly enableMorph: boolean;
  readonly jointNodeIds: Uint32Array;
  readonly inverseBindMatrices: Float32Array;
}

export interface ModelDeformationPrimitiveDefinition
  extends Omit<ModelDeformationPrimitiveInput, "localMatrix"> {
  readonly localMatrix: ReadonlyNumericView;
}

/** One shared, owned definition. Nodes must be supplied in parent-first order. */
export class ModelDefinition {
  readonly nodes: readonly ModelNodeDefinition[];
  readonly primitives: readonly ModelPrimitiveDefinition[];
  readonly deformationPrimitives: readonly ModelDeformationPrimitiveDefinition[];
  readonly materials: readonly GlbCookMaterialDomain[];
  readonly textures: readonly GlbCookTextureInfo[];
  readonly animations: readonly AnimationClip[];
  readonly #byId = new Map<number, ModelNodeDefinition>();

  constructor(input: {
    nodes: readonly ModelNodeInput[];
    primitives: readonly ModelPrimitiveInput[];
    deformationPrimitives?: readonly ModelDeformationPrimitiveInput[];
    materials: readonly GlbCookMaterialDomain[];
    textures?: readonly GlbCookTextureInfo[];
    animations?: readonly AnimationClip[];
  }) {
    this.nodes = Object.freeze(
      input.nodes.map((node) => {
        if (!Number.isSafeInteger(node.id) || node.id < 0 || this.#byId.has(node.id))
          throw new Error("Model node ID is invalid or duplicated");
        const parent = node.parentId === null ? undefined : this.#byId.get(node.parentId);
        if (node.parentId !== null && !parent)
          throw new Error("Model hierarchy must be acyclic and parent-first");
        const transform = new Transform3D().setMatrix(node.localMatrix);
        if (node.trs) {
          const { translation, rotation, scale } = node.trs;
          if (
            translation.length !== 3 ||
            rotation.length !== 4 ||
            scale.length !== 3 ||
            Math.abs(Math.hypot(...rotation) - 1) > 1e-4
          )
            throw new Error("Model TRS defaults are invalid");
          const authored = new Transform3D();
          authored.setTrs(
            { x: translation[0]!, y: translation[1]!, z: translation[2]! },
            { x: rotation[0]!, y: rotation[1]!, z: rotation[2]!, w: rotation[3]! },
            { x: scale[0]!, y: scale[1]!, z: scale[2]! }
          );
          if (!Array.from(authored.matrix).every((value, i) => value === Math.fround(node.localMatrix[i]!)))
            throw new Error("Model TRS defaults disagree with the authored matrix");
        }
        const local = Float32Array.from(transform.matrix);
        const world = parent
          ? mat4Multiply(new Float32Array(16), parent.defaultWorldMatrix, local)
          : local.slice();
        if (!world.every(Number.isFinite)) throw new RangeError("Model default world transform overflow");
        const definition = Object.freeze({
          id: node.id,
          parentId: node.parentId,
          name: node.name ?? "",
          localMatrix: new ReadonlyNumericView(local),
          defaultWorldMatrix: new ReadonlyNumericView(world),
          translation: Object.freeze([...(node.trs?.translation ?? transform.position.toArray())]),
          rotation: Object.freeze([
            ...(node.trs?.rotation ?? [
              transform.quaternion.x,
              transform.quaternion.y,
              transform.quaternion.z,
              transform.quaternion.w
            ])
          ]),
          scale: Object.freeze([...(node.trs?.scale ?? transform.scale.toArray())]),
          isTrs: !!node.trs || transform.isTrs,
          ...(node.camera ? { camera: immutableRecord(node.camera) } : {}),
          ...(node.light ? { light: immutableRecord(node.light) } : {}),
          ...(node.skinIndex !== undefined ? { skinIndex: node.skinIndex } : {}),
          ...(node.defaultWeights !== undefined
            ? { defaultWeights: Object.freeze([...node.defaultWeights]) }
            : {})
        });
        this.#byId.set(node.id, definition);
        return definition;
      })
    );
    this.materials = Object.freeze(
      input.materials.map((value) => immutableRecord(value) as unknown as GlbCookMaterialDomain)
    );
    this.textures = Object.freeze(
      (input.textures ?? []).map((value) => immutableRecord(value) as unknown as GlbCookTextureInfo)
    );
    this.primitives = Object.freeze(
      input.primitives.map((primitive) => {
        this.node(primitive.nodeId);
        if (
          !Number.isSafeInteger(primitive.geometryIndex) ||
          primitive.geometryIndex < 0 ||
          !Number.isSafeInteger(primitive.materialSlot) ||
          !this.materials[primitive.materialSlot]
        )
          throw new RangeError("Model primitive binding is invalid");
        if (
          primitive.flags !== undefined &&
          (!Number.isInteger(primitive.flags) || primitive.flags < 0 || (primitive.flags & ~7) !== 0)
        )
          throw new RangeError("Model primitive flags are invalid");
        if (
          primitive.sourcePrimitive !== undefined &&
          (!Number.isSafeInteger(primitive.sourcePrimitive) ||
            primitive.sourcePrimitive < 0 ||
            primitive.sourcePrimitive >= 0xffffffff)
        ) {
          throw new RangeError("Model source primitive identity is invalid");
        }
        if (
          primitive.boundsSphere &&
          (primitive.boundsSphere.length !== 4 ||
            !primitive.boundsSphere.every(Number.isFinite) ||
            primitive.boundsSphere[3] < 0)
        )
          throw new RangeError("Model primitive demand sphere is invalid");
        return Object.freeze({
          ...primitive,
          ...(primitive.boundsSphere
            ? {
                boundsSphere: Object.freeze([...primitive.boundsSphere]) as readonly [
                  number,
                  number,
                  number,
                  number
                ]
              }
            : {}),
          localMatrix: new ReadonlyNumericView(
            Float32Array.from(new Transform3D().setMatrix(primitive.localMatrix ?? mat4Identity()).matrix)
          )
        });
      })
    );
    this.deformationPrimitives = Object.freeze(
      (input.deformationPrimitives ?? []).map((primitive) => {
        this.node(primitive.nodeId);
        if (
          !Number.isSafeInteger(primitive.materialSlot) ||
          !this.materials[primitive.materialSlot] ||
          !Number.isSafeInteger(primitive.vertexCount) ||
          primitive.vertexCount <= 0
        ) {
          throw new RangeError("Model deformation primitive binding is invalid");
        }
        for (let j = 0; j < primitive.jointNodeIds.length; j++) {
          this.node(primitive.jointNodeIds[j]!);
        }
        return Object.freeze({
          ...primitive,
          localMatrix: new ReadonlyNumericView(
            Float32Array.from(new Transform3D().setMatrix(primitive.localMatrix ?? mat4Identity()).matrix)
          )
        });
      })
    );
    this.animations = Object.freeze([...(input.animations ?? [])]);
    for (const clip of this.animations)
      for (const channel of clip.channels) {
        const node = this.node(channel.nodeId);
        if (channel.property !== "weights" && !node.isTrs)
          throw new Error("Animated model nodes must have editable TRS defaults");
      }
    Object.freeze(this);
  }

  node(id: number): ModelNodeDefinition {
    const node = this.#byId.get(id);
    if (!node) throw new RangeError(`Model node ${id} is not part of the selected scene`);
    return node;
  }
}

/** Metadata, unlike image/page bytes, is small JSON and deeply immutable. */
export function immutableRecord(value: object): Readonly<Record<string, unknown>> {
  const copy = structuredClone(value);
  const freeze = (entry: unknown): void => {
    if (entry !== null && typeof entry === "object") {
      for (const child of Object.values(entry)) freeze(child);
      Object.freeze(entry);
    }
  };
  freeze(copy);
  return copy as Readonly<Record<string, unknown>>;
}
