#include "eengine_asset/MeshSdfMask.h"

#include <chrono>
#include <stdexcept>
#include <utility>

namespace eengine::asset {

void ResolveMeshSdfMaskV1(
    MeshSdfTriangleSoupV1& soup,
    const CoverageImageV5& coverage,
    double maxInstanceScale,
    std::uint32_t threads,
    MeshSdfMaskReportV1& report) {
    const auto started = std::chrono::steady_clock::now();
    const std::uint64_t maskTriangles = soup.mask.indices.size() / 3u;
    if (maskTriangles == 0u) {
        return;
    }
    const std::uint16_t uvBit = coverage.uvSet == 0u ? kAttributeUv0 : kAttributeUv1;
    if (coverage.uvSet > 1u || (soup.mask.attributeMask & uvBit) == 0u) {
        // The material's alpha reads a UV set the cooked meshlets do not carry: stays excluded.
        report.unresolvedTriangles += maskTriangles;
        return;
    }
    if (!(maxInstanceScale > 0.0)) {
        throw std::runtime_error("mesh SDF MASK resolution needs a positive instance scale");
    }

    // World-space h of mip 0 is kMeshSdfBrixelMetresV1 for every instance (MeshSdfAssetBrixelSizeV1).
    // Contour detail below h / 4 cannot change any quantized sample by more than about one step;
    // small covered islands are kept (no world-space area floor), since many small leaves still occlude.
    CardifySettingsV5 settings;
    settings.toleranceTexels = 0.5;
    settings.minAreaTexels = 2.0;
    settings.worldToleranceMetres = 0.25 * double(kMeshSdfBrixelMetresV1);
    settings.worldMinAreaMetres2 = 0.0;
    settings.worldScale = maxInstanceScale;
    settings.iouSampleTriangles = 0u;
    settings.threads = std::max(1u, threads);
    settings.allowEmpty = true;

    MaterialDomain domain = std::move(soup.mask);
    soup.mask = MaterialDomain{};
    soup.mask.meshletFlags = kMeshletMask;
    soup.mask.attributeMask = kAttributePosition | kAttributeNormal;
    CardifyReportV5 cardify;
    CardifyDomainV5(domain, coverage, settings, cardify);

    const std::uint32_t base = std::uint32_t(soup.positions.size() / 3u);
    for (const CanonicalVertex& vertex : domain.vertices) {
        soup.positions.insert(soup.positions.end(), vertex.position, vertex.position + 3);
    }
    for (const std::uint32_t index : domain.indices) {
        soup.indices.push_back(base + index);
    }

    report.sourceTriangles += maskTriangles;
    report.outputTriangles += domain.indices.size() / 3u;
    soup.maskTrianglesExcluded -= std::min(soup.maskTrianglesExcluded, maskTriangles);
    if (soup.maskTrianglesExcluded == 0u) {
        soup.flags &= ~std::uint32_t(kMeshSdfAssetMaskExcluded);
    }
    soup.flags |= kMeshSdfAssetMaskCoverage;
    report.wallMilliseconds += std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
}

}  // namespace eengine::asset
