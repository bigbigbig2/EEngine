#include "eengine_asset/GeometryCookRecipe.h"
#include "eengine_asset/GeometryAbi.h"

#include <cmath>
#include <iomanip>
#include <sstream>
#include <stdexcept>

namespace eengine::asset {

void ValidateRecipe(const GeometryCookRecipeV4& r) {
    if (r.meshoptimizerRevision != "meshoptimizer-1.3-9e1f07b159d3") throw std::runtime_error("unsupported meshoptimizer revision");
    if (!std::isfinite(r.clusterSplitFactor) || r.clusterSplitFactor < 1.0f) throw std::runtime_error("clusterSplitFactor must be finite and at least one");
    if (r.instanceSemantics != "cast-receive-explicit-v1") throw std::runtime_error("unsupported instance semantics; re-cook source");
    if (r.hierarchyAlgorithmVersion != kHierarchyCertifiedCoverageV7 && r.hierarchyAlgorithmVersion != kHierarchyMaxErrorV1)
        throw std::runtime_error("unsupported hierarchy algorithm version");
    if (r.vertexProfileVersion != "static-pbr-soa-f32-v8") throw std::runtime_error("Lean geometry requires the v8 SoA vertex/publication profile");
    if (r.meshletMaxVertices < 3u || r.meshletMaxVertices > 128u) throw std::runtime_error("meshletMaxVertices must be in [3,128]");
    if (r.meshletMinTriangles == 0u || r.meshletMinTriangles > r.meshletMaxTriangles) throw std::runtime_error("meshletMinTriangles must be in [1,max]");
    if (r.meshletMaxTriangles == 0u || r.meshletMaxTriangles > 128u) throw std::runtime_error("meshletMaxTriangles must be in [1,128]");
    if (r.groupTargetMeshlets == 0u || r.groupTargetMeshlets > 128u) throw std::runtime_error("groupTargetMeshlets must be in [1,128]");
    if (!(r.simplifyTargetRatio > 0.0f && r.simplifyTargetRatio < 1.0f)) throw std::runtime_error("simplifyTargetRatio must be in (0,1)");
    if (!std::isfinite(r.simplifyFailureRatio) || r.simplifyFailureRatio < r.simplifyTargetRatio || r.simplifyFailureRatio > 1.0f) throw std::runtime_error("simplifyFailureRatio is invalid");
    if (r.deterministicSeed != 0u) throw std::runtime_error("clod uses the fixed deterministic profile; seed must be zero");
    if (r.hierarchyFanout != 8u) throw std::runtime_error("V4 hierarchy fanout must be 8");
    if (r.pageShift != kGeometryPageShiftV4) throw std::runtime_error("V4 pageShift must be 18");
    if (r.pagePackingAlgorithmVersion != "tier-locality-bounded-best-fit-16-v1") throw std::runtime_error("unsupported V4 page packing algorithm");
    if (r.pageCodecPolicy != "zstd-9-or-raw") throw std::runtime_error("V4 codec policy must be zstd-9-or-raw");
    if (r.positionQuantization == kPositionFloat32V4) {
        if (r.positionStepLog2 != 0) throw std::runtime_error("positionStepLog2 applies to the quantized profile only");
    } else if (r.positionQuantization == kPositionQuantizedV5) {
        if (r.positionStepLog2 < kMinPositionStepLog2V5 || r.positionStepLog2 > kMaxPositionStepLog2V5)
            throw std::runtime_error("positionStepLog2 is outside [-24, 8]");
    } else {
        throw std::runtime_error("unsupported position quantization profile");
    }
    if (r.queryProfile != "paged-independent-query-closure-v5") throw std::runtime_error("unsupported query profile");
    if (r.bootstrapBudgetPolicy != "scene-decoded-payload-hard-fail-v1") throw std::runtime_error("unsupported bootstrap budget policy");
    if (r.floatMode != "ieee754-nearest-no-fast-math") throw std::runtime_error("unsupported floatMode");
    if (r.borderDilation != kBorderDilationTwoSidedV1 && r.borderDilation != kBorderDilationFoliageV1)
        throw std::runtime_error("unsupported border dilation policy");
}

bool UsesCertifiedCoverage(const GeometryCookRecipeV4& r) {
    return r.hierarchyAlgorithmVersion == kHierarchyCertifiedCoverageV7;
}

bool UsesQuantizedPositions(const GeometryCookRecipeV4& r) {
    return r.positionQuantization == kPositionQuantizedV5;
}

std::string CanonicalRecipeJson(const GeometryCookRecipeV4& r) {
    ValidateRecipe(r);
    std::ostringstream o;
    o << std::setprecision(9)
      << "{\"bootstrapBudgetPolicy\":\"" << r.bootstrapBudgetPolicy
      << "\",\"bootstrapGeometryBudgetBytes\":" << r.bootstrapGeometryBudgetBytes
      << (r.borderDilation == kBorderDilationTwoSidedV1 ? std::string() :
          ",\"borderDilation\":\"" + r.borderDilation + "\"")
      << ",\"clusterSplitFactor\":" << r.clusterSplitFactor
      << ",\"deterministicSeed\":" << r.deterministicSeed
      << ",\"floatMode\":\"" << r.floatMode
      << "\",\"groupTargetMeshlets\":" << r.groupTargetMeshlets
      << ",\"hierarchyAlgorithmVersion\":\"" << r.hierarchyAlgorithmVersion
      << "\",\"hierarchyFanout\":" << r.hierarchyFanout
      << ",\"instanceSemantics\":\"" << r.instanceSemantics << "\""
      << ",\"meshletMaxTriangles\":" << r.meshletMaxTriangles
      << ",\"meshletMaxVertices\":" << r.meshletMaxVertices
      << ",\"meshletMinTriangles\":" << r.meshletMinTriangles
      << ",\"meshoptimizerRevision\":\"" << r.meshoptimizerRevision
      << "\",\"pageCodecPolicy\":\"" << r.pageCodecPolicy
      << "\",\"pagePackingAlgorithmVersion\":\"" << r.pagePackingAlgorithmVersion
      << "\",\"pageShift\":" << r.pageShift
      << ",\"positionQuantization\":\"" << r.positionQuantization
      << "\""
      // V4 recipes keep their historical JSON (and asset ids); the step only exists in V5.
      << (UsesQuantizedPositions(r) ? ",\"positionStepLog2\":" + std::to_string(r.positionStepLog2) : std::string())
      << ",\"queryProfile\":\"" << r.queryProfile << "\""
      << ",\"simplifyFailureRatio\":" << r.simplifyFailureRatio
      << ",\"simplifyPermissive\":" << (r.simplifyPermissive ? "true" : "false")
      << ",\"simplifyTargetRatio\":" << r.simplifyTargetRatio
      << ",\"vertexProfileVersion\":\"" << r.vertexProfileVersion << "\"}";
    return o.str();
}

}  // namespace eengine::asset
