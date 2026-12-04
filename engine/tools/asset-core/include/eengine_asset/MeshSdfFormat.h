#pragma once

// OEGPACK mesh SDF section (GI P2-1).
// Contract: docs/design/eengine-gi-2026-11.md
// TS mirror: engine/src/assets/MeshSdfFormatV1.ts.
//
// The section lives in pack metadata at header.sdfSectionOffset (header bytes 272 / 280),
// directly after the asset block directory, so packContentHash covers it. Brick payload pages
// are ordinary asset blocks of kind kAssetBlockKindMeshSdf, appended after the geometry
// blocks; the section's page directory uses the same 64-byte block record as geometry pages.
//
// Grid of one asset and mip m (h_m = record.brixelSize * 2^m, in asset units):
//   sample (i, j, k) of brick (bx, by, bz) sits at origin + (b * 7 + i) * h_m, i in [0, 7].
//   Neighbouring bricks share their border samples, so trilinear filtering never leaves a brick.
//   A sample stores floor(min(d, band_m) / band_m * 255), band_m = 4 * h_m, d = unsigned distance
//   to the nearest contributing triangle in asset space. Decoding never overestimates d.
//   A brick is stored only if at least one sample is below 255; a missing brick means d >= band_m.
//
// brixelSize = brixelMetres / (largest linear scale of any instance of the asset), so mip 0 is at
// most brixelMetres in world space for every instance (an asset authored in centimetres under a
// 0.01 node scale gets brixelSize = 10 asset units). Oversized assets (large terrain, horizon
// planes) double their per-asset brixelSize until they fit kMeshSdfTargetAssetBricksV1.

#include <cstddef>
#include <cstdint>

namespace eengine::asset {

inline constexpr std::uint32_t kMeshSdfMagicV1 = 0x4644534fu; // "OSDF"
inline constexpr std::uint32_t kMeshSdfVersionV1 = 1u;
inline constexpr std::uint32_t kMeshSdfHeaderBytesV1 = 64u;
inline constexpr std::uint32_t kMeshSdfMipCountV1 = 3u;
inline constexpr std::uint32_t kMeshSdfBrickBrixelsV1 = 8u;
inline constexpr std::uint32_t kMeshSdfBrickSpanV1 = kMeshSdfBrickBrixelsV1 - 1u;
inline constexpr std::uint32_t kMeshSdfBrickBytesV1 =
    kMeshSdfBrickBrixelsV1 * kMeshSdfBrickBrixelsV1 * kMeshSdfBrickBrixelsV1;
inline constexpr std::uint32_t kMeshSdfBandBrixelsV1 = 4u;
inline constexpr std::uint32_t kMeshSdfBricksPerPageV1 = 128u;
inline constexpr std::uint32_t kMeshSdfPageBytesV1 = kMeshSdfBricksPerPageV1 * kMeshSdfBrickBytesV1;
inline constexpr std::uint32_t kMeshSdfMaxGridBricksV1 = 65535u;
/** World-space h of mip 0 (GI P2 review 2026-11-24). */
inline constexpr float kMeshSdfBrixelMetresV1 = 0.1f;
/** One asset may not exceed 2^20 bricks (512 MiB decoded): a larger SDF means a wrong instance scale. */
inline constexpr std::uint32_t kMeshSdfMaxAssetBricksV1 = 1u << 20u;
/** Bound on triangle-brick candidate pairs of one asset and mip (1 GiB of scratch). */
inline constexpr std::uint64_t kMeshSdfMaxBrickPairsV1 = 1ull << 26u;
/** Per-asset auto-coarsening budget (UE5 Lumen sparse SDF policy): oversized assets double
 * brixelSize until they fit 1024 bricks (512 KiB decoded / asset) and <= 48 brixels on max axis. */
inline constexpr std::uint32_t kMeshSdfTargetAssetBricksV1 = 1024u;
inline constexpr double kMeshSdfTargetMaxAxisBrixelsV1 = 48.0;
/** Tiny decorative props below 20 cm world extent and 0.02 m^2 surface area skip per-asset SDF bricks. */
inline constexpr double kMeshSdfMinWorldExtentMetresV1 = 0.20;
inline constexpr double kMeshSdfMinWorldAreaMetres2V1 = 0.02;
/** Scratch pair budget for auto-coarsening (64 MiB) before doubling brixelSize. */
inline constexpr std::uint64_t kMeshSdfTargetBrickPairsV1 = 1ull << 22u;

/** Asset block kind of a mesh SDF page (0 = geometry, 1 = query). */
inline constexpr std::uint32_t kAssetBlockKindMeshSdf = 2u;
inline constexpr std::uint32_t kAssetBlockRecordBytes = 64u;

enum MeshSdfAssetFlagsV1 : std::uint32_t {
    /** Some MASK triangles were excluded: no usable alpha coverage was supplied for them. */
    kMeshSdfAssetMaskExcluded = 1u << 0u,
    /** BLEND triangles never contribute distance. */
    kMeshSdfAssetBlendExcluded = 1u << 1u,
    /** MASK triangles contribute only where the material's alpha reaches its cutoff (P2-1b). */
    kMeshSdfAssetMaskCoverage = 1u << 2u,
    kMeshSdfAssetKnownFlags = kMeshSdfAssetMaskExcluded | kMeshSdfAssetBlendExcluded | kMeshSdfAssetMaskCoverage,
};

struct MeshSdfSectionHeaderV1 {
    std::uint32_t magic;
    std::uint32_t version;
    std::uint32_t headerBytes;
    std::uint32_t sectionBytes;
    std::uint32_t assetCount;          // equals the pack asset count, same order
    std::uint32_t brickCount;
    std::uint32_t pageCount;
    std::uint32_t bricksPerPage;
    float brixelMetres;                // world-space h of mip 0 (kMeshSdfBrixelMetresV1)
    std::uint32_t mipCount;
    std::uint32_t brickBrixels;
    std::uint32_t bandBrixels;
    std::uint32_t assetRecordOffset;   // relative to the section start
    std::uint32_t brickTableOffset;
    std::uint32_t pageDirectoryOffset;
    std::uint32_t reserved;
};

struct MeshSdfAssetRecordV1 {
    float origin[3];                       // asset space, shared by every mip
    std::uint32_t flags;
    std::uint32_t firstBrick[kMeshSdfMipCountV1];
    std::uint32_t brickCount[kMeshSdfMipCountV1];
    std::uint16_t gridBricks[kMeshSdfMipCountV1][3]; // x, y, z per mip
    std::uint16_t reserved;
    float brixelSize;                      // h of mip 0 in asset units
};

/** Bricks are ordered by asset, then mip, then (z, y, x); brick i lives in page i / 128, slot i % 128. */
struct MeshSdfBrickV1 {
    std::uint16_t coord[3];
    std::uint8_t mip;
    std::uint8_t reserved;
};

static_assert(sizeof(MeshSdfSectionHeaderV1) == kMeshSdfHeaderBytesV1);
static_assert(offsetof(MeshSdfSectionHeaderV1, brixelMetres) == 32u);
static_assert(offsetof(MeshSdfSectionHeaderV1, assetRecordOffset) == 48u);
static_assert(sizeof(MeshSdfAssetRecordV1) == 64u);
static_assert(offsetof(MeshSdfAssetRecordV1, firstBrick) == 16u);
static_assert(offsetof(MeshSdfAssetRecordV1, brickCount) == 28u);
static_assert(offsetof(MeshSdfAssetRecordV1, gridBricks) == 40u);
static_assert(offsetof(MeshSdfAssetRecordV1, reserved) == 58u);
static_assert(offsetof(MeshSdfAssetRecordV1, brixelSize) == 60u);
static_assert(sizeof(MeshSdfBrickV1) == 8u);
static_assert(offsetof(MeshSdfBrickV1, mip) == 6u);

/** h_m of one mip. */
constexpr float MeshSdfMipBrixelMetresV1(float brixelMetres, std::uint32_t mip) {
    return brixelMetres * float(1u << mip);
}

/** Byte offsets of the section tables; the section is exactly this long. */
struct MeshSdfSectionLayoutV1 {
    std::uint32_t assetRecordOffset;
    std::uint32_t brickTableOffset;
    std::uint32_t pageDirectoryOffset;
    std::uint32_t sectionBytes;
};

constexpr std::uint64_t MeshSdfAlign16V1(std::uint64_t value) {
    return (value + 15u) & ~std::uint64_t(15u);
}

constexpr std::uint32_t MeshSdfPageCountV1(std::uint32_t brickCount) {
    return (brickCount + kMeshSdfBricksPerPageV1 - 1u) / kMeshSdfBricksPerPageV1;
}

constexpr MeshSdfSectionLayoutV1 MeshSdfSectionLayoutForV1(std::uint32_t assetCount, std::uint32_t brickCount) {
    const std::uint64_t assets = kMeshSdfHeaderBytesV1;
    const std::uint64_t bricks = MeshSdfAlign16V1(assets + std::uint64_t(assetCount) * sizeof(MeshSdfAssetRecordV1));
    const std::uint64_t pages = MeshSdfAlign16V1(bricks + std::uint64_t(brickCount) * sizeof(MeshSdfBrickV1));
    const std::uint64_t end = pages + std::uint64_t(MeshSdfPageCountV1(brickCount)) * kAssetBlockRecordBytes;
    return {std::uint32_t(assets), std::uint32_t(bricks), std::uint32_t(pages), std::uint32_t(end)};
}

}  // namespace eengine::asset
