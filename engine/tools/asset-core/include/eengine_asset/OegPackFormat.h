#pragma once

#include "GeometryAbi.h"

#include <array>
#include <cstddef>
#include <cstdint>

namespace eengine::asset {

inline constexpr std::array<std::uint8_t, 8> kOegPackMagicV4 = {
    'O', 'E', 'G', 'P', 'A', 'C', 'K', 0};
inline constexpr std::uint32_t kOegPackFormatMajorV4 = 6u;
inline constexpr std::uint32_t kOegPackFormatMinorV4 = 0u;
inline constexpr std::uint32_t kOegPackEndianMarker = 0x01020304u;
inline constexpr std::uint32_t kOegPackHeaderBytesV4 = 288u;

enum GeometryPageCodecV4 : std::uint32_t {
    kPageCodecRaw256K = 0u,
    kPageCodecZstdFrame = 1u,
    kPageCodecMeshoptReserved = 2u,
    kPageCodecGpuExperimentalReserved = 3u,
};

struct OegPackHeaderV4 {
    std::uint8_t magic[8];
    std::uint32_t formatMajor;
    std::uint32_t formatMinor;
    std::uint32_t endianMarker;
    std::uint32_t headerBytes;
    std::uint32_t pageShift;
    std::uint32_t pageBytes;
    std::uint32_t flags;
    std::uint32_t defaultCodec;
    std::uint32_t assetCount;
    std::uint32_t rootNodeIndexCount;
    std::uint32_t hierarchyNodeCount;
    std::uint32_t groupCount;
    std::uint32_t pageCount;
    std::uint32_t vertexFormatCount;
    std::uint32_t bootstrapPageCount;
    std::uint32_t reserved0;
    std::uint64_t assetDirectoryOffset;
    std::uint64_t rootNodeIndexOffset;
    std::uint64_t hierarchyOffset;
    std::uint64_t groupDirectoryOffset;
    std::uint64_t pageDirectoryOffset;
    std::uint64_t vertexFormatOffset;
    std::uint64_t bootstrapPageOffset;
    std::uint64_t pageBlobOffset;
    std::uint64_t fileBytes;
    std::uint8_t recipeHash[32];
    std::uint8_t packContentHash[32];
    std::uint64_t querySectionOffset;
    std::uint64_t querySectionBytes;
    std::uint8_t productId[32];
    std::uint64_t controlSectionOffset;
    std::uint64_t controlSectionBytes;
    /** Mesh SDF section in metadata (MeshSdfFormat.h); both 0 = no SDF section. */
    std::uint64_t sdfSectionOffset;
    std::uint64_t sdfSectionBytes;
};

struct GeometryAssetRecordV4 {
    std::uint8_t assetId[32];
    float boundsSphere[4];
    float boundsMin[3];
    float boundsMax[3];
    std::uint32_t rootNodeBegin;
    std::uint32_t rootNodeCount;
    std::uint32_t hierarchyBegin;
    std::uint32_t hierarchyCount;
    std::uint32_t groupBegin;
    std::uint32_t groupCount;
    std::uint32_t bootstrapPageBegin;
    std::uint32_t bootstrapPageCount;
    std::uint32_t sourceTriangleCount;
    std::uint32_t leafMeshletCount;
    std::uint32_t totalMeshletCount;
    std::uint32_t flags;
    std::uint32_t reserved[2];
};

struct GeometryPageDirectoryV4 {
    std::uint64_t compressedFileOffset;
    std::uint32_t compressedBytes;
    std::uint32_t decodedBytes;
    std::uint32_t firstGroup;
    std::uint32_t groupCount;
    std::uint32_t codec;
    std::uint32_t flags;
    std::uint8_t decodedContentHash128[16];
    std::uint32_t compressedChecksum;
    std::uint32_t reserved0;
    std::uint64_t reserved1;
};

static_assert(sizeof(OegPackHeaderV4) == kOegPackHeaderBytesV4);
static_assert(offsetof(OegPackHeaderV4, assetDirectoryOffset) == 72u);
static_assert(offsetof(OegPackHeaderV4, recipeHash) == 144u);
static_assert(offsetof(OegPackHeaderV4, sdfSectionOffset) == 272u);
static_assert(offsetof(OegPackHeaderV4, sdfSectionBytes) == 280u);
static_assert(sizeof(GeometryAssetRecordV4) == 128u);
static_assert(sizeof(GeometryPageDirectoryV4) == 64u);
static_assert(offsetof(GeometryPageDirectoryV4, decodedContentHash128) == 32u);

// ---------------------------------------------------------------------------
// OEGPACK 7 (geometry ABI V5). The first 288 bytes keep the V4 header semantics;
// vegetation, impostor atlas and ground layer ranges are appended (§3.1). Bytes 272 / 280
// are the mesh SDF section in both headers (GI P2 review 2026-11-24).
// ---------------------------------------------------------------------------

inline constexpr std::uint32_t kOegPackFormatMajorV5 = 7u;
inline constexpr std::uint32_t kOegPackFormatMinorV5 = 0u;
inline constexpr std::uint32_t kOegPackHeaderBytesV5 = 352u;

struct OegPackHeaderV5 {
    std::uint8_t magic[8];
    std::uint32_t formatMajor;
    std::uint32_t formatMinor;
    std::uint32_t endianMarker;
    std::uint32_t headerBytes;
    std::uint32_t pageShift;
    std::uint32_t pageBytes;
    std::uint32_t flags;
    std::uint32_t defaultCodec;
    std::uint32_t assetCount;
    std::uint32_t rootNodeIndexCount;
    std::uint32_t hierarchyNodeCount;
    std::uint32_t groupCount;
    std::uint32_t pageCount;
    std::uint32_t vertexFormatCount;
    std::uint32_t bootstrapPageCount;
    std::uint32_t reserved0;
    std::uint64_t assetDirectoryOffset;
    std::uint64_t rootNodeIndexOffset;
    std::uint64_t hierarchyOffset;
    std::uint64_t groupDirectoryOffset;
    std::uint64_t pageDirectoryOffset;
    std::uint64_t vertexFormatOffset;
    std::uint64_t bootstrapPageOffset;
    std::uint64_t pageBlobOffset;
    std::uint64_t fileBytes;
    std::uint8_t recipeHash[32];
    std::uint8_t packContentHash[32];
    std::uint64_t querySectionOffset;
    std::uint64_t querySectionBytes;
    std::uint8_t productId[32];
    std::uint64_t controlSectionOffset;
    std::uint64_t controlSectionBytes;
    std::uint64_t sdfSectionOffset;
    std::uint64_t sdfSectionBytes;   // 0 = no mesh SDF section
    std::uint64_t vegetationSectionOffset;
    std::uint64_t vegetationSectionBytes; // 0 = no vegetation section
    std::uint64_t atlasBlobOffset;
    std::uint64_t atlasBlobBytes;
    std::uint64_t groundBlobOffset;
    std::uint64_t groundBlobBytes;
    std::uint8_t bakeEnvironmentHash128[16]; // stage B environment; all zero without bakes
};

using GeometryAssetRecordV5 = GeometryAssetRecordV4;
using GeometryPageDirectoryV5 = GeometryPageDirectoryV4;

static_assert(sizeof(OegPackHeaderV5) == kOegPackHeaderBytesV5);
static_assert(offsetof(OegPackHeaderV5, assetDirectoryOffset) == 72u);
static_assert(offsetof(OegPackHeaderV5, recipeHash) == 144u);
static_assert(offsetof(OegPackHeaderV5, controlSectionOffset) == 256u);
static_assert(offsetof(OegPackHeaderV5, sdfSectionOffset) == 272u);
static_assert(offsetof(OegPackHeaderV5, vegetationSectionOffset) == 288u);
static_assert(offsetof(OegPackHeaderV5, atlasBlobOffset) == 304u);
static_assert(offsetof(OegPackHeaderV5, groundBlobOffset) == 320u);
static_assert(offsetof(OegPackHeaderV5, bakeEnvironmentHash128) == 336u);

}  // namespace eengine::asset
