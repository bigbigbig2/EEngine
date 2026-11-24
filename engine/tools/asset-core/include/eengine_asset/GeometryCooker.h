#pragma once

#include "GeometryAbi.h"
#include "GeometryCookRecipe.h"
#include "Hash.h"

#include <algorithm>
#include <array>
#include <cstdint>
#include <string>
#include <vector>

namespace eengine::asset {

struct CanonicalVertex {
    float position[3]{};
    float normal[3]{0.0f, 0.0f, 1.0f};
    float tangent[4]{1.0f, 0.0f, 0.0f, 1.0f};
    float uv0[2]{};
    float uv1[2]{};
    float color[4]{1.0f, 1.0f, 1.0f, 1.0f};
};

struct MaterialDomain {
    std::uint32_t materialId = kInvalidId;
    std::uint32_t meshletFlags = kMeshletOpaque | kMeshletCastsShadow;
    std::uint16_t attributeMask = kAttributePosition | kAttributeNormal;
    // Subset of attributeMask. Generated shading attributes retain their soft
    // metric without masquerading as authored discontinuity constraints.
    std::uint16_t generatedAttributeMask = 0u;
    // attributeMask is cook-live (runtime + required LOD/topology inputs).
    // Authored-only fields use CanonicalVertex defaults before hashing/welding.
    std::uint16_t emissionMask = 0xffffu;
    // Cook-only appearance metadata, included in canonical content identity.
    std::int32_t normalUvSet = -1;
    float uvWeights[4]{0.1f, 0.1f, 0.1f, 0.1f};
    std::vector<CanonicalVertex> vertices;
    std::vector<std::uint32_t> indices;
    // Additional immutable contact constraints, not locks on every open edge.
    // Empty means no cross-material contacts. Included in canonical identity.
    std::vector<std::uint8_t> boundaryLocks;
    bool preserveOpenBoundary = false; // independently cooked spatial cut
};

struct CanonicalGeometryAsset {
    std::string sourceName;
    Hash256 sourceHash{};
    float boundsSphere[4]{};
    float boundsMin[3]{};
    float boundsMax[3]{};
    std::vector<MaterialDomain> domains;
};

struct SceneInstanceV4 {
    std::uint32_t assetIndex = 0u;
    std::array<float, 16> worldTransform{};
    // Instance ABI, distinct from meshlet material classification bits.
    std::uint32_t flags = (1u << 1u) | (1u << 2u);
    std::uint32_t sourceNode = kInvalidId;
    std::uint32_t sourceMesh = kInvalidId;
    std::uint32_t sourcePrimitive = kInvalidId;
    std::uint32_t sourceInstance = kInvalidId;
    std::uint32_t material = kInvalidId;
};

struct ImportedSceneV4 {
    std::vector<CanonicalGeometryAsset> assets;
    std::vector<SceneInstanceV4> instances;
};

struct CookEvidenceV4 {
    std::uint64_t sourceBytes = 0u;
    std::uint64_t uniqueGeometryBytes = 0u;
    std::uint64_t leafMeshlets = 0u;
    std::uint64_t parentMeshlets = 0u;
    std::uint64_t groups = 0u;
    std::uint64_t hierarchyNodes = 0u;
    std::uint64_t hierarchyBytes = 0u;
    std::uint64_t pageCount = 0u;
    std::uint64_t compressedPageBytes = 0u;
    std::uint64_t decodedPageBytes = 0u;
    std::uint64_t wastedPaddingBytes = 0u;
    std::uint64_t bootstrapPageCount = 0u;
    std::uint64_t bootstrapGeometryBytes = 0u;
    std::uint64_t serializedVertexBytes = 0u;
    std::uint64_t uniqueReferencedVertexBytes = 0u;
    // Counts, unlike vertexDuplicationRatio, never compare packed bytes to a
    // 72-byte CanonicalVertex. Canonical input count includes unused vertices.
    std::uint64_t sourceCanonicalVertices = 0u;
    std::uint64_t sourceTriangles = 0u;
    std::uint64_t leafVertices = 0u;
    std::uint64_t parentVertices = 0u;
    std::uint64_t leafTriangles = 0u;
    std::uint64_t parentTriangles = 0u;
    std::uint64_t simplificationFallbackGroups = 0u;
    std::uint64_t sourceLockedVertices = 0u;
    std::uint64_t sourceContactVertices = 0u;
    std::uint64_t sourceOpenEdges = 0u;
    std::uint64_t sourceNonManifoldEdges = 0u;
    std::uint64_t sourceConflictingEdges = 0u;
    std::uint64_t terminalGroups = 0u;
    std::uint64_t terminalPayloadBytes = 0u;
    double lockWallMilliseconds = 0.0;
    double clodWallMilliseconds = 0.0;
    double coverageWallMilliseconds = 0.0;
    double identityWallMilliseconds = 0.0;
    double groupSerializationMilliseconds = 0.0;
    double meanPageFill = 0.0;
    double p50PageFill = 0.0;
    double p95PageFill = 0.0;
    double vertexDuplicationRatio = 0.0;
    double cookWallMilliseconds = 0.0;
    std::uint64_t peakWorkingBytes = 0u;
    // Mesh SDF section (GI P2-1), written with each pack.
    std::uint64_t sdfBricks = 0u;
    std::uint64_t sdfPages = 0u;
    std::uint64_t sdfDecodedBytes = 0u;
    std::uint64_t sdfCompressedBytes = 0u;
    std::uint64_t sdfMaskTrianglesExcluded = 0u;
    std::uint64_t sdfMaskTrianglesResolved = 0u;     // MASK triangles cut by their alpha coverage (P2-1b)
    std::uint64_t sdfMaskOutputTriangles = 0u;       // covered triangles those cuts produced
    std::uint64_t sdfMaskCoverageConflicts = 0u;     // deduplicated assets whose domains disagree on coverage
    std::uint64_t sdfBlendTrianglesExcluded = 0u;
    double sdfWallMilliseconds = 0.0;
};

/** Merges per-asset cook evidence; shared by the Native writer and the WASM ABI. */
inline void AddEvidence(CookEvidenceV4& target, const CookEvidenceV4& source) {
    target.sourceBytes += source.sourceBytes;
    target.uniqueGeometryBytes += source.uniqueGeometryBytes;
    target.leafMeshlets += source.leafMeshlets; target.parentMeshlets += source.parentMeshlets;
    target.groups += source.groups; target.hierarchyNodes += source.hierarchyNodes; target.hierarchyBytes += source.hierarchyBytes;
    target.pageCount += source.pageCount; target.compressedPageBytes += source.compressedPageBytes;
    target.decodedPageBytes += source.decodedPageBytes; target.wastedPaddingBytes += source.wastedPaddingBytes;
    target.bootstrapPageCount += source.bootstrapPageCount; target.bootstrapGeometryBytes += source.bootstrapGeometryBytes;
    target.serializedVertexBytes += source.serializedVertexBytes;
    target.uniqueReferencedVertexBytes += source.uniqueReferencedVertexBytes;
    target.sourceCanonicalVertices += source.sourceCanonicalVertices;
    target.sourceTriangles += source.sourceTriangles;
    target.sourceLockedVertices += source.sourceLockedVertices;
    target.sourceContactVertices += source.sourceContactVertices;
    target.sourceOpenEdges += source.sourceOpenEdges;
    target.sourceNonManifoldEdges += source.sourceNonManifoldEdges;
    target.sourceConflictingEdges += source.sourceConflictingEdges;
    target.terminalGroups += source.terminalGroups;
    target.terminalPayloadBytes += source.terminalPayloadBytes;
    target.lockWallMilliseconds += source.lockWallMilliseconds;
    target.clodWallMilliseconds += source.clodWallMilliseconds;
    target.coverageWallMilliseconds += source.coverageWallMilliseconds;
    target.identityWallMilliseconds += source.identityWallMilliseconds;
    target.groupSerializationMilliseconds += source.groupSerializationMilliseconds;
    target.leafVertices += source.leafVertices; target.parentVertices += source.parentVertices;
    target.leafTriangles += source.leafTriangles; target.parentTriangles += source.parentTriangles;
    target.simplificationFallbackGroups += source.simplificationFallbackGroups;
    target.cookWallMilliseconds += source.cookWallMilliseconds;
    target.peakWorkingBytes = std::max(target.peakWorkingBytes, source.peakWorkingBytes);
    target.sdfBricks += source.sdfBricks;
    target.sdfPages += source.sdfPages;
    target.sdfDecodedBytes += source.sdfDecodedBytes;
    target.sdfCompressedBytes += source.sdfCompressedBytes;
    target.sdfMaskTrianglesExcluded += source.sdfMaskTrianglesExcluded;
    target.sdfMaskTrianglesResolved += source.sdfMaskTrianglesResolved;
    target.sdfMaskOutputTriangles += source.sdfMaskOutputTriangles;
    target.sdfMaskCoverageConflicts += source.sdfMaskCoverageConflicts;
    target.sdfBlendTrianglesExcluded += source.sdfBlendTrianglesExcluded;
    target.sdfWallMilliseconds += source.sdfWallMilliseconds;
}

struct SerializedGroupV4 {
    std::vector<std::uint8_t> bytes;
    std::uint32_t flags = 0u;
    std::uint8_t lodLevel = 0u;
    std::uint32_t localStableId = 0u;
    /** Cook-only correspondence; persisted in the Product query section. */
    std::vector<std::uint32_t> stablePrimitiveIds;
    std::vector<std::uint32_t> sourceVertexIds;
};

struct CookedAssetV4 {
    Hash256 assetId{};
    Hash256 recipeHash{};
    float boundsSphere[4]{};
    float boundsMin[3]{};
    float boundsMax[3]{};
    std::uint32_t sourceTriangleCount = 0u;
    std::uint32_t leafMeshletCount = 0u;
    std::uint32_t totalMeshletCount = 0u;
    std::vector<std::uint32_t> rootNodeIndices;
    std::vector<GeometryHierarchyNodeV4> hierarchy;
    std::vector<SerializedGroupV4> groups;
    std::vector<VertexFormatRecordV4> vertexFormats;
};

/**
 * Geometry ABI V5 (OEGPACK 7, M1-5): group payloads use 56-byte meshlet headers with an
 * integer origin and quantized positions; group errors and bounds include the quantization
 * error √3/2·q, so every LOD and culling decision stays conservative.
 */
struct CookedAssetV5 {
    Hash256 assetId{};
    Hash256 recipeHash{};
    float boundsSphere[4]{};
    float boundsMin[3]{};
    float boundsMax[3]{};
    std::uint32_t sourceTriangleCount = 0u;
    std::uint32_t leafMeshletCount = 0u;
    std::uint32_t totalMeshletCount = 0u;
    std::int32_t positionStepLog2 = 0;
    std::uint32_t wideMeshlets = 0u;
    double maxQuantizationError = 0.0;    // measured, ≤ QuantizationErrorV5(step)
    /** GeometryAssetFlagsV5 (part / assembly domain / scatter patch); quantized is implied. */
    std::uint32_t assetFlags = 0u;
    std::vector<std::uint32_t> rootNodeIndices;
    std::vector<GeometryHierarchyNodeV5> hierarchy;
    std::vector<SerializedGroupV4> groups; // bytes in the V5 group layout
    std::vector<VertexFormatRecordV5> vertexFormats;
};

struct GltfImportSelection {
    std::uint32_t mesh = kInvalidId;
    std::uint32_t primitive = kInvalidId;
    bool prototypeOnly = false;
    bool canonicalInput = false;
    bool domainList = false;
    std::uint64_t cookedDomainCapacityBytes = 512ull * 1024u * 1024u;
    std::uint32_t emissionMask = kInvalidId;
    std::uint32_t cookMask = kInvalidId;
    std::int32_t normalUvSet = -1;
    std::array<float, 4> uvWeights{0.1f, 0.1f, 0.1f, 0.1f};
};

/** Metadata and instance accessors only; geometry views are described as spans. */
std::string InspectGltfCatalog(const std::string& path, const std::string& placementPath);
ImportedSceneV4 ImportGltfPlacements(const std::string& path);
/** Between-task trim; no accessor may hold a view while this runs. */
void TrimGltfSourceSession(const std::string& path);
ImportedSceneV4 ImportGltfCanonical(const std::string& path, GltfImportSelection selection = {});

struct TerminalDomainCaptureV5;

/** How a cook runs; never part of the recipe or of any output byte. */
struct GeometryCookExecutionV4 {
    /** Upper bound on threads for independent per-group work inside one asset. */
    std::uint32_t threads = 1u;
    /** Optional: receives each domain's terminal clusters (vegetation coarse layer, AssemblyCook.h). */
    std::vector<TerminalDomainCaptureV5>* terminalCapture = nullptr;
};

CookedAssetV4 CookGeometryAssetV4(
    const CanonicalGeometryAsset& source,
    const GeometryCookRecipeV4& recipe,
    CookEvidenceV4& evidence,
    const GeometryCookExecutionV4& execution = {});

/** Requires recipe.positionQuantization == kPositionQuantizedV5. Same LOD build as V4. */
CookedAssetV5 CookGeometryAssetV5(
    const CanonicalGeometryAsset& source,
    const GeometryCookRecipeV4& recipe,
    CookEvidenceV4& evidence,
    const GeometryCookExecutionV4& execution = {});

}  // namespace eengine::asset
