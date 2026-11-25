#pragma once

// OEGPACK 7 vegetation section and Release side tables.
// Contract: docs/design/eengine-vegetation-2026-11.md§3.10.
// TS mirror: engine/src/assets/geometry-product/VegetationSections.ts.

#include <cstddef>
#include <cstdint>

namespace eengine::asset {

enum VegetationTableV5 : std::uint32_t {
    kVegetationAssetToAssembly = 0u,
    kVegetationAssembly = 1u,
    kVegetationAssemblyDomain = 2u,
    kVegetationPartInstance = 3u,
    kVegetationPartProxy = 4u,
    kVegetationImpostorDescriptor = 5u,
    kVegetationFrameLocation = 6u,
    kVegetationAtlasPage = 7u,
    kVegetationGroundTile = 8u,
    kVegetationSkeleton = 9u,
    kVegetationImpostorDepthGrid = 10u,
    kVegetationPartInstancePage = 11u,
    kVegetationPackImport = 12u,
    kVegetationTableCountV5 = 13u,
};

inline constexpr std::uint32_t kVegetationTableStrideV5[kVegetationTableCountV5] = {
    4u, 64u, 16u, 64u, 16u, 64u, 4u, 16u, 16u, 64u, 352u, 32u, 48u};

struct VegetationTableEntryV5 {
    // Relative to vegetationSectionOffset, except kVegetationPartInstance whose offset is an
    // absolute file offset into the page data region (§3.11, outside the first frame).
    std::uint64_t offset;
    std::uint32_t count;
    std::uint32_t stride;
};

/** PartInstance entries per integrity page (64 KiB of 64-byte records). */
inline constexpr std::uint32_t kPartInstancesPerPageV5 = 1024u;
/** PartInstance blob alignment inside the page data region. */
inline constexpr std::uint64_t kPartInstanceBlobAlignmentV5 = 65536u;
/** Hard cook limit for any vegetation pack's first frame. */
inline constexpr std::uint64_t kVegetationFirstFrameLimitBytesV5 = 64ull * 1024ull * 1024ull;

struct PartInstancePageV5 {
    std::uint8_t sha256Prefix[16]; // SHA-256 of the page's record bytes, first 16 bytes
    std::uint32_t firstEntry;
    std::uint32_t entryCount;
    std::uint64_t reserved; // 0
};

struct PackImportV5 {
    std::uint8_t packContentHash[32];
    std::uint32_t assetCount;
    std::uint32_t reserved[3]; // 0
};

inline constexpr std::uint32_t kVegetationDirectoryBytesV5 =
    kVegetationTableCountV5 * sizeof(VegetationTableEntryV5);

enum AssemblyClassV5 : std::uint16_t {
    kAssemblyClassTree = 0u,
    kAssemblyClassFoliageOnly = 1u,
    kAssemblyClassSolid = 2u,
};

enum AssemblyFlagsV5 : std::uint16_t {
    kAssemblyClassMask = 0x3u,
    kAssemblyReservedMustBeZero = 1u << 2u,  // decision (27): former hasVoxel bit
    kAssemblyScatterPatch = 1u << 3u,
    kAssemblyHasImpostor = 1u << 4u,
};
inline constexpr std::uint16_t kAssemblyKnownMaskV5 = 0x1bu;

struct AssemblyRecordV5 {
    float boundsSphere[4];
    float boundsMin[3];
    float boundsMax[3];
    std::uint32_t firstDomain;
    std::uint16_t domainCount;
    std::uint16_t flags;
    std::uint32_t impostor; // ImpostorDescriptor ordinal or kInvalidId
    float lodScale;
    float cullDistance;     // metres, 0 = unlimited
    float queryCutError;
};

struct AssemblyDomainV5 {
    std::uint32_t asset;
    std::uint32_t firstPartInstance;
    std::uint32_t partInstanceCount;
    std::uint32_t material;
};

struct PartInstanceV5 {
    float partToAssembly[12]; // 3x4 column-major affine, last column = translation
    std::uint32_t partAsset;
    std::uint16_t bone;       // reserved, 0xffff
    std::uint16_t flags;
    std::uint32_t proxyGroup;
    std::uint32_t reserved;
};

struct PartProxyRecordV5 {
    std::uint32_t group;
    std::uint32_t domainAsset;
    std::uint32_t partInstance;
    float error; // E_proxy, assembly space
};

struct ImpostorDescriptorV5 {
    float centerRadius[4];
    float boxMin[3];
    std::uint8_t grid;    // frames per side: 8 / 12 / 16
    std::uint8_t mips;
    std::uint8_t klass;   // 0 tree, 1 foliage only, 2 solid
    std::uint8_t flags;   // bit0 has full level
    float boxMax[3];
    float texelMetres;
    std::uint16_t frameHalfExtentF16[2];
    std::uint16_t frameRes[2];
    std::uint32_t firstFrameLocation; // base grid^2 entries, then full grid^2 entries
    std::uint32_t transmissionRgb8;
};

inline constexpr std::uint32_t kDepthGridVerticesPerSideV5 = 17u;
inline constexpr std::uint32_t kDepthGridCellsPerSideV5 = 16u;

struct ImpostorDepthGridV5 {
    std::uint8_t height[kDepthGridVerticesPerSideV5 * kDepthGridVerticesPerSideV5];
    std::uint8_t reserved[31];
    std::uint32_t emptyCellMask[8]; // 16x16 bits, cell = x + 16y
};

/** FrameLocation: layer 12 bits | slotX 10 bits | slotY 10 bits. */
constexpr std::uint32_t PackFrameLocationV5(std::uint32_t layer, std::uint32_t slotX, std::uint32_t slotY) {
    return (layer & 0xfffu) | ((slotX & 0x3ffu) << 12u) | ((slotY & 0x3ffu) << 22u);
}

enum AtlasPoolV5 : std::uint8_t { kAtlasPoolBase = 0u, kAtlasPoolFull = 1u };
enum AtlasCodecV5 : std::uint8_t { kAtlasCodecBc = 0u, kAtlasCodecAstcReserved = 1u };

struct AtlasPageV5 {
    std::uint8_t pool;
    std::uint8_t codec;
    std::uint16_t layer;
    std::uint32_t bytes;
    std::uint64_t blobOffset; // relative to atlasBlobOffset; four attributes back to back
};

struct GroundTileV5 {
    std::uint32_t cell;
    std::uint32_t firstPage;
    std::uint16_t tilesX;
    std::uint16_t tilesY;
    float texelMetres;
};

struct SkeletonRecordV5 {
    std::uint32_t reserved[16]; // M8; count stays 0 until then
};

// Release side tables (§3.10).

enum PlantFlagsV5 : std::uint16_t {
    kPlantImpostorAllowed = 1u << 0u,
    kPlantHasCullDistance = 1u << 1u,
};

struct PlantRecordV5 {
    std::uint32_t firstInstanceRow;
    std::uint16_t domainCount;
    std::uint16_t flags;
    std::uint32_t assembly;
    std::uint32_t cell;
    std::uint32_t seed;
    std::uint32_t tint; // RGB8 tint + dryness u8
    std::uint16_t lodScaleF16;
    std::uint16_t cullDistanceF16;
    std::uint32_t reserved;
};

struct CellRecordV5 {
    float boundsMin[3];
    float boundsMax[3];
    std::uint32_t firstPlant;
    std::uint32_t plantCount;
    float maxCullDistance; // 0 = contains unlimited plants
    std::uint32_t firstGroundTile;
    std::uint32_t groundTileCount;
    std::uint32_t reserved;
};

static_assert(sizeof(VegetationTableEntryV5) == 16u);
static_assert(kVegetationDirectoryBytesV5 == 208u);
static_assert(sizeof(PartInstancePageV5) == kVegetationTableStrideV5[kVegetationPartInstancePage]);
static_assert(offsetof(PartInstancePageV5, firstEntry) == 16u);
static_assert(offsetof(PartInstancePageV5, reserved) == 24u);
static_assert(sizeof(PackImportV5) == kVegetationTableStrideV5[kVegetationPackImport]);
static_assert(offsetof(PackImportV5, assetCount) == 32u);
static_assert(sizeof(AssemblyRecordV5) == kVegetationTableStrideV5[kVegetationAssembly]);
static_assert(offsetof(AssemblyRecordV5, firstDomain) == 40u);
static_assert(offsetof(AssemblyRecordV5, impostor) == 48u);
static_assert(offsetof(AssemblyRecordV5, queryCutError) == 60u);
static_assert(sizeof(AssemblyDomainV5) == kVegetationTableStrideV5[kVegetationAssemblyDomain]);
static_assert(sizeof(PartInstanceV5) == kVegetationTableStrideV5[kVegetationPartInstance]);
static_assert(offsetof(PartInstanceV5, partAsset) == 48u);
static_assert(offsetof(PartInstanceV5, proxyGroup) == 56u);
static_assert(sizeof(PartProxyRecordV5) == kVegetationTableStrideV5[kVegetationPartProxy]);
static_assert(sizeof(ImpostorDescriptorV5) == kVegetationTableStrideV5[kVegetationImpostorDescriptor]);
static_assert(offsetof(ImpostorDescriptorV5, grid) == 28u);
static_assert(offsetof(ImpostorDescriptorV5, boxMax) == 32u);
static_assert(offsetof(ImpostorDescriptorV5, frameHalfExtentF16) == 48u);
static_assert(offsetof(ImpostorDescriptorV5, firstFrameLocation) == 56u);
static_assert(sizeof(AtlasPageV5) == kVegetationTableStrideV5[kVegetationAtlasPage]);
static_assert(sizeof(GroundTileV5) == kVegetationTableStrideV5[kVegetationGroundTile]);
static_assert(sizeof(SkeletonRecordV5) == kVegetationTableStrideV5[kVegetationSkeleton]);
static_assert(sizeof(ImpostorDepthGridV5) == kVegetationTableStrideV5[kVegetationImpostorDepthGrid]);
static_assert(offsetof(ImpostorDepthGridV5, reserved) == 289u);
static_assert(offsetof(ImpostorDepthGridV5, emptyCellMask) == 320u);
static_assert(sizeof(PlantRecordV5) == 32u);
static_assert(offsetof(PlantRecordV5, lodScaleF16) == 24u);
static_assert(sizeof(CellRecordV5) == 48u);
static_assert(offsetof(CellRecordV5, firstPlant) == 24u);

}  // namespace eengine::asset
