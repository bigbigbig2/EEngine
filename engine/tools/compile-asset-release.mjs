import { openOegPackV7 } from "../.test-dist/assets/OegPackV7.js";
import { mkdir, readFile, writeFile, open } from "node:fs/promises";
import { resolve, join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  AssetCompilerStore,
  DEFAULT_ASSET_COMPILER_STORE,
  canonicalJson,
  contentHash
} from "./asset-compiler-store.mjs";
import {
  planAssetRelease,
  imageBootstrapPayloads,
  geometryPageLayoutHints,
  meshSdfPageLayoutHints
} from "./asset-package-planner.mjs";
import { assignReleaseLocality } from "./repack-asset-release.mjs";
import { buildReleaseStartupIndex } from "./release-startup-index.mjs";
import { compileMaterialProduct, productBytes } from "../.test-dist/assets/MaterialProduct.js";
import { writeInstanceProduct } from "../.test-dist/assets/InstanceProduct.js";
import { readImageTextureDirectory } from "../.test-dist/assets/ImageTextureProduct.js";
import { MemoryRangeReadablePackV6 } from "../.test-dist/assets/OegPackV6.js";
import { offlineMaterialInputs } from "./offline-material-usage.mjs";
import { offlineMaskCoverages, bakePackOpacityMicromapsN3 } from "./offline-mask-coverage.mjs";
import {
  decodeSparseOpacityMicromapN3Strict,
  validateReleaseOpacityMicromapBinding
} from "../.test-dist/geometry/SparseOpacityMicromap.js";
import { mapOfflineWork } from "./offline-work.mjs";
import { readImagePayloadIndex } from "./image-payloads.mjs";
import { ImageTextureSource } from "../.test-dist/assets/ImageTextureSource.js";
import { CookedAssetPreparation } from "../.test-dist/assets/codec/CookedAssetPreparation.js";
import { Texture } from "../.test-dist/texture/Texture.js";
import { pathToFileURL } from "node:url";
import { OfflineInstanceSpool } from "./offline-instance-spool.mjs";

/** Whole-scene products and global package assembly. Geometry and image Cook
 * outputs are compiler intermediates, never another deployment layout. */
export async function compileAssetRelease({
  output,
  cas = DEFAULT_ASSET_COMPILER_STORE,
  lodCas,
  compiled,
  catalog,
  imageProducts = [],
  materials: preparedMaterials,
  textureProducts = new Map(),
  qualityEvaluated = false,
  signal,
  shardBytes,
  trace = [],
  layout: packageLayout = "cost",
  startupIndex = false,
  spatialCellSize = 64,
  // Bounds page registration and verification. Physical publication uses the common
  // byte-bounded prepare/write/durability pipeline, not N random writers.
  publicationConcurrency = 1,
  verificationSession,
  onProgress,
  beforePublish
}) {
  output = resolve(output);
  const store = new AssetCompilerStore(cas, signal),
    blobs = [];
  const imageProductsById = new Map();
  const sourceOwners = [];
  let imagePreparation;
  if (!Number.isInteger(publicationConcurrency) || publicationConcurrency < 1 || publicationConcurrency > 13)
    throw new Error("Invalid publication concurrency");
  if (!Number.isFinite(spatialCellSize) || spatialCellSize < 16 || spatialCellSize > 4096)
    throw new RangeError("Invalid spatial cell size");
  await mkdir(output, { recursive: true });
  // Build-owned spool, not a CAS receipt. Independent Blob identities survive;
  // the consuming shard writer hashes every slice before publishing its root.
  const metadataPath = join(output, `.publication-metadata-${randomUUID()}.bin`);
  const metadataFile = await open(metadataPath, "wx+");
  const metadataSlices = new Map();
  let metadataOffset = 0;
  const instanceSpool = new OfflineInstanceSpool(join(output, `.publication-instances-${randomUUID()}`), signal);
  try {
    const record = async (
      bytes,
      kind,
      priority = 1,
      affinity = null,
      order = 0,
      decodedBytes = bytes.length
    ) => {
      const id = contentHash(bytes);
      let blob = metadataSlices.get(id);
      if (!blob) {
        const offset = metadataOffset;
        metadataOffset += bytes.byteLength;
        if (!Number.isSafeInteger(metadataOffset))
          throw new RangeError("Publication spool exceeds exact offsets");
        let written = 0;
        while (written < bytes.byteLength) {
          signal?.throwIfAborted();
          const result = await metadataFile.write(
            bytes,
            written,
            bytes.byteLength - written,
            offset + written
          );
          if (!result.bytesWritten) throw new Error("Publication spool write made no progress");
          written += result.bytesWritten;
        }
        blob = { id, bytes: bytes.byteLength, offset: BigInt(offset) };
        metadataSlices.set(id, blob);
      } else if (blob.bytes !== bytes.byteLength)
        throw new Error("Publication Blob identity has conflicting extents");
      return {
        id: blob.id,
        bytes: blob.bytes,
        kind,
        priority,
        affinity: affinity ?? blob.id,
        order,
        decodedBytes
      };
    };
    const put = async (...args) => {
      const blob = await record(...args);
      blobs.push(blob);
      return blob.id;
    };
    const layout = (id, hints) =>
      Object.assign(
        blobs.findLast((blob) => blob.id === id),
        hints
      );
    const materialInputs = catalog?.document ? offlineMaterialInputs(catalog.document) : { materials: [] };
    const coverageStore = new AssetCompilerStore(lodCas ?? cas, signal);
    // Resolve unambiguous per-(pack, assetRecordIndex) MASK coverages so every release MASK asset
    // produces a verified sw-omm-n3 sidecar; shared assets with conflicting materials stay null.
    const packAssetCoverages = new Map();
    if (compiled.packs.length > 0 && catalog?.document && Array.isArray(compiled.prototypes) && compiled.prototypes.length > 0) {
      const maskCoverages = await offlineMaskCoverages({ catalog, materialInputs, store: coverageStore, signal });
      if (maskCoverages.size > 0) {
        const boundByPackAsset = new Map();
        for (const prototype of compiled.prototypes) {
          for (const domain of prototype.domains ?? []) {
            const asset = compiled.assets?.[domain.asset];
            if (!asset) continue;
            const key = `${asset.pack}/${asset.assetRecordIndex}`;
            const cov = maskCoverages.get(domain.material);
            const candidate = cov?.reducible && cov.exactness !== "texel-centre" ? cov : null;
            if (!boundByPackAsset.has(key)) {
              boundByPackAsset.set(key, candidate);
            } else {
              const prev = boundByPackAsset.get(key);
              if (prev === null || candidate === null || prev.id !== candidate.id) {
                boundByPackAsset.set(key, null);
              }
            }
          }
        }
        const ecovCache = new Map();
        for (const [key, cov] of boundByPackAsset) {
          if (!cov) continue;
          const [packIdxStr, assetIdxStr] = key.split("/");
          const pIdx = Number(packIdxStr), aIdx = Number(assetIdxStr);
          let ecovBytes = ecovCache.get(cov.id);
          if (!ecovBytes) {
            ecovBytes = await coverageStore.readBlob(cov.id, cov.bytes);
            ecovCache.set(cov.id, ecovBytes);
          }
          let list = packAssetCoverages.get(pIdx);
          if (!list) packAssetCoverages.set(pIdx, (list = new Map()));
          list.set(aIdx, { ecovBytes, ecovHash: cov.id });
        }
      }
    }
    const geometry = [],
      geometryBounds = [];
    let pagesCompleted = 0,
      pageBytesCompleted = 0;
    const pageRecords = new Map();
    for (const job of compiled.jobs ?? [])
      pageRecords.set(job.actionKey, Math.max(pageRecords.get(job.actionKey) ?? 0, job.pageCount ?? 0));
    const pagesTotal = pageRecords.size ? [...pageRecords.values()].reduce((sum, n) => sum + n, 0) : null;
    for (const [packIndex, sourcePack] of compiled.packs.entries()) {
      const parent = sourcePack.blob ?? (await store.put(join(output, sourcePack.uri)));
      const source = await store.admitPackedSource(parent, (event) =>
        onProgress?.({
          phase: "verify-publication-pack",
          packsCompleted: packIndex,
          packsTotal: compiled.packs.length,
          totalBytes: parent.bytes,
          ...event
        })
      );
      const file = await open(source.path, "r");
      const read = async (offset, length) => {
        if (offset > BigInt(Number.MAX_SAFE_INTEGER) || length > 64 * 1024 ** 2)
          throw new Error("Geometry package slice exceeds bounded file read");
        const bytes = Buffer.alloc(length);
        let used = 0;
        while (used < length) {
          const next = await file.read(bytes, used, length - used, Number(source.offset + offset) + used);
          if (!next.bytesRead) throw new Error("Short geometry compiler input");
          used += next.bytesRead;
        }
        return bytes;
      };
      try {
        const header = await read(0n, 256),
          prefixBytes = Number(header.readBigUInt64LE(128));
        const prefix = await read(0n, prefixBytes);
        const pack = await openOegPackV7(new MemoryRangeReadablePackV6(prefix));
        geometryBounds.push(pack.assets.map((asset) => ({ min: asset.boundsMin, max: asset.boundsMax })));
        const metadata = await put(prefix, "geometry-metadata", 0);
        const dependencyGroup = `geometry/${pack.header.productId}`;
        layout(metadata, { dependencyGroup, firstUseClass: 1 });
        const pages = [];
        const bootstrap = [];
        const pageResults = await mapOfflineWork(
          pack.pages,
          publicationConcurrency,
          async (page, pageId, workSignal) => {
            workSignal.throwIfAborted();
            const priority = pack.bootstrapPageIds.includes(pageId) ? 0 : 1;
            const hints = geometryPageLayoutHints(pack.header.productId, pageId, priority === 0);
            const geometryBlob = {
              ...store.registerSlice(
                source,
                page.geometry.blobId,
                page.geometry.encodedBytes,
                page.geometry.offset
              ),
              kind: "geometry",
              priority,
              ...hints.geometry,
              decodedBytes: page.geometry.decodedBytes
            };
            const queryBlob = {
              ...store.registerSlice(source, page.query.blobId, page.query.encodedBytes, page.query.offset),
              kind: "query",
              priority,
              ...hints.query,
              decodedBytes: page.query.decodedBytes
            };
            const geometryId = geometryBlob.id,
              queryId = queryBlob.id;
            if (geometryId !== page.geometry.blobId || queryId !== page.query.blobId)
              throw new Error("Native block digest mismatch");
            pagesCompleted++;
            pageBytesCompleted += geometryBlob.bytes + queryBlob.bytes;
            onProgress?.({
              phase: "prepare-publication-geometry",
              pagesCompleted,
              pagesTotal,
              pageBytesCompleted,
              packsCompleted: packIndex,
              packsTotal: compiled.packs.length,
              concurrency: publicationConcurrency
            });
            return { geometryBlob, queryBlob, priority };
          },
          signal
        );
        // Completion order never changes product dictionaries, hints or layout.
        for (const { geometryBlob, queryBlob, priority } of pageResults) {
          blobs.push(geometryBlob, queryBlob);
          if (priority === 0) bootstrap.push(geometryBlob.id, queryBlob.id);
          pages.push({ geometry: geometryBlob.id, query: queryBlob.id });
        }
        // GI P2-1 mesh SDF pages: independent slices of the same immutable pack, never bootstrap.
        const meshSdf = [];
        for (const [pageId, block] of (pack.meshSdf?.pages ?? []).entries()) {
          const sdfBlob = {
            ...store.registerSlice(source, block.blobId, block.encodedBytes, block.offset),
            kind: "mesh-sdf",
            priority: 1,
            ...meshSdfPageLayoutHints(pack.header.productId, pageId),
            decodedBytes: block.decodedBytes
          };
          if (sdfBlob.id !== block.blobId) throw new Error("Native mesh SDF block digest mismatch");
          blobs.push(sdfBlob);
          meshSdf.push(sdfBlob.id);
        }
        const packMeta = compiled.packs[packIndex];
        const opacityMicromaps = [];
        const opacityMicromapBindings = [];
        if (Array.isArray(packMeta?.opacityMicromaps)) {
          if (packMeta.opacityMicromaps.length !== pack.assets.length) {
            throw new Error(
              `Explicit pack opacityMicromaps length (${packMeta.opacityMicromaps.length}) disagrees with pack assets (${pack.assets.length})`
            );
          }
          const explicitBindings = packMeta.opacityMicromapBindings;
          if (!Array.isArray(explicitBindings) || explicitBindings.length !== pack.assets.length) {
            throw new Error("Explicit pack opacityMicromaps requires matching opacityMicromapBindings");
          }
          for (let a = 0; a < pack.assets.length; a++) {
            const entry = packMeta.opacityMicromaps[a];
            const bindingRaw = explicitBindings[a];
            if (entry === null || entry === undefined) {
              if (bindingRaw !== null && bindingRaw !== undefined) {
                throw new Error(`Unexpected SW-OMM binding for null opacityMicromaps[${a}]`);
              }
              opacityMicromaps.push(null);
              opacityMicromapBindings.push(null);
            } else {
              if (!(entry instanceof Uint8Array || ArrayBuffer.isView(entry))) {
                throw new Error(`Invalid explicit SW-OMM buffer at asset ${a}`);
              }
              const bytes = Buffer.from(entry.buffer, entry.byteOffset, entry.byteLength);
              const validatedBinding = validateReleaseOpacityMicromapBinding(bindingRaw, {
                productId: pack.header.productId,
                assetIndex: a,
                assetId: pack.assets[a].assetId,
                sourceTriangleCount: pack.assets[a].sourceTriangleCount
              });
              decodeSparseOpacityMicromapN3Strict(bytes, {
                expectedTriangleCount: pack.assets[a].sourceTriangleCount
              });
              const ommId = await put(bytes, "sw-omm-n3", 0);
              layout(ommId, { dependencyGroup, firstUseClass: 1 });
              opacityMicromaps.push(ommId);
              opacityMicromapBindings.push({
                productId: validatedBinding.productId,
                assetIndex: validatedBinding.assetIndex,
                assetId: validatedBinding.assetId,
                sourceTriangleCount: validatedBinding.sourceTriangleCount,
                uvSet: validatedBinding.uvSet,
                alphaCutoff: validatedBinding.alphaCutoff,
                addressU: validatedBinding.addressU,
                addressV: validatedBinding.addressV,
                uvAffine: [...validatedBinding.uvAffine],
                coverageHash: validatedBinding.coverageHash
              });
            }
          }
        } else {
          const perAsset = packAssetCoverages.get(packIndex);
          if (perAsset && perAsset.size > 0) {
            const assetCoverages = Array.from({ length: pack.assets.length }, (_, a) => perAsset.get(a) ?? null);
            const baked = await bakePackOpacityMicromapsN3({
              pack,
              readBlockBytes: (block) => read(block.offset, block.encodedBytes),
              assetCoverages
            });
            for (const item of baked) {
              if (!item) {
                opacityMicromaps.push(null);
                opacityMicromapBindings.push(null);
              } else {
                const ommId = await put(Buffer.from(item.bytes.buffer, item.bytes.byteOffset, item.bytes.byteLength), "sw-omm-n3", 0);
                layout(ommId, { dependencyGroup, firstUseClass: 1 });
                opacityMicromaps.push(ommId);
                opacityMicromapBindings.push(item.binding);
              }
            }
          }
        }
        const hasOmm = opacityMicromaps.some((id) => id !== null);
        const ommDeps = hasOmm ? opacityMicromaps.filter((id) => id !== null) : [];
        geometry.push(
          await put(
            Buffer.from(
              canonicalJson({
                schema: "eengine-geometry-release-v1",
                productId: pack.header.productId,
                metadata,
                pages,
                ...(pack.meshSdf ? { meshSdf } : {}),
                ...(hasOmm ? { opacityMicromaps, opacityMicromapBindings } : {})
              })
            ),
            "geometry-product",
            0
          )
        );
        layout(geometry.at(-1), {
          dependencyGroup,
          firstUseClass: 0,
          dependencies: [metadata, ...ommDeps, ...bootstrap]
        });
        onProgress?.({
          phase: "prepare-publication-geometry",
          pagesCompleted,
          pagesTotal,
          pageBytesCompleted,
          packsCompleted: packIndex + 1,
          packsTotal: compiled.packs.length,
          concurrency: publicationConcurrency
        });
      } finally {
        await file.close();
      }
    }
    const images = [];
    for (const product of imageProducts) {
      const bytes = await readFile(product.path),
        directory = readImageTextureDirectory(bytes);
      if (directory.schemaVersion !== 6 || contentHash(bytes) !== product.identity)
        throw new Error("Image compiler product changed");
      const id = await put(bytes, "image-product", 0);
      const payloadIndex = await readImagePayloadIndex(product.directory);
      imageProductsById.set(id, { directory, payloadIndex, path: product.path });
      const payloadSource = directory.items.length
        ? await store.openFileSlices(payloadIndex.path, payloadIndex.bytes)
        : null;
      const standaloneMaterialRelease = compiled.prototypes.length === 0;
      const promotedSmallBc =
        standaloneMaterialRelease &&
        directory.width <= 1024 &&
        directory.height <= 1024 &&
        directory.items.length > 0 &&
        directory.items.every((item) => item.kind === "bc-page");
      const dependencyGroup = standaloneMaterialRelease ? "scene-root" : `image/${id}`,
        bootstrap = [],
        firstUse = imageBootstrapPayloads(directory);
      images.push(id);
      for (const item of directory.items) {
        const isBootstrap = firstUse.has(item.sha256) || promotedSmallBc;
        const payload = payloadIndex.items.get(item.sha256);
        if (!payload || payload.bytes !== item.bytes) throw new Error("Image compiler payload changed");
        const blob = store.registerSlice(payloadSource, item.sha256, item.bytes, BigInt(payload.offset));
        blobs.push({
          ...blob,
          kind: item.kind === "exact" ? "exact-alpha" : "image",
          priority: isBootstrap ? 0 : 1,
          affinity: `${id}/${item.mip}/${item.y}/${item.x}`,
          order: item.kind === "exact" ? 1 : 0,
          decodedBytes: item.decodedBytes
        });
        const payloadId = blob.id;
        layout(payloadId, { dependencyGroup, firstUseClass: isBootstrap ? 2 : 5 });
        if (isBootstrap) bootstrap.push(payloadId);
      }
      layout(id, { dependencyGroup, firstUseClass: 0, dependencies: bootstrap });
    }
    const sourceMaterials = preparedMaterials ?? materialInputs.materials;
    const liveMaterials = compiled.prototypes.length
      ? [
          ...new Set(
            compiled.prototypes.flatMap((prototype) => prototype.domains.map((domain) => domain.material))
          )
        ].sort((a, b) => a - b)
      : sourceMaterials.map((_, index) => index);
    const materialMap = new Map(liveMaterials.map((index, slot) => [index, slot]));
    const materials = liveMaterials.map((index) => sourceMaterials[index]);
    // Private source provenance only for exported authored portal variants.
    const portalVariants = liveMaterials.flatMap(sourceIndex => {
      const exportMaterial = catalog?.document?.materials?.[sourceIndex]?.name;
      return typeof exportMaterial === "string" && exportMaterial.startsWith("__ee_portal_")
        ? [{sourceIndex, exportMaterial, productIndex: materialMap.get(sourceIndex)}] : [];
    });
    const portalPlacements = [];
    // Bind the authored source truth to the actual live product material slot.
    // The source GLB carries only a private digest; raw source payload is
    // separately verified by the example publisher, not injected into normal assets.
    const sourceMaterialEntries = liveMaterials.flatMap(sourceIndex => {
      const source = catalog?.document?.materials?.[sourceIndex];
      const digest = source?.extras?.eengineSourceMaterialContract;
      if (digest === undefined) return [];
      if (!/^[a-f0-9]{64}$/.test(digest) || typeof source.name !== "string")
        throw new Error("Invalid source material contract identity");
      return [{sourceIndex, exportMaterial:source.name, productIndex:materialMap.get(sourceIndex), digest}];
    });
    for (const index of liveMaterials) {
      const profile = catalog?.document?.materials?.[index]?.extras?.eengineFoliage?.alphaHash;
      if (!profile) continue;
      const owner = sourceMaterials[index];
      const original = owner.texture_albedo;
      const products = textureProducts.get(original);
      const imageId = typeof products === "string" ? products : products?.get("srgb-rgb");
      const product = imageProductsById.get(imageId);
      if (!product || product.directory.coverageProfile?.method !== "mean-alpha-v1" ||
          product.directory.colorEncoding !== "premultiplied-linear-v1") {
        throw new Error("Final hashed material requires its completed mean-alpha image product");
      }
      const locations = new Map(product.directory.items.map((item) => {
        const extent = product.payloadIndex.items.get(item.sha256);
        if (!extent || extent.bytes !== item.bytes) throw new Error("Final foliage extent missing");
        return [item.sha256, { uri: product.payloadIndex.uri, offset: String(extent.offset), objectBytes: String(product.payloadIndex.bytes) }];
      }));
      imagePreparation ??= new CookedAssetPreparation({ maxWorkers: 1 });
      const source = ImageTextureSource.fromDirectory(imageId, pathToFileURL(product.path).href,
        product.directory, locations, imagePreparation);
      sourceOwners.push(source);
      const texture = Texture.fromImageSource(source);
      for (const key of ["flags", "minFilter", "magFilter", "mipmapFilter", "wrapS", "wrapT", "wrapR", "dimensions", "mipmapGenerationFilter"]) {
        texture[key] = original[key];
      }
      textureProducts.set(texture, products);
      owner.texture_albedo = texture;
      owner.alpha_method = "hashed";
      owner.alpha_hash_scale = profile.scale;
      owner.alpha_hash_max_lod = profile.maxLod ?? 32;
      owner.alpha_hash_domain = [...profile.domain];
    }
    const material = compileMaterialProduct(materials, (texture, decode) => {
      const id = textureProducts.get(texture);
      if (!id) throw new Error("Material texture has no compiled Image Product");
      return typeof id === "string" ? id : id.get(decode);
    });
    const materialId = await put(Buffer.from(productBytes(material)), "material", 0);
    layout(materialId, { dependencyGroup: "scene-root", firstUseClass: 1, dependencies: images });
    const models = [],
      modelIds = new Map(),
      bounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    const modelPrototypes = compiled.prototypes.map((prototype) => {
      const references = prototype.domains.map((domain) => compiled.assets[domain.asset]);
      if (new Set(references.map((reference) => reference.pack)).size !== 1)
        throw new Error("Prototype crosses geometry products");
      const slotMaterials = new Map();
      for (const domain of prototype.domains) {
        const material = materialMap.get(domain.material);
        if (
          !Number.isInteger(domain.materialSlot) ||
          domain.materialSlot < 0 ||
          domain.materialSlot >= 8 ||
          material === undefined
        )
          throw new Error("Invalid prototype-local material slot");
        if (slotMaterials.has(domain.materialSlot) && slotMaterials.get(domain.materialSlot) !== material)
          throw new Error("Prototype-local material slot has conflicting concrete bindings");
        slotMaterials.set(domain.materialSlot, material);
      }
      const bindings = [...new Set(slotMaterials.values())];
      const model = {
        schema: "eengine-model-product-v2",
        geometry: geometry[references[0].pack],
        materials: bindings,
        domains: prototype.domains.map((domain, slot) => ({
          asset: references[slot].assetRecordIndex,
          slot: bindings.indexOf(slotMaterials.get(domain.materialSlot)),
          source: domain.sourcePrimitive,
          boundsSphere: (() => {
            const bounds = geometryBounds[references[slot].pack][references[slot].assetRecordIndex];
            const center = bounds.min.map((value, axis) => (value + bounds.max[axis]) * 0.5);
            const radius =
              Math.hypot(
                ...bounds.max.map((value, axis) =>
                  Math.max(Math.abs(value - center[axis]), Math.abs(bounds.min[axis] - center[axis]))
                )
              ) *
              (1 + 4 * Number.EPSILON);
            return [...center, radius];
          })()
        }))
      };
      const localBounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
      for (const reference of references) {
        const domainBounds = geometryBounds[reference.pack][reference.assetRecordIndex];
        for (let axis = 0; axis < 3; axis++) {
          localBounds.min[axis] = Math.min(localBounds.min[axis], domainBounds.min[axis]);
          localBounds.max[axis] = Math.max(localBounds.max[axis], domainBounds.max[axis]);
        }
      }
      return { model, key: canonicalJson(model), localBounds };
    });
    const prototypeModels = [];
    for (const { model, key } of modelPrototypes) {
      let modelIndex = modelIds.get(key);
      if (modelIndex === undefined) {
        modelIndex = models.length;
        modelIds.set(key, modelIndex);
        models.push(await put(Buffer.from(key), "model", 0));
        layout(models.at(-1), {
          dependencyGroup: blobs.find((blob) => blob.id === model.geometry).dependencyGroup,
          firstUseClass: 0,
          dependencies: [model.geometry, materialId]
        });
      }
      prototypeModels.push(modelIndex);
    }
    let instanceIndex = 0;
    for await (const instance of compiled.modelPlacements) {
      signal?.throwIfAborted();
      const modelIndex = prototypeModels[instance.prototype],
        { localBounds } = modelPrototypes[instance.prototype];
      // Spatial partition affects directory/locality only, never source matrix bits.
      const coords = instance.transform.slice(12, 15).map((value) => Math.floor(value / spatialCellSize));
      const cell = coords.every((value) => Number.isSafeInteger(value) && Math.abs(value) < 2 ** 20)
        ? coords.join(",")
        : "global";
      const groupKey = `${cell}/${modelIndex}`;
      const worldBounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      const m = instance.transform;
      for (let corner = 0; corner < 8; corner++) {
        const p = [0, 1, 2].map((axis) => (corner & (1 << axis) ? localBounds.max : localBounds.min)[axis]);
        for (let axis = 0; axis < 3; axis++) {
          const value = m[axis] * p[0] + m[4 + axis] * p[1] + m[8 + axis] * p[2] + m[12 + axis];
          worldBounds[axis] = Math.min(worldBounds[axis], value);
          worldBounds[axis + 3] = Math.max(worldBounds[axis + 3], value);
          bounds[axis] = Math.min(bounds[axis], value);
          bounds[axis + 3] = Math.max(bounds[axis + 3], value);
        }
      }
      if (portalVariants.length) {
        const productMaterials = modelPrototypes[instance.prototype].model.materials;
        if (productMaterials.some(slot => portalVariants.some(v => v.productIndex === slot))) {
          const nodeName = catalog.document.nodes?.[instance.node]?.name;
          if (!nodeName) throw new Error("Authored portal placement lacks source node identity");
          portalPlacements.push({nodeName, sourceNode:instance.node, instanceId:instanceIndex,
            productMaterials, flags:instance.flags | 1});
        }
      }
      await instanceSpool.append(groupKey, cell, modelIndex, {
        id: instanceIndex++,
        matrix: instance.transform,
        flags: instance.flags | 1
      }, worldBounds);
    }
    if (instanceIndex !== compiled.modelPlacements.length) throw new Error("Model placement coverage mismatch");
    await instanceSpool.finish();
    const cells = new Map(),
      cellBounds = new Map();
    for (const group of instanceSpool.groups.values()) {
      let blocks = cells.get(group.key);
      if (!blocks) cells.set(group.key, (blocks = []));
      const bound = cellBounds.get(group.key) ?? [
        Infinity,
        Infinity,
        Infinity,
        -Infinity,
        -Infinity,
        -Infinity
      ];
      for (let axis = 0; axis < 3; axis++) {
        bound[axis] = Math.min(bound[axis], group.bounds[axis]);
        bound[axis + 3] = Math.max(bound[axis + 3], group.bounds[axis + 3]);
      }
      cellBounds.set(group.key, bound);
      for await (const page of instanceSpool.pages(group)) {
        const bytes = writeInstanceProduct(page);
        const blob = await put(bytes, "instance", 1, `cell/${group.key}`);
        layout(blob, { spatialKey: group.key, dependencyGroup: `cell/${group.key}`, firstUseClass: 4 });
        blocks.push({
          model: group.model,
          blob,
          count: page.count
        });
      }
    }
    const cellEntries = [];
    for (const [key, blocks] of [...cells].sort(([a], [b]) => a.localeCompare(b))) {
      const id = await put(
        Buffer.from(canonicalJson({ schema: "eengine-cell-product-v1", key, blocks })),
        "cell",
        1,
        `cell/${key}`
      );
      layout(id, {
        spatialKey: key,
        dependencyGroup: `cell/${key}`,
        firstUseClass: 3,
        dependencies: blocks.map((block) => block.blob)
      });
      cellEntries.push({
        key,
        blob: id,
        count: blocks.reduce((sum, block) => sum + block.count, 0),
        bounds: cellBounds.get(key)
      });
    }
    const cellPages = [];
    for (let at = 0; at < cellEntries.length; at += 256)
      cellPages.push(
        await put(Buffer.from(canonicalJson(cellEntries.slice(at, at + 256))), "cell-directory", 0)
      );
    const sceneBounds = compiled.modelPlacements.length ? bounds : [0, 0, 0, 0, 0, 0];
    const sceneProduct = {
      schema: "eengine-scene-product-v1",
      material: materialId,
      images,
      models,
      cellPages,
      cellCount: cellEntries.length,
      placements: compiled.modelPlacements.length,
      sourcePlacements: catalog?.placements?.length ?? 0,
      sourceTriangles: compiled.sourceTriangles ?? 0,
      bounds: sceneBounds,
      source: {
        path: catalog?.input ?? "procedural-material-release",
        bytes: catalog?.sourceBytes ?? 0,
        sha256: catalog?.sourceHash ?? contentHash(Buffer.from(canonicalJson({ material: materialId, images }))),
        triangles: compiled.sourceTriangles ?? 0,
        meshes: new Set((compiled.jobs ?? []).map((job) => job.mesh)).size,
        primitives: (compiled.jobs ?? []).length,
        materials: materials.length,
        textures: textureProducts.size,
        images: images.length
      },
      evidence: { qualityEvaluated, cookMode: qualityEvaluated ? "search" : "fixed", runtimeGeometryCook: 0 }
    };
    const scene = await put(Buffer.from(canonicalJson(sceneProduct)), "scene", 0);
    if (!Array.isArray(trace)) {
      if (trace?.schema !== "eengine-asset-access-trace-v1" || trace.scene !== scene)
        throw new Error("Access trace schema/scene identity mismatch");
      trace = trace.events;
    }
    layout(scene, {
      dependencyGroup: "scene-root",
      firstUseClass: 0,
      dependencies: [materialId, ...cellPages]
    });
    await catalog?.assertSnapshot?.();
    await metadataFile.sync();
    const metadataSource = await store.openFileSlices(metadataPath, metadataOffset);
    for (const blob of metadataSlices.values())
      store.registerSlice(metadataSource, blob.id, blob.bytes, blob.offset);
    const blobsById = new Map(blobs.map((blob) => [blob.id, blob]));
    const readMetadata = async (id, limit = 8 * 1024 ** 2) => {
      const blob = blobsById.get(id);
      if (!blob || blob.bytes > limit)
        throw new RangeError("Release locality dependency exceeds read budget");
      const slice = metadataSlices.get(id);
      if (!slice) throw new Error("Release locality requires a publication metadata Blob");
      const bytes = Buffer.allocUnsafe(slice.bytes);
      let read = 0;
      while (read < bytes.length) {
        const result = await metadataFile.read(bytes, read, bytes.length - read, Number(slice.offset) + read);
        if (!result.bytesRead) throw new Error("Publication metadata spool is truncated");
        read += result.bytesRead;
      }
      if (contentHash(bytes) !== id) throw new Error("Publication metadata changed before locality planning");
      return bytes;
    };
    await assignReleaseLocality(blobs, scene, readMetadata);
    const startup = startupIndex ? await buildReleaseStartupIndex(scene, readMetadata) : undefined;
    const result = await planAssetRelease({
      output,
      store,
      blobs,
      scene,
      qualityEvaluated,
      shardBytes,
      trace,
      layout: packageLayout,
      startup,
      beforePublish: async () => {
        await catalog?.assertSnapshot?.();
        await beforePublish?.();
      },
      signal,
      ioConcurrency: publicationConcurrency,
      verificationSession,
      onProgress
    });
    let authoredPortalBinding;
    if (portalVariants.length) {
      const sourceMap = JSON.parse(await readFile(join(output,"source-map.json"),"utf8"));
      if (sourceMap.count !== instanceIndex || !/^[a-f0-9]{64}$/.test(sourceMap.sha256))
        throw new Error("Authored portal source-map identity missing");
      authoredPortalBinding = {schema:"eengine-authored-portal-product-v1",
        releaseId:result.root.releaseId,sourceSha256:catalog.sourceHash,materialId,
        sourceMapSha256:sourceMap.sha256,variants:portalVariants,placements:portalPlacements};
    }
    const sourceMaterialBinding = sourceMaterialEntries.length ? {
      schema:"eengine-source-material-product-v1",releaseId:result.root.releaseId,
      sourceSha256:catalog.sourceHash,materialId,entries:sourceMaterialEntries
    } : undefined;
    await writeFile(join(output, "compiler-release.json"), canonicalJson({ sceneProduct, ...result,
      ...(authoredPortalBinding ? {authoredPortalBinding} : {}),
      ...(sourceMaterialBinding ? {sourceMaterialBinding} : {}) }) + "\n");
    return result;
  } finally {
    for (const source of sourceOwners) source.close();
    imagePreparation?.dispose();
    try { await instanceSpool.close(); }
    finally { await metadataFile.close(); }
  }
}
