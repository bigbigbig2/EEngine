import { Node3D, type ModelNodeParent, type NodeParent } from "./Node3D.js";
import { ModelDefinition } from "../assets/ModelDefinition.js";
import { AnimationPlayer, type AnimationClip } from "../animation/AnimationClip.js";
import { Transform3D, type TransformComponent } from "../core/math/Transform3D.js";
import { ReadonlyNumericView } from "../core/math/ReadonlyNumericView.js";
import { mat4FromTRS, mat4Identity, mat4Multiply } from "../core/math/Mat4.js";
import type { GlbCookMaterialDomain } from "../loaders/gltf/streaming/GlbSceneCatalog.js";
import type { GeometryProductProviderV1 } from "../assets/geometry-product/GeometryProductV1.js";
import type { GeometryProductRevisionSourceV1 } from "../assets/geometry-product/GeometryProductV1.js";
import type { ModelProductAppearance } from "../assets/ModelAsset.js";
import { geometryMaterialCompatibility } from "../assets/GeometryCookCompatibility.js";

export interface ModelInstanceContent {
  readonly identity: object;
  readonly disposed: boolean;
  readonly definition: ModelDefinition;
  /** Device admission scope; the authored definition and source stay complete. */
  readonly geometrySelection?: readonly number[];
  mapProduct(source: GeometryProductRevisionSourceV1): Promise<ModelProductAppearance>;
  resolveMaterials?(): Promise<readonly import("../material/StandardMaterial.js").StandardMaterial[]>;
  renderVariant(materials: readonly GlbCookMaterialDomain[]): ModelInstanceContent;
  retain(): () => void;
  acquireGeometry(
    materials: readonly GlbCookMaterialDomain[]
  ): GeometryProductProviderV1 & { release(): void; readonly settled: Promise<void> };
  readImage(
    index: number,
    signal?: AbortSignal
  ): Promise<{ readonly bytes: ArrayBuffer; readonly mimeType?: string }>;
}
const geometryContents = new WeakMap<ModelInstanceContent, Map<number, ModelInstanceContent>>();

/** A primitive demand retains only its asset roots, sharing the immutable
 * producer/material owner. Other consumers may independently demand siblings. */
export function modelGeometryContent(content: ModelInstanceContent, geometry: number): ModelInstanceContent {
  if (content.geometrySelection?.length === 1 && content.geometrySelection[0] === geometry) return content;
  let scopes = geometryContents.get(content);
  if (!scopes) geometryContents.set(content, (scopes = new Map()));
  let scope = scopes.get(geometry);
  if (!scope) {
    if (!content.definition.primitives.some((primitive) => primitive.geometryIndex === geometry))
      throw new RangeError("Geometry admission scope is outside the authored Model");
    scope = Object.freeze({
      identity: Object.freeze({}),
      definition: content.definition,
      geometrySelection: Object.freeze([geometry]),
      get disposed() {
        return content.disposed;
      },
      retain: () => content.retain(),
      acquireGeometry: (materials: readonly GlbCookMaterialDomain[]) => content.acquireGeometry(materials),
      mapProduct: (source: GeometryProductRevisionSourceV1) => content.mapProduct(source),
      ...(content.resolveMaterials ? { resolveMaterials: () => content.resolveMaterials!() } : {}),
      readImage: (index: number, signal?: AbortSignal) => content.readImage(index, signal),
      renderVariant: (materials: readonly GlbCookMaterialDomain[]) =>
        modelGeometryContent(content.renderVariant(materials), geometry)
    });
    scopes.set(geometry, scope);
  }
  return scope;
}
type Pose = {
  translation?: Float32Array;
  rotation?: Float32Array;
  scale?: Float32Array;
  weights?: Float32Array;
};
type Override = Pose & { matrix?: Float32Array; visible?: boolean; materials?: Map<number, number> };

/** One spatial root; immutable authored nodes are not expanded into Node objects. */
export class ModelInstance extends Node3D {
  readonly isModelInstance = true;
  #content: ModelInstanceContent | undefined;
  #release: (() => void) | undefined;
  readonly #handles = new Map<number, ModelNodeHandle>();
  readonly #overrides = new Map<number, Override>();
  #pose = new Map<number, Pose>();
  #candidatePose = new Map<number, Pose>();
  #candidateClip: AnimationClip | undefined;
  #revision = 0;
  readonly animations: AnimationPlayer;

  constructor(contentOrAsset: ModelInstanceContent | { readonly _renderContent: ModelInstanceContent }) {
    super();
    const content =
      "_renderContent" in contentOrAsset ? contentOrAsset._renderContent : contentOrAsset;
    this.#content = content;
    this.#release = content.retain();
    this.animations = new AnimationPlayer(content.definition.animations, (clip, time, scratch) =>
      this.applyAnimation(clip, time, scratch)
    );
  }

  /** Convenience forwarder advancing `this.animations` by `deltaSeconds`. */
  updateAnimation(deltaSeconds: number): void {
    this.assertAlive();
    this.animations.update(deltaSeconds);
  }
  protected override get canHaveParent(): boolean {
    this.assertAlive();
    return true;
  }
  override add(...children: Node3D[]): void {
    this.assertAlive();
    super.add(...children);
  }
  override reparent(parent: NodeParent | null, options: { preserveWorldTransform?: boolean } = {}): void {
    this.assertAlive();
    super.reparent(parent, options);
  }
  override copy(other: Node3D): void {
    this.assertAlive();
    if (!(other instanceof ModelInstance) || other.definition !== this.definition)
      throw new Error("ModelInstance.copy requires the same immutable definition");
    if (other === this) return;
    this.beforeModelPoseChange();
    super.copy(other);
    this.#overrides.clear();
    for (const [id, state] of other.#overrides) this.#overrides.set(id, structuredClone(state));
    this.#pose = structuredClone(other.#pose);
    this.#candidatePose.clear();
    this.#candidateClip = undefined;
    this.animations.copyState(other.animations);
    this.changed();
  }

  assertAlive(): void {
    if (!this.#content) throw new Error("Model instance has been disposed");
  }
  get definition(): ModelDefinition {
    this.assertAlive();
    return this.#content!.definition;
  }
  get poseRevision(): number {
    this.assertAlive();
    return this.#revision;
  }
  get editedNodeCount(): number {
    return this.#overrides.size;
  }
  get animatedNodeCount(): number {
    return this.#pose.size;
  }
  get nodeHandleCount(): number {
    return this.#handles.size;
  }
  /** @internal A device consumer can retain content after the application handle releases. */
  _acquireGeometry(materials = this.definition.materials) {
    this.assertAlive();
    return this.#content!.acquireGeometry(materials);
  }
  /** @internal Device-local caches key content ownership, never an application handle or URL. */
  get _contentIdentity(): object {
    this.assertAlive();
    return this.#content!.identity;
  }
  /** @internal Borrowed for synchronous capture; retain before awaiting. */
  get _renderContent(): ModelInstanceContent {
    this.assertAlive();
    return this.#content!;
  }
  /** @internal A per-primitive baked variant may share every ordinary instance
   * of that compatibility. Shader parameters/material slots remain independent. */
  _primitiveRenderContent(primitiveId: number, materialSlot: number): ModelInstanceContent {
    const content = this._renderContent;
    const original = this.definition.primitives[primitiveId]!.materialSlot;
    const from = this.definition.materials[original]!,
      to = this.definition.materials[materialSlot]!;
    const geometry = this.definition.primitives[primitiveId]!.geometryIndex;
    if (geometryMaterialCompatibility(from) === geometryMaterialCompatibility(to))
      return modelGeometryContent(content, geometry);
    const materials = [...this.definition.materials];
    materials[original] = { ...to, materialIndex: from.materialIndex };
    return modelGeometryContent(content.renderVariant(materials), geometry);
  }
  /** @internal */
  _readImageSource(index: number, signal?: AbortSignal) {
    this.assertAlive();
    return this.#content!.readImage(index, signal);
  }

  /** @internal Resolve shared authored StandardMaterials for dynamic deformed primitives. */
  async _resolveMaterials(): Promise<readonly import("../material/StandardMaterial.js").StandardMaterial[]> {
    this.assertAlive();
    return (await this.#content!.resolveMaterials?.()) ?? [];
  }

  getNode(id: number): ModelNodeHandle {
    this.definition.node(id);
    let handle = this.#handles.get(id);
    if (!handle) {
      handle = new ModelNodeHandle(this, id);
      this.#handles.set(id, handle);
    }
    return handle;
  }
  findNode(name: string): ModelNodeHandle | undefined {
    const matches = this.definition.nodes.filter((node) => node.name === name);
    if (matches.length > 1) throw new Error(`Model node name '${name}' is ambiguous; use its ID`);
    return matches.length ? this.getNode(matches[0]!.id) : undefined;
  }

  private changed(): void {
    this.#revision++;
    for (const handle of this.#handles.values()) handle.syncTransform();
    this.afterModelPoseChange();
  }

  private applyAnimation(clip: AnimationClip | undefined, time: number, scratch: Float32Array): void {
    this.assertAlive();
    // Sample/validate the complete candidate before changing any instance truth.
    const candidate = this.#candidatePose;
    const clipChanged = this.#candidateClip !== clip;
    if (clipChanged) candidate.clear();
    if (clip)
      for (const channel of clip.channels) {
        channel.sample(time, scratch);
        const pose = candidate.get(channel.nodeId) ?? {};
        const existing = pose[channel.property];
        const values =
          existing && existing.length === channel.componentCount
            ? existing
            : (pose[channel.property] = new Float32Array(channel.componentCount));
        for (let i = 0; i < channel.componentCount; i++) values[i] = scratch[i]!;
        candidate.set(channel.nodeId, pose);
      }
    const local = new Float32Array(16);
    for (const [id, pose] of candidate) {
      this.localMatrixFor(id, local, pose);
      if (!local.every(Number.isFinite))
        throw new RangeError("Animated local transform exceeds finite float32 range");
    }
    this.beforeModelPoseChange();
    if (clipChanged) this.#pose.clear();
    this.#candidatePose = this.#pose;
    this.#candidateClip = clip;
    this.#pose = candidate;
    this.changed();
  }

  /** @internal Component edits override only the edited property, not the whole animation pose. */
  writeOverride(id: number, component: TransformComponent, transform: Transform3D): void {
    this.assertAlive();
    const state = this.#overrides.get(id) ?? {};
    this.beforeModelPoseChange();
    if (component === "matrix") {
      state.matrix = Float32Array.from(transform.matrix);
      delete state.translation;
      delete state.rotation;
      delete state.scale;
    } else {
      if (state.matrix) {
        state.translation = Float32Array.from(transform.position);
        const q = transform.quaternion;
        state.rotation = new Float32Array([q.x, q.y, q.z, q.w]);
        state.scale = Float32Array.from(transform.scale);
        delete state.matrix;
      }
      if (component === "quaternion") {
        const q = transform.quaternion;
        state.rotation = new Float32Array([q.x, q.y, q.z, q.w]);
      } else {
        state[component === "position" ? "translation" : "scale"] = Float32Array.from(transform[component]);
      }
    }
    this.#overrides.set(id, state);
    this.changed();
  }

  clearOverride(id: number, component?: TransformComponent | "visible" | "materials"): void {
    this.definition.node(id);
    const state = this.#overrides.get(id);
    if (!state) return;
    this.beforeModelPoseChange();
    if (component === undefined) this.#overrides.delete(id);
    else {
      delete state[
        component === "position" ? "translation" : component === "quaternion" ? "rotation" : component
      ];
      if (!Object.keys(state).length) this.#overrides.delete(id);
    }
    this.changed();
  }

  /** @internal */
  localMatrixFor(id: number, out: Float32Array, pose = this.#pose.get(id)): Float32Array {
    const node = this.definition.node(id),
      state = this.#overrides.get(id);
    if (state?.matrix) {
      out.set(state.matrix);
      return out;
    }
    const translation = state?.translation ?? pose?.translation ?? node.translation;
    const rotation = state?.rotation ?? pose?.rotation ?? node.rotation;
    const scale = state?.scale ?? pose?.scale ?? node.scale;
    if (!node.isTrs) {
      out.set(node.localMatrix);
      return out;
    }
    return mat4FromTRS(
      out,
      { x: translation[0]!, y: translation[1]!, z: translation[2]! },
      { x: rotation[0]!, y: rotation[1]!, z: rotation[2]!, w: rotation[3]! },
      { x: scale[0]!, y: scale[1]!, z: scale[2]! }
    );
  }

  /** Returns live animated/overridden morph target weights for `id`, falling back to authored defaults. */
  getNodeWeights(id: number): readonly number[] {
    const node = this.definition.node(id);
    const state = this.#overrides.get(id);
    const pose = this.#pose.get(id);
    if (state?.weights) return Array.from(state.weights);
    if (pose?.weights) return Array.from(pose.weights);
    return node.defaultWeights ?? [];
  }

  /** Zero-allocation morph target weight copy into `out` (returns active weight count). */
  copyNodeWeights(id: number, out: Float32Array): number {
    const node = this.definition.node(id);
    const src = this.#overrides.get(id)?.weights ?? this.#pose.get(id)?.weights ?? node.defaultWeights;
    if (!src) {
      out.fill(0);
      return 0;
    }
    const n = Math.min(out.length, src.length);
    for (let i = 0; i < n; i++) {
      out[i] = src[i]!;
    }
    for (let i = n; i < out.length; i++) {
      out[i] = 0;
    }
    return n;
  }

  /** Overrides morph target weights for `id` (triggers poseRevision bump for GPU deformation sync). */
  setNodeWeights(id: number, weights: ArrayLike<number>): void {
    this.assertAlive();
    this.definition.node(id);
    this.beforeModelPoseChange();
    const state = this.#overrides.get(id) ?? {};
    state.weights = Float32Array.from(weights);
    this.#overrides.set(id, state);
    this.changed();
  }

  /** @internal Preserve authored TRS (including zero scale) in editable views. */
  fillNodeTransform(id: number, out: Transform3D): void {
    const node = this.definition.node(id),
      state = this.#overrides.get(id),
      pose = this.#pose.get(id);
    if (state?.matrix || !node.isTrs) {
      out.setMatrix(state?.matrix ?? node.localMatrix);
      return;
    }
    const p = state?.translation ?? pose?.translation ?? node.translation,
      q = state?.rotation ?? pose?.rotation ?? node.rotation,
      s = state?.scale ?? pose?.scale ?? node.scale;
    out.setTrs(
      { x: p[0]!, y: p[1]!, z: p[2]! },
      { x: q[0]!, y: q[1]!, z: q[2]!, w: q[3]! },
      { x: s[0]!, y: s[1]!, z: s[2]! }
    );
  }

  readonly #scratchLocal = new Float32Array(16);
  readonly #scratchChain: number[] = [];

  /** Writes a requested part only; no per-instance default hierarchy table. */
  nodeWorldMatrix(id: number, out: Float32Array): Float32Array {
    const definition = this.definition;
    if (!this.#overrides.size && !this.#pose.size) {
      mat4Multiply(out, this.worldMatrix, definition.node(id).defaultWorldMatrix);
      if (!out.every(Number.isFinite)) throw new RangeError("Model pose world transform overflow");
      return out;
    }
    const chain = this.#scratchChain;
    chain.length = 0;
    for (let node = definition.node(id); ; node = definition.node(node.parentId!)) {
      chain.push(node.id);
      if (node.parentId === null) break;
    }
    out.set(this.worldMatrix);
    const local = this.#scratchLocal;
    for (let i = chain.length - 1; i >= 0; i--) {
      mat4Multiply(out, out, this.localMatrixFor(chain[i]!, local));
    }
    if (!out.every(Number.isFinite)) throw new RangeError("Model pose world transform overflow");
    return out;
  }

  getNodeVisible(id: number): boolean {
    this.definition.node(id);
    return this.#overrides.get(id)?.visible ?? true;
  }
  setNodeVisible(id: number, value: boolean): void {
    this.definition.node(id);
    if (typeof value !== "boolean") throw new TypeError("Model visibility must be boolean");
    if (this.getNodeVisible(id) === value) return;
    this.beforeModelPoseChange();
    const state = this.#overrides.get(id) ?? {};
    state.visible = value;
    this.#overrides.set(id, state);
    this.changed();
  }
  setMaterialSlot(id: number, geometryIndex: number, slot: number): void {
    if (
      !this.definition.materials[slot] ||
      !this.definition.primitives.some((p) => p.nodeId === id && p.geometryIndex === geometryIndex)
    ) {
      throw new RangeError("Model material association is outside its definition");
    }
    this.beforeModelPoseChange();
    const state = this.#overrides.get(id) ?? {};
    (state.materials ??= new Map()).set(geometryIndex, slot);
    this.#overrides.set(id, state);
    this.changed();
  }

  /** CPU observation for the upcoming source publisher; no GPU resources/publication. */
  forEachPrimitive(
    visit: (
      geometryIndex: number,
      materialSlot: number,
      world: Float32Array,
      nodeId: number,
      primitiveId: number,
      flags: number
    ) => void
  ): void {
    const world = new Float32Array(16);
    for (let primitiveId = 0; primitiveId < this.definition.primitives.length; primitiveId++) {
      const primitive = this.definition.primitives[primitiveId]!;
      let visible = true;
      for (let node = this.definition.node(primitive.nodeId); ; node = this.definition.node(node.parentId!)) {
        if (!this.getNodeVisible(node.id)) {
          visible = false;
          break;
        }
        if (node.parentId === null) break;
      }
      if (!visible) continue;
      this.nodeWorldMatrix(primitive.nodeId, world);
      mat4Multiply(world, world, primitive.localMatrix);
      visit(
        primitive.geometryIndex,
        this.#overrides.get(primitive.nodeId)?.materials?.get(primitive.geometryIndex) ??
          primitive.materialSlot,
        world,
        primitive.nodeId,
        primitiveId,
        primitive.flags ?? 7
      );
    }
  }

  override clone(): this {
    this.assertAlive();
    const copy = new ModelInstance(this.#content!);
    copy.copy(this);
    for (const child of this.children) copy.add(child.clone());
    for (const [id, handle] of this.#handles)
      for (const child of handle.children) copy.getNode(id).add(child.clone());
    return copy as this;
  }

  dispose(): void {
    if (!this.#content) return;
    if (
      this.parent !== null ||
      this.children.length ||
      [...this.#handles.values()].some((handle) => handle.children.length)
    ) {
      throw new Error("Detach the model and all external attachments before disposal");
    }
    this.#release!();
    this.#release = undefined;
    this.#content = undefined;
    this.#overrides.clear();
    this.#pose.clear();
    this.#candidatePose.clear();
    this.#handles.clear();
    this.animations.dispose();
  }
}

/** A view into one authored part. It is deliberately not a Node3D. */
export class ModelNodeHandle implements ModelNodeParent {
  readonly isModelNodeHandle = true;
  readonly #world = mat4Identity();
  readonly #worldView = new ReadonlyNumericView(this.#world);
  #transform: Transform3D | undefined;
  #syncing = false;
  #poseRevision = -1;
  #rootRevision = -1;
  #worldRevision = 0;

  constructor(
    readonly owner: ModelInstance,
    readonly id: number
  ) {
    Object.freeze(this);
  }
  assertAlive(): void {
    this.owner.assertAlive();
  }
  get name(): string {
    return this.owner.definition.node(this.id).name;
  }
  get parent(): NodeParent {
    const parentId = this.owner.definition.node(this.id).parentId;
    return parentId === null ? this.owner : this.owner.getNode(parentId);
  }
  get children(): readonly Node3D[] {
    return Node3D._modelPartChildren(this);
  }
  add(...children: Node3D[]): void {
    Node3D._addToModelPart(this, children);
  }
  remove(...children: Node3D[]): boolean {
    return Node3D._removeFromModelPart(this, children);
  }

  get worldMatrix(): ReadonlyNumericView {
    this.assertAlive();
    const rootRevision = this.owner._worldRevision,
      poseRevision = this.owner.poseRevision;
    if (rootRevision !== this.#rootRevision || poseRevision !== this.#poseRevision) {
      this.owner.nodeWorldMatrix(this.id, this.#world);
      this.#poseRevision = poseRevision;
      this.#rootRevision = rootRevision;
      this.#worldRevision++;
    }
    return this.#worldView;
  }
  get worldRevision(): number {
    void this.worldMatrix;
    return this.#worldRevision;
  }
  get localTransform(): Transform3D {
    this.assertAlive();
    if (!this.#transform) {
      this.#transform = new Transform3D(() => this.assertAlive());
      this.syncTransform();
      this.#transform.onChanged.add((component: TransformComponent) => {
        if (!this.#syncing) this.owner.writeOverride(this.id, component, this.#transform!);
      });
    }
    return this.#transform;
  }
  get position() {
    return this.localTransform.position;
  }
  get quaternion() {
    return this.localTransform.quaternion;
  }
  get scale() {
    return this.localTransform.scale;
  }
  setLocalMatrix(matrix: ArrayLike<number>): void {
    this.localTransform.setMatrix(matrix);
  }
  clearOverride(component?: TransformComponent | "visible" | "materials"): void {
    this.owner.clearOverride(this.id, component);
  }
  get visible(): boolean {
    return this.owner.getNodeVisible(this.id);
  }
  set visible(value: boolean) {
    this.owner.setNodeVisible(this.id, value);
  }
  setMaterialSlot(geometryIndex: number, slot: number): void {
    this.owner.setMaterialSlot(this.id, geometryIndex, slot);
  }

  /** @internal Keep stable component views current without creating manual overrides. */
  syncTransform(): void {
    if (!this.#transform) return;
    this.#syncing = true;
    try {
      this.owner.fillNodeTransform(this.id, this.#transform);
    } finally {
      this.#syncing = false;
    }
  }
}
