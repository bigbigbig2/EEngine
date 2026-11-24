// Geometry ABI V5 position decode and validation (vegetation M1-5).
#include "eengine_asset/PositionQuantization.h"
#include "eengine_asset/OegPackCodec.h"

#include <cfloat>
#include <cmath>
#include <cstring>
#include <map>
#include <sstream>
#include <stdexcept>

namespace eengine::asset {
namespace {

std::uint32_t ReadU16(const std::uint8_t* p) { return std::uint32_t(p[0]) | (std::uint32_t(p[1]) << 8u); }

std::array<std::uint32_t, 3> ReadOffsets(const std::uint8_t* groupBytes, const MeshletHeaderV5& meshlet,
                                         const VertexFormatRecordV5& format, std::uint32_t local) {
    const std::uint32_t count = meshlet.vertexCount;
    const std::uint8_t* base = groupBytes + meshlet.vertexByteOffset;
    const std::uint8_t* xy = base + format.positionOffset * count + local * 4u;
    const std::uint8_t* z = base + GeometryPositionZOffsetV5(format.attributeMask) * count + local * 2u;
    std::array<std::uint32_t, 3> offset{ReadU16(xy), ReadU16(xy + 2u), ReadU16(z)};
    if (meshlet.flags & kMeshletV5WidePosition) {
        const std::uint8_t* high = base + GeometryPositionHighOffsetV5(count, format) + local * 6u;
        for (unsigned axis = 0u; axis < 3u; ++axis) offset[axis] |= ReadU16(high + axis * 2u) << 16u;
    }
    return offset;
}

}  // namespace

std::array<float, 3> DecodeMeshletPositionV5(const std::uint8_t* groupBytes, const MeshletHeaderV5& meshlet,
                                             const VertexFormatRecordV5& format, std::uint32_t local) {
    const auto offset = ReadOffsets(groupBytes, meshlet, format, local);
    std::array<float, 3> out{};
    // Integer add, then an exact power-of-two scale (|origin + offset| < 2^24).
    for (unsigned axis = 0u; axis < 3u; ++axis)
        out[axis] = DequantizeAxisV5(std::int64_t(meshlet.positionOrigin[axis]) + std::int64_t(offset[axis]), format.positionStepLog2);
    return out;
}

QuantizationCheckV5 ValidateQuantizedAssetV5(const CookedAssetV5& asset, const CanonicalGeometryAsset& source) {
    const auto fail = [](const std::string& what) { throw std::runtime_error("Quantized geometry: " + what); };
    QuantizationCheckV5 check;
    const int k = asset.positionStepLog2;
    const double half = std::ldexp(0.5, k);
    check.bound = QuantizationErrorV5(k);
    for (const auto& format : asset.vertexFormats)
        if (!IsGeometryVertexFormatV5(format) || format.positionStepLog2 != k) fail("vertex format is not canonical or uses another step");
    // Source positions of every domain, indexed by the global source vertex id the cook publishes.
    std::vector<const float*> sourcePosition;
    for (const auto& domain : source.domains)
        for (const auto& vertex : domain.vertices) sourcePosition.push_back(vertex.position);
    // Crack check key: source position bits -> decoded position bits.
    std::map<std::array<std::uint32_t, 3>, std::pair<std::array<std::uint32_t, 3>, std::uint32_t>> decodedOf;
    for (const auto& group : asset.groups) {
        const auto* bytes = group.bytes.data();
        GroupHeaderV5 header{};
        if (group.bytes.size() < 64u) fail("group shorter than its header");
        DecodeRecordV4(bytes, &header);
        if (header.payloadBytes != group.bytes.size() || header.vertexFormatId >= asset.vertexFormats.size())
            fail("group header payload or format is invalid");
        const auto& format = asset.vertexFormats[header.vertexFormatId];
        if (std::uint64_t(header.meshletHeaderOffset) + std::uint64_t(header.meshletCount) * layout_v5::meshletHeaderBytes > group.bytes.size())
            fail("meshlet headers exceed the payload");
        check.decodedBytes += group.bytes.size();
        std::size_t vertexCursor = 0u;
        for (std::uint32_t i = 0u; i < header.meshletCount; ++i) {
            MeshletHeaderV5 meshlet{};
            DecodeRecordV5(bytes + header.meshletHeaderOffset + i * layout_v5::meshletHeaderBytes, &meshlet);
            const bool wide = (meshlet.flags & kMeshletV5WidePosition) != 0u;
            if ((meshlet.flags & ~kMeshletV5KnownFlags) != 0u) fail("unknown meshlet flags");
            if (std::uint64_t(meshlet.vertexByteOffset) + GeometryMeshletVertexBytesV5(meshlet.vertexCount, format, wide) > group.bytes.size())
                fail("meshlet vertex streams exceed the payload");
            check.meshlets++;
            check.wideMeshlets += wide ? 1u : 0u;
            std::uint32_t maxOffset[3] = {0u, 0u, 0u};
            for (std::uint32_t local = 0u; local < meshlet.vertexCount; ++local, ++vertexCursor) {
                const auto decoded = DecodeMeshletPositionV5(bytes, meshlet, format, local);
                const auto offset = ReadOffsets(bytes, meshlet, format, local);
                check.vertices++;
                for (unsigned axis = 0u; axis < 3u; ++axis) {
                    maxOffset[axis] = std::max(maxOffset[axis], offset[axis]);
                    const auto ip = std::int64_t(meshlet.positionOrigin[axis]) + offset[axis];
                    if (ip >= (std::int64_t{1} << 24) || ip <= -(std::int64_t{1} << 24)) fail("lattice coordinate exceeds 2^24");
                    if (decoded[axis] < meshlet.bboxMin[axis] || decoded[axis] > meshlet.bboxMax[axis]) fail("decoded position outside the meshlet bounds");
                    if (decoded[axis] < header.bboxMin[axis] || decoded[axis] > header.bboxMax[axis]) fail("decoded position outside the group bounds");
                }
                const double dx = double(decoded[0]) - header.boundsSphere[0], dy = double(decoded[1]) - header.boundsSphere[1],
                             dz = double(decoded[2]) - header.boundsSphere[2];
                if (std::sqrt(dx * dx + dy * dy + dz * dz) > double(header.boundsSphere[3])) fail("decoded position outside the group sphere");
                if (vertexCursor >= group.sourceVertexIds.size()) fail("vertex identity list is shorter than the meshlets");
                const auto id = group.sourceVertexIds[vertexCursor];
                if (id == kInvalidId) continue;  // relocated by border dilation; no source correspondence
                if (id >= sourcePosition.size()) fail("source vertex id out of range");
                const float* p = sourcePosition[id];
                double squared = 0.0;
                for (unsigned axis = 0u; axis < 3u; ++axis) {
                    const double d = double(decoded[axis]) - p[axis];
                    if (std::abs(d) > half) fail("decoded position is further than q/2 from its source");
                    squared += d * d;
                }
                check.maxError = std::max(check.maxError, std::sqrt(squared));
                std::array<std::uint32_t, 3> key{}, value{};
                std::memcpy(key.data(), p, 12u);
                std::memcpy(value.data(), decoded.data(), 12u);
                auto [it, inserted] = decodedOf.try_emplace(key, value, 0u);
                if (!inserted) {
                    if (it->second.first != value) fail("crack: one source position decodes to different values");
                    if (it->second.second == 0u) check.sharedPositions++;
                    it->second.second++;
                    check.sharedOccurrences++;
                }
            }
            const bool needsWide = maxOffset[0] > 0xffffu || maxOffset[1] > 0xffffu || maxOffset[2] > 0xffffu;
            if (needsWide != wide) fail("wide position flag does not match the offsets");
        }
        if (vertexCursor != group.sourceVertexIds.size()) fail("vertex identity list is longer than the meshlets");
        if (header.parentError != FLT_MAX && !(double(header.parentError) >= check.bound)) fail("group error omits the quantization error");
    }
    return check;
}

std::string QuantizationCheckJsonV5(const QuantizationCheckV5& c) {
    std::ostringstream s;
    s.precision(9);
    s << "{\"meshlets\":" << c.meshlets << ",\"wideMeshlets\":" << c.wideMeshlets << ",\"vertices\":" << c.vertices
      << ",\"sharedPositions\":" << c.sharedPositions << ",\"sharedOccurrences\":" << c.sharedOccurrences
      << ",\"maxError\":" << c.maxError << ",\"bound\":" << c.bound << ",\"decodedBytes\":" << c.decodedBytes << "}";
    return s.str();
}

}  // namespace eengine::asset
