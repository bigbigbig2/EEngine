#pragma once

#include <cstdint>
#include <string>

namespace eengine::asset {

/**
 * Hierarchy algorithms. Both build identical clusters, groups and DAG; they
 * differ only in the parent error each group records, so switching changes
 * LOD selection and never the geometry.
 *
 * Certified coverage (default): donor error accumulates additively per level,
 * and two-sided (border-dilated) domains add a conservative fine->coarse
 * Hausdorff bound per transition.
 * Max error: monotone max(previous, current) donor error; dilated domains add
 * the measured vertex displacement of each transition, propagated by max.
 */
inline constexpr const char* kHierarchyCertifiedCoverageV7 = "meshoptimizer-clod-coverage-error-v7-9e1f07b159d3";
inline constexpr const char* kHierarchyMaxErrorV1 = "meshoptimizer-clod-max-error-v1-9e1f07b159d3";

/**
 * Which two-sided domains get open-border dilation (and its coverage error).
 * Dilation compensates area loss of single-layer cards such as leaves; closed
 * two-sided architecture does not need it.
 * two-sided-v1: every two-sided domain (original behaviour, default).
 * foliage-v1: two-sided MASK or BLEND domains only.
 */
inline constexpr const char* kBorderDilationTwoSidedV1 = "two-sided-v1";
inline constexpr const char* kBorderDilationFoliageV1 = "foliage-v1";

/**
 * Position encodings. float32-object-space is geometry ABI V4 (OEGPACK 6). The quantized
 * profile is ABI V5 (OEGPACK 7): one power-of-two step per quantization domain, chosen by
 * the orchestrator (ChoosePositionStepLog2V5) and shared by every spatial cut of a source
 * primitive, so neighbouring clusters decode shared vertices bit-identically.
 */
inline constexpr const char* kPositionFloat32V4 = "float32-object-space";
inline constexpr const char* kPositionQuantizedV5 = "uniform-pow2-u16-v1";

struct GeometryCookRecipeV4 {
    std::string instanceSemantics = "cast-receive-explicit-v1";
    std::string meshoptimizerRevision = "meshoptimizer-1.3-9e1f07b159d3";
    std::string hierarchyAlgorithmVersion = kHierarchyCertifiedCoverageV7;
    std::uint32_t meshletMaxVertices = 128u;
    std::uint32_t meshletMinTriangles = 32u;
    std::uint32_t meshletMaxTriangles = 128u;
    float clusterSplitFactor = 2.0f;
    std::uint32_t groupTargetMeshlets = 16u;
    float simplifyTargetRatio = 0.5f;
    float simplifyFailureRatio = 0.85f;
    bool simplifyPermissive = true;
    std::uint32_t hierarchyFanout = 8u;
    std::uint32_t pageShift = 18u;
    std::string pagePackingAlgorithmVersion = "tier-locality-bounded-best-fit-16-v1";
    std::string pageCodecPolicy = "zstd-9-or-raw";
    std::string vertexProfileVersion = "static-pbr-soa-f32-v8";
    std::string positionQuantization = kPositionFloat32V4;
    /** Quantized profile only: q = 2^positionStepLog2 metres. */
    std::int32_t positionStepLog2 = 0;
    std::string queryProfile = "paged-independent-query-closure-v5";
    std::uint64_t bootstrapGeometryBudgetBytes = 64ull * 1024ull * 1024ull;
    std::string bootstrapBudgetPolicy = "scene-decoded-payload-hard-fail-v1";
    std::uint32_t deterministicSeed = 0u;
    std::string floatMode = "ieee754-nearest-no-fast-math";
    std::string borderDilation = kBorderDilationTwoSidedV1;
};

std::string CanonicalRecipeJson(const GeometryCookRecipeV4& recipe);
void ValidateRecipe(const GeometryCookRecipeV4& recipe);
/** True for the certified coverage algorithm (the default). */
bool UsesCertifiedCoverage(const GeometryCookRecipeV4& recipe);
/** True for the ABI V5 quantized position profile. */
bool UsesQuantizedPositions(const GeometryCookRecipeV4& recipe);

}  // namespace eengine::asset
