// MASK resolution oracle for the mesh SDF (GI P2-1b). Built by engine/tests/contract/mesh-sdf-format.test.mjs.
//
//   mesh-sdf-mask-oracle <out-dir>
//
// 1. Unit checks of ResolveMeshSdfMaskV1 on a unit quad whose coverage is the left half:
//    covered area, bounds, flags, SDF equal (within one step) to the analytic half quad,
//    unchanged by the thread count, UV set absent -> unresolved, empty coverage -> no triangles.
// 2. Writes inputs for the native-cook check: a 2 m MASK quad canonical prototype
//    (mask-quad.ocanon) and coverage images mask-{half,full,empty}.ecov. Prints a JSON summary.
#include "eengine_asset/CanonicalGeometry.h"
#include "eengine_asset/MeshSdfMask.h"

#include <cmath>
#include <cstdio>
#include <cstring>
#include <map>
#include <stdexcept>
#include <string>
#include <vector>

using namespace eengine::asset;

namespace {

int failures = 0;

void Check(bool condition, const char* what) {
    if (!condition) {
        std::fprintf(stderr, "FAIL: %s\n", what);
        ++failures;
    }
}

/**
 * 256 x 256 image, clamp: columns 0-127 covered, 128-255 empty. The bilinear 0.5 contour is u = 0.5.
 * Cardify forces its tracing border outside, which trims about 1/6 texel along the image edges
 * (0.0007 of the quad here, below one quantization step of 0.4 / 255 m).
 */
CoverageImageV5 HalfCoverage() {
    CoverageImageV5 image;
    image.width = 256u;
    image.height = 256u;
    image.uvSet = 0u;
    image.wrapU = kCoverageWrapClamp;
    image.wrapV = kCoverageWrapClamp;
    image.cutoff = 0.5f;
    image.texels.assign(256u * 256u, 0u);
    for (std::uint32_t y = 0u; y < 256u; ++y) {
        for (std::uint32_t x = 0u; x < 128u; ++x) {
            image.texels[y * 256u + x] = 255u;
        }
    }
    return image;
}

CoverageImageV5 ConstantCoverage(std::uint8_t value) {
    CoverageImageV5 image;
    image.width = 1u;
    image.height = 1u;
    image.wrapU = kCoverageWrapClamp;
    image.wrapV = kCoverageWrapClamp;
    image.cutoff = 0.5f;
    image.texels = {value};
    return image;
}

/** A square of side `size` at z = 0 with uv0 = (x, y) / size, as MASK leaf triangles. */
MeshSdfTriangleSoupV1 MaskQuad(float size, bool withUv0) {
    MeshSdfTriangleSoupV1 soup;
    soup.mask.meshletFlags = kMeshletMask;
    soup.mask.attributeMask = std::uint16_t(kAttributePosition | kAttributeNormal | (withUv0 ? kAttributeUv0 : 0u));
    const float corners[4][2] = {{0.0f, 0.0f}, {1.0f, 0.0f}, {1.0f, 1.0f}, {0.0f, 1.0f}};
    for (const auto& corner : corners) {
        CanonicalVertex vertex{};
        vertex.position[0] = corner[0] * size;
        vertex.position[1] = corner[1] * size;
        vertex.uv0[0] = corner[0];
        vertex.uv0[1] = corner[1];
        soup.mask.vertices.push_back(vertex);
    }
    soup.mask.indices = {0u, 1u, 2u, 0u, 2u, 3u};
    soup.maskTrianglesExcluded = 2u;
    soup.flags = kMeshSdfAssetMaskExcluded;
    return soup;
}

double SoupArea(const MeshSdfTriangleSoupV1& soup) {
    double area = 0.0;
    for (std::size_t t = 0u; t < soup.indices.size(); t += 3u) {
        const float* a = soup.positions.data() + std::size_t(soup.indices[t]) * 3u;
        const float* b = soup.positions.data() + std::size_t(soup.indices[t + 1u]) * 3u;
        const float* c = soup.positions.data() + std::size_t(soup.indices[t + 2u]) * 3u;
        const double ux = double(b[0]) - a[0], uy = double(b[1]) - a[1], uz = double(b[2]) - a[2];
        const double vx = double(c[0]) - a[0], vy = double(c[1]) - a[1], vz = double(c[2]) - a[2];
        const double cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
        area += 0.5 * std::sqrt(cx * cx + cy * cy + cz * cz);
    }
    return area;
}

/** Brick key -> samples, per mip, so two SDFs of the same grid compare sample by sample. */
std::map<std::uint64_t, const std::uint8_t*> Bricks(const MeshSdfAssetV1& sdf) {
    std::map<std::uint64_t, const std::uint8_t*> bricks;
    for (std::size_t i = 0u; i < sdf.bricks.size(); ++i) {
        const MeshSdfBrickV1& brick = sdf.bricks[i];
        const std::uint64_t key = (std::uint64_t(brick.mip) << 48u) | (std::uint64_t(brick.coord[2]) << 32u) |
            (std::uint64_t(brick.coord[1]) << 16u) | brick.coord[0];
        bricks.emplace(key, sdf.brickData.data() + i * kMeshSdfBrickBytesV1);
    }
    return bricks;
}

int CompareSdf(const MeshSdfAssetV1& a, const MeshSdfAssetV1& b) {
    const auto left = Bricks(a);
    const auto right = Bricks(b);
    int worst = 0;
    for (const auto& [key, samples] : left) {
        const auto other = right.find(key);
        for (std::uint32_t s = 0u; s < kMeshSdfBrickBytesV1; ++s) {
            const int value = other == right.end() ? 255 : other->second[s];
            worst = std::max(worst, std::abs(int(samples[s]) - value));
        }
    }
    for (const auto& [key, samples] : right) {
        if (left.count(key) == 0u) {
            for (std::uint32_t s = 0u; s < kMeshSdfBrickBytesV1; ++s) {
                worst = std::max(worst, 255 - int(samples[s]));
            }
        }
    }
    return worst;
}

}  // namespace

int main(int argc, char** argv) {
    if (argc != 2) {
        std::fprintf(stderr, "usage: mesh-sdf-mask-oracle <out-dir>\n");
        return 2;
    }
    try {
        const CoverageImageV5 half = HalfCoverage();
        const float unit = MeshSdfAssetBrixelSizeV1(1.0);

        MeshSdfTriangleSoupV1 resolved = MaskQuad(1.0f, true);
        MeshSdfMaskReportV1 report;
        ResolveMeshSdfMaskV1(resolved, half, 1.0, 1u, report);
        float maxX = -1.0f;
        for (std::size_t v = 0u; v < resolved.positions.size(); v += 3u) {
            maxX = std::max(maxX, resolved.positions[v]);
        }
        const double area = SoupArea(resolved);
        Check(report.sourceTriangles == 2u && report.outputTriangles > 0u && report.unresolvedTriangles == 0u, "half quad resolves");
        Check(std::fabs(area - 0.5) < 0.005, "covered area is the left half");
        Check(maxX <= 0.5f + 1e-4f, "nothing right of the contour");
        Check(resolved.flags == kMeshSdfAssetMaskCoverage && resolved.maskTrianglesExcluded == 0u && resolved.mask.indices.empty(),
              "flags move from excluded to coverage");

        MeshSdfTriangleSoupV1 threaded = MaskQuad(1.0f, true);
        MeshSdfMaskReportV1 threadedReport;
        ResolveMeshSdfMaskV1(threaded, half, 1.0, 4u, threadedReport);
        Check(threaded.positions == resolved.positions && threaded.indices == resolved.indices, "thread count does not change the cut");

        MeshSdfTriangleSoupV1 analytic;
        analytic.positions = {0.0f, 0.0f, 0.0f, 0.5f, 0.0f, 0.0f, 0.5f, 1.0f, 0.0f, 0.0f, 1.0f, 0.0f};
        analytic.indices = {0u, 1u, 2u, 0u, 2u, 3u};
        const MeshSdfAssetV1 resolvedSdf = BuildMeshSdfAssetV1(resolved, unit, 2u);
        const MeshSdfAssetV1 analyticSdf = BuildMeshSdfAssetV1(analytic, unit, 2u);
        const int worst = CompareSdf(resolvedSdf, analyticSdf);
        Check(std::memcmp(resolvedSdf.record.origin, analyticSdf.record.origin, sizeof(resolvedSdf.record.origin)) == 0, "same SDF grid");
        Check(worst <= 1, "SDF of the cut equals the analytic half quad within one step");

        MeshSdfTriangleSoupV1 noUv = MaskQuad(1.0f, false);
        MeshSdfMaskReportV1 noUvReport;
        ResolveMeshSdfMaskV1(noUv, half, 1.0, 1u, noUvReport);
        Check(noUvReport.unresolvedTriangles == 2u && noUv.indices.empty() && noUv.flags == kMeshSdfAssetMaskExcluded &&
                  noUv.maskTrianglesExcluded == 2u,
              "absent UV set stays excluded");

        MeshSdfTriangleSoupV1 transparent = MaskQuad(1.0f, true);
        MeshSdfMaskReportV1 transparentReport;
        ResolveMeshSdfMaskV1(transparent, ConstantCoverage(0u), 1.0, 1u, transparentReport);
        Check(transparent.indices.empty() && transparent.flags == kMeshSdfAssetMaskCoverage && transparentReport.outputTriangles == 0u,
              "fully transparent coverage removes every triangle");

        MeshSdfTriangleSoupV1 opaque = MaskQuad(1.0f, true);
        MeshSdfMaskReportV1 opaqueReport;
        ResolveMeshSdfMaskV1(opaque, ConstantCoverage(255u), 1.0, 1u, opaqueReport);
        Check(std::fabs(SoupArea(opaque) - 1.0) < 1e-6, "fully covered quad keeps its area");

        // Inputs for the native cook: a 2 m MASK quad (uv0 over the whole quad) and three coverages.
        const std::string out = argv[1];
        CanonicalGeometryAsset asset;
        asset.sourceName = "mesh-sdf-mask-quad";
        MaterialDomain domain;
        domain.meshletFlags = kMeshletMask | kMeshletTwoSided | kMeshletCastsShadow;
        domain.attributeMask = kAttributePosition | kAttributeNormal | kAttributeUv0;
        const std::uint32_t side = 9u;
        for (std::uint32_t y = 0u; y < side; ++y) {
            for (std::uint32_t x = 0u; x < side; ++x) {
                CanonicalVertex vertex{};
                vertex.uv0[0] = float(x) / float(side - 1u);
                vertex.uv0[1] = float(y) / float(side - 1u);
                vertex.position[0] = 2.0f * vertex.uv0[0];
                vertex.position[1] = 2.0f * vertex.uv0[1];
                domain.vertices.push_back(vertex);
            }
        }
        for (std::uint32_t y = 0u; y + 1u < side; ++y) {
            for (std::uint32_t x = 0u; x + 1u < side; ++x) {
                const std::uint32_t a = y * side + x;
                domain.indices.insert(domain.indices.end(), {a, a + 1u, a + side + 1u, a, a + side + 1u, a + side});
            }
        }
        asset.domains.push_back(std::move(domain));
        FinalizeCanonicalGeometryAssetV4(asset);
        WriteCanonicalPrototype(out + "/mask-quad.ocanon", asset);
        WriteCoverageImageV5(out + "/mask-half.ecov", half);
        WriteCoverageImageV5(out + "/mask-full.ecov", ConstantCoverage(255u));
        WriteCoverageImageV5(out + "/mask-empty.ecov", ConstantCoverage(0u));

        std::printf("{\"area\":%.6f,\"maxX\":%.6f,\"outputTriangles\":%llu,\"worst\":%d,\"failures\":%d}\n", area, double(maxX),
                    static_cast<unsigned long long>(report.outputTriangles), worst, failures);
    } catch (const std::exception& error) {
        std::fprintf(stderr, "error: %s\n", error.what());
        return 3;
    }
    return failures == 0 ? 0 : 1;
}
