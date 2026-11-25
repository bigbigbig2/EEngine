import { createGeometryCookRecipeV4, type GeometryCookRecipeV4 } from "../../GeometryCookRecipe.js";

import type { GeometryAppearanceProfile } from "../../GeometryAppearanceProfile.js";

export const WEB_GEOMETRY_COOKER_ABI_VERSION = 14;
export const WEB_GEOMETRY_CANONICAL_HEADER_BYTES = 128;
export const WEB_GEOMETRY_CANONICAL_DOMAIN_BYTES = 48;
export const WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS = 18;
export const WEB_GEOMETRY_CANONICAL_VERTEX_BYTES = WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS * 4;
export const WEB_GEOMETRY_RECIPE_BYTES = 96;
export const WEB_GEOMETRY_PAGE_BYTES = 262144;

export const WEB_GEOMETRY_ATTRIBUTE_POSITION = 1 << 0;
export const WEB_GEOMETRY_ATTRIBUTE_NORMAL = 1 << 1;
export const WEB_GEOMETRY_ATTRIBUTE_TANGENT = 1 << 2;
export const WEB_GEOMETRY_ATTRIBUTE_UV0 = 1 << 3;
export const WEB_GEOMETRY_ATTRIBUTE_UV1 = 1 << 4;
export const WEB_GEOMETRY_ATTRIBUTE_COLOR = 1 << 5;
export const WEB_GEOMETRY_MESHLET_OPAQUE = 1 << 0;
export const WEB_GEOMETRY_MESHLET_MASK = 1 << 1;
export const WEB_GEOMETRY_MESHLET_BLEND = 1 << 2;
export const WEB_GEOMETRY_MESHLET_TWO_SIDED = 1 << 3;
export const WEB_GEOMETRY_MESHLET_CASTS_SHADOW = 1 << 4;

const CANONICAL_MAGIC = new Uint8Array([0x4f, 0x45, 0x57, 0x47, 0x43, 0x41, 0x4e, 0x00]);
const RECIPE_MAGIC = new Uint8Array([0x4f, 0x45, 0x57, 0x47, 0x52, 0x43, 0x50, 0x00]);
const DOMAIN_GENERATE_NORMALS = 1;

const enum Section {
  AssetRecords = 1,
  RootNodeIds = 2,
  HierarchyNodes = 3,
  GroupDirectory = 4,
  PageRecords = 5,
  BootstrapPageIds = 6,
  VertexFormats = 7,
  RecipeHash = 8,
  PageBytes = 9,
  ContentManifestHash = 10,
  Query = 11,
  QueryPage = 12,
  Control = 13,
  MeshSdf = 14,
  MeshSdfPage = 15,
  MeshSdfEvidence = 16
}

/** Result codes for the two-phase payload stage (ADR-0017). */
export const WEB_GEOMETRY_COOK_PAGE_READY = 1;
/** The descriptor declares this PageID but its payload is not produced yet. */
export const WEB_GEOMETRY_COOK_PAGE_PENDING = 2;
/** The descriptor does not declare this PageID; the ID graph is not extended. */
export const WEB_GEOMETRY_COOK_PAGE_UNDECLARED = 3;

export interface WebCanonicalGeometryDomainV1 {
  readonly materialId: number;
  readonly emissionMask?: number;
  readonly meshletFlags: number;
  readonly attributeMask: number;
  readonly generateNormals: boolean;
  readonly appearance?: GeometryAppearanceProfile;
  /** 18 f32 values per vertex: position, normal, tangent, uv0, uv1, color. */
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
  readonly boundaryLocks?: Uint8Array;
  readonly preserveOpenBoundary?: boolean;
}

export interface WebGeometryCookDescriptorSectionsV1 {
  readonly assetRecords: Uint8Array;
  readonly rootNodeIds: Uint32Array;
  readonly hierarchyNodes: Uint8Array;
  readonly groupDirectory: Uint8Array;
  readonly pageRecords: Uint8Array;
  readonly bootstrapPageIds: Uint32Array;
  readonly activationPageIds: Uint32Array;
  readonly vertexFormats: Uint8Array;
  readonly recipeHash: Uint8Array;
  readonly contentManifestHash: Uint8Array;
  readonly queryIndex: Uint8Array;
  readonly controlIndex: Uint8Array;
}

export interface EmscriptenWebGeometryCookerModuleV1 {
  readonly HEAPU8: Uint8Array;
  _malloc(bytes: number): number;
  _free(address: number): void;
  _eengine_web_geometry_cook_abi_version(): number;
  _eengine_web_geometry_cook(
    canonical: number,
    canonicalBytes: number,
    recipe: number,
    recipeBytes: number,
    maxDecodedProductBytes: bigint
  ): number;
  _eengine_web_geometry_cook_plan(
    canonical: number,
    canonicalBytes: number,
    recipe: number,
    recipeBytes: number,
    maxDecodedProductBytes: bigint
  ): number;
  _eengine_web_geometry_cook_builder_begin(
    recipe: number,
    recipeBytes: number,
    maxDecodedProductBytes: bigint
  ): number;
  _eengine_web_geometry_cook_builder_append(
    builder: number,
    canonical: number,
    canonicalBytes: number
  ): number;
  _eengine_web_geometry_cook_builder_finish(builder: number): number;
  _eengine_web_geometry_cook_builder_destroy(builder: number): void;
  _eengine_web_geometry_cook_produce_page(
    handle: number,
    pageId: number,
    output: number,
    outputBytes: number
  ): number;
  _eengine_web_geometry_cook_page_status(handle: number, pageId: number): number;
  /** Optional Phase D hook. Older ABI-v2 artifacts may omit it. */
  _eengine_web_geometry_cook_release_page?(handle: number, pageId: number): number;
  _eengine_web_geometry_cook_destroy(handle: number): void;
  _eengine_web_geometry_cook_section_size(handle: number, section: number, index: number): number;
  _eengine_web_geometry_cook_copy_section(
    handle: number,
    section: number,
    index: number,
    output: number,
    outputBytes: number
  ): number;
  _eengine_web_geometry_cook_page_count(handle: number): number;
  _eengine_web_geometry_cook_last_error_size(): number;
  _eengine_web_geometry_cook_copy_last_error(output: number, outputBytes: number): number;
  /** GI P2-1c mesh SDF stage (ABI 12). */
  _eengine_web_geometry_cook_set_sdf_coverage(
    handle: number,
    asset: number,
    coverage: number,
    coverageBytes: number
  ): number;
  _eengine_web_geometry_cook_build_sdf(
    handle: number,
    maxInstanceScales: number,
    assetCount: number,
    threads: number
  ): number;
  _eengine_web_geometry_cook_sdf_begin(
    handle: number,
    maxInstanceScales: number,
    assetCount: number,
    threads: number
  ): number;
  /** Returns the assets still to build (0: section ready), or 0xffffffff on failure. */
  _eengine_web_geometry_cook_sdf_step(handle: number, maxAssets: number): number;
  /** ABI 13 (M2-1c-ii): complete OEGPACK 7 / ABI V5 pack of one canonical input. */
  _eengine_web_geometry_cook_v5_pack(
    canonicalInput: number,
    canonicalInputBytes: number,
    recipeInput: number,
    recipeInputBytes: number,
    positionStepLog2: number,
    maxPackBytes: bigint
  ): number;
  _eengine_web_geometry_cook_v5_pack_size(pack: number): number;
  _eengine_web_geometry_cook_v5_pack_copy(pack: number, output: number, outputBytes: number): number;
  _eengine_web_geometry_cook_v5_pack_destroy(pack: number): void;
}

/** Inputs of the mesh SDF stage, one entry per Product asset in asset order. */
export interface WebGeometryMeshSdfInputV1 {
  /** Largest linear placement scale of each asset (h = 0.1 m / scale in asset units). */
  readonly maxInstanceScales: readonly number[];
  /** ECOV alpha coverage of an asset's MASK material; absent keeps its MASK triangles excluded. */
  readonly maskCoverages?: readonly (Uint8Array | null | undefined)[];
  /** Worker threads of the pthread profile (portable-single always runs serially). */
  readonly threads?: number;
}

/** Raw output of the mesh SDF stage: section bytes (MeshSdfFormatV1) and decoded pages. */
export interface WebGeometryMeshSdfOutputV1 {
  readonly section: Uint8Array<ArrayBuffer>;
  readonly pages: readonly ArrayBuffer[];
  readonly evidence: Readonly<Record<string, number>>;
}

/**
 * Creates the pinned Nyx-derived cooker for an explicit main-thread/tool
 * Product cook. Runtime GLB loading continues to use the bounded Worker
 * factory; this helper is reserved for procedural Scene and validation paths
 * that deliberately own the cook call.
 */
export async function createDefaultWebGeometryCookerModule(): Promise<EmscriptenWebGeometryCookerModuleV1> {
  const moduleUrl = new URL("./vendor/eengine-web-geometry-cooker.mjs", import.meta.url);
  const wasmUrl = new URL("./vendor/eengine-web-geometry-cooker.wasm", import.meta.url);
  const loaded = (await import(/* @vite-ignore */ moduleUrl.href)) as {
    default?: (options?: Readonly<Record<string, unknown>>) => Promise<EmscriptenWebGeometryCookerModuleV1>;
  };
  const factory = loaded.default;
  if (factory === undefined) throw new Error("Web geometry cooker module has no default factory");
  return factory({
    locateFile: (file: string) => (file.endsWith(".wasm") ? wasmUrl.href : new URL(file, moduleUrl).href)
  });
}

export function encodeWebCanonicalGeometryV1(domains: readonly WebCanonicalGeometryDomainV1[]): ArrayBuffer {
  if (domains.length === 0 || domains.length > 0xffffffff)
    throw new RangeError("canonical geometry requires a non-empty u32 domain count");
  let vertexCount = 0,
    indexCount = 0;
  for (const domain of domains) {
    assertU32(domain.materialId, "materialId");
    const appearance = domain.appearance;
    if (
      appearance &&
      (![-1, 0, 1].includes(appearance.normalUvSet) ||
        appearance.uvWeights.length !== 4 ||
        appearance.uvWeights.some((w) => !Number.isFinite(Math.fround(w)) || w < 0))
    )
      throw new RangeError("invalid geometry appearance profile");
    if (
      appearance &&
      appearance.normalUvSet >= 0 &&
      (domain.attributeMask &
        (appearance.normalUvSet === 0 ? WEB_GEOMETRY_ATTRIBUTE_UV0 : WEB_GEOMETRY_ATTRIBUTE_UV1)) ===
        0
    )
      throw new RangeError("normal texture UV set is missing");
    assertU32(domain.meshletFlags, "meshletFlags");
    const knownAttributes =
      WEB_GEOMETRY_ATTRIBUTE_POSITION |
      WEB_GEOMETRY_ATTRIBUTE_NORMAL |
      WEB_GEOMETRY_ATTRIBUTE_TANGENT |
      WEB_GEOMETRY_ATTRIBUTE_UV0 |
      WEB_GEOMETRY_ATTRIBUTE_UV1 |
      WEB_GEOMETRY_ATTRIBUTE_COLOR;
    if (
      !Number.isInteger(domain.attributeMask) ||
      (domain.attributeMask & WEB_GEOMETRY_ATTRIBUTE_POSITION) === 0 ||
      (domain.attributeMask & ~knownAttributes) !== 0
    )
      throw new RangeError("attributeMask must contain POSITION and only known V3 attributes");
    const alphaModes =
      domain.meshletFlags &
      (WEB_GEOMETRY_MESHLET_OPAQUE | WEB_GEOMETRY_MESHLET_MASK | WEB_GEOMETRY_MESHLET_BLEND);
    const knownMeshletFlags =
      WEB_GEOMETRY_MESHLET_OPAQUE |
      WEB_GEOMETRY_MESHLET_MASK |
      WEB_GEOMETRY_MESHLET_BLEND |
      WEB_GEOMETRY_MESHLET_TWO_SIDED |
      WEB_GEOMETRY_MESHLET_CASTS_SHADOW;
    if (
      (domain.meshletFlags & ~knownMeshletFlags) !== 0 ||
      alphaModes === 0 ||
      (alphaModes & (alphaModes - 1)) !== 0
    )
      throw new RangeError("meshletFlags must contain exactly one alpha mode and only known V3 flags");
    if (
      !(domain.vertices instanceof Float32Array) ||
      domain.vertices.length % WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS !== 0 ||
      domain.vertices.length < WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS * 3
    )
      throw new RangeError("canonical domain vertices must contain at least three 18-f32 records");
    if (
      !(domain.indices instanceof Uint32Array) ||
      domain.indices.length === 0 ||
      domain.indices.length % 3 !== 0
    )
      throw new RangeError("canonical domain indices must be a non-empty triangle list");
    if (domain.generateNormals === ((domain.attributeMask & WEB_GEOMETRY_ATTRIBUTE_NORMAL) !== 0))
      throw new RangeError("generateNormals must be the inverse of the normal attribute bit");
    const domainVertexCount = domain.vertices.length / WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS;
    for (const value of domain.vertices)
      if (!Number.isFinite(value)) throw new RangeError("canonical vertex data must be finite");
    for (const index of domain.indices)
      if (index >= domainVertexCount) throw new RangeError("canonical index exceeds its domain vertex count");
    vertexCount = checkedU32Sum(vertexCount, domainVertexCount, "canonical vertex count");
    indexCount = checkedU32Sum(indexCount, domain.indices.length, "canonical index count");
  }
  const domainOffset = WEB_GEOMETRY_CANONICAL_HEADER_BYTES;
  const vertexOffset = alignUp(domainOffset + domains.length * WEB_GEOMETRY_CANONICAL_DOMAIN_BYTES, 16);
  const indexOffset = alignUp(vertexOffset + vertexCount * WEB_GEOMETRY_CANONICAL_VERTEX_BYTES, 16);
  const contactOffset = alignUp(indexOffset + indexCount * 4, 16);
  const totalBytes = alignUp(contactOffset + vertexCount, 16);
  if (!Number.isSafeInteger(totalBytes) || totalBytes > 0xffffffff)
    throw new RangeError("canonical geometry binary exceeds u32 ABI");
  const bytes = new Uint8Array(totalBytes),
    view = new DataView(bytes.buffer);
  bytes.set(CANONICAL_MAGIC);
  view.setUint32(8, WEB_GEOMETRY_COOKER_ABI_VERSION, true);
  view.setUint32(12, WEB_GEOMETRY_CANONICAL_HEADER_BYTES, true);
  view.setUint32(16, totalBytes, true);
  view.setUint32(20, domains.length, true);
  view.setUint32(24, vertexCount, true);
  view.setUint32(28, indexCount, true);
  view.setUint32(32, domainOffset, true);
  view.setUint32(36, vertexOffset, true);
  view.setUint32(40, indexOffset, true);
  view.setUint32(44, WEB_GEOMETRY_CANONICAL_VERTEX_BYTES, true);
  view.setUint32(48, WEB_GEOMETRY_CANONICAL_DOMAIN_BYTES, true);
  view.setUint32(52, contactOffset, true);
  let vertexBegin = 0,
    indexBegin = 0;
  for (let domainIndex = 0; domainIndex < domains.length; domainIndex++) {
    const domain = domains[domainIndex]!,
      domainVertexCount = domain.vertices.length / WEB_GEOMETRY_CANONICAL_VERTEX_FLOATS;
    const at = domainOffset + domainIndex * WEB_GEOMETRY_CANONICAL_DOMAIN_BYTES;
    view.setUint32(at, domain.emissionMask ?? 63, true);
    view.setUint32(at + 4, domain.meshletFlags, true);
    view.setUint16(at + 8, domain.attributeMask, true);
    view.setUint16(
      at + 10,
      (domain.generateNormals ? DOMAIN_GENERATE_NORMALS : 0) | (domain.preserveOpenBoundary ? 2 : 0),
      true
    );
    view.setUint32(at + 12, vertexBegin, true);
    view.setUint32(at + 16, domainVertexCount, true);
    view.setUint32(at + 20, indexBegin, true);
    view.setUint32(at + 24, domain.indices.length, true);
    view.setInt32(at + 28, domain.appearance?.normalUvSet ?? -1, true);
    for (let axis = 0; axis < 4; axis++)
      view.setFloat32(at + 32 + axis * 4, domain.appearance?.uvWeights[axis] ?? 0.1, true);
    const domainVertexOffset = vertexOffset + vertexBegin * WEB_GEOMETRY_CANONICAL_VERTEX_BYTES;
    domain.vertices.forEach((value, index) => view.setFloat32(domainVertexOffset + index * 4, value, true));
    domain.indices.forEach((value, index) =>
      view.setUint32(indexOffset + (indexBegin + index) * 4, value, true)
    );
    if (domain.boundaryLocks) {
      if (
        domain.boundaryLocks.length !== domainVertexCount ||
        domain.boundaryLocks.some((value) => value > 1)
      ) {
        throw new RangeError("Invalid canonical contact constraints");
      }
      bytes.set(domain.boundaryLocks, contactOffset + vertexBegin);
    }
    vertexBegin += domainVertexCount;
    indexBegin += domain.indices.length;
  }
  return bytes.buffer;
}

export function encodeWebGeometryCookRecipeV1(
  input: Partial<GeometryCookRecipeV4> = {},
  positionStepLog2: number | "auto" = "auto",
): ArrayBuffer {
  const recipe = createGeometryCookRecipeV4(input);
  if (!Number.isSafeInteger(recipe.bootstrapGeometryBudgetBytes) || recipe.bootstrapGeometryBudgetBytes < 0)
    throw new RangeError("bootstrapGeometryBudgetBytes must be a non-negative safe integer");
  if (positionStepLog2 !== "auto" && (!Number.isInteger(positionStepLog2) || positionStepLog2 < -40 || positionStepLog2 > -1))
    throw new RangeError("positionStepLog2 must be \"auto\" or an integer in [-40, -1]");
  const bytes = new Uint8Array(WEB_GEOMETRY_RECIPE_BYTES),
    view = new DataView(bytes.buffer);
  bytes.set(RECIPE_MAGIC);
  view.setUint32(8, WEB_GEOMETRY_COOKER_ABI_VERSION, true);
  view.setUint32(12, WEB_GEOMETRY_RECIPE_BYTES, true);
  view.setUint32(16, recipe.meshletMaxVertices, true);
  view.setUint32(20, recipe.meshletMinTriangles, true);
  view.setUint32(24, recipe.meshletMaxTriangles, true);
  view.setUint32(28, recipe.groupTargetMeshlets, true);
  view.setFloat32(36, recipe.clusterSplitFactor, true);
  view.setFloat32(40, recipe.simplifyTargetRatio, true);
  view.setFloat32(44, recipe.simplifyFailureRatio, true);
  view.setUint32(52, recipe.simplifyPermissive ? 1 : 0, true);
  view.setUint32(68, recipe.hierarchyFanout, true);
  view.setUint32(72, recipe.pageShift, true);
  // Words 32/48/56/60/64 are reserved; zero-filled buffer is canonical. ABI 14: word 76 is the V5
  // position step of the paged cook (i32; 0 = automatic, the native canonical rule per domain).
  view.setInt32(76, positionStepLog2 === "auto" ? 0 : positionStepLog2, true);
  const bootstrap = BigInt(recipe.bootstrapGeometryBudgetBytes);
  view.setUint32(80, Number(bootstrap & 0xffffffffn), true);
  view.setUint32(84, Number(bootstrap >> 32n), true);
  view.setUint32(88, recipe.deterministicSeed, true);
  return bytes.buffer;
}

/**
 * Owns one WASM cooker handle and copies sections only when output credit
 * exists. The handle may be a monolithic result, a descriptor-stage plan, or a
 * payload-stage handle; the concrete subclass decides what the handle promises.
 */
export class WebGeometryCookWasmHandleV1 {
  readonly #module: EmscriptenWebGeometryCookerModuleV1;
  #handle: number;
  readonly pageCount: number;

  constructor(module: EmscriptenWebGeometryCookerModuleV1, handle: number) {
    if (!Number.isInteger(handle) || handle <= 0) throw new RangeError("invalid Web geometry cook handle");
    this.#module = module;
    this.#handle = handle;
    this.pageCount = module._eengine_web_geometry_cook_page_count(handle);
    if (!Number.isInteger(this.pageCount) || this.pageCount <= 0) {
      const error = readLastError(module);
      this.release();
      throw new Error(error || "Web geometry cook returned no pages");
    }
  }

  descriptorSections(): WebGeometryCookDescriptorSectionsV1 {
    this.requireOpen();
    const bootstrapPageIds = asU32(this.copySection(Section.BootstrapPageIds), "bootstrapPageIds");
    // bootstrapPageIds keeps the per-asset ranges; the activation cut is the
    // sorted unique union, matching the OEGPACK Product adapter.
    const activationPageIds = Uint32Array.from(
      [...new Set(bootstrapPageIds)].sort((left, right) => left - right)
    );
    return Object.freeze({
      assetRecords: this.copySection(Section.AssetRecords),
      rootNodeIds: asU32(this.copySection(Section.RootNodeIds), "rootNodeIds"),
      hierarchyNodes: this.copySection(Section.HierarchyNodes),
      groupDirectory: this.copySection(Section.GroupDirectory),
      pageRecords: this.copySection(Section.PageRecords),
      bootstrapPageIds,
      activationPageIds,
      vertexFormats: this.copySection(Section.VertexFormats),
      recipeHash: requireHash(this.copySection(Section.RecipeHash), "recipeHash"),
      contentManifestHash: requireHash(this.copySection(Section.ContentManifestHash), "contentManifestHash"),
      queryIndex: this.copySection(Section.Query),
      controlIndex: this.copySection(Section.Control)
    });
  }

  copyQueryPage(pageId: number): ArrayBuffer {
    this.requireOpen();
    this.requirePageId(pageId);
    return this.copySection(Section.QueryPage, pageId).buffer as ArrayBuffer;
  }

  copyPage(pageId: number): ArrayBuffer {
    this.requireOpen();
    this.requirePageId(pageId);
    const bytes = this.copySection(Section.PageBytes, pageId);
    if (bytes.byteLength < 1 || bytes.byteLength > WEB_GEOMETRY_PAGE_BYTES)
      throw new Error("Web geometry cooker emitted a non-256-KiB page");
    return bytes.buffer;
  }

  release(): void {
    if (this.#handle === 0) return;
    this.#module._eengine_web_geometry_cook_destroy(this.#handle);
    this.#handle = 0;
  }

  /**
   * Mesh SDF stage (GI P2-1c): builds the SDF of every Product asset from the exact leaf
   * cut the handle retained, independently of any page payload. Runs once per handle.
   */
  buildMeshSdf(input: WebGeometryMeshSdfInputV1): WebGeometryMeshSdfOutputV1 {
    this.beginMeshSdf(input);
    while (this.stepMeshSdf(0xfffffffe) !== 0) {
      /* one step builds every remaining asset */
    }
    return this.meshSdfOutput();
  }

  /** Incremental mesh SDF stage: validates the inputs; the leaf cuts are kept until stepped. */
  beginMeshSdf(input: WebGeometryMeshSdfInputV1): void {
    this.requireOpen();
    const scales = input.maxInstanceScales;
    if (!Array.isArray(scales) || scales.length === 0 || scales.some((s) => !Number.isFinite(s) || s <= 0))
      throw new RangeError("mesh SDF needs a finite positive instance scale per Product asset");
    const coverages = input.maskCoverages ?? [];
    if (coverages.length > scales.length) throw new RangeError("mesh SDF has more coverages than Product assets");
    const threads = input.threads ?? 1;
    if (!Number.isInteger(threads) || threads < 1) throw new RangeError("mesh SDF thread count is invalid");
    const module = this.#module;
    for (let asset = 0; asset < coverages.length; asset++) {
      const coverage = coverages[asset];
      if (!coverage) continue;
      const address = module._malloc(coverage.byteLength);
      if (!address) throw new Error("mesh SDF coverage allocation failed");
      try {
        module.HEAPU8.set(coverage, address);
        if (module._eengine_web_geometry_cook_set_sdf_coverage(this.#handle, asset, address, coverage.byteLength) !== 1)
          throw new Error(readLastError(module) || "mesh SDF coverage was rejected");
      } finally {
        module._free(address);
      }
    }
    const address = module._malloc(scales.length * 8);
    if (!address) throw new Error("mesh SDF scale allocation failed");
    try {
      const view = new DataView(module.HEAPU8.buffer, address, scales.length * 8);
      scales.forEach((scale, index) => view.setFloat64(index * 8, scale, true));
      if (module._eengine_web_geometry_cook_sdf_begin(this.#handle, address, scales.length, threads) !== 1)
        throw new Error(readLastError(module) || "mesh SDF stage failed");
    } finally {
      module._free(address);
    }
  }

  /** Builds at most `maxAssets` further assets; returns how many remain (0: output ready). */
  stepMeshSdf(maxAssets: number): number {
    this.requireOpen();
    if (!Number.isInteger(maxAssets) || maxAssets < 1 || maxAssets >= 0xffffffff)
      throw new RangeError("mesh SDF step size is invalid");
    const remaining = this.#module._eengine_web_geometry_cook_sdf_step(this.#handle, maxAssets);
    if (remaining === 0xffffffff) throw new Error(readLastError(this.#module) || "mesh SDF step failed");
    return remaining;
  }

  /** Output of a finished mesh SDF stage. */
  meshSdfOutput(): WebGeometryMeshSdfOutputV1 {
    this.requireOpen();
    const section = this.copySection(Section.MeshSdf);
    const pageCount = new DataView(section.buffer).getUint32(24, true);
    const pages = Array.from({ length: pageCount }, (_, page) => this.copySection(Section.MeshSdfPage, page).buffer);
    const evidence = JSON.parse(new TextDecoder().decode(this.copySection(Section.MeshSdfEvidence))) as Record<
      string,
      number
    >;
    return Object.freeze({ section, pages: Object.freeze(pages), evidence: Object.freeze(evidence) });
  }

  protected get module(): EmscriptenWebGeometryCookerModuleV1 {
    return this.#module;
  }
  protected get handle(): number {
    this.requireOpen();
    return this.#handle;
  }

  protected requirePageId(pageId: number): void {
    if (!Number.isInteger(pageId) || pageId < 0 || pageId >= this.pageCount)
      throw new RangeError("Web geometry pageId is out of range");
  }

  private copySection(section: Section, index = 0): Uint8Array<ArrayBuffer> {
    const size = this.#module._eengine_web_geometry_cook_section_size(this.#handle, section, index);
    if (!Number.isSafeInteger(size) || size <= 0)
      throw new Error(readLastError(this.#module) || "Web geometry cook section is empty");
    const address = this.#module._malloc(size);
    if (!address) throw new Error("Web geometry cooker output allocation failed");
    try {
      if (
        this.#module._eengine_web_geometry_cook_copy_section(this.#handle, section, index, address, size) !==
        1
      )
        throw new Error(readLastError(this.#module) || "Web geometry cook section copy failed");
      const output = new Uint8Array(size);
      output.set(this.#module.HEAPU8.subarray(address, address + size));
      return output;
    } finally {
      this.#module._free(address);
    }
  }

  private requireOpen(): void {
    if (this.#handle === 0) throw new Error("Web geometry cook result is released");
  }
}

/**
 * Monolithic cook result: every page payload already exists, so
 * `descriptorSections()` is complete and `copyPage` works for every PageID.
 */
export class WebGeometryCookWasmResultV1 extends WebGeometryCookWasmHandleV1 {}

/** Outcome of one payload-stage advance. */
export interface WebGeometryProducedPageV1 {
  readonly status: number;
  /** Present only when `status` is `WEB_GEOMETRY_COOK_PAGE_READY`. */
  readonly bytes: ArrayBuffer | null;
}

/**
 * Descriptor-stage handle of the two-phase ABI (ADR-0017).
 *
 * The ID graph — page count, per-PageID identity, page-to-Group mapping and the
 * activation cut — is already frozen and readable here, but no page payload
 * exists yet. Payloads are advanced one PageID at a time with
 * {@link producePage}, which tolerates out-of-order, repeated and interleaved
 * requests.
 *
 * `descriptorSections()` deliberately still exposes `contentManifestHash` as an
 * all-zero placeholder: the digest covers every page payload, so a true value
 * cannot exist until the payload stage has produced all pages.
 */
export class WebGeometryCookWasmPlanV1 extends WebGeometryCookWasmHandleV1 {
  /**
   * Reports readiness for one PageID without producing anything.
   *
   * A PageID the descriptor never declared is reported as
   * `WEB_GEOMETRY_COOK_PAGE_UNDECLARED` rather than rejected here: refusing it
   * is the ABI's contract, not a caller-side range check.
   */
  pageStatus(pageId: number): number {
    if (!Number.isInteger(pageId) || pageId < 0)
      throw new RangeError("Web geometry pageId must be a non-negative integer");
    return this.module._eengine_web_geometry_cook_page_status(this.handle, pageId);
  }

  /**
   * Advances one PageID and copies its payload when it becomes ready.
   *
   * Declared pages may be produced in any order, and repeating a PageID returns
   * the byte-identical payload. A PageID the descriptor never declared is
   * reported as `WEB_GEOMETRY_COOK_PAGE_UNDECLARED` and does not extend the ID
   * graph.
   */
  producePage(pageId: number): WebGeometryProducedPageV1 {
    if (!Number.isInteger(pageId) || pageId < 0)
      throw new RangeError("Web geometry pageId must be a non-negative integer");
    if (pageId >= this.pageCount) {
      return Object.freeze({ status: WEB_GEOMETRY_COOK_PAGE_UNDECLARED, bytes: null });
    }
    const module = this.module;
    const record = this.descriptorSections().pageRecords;
    const pageBytes = new DataView(record.buffer, record.byteOffset, record.byteLength).getUint32(
      pageId * 32 + 24,
      true
    );
    const address = module._malloc(pageBytes);
    if (!address) throw new Error("Web geometry cooker page allocation failed");
    try {
      const status = module._eengine_web_geometry_cook_produce_page(this.handle, pageId, address, pageBytes);
      if (status === WEB_GEOMETRY_COOK_PAGE_READY) {
        const output = new Uint8Array(pageBytes);
        output.set(module.HEAPU8.subarray(address, address + pageBytes));
        return Object.freeze({ status, bytes: output.buffer });
      }
      if (status !== WEB_GEOMETRY_COOK_PAGE_PENDING && status !== WEB_GEOMETRY_COOK_PAGE_UNDECLARED) {
        throw new Error(readLastError(module) || "Web geometry page production failed");
      }
      return Object.freeze({ status, bytes: null });
    } finally {
      module._free(address);
    }
  }

  /**
   * Releases the WASM-side decoded page and serialized Group payload after an
   * external spill store has committed an immutable copy. This is optional so
   * an older checked-in ABI-v2 artifact remains usable, albeit with a larger
   * WASM retained-group peak.
   */
  releasePage(pageId: number): void {
    if (this.module._eengine_web_geometry_cook_release_page === undefined) return;
    if (!Number.isInteger(pageId) || pageId < 0)
      throw new RangeError("Web geometry pageId must be a non-negative integer");
    this.requirePageId(pageId);
    if (this.module._eengine_web_geometry_cook_release_page(this.handle, pageId) !== 1)
      throw new Error("Web geometry cooker page release failed");
  }

  /**
   * Produces every declared-but-pending page and returns how many were newly
   * materialized. Use it to reach the monolithic state before reading
   * `contentManifestHash`.
   */
  produceAll(): number {
    let produced = 0;
    for (let pageId = 0; pageId < this.pageCount; pageId++) {
      if (this.pageStatus(pageId) === WEB_GEOMETRY_COOK_PAGE_PENDING) {
        const page = this.producePage(pageId);
        if (page.status === WEB_GEOMETRY_COOK_PAGE_READY) produced++;
      }
    }
    return produced;
  }
}

export function cookWebGeometryWasmV1(
  module: EmscriptenWebGeometryCookerModuleV1,
  canonicalInput: ArrayBuffer,
  recipeInput: ArrayBuffer,
  maxDecodedProductBytes: number
): WebGeometryCookWasmResultV1 {
  return withStagedInputs(
    module,
    canonicalInput,
    recipeInput,
    maxDecodedProductBytes,
    (canonicalAddress, recipeAddress) =>
      new WebGeometryCookWasmResultV1(
        module,
        requireHandle(
          module._eengine_web_geometry_cook(
            canonicalAddress,
            canonicalInput.byteLength,
            recipeAddress,
            recipeInput.byteLength,
            BigInt(maxDecodedProductBytes)
          ),
          module
        )
      )
  );
}

/**
 * Descriptor stage of the two-phase ABI (ADR-0017).
 *
 * Freezes the complete ID graph without producing any page payload, so the
 * caller can publish the descriptor immediately and then advance payloads
 * incrementally through {@link WebGeometryCookWasmPlanV1.producePage}.
 */
export function planWebGeometryWasmV1(
  module: EmscriptenWebGeometryCookerModuleV1,
  canonicalInput: ArrayBuffer,
  recipeInput: ArrayBuffer,
  maxDecodedProductBytes: number
): WebGeometryCookWasmPlanV1 {
  return withStagedInputs(
    module,
    canonicalInput,
    recipeInput,
    maxDecodedProductBytes,
    (canonicalAddress, recipeAddress) =>
      new WebGeometryCookWasmPlanV1(
        module,
        requireHandle(
          module._eengine_web_geometry_cook_plan(
            canonicalAddress,
            canonicalInput.byteLength,
            recipeAddress,
            recipeInput.byteLength,
            BigInt(maxDecodedProductBytes)
          ),
          module
        )
      )
  );
}

/** Stateful descriptor builder that consumes and releases one canonical window at a time. */
export class WebGeometryCookWasmBuilderV1 {
  #handle: number;
  constructor(
    readonly module: EmscriptenWebGeometryCookerModuleV1,
    handle: number
  ) {
    this.#handle = handle;
  }
  append(canonicalInput: ArrayBuffer): void {
    if (!this.#handle) throw new Error("Web geometry cook builder has been released");
    if (!(canonicalInput instanceof ArrayBuffer) || canonicalInput.byteLength === 0)
      throw new TypeError("canonical window is invalid");
    const address = this.module._malloc(canonicalInput.byteLength);
    if (!address) throw new Error("Web geometry canonical window allocation failed");
    try {
      this.module.HEAPU8.set(new Uint8Array(canonicalInput), address);
      if (
        this.module._eengine_web_geometry_cook_builder_append(
          this.#handle,
          address,
          canonicalInput.byteLength
        ) !== 1
      )
        throw new Error(readLastError(this.module) || "Web geometry canonical window append failed");
    } finally {
      this.module._free(address);
    }
  }
  finish(): WebGeometryCookWasmPlanV1 {
    if (!this.#handle) throw new Error("Web geometry cook builder has been released");
    const builder = this.#handle;
    this.#handle = 0;
    const result = requireHandle(this.module._eengine_web_geometry_cook_builder_finish(builder), this.module);
    return new WebGeometryCookWasmPlanV1(this.module, result);
  }
  release(): void {
    if (!this.#handle) return;
    this.module._eengine_web_geometry_cook_builder_destroy(this.#handle);
    this.#handle = 0;
  }
}

export function beginWebGeometryCookWasmBuilderV1(
  module: EmscriptenWebGeometryCookerModuleV1,
  recipeInput: ArrayBuffer,
  maxDecodedProductBytes: number
): WebGeometryCookWasmBuilderV1 {
  if (module._eengine_web_geometry_cook_abi_version() !== WEB_GEOMETRY_COOKER_ABI_VERSION)
    throw new Error("Web geometry cooker ABI version mismatch");
  if (!(recipeInput instanceof ArrayBuffer) || recipeInput.byteLength !== WEB_GEOMETRY_RECIPE_BYTES)
    throw new TypeError("Web geometry cooker recipe is invalid");
  if (!Number.isSafeInteger(maxDecodedProductBytes) || maxDecodedProductBytes < WEB_GEOMETRY_PAGE_BYTES)
    throw new RangeError("maxDecodedProductBytes must admit at least one page");
  const address = module._malloc(recipeInput.byteLength);
  if (!address) throw new Error("Web geometry cooker recipe allocation failed");
  try {
    module.HEAPU8.set(new Uint8Array(recipeInput), address);
    return new WebGeometryCookWasmBuilderV1(
      module,
      requireHandle(
        module._eengine_web_geometry_cook_builder_begin(
          address,
          recipeInput.byteLength,
          BigInt(maxDecodedProductBytes)
        ),
        module
      )
    );
  } finally {
    module._free(address);
  }
}

function withStagedInputs<T>(
  module: EmscriptenWebGeometryCookerModuleV1,
  canonicalInput: ArrayBuffer,
  recipeInput: ArrayBuffer,
  maxDecodedProductBytes: number,
  run: (canonicalAddress: number, recipeAddress: number) => T
): T {
  if (module._eengine_web_geometry_cook_abi_version() !== WEB_GEOMETRY_COOKER_ABI_VERSION)
    throw new Error("Web geometry cooker ABI version mismatch");
  if (
    !(canonicalInput instanceof ArrayBuffer) ||
    !(recipeInput instanceof ArrayBuffer) ||
    recipeInput.byteLength !== WEB_GEOMETRY_RECIPE_BYTES
  )
    throw new TypeError("Web geometry cooker inputs are invalid");
  if (!Number.isSafeInteger(maxDecodedProductBytes) || maxDecodedProductBytes < WEB_GEOMETRY_PAGE_BYTES)
    throw new RangeError("maxDecodedProductBytes must admit at least one page");
  const canonicalAddress = module._malloc(canonicalInput.byteLength),
    recipeAddress = module._malloc(recipeInput.byteLength);
  if (!canonicalAddress || !recipeAddress) {
    if (canonicalAddress) module._free(canonicalAddress);
    if (recipeAddress) module._free(recipeAddress);
    throw new Error("Web geometry cooker input allocation failed");
  }
  try {
    module.HEAPU8.set(new Uint8Array(canonicalInput), canonicalAddress);
    module.HEAPU8.set(new Uint8Array(recipeInput), recipeAddress);
    return run(canonicalAddress, recipeAddress);
  } finally {
    module._free(recipeAddress);
    module._free(canonicalAddress);
  }
}

function requireHandle(handle: number, module: EmscriptenWebGeometryCookerModuleV1): number {
  if (!handle) throw new Error(readLastError(module) || "Web geometry cook failed");
  return handle;
}

/**
 * ABI 13 (M2-1c-ii): cooks one canonical input as ABI V5 and returns the complete OEGPACK 7 file
 * (no vegetation section, no mesh SDF), byte-identical to the native
 * `--pack-format 7 --canonical-input 1 --position-step-log2 <positionStepLog2>` pack.
 * Additive: the ABI V4 section entry points are unchanged.
 */
export function cookWebGeometryV5PackV1(
  module: EmscriptenWebGeometryCookerModuleV1,
  canonicalInput: ArrayBuffer,
  recipeInput: ArrayBuffer,
  positionStepLog2: number,
  maxPackBytes: number
): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(positionStepLog2) || positionStepLog2 < -40 || positionStepLog2 > 0)
    throw new RangeError("positionStepLog2 must be an integer in [-40, 0]");
  if (!Number.isSafeInteger(maxPackBytes) || maxPackBytes <= 0)
    throw new RangeError("maxPackBytes must be a positive safe integer");
  const pack = withStagedInputs(module, canonicalInput, recipeInput, WEB_GEOMETRY_PAGE_BYTES, (canonicalAddress, recipeAddress) =>
    requireHandle(
      module._eengine_web_geometry_cook_v5_pack(
        canonicalAddress,
        canonicalInput.byteLength,
        recipeAddress,
        recipeInput.byteLength,
        positionStepLog2,
        BigInt(maxPackBytes)
      ),
      module
    )
  );
  try {
    const size = module._eengine_web_geometry_cook_v5_pack_size(pack);
    if (!Number.isSafeInteger(size) || size <= 0) throw new Error("Web OEGPACK 7 pack is empty");
    const address = module._malloc(size);
    if (!address) throw new Error("Web OEGPACK 7 pack allocation failed");
    try {
      if (module._eengine_web_geometry_cook_v5_pack_copy(pack, address, size) !== 1)
        throw new Error("Web OEGPACK 7 pack copy failed");
      return module.HEAPU8.slice(address, address + size);
    } finally {
      module._free(address);
    }
  } finally {
    module._eengine_web_geometry_cook_v5_pack_destroy(pack);
  }
}

function readLastError(module: EmscriptenWebGeometryCookerModuleV1): string {
  const size = module._eengine_web_geometry_cook_last_error_size();
  if (!Number.isSafeInteger(size) || size <= 0) return "";
  const address = module._malloc(size);
  if (!address) return "Web geometry cooker error allocation failed";
  try {
    if (module._eengine_web_geometry_cook_copy_last_error(address, size) !== 1)
      return "Web geometry cooker error copy failed";
    return new TextDecoder().decode(module.HEAPU8.slice(address, address + size));
  } finally {
    module._free(address);
  }
}

function asU32(bytes: Uint8Array, name: string): Uint32Array {
  if (bytes.byteLength % 4 !== 0) throw new Error(`${name} is not u32-aligned`);
  return new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4).slice();
}

function requireHash(bytes: Uint8Array<ArrayBuffer>, name: string): Uint8Array<ArrayBuffer> {
  if (bytes.byteLength !== 32) throw new Error(`${name} must be exactly 32 bytes`);
  return bytes;
}

function alignUp(value: number, alignment: number): number {
  return Math.ceil(value / alignment) * alignment;
}
function assertU32(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff)
    throw new RangeError(`${name} must be a u32`);
}
function checkedU32Sum(a: number, b: number, name: string): number {
  const value = a + b;
  if (!Number.isSafeInteger(value) || value > 0xffffffff) throw new RangeError(`${name} exceeds u32`);
  return value;
}
