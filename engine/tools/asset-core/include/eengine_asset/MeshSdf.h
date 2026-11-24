#pragma once

// Offline mesh SDF generation for GI P2 (docs/design/eengine-gi-p2-sdf-2026-11.md §4).
// Input is the exact leaf cut of a cooked asset: the same triangles the renderer draws at
// full detail, in asset space. Output bricks follow MeshSdfFormat.h.

#include "GeometryCooker.h"
#include "MeshSdfFormat.h"

#include <array>
#include <cstdint>
#include <vector>

namespace eengine::asset {

/** Contributing triangles of one asset, plus what was left out. */
struct MeshSdfTriangleSoupV1 {
    std::vector<float> positions;          // x, y, z per vertex, asset space
    std::vector<std::uint32_t> indices;    // 3 per triangle
    std::uint32_t flags = 0u;              // MeshSdfAssetFlagsV1
    std::uint64_t maskTrianglesExcluded = 0u;
    std::uint64_t blendTrianglesExcluded = 0u;
    /**
     * MASK leaf triangles, kept aside until an alpha coverage resolves them (MeshSdfMask.h):
     * position plus every UV set present in all MASK meshlets (attributeMask tells which).
     * Counted in maskTrianglesExcluded until resolved.
     */
    MaterialDomain mask;
};

struct MeshSdfBuildStatsV1 {
    std::uint64_t triangleBrickPairs = 0u;
    std::uint64_t candidateBricks = 0u;
    std::uint64_t storedBricks = 0u;
    double wallMilliseconds = 0.0;
};

/** One asset's SDF. record.firstBrick is relative to this asset; the pack writer rebases it. */
struct MeshSdfAssetV1 {
    MeshSdfAssetRecordV1 record{};
    std::vector<MeshSdfBrickV1> bricks;
    std::vector<std::uint8_t> brickData;   // bricks.size() * kMeshSdfBrickBytesV1, x fastest
    MeshSdfBuildStatsV1 stats;
};

/**
 * Collects the exact leaf meshlets (refineGroupId == kInvalidId) of a cooked V4 asset.
 * BLEND meshlets never contribute. MASK meshlets go to soup.mask (excluded and flagged
 * until ResolveMeshSdfMaskV1 cuts them by their alpha coverage).
 */
MeshSdfTriangleSoupV1 ExtractMeshSdfLeafTrianglesV1(const CookedAssetV4& asset);

/** Largest column length of the linear part of a column-major 4x4 transform. */
double MaxLinearScaleV1(const std::array<float, 16>& transform);

/** Asset-space h of mip 0 for an asset whose largest instance scale is `maxInstanceScale`. */
float MeshSdfAssetBrixelSizeV1(double maxInstanceScale);

/**
 * Deterministic for any thread count. `brixelSize` is h of mip 0 in asset units
 * (MeshSdfAssetBrixelSizeV1). An empty soup yields an asset with no bricks.
 */
MeshSdfAssetV1 BuildMeshSdfAssetV1(
    const MeshSdfTriangleSoupV1& soup,
    float brixelSize,
    std::uint32_t threads);

/** Quantized sample for an unsigned distance; never decodes to more than the input. */
std::uint8_t QuantizeMeshSdfDistanceV1(double distance, double bandMetres);

/** Decoded distance of a quantized sample: a lower bound, within band / 255 of the input. */
double DecodeMeshSdfDistanceV1(std::uint8_t value, double bandMetres);

/**
 * Section metadata plus decoded page payloads for the assets of one pack, in pack order.
 * The page directory inside `section` is zero; the pack writer fills it once the pages are placed.
 */
struct MeshSdfSectionV1 {
    std::vector<std::uint8_t> section;
    MeshSdfSectionLayoutV1 layout{};
    std::uint32_t assetCount = 0u;
    std::uint32_t brickCount = 0u;
    std::vector<std::vector<std::uint8_t>> pages;
};

/** Consumes the brick payloads of `assets`. */
MeshSdfSectionV1 SerializeMeshSdfSectionV1(std::vector<MeshSdfAssetV1>& assets);

struct MeshSdfSectionViewV1 {
    std::uint32_t brickCount = 0u;
    std::uint32_t pageCount = 0u;
    std::uint32_t pageDirectoryOffset = 0u;
};

/** Structural contract of a section (header, layout, padding, asset ranges, brick order). Pages are checked by the reader. */
MeshSdfSectionViewV1 ValidateMeshSdfSectionV1(const std::uint8_t* section, std::uint64_t size, std::uint32_t packAssetCount);

/** Bricks stored in one page. */
constexpr std::uint32_t MeshSdfPageBricksV1(std::uint32_t brickCount, std::uint32_t page) {
    const std::uint32_t first = page * kMeshSdfBricksPerPageV1;
    return brickCount - first < kMeshSdfBricksPerPageV1 ? brickCount - first : kMeshSdfBricksPerPageV1;
}

}  // namespace eengine::asset
