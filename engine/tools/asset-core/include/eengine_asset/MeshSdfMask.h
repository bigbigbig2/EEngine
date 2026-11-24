#pragma once

// GI P2-1b: alpha-tested (MASK) triangles in the mesh SDF (docs/design/eengine-gi-p2-sdf-2026-11.md §4.2).
// MASK leaf triangles are cut along the material's own alpha coverage contour (the same
// Cardify step the vegetation pipeline uses) and only the covered part contributes distance.
// Kept apart from MeshSdf.cpp because it needs Clipper2 and earcut.

#include "Cardify.h"
#include "MeshSdf.h"

#include <cstdint>

namespace eengine::asset {

struct MeshSdfMaskReportV1 {
    std::uint64_t sourceTriangles = 0u;      // MASK triangles cut by a coverage image
    std::uint64_t outputTriangles = 0u;      // covered triangles appended to the soup
    std::uint64_t unresolvedTriangles = 0u;  // left out: coverage UV set absent from the meshlets
    double wallMilliseconds = 0.0;
};

/**
 * Cuts soup.mask by `coverage` (alpha >= coverage.cutoff) and appends the covered triangles to
 * the soup. The contour is simplified to a world-space tolerance of h / 4 at `maxInstanceScale`
 * (MeshSdfAssetBrixelSizeV1), so the cut never adds detail the SDF cannot hold. On success the
 * asset's MASK triangles are no longer excluded (kMeshSdfAssetMaskCoverage replaces
 * kMeshSdfAssetMaskExcluded). Deterministic for any thread count.
 */
void ResolveMeshSdfMaskV1(
    MeshSdfTriangleSoupV1& soup,
    const CoverageImageV5& coverage,
    double maxInstanceScale,
    std::uint32_t threads,
    MeshSdfMaskReportV1& report);

}  // namespace eengine::asset
