// Card geometrization oracle (vegetation M1-3).
//   cardify-oracle <coverage.ecov> <grid> <threads> <tolerance>
// Builds a grid of quads over UV [0,1]² (position = (u, v, 0), color = (u, v, 0, 1), normal +Z),
// marks it MASK, cardifies it and checks the invariants that do not depend on the image:
// opaque output, winding preserved, linear attributes reproduced exactly, corner vertices
// reused for unchanged triangles, no vertex outside its source triangle. Prints one JSON line
// with the report plus a content hash (for thread-count determinism) and the output area.
#include "eengine_asset/Cardify.h"
#include "eengine_asset/CanonicalGeometry.h"

#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <string>

using namespace eengine::asset;

int main(int argc, char** argv) {
    if (argc != 5) { std::fprintf(stderr, "usage: cardify-oracle <coverage.ecov> <grid> <threads> <tolerance>\n"); return 2; }
    try {
        const auto image = ReadCoverageImageV5(argv[1]);
        const int grid = std::atoi(argv[2]);
        CardifySettingsV5 settings;
        settings.threads = std::uint32_t(std::atoi(argv[3]));
        settings.toleranceTexels = std::atof(argv[4]);
        settings.iouSampleTriangles = 100000u;

        CanonicalGeometryAsset asset;
        MaterialDomain domain;
        domain.meshletFlags = kMeshletMask | kMeshletTwoSided | kMeshletCastsShadow;
        domain.attributeMask = kAttributePosition | kAttributeNormal | kAttributeUv0 | kAttributeColor;
        for (int y = 0; y <= grid; ++y)
            for (int x = 0; x <= grid; ++x) {
                CanonicalVertex v;
                const float u = float(x) / float(grid), w = float(y) / float(grid);
                v.position[0] = u; v.position[1] = w; v.position[2] = 0.0f;
                v.uv0[0] = u; v.uv0[1] = w;
                v.color[0] = u; v.color[1] = w; v.color[2] = 0.0f; v.color[3] = 1.0f;
                domain.vertices.push_back(v);
            }
        const auto at = [grid](int x, int y) { return std::uint32_t(y * (grid + 1) + x); };
        for (int y = 0; y < grid; ++y)
            for (int x = 0; x < grid; ++x) {
                // Counter-clockwise in (u, v): +Z normal.
                domain.indices.insert(domain.indices.end(), {at(x, y), at(x + 1, y), at(x + 1, y + 1)});
                domain.indices.insert(domain.indices.end(), {at(x, y), at(x + 1, y + 1), at(x, y + 1)});
            }
        const auto sourceVertices = domain.vertices.size();
        CardifyReportV5 report;
        CardifyDomainV5(domain, image, settings, report);
        asset.domains.push_back(domain);
        FinalizeCanonicalGeometryAssetV4(asset);
        const auto& out = asset.domains[0];

        int failures = 0;
        const auto fail = [&](const char* what) { std::fprintf(stderr, "FAIL: %s\n", what); ++failures; };
        if (out.meshletFlags & kMeshletMask || !(out.meshletFlags & kMeshletOpaque) || !(out.meshletFlags & kMeshletTwoSided))
            fail("meshlet flags");
        double area = 0.0, maxAttributeError = 0.0;
        std::size_t cornerVertices = 0u;
        for (const auto& v : out.vertices) {
            maxAttributeError = std::max({maxAttributeError, std::abs(double(v.color[0]) - v.uv0[0]),
                std::abs(double(v.color[1]) - v.uv0[1]), std::abs(double(v.position[0]) - v.uv0[0]),
                std::abs(double(v.position[1]) - v.uv0[1]), std::abs(double(v.position[2])), std::abs(double(v.normal[2]) - 1.0)});
            const double gx = double(v.uv0[0]) * grid, gy = double(v.uv0[1]) * grid;
            if (std::abs(gx - std::round(gx)) < 1e-6 && std::abs(gy - std::round(gy)) < 1e-6) ++cornerVertices;
        }
        if (maxAttributeError > 2e-6) fail("linear attributes are not reproduced");
        for (std::size_t i = 0u; i < out.indices.size(); i += 3u) {
            const auto& a = out.vertices[out.indices[i]], &b = out.vertices[out.indices[i + 1u]], &c = out.vertices[out.indices[i + 2u]];
            const double cross = (double(b.position[0]) - a.position[0]) * (double(c.position[1]) - a.position[1]) -
                                 (double(c.position[0]) - a.position[0]) * (double(b.position[1]) - a.position[1]);
            if (cross <= 0.0) { fail("winding flipped or degenerate triangle"); break; }
            area += 0.5 * cross;
            // Each output triangle stays inside one source quad cell (up to 1e-6).
            const double cx = (a.uv0[0] + b.uv0[0] + c.uv0[0]) / 3.0 * grid, cy = (a.uv0[1] + b.uv0[1] + c.uv0[1]) / 3.0 * grid;
            for (const auto* v : {&a, &b, &c}) {
                if (std::abs(double(v->uv0[0]) * grid - std::floor(cx)) > 1.0 + 1e-6 || std::abs(double(v->uv0[1]) * grid - std::floor(cy)) > 1.0 + 1e-6) {
                    fail("vertex escapes its source cell"); break;
                }
            }
        }
        if (report.opaqueTriangles + report.emptyTriangles + report.cutTriangles != report.sourceTriangles) fail("triangle classification");
        std::uint64_t hash = 1469598103934665603ull;
        const auto mix = [&](const void* p, std::size_t n) {
            for (std::size_t i = 0; i < n; ++i) hash = (hash ^ static_cast<const unsigned char*>(p)[i]) * 1099511628211ull;
        };
        mix(out.indices.data(), out.indices.size() * 4u);
        for (const auto& v : out.vertices) mix(&v, sizeof v);
        std::cout << "{\"failures\":" << failures << ",\"area\":" << area << ",\"sourceVertices\":" << sourceVertices
                  << ",\"cornerVertices\":" << cornerVertices << ",\"hash\":\"" << std::hex << hash << std::dec
                  << "\",\"report\":" << CardifyReportJsonV5(report) << "}\n";
        return failures == 0 ? 0 : 1;
    } catch (const std::exception& error) {
        std::fprintf(stderr, "cardify-oracle: %s\n", error.what());
        return 3;
    }
}
