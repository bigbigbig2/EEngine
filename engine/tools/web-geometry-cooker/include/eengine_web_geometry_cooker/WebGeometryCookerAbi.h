#pragma once

#include <cstddef>
#include <cstdint>

enum OengineWebGeometryCookSectionV1 : std::uint32_t {
    EENGINE_WEB_COOK_SECTION_ASSET_RECORDS = 1u,
    EENGINE_WEB_COOK_SECTION_ROOT_NODE_IDS = 2u,
    EENGINE_WEB_COOK_SECTION_HIERARCHY_NODES = 3u,
    EENGINE_WEB_COOK_SECTION_GROUP_DIRECTORY = 4u,
    EENGINE_WEB_COOK_SECTION_PAGE_RECORDS = 5u,
    EENGINE_WEB_COOK_SECTION_BOOTSTRAP_PAGE_IDS = 6u,
    EENGINE_WEB_COOK_SECTION_VERTEX_FORMATS = 7u,
    EENGINE_WEB_COOK_SECTION_RECIPE_HASH = 8u,
    EENGINE_WEB_COOK_SECTION_PAGE_BYTES = 9u,
    EENGINE_WEB_COOK_SECTION_CONTENT_MANIFEST_HASH = 10u,
    EENGINE_WEB_COOK_SECTION_QUERY = 11u,
    EENGINE_WEB_COOK_SECTION_QUERY_PAGE = 12u,
    EENGINE_WEB_COOK_SECTION_CONTROL = 13u,
    /** GI P2-1c: mesh SDF section (MeshSdfFormat.h); page records describe raw (codec 0) pages. */
    EENGINE_WEB_COOK_SECTION_MESH_SDF = 14u,
    /** One decoded mesh SDF page (index = SDF page number). */
    EENGINE_WEB_COOK_SECTION_MESH_SDF_PAGE = 15u,
    /** UTF-8 JSON evidence of the mesh SDF stage. */
    EENGINE_WEB_COOK_SECTION_MESH_SDF_EVIDENCE = 16u,
};

/** Result codes for the two-phase payload stage. */
enum OengineWebGeometryCookPageStatusV1 : std::uint32_t {
    /** The page payload was produced (or was already produced) and copied. */
    EENGINE_WEB_COOK_PAGE_READY = 1u,
    /** The descriptor declares this PageID but its payload is not produced yet. */
    EENGINE_WEB_COOK_PAGE_PENDING = 2u,
    /** The descriptor does not declare this PageID; the ID graph is not extended. */
    EENGINE_WEB_COOK_PAGE_UNDECLARED = 3u,
};

#if defined(__EMSCRIPTEN__)
#include <emscripten/emscripten.h>
#define EENGINE_WEB_COOK_EXPORT extern "C" EMSCRIPTEN_KEEPALIVE
#elif defined(_WIN32)
#define EENGINE_WEB_COOK_EXPORT extern "C" __declspec(dllexport)
#else
#define EENGINE_WEB_COOK_EXPORT extern "C" __attribute__((visibility("default")))
#endif

EENGINE_WEB_COOK_EXPORT std::uint32_t eengine_web_geometry_cook_abi_version();
/**
 * ABI 13 (M2-1c-ii): cooks one canonical input as ABI V5 and returns a handle to a complete
 * OEGPACK 7 file (no vegetation section, no mesh SDF), byte-identical to the native
 * `--pack-format 7 --canonical-input 1 --position-step-log2 <stepLog2>` pack of the same geometry
 * and recipe. 0 on failure (see last_error). Release with eengine_web_geometry_cook_v5_pack_destroy.
 */
EENGINE_WEB_COOK_EXPORT std::uintptr_t eengine_web_geometry_cook_v5_pack(
    const std::uint8_t* canonicalInput,
    std::size_t canonicalInputBytes,
    const std::uint8_t* recipeInput,
    std::size_t recipeInputBytes,
    std::int32_t positionStepLog2,
    std::uint64_t maxPackBytes);
EENGINE_WEB_COOK_EXPORT std::size_t eengine_web_geometry_cook_v5_pack_size(std::uintptr_t pack);
EENGINE_WEB_COOK_EXPORT std::uint32_t eengine_web_geometry_cook_v5_pack_copy(
    std::uintptr_t pack, std::uint8_t* output, std::size_t outputBytes);
EENGINE_WEB_COOK_EXPORT void eengine_web_geometry_cook_v5_pack_destroy(std::uintptr_t pack);
EENGINE_WEB_COOK_EXPORT std::uintptr_t eengine_web_geometry_cook(
    const std::uint8_t* canonicalInput,
    std::size_t canonicalInputBytes,
    const std::uint8_t* recipeInput,
    std::size_t recipeInputBytes,
    std::uint64_t maxDecodedProductBytes);
EENGINE_WEB_COOK_EXPORT void eengine_web_geometry_cook_destroy(std::uintptr_t handle);
EENGINE_WEB_COOK_EXPORT std::size_t eengine_web_geometry_cook_section_size(
    std::uintptr_t handle,
    std::uint32_t section,
    std::uint32_t index);
EENGINE_WEB_COOK_EXPORT std::uint32_t eengine_web_geometry_cook_copy_section(
    std::uintptr_t handle,
    std::uint32_t section,
    std::uint32_t index,
    std::uint8_t* output,
    std::size_t outputBytes);
EENGINE_WEB_COOK_EXPORT std::uint32_t eengine_web_geometry_cook_page_count(
    std::uintptr_t handle);
EENGINE_WEB_COOK_EXPORT std::size_t eengine_web_geometry_cook_last_error_size();
EENGINE_WEB_COOK_EXPORT std::uint32_t eengine_web_geometry_cook_copy_last_error(
    char* output,
    std::size_t outputBytes);

/**
 * Descriptor stage of the two-phase ABI (ADR-0017).
 *
 * Freezes the complete ID graph — page count, per-PageID identity, page-to-Group
 * mapping and the activation cut — without producing any page payload. The
 * returned handle supports every read-only query the monolithic handle does
 * (section sizes, page count, descriptor sections) as well as the payload-stage
 * entry points below. Querying PAGE_BYTES on a descriptor-stage handle reports
 * every declared page as PENDING rather than failing.
 *
 * Rejects the same inputs as `eengine_web_geometry_cook`; on failure returns 0
 * and sets the thread-local error.
 */
EENGINE_WEB_COOK_EXPORT std::uintptr_t eengine_web_geometry_cook_plan(
    const std::uint8_t* canonicalInput,
    std::size_t canonicalInputBytes,
    const std::uint8_t* recipeInput,
    std::size_t recipeInputBytes,
    std::uint64_t maxDecodedProductBytes);

/** Begins one descriptor plan whose canonical input is appended in bounded windows. */
EENGINE_WEB_COOK_EXPORT std::uintptr_t eengine_web_geometry_cook_builder_begin(
    const std::uint8_t* recipeInput,
    std::size_t recipeInputBytes,
    std::uint64_t maxDecodedProductBytes);

/** Decodes and cooks one canonical window; the builder never retains its input bytes. */
EENGINE_WEB_COOK_EXPORT std::uint32_t eengine_web_geometry_cook_builder_append(
    std::uintptr_t builder,
    const std::uint8_t* canonicalInput,
    std::size_t canonicalInputBytes);

/** Consumes the builder and returns a descriptor-stage Product plan. */
EENGINE_WEB_COOK_EXPORT std::uintptr_t eengine_web_geometry_cook_builder_finish(
    std::uintptr_t builder);

/** Releases an unfinished builder. */
EENGINE_WEB_COOK_EXPORT void eengine_web_geometry_cook_builder_destroy(
    std::uintptr_t builder);

/**
 * Payload stage: advances one PageID and reports whether its payload is ready.
 *
 * Must tolerate out-of-order, repeated and concurrent calls. Repeating a PageID
 * returns the byte-identical payload already produced. Returns one of
 * `OengineWebGeometryCookPageStatusV1`; on READY, `outputBytes` must be exactly
 * the decoded page size and the payload is copied into `output`. On PENDING or
 * UNDECLARED nothing is written.
 *
 * A declared but not-yet-produced page is PENDING; a PageID the descriptor never
 * declared is UNDECLARED and must not extend the ID graph.
 */
EENGINE_WEB_COOK_EXPORT std::uint32_t eengine_web_geometry_cook_produce_page(
    std::uintptr_t handle,
    std::uint32_t pageId,
    std::uint8_t* output,
    std::size_t outputBytes);

/**
 * Payload stage: reports readiness for one PageID without producing anything.
 * Returns one of `OengineWebGeometryCookPageStatusV1`.
 */
EENGINE_WEB_COOK_EXPORT std::uint32_t eengine_web_geometry_cook_page_status(
    std::uintptr_t handle,
    std::uint32_t pageId);

/**
 * Phase D spill hook: releases the decoded page and serialized Group payload
 * after the caller has committed an immutable external artifact. The logical
 * descriptor remains valid; the page becomes PENDING again inside this handle
 * and must be served from the external artifact on subsequent reads.
 *
 * Older ABI-v2 artifacts may omit this optional export. Consumers must retain
 * the spill copy before calling it and must never call it for a monolithic
 * handle or before a successful page write.
 */
EENGINE_WEB_COOK_EXPORT std::uint32_t eengine_web_geometry_cook_release_page(
    std::uintptr_t handle,
    std::uint32_t pageId);

/**
 * Mesh SDF stage (GI P2-1c, docs/design/eengine-gi-2026-11.md).
 *
 * Every finished handle (monolithic or plan) keeps the exact leaf cut of each Product asset
 * until this stage runs, so the SDF never delays the descriptor or any page payload.
 * Optional: supplies the alpha coverage (ECOV bytes, Cardify.h) of one asset's MASK
 * material before eengine_web_geometry_cook_build_sdf. Returns 1, or 0 with the error set.
 */
EENGINE_WEB_COOK_EXPORT std::uint32_t eengine_web_geometry_cook_set_sdf_coverage(
    std::uintptr_t handle,
    std::uint32_t asset,
    const std::uint8_t* coverage,
    std::size_t coverageBytes);

/**
 * Builds the mesh SDF of every Product asset, in asset order, and releases the retained
 * leaf cuts. `maxInstanceScales[i]` is the largest linear placement scale of asset i
 * (MeshSdfAssetBrixelSizeV1). Output: sections MESH_SDF, MESH_SDF_PAGE[i], MESH_SDF_EVIDENCE.
 * Deterministic for any thread count. Runs once per handle. Returns 1, or 0 with the error set.
 */
EENGINE_WEB_COOK_EXPORT std::uint32_t eengine_web_geometry_cook_build_sdf(
    std::uintptr_t handle,
    const double* maxInstanceScales,
    std::size_t assetCount,
    std::uint32_t threads);

/**
 * Incremental form of eengine_web_geometry_cook_build_sdf (same output): begin validates and
 * keeps the scales, each step builds at most `maxAssets` further assets in asset order and
 * returns how many remain (0: the section is ready), or 0xffffffff with the error set.
 */
EENGINE_WEB_COOK_EXPORT std::uint32_t eengine_web_geometry_cook_sdf_begin(
    std::uintptr_t handle,
    const double* maxInstanceScales,
    std::size_t assetCount,
    std::uint32_t threads);
EENGINE_WEB_COOK_EXPORT std::uint32_t eengine_web_geometry_cook_sdf_step(
    std::uintptr_t handle,
    std::uint32_t maxAssets);

#undef EENGINE_WEB_COOK_EXPORT
