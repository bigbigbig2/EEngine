#pragma once

#include "GeometryCooker.h"
#include "Hash.h"
#include "OegPackFormat.h"

#include <array>
#include <cstdint>
#include <vector>

namespace eengine::asset {

struct DecodedGeometryPageV1 {
    std::vector<std::uint8_t> bytes;
    std::array<std::uint8_t, 16> decodedHash128{};
    std::uint32_t firstGroup = 0u;
    std::uint32_t groupCount = 0u;
    std::uint32_t usedBytes = 0u;
    std::uint8_t lodLevel = 0u;
    bool bootstrap = false;
};

/**
 * A page whose identity, Group assignment and byte layout are fixed, but whose
 * payload buffer has not been materialised yet.
 *
 * The plan is everything a descriptor needs: it can be produced without
 * allocating any 256 KiB page buffer. Materialisation is a separate step that
 * fills `bytes` from the retained Group payloads and must reproduce the exact
 * layout recorded here.
 */
struct DecodedGeometryPagePlanV1 {
    std::array<std::uint8_t, 16> decodedHash128{};
    std::uint32_t firstGroup = 0u;
    std::uint32_t groupCount = 0u;
    std::uint32_t usedBytes = 0u;
    std::uint8_t lodLevel = 0u;
    bool bootstrap = false;
};

/**
 * Producer-neutral V3-decoded Geometry Product *skeleton*: every descriptor
 * address (asset records, hierarchy, Group directory, page records, activation
 * cut) is final, while page payloads remain unallocated.
 *
 * This is the two-phase ABI's descriptor stage. Call
 * `MaterializeDecodedGeometryPageV1` to obtain an individual page.
 */
struct DecodedGeometryProductPlanV1 {
    std::vector<std::uint8_t> controlIndex;
    /** Versioned query metadata; references shared page payload, never a second mesh. */
    std::vector<std::uint8_t> queryIndex;
    std::vector<std::vector<std::uint8_t>> queryPages;
    std::vector<GeometryAssetRecordV4> assets;
    std::vector<std::uint32_t> roots;
    std::vector<GeometryHierarchyNodeV4> hierarchy;
    std::vector<GeometryGroupDirectoryV4> groups;
    std::vector<VertexFormatRecordV4> formats;
    std::vector<std::uint32_t> bootstrapPages;
    std::vector<DecodedGeometryPagePlanV1> pages;
};

/**
 * Deterministic page identity rolled up from the page's Group payloads.
 *
 * The identity covers each Group payload digest together with its GroupID and
 * payload length, fed in ascending GroupID order. It deliberately excludes
 * page padding and byte offsets, so identity can be computed before the page
 * payload buffer is materialised and is unaffected by layout padding.
 *
 * `payloads` must be ordered by ascending GroupID. `groupIds[i]` names the
 * Group whose payload digest is `payloadDigests[i]` with `payloadBytes[i]`
 * bytes. All three spans carry the same length.
 */
std::array<std::uint8_t, 16> ComputeGeometryPageIdentityV1(
    const std::vector<std::uint32_t>& groupIds,
    const std::vector<std::uint32_t>& payloadBytes,
    const std::vector<Hash256>& payloadDigests);

/** Producer-neutral V3-decoded Geometry Product before file-container encoding. */
struct DecodedGeometryProductV1 {
    std::vector<std::uint8_t> controlIndex;
    std::vector<std::uint8_t> queryIndex;
    std::vector<std::vector<std::uint8_t>> queryPages;
    std::vector<GeometryAssetRecordV4> assets;
    std::vector<std::uint32_t> roots;
    std::vector<GeometryHierarchyNodeV4> hierarchy;
    std::vector<GeometryGroupDirectoryV4> groups;
    std::vector<VertexFormatRecordV4> formats;
    std::vector<std::uint32_t> bootstrapPages;
    std::vector<DecodedGeometryPageV1> pages;
};

DecodedGeometryProductV1 AssembleDecodedGeometryProductV1(
    std::vector<CookedAssetV4> cooked);

/**
 * Geometry ABI V5 (OEGPACK 7) product: same packing core as V1 with 56-byte meshlet headers,
 * V5 vertex formats and the §3.9 relaxations — PART_PROXY groups (pageId 0xffffffff, payload 0)
 * are never paged and never bootstrap; assembly / scatter-patch domains without payload groups
 * may have 0 groups and 0 bootstrap pages; PART_REF nodes keep their part-instance ordinal.
 * The V4 path is untouched (byte-identical output).
 */
struct DecodedGeometryProductV5 {
    std::vector<std::uint8_t> controlIndex;
    std::vector<std::uint8_t> queryIndex;
    std::vector<std::vector<std::uint8_t>> queryPages;
    std::vector<GeometryAssetRecordV5> assets;
    std::vector<std::uint32_t> roots;
    std::vector<GeometryHierarchyNodeV5> hierarchy;
    std::vector<GeometryGroupDirectoryV5> groups;
    std::vector<VertexFormatRecordV5> formats;
    std::vector<std::uint32_t> bootstrapPages;
    std::vector<DecodedGeometryPageV1> pages;
};

/** `recipeHash` is the product recipe hash (V5 recipe with positionStepLog2 = 0, §3.9). */
DecodedGeometryProductV5 PackDecodedGeometryProductV5(
    std::vector<CookedAssetV5> cooked, const Hash256& recipeHash);

/** OEGPACK 7 descriptor stage: as the V1 plan, with V5 records; pages stay unallocated. */
struct DecodedGeometryProductPlanV5 {
    std::vector<std::uint8_t> controlIndex;
    std::vector<std::uint8_t> queryIndex;
    std::vector<std::vector<std::uint8_t>> queryPages;
    std::vector<GeometryAssetRecordV5> assets;
    std::vector<std::uint32_t> roots;
    std::vector<GeometryHierarchyNodeV5> hierarchy;
    std::vector<GeometryGroupDirectoryV5> groups;
    std::vector<VertexFormatRecordV5> formats;
    std::vector<std::uint32_t> bootstrapPages;
    std::vector<DecodedGeometryPagePlanV1> pages;
};

/**
 * V5 descriptor stage through the same packing core as PackDecodedGeometryProductV5 (one
 * encoding, two drivers): page layout, identity and records are identical to the whole-pack path.
 */
DecodedGeometryProductPlanV5 PlanDecodedGeometryProductV5(
    std::vector<CookedAssetV5> cooked, const Hash256& recipeHash,
    std::vector<SerializedGroupV4>& retainedGroups);

/** Payload stage for one planned V5 page; byte-identical to the page PackDecodedGeometryProductV5 emits. */
DecodedGeometryPageV1 MaterializeDecodedGeometryPageV5(
    const DecodedGeometryProductPlanV5& plan,
    const std::vector<SerializedGroupV4>& retainedGroups,
    std::uint32_t pageId);

/**
 * Descriptor-stage assembly: identical page packing and identity rollup as
 * `AssembleDecodedGeometryProductV1`, but no page payload buffer is allocated.
 *
 * `retainedGroups` receives the Group payloads in ascending GroupID order so a
 * later materialisation step can reconstruct any page byte-for-byte.
 */
DecodedGeometryProductPlanV1 PlanDecodedGeometryProductV1(
    std::vector<CookedAssetV4> cooked,
    std::vector<SerializedGroupV4>& retainedGroups);

/**
 * Payload-stage materialisation of one planned page.
 *
 * `retainedGroups[groupId]` must be the payload for Group `groupId` as produced
 * by `PlanDecodedGeometryProductV1`. The result must satisfy
 * `page.decodedHash128 == ComputeGeometryPageIdentityV1(...)` for the Groups the
 * plan assigns to this page.
 */
DecodedGeometryPageV1 MaterializeDecodedGeometryPageV1(
    const DecodedGeometryProductPlanV1& plan,
    const std::vector<SerializedGroupV4>& retainedGroups,
    std::uint32_t pageId);

}  // namespace eengine::asset
