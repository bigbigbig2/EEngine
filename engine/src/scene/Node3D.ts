import { Transform3D } from "../core/math/Transform3D.js";
import type { TransformVector3, TransformQuaternion } from "../core/math/Transform3D.js";
import { ReadonlyNumericView } from "../core/math/ReadonlyNumericView.js";
import { Vec3 } from "../core/math/Vec3.js";
import { mat4Identity, mat4Invert, mat4Multiply } from "../core/math/Mat4.js";
import { ChangeSignal } from "../core/Signal.js";

let nextNodeId = 0;
const worldScratch = mat4Identity();

/** The spatial edge used by an authored model part, not a proxy Node. */
export interface ModelNodeParent {
  readonly isModelNodeHandle: true;
  readonly owner: Node3D;
  readonly worldMatrix: ReadonlyNumericView;
  readonly worldRevision: number;
  readonly children: readonly Node3D[];
  assertAlive(): void;
  remove(...children: Node3D[]): boolean;
}
export type NodeParent = Node3D | ModelNodeParent;

/** @internal Completed move; consumers capture the old world before relocation. */
export interface NodeReparentEvent {
  readonly node: Node3D;
  readonly oldParent: Node3D;
  readonly newParent: Node3D;
  readonly previousGlobals: readonly { node: Node3D; matrix: Float32Array }[];
}

/** Spatial identity and hierarchy only. GPU resources belong to the runtime. */
export class Node3D {
  readonly id = nextNodeId++;
  name = "";
  readonly #local = new Transform3D();
  readonly #world = mat4Identity();
  readonly #worldView = new ReadonlyNumericView(this.#world);
  #parent: Node3D | null = null;
  #modelParent: ModelNodeParent | undefined;
  #partChildren: Map<ModelNodeParent, { children: Node3D[]; view: readonly Node3D[] | null }> | undefined;
  #children: Node3D[] = [];
  #childrenView: readonly Node3D[] | null = null;
  #localDirty = false;
  #subtreeDirty = false;
  #dirtyChildren: Set<Node3D> | null = null;
  #childrenNeedWorldUpdate = false;
  #worldRevision = 0;
  #parentRevision = -1;
  /** @internal Registry notifications, not an application event bus. */
  readonly _onChildAdded = new ChangeSignal<Node3D, Node3D>();
  /** @internal */
  readonly _onChildRemoved = new ChangeSignal<Node3D, Node3D>();
  readonly onTransformChanged = new ChangeSignal<Node3D>();
  /** @internal */
  readonly _onReparented = new ChangeSignal<NodeReparentEvent>();
  declare readonly isNode3D: boolean;

  constructor() {
    this.#local.onChanged.add(this.onLocalChanged, this);
  }

  get localTransform(): Transform3D {
    return this.#local;
  }
  get localMatrix(): ReadonlyNumericView {
    return this.#local.matrix;
  }
  get worldMatrix(): ReadonlyNumericView {
    this.ensureWorldMatrix();
    return this.#worldView;
  }
  get position(): TransformVector3 {
    return this.#local.position;
  }
  get quaternion(): TransformQuaternion {
    return this.#local.quaternion;
  }
  get scale(): TransformVector3 {
    return this.#local.scale;
  }
  get parent(): NodeParent | null {
    return this.#modelParent ?? this.#parent;
  }

  /** @internal Registry ancestry follows the owning model, not a fabricated node tree. */
  get _hierarchyParent(): Node3D | null {
    return this.#parent;
  }

  /** @internal */
  get _worldRevision(): number {
    this.ensureWorldMatrix();
    return this.#worldRevision;
  }
  get children(): readonly Node3D[] {
    return (this.#childrenView ??= Object.freeze(this.#children.slice()));
  }

  private onLocalChanged(): void {
    // The registry snapshots the last world value before lazy invalidation.
    this.onTransformChanged.send1(this);
    this.#localDirty = true;
    this.markSubtreeDirty();
  }

  private markSubtreeDirty(): void {
    this.#subtreeDirty = true;
    for (
      let child: Node3D = this, parent = child.#parent;
      parent !== null;
      child = parent, parent = parent.#parent
    ) {
      (parent.#dirtyChildren ??= new Set()).add(child);
      if (parent.#subtreeDirty) {
        break;
      }
      parent.#subtreeDirty = true;
    }
  }

  private ensureWorldMatrix(): void {
    this.#parent?.ensureWorldMatrix();
    const parentWorld =
      this.#modelParent?.worldMatrix ?? (this.#parent === null ? undefined : this.#parent.#world);
    const revision =
      this.#modelParent?.worldRevision ?? (this.#parent === null ? -1 : this.#parent.#worldRevision);
    if (!this.#localDirty && this.#parentRevision === revision) {
      return;
    }
    if (this.#parent === null) {
      worldScratch.set(this.#local.matrix);
    } else {
      mat4Multiply(worldScratch, parentWorld!, this.#local.matrix);
    }
    if (!worldScratch.every(Number.isFinite)) {
      throw new RangeError("World transform exceeds finite float32 range");
    }
    this.#world.set(worldScratch);
    this.#localDirty = false;
    this.#parentRevision = revision;
    this.#worldRevision++;
    this.#childrenNeedWorldUpdate = true;
    this.onWorldMatrixUpdated();
  }

  protected onWorldMatrixUpdated(): void {}

  updateMatrices(): void {
    const revision = this.#worldRevision;
    this.ensureWorldMatrix();
    if (!this.#subtreeDirty && !this.#childrenNeedWorldUpdate && revision === this.#worldRevision) {
      return;
    }
    const children = this.#childrenNeedWorldUpdate ? this.graphChildren() : this.#dirtyChildren;
    for (const child of children ?? []) {
      child.updateMatrices();
    }
    this.#dirtyChildren?.clear();
    this.#childrenNeedWorldUpdate = false;
    this.#subtreeDirty = false;
  }

  setLocalMatrix(matrix: ArrayLike<number>): void {
    this.#local.setMatrix(matrix);
  }

  setWorldMatrix(matrix: ArrayLike<number>): void {
    if (this.#parent === null) {
      this.setLocalMatrix(matrix);
      return;
    }
    const inverse = mat4Identity();
    if (!mat4Invert(inverse, this.parent!.worldMatrix)) {
      throw new RangeError("Parent transform is not invertible");
    }
    this.setLocalMatrix(mat4Multiply(inverse, inverse, matrix));
  }

  getWorldPosition(out = new Vec3()): Vec3 {
    if (this.#parent === null) {
      return out.copy(this.#local.position);
    }
    const matrix = this.worldMatrix;
    return out.set(matrix[12]!, matrix[13]!, matrix[14]!);
  }

  setWorldPosition(value: { x: number; y: number; z: number }): void {
    if (this.#parent === null && this.#local.isTrs) {
      this.position.copy(value);
      return;
    }
    const matrix = Float32Array.from(this.worldMatrix);
    matrix[12] = value.x;
    matrix[13] = value.y;
    matrix[14] = value.z;
    this.setWorldMatrix(matrix);
  }

  get forward(): Vec3 {
    const m = this.worldMatrix;
    return new Vec3(m[8]!, m[9]!, m[10]!).normalize();
  }
  get right(): Vec3 {
    const m = this.worldMatrix;
    return new Vec3(m[0]!, m[1]!, m[2]!).normalize();
  }

  setDirection(direction: ArrayLike<number>): void {
    const x = direction[0]!,
      y = direction[1]!,
      z = direction[2]!;
    if (![x, y, z].every(Number.isFinite) || Math.hypot(x, y, z) === 0) {
      throw new RangeError("Direction must be a finite nonzero vector");
    }
    const position = this.getWorldPosition();
    this.lookAt({ x: position.x + x, y: position.y + y, z: position.z + z });
  }

  lookAt(target: { x: number; y: number; z: number }): void {
    if (this.#parent === null) {
      this.#local.lookAt(target);
      return;
    }
    const world = new Transform3D().setMatrix(this.worldMatrix);
    world.lookAt(target);
    this.setWorldMatrix(world.matrix);
  }

  copy(other: Node3D): void {
    if (this === other) {
      return;
    }
    this.name = other.name;
    this.#local.copy(other.#local);
  }

  clone(): this {
    const Constructor = this.constructor as new () => this;
    const node = new Constructor();
    node.copy(this);
    for (const child of this.#children) {
      node.add(child.clone());
    }
    return node;
  }

  traverse(callback: (node: Node3D) => void, thisArg?: unknown): void {
    callback.call(thisArg, this);
    for (const child of this.graphChildren()) {
      child.traverse(callback, thisArg);
    }
  }

  add(...children: Node3D[]): void {
    this.attach(children);
  }

  private *graphChildren(): IterableIterator<Node3D> {
    yield* this.#children;
    for (const part of this.#partChildren?.values() ?? []) yield* part.children;
  }

  /** @internal Model handles delegate edges, not transforms, to the Node owner. */
  static _addToModelPart(parent: ModelNodeParent, children: readonly Node3D[]): void {
    parent.assertAlive();
    parent.owner.attach(children, parent);
  }

  /** @internal */
  static _modelPartChildren(parent: ModelNodeParent): readonly Node3D[] {
    parent.assertAlive();
    const entry = parent.owner.#partChildren?.get(parent);
    if (!entry) return Object.freeze([]);
    return (entry.view ??= Object.freeze(entry.children.slice()));
  }

  /** @internal */
  static _removeFromModelPart(parent: ModelNodeParent, children: readonly Node3D[]): boolean {
    parent.assertAlive();
    return parent.owner.detach(children, parent);
  }

  protected beforeModelPoseChange(): void {
    this.onTransformChanged.send1(this);
  }
  protected afterModelPoseChange(): void {
    for (const part of this.#partChildren?.values() ?? [])
      for (const child of part.children) {
        child.#parentRevision = -2;
        child.markSubtreeDirty();
      }
  }

  private attach(children: readonly Node3D[], part?: ModelNodeParent): void {
    const unique = new Set(children);
    for (const child of unique) {
      if (!(child instanceof Node3D)) {
        throw new TypeError("A node can only contain nodes");
      }
      if (child.#parent !== null) {
        throw new Error("Node is already attached");
      }
      this.validateParent(child);
    }
    for (const child of unique) {
      child.#parent = this;
      child.#modelParent = part;
      child.#parentRevision = -2;
      this.childList(part).push(child);
      child.markSubtreeDirty();
      this.#childrenView = null;
      if (part) this.#partChildren!.get(part)!.view = null;
      this._onChildAdded.send2(this, child);
    }
  }

  private childList(part?: ModelNodeParent): Node3D[] {
    if (!part) return this.#children;
    const parts = (this.#partChildren ??= new Map());
    let entry = parts.get(part);
    if (!entry) {
      entry = { children: [], view: null };
      parts.set(part, entry);
    }
    return entry.children;
  }

  protected get canHaveParent(): boolean {
    return true;
  }

  private validateParent(child: Node3D): void {
    if (!child.canHaveParent) {
      throw new Error("A Scene root cannot be parented");
    }
    for (let ancestor: Node3D | null = this; ancestor !== null; ancestor = ancestor.#parent) {
      if (ancestor === child) {
        throw new Error("Cannot create a hierarchy cycle");
      }
    }
  }

  remove(...children: Node3D[]): boolean {
    return this.detach(children);
  }

  private detach(children: readonly Node3D[], part?: ModelNodeParent): boolean {
    let removed = false;
    for (const child of new Set(children)) {
      if (child.#parent !== this || child.#modelParent !== part) continue;
      const list = this.childList(part);
      const index = list.indexOf(child);
      if (index === -1) {
        continue;
      }
      list.splice(index, 1);
      if (part) this.#partChildren!.get(part)!.view = null;
      this.#dirtyChildren?.delete(child);
      this.#childrenView = null;
      child.#parent = null;
      child.#modelParent = undefined;
      child.#parentRevision = -2;
      child.markSubtreeDirty();
      this._onChildRemoved.send2(this, child);
      removed = true;
    }
    return removed;
  }

  reparent(parent: NodeParent | null, options: { preserveWorldTransform?: boolean } = {}): void {
    if (this.parent === parent) {
      return;
    }
    const owner = parent === null ? null : parent instanceof Node3D ? parent : parent.owner;
    if (parent !== null && !(parent instanceof Node3D)) parent.assertAlive();
    owner?.validateParent(this);
    let local: Float32Array | undefined;
    if (options.preserveWorldTransform) {
      local = Float32Array.from(this.worldMatrix);
      if (parent !== null) {
        const inverse = mat4Identity();
        if (!mat4Invert(inverse, parent.worldMatrix)) {
          throw new RangeError("Parent transform is not invertible");
        }
        mat4Multiply(local, inverse, local);
      }
    }
    const oldParent = this.#parent;
    if (oldParent === null) {
      if (local) {
        this.setLocalMatrix(local);
      }
      if (parent instanceof Node3D) parent.add(this);
      else if (parent) Node3D._addToModelPart(parent, [this]);
      return;
    }
    if (parent === null) {
      if (this.#modelParent) Node3D._removeFromModelPart(this.#modelParent, [this]);
      else oldParent.remove(this);
      if (local) {
        this.setLocalMatrix(local);
      }
      return;
    }
    const previousGlobals: { node: Node3D; matrix: Float32Array }[] = [];
    this.traverse((node) => previousGlobals.push({ node, matrix: Float32Array.from(node.worldMatrix) }));
    // Change local before moving, so registry observers still capture old ancestry.
    if (local) {
      this.setLocalMatrix(local);
    }
    const oldChildren = oldParent.childList(this.#modelParent);
    oldChildren.splice(oldChildren.indexOf(this), 1);
    if (this.#modelParent) oldParent.#partChildren!.get(this.#modelParent)!.view = null;
    oldParent.#dirtyChildren?.delete(this);
    oldParent.#childrenView = null;
    this.#parent = owner;
    this.#modelParent = parent instanceof Node3D ? undefined : parent;
    owner!.childList(this.#modelParent).push(this);
    if (this.#modelParent) owner!.#partChildren!.get(this.#modelParent)!.view = null;
    owner!.#childrenView = null;
    this.#parentRevision = -2;
    this.markSubtreeDirty();
    this._onReparented.send1({ node: this, oldParent, newParent: owner!, previousGlobals });
    owner!._onChildAdded.send2(owner!, this);
  }
}

Object.assign(Node3D.prototype, { isNode3D: true });
