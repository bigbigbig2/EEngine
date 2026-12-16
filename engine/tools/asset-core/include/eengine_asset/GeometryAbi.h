#pragma once

#include "GeometryLayoutV4.generated.h"
#include "GeometryLayoutV5.generated.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <stdexcept>

namespace eengine::asset {

inline constexpr std::uint32_t kInvalidId = 0xffffffffu;
inline constexpr std::uint32_t kGeometryPageShiftV4 = 18u;
inline constexpr std::uint32_t kGeometryPageBytesV4 = 1u << kGeometryPageShiftV4;
inline constexpr std::uint32_t kGeometryBankBytesV4 = 128u * 1024u * 1024u;
inline constexpr std::uint32_t kGeometrySlotsPerBankV4 =
    kGeometryBankBytesV4 / kGeometryPageBytesV4;

enum GeometryAttributeMaskV4 : std::uint16_t {
    kAttributePosition = 1u << 0u,
    kAttributeNormal = 1u << 1u,
    kAttributeTangent = 1u << 2u,
    kAttributeUv0 = 1u << 3u,
    kAttributeUv1 = 1u << 4u,
    kAttributeColor = 1u << 5u,
};

enum GeometryGroupFlagsV4 : std::uint32_t {
    kGroupBootstrap = 1u << 0u,
    kGroupOpaque = 1u << 1u,
    kGroupMask = 1u << 2u,
    kGroupBlend = 1u << 3u,
    kGroupTwoSided = 1u << 4u,
    kGroupSimplificationFallback = 1u << 5u,
};

enum GeometryMeshletFlagsV4 : std::uint32_t {
    kMeshletOpaque = 1u << 0u,
    kMeshletMask = 1u << 1u,
    kMeshletBlend = 1u << 2u,
    kMeshletTwoSided = 1u << 3u,
    kMeshletCastsShadow = 1u << 4u,
};

struct GeometryHierarchyNodeV4 {
    float boundsSphere[4];
    float bboxMin[3];
    float bboxMax[3];
    float maxParentError;
    std::uint32_t packedNodeData;
};

struct GeometryGroupDirectoryV4 {
    std::uint32_t pageId;
    std::uint32_t offsetInDecodedPage;
    std::uint32_t payloadBytes;
    std::uint32_t flags;
};

struct VertexFormatRecordV4 {
    std::uint16_t streamBytesPerVertex; // Sum of stream widths, not an interleaved stride.
    std::uint16_t attributeMask;
    std::uint8_t positionOffset;
    std::uint8_t normalOffset;
    std::uint8_t tangentOffset;
    std::uint8_t uv0Offset;
    std::uint8_t uv1Offset;
    std::uint8_t colorOffset;
    std::uint8_t positionEncoding; // 2 = component SoA Float32 x/y/z
    std::uint8_t tangentSignEncoding; // 0 absent, 1 exact +/-1 bits, 2 retained SNORM16
    std::uint8_t reserved[4];
};

inline constexpr VertexFormatRecordV4 GeometryVertexFormatV4(
    std::uint16_t mask, std::uint8_t signEncoding) {
    VertexFormatRecordV4 format{};
    format.attributeMask = mask;
    format.normalOffset = layout_v4::vertex_normalOffset;
    std::uint8_t cursor = layout_v4::vertex_optionalStreamBegin;
    const auto take = [&](std::uint16_t flag) constexpr -> std::uint8_t {
        if (!(mask & flag)) return 255u;
        const auto offset = cursor;
        cursor += layout_v4::vertex_optionalStreamWidth;
        return offset;
    };
    format.tangentOffset = take(kAttributeTangent);
    format.uv0Offset = take(kAttributeUv0);
    format.uv1Offset = take(kAttributeUv1);
    format.colorOffset = take(kAttributeColor);
    format.positionEncoding = layout_v4::vertex_positionEncoding;
    format.tangentSignEncoding = signEncoding;
    format.streamBytesPerVertex = cursor + (signEncoding == 2u ? 2u : 0u);
    return format;
}

inline constexpr bool IsGeometryVertexFormatV4(const VertexFormatRecordV4& format) {
    if ((format.attributeMask & 3u) != 3u || (format.attributeMask & ~63u) != 0u ||
        ((format.attributeMask & kAttributeTangent) ?
            format.tangentSignEncoding != 1u && format.tangentSignEncoding != 2u :
            format.tangentSignEncoding != 0u)) return false;
    const auto expected = GeometryVertexFormatV4(format.attributeMask, format.tangentSignEncoding);
    return format.streamBytesPerVertex == expected.streamBytesPerVertex &&
        format.positionOffset == expected.positionOffset && format.normalOffset == expected.normalOffset &&
        format.tangentOffset == expected.tangentOffset && format.uv0Offset == expected.uv0Offset &&
        format.uv1Offset == expected.uv1Offset && format.colorOffset == expected.colorOffset &&
        format.positionEncoding == expected.positionEncoding &&
        format.reserved[0] == 0u && format.reserved[1] == 0u &&
        format.reserved[2] == 0u && format.reserved[3] == 0u;
}

inline constexpr std::uint32_t GeometryVertexPayloadBytes(
    std::uint32_t count, const VertexFormatRecordV4& format) {
    const auto bytes = count * format.streamBytesPerVertex +
        (format.tangentSignEncoding == 1u ? (count + 7u) / 8u : 0u);
    return (bytes + 3u) & ~3u;
}

struct GroupHeaderV4 {
    float boundsSphere[4];
    float bboxMin[3];
    float bboxMax[3];
    float parentError;
    std::uint16_t meshletCount;
    std::uint8_t lodLevel;
    std::uint8_t vertexFormatId;
    std::uint32_t meshletHeaderOffset;
    std::uint32_t triangleDataOffset;
    std::uint32_t vertexDataOffset;
    std::uint32_t payloadBytes;
};

struct MeshletHeaderV4 {
    std::uint8_t vertexCount;
    std::uint8_t triangleCount;
    std::uint16_t flags;
    std::uint32_t vertexByteOffset;
    std::uint32_t triangleByteOffset;
    std::uint32_t refineGroupId;
    std::uint32_t materialId;
    float bboxMin[3];
    float bboxMax[3];
};

constexpr std::uint32_t PackInternalNodeV4(
    std::uint32_t childStartIndex, std::uint32_t childCount) {
    return ((childStartIndex & 0x07ffffffu) << 1u) |
           ((childCount & 0x0fu) << 28u);
}

constexpr std::uint32_t PackGroupLeafV4(
    std::uint32_t groupIndex, std::uint32_t meshletCount) {
    return 1u | ((groupIndex & 0x00ffffffu) << 1u) |
           (((meshletCount - 1u) & 0x7fu) << 25u);
}

constexpr bool IsGroupLeafV4(std::uint32_t packed) {
    return (packed & 1u) != 0u;
}
static_assert(sizeof(GeometryHierarchyNodeV4) == 48u);
static_assert(offsetof(GeometryHierarchyNodeV4, maxParentError) == 40u);
static_assert(offsetof(GeometryHierarchyNodeV4, packedNodeData) == 44u);
static_assert(sizeof(GeometryGroupDirectoryV4) == 16u);
static_assert(sizeof(VertexFormatRecordV4) == 16u);
static_assert(sizeof(GroupHeaderV4) == 64u);
static_assert(offsetof(GroupHeaderV4, meshletHeaderOffset) == 48u);
static_assert(sizeof(MeshletHeaderV4) == layout_v4::meshletHeaderBytes);
static_assert(offsetof(MeshletHeaderV4, bboxMin) == 20u);
static_assert(kGeometrySlotsPerBankV4 == 512u);
static_assert(offsetof(MeshletHeaderV4, vertexCount) == layout_v4::meshlet_vertexCount);
static_assert(offsetof(MeshletHeaderV4, triangleCount) == layout_v4::meshlet_triangleCount);
static_assert(offsetof(MeshletHeaderV4, flags) == layout_v4::meshlet_flags);
static_assert(offsetof(MeshletHeaderV4, vertexByteOffset) == layout_v4::meshlet_vertexByteOffset);
static_assert(offsetof(MeshletHeaderV4, triangleByteOffset) == layout_v4::meshlet_triangleByteOffset);
static_assert(offsetof(MeshletHeaderV4, refineGroupId) == layout_v4::meshlet_refineGroupId);
static_assert(offsetof(MeshletHeaderV4, materialId) == layout_v4::meshlet_materialId);
static_assert(offsetof(MeshletHeaderV4, bboxMin) == layout_v4::meshlet_bboxMin);
static_assert(offsetof(MeshletHeaderV4, bboxMax) == layout_v4::meshlet_bboxMax);

// ---------------------------------------------------------------------------
// Geometry ABI V5 (OEGPACK 7). See docs/design/eengine-vegetation-2026-11.md
// Records whose layout is unchanged keep the V4 struct until M2-1 renames them.
// ---------------------------------------------------------------------------

using GeometryHierarchyNodeV5 = GeometryHierarchyNodeV4;
using GeometryGroupDirectoryV5 = GeometryGroupDirectoryV4;
using GroupHeaderV5 = GroupHeaderV4;

enum GeometryGroupFlagsV5 : std::uint32_t {
    kGroupV5Bootstrap = layout_v5::groupFlags_bootstrap,
    kGroupV5Opaque = layout_v5::groupFlags_opaque,
    kGroupV5Mask = layout_v5::groupFlags_mask,
    kGroupV5Blend = layout_v5::groupFlags_blend,
    kGroupV5TwoSided = layout_v5::groupFlags_twoSided,
    kGroupV5SimplificationFallback = layout_v5::groupFlags_simplificationFallback,
    kGroupV5ReservedMustBeZero = layout_v5::groupFlags_reservedMustBeZero,  // decision (27): former voxel bit
    kGroupV5PartProxy = layout_v5::groupFlags_partProxy,
};
inline constexpr std::uint32_t kGroupV5CookMask = 0xbfu;

enum GeometryAssetFlagsV5 : std::uint32_t {
    kAssetV5Part = layout_v5::assetFlags_part,
    kAssetV5AssemblyDomain = layout_v5::assetFlags_assemblyDomain,
    kAssetV5ScatterPatch = layout_v5::assetFlags_scatterPatch,
    kAssetV5ReservedMustBeZero = layout_v5::assetFlags_reservedMustBeZero,  // decision (27): former voxel bit
    kAssetV5Quantized = layout_v5::assetFlags_quantized,
};
inline constexpr std::uint32_t kAssetV5KnownMask = 0x17u;

/** Vertex group header marker for voxel groups (§3.6). */
inline constexpr std::uint8_t kVoxelVertexFormatIdV5 = 0xffu;
/** Cook limit on the part-instance ordinal carried by a PART_REF node (§3.3). */
inline constexpr std::uint32_t kMaxPartInstancesPerDomainV5 = 65536u;
/** Accepted range of positionStepLog2 (q = 2^n metres): 2^-24 m .. 2^8 m. */
inline constexpr int kMinPositionStepLog2V5 = -24;
inline constexpr int kMaxPositionStepLog2V5 = 8;
/** |origin + u| must stay below 2^24 so the int -> float conversion is exact. */
inline constexpr std::int64_t kMaxQuantizedMagnitudeV5 = std::int64_t{1} << 24;

constexpr std::uint32_t PackPartRefV5(std::uint32_t partInstance) {
    return (partInstance & 0x07ffffffu) << 1u;
}
constexpr bool IsPartRefV5(std::uint32_t packed) {
    return (packed & 1u) == 0u && (packed >> 28u) == 0u;
}
constexpr std::uint32_t PartRefInstanceV5(std::uint32_t packed) {
    return (packed >> 1u) & 0x07ffffffu;
}

struct VertexFormatRecordV5 {
    std::uint16_t streamBytesPerVertex; // Sum of stream widths, not an interleaved stride.
    std::uint16_t attributeMask;
    std::uint8_t positionOffset;        // xy stream (u16 x | u16 y << 16)
    std::uint8_t normalOffset;
    std::uint8_t tangentOffset;
    std::uint8_t uv0Offset;
    std::uint8_t uv1Offset;
    std::uint8_t colorOffset;
    std::uint8_t positionEncoding;      // 3 = quantized (xy u16x2 first, z u16 after all 4-byte streams)
    std::uint8_t tangentSignEncoding;   // 0 absent, 1 exact +/-1 bits, 2 retained SNORM16
    std::int8_t positionStepLog2;       // q = 2^positionStepLog2 metres
    std::uint8_t reserved[3];
};

/** Per-vertex offset of the z stream: after every 4-byte stream (§3.5). */
inline constexpr std::uint8_t GeometryPositionZOffsetV5(std::uint16_t mask) {
    std::uint8_t cursor = layout_v5::vertex_optionalStreamBegin;
    for (const std::uint16_t flag : {kAttributeTangent, kAttributeUv0, kAttributeUv1, kAttributeColor})
        if (mask & flag) cursor += layout_v5::vertex_optionalStreamWidth;
    return cursor;
}

inline constexpr VertexFormatRecordV5 GeometryVertexFormatV5(
    std::uint16_t mask, std::uint8_t signEncoding, std::int8_t stepLog2) {
    VertexFormatRecordV5 format{};
    format.attributeMask = mask;
    format.positionOffset = layout_v5::vertex_positionXyOffset;
    format.normalOffset = layout_v5::vertex_normalOffset;
    std::uint8_t cursor = layout_v5::vertex_optionalStreamBegin;
    const auto take = [&](std::uint16_t flag) constexpr -> std::uint8_t {
        if (!(mask & flag)) return 255u;
        const auto offset = cursor;
        cursor += layout_v5::vertex_optionalStreamWidth;
        return offset;
    };
    format.tangentOffset = take(kAttributeTangent);
    format.uv0Offset = take(kAttributeUv0);
    format.uv1Offset = take(kAttributeUv1);
    format.colorOffset = take(kAttributeColor);
    format.positionEncoding = layout_v5::vertex_positionEncoding;
    format.tangentSignEncoding = signEncoding;
    format.positionStepLog2 = stepLog2;
    // z (2 B) follows the 4-byte streams; a retained SNORM16 sign stream follows z.
    format.streamBytesPerVertex = static_cast<std::uint16_t>(
        cursor + layout_v5::vertex_positionZWidth + (signEncoding == 2u ? 2u : 0u));
    return format;
}

inline constexpr bool IsGeometryVertexFormatV5(const VertexFormatRecordV5& format) {
    if ((format.attributeMask & layout_v5::vertex_requiredMask) != layout_v5::vertex_requiredMask ||
        (format.attributeMask & ~layout_v5::vertex_knownMask) != 0u ||
        ((format.attributeMask & kAttributeTangent) ?
            format.tangentSignEncoding != 1u && format.tangentSignEncoding != 2u :
            format.tangentSignEncoding != 0u)) return false;
    if (format.positionStepLog2 < kMinPositionStepLog2V5 ||
        format.positionStepLog2 > kMaxPositionStepLog2V5) return false;
    const auto expected = GeometryVertexFormatV5(
        format.attributeMask, format.tangentSignEncoding, format.positionStepLog2);
    return format.streamBytesPerVertex == expected.streamBytesPerVertex &&
        format.positionOffset == expected.positionOffset && format.normalOffset == expected.normalOffset &&
        format.tangentOffset == expected.tangentOffset && format.uv0Offset == expected.uv0Offset &&
        format.uv1Offset == expected.uv1Offset && format.colorOffset == expected.colorOffset &&
        format.positionEncoding == expected.positionEncoding &&
        format.reserved[0] == 0u && format.reserved[1] == 0u && format.reserved[2] == 0u;
}

inline constexpr std::uint32_t GeometryVertexPayloadBytesV5(
    std::uint32_t count, const VertexFormatRecordV5& format) {
    const auto bytes = count * format.streamBytesPerVertex +
        (format.tangentSignEncoding == 1u ? (count + 7u) / 8u : 0u);
    return (bytes + 3u) & ~3u;
}

/**
 * Meshlets whose vertex offsets do not fit 16 bits per axis (a single coarse triangle can
 * span more than 65,535 steps) set kMeshletV5WidePosition and append a high-word stream:
 * u16 hx, hy, hz per vertex after every other stream (decision log M1-5). The offset is then
 * low | high << 16; the decoded value is unchanged, so neighbours never crack.
 */
inline constexpr std::uint16_t kMeshletV5WidePosition = layout_v5::meshletFlags_widePosition;
inline constexpr std::uint16_t kMeshletV5Provoking8Bit = layout_v5::meshletFlags_provoking8Bit;
inline constexpr std::uint32_t kMeshletV5KnownFlags = 0x7fu;

/** Byte offset of the wide high-word stream inside a meshlet's vertex payload. */
inline constexpr std::uint32_t GeometryPositionHighOffsetV5(std::uint32_t count, const VertexFormatRecordV5& format) {
    return count * format.streamBytesPerVertex + (format.tangentSignEncoding == 1u ? (count + 7u) / 8u : 0u);
}

inline constexpr std::uint32_t GeometryMeshletVertexBytesV5(
    std::uint32_t count, const VertexFormatRecordV5& format, bool wide) {
    const auto bytes = GeometryPositionHighOffsetV5(count, format) + (wide ? count * layout_v5::vertex_positionHighWidth : 0u);
    return (bytes + 3u) & ~3u;
}

/** Integer lattice coordinate of p for step 2^stepLog2 (round half to even, exact). */
inline std::int64_t QuantizeAxisV5(float p, int stepLog2) {
    return std::int64_t(std::nearbyint(std::ldexp(double(p), -stepLog2)));
}

inline float DequantizeAxisV5(std::int64_t ip, int stepLog2) {
    return float(std::ldexp(double(ip), stepLog2));
}

/** Worst-case 3D distance between a position and its quantized value: √3/2 · q. */
inline double QuantizationErrorV5(int stepLog2) {
    return 0.8660254037844387 * std::ldexp(1.0, stepLog2);
}

/**
 * Step for a quantization domain: the largest q = 2^k with √3/2·q ≤ toleranceMetres, raised
 * until every coordinate magnitude stays below 2^24·q (exact integer -> float). Throws when
 * no k in [kMinPositionStepLog2V5, kMaxPositionStepLog2V5] satisfies both.
 */
inline int ChoosePositionStepLog2V5(double toleranceMetres, double maxAbsCoordinate) {
    if (!(toleranceMetres > 0.0) || !std::isfinite(toleranceMetres) || !(maxAbsCoordinate >= 0.0) || !std::isfinite(maxAbsCoordinate))
        throw std::runtime_error("Position quantization tolerance or bounds are invalid");
    int k = int(std::floor(std::log2(toleranceMetres / 0.8660254037844387)));
    while (QuantizationErrorV5(k) > toleranceMetres) --k;
    while (QuantizationErrorV5(k + 1) <= toleranceMetres) ++k;
    // 2^24 - 1 lattice steps, with one step of margin for rounding.
    while (std::ldexp(maxAbsCoordinate, -k) >= double((std::int64_t{1} << 24) - 2)) ++k;
    k = std::max(k, kMinPositionStepLog2V5);
    if (k > kMaxPositionStepLog2V5) throw std::runtime_error("Position quantization domain is too large for a 2^24 lattice");
    return k;
}

struct MeshletHeaderV5 {
    std::uint8_t vertexCount;
    std::uint8_t triangleCount;
    std::uint16_t flags;
    std::uint32_t vertexByteOffset;
    std::uint32_t triangleByteOffset;
    std::uint32_t refineGroupId;
    std::uint32_t materialId;
    float bboxMin[3];
    float bboxMax[3];
    std::int32_t positionOrigin[3]; // cluster integer origin, units of q
};

/** Exact decode shared with WGSL: integer add, then multiply by a power of two. */
inline float DecodeQuantizedAxisV5(std::int32_t origin, std::uint16_t value, int stepLog2) {
    const std::int32_t ip = origin + static_cast<std::int32_t>(value);
    float q = 1.0f;
    for (int i = 0; i < stepLog2; ++i) q *= 2.0f;
    for (int i = 0; i > stepLog2; --i) q *= 0.5f;
    return static_cast<float>(ip) * q;
}

struct VoxelClusterHeaderV5 {
    float origin[3];
    float voxelSize;
    std::uint32_t firstBrick;
    std::uint16_t brickCount;     // 1..128
    std::uint16_t flags;          // bit0 casts shadow
    std::uint32_t firstAttribute;
    std::uint32_t refineGroupId;
};

struct VoxelBrickV5 {
    std::uint32_t occupancy[2];   // 4x4x4 bits, bit = x + 4y + 16z
    std::uint32_t brickCoord;     // 10:10:10, units of 4 voxels
    std::uint32_t attributeOffset;
};

/** 8-byte voxel attribute (§3.6). */
struct VoxelAttributeV5 {
    std::uint16_t sqrtAlbedoRgb565;
    std::int8_t normalOct[2];
    std::uint8_t normalCoherence;
    std::uint8_t coverage;
    std::uint8_t transmission;
    std::uint8_t ao;
};

constexpr std::uint32_t PackBrickCoordV5(std::uint32_t x, std::uint32_t y, std::uint32_t z) {
    return (x & 0x3ffu) | ((y & 0x3ffu) << 10u) | ((z & 0x3ffu) << 20u);
}

static_assert(sizeof(VertexFormatRecordV5) == 16u);
static_assert(offsetof(VertexFormatRecordV5, positionStepLog2) == layout_v5::vertex_positionStepLog2RecordByte);
static_assert(sizeof(MeshletHeaderV5) == layout_v5::meshletHeaderBytes);
static_assert(offsetof(MeshletHeaderV5, vertexCount) == layout_v5::meshlet_vertexCount);
static_assert(offsetof(MeshletHeaderV5, triangleCount) == layout_v5::meshlet_triangleCount);
static_assert(offsetof(MeshletHeaderV5, flags) == layout_v5::meshlet_flags);
static_assert(offsetof(MeshletHeaderV5, vertexByteOffset) == layout_v5::meshlet_vertexByteOffset);
static_assert(offsetof(MeshletHeaderV5, triangleByteOffset) == layout_v5::meshlet_triangleByteOffset);
static_assert(offsetof(MeshletHeaderV5, refineGroupId) == layout_v5::meshlet_refineGroupId);
static_assert(offsetof(MeshletHeaderV5, materialId) == layout_v5::meshlet_materialId);
static_assert(offsetof(MeshletHeaderV5, bboxMin) == layout_v5::meshlet_bboxMin);
static_assert(offsetof(MeshletHeaderV5, bboxMax) == layout_v5::meshlet_bboxMax);
static_assert(offsetof(MeshletHeaderV5, positionOrigin) == layout_v5::meshlet_positionOrigin);
static_assert(sizeof(VoxelClusterHeaderV5) == 32u);
static_assert(offsetof(VoxelClusterHeaderV5, firstBrick) == 16u);
static_assert(offsetof(VoxelClusterHeaderV5, refineGroupId) == 28u);
static_assert(sizeof(VoxelBrickV5) == 16u);
static_assert(sizeof(VoxelAttributeV5) == 8u);
static_assert(IsPartRefV5(PackPartRefV5(65535u)) && PartRefInstanceV5(PackPartRefV5(65535u)) == 65535u);
static_assert(!IsPartRefV5(PackInternalNodeV4(5u, 2u)) && !IsPartRefV5(PackGroupLeafV4(5u, 2u)));
static_assert(GeometryVertexFormatV5(3u, 0u, -12).streamBytesPerVertex == 10u);
static_assert(GeometryPositionZOffsetV5(63u) == 24u);

}  // namespace eengine::asset
