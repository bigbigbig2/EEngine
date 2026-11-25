#include "eengine_asset/CookedGeometryDomain.h"
#include "eengine_asset/NativePath.h"
#include "eengine_asset/OegPackCodec.h"

#include <cstring>
#include <cmath>
#include <filesystem>
#include <fstream>
#include <limits>
#include <stdexcept>

namespace eengine::asset {
namespace {
void ValidateCapacity(std::uint64_t capacityBytes) {
    if (capacityBytes == 0u || capacityBytes > std::uint64_t(std::numeric_limits<std::streamsize>::max()) ||
        capacityBytes > SIZE_MAX) throw std::runtime_error("Cooked domain capacity is outside host stream limits");
}

std::uint32_t CheckedCount(std::size_t count) {
    if (count >= kInvalidId) throw std::runtime_error("Cooked domain count exceeds u32");
    return std::uint32_t(count);
}

std::uint64_t SerializedBytes(const CookedAssetV4& asset, std::uint64_t capacityBytes) {
    std::uint64_t bytes = 0u;
    const auto add = [&](std::uint64_t count, std::uint64_t stride) {
        if (count > (capacityBytes - bytes) / stride) throw std::runtime_error("Cooked domain exceeds capacity");
        bytes += count * stride;
    };
    // Fixed header followed by counted arrays; no padding or format change.
    add(128u, 1u);
    add(CheckedCount(asset.rootNodeIndices.size()), 4u);
    add(4u, 1u); add(CheckedCount(asset.hierarchy.size()), 48u);
    add(4u, 1u); add(CheckedCount(asset.vertexFormats.size()), 16u);
    add(4u, 1u); add(CheckedCount(asset.groups.size()), 24u);
    for (const auto& group : asset.groups) {
        add(CheckedCount(group.bytes.size()), 1u);
        add(CheckedCount(group.stablePrimitiveIds.size()), 4u);
        add(CheckedCount(group.sourceVertexIds.size()), 4u);
    }
    return bytes;
}

struct DomainWriter {
    std::ofstream output;
    std::uint64_t written = 0u;
    const std::uint64_t capacity;
    DomainWriter(const std::string& path, std::uint64_t capacityBytes)
        : output(NativePath(path), std::ios::binary | std::ios::trunc), capacity(capacityBytes) {}
    void Bytes(const void* bytes, std::size_t count) {
        if (count > capacity - written) throw std::runtime_error("Cooked domain exceeds capacity");
        output.write(static_cast<const char*>(bytes), count);
        if (!output) throw std::runtime_error("Cannot write cooked domain");
        written += count;
    }
    void Word(std::uint32_t value) {
        std::uint8_t bytes[4]; EncodeRecordV4(bytes, value); Bytes(bytes, 4u);
    }
    void Real(float value) {
        std::uint32_t bits; std::memcpy(&bits, &value, 4u); Word(bits);
    }
    void Words(const std::vector<std::uint32_t>& values) {
        Word(CheckedCount(values.size()));
        std::array<std::uint8_t, 65536> bytes;
        for (std::size_t begin = 0u; begin < values.size();) {
            const auto count = std::min(values.size() - begin, bytes.size() / 4u);
            for (std::size_t i = 0u; i < count; ++i) EncodeRecordV4(bytes.data() + i * 4u, values[begin + i]);
            Bytes(bytes.data(), count * 4u);
            begin += count;
        }
    }
};

struct DomainReader {
    std::ifstream input;
    std::uint64_t remaining;
    DomainReader(const std::string& path, std::uint64_t capacityBytes, std::uint64_t offset, std::uint64_t length)
        : input(NativePath(path), std::ios::binary), remaining(length) {
        const auto size = std::filesystem::file_size(NativePath(path));
        if (offset > size) throw std::runtime_error("Cooked domain offset exceeds source");
        if (length == UINT64_MAX) remaining = size - offset;
        if (remaining > size - offset || remaining > capacityBytes ||
            offset > std::uint64_t(std::numeric_limits<std::streamoff>::max()))
            throw std::runtime_error("Cooked domain extent exceeds capacity/source");
        input.seekg(std::streamoff(offset));
        if (!input) throw std::runtime_error("Cannot seek cooked domain extent");
    }
    void Bytes(void* bytes, std::size_t count) {
        if (count > remaining) throw std::runtime_error("Truncated cooked domain");
        input.read(static_cast<char*>(bytes), count);
        if (!input) throw std::runtime_error("Cannot read cooked domain");
        remaining -= count;
    }
    std::uint32_t Word() {
        std::uint8_t bytes[4]; Bytes(bytes, 4u); std::uint32_t value; DecodeRecordV4(bytes, &value); return value;
    }
    float Real() {
        const auto bits = Word(); float value; std::memcpy(&value, &bits, 4u); return value;
    }
    std::uint32_t Count(std::size_t stride) {
        const auto count = Word();
        if (count >= kInvalidId || std::uint64_t(count) * stride > remaining) throw std::runtime_error("Cooked domain count exceeds extent");
        return count;
    }
    std::vector<std::uint32_t> Words() {
        std::vector<std::uint32_t> values(Count(4u));
        for (auto& value : values) value = Word();
        return values;
    }
};
}

void WriteCookedGeometryDomain(const std::string& path, const CookedAssetV4& asset, std::uint64_t capacityBytes) {
    ValidateCapacity(capacityBytes);
    const auto expectedBytes = SerializedBytes(asset, capacityBytes);
    DomainWriter file(path, capacityBytes);
    file.Bytes("OELOD002", 8u);
    file.Bytes(asset.assetId.data(), 32u); file.Bytes(asset.recipeHash.data(), 32u);
    for (float value : asset.boundsSphere) file.Real(value);
    for (float value : asset.boundsMin) file.Real(value);
    for (float value : asset.boundsMax) file.Real(value);
    file.Word(asset.sourceTriangleCount); file.Word(asset.leafMeshletCount); file.Word(asset.totalMeshletCount);
    file.Words(asset.rootNodeIndices);
    file.Word(std::uint32_t(asset.hierarchy.size()));
    for (const auto& node : asset.hierarchy) {
        std::uint8_t bytes[48]; EncodeRecordV4(bytes, node); file.Bytes(bytes, sizeof(bytes));
    }
    file.Word(std::uint32_t(asset.vertexFormats.size()));
    for (const auto& format : asset.vertexFormats) {
        std::uint8_t bytes[16]; EncodeRecordV4(bytes, format); file.Bytes(bytes, sizeof(bytes));
    }
    file.Word(std::uint32_t(asset.groups.size()));
    for (const auto& group : asset.groups) {
        file.Word(group.flags); file.Word(group.lodLevel); file.Word(group.localStableId);
        file.Word(std::uint32_t(group.bytes.size())); file.Bytes(group.bytes.data(), group.bytes.size());
        file.Words(group.stablePrimitiveIds); file.Words(group.sourceVertexIds);
    }
    if (file.written != expectedBytes) throw std::runtime_error("Cooked domain serialization extent mismatch");
    file.output.flush();
    if (!file.output) throw std::runtime_error("Cannot finish cooked domain");
}

CookedAssetV4 ReadCookedGeometryDomain(const std::string& path, std::uint64_t capacityBytes, std::uint64_t offset, std::uint64_t length) {
    ValidateCapacity(capacityBytes);
    DomainReader file(path, capacityBytes, offset, length);
    char magic[8]; file.Bytes(magic, 8u);
    if (std::memcmp(magic, "OELOD002", 8u)) throw std::runtime_error("Invalid cooked domain version");
    CookedAssetV4 asset;
    file.Bytes(asset.assetId.data(), 32u); file.Bytes(asset.recipeHash.data(), 32u);
    for (float& value : asset.boundsSphere) value = file.Real();
    for (float& value : asset.boundsMin) value = file.Real();
    for (float& value : asset.boundsMax) value = file.Real();
    asset.sourceTriangleCount = file.Word(); asset.leafMeshletCount = file.Word(); asset.totalMeshletCount = file.Word();
    asset.rootNodeIndices = file.Words();
    asset.hierarchy.resize(file.Count(48u));
    for (auto& node : asset.hierarchy) {
        std::uint8_t bytes[48]; file.Bytes(bytes, sizeof(bytes)); DecodeRecordV4(bytes, &node);
    }
    const auto formats = file.Count(16u);
    if (formats > 255u) throw std::runtime_error("Cooked domain format capacity exceeded");
    asset.vertexFormats.resize(formats);
    for (auto& format : asset.vertexFormats) {
        std::uint8_t bytes[16]; file.Bytes(bytes, sizeof(bytes)); DecodeRecordV4(bytes, &format);
        if (!IsGeometryVertexFormatV4(format)) throw std::runtime_error("Cooked domain vertex format is invalid");
    }
    asset.groups.resize(file.Count(24u));
    for (auto& group : asset.groups) {
        group.flags = file.Word();
        const auto lod = file.Word();
        if (lod > 255u) throw std::runtime_error("Cooked domain LOD capacity exceeded");
        group.lodLevel = std::uint8_t(lod); group.localStableId = file.Word();
        group.bytes.resize(file.Count(1u)); file.Bytes(group.bytes.data(), group.bytes.size());
        group.stablePrimitiveIds = file.Words(); group.sourceVertexIds = file.Words();
    }
    if (file.remaining || asset.groups.empty() || asset.hierarchy.empty() || asset.rootNodeIndices.empty())
        throw std::runtime_error("Cooked domain is incomplete or has trailing bytes");
    if (!asset.sourceTriangleCount || !asset.leafMeshletCount || asset.leafMeshletCount > asset.totalMeshletCount ||
        asset.groups.size() >= (1u << 24u)) throw std::runtime_error("Cooked domain count is invalid");
    for (float value : asset.boundsSphere) if (!std::isfinite(value)) throw std::runtime_error("Nonfinite cooked domain bounds");
    if (asset.boundsSphere[3] < 0.0f) throw std::runtime_error("Invalid cooked domain sphere radius");
    for (unsigned axis = 0u; axis < 3u; ++axis) {
        if (!std::isfinite(asset.boundsMin[axis]) || !std::isfinite(asset.boundsMax[axis]) || asset.boundsMin[axis] > asset.boundsMax[axis])
            throw std::runtime_error("Invalid cooked domain bounds");
    }
    for (auto root : asset.rootNodeIndices) if (root >= asset.hierarchy.size()) throw std::runtime_error("Cooked domain root is out of bounds");
    for (const auto& node : asset.hierarchy) {
        const auto packed = node.packedNodeData;
        const auto begin = IsGroupLeafV4(packed) ? (packed >> 1u) & 0x00ffffffu : (packed >> 1u) & 0x07ffffffu;
        const auto count = IsGroupLeafV4(packed) ? 1u : packed >> 28u;
        const auto size = IsGroupLeafV4(packed) ? asset.groups.size() : asset.hierarchy.size();
        if (!count || begin >= size || count > size - begin) throw std::runtime_error("Cooked domain hierarchy edge is out of bounds");
    }
    std::uint64_t meshlets = 0u, leafMeshlets = 0u;
    for (std::size_t id = 0u; id < asset.groups.size(); ++id) {
        const auto& group = asset.groups[id];
        if (group.localStableId != id || group.bytes.size() < 64u || group.bytes.size() > kGeometryPageBytesV4)
            throw std::runtime_error("Cooked domain group extent is invalid");
        GroupHeaderV4 header{}; DecodeRecordV4(group.bytes.data(), &header);
        if (header.payloadBytes != group.bytes.size() || header.vertexFormatId >= asset.vertexFormats.size() ||
            header.lodLevel != group.lodLevel || !header.meshletCount || header.meshletCount > 128u ||
            header.meshletHeaderOffset < 64u || header.meshletHeaderOffset > group.bytes.size() ||
            std::uint64_t(header.meshletHeaderOffset) + header.meshletCount * layout_v4::meshletHeaderBytes > group.bytes.size())
            throw std::runtime_error("Cooked domain group metadata is invalid");
        std::uint64_t triangles = 0u, vertices = 0u;
        for (std::uint32_t local = 0u; local < header.meshletCount; ++local) {
            MeshletHeaderV4 meshlet{};
            DecodeRecordV4(group.bytes.data() + header.meshletHeaderOffset + local * layout_v4::meshletHeaderBytes, &meshlet);
            ++meshlets;
            if (meshlet.refineGroupId == kInvalidId) ++leafMeshlets;
            if (!meshlet.vertexCount || !meshlet.triangleCount || meshlet.vertexCount > 128u || meshlet.triangleCount > 128u ||
                (meshlet.refineGroupId != kInvalidId && meshlet.refineGroupId >= asset.groups.size()) ||
                std::uint64_t(meshlet.triangleByteOffset) + meshlet.triangleCount * 3u > group.bytes.size() ||
                std::uint64_t(meshlet.vertexByteOffset) + GeometryVertexPayloadBytes(meshlet.vertexCount, asset.vertexFormats[header.vertexFormatId]) > group.bytes.size())
                throw std::runtime_error("Cooked domain meshlet extent is invalid");
            for (std::uint32_t corner = 0u; corner < meshlet.triangleCount * 3u; ++corner)
                if (group.bytes[meshlet.triangleByteOffset + corner] >= meshlet.vertexCount)
                    throw std::runtime_error("Cooked domain local index is invalid");
            triangles += meshlet.triangleCount; vertices += meshlet.vertexCount;
        }
        if (triangles != group.stablePrimitiveIds.size() || vertices != group.sourceVertexIds.size())
            throw std::runtime_error("Cooked domain source correspondence is incomplete");
    }
    if (meshlets != asset.totalMeshletCount || leafMeshlets != asset.leafMeshletCount)
        throw std::runtime_error("Cooked domain meshlet counts disagree with payload");
    return asset;
}

namespace {
template <typename Asset>
std::uint64_t SerializedBytesV5(const Asset& asset, std::uint64_t capacityBytes) {
    std::uint64_t bytes = 0u;
    const auto add = [&](std::uint64_t count, std::uint64_t stride) {
        if (count > (capacityBytes - bytes) / stride) throw std::runtime_error("Cooked domain exceeds capacity");
        bytes += count * stride;
    };
    // OELOD002 header (128 B) plus step, wide count, error and asset flags (20 B).
    add(148u, 1u);
    add(CheckedCount(asset.rootNodeIndices.size()), 4u);
    add(4u, 1u); add(CheckedCount(asset.hierarchy.size()), 48u);
    add(4u, 1u); add(CheckedCount(asset.vertexFormats.size()), 16u);
    add(4u, 1u); add(CheckedCount(asset.groups.size()), 24u);
    for (const auto& group : asset.groups) {
        add(CheckedCount(group.bytes.size()), 1u);
        add(CheckedCount(group.stablePrimitiveIds.size()), 4u);
        add(CheckedCount(group.sourceVertexIds.size()), 4u);
    }
    return bytes;
}
}  // namespace

void WriteCookedGeometryDomainV5(const std::string& path, const CookedAssetV5& asset, std::uint64_t capacityBytes) {
    ValidateCapacity(capacityBytes);
    const auto expectedBytes = SerializedBytesV5(asset, capacityBytes);
    DomainWriter file(path, capacityBytes);
    file.Bytes("OELOD005", 8u);
    file.Bytes(asset.assetId.data(), 32u); file.Bytes(asset.recipeHash.data(), 32u);
    for (float value : asset.boundsSphere) file.Real(value);
    for (float value : asset.boundsMin) file.Real(value);
    for (float value : asset.boundsMax) file.Real(value);
    file.Word(asset.sourceTriangleCount); file.Word(asset.leafMeshletCount); file.Word(asset.totalMeshletCount);
    file.Word(std::uint32_t(asset.positionStepLog2)); file.Word(asset.wideMeshlets);
    std::uint64_t errorBits; std::memcpy(&errorBits, &asset.maxQuantizationError, 8u);
    file.Word(std::uint32_t(errorBits)); file.Word(std::uint32_t(errorBits >> 32u));
    file.Word(asset.assetFlags);
    file.Words(asset.rootNodeIndices);
    file.Word(std::uint32_t(asset.hierarchy.size()));
    for (const auto& node : asset.hierarchy) {
        std::uint8_t bytes[48]; EncodeRecordV4(bytes, node); file.Bytes(bytes, sizeof(bytes));
    }
    file.Word(std::uint32_t(asset.vertexFormats.size()));
    for (const auto& format : asset.vertexFormats) {
        std::uint8_t bytes[16]; EncodeRecordV5(bytes, format); file.Bytes(bytes, sizeof(bytes));
    }
    file.Word(std::uint32_t(asset.groups.size()));
    for (const auto& group : asset.groups) {
        file.Word(group.flags); file.Word(group.lodLevel); file.Word(group.localStableId);
        file.Word(std::uint32_t(group.bytes.size())); file.Bytes(group.bytes.data(), group.bytes.size());
        file.Words(group.stablePrimitiveIds); file.Words(group.sourceVertexIds);
    }
    if (file.written != expectedBytes) throw std::runtime_error("Cooked domain serialization extent mismatch");
    file.output.flush();
    if (!file.output) throw std::runtime_error("Cannot finish cooked domain");
}

CookedAssetV5 ReadCookedGeometryDomainV5(const std::string& path, std::uint64_t capacityBytes, std::uint64_t offset, std::uint64_t length) {
    ValidateCapacity(capacityBytes);
    DomainReader file(path, capacityBytes, offset, length);
    char magic[8]; file.Bytes(magic, 8u);
    if (std::memcmp(magic, "OELOD005", 8u)) throw std::runtime_error("Invalid V5 cooked domain version");
    CookedAssetV5 asset;
    file.Bytes(asset.assetId.data(), 32u); file.Bytes(asset.recipeHash.data(), 32u);
    for (float& value : asset.boundsSphere) value = file.Real();
    for (float& value : asset.boundsMin) value = file.Real();
    for (float& value : asset.boundsMax) value = file.Real();
    asset.sourceTriangleCount = file.Word(); asset.leafMeshletCount = file.Word(); asset.totalMeshletCount = file.Word();
    asset.positionStepLog2 = std::int32_t(file.Word()); asset.wideMeshlets = file.Word();
    const std::uint64_t low = file.Word(), high = file.Word(), errorBits = low | (high << 32u);
    std::memcpy(&asset.maxQuantizationError, &errorBits, 8u);
    asset.assetFlags = file.Word();
    if (asset.positionStepLog2 < kMinPositionStepLog2V5 || asset.positionStepLog2 > kMaxPositionStepLog2V5)
        throw std::runtime_error("V5 cooked domain position step is invalid");
    if (!std::isfinite(asset.maxQuantizationError) || asset.maxQuantizationError < 0.0 ||
        asset.maxQuantizationError > QuantizationErrorV5(asset.positionStepLog2))
        throw std::runtime_error("V5 cooked domain quantization error exceeds its step");
    if ((asset.assetFlags & ~kAssetV5KnownMask) != 0u || (asset.assetFlags & kAssetV5ReservedMustBeZero) != 0u)
        throw std::runtime_error("V5 cooked domain asset flags are invalid");
    asset.rootNodeIndices = file.Words();
    asset.hierarchy.resize(file.Count(48u));
    for (auto& node : asset.hierarchy) {
        std::uint8_t bytes[48]; file.Bytes(bytes, sizeof(bytes)); DecodeRecordV4(bytes, &node);
    }
    const auto formats = file.Count(16u);
    if (formats > 255u) throw std::runtime_error("Cooked domain format capacity exceeded");
    asset.vertexFormats.resize(formats);
    for (auto& format : asset.vertexFormats) {
        std::uint8_t bytes[16]; file.Bytes(bytes, sizeof(bytes)); DecodeRecordV5(bytes, &format);
        if (!IsGeometryVertexFormatV5(format) || format.positionStepLog2 != asset.positionStepLog2)
            throw std::runtime_error("V5 cooked domain vertex format is invalid");
    }
    asset.groups.resize(file.Count(24u));
    for (auto& group : asset.groups) {
        group.flags = file.Word();
        const auto lod = file.Word();
        if (lod > 255u) throw std::runtime_error("Cooked domain LOD capacity exceeded");
        group.lodLevel = std::uint8_t(lod); group.localStableId = file.Word();
        group.bytes.resize(file.Count(1u)); file.Bytes(group.bytes.data(), group.bytes.size());
        group.stablePrimitiveIds = file.Words(); group.sourceVertexIds = file.Words();
    }
    if (file.remaining || asset.groups.empty() || asset.hierarchy.empty() || asset.rootNodeIndices.empty())
        throw std::runtime_error("Cooked domain is incomplete or has trailing bytes");
    if (!asset.sourceTriangleCount || !asset.leafMeshletCount || asset.leafMeshletCount > asset.totalMeshletCount ||
        asset.groups.size() >= (1u << 24u)) throw std::runtime_error("Cooked domain count is invalid");
    for (float value : asset.boundsSphere) if (!std::isfinite(value)) throw std::runtime_error("Nonfinite cooked domain bounds");
    if (asset.boundsSphere[3] < 0.0f) throw std::runtime_error("Invalid cooked domain sphere radius");
    for (unsigned axis = 0u; axis < 3u; ++axis) {
        if (!std::isfinite(asset.boundsMin[axis]) || !std::isfinite(asset.boundsMax[axis]) || asset.boundsMin[axis] > asset.boundsMax[axis])
            throw std::runtime_error("Invalid cooked domain bounds");
    }
    for (auto root : asset.rootNodeIndices) if (root >= asset.hierarchy.size()) throw std::runtime_error("Cooked domain root is out of bounds");
    for (const auto& node : asset.hierarchy) {
        const auto packed = node.packedNodeData;
        const auto begin = IsGroupLeafV4(packed) ? (packed >> 1u) & 0x00ffffffu : (packed >> 1u) & 0x07ffffffu;
        const auto count = IsGroupLeafV4(packed) ? 1u : packed >> 28u;
        const auto size = IsGroupLeafV4(packed) ? asset.groups.size() : asset.hierarchy.size();
        if (!count || begin >= size || count > size - begin) throw std::runtime_error("Cooked domain hierarchy edge is out of bounds");
    }
    std::uint64_t meshlets = 0u, leafMeshlets = 0u, wide = 0u;
    for (std::size_t id = 0u; id < asset.groups.size(); ++id) {
        const auto& group = asset.groups[id];
        if (group.localStableId != id || group.bytes.size() < 64u || group.bytes.size() > kGeometryPageBytesV4)
            throw std::runtime_error("Cooked domain group extent is invalid");
        GroupHeaderV5 header{}; DecodeRecordV4(group.bytes.data(), &header);
        if (header.payloadBytes != group.bytes.size() || header.vertexFormatId >= asset.vertexFormats.size() ||
            header.lodLevel != group.lodLevel || !header.meshletCount || header.meshletCount > 128u ||
            header.meshletHeaderOffset < 64u || header.meshletHeaderOffset > group.bytes.size() ||
            std::uint64_t(header.meshletHeaderOffset) + header.meshletCount * sizeof(MeshletHeaderV5) > group.bytes.size())
            throw std::runtime_error("V5 cooked domain group metadata is invalid");
        const auto& format = asset.vertexFormats[header.vertexFormatId];
        std::uint64_t triangles = 0u, vertices = 0u;
        for (std::uint32_t local = 0u; local < header.meshletCount; ++local) {
            MeshletHeaderV5 meshlet{};
            DecodeRecordV5(group.bytes.data() + header.meshletHeaderOffset + local * sizeof(MeshletHeaderV5), &meshlet);
            ++meshlets;
            if (meshlet.refineGroupId == kInvalidId) ++leafMeshlets;
            const bool isWide = (meshlet.flags & kMeshletV5WidePosition) != 0u;
            if (isWide) ++wide;
            if (!meshlet.vertexCount || !meshlet.triangleCount || meshlet.vertexCount > 128u || meshlet.triangleCount > 128u ||
                (meshlet.flags & ~kMeshletV5KnownFlags) != 0u ||
                (meshlet.refineGroupId != kInvalidId && meshlet.refineGroupId >= asset.groups.size()) ||
                std::uint64_t(meshlet.triangleByteOffset) + meshlet.triangleCount * 3u > group.bytes.size() ||
                std::uint64_t(meshlet.vertexByteOffset) + GeometryMeshletVertexBytesV5(meshlet.vertexCount, format, isWide) > group.bytes.size())
                throw std::runtime_error("V5 cooked domain meshlet extent is invalid");
            for (unsigned axis = 0u; axis < 3u; ++axis)
                if (!std::isfinite(meshlet.bboxMin[axis]) || !std::isfinite(meshlet.bboxMax[axis]) ||
                    meshlet.bboxMin[axis] > meshlet.bboxMax[axis] ||
                    std::abs(std::int64_t(meshlet.positionOrigin[axis])) >= kMaxQuantizedMagnitudeV5)
                    throw std::runtime_error("V5 cooked domain meshlet bounds/origin are invalid");
            for (std::uint32_t corner = 0u; corner < meshlet.triangleCount * 3u; ++corner)
                if (group.bytes[meshlet.triangleByteOffset + corner] >= meshlet.vertexCount)
                    throw std::runtime_error("Cooked domain local index is invalid");
            triangles += meshlet.triangleCount; vertices += meshlet.vertexCount;
        }
        if (triangles != group.stablePrimitiveIds.size() || vertices != group.sourceVertexIds.size())
            throw std::runtime_error("Cooked domain source correspondence is incomplete");
    }
    if (meshlets != asset.totalMeshletCount || leafMeshlets != asset.leafMeshletCount || wide != asset.wideMeshlets)
        throw std::runtime_error("V5 cooked domain meshlet counts disagree with payload");
    return asset;
}

}  // namespace eengine::asset
