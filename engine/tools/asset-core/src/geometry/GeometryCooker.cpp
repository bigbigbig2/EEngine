#include "eengine_asset/GeometryCooker.h"
#include "eengine_asset/AssemblyCook.h"
#include "eengine_asset/OegPackCodec.h"
#include "GeometryCoverageError.h"
#include "../ParallelFor.h"

#include "meshoptimizer.h"
#include <cassert>
#define CLUSTERLOD_IMPLEMENTATION
#include "clusterlod.h"

#include <algorithm>
#include <cfloat>
#include <chrono>
#include <cmath>
#include <cstring>
#include <limits>
#include <numeric>
#include <stdexcept>
#include <type_traits>

namespace eengine::asset {
namespace {

struct Meshlet {
    std::vector<std::uint32_t> vertices;
    std::vector<std::uint8_t> triangles;
    // Only the dilating profile needs per-level positions. Source attributes
    // and exact leaf identity remain in the immutable canonical domain.
    std::vector<std::array<float, 3>> positions;
    float sphere[4]{};
    float bboxMin[3]{};
    float bboxMax[3]{};
    std::uint32_t groupId = kInvalidId;
    std::uint32_t refineGroupId = kInvalidId;
    std::vector<std::uint32_t> stablePrimitiveIds;
};

struct Group {
    std::vector<std::uint32_t> meshletIds;
    float sphere[4]{};
    float bboxMin[3]{};
    float bboxMax[3]{};
    float parentError = 0.0f;
    std::uint32_t id = kInvalidId;
    std::uint8_t lodLevel = 0xffu;
    bool simplificationFallback = false;
};

struct DomainProduct {
    std::vector<SerializedGroupV4> groups;
    std::vector<GeometryHierarchyNodeV4> hierarchy;
    std::uint32_t rootNode = 0u;
    std::uint32_t leafMeshlets = 0u;
    std::uint32_t totalMeshlets = 0u;
    VertexFormatRecordV4 vertexFormat{};
    // ABI V5 (quantized positions) only.
    VertexFormatRecordV5 vertexFormatV5{};
    std::uint32_t wideMeshlets = 0u;
    double maxQuantizationError = 0.0;
};

constexpr float kInfinity = std::numeric_limits<float>::infinity();
constexpr float kValidationEpsilon = 1e-4f;

std::uint32_t AlignUp(std::uint32_t value, std::uint32_t alignment) {
    return (value + alignment - 1u) & ~(alignment - 1u);
}

void MergeSphere(const float a[4], const float b[4], float out[4]) {
    const double dx = double(b[0]) - a[0], dy = double(b[1]) - a[1], dz = double(b[2]) - a[2];
    const double distance = std::sqrt(dx * dx + dy * dy + dz * dz);
    if (a[3] >= distance + b[3]) { std::copy(a, a + 4, out); return; }
    if (b[3] >= distance + a[3]) { std::copy(b, b + 4, out); return; }
    const double radius = 0.5 * (double(a[3]) + b[3] + distance);
    const double scale = distance > 0.0 ? (radius - a[3]) / distance : 0.0;
    const float center[3] = {float(a[0] + dx * scale), float(a[1] + dy * scale), float(a[2] + dz * scale)};
    // The stored f32 center may move by several millimeters at authored object
    // coordinates. Recompute the required radius about that *stored* center,
    // then round outward. Copy last because out can alias either input.
    const auto requiredRadius = [&](const float sphere[4]) {
        const double x = double(sphere[0]) - center[0];
        const double y = double(sphere[1]) - center[1];
        const double z = double(sphere[2]) - center[2];
        return std::sqrt(x * x + y * y + z * z) + sphere[3];
    };
    const double required = std::max(requiredRadius(a), requiredRadius(b));
    const float storedRadius = std::nextafter(float(required), kInfinity);
    std::copy(center, center + 3, out);
    out[3] = storedRadius;
}

void MergeAabb(const float amin[3], const float amax[3], const float bmin[3], const float bmax[3], float outMin[3], float outMax[3]) {
    for (std::uint32_t i = 0; i < 3u; ++i) { outMin[i] = std::min(amin[i], bmin[i]); outMax[i] = std::max(amax[i], bmax[i]); }
}

void ComputeBounds(const MaterialDomain& source, Meshlet& meshlet,
    const std::vector<std::array<float, 3>>& currentPositions) {
    const float* positions = currentPositions.empty() ? source.vertices.front().position : currentPositions.front().data();
    const auto stride = currentPositions.empty() ? sizeof(CanonicalVertex) : sizeof(std::array<float, 3>);
    const auto positionOf = [&](std::uint32_t index) {
        return currentPositions.empty() ? source.vertices[index].position : currentPositions[index].data();
    };
    const meshopt_Bounds bounds = meshopt_computeMeshletBounds(
        meshlet.vertices.data(), meshlet.triangles.data(), meshlet.triangles.size() / 3u,
        positions, source.vertices.size(), stride);
    meshlet.sphere[0] = bounds.center[0]; meshlet.sphere[1] = bounds.center[1];
    meshlet.sphere[2] = bounds.center[2]; meshlet.sphere[3] = bounds.radius;
    std::fill(meshlet.bboxMin, meshlet.bboxMin + 3, kInfinity);
    std::fill(meshlet.bboxMax, meshlet.bboxMax + 3, -kInfinity);
    for (std::uint32_t index : meshlet.vertices) {
        for (std::uint32_t axis = 0; axis < 3u; ++axis) {
            meshlet.bboxMin[axis] = std::min(meshlet.bboxMin[axis], positionOf(index)[axis]);
            meshlet.bboxMax[axis] = std::max(meshlet.bboxMax[axis], positionOf(index)[axis]);
        }
    }
    // Positions are exact f32, not the retired UNORM16 representation. Round
    // outward around the stored donor center using actual vertex distances.
    double radius = bounds.radius;
    for (const auto index : meshlet.vertices) {
        const auto* position = positionOf(index);
        const double x = double(position[0]) - bounds.center[0];
        const double y = double(position[1]) - bounds.center[1];
        const double z = double(position[2]) - bounds.center[2];
        radius = std::max(radius, std::sqrt(x * x + y * y + z * z));
    }
    meshlet.sphere[3] = std::nextafter(float(radius), kInfinity);
}

void ValidateLodBuild(const std::vector<Group>& groups, const std::vector<Meshlet>& meshlets) {
    if (groups.empty() || meshlets.empty()) throw std::runtime_error("LOD build produced no groups or meshlets");
    std::vector<std::uint32_t> refineReferences(groups.size(), 0u);
    for (const Meshlet& meshlet : meshlets) {
        if (meshlet.groupId >= groups.size()) throw std::runtime_error("meshlet groupId is invalid");
        if (meshlet.refineGroupId != kInvalidId) {
            if (meshlet.refineGroupId >= groups.size()) throw std::runtime_error("meshlet refineGroupId is invalid");
            ++refineReferences[meshlet.refineGroupId];
            const Group& coarse = groups[meshlet.groupId];
            const Group& fine = groups[meshlet.refineGroupId];
            if (coarse.lodLevel <= fine.lodLevel) throw std::runtime_error("refinement LOD is not strictly finer");
            if (!std::isfinite(fine.parentError) || coarse.parentError + kValidationEpsilon < fine.parentError) throw std::runtime_error("LOD parent error is not monotonic");
            // Render bounds cover this cluster only. Descendant containment
            // belongs to the independently constructed exact Query closure.
        }
        if (meshlet.vertices.empty() || meshlet.vertices.size() > 128u || meshlet.triangles.empty() || meshlet.triangles.size() / 3u > 128u) throw std::runtime_error("meshlet exceeds V3 limits");
        for (std::uint8_t local : meshlet.triangles) if (local >= meshlet.vertices.size()) throw std::runtime_error("meshlet local triangle index exceeds vertexCount");
    }
    for (std::size_t i = 0; i < groups.size(); ++i) {
        if (groups[i].meshletIds.empty() || groups[i].meshletIds.size() > 128u) throw std::runtime_error("group meshlet count is invalid");
        if (std::isinf(groups[i].parentError) && refineReferences[i] != 0u) throw std::runtime_error("referenced refine group has infinite error");
        for (std::uint32_t meshletId : groups[i].meshletIds) if (meshletId >= meshlets.size() || meshlets[meshletId].groupId != i) throw std::runtime_error("group ownership is inconsistent");
    }
}

// clod owns spatial partitioning as well as the refine DAG. The synthetic
// fanout-eight nodes below join its per-LOD roots; they are not LOD geometry.
std::vector<GeometryHierarchyNodeV4> BuildGeometryHierarchy(
    const std::vector<Group>& groups, const std::vector<std::uint32_t>& oldToSerialized,
    std::uint32_t& rootIndex) {
    std::vector<clodGroup> input(groups.size());
    std::size_t levels = 0u;
    for (std::size_t i = 0u; i < groups.size(); ++i) {
        const auto& group = groups[i];
        input[i].depth = group.lodLevel;
        std::copy_n(group.sphere, 3u, input[i].simplified.center);
        input[i].simplified.radius = group.sphere[3];
        input[i].simplified.error = group.parentError;
        levels = std::max(levels, std::size_t(group.lodLevel) + 1u);
    }
    std::vector<clodNode> donor(clodBuildHierarchyBound(groups.size(), 8u, levels));
    donor.resize(clodBuildHierarchy(donor.data(), input.data(), input.size(), 8u, levels));
    std::vector<GeometryHierarchyNodeV4> nodes(donor.size());
    for (std::size_t i = 0u; i < donor.size(); ++i) {
        const auto& source = donor[i];
        auto& node = nodes[i];
        std::copy_n(source.bounds.center, 3u, node.boundsSphere);
        node.boundsSphere[3] = std::nextafter(source.bounds.radius, kInfinity);
        if (source.group >= 0) {
            // The complementary coarse-meshlet predicate reads this group's
            // payload sphere. A second outward rounding only on the spatial
            // leaf can select both sides at an SSE threshold.
            std::copy_n(groups.at(std::size_t(source.group)).sphere, 4u, node.boundsSphere);
        }
        node.maxParentError = source.bounds.error;
        node.packedNodeData = source.group >= 0
            ? PackGroupLeafV4(oldToSerialized[source.group], std::uint32_t(groups[source.group].meshletIds.size()))
            : PackInternalNodeV4(std::uint32_t(source.child_offset), std::uint32_t(source.child_count));
    }
    // Donor storage is bottom-up apart from the reserved roots. Compute Render
    // AABBs and conservatively round internal metric support after the leaves
    // have their serialized f32 radius. Group metrics stay bit-identical in the
    // complementary predicates; only traversal support receives this guard.
    std::vector<unsigned char> complete(donor.size(), 0u);
    const auto bound = [&](auto&& self, std::size_t i) -> void {
        if (complete.at(i)) return;
        const auto& source = donor[i];
        auto& node = nodes[i];
        if (source.group >= 0) {
            const auto& group = groups.at(std::size_t(source.group));
            std::copy_n(group.bboxMin, 3u, node.bboxMin);
            std::copy_n(group.bboxMax, 3u, node.bboxMax);
        } else {
            std::fill_n(node.bboxMin, 3u, kInfinity);
            std::fill_n(node.bboxMax, 3u, -kInfinity);
            double requiredRadius = node.boundsSphere[3];
            for (std::size_t j = 0u; j < source.child_count; ++j) {
                self(self, source.child_offset + j);
                const auto& child = nodes.at(source.child_offset + j);
                MergeAabb(node.bboxMin, node.bboxMax, child.bboxMin, child.bboxMax, node.bboxMin, node.bboxMax);
                const double dx = double(child.boundsSphere[0]) - node.boundsSphere[0];
                const double dy = double(child.boundsSphere[1]) - node.boundsSphere[1];
                const double dz = double(child.boundsSphere[2]) - node.boundsSphere[2];
                requiredRadius = std::max(requiredRadius,
                    std::sqrt(dx * dx + dy * dy + dz * dz) + child.boundsSphere[3]);
            }
            if (requiredRadius > node.boundsSphere[3])
                node.boundsSphere[3] = std::nextafter(float(requiredRadius), kInfinity);
        }
        complete[i] = 1u;
    };
    for (std::size_t i = 0u; i < levels; ++i) bound(bound, i);
    std::uint32_t begin = 0u, count = std::uint32_t(levels);
    while (count > 1u) {
        const auto parentBegin = std::uint32_t(nodes.size());
        for (std::uint32_t i = 0u; i < count; i += 8u) {
            const auto children = std::min(8u, count - i);
            GeometryHierarchyNodeV4 parent = nodes[begin + i];
            parent.packedNodeData = PackInternalNodeV4(begin + i, children);
            for (std::uint32_t j = 1u; j < children; ++j) {
                const auto& child = nodes[begin + i + j];
                MergeSphere(parent.boundsSphere, child.boundsSphere, parent.boundsSphere);
                MergeAabb(parent.bboxMin, parent.bboxMax, child.bboxMin, child.bboxMax, parent.bboxMin, parent.bboxMax);
                parent.maxParentError = std::max(parent.maxParentError, child.maxParentError);
            }
            nodes.push_back(parent);
        }
        begin = parentBegin;
        count = (count + 7u) / 8u;
    }
    rootIndex = begin;
    return nodes;
}

std::int16_t ToSnorm16(float value) {
    value = std::max(-1.0f, std::min(1.0f, value));
    return std::int16_t(std::lround(value * 32767.0f));
}

std::array<std::int16_t, 2> EncodeOct(float x, float y, float z) {
    const float length = std::abs(x) + std::abs(y) + std::abs(z);
    if (length <= 1e-20f) return {0, 0};
    x /= length; y /= length; z /= length;
    if (z < 0.0f) {
        const float oldX = x;
        x = (1.0f - std::abs(y)) * (oldX >= 0.0f ? 1.0f : -1.0f);
        y = (1.0f - std::abs(oldX)) * (y >= 0.0f ? 1.0f : -1.0f);
    }
    return {ToSnorm16(x), ToSnorm16(y)};
}

std::uint16_t FloatToHalf(float value) {
    if (!std::isfinite(value) || std::abs(value) > 65504.0f)
        throw std::runtime_error("UV exceeds the finite half-float product profile");
    std::uint32_t bits; std::memcpy(&bits, &value, sizeof(bits));
    const std::uint32_t sign = (bits >> 16u) & 0x8000u;
    std::int32_t exponent = std::int32_t((bits >> 23u) & 0xffu) - 127 + 15;
    std::uint32_t mantissa = bits & 0x7fffffu;
    if (exponent <= 0) {
        if (exponent < -10) return std::uint16_t(sign);
        mantissa = (mantissa | 0x800000u) >> (1u - exponent);
        return std::uint16_t(sign | ((mantissa + 0x1000u) >> 13u));
    }
    if (exponent >= 31) throw std::runtime_error("UV exceeds the finite half-float product profile");
    // The rounded mantissa may carry into the exponent (e.g. 1.9999 -> 2).
    // OR would lose that carry whenever the exponent's low bit is already set.
    return std::uint16_t(sign | ((std::uint32_t(exponent) << 10u) + ((mantissa + 0x1000u) >> 13u)));
}

void WriteU16(std::vector<std::uint8_t>& bytes, std::uint32_t offset, std::uint16_t value) {
    bytes[offset] = std::uint8_t(value); bytes[offset + 1u] = std::uint8_t(value >> 8u);
}

void WriteU32(std::vector<std::uint8_t>& bytes, std::uint32_t offset, std::uint32_t value) {
    bytes[offset] = std::uint8_t(value);
    bytes[offset + 1u] = std::uint8_t(value >> 8u);
    bytes[offset + 2u] = std::uint8_t(value >> 16u);
    bytes[offset + 3u] = std::uint8_t(value >> 24u);
}

VertexFormatRecordV4 MakeVertexFormat(std::uint16_t mask) {
    return GeometryVertexFormatV4(mask, (mask & kAttributeTangent) ? 2u : 0u);
}

void PackVertex(
    std::vector<std::uint8_t>& bytes, std::uint32_t base, std::uint32_t count,
    std::uint32_t local, const CanonicalVertex& vertex, const VertexFormatRecordV4& format) {
    for (std::uint32_t axis = 0u; axis < 3u; ++axis) {
        std::uint32_t bits;
        std::memcpy(&bits, &vertex.position[axis], sizeof(bits));
        const auto at = base + axis * count * 4u + local * 4u;
        WriteU16(bytes, at, std::uint16_t(bits));
        WriteU16(bytes, at + 2u, std::uint16_t(bits >> 16u));
    }
    const auto oct = [&](std::uint8_t stream, const float* value) {
        const auto encoded = EncodeOct(value[0], value[1], value[2]);
        const auto at = base + stream * count + local * 4u;
        WriteU16(bytes, at, std::uint16_t(encoded[0]));
        WriteU16(bytes, at + 2u, std::uint16_t(encoded[1]));
    };
    oct(format.normalOffset, vertex.normal);
    if (format.tangentOffset != 0xffu) {
        oct(format.tangentOffset, vertex.tangent);
        const auto at = base + count * (format.streamBytesPerVertex - (format.tangentSignEncoding == 2u ? 2u : 0u));
        if (format.tangentSignEncoding == 1u) {
            if (vertex.tangent[3] < 0.0f) bytes[at + local / 8u] |= std::uint8_t(1u << (local & 7u));
        } else {
            WriteU16(bytes, at + local * 2u, std::uint16_t(ToSnorm16(vertex.tangent[3])));
        }
    }
    const auto uv = [&](std::uint8_t stream, const float* value) {
        if (stream == 0xffu) return;
        const auto at = base + stream * count + local * 4u;
        WriteU16(bytes, at, FloatToHalf(value[0])); WriteU16(bytes, at + 2u, FloatToHalf(value[1]));
    };
    uv(format.uv0Offset, vertex.uv0); uv(format.uv1Offset, vertex.uv1);
    if (format.colorOffset != 0xffu) for (std::uint32_t i = 0u; i < 4u; ++i) {
        bytes[base + format.colorOffset * count + local * 4u + i] =
            std::uint8_t(std::lround(std::max(0.0f, std::min(1.0f, vertex.color[i])) * 255.0f));
    }
}

SerializedGroupV4 SerializeGroup(
    const MaterialDomain& source, const Group& group, const std::vector<Meshlet>& meshlets,
    const std::vector<std::uint32_t>& oldToSerialized, std::uint8_t vertexFormatId,
    const VertexFormatRecordV4& format, CookEvidenceV4& evidence) {
    const std::uint32_t meshletCount = std::uint32_t(group.meshletIds.size());
    const std::uint32_t headersEnd = 64u + meshletCount * layout_v4::meshletHeaderBytes;
    const std::uint32_t triangleStart = AlignUp(headersEnd, 16u);
    std::uint32_t triangleCursor = triangleStart;
    for (std::uint32_t id : group.meshletIds) triangleCursor += AlignUp(std::uint32_t(meshlets[id].triangles.size()), 4u);
    const std::uint32_t vertexStart = AlignUp(triangleCursor, 16u);
    std::uint32_t vertexCursor = vertexStart;
    for (std::uint32_t id : group.meshletIds) vertexCursor += GeometryVertexPayloadBytes(std::uint32_t(meshlets[id].vertices.size()), format);
    const std::uint32_t payloadBytes = AlignUp(vertexCursor, 16u);
    if (payloadBytes > kGeometryPageBytesV4) throw std::runtime_error("group payload exceeds one 256 KiB page");
    SerializedGroupV4 output;
    output.bytes.resize(payloadBytes, 0u);
    output.lodLevel = group.lodLevel;
    output.flags = 0u;
    if (group.simplificationFallback) output.flags |= kGroupSimplificationFallback;
    if (source.meshletFlags & kMeshletOpaque) output.flags |= kGroupOpaque;
    if (source.meshletFlags & kMeshletMask) output.flags |= kGroupMask;
    if (source.meshletFlags & kMeshletBlend) output.flags |= kGroupBlend;
    if (source.meshletFlags & kMeshletTwoSided) output.flags |= kGroupTwoSided;
    GroupHeaderV4 header{};
    std::copy(group.sphere, group.sphere + 4, header.boundsSphere);
    std::copy(group.bboxMin, group.bboxMin + 3, header.bboxMin);
    std::copy(group.bboxMax, group.bboxMax + 3, header.bboxMax);
    header.parentError = group.parentError; header.meshletCount = std::uint16_t(meshletCount);
    header.lodLevel = group.lodLevel; header.vertexFormatId = vertexFormatId;
    header.meshletHeaderOffset = 64u; header.triangleDataOffset = triangleStart;
    header.vertexDataOffset = vertexStart; header.payloadBytes = payloadBytes;
    EncodeRecordV4(output.bytes.data(), header);
    triangleCursor = triangleStart; vertexCursor = vertexStart;
    for (std::uint32_t i = 0; i < meshletCount; ++i) {
        const Meshlet& meshlet = meshlets[group.meshletIds[i]];
        MeshletHeaderV4 meshletHeader{};
        meshletHeader.vertexCount = std::uint8_t(meshlet.vertices.size());
        meshletHeader.triangleCount = std::uint8_t(meshlet.triangles.size() / 3u);
        meshletHeader.vertexByteOffset = vertexCursor;
        meshletHeader.triangleByteOffset = triangleCursor;
        meshletHeader.refineGroupId = meshlet.refineGroupId == kInvalidId ? kInvalidId : oldToSerialized[meshlet.refineGroupId];
        meshletHeader.materialId = source.materialId; meshletHeader.flags = source.meshletFlags;
        std::copy(meshlet.bboxMin, meshlet.bboxMin + 3, meshletHeader.bboxMin);
        std::copy(meshlet.bboxMax, meshlet.bboxMax + 3, meshletHeader.bboxMax);
        EncodeRecordV4(output.bytes.data() + 64u + i * layout_v4::meshletHeaderBytes, meshletHeader);
        std::copy(meshlet.triangles.begin(), meshlet.triangles.end(), output.bytes.begin() + triangleCursor);
        triangleCursor += AlignUp(std::uint32_t(meshlet.triangles.size()), 4u);
        if (meshlet.stablePrimitiveIds.size() != meshletHeader.triangleCount)
            throw std::runtime_error("Serialized meshlet lacks triangle identity");
        output.stablePrimitiveIds.insert(output.stablePrimitiveIds.end(),
            meshlet.stablePrimitiveIds.begin(), meshlet.stablePrimitiveIds.end());
        for (std::uint32_t local = 0u; local < meshlet.vertices.size(); ++local) {
            const auto vertex = meshlet.vertices[local];
            CanonicalVertex value = source.vertices[vertex];
            if (!meshlet.positions.empty()) std::copy_n(meshlet.positions[local].data(), 3u, value.position);
            const bool sourcePosition = std::memcmp(value.position, source.vertices[vertex].position, sizeof(value.position)) == 0;
            if (meshlet.refineGroupId == kInvalidId && !sourcePosition) throw std::runtime_error("Dilation changed an exact leaf");
            output.sourceVertexIds.push_back(sourcePosition ? vertex : kInvalidId);
            PackVertex(output.bytes, vertexCursor, meshletHeader.vertexCount, local, value, format);
        }
        const auto vertexBytes = GeometryVertexPayloadBytes(meshletHeader.vertexCount, format);
        evidence.serializedVertexBytes += vertexBytes;
        if (group.lodLevel == 0u) {
            evidence.leafVertices += meshletHeader.vertexCount;
            evidence.leafTriangles += meshletHeader.triangleCount;
        } else {
            evidence.parentVertices += meshletHeader.vertexCount;
            evidence.parentTriangles += meshletHeader.triangleCount;
        }
        vertexCursor += vertexBytes;
    }
    return output;
}

// --- Geometry ABI V5: quantized positions (vegetation M1-5) ----------------------------

/** Per meshlet lattice coordinates (round(p / q)) of its local vertices. */
struct QuantizedMeshletV5 {
    std::vector<std::array<std::int64_t, 3>> lattice;
    std::array<std::int64_t, 3> origin{};
    bool wide = false;
};

/**
 * Quantizes every meshlet of a domain to step 2^k, replaces meshlet bounds by the exact
 * bounds of the decoded positions and adds √3/2·q to group errors and sphere radii, so LOD
 * and culling remain conservative for the geometry actually drawn. One step per domain:
 * a position shared by several meshlets (group borders, LOD seams) has one lattice value.
 */
std::vector<QuantizedMeshletV5> QuantizeDomainV5(const MaterialDomain& source, std::vector<Group>& groups,
                                                 std::vector<Meshlet>& meshlets, int stepLog2, double& maxError) {
    const std::int64_t limit = (std::int64_t{1} << 24) - 1;
    const double delta = QuantizationErrorV5(stepLog2);
    std::vector<QuantizedMeshletV5> out(meshlets.size());
    for (std::size_t m = 0u; m < meshlets.size(); ++m) {
        auto& meshlet = meshlets[m];
        auto& q = out[m];
        q.lattice.resize(meshlet.vertices.size());
        std::array<std::int64_t, 3> lo{limit, limit, limit}, hi{-limit, -limit, -limit};
        std::fill_n(meshlet.bboxMin, 3u, kInfinity);
        std::fill_n(meshlet.bboxMax, 3u, -kInfinity);
        for (std::size_t local = 0u; local < meshlet.vertices.size(); ++local) {
            const float* p = meshlet.positions.empty() ? source.vertices[meshlet.vertices[local]].position : meshlet.positions[local].data();
            double squared = 0.0;
            for (std::uint32_t axis = 0u; axis < 3u; ++axis) {
                const auto ip = QuantizeAxisV5(p[axis], stepLog2);
                if (ip > limit || ip < -limit)
                    throw std::runtime_error("Position exceeds the 2^24 lattice of positionStepLog2 " + std::to_string(stepLog2) + "; choose a coarser step");
                q.lattice[local][axis] = ip;
                lo[axis] = std::min(lo[axis], ip);
                hi[axis] = std::max(hi[axis], ip);
                const float decoded = DequantizeAxisV5(ip, stepLog2);
                meshlet.bboxMin[axis] = std::min(meshlet.bboxMin[axis], decoded);
                meshlet.bboxMax[axis] = std::max(meshlet.bboxMax[axis], decoded);
                const double d = double(decoded) - p[axis];
                squared += d * d;
            }
            maxError = std::max(maxError, std::sqrt(squared));
        }
        q.origin = lo;
        for (std::uint32_t axis = 0u; axis < 3u; ++axis) q.wide = q.wide || hi[axis] - lo[axis] > 0xffff;
    }
    for (auto& group : groups) {
        std::fill_n(group.bboxMin, 3u, kInfinity);
        std::fill_n(group.bboxMax, 3u, -kInfinity);
        for (const auto id : group.meshletIds)
            MergeAabb(group.bboxMin, group.bboxMax, meshlets[id].bboxMin, meshlets[id].bboxMax, group.bboxMin, group.bboxMax);
        group.sphere[3] = std::nextafter(float(double(group.sphere[3]) + delta), kInfinity);
        if (group.parentError != FLT_MAX) group.parentError = std::nextafter(float(double(group.parentError) + delta), kInfinity);
    }
    return out;
}

void PackVertexV5(std::vector<std::uint8_t>& bytes, std::uint32_t base, std::uint32_t count, std::uint32_t local,
                  const CanonicalVertex& vertex, const std::array<std::int64_t, 3>& offset,
                  const VertexFormatRecordV5& format, bool wide) {
    for (std::uint32_t axis = 0u; axis < 3u; ++axis)
        if (offset[axis] < 0 || offset[axis] > (wide ? 0x01ffffff : 0xffff)) throw std::logic_error("Quantized offset exceeds its stream");
    const auto zOffset = GeometryPositionZOffsetV5(format.attributeMask);
    const auto xy = base + format.positionOffset * count + local * 4u;
    WriteU16(bytes, xy, std::uint16_t(offset[0] & 0xffff));
    WriteU16(bytes, xy + 2u, std::uint16_t(offset[1] & 0xffff));
    WriteU16(bytes, base + zOffset * count + local * 2u, std::uint16_t(offset[2] & 0xffff));
    if (wide) {
        const auto high = base + GeometryPositionHighOffsetV5(count, format) + local * 6u;
        for (std::uint32_t axis = 0u; axis < 3u; ++axis) WriteU16(bytes, high + axis * 2u, std::uint16_t(offset[axis] >> 16));
    }
    const auto oct = [&](std::uint8_t stream, const float* value) {
        const auto encoded = EncodeOct(value[0], value[1], value[2]);
        const auto at = base + stream * count + local * 4u;
        WriteU16(bytes, at, std::uint16_t(encoded[0]));
        WriteU16(bytes, at + 2u, std::uint16_t(encoded[1]));
    };
    oct(format.normalOffset, vertex.normal);
    if (format.tangentOffset != 0xffu) {
        oct(format.tangentOffset, vertex.tangent);
        // Sign stream follows z (SNORM16) or every stream (bits), as in V4.
        const auto at = base + count * (format.streamBytesPerVertex - (format.tangentSignEncoding == 2u ? 2u : 0u));
        if (format.tangentSignEncoding == 1u) {
            if (vertex.tangent[3] < 0.0f) bytes[at + local / 8u] |= std::uint8_t(1u << (local & 7u));
        } else {
            WriteU16(bytes, at + local * 2u, std::uint16_t(ToSnorm16(vertex.tangent[3])));
        }
    }
    const auto uv = [&](std::uint8_t stream, const float* value) {
        if (stream == 0xffu) return;
        const auto at = base + stream * count + local * 4u;
        WriteU16(bytes, at, FloatToHalf(value[0])); WriteU16(bytes, at + 2u, FloatToHalf(value[1]));
    };
    uv(format.uv0Offset, vertex.uv0); uv(format.uv1Offset, vertex.uv1);
    if (format.colorOffset != 0xffu) for (std::uint32_t i = 0u; i < 4u; ++i) {
        bytes[base + format.colorOffset * count + local * 4u + i] =
            std::uint8_t(std::lround(std::max(0.0f, std::min(1.0f, vertex.color[i])) * 255.0f));
    }
}

// M1 Offline ProvokingMeshlet8Bit (exact bit-for-bit match to engine/src/geometry/ProvokingMeshlet8Bit.ts):
// Bakes CCW-rotated triangles + 8-bit secondary slots + slot8->orig_v reorder table + 2-bit rotation codes
// directly into V5 group payloads so runtime ResidentClusterPage preparation runs with 0.000 ms provoking CPU.
struct OfflineProvokingMeshlet8Bit {
    std::vector<std::uint8_t> rotatedTriangles;
    std::vector<std::uint8_t> rotations;
    std::vector<std::uint16_t> provokingSecondary;
    std::vector<std::uint8_t> reorderTable;
    std::uint16_t totalSlots = 0u;
    std::uint16_t clonedProvokingCount = 0u;
    bool valid = false;

    std::uint32_t payloadBytes() const {
        const std::uint32_t triCount = std::uint32_t(provokingSecondary.size());
        const std::uint32_t rotTriBytes = AlignUp(triCount * 3u, 4u);
        const std::uint32_t secWords = (triCount + 1u) >> 1u;
        const std::uint32_t reorderWords = (std::uint32_t(totalSlots) + 3u) >> 2u;
        const std::uint32_t rotWords = (triCount + 15u) >> 4u;
        return rotTriBytes + 4u + (secWords + reorderWords + rotWords) * 4u;
    }
};

OfflineProvokingMeshlet8Bit BuildOfflineProvokingMeshlet8Bit(
    const std::vector<std::uint8_t>& triangles, std::uint32_t triCount, std::uint32_t vertCount) {
    OfflineProvokingMeshlet8Bit out{};
    if (triCount < 1u || triCount > 128u || vertCount < 1u || vertCount > 128u || triangles.size() < triCount * 3u) {
        return out;
    }
    std::array<std::int32_t, 128> valence{};
    for (std::uint32_t t = 0u; t < triCount; ++t) {
        const std::uint8_t a = triangles[t * 3u];
        const std::uint8_t b = triangles[t * 3u + 1u];
        const std::uint8_t c = triangles[t * 3u + 2u];
        if (a >= vertCount || b >= vertCount || c >= vertCount) return out;
        valence[a] += 1;
        valence[b] += 1;
        valence[c] += 1;
    }
    std::array<std::uint8_t, 128> usedAsProvoking{};
    std::array<std::int16_t, 128> sharedSlot{};
    sharedSlot.fill(-1);
    std::array<std::uint8_t, 256> reorderScratch{};
    out.rotatedTriangles.resize(triCount * 3u);
    out.rotations.resize(triCount);
    out.provokingSecondary.resize(triCount);
    std::uint16_t cloned = 0u;

    for (std::uint32_t t = 0u; t < triCount; ++t) {
        const std::uint8_t a = triangles[t * 3u];
        const std::uint8_t b = triangles[t * 3u + 1u];
        const std::uint8_t c = triangles[t * 3u + 2u];
        int bestRot = -1;
        std::int32_t bestVal = 0x7fffffff;
        if (!usedAsProvoking[a] && valence[a] < bestVal) { bestVal = valence[a]; bestRot = 0; }
        if (!usedAsProvoking[b] && valence[b] < bestVal) { bestVal = valence[b]; bestRot = 1; }
        if (!usedAsProvoking[c] && valence[c] < bestVal) { bestVal = valence[c]; bestRot = 2; }
        valence[a] -= 1;
        valence[b] -= 1;
        valence[c] -= 1;

        std::uint8_t p0 = a, p1 = b, p2 = c;
        if (bestRot == 0) {
            usedAsProvoking[p0] = 1u;
        } else if (bestRot == 1) {
            p0 = b; p1 = c; p2 = a;
            usedAsProvoking[p0] = 1u;
        } else if (bestRot == 2) {
            p0 = c; p1 = a; p2 = b;
            usedAsProvoking[p0] = 1u;
        } else {
            cloned += 1u;
        }
        out.rotatedTriangles[t * 3u] = p0;
        out.rotatedTriangles[t * 3u + 1u] = p1;
        out.rotatedTriangles[t * 3u + 2u] = p2;
        out.rotations[t] = std::uint8_t(bestRot >= 0 ? bestRot : 0);
        reorderScratch[t] = p0;
        if (sharedSlot[p0] < 0) sharedSlot[p0] = std::int16_t(t);
    }

    std::uint32_t nextSlot = triCount;
    for (std::uint32_t t = 0u; t < triCount; ++t) {
        const std::uint8_t v1 = out.rotatedTriangles[t * 3u + 1u];
        const std::uint8_t v2 = out.rotatedTriangles[t * 3u + 2u];
        std::int16_t s1 = sharedSlot[v1];
        if (s1 < 0) {
            if (nextSlot >= 256u) return OfflineProvokingMeshlet8Bit{};
            s1 = std::int16_t(nextSlot++);
            reorderScratch[std::uint32_t(s1)] = v1;
            sharedSlot[v1] = s1;
        }
        std::int16_t s2 = sharedSlot[v2];
        if (s2 < 0) {
            if (nextSlot >= 256u) return OfflineProvokingMeshlet8Bit{};
            s2 = std::int16_t(nextSlot++);
            reorderScratch[std::uint32_t(s2)] = v2;
            sharedSlot[v2] = s2;
        }
        out.provokingSecondary[t] = std::uint16_t((std::uint32_t(s1) & 0xffu) | ((std::uint32_t(s2) & 0xffu) << 8u));
    }

    out.totalSlots = std::uint16_t(nextSlot);
    out.clonedProvokingCount = cloned;
    out.reorderTable.assign(reorderScratch.begin(), reorderScratch.begin() + nextSlot);
    out.valid = true;
    return out;
}

SerializedGroupV4 SerializeGroupV5(
    const MaterialDomain& source, const Group& group, const std::vector<Meshlet>& meshlets,
    const std::vector<QuantizedMeshletV5>& quantized, const std::vector<std::uint32_t>& oldToSerialized,
    std::uint8_t vertexFormatId, const VertexFormatRecordV5& format, CookEvidenceV4& evidence) {
    const std::uint32_t meshletCount = std::uint32_t(group.meshletIds.size());
    const std::uint32_t headersEnd = 64u + meshletCount * layout_v5::meshletHeaderBytes;
    const std::uint32_t triangleStart = AlignUp(headersEnd, 16u);
    std::vector<OfflineProvokingMeshlet8Bit> provokingList(meshletCount);
    std::uint32_t rawTriBytesTotal = 0u;
    std::uint32_t provTriBytesTotal = 0u;
    std::uint32_t vertexBytesTotal = 0u;
    for (std::uint32_t i = 0u; i < meshletCount; ++i) {
        const std::uint32_t id = group.meshletIds[i];
        const Meshlet& m = meshlets[id];
        const std::uint32_t tCnt = std::uint32_t(m.triangles.size() / 3u);
        const std::uint32_t vCnt = std::uint32_t(m.vertices.size());
        rawTriBytesTotal += AlignUp(std::uint32_t(m.triangles.size()), 4u);
        provokingList[i] = BuildOfflineProvokingMeshlet8Bit(m.triangles, tCnt, vCnt);
        provTriBytesTotal += provokingList[i].valid
            ? provokingList[i].payloadBytes()
            : AlignUp(std::uint32_t(m.triangles.size()), 4u);
        vertexBytesTotal += GeometryMeshletVertexBytesV5(vCnt, format, quantized[id].wide);
    }
    const std::uint32_t provPayloadBytes = AlignUp(AlignUp(triangleStart + provTriBytesTotal, 16u) + vertexBytesTotal, 16u);
    const bool embedOfflineProvoking = provPayloadBytes <= kGeometryPageBytesV4;
    const std::uint32_t triangleCursorEnd = triangleStart + (embedOfflineProvoking ? provTriBytesTotal : rawTriBytesTotal);
    const std::uint32_t vertexStart = AlignUp(triangleCursorEnd, 16u);
    const std::uint32_t payloadBytes = AlignUp(vertexStart + vertexBytesTotal, 16u);
    if (payloadBytes > kGeometryPageBytesV4) throw std::runtime_error("group payload exceeds one 256 KiB page");
    SerializedGroupV4 output;
    output.bytes.resize(payloadBytes, 0u);
    output.lodLevel = group.lodLevel;
    output.flags = 0u;
    if (group.simplificationFallback) output.flags |= kGroupSimplificationFallback;
    if (source.meshletFlags & kMeshletOpaque) output.flags |= kGroupOpaque;
    if (source.meshletFlags & kMeshletMask) output.flags |= kGroupMask;
    if (source.meshletFlags & kMeshletBlend) output.flags |= kGroupBlend;
    if (source.meshletFlags & kMeshletTwoSided) output.flags |= kGroupTwoSided;
    GroupHeaderV5 header{};
    std::copy(group.sphere, group.sphere + 4, header.boundsSphere);
    std::copy(group.bboxMin, group.bboxMin + 3, header.bboxMin);
    std::copy(group.bboxMax, group.bboxMax + 3, header.bboxMax);
    header.parentError = group.parentError; header.meshletCount = std::uint16_t(meshletCount);
    header.lodLevel = group.lodLevel; header.vertexFormatId = vertexFormatId;
    header.meshletHeaderOffset = 64u; header.triangleDataOffset = triangleStart;
    header.vertexDataOffset = vertexStart; header.payloadBytes = payloadBytes;
    EncodeRecordV4(output.bytes.data(), header);
    std::uint32_t triangleCursor = triangleStart;
    std::uint32_t vertexCursor = vertexStart;
    for (std::uint32_t i = 0; i < meshletCount; ++i) {
        const auto id = group.meshletIds[i];
        const Meshlet& meshlet = meshlets[id];
        const auto& q = quantized[id];
        const auto& prov = provokingList[i];
        const bool useProv = embedOfflineProvoking && prov.valid;
        MeshletHeaderV5 meshletHeader{};
        meshletHeader.vertexCount = std::uint8_t(meshlet.vertices.size());
        meshletHeader.triangleCount = std::uint8_t(meshlet.triangles.size() / 3u);
        meshletHeader.vertexByteOffset = vertexCursor;
        meshletHeader.triangleByteOffset = triangleCursor;
        meshletHeader.refineGroupId = meshlet.refineGroupId == kInvalidId ? kInvalidId : oldToSerialized[meshlet.refineGroupId];
        meshletHeader.materialId = source.materialId;
        meshletHeader.flags = std::uint16_t(
            source.meshletFlags | (q.wide ? kMeshletV5WidePosition : 0u) | (useProv ? kMeshletV5Provoking8Bit : 0u));
        std::copy(meshlet.bboxMin, meshlet.bboxMin + 3, meshletHeader.bboxMin);
        std::copy(meshlet.bboxMax, meshlet.bboxMax + 3, meshletHeader.bboxMax);
        for (std::uint32_t axis = 0u; axis < 3u; ++axis) meshletHeader.positionOrigin[axis] = std::int32_t(q.origin[axis]);
        EncodeRecordV5(output.bytes.data() + 64u + i * layout_v5::meshletHeaderBytes, meshletHeader);
        if (useProv) {
            const std::uint32_t tCnt = meshletHeader.triangleCount;
            std::copy(prov.rotatedTriangles.begin(), prov.rotatedTriangles.end(), output.bytes.begin() + triangleCursor);
            std::uint32_t pCur = triangleCursor + AlignUp(tCnt * 3u, 4u);
            const std::uint32_t pHdr = std::uint32_t(prov.totalSlots) | (std::uint32_t(prov.clonedProvokingCount) << 16u);
            WriteU32(output.bytes, pCur, pHdr);
            pCur += 4u;
            const std::uint32_t secWords = (tCnt + 1u) >> 1u;
            for (std::uint32_t w = 0u; w < secWords; ++w) {
                const std::uint32_t t0 = w * 2u;
                const std::uint32_t t1 = t0 + 1u;
                const std::uint32_t lo = prov.provokingSecondary[t0];
                const std::uint32_t hi = t1 < tCnt ? prov.provokingSecondary[t1] : 0u;
                WriteU32(output.bytes, pCur, lo | (hi << 16u));
                pCur += 4u;
            }
            const std::uint32_t reorderWords = (std::uint32_t(prov.totalSlots) + 3u) >> 2u;
            for (std::uint32_t w = 0u; w < reorderWords; ++w) {
                const std::uint32_t idx = w * 4u;
                const std::uint32_t b0 = idx < prov.reorderTable.size() ? prov.reorderTable[idx] : 0u;
                const std::uint32_t b1 = idx + 1u < prov.reorderTable.size() ? prov.reorderTable[idx + 1u] : 0u;
                const std::uint32_t b2 = idx + 2u < prov.reorderTable.size() ? prov.reorderTable[idx + 2u] : 0u;
                const std::uint32_t b3 = idx + 3u < prov.reorderTable.size() ? prov.reorderTable[idx + 3u] : 0u;
                WriteU32(output.bytes, pCur, b0 | (b1 << 8u) | (b2 << 16u) | (b3 << 24u));
                pCur += 4u;
            }
            const std::uint32_t rotWords = (tCnt + 15u) >> 4u;
            for (std::uint32_t w = 0u; w < rotWords; ++w) {
                std::uint32_t word = 0u;
                for (std::uint32_t k = 0u; k < 16u; ++k) {
                    const std::uint32_t t = w * 16u + k;
                    if (t < tCnt) word |= (std::uint32_t(prov.rotations[t] & 3u) << (k * 2u));
                }
                WriteU32(output.bytes, pCur, word);
                pCur += 4u;
            }
            triangleCursor = pCur;
        } else {
            std::copy(meshlet.triangles.begin(), meshlet.triangles.end(), output.bytes.begin() + triangleCursor);
            triangleCursor += AlignUp(std::uint32_t(meshlet.triangles.size()), 4u);
        }
        if (meshlet.stablePrimitiveIds.size() != meshletHeader.triangleCount)
            throw std::runtime_error("Serialized meshlet lacks triangle identity");
        output.stablePrimitiveIds.insert(output.stablePrimitiveIds.end(),
            meshlet.stablePrimitiveIds.begin(), meshlet.stablePrimitiveIds.end());
        for (std::uint32_t local = 0u; local < meshlet.vertices.size(); ++local) {
            const auto vertex = meshlet.vertices[local];
            CanonicalVertex value = source.vertices[vertex];
            if (!meshlet.positions.empty()) std::copy_n(meshlet.positions[local].data(), 3u, value.position);
            const bool sourcePosition = std::memcmp(value.position, source.vertices[vertex].position, sizeof(value.position)) == 0;
            if (meshlet.refineGroupId == kInvalidId && !sourcePosition) throw std::runtime_error("Dilation changed an exact leaf");
            output.sourceVertexIds.push_back(sourcePosition ? vertex : kInvalidId);
            std::array<std::int64_t, 3> offset{};
            for (std::uint32_t axis = 0u; axis < 3u; ++axis) offset[axis] = q.lattice[local][axis] - q.origin[axis];
            PackVertexV5(output.bytes, vertexCursor, meshletHeader.vertexCount, local, value, offset, format, q.wide);
        }
        const auto vertexBytes = GeometryMeshletVertexBytesV5(meshletHeader.vertexCount, format, q.wide);
        evidence.serializedVertexBytes += vertexBytes;
        if (group.lodLevel == 0u) {
            evidence.leafVertices += meshletHeader.vertexCount;
            evidence.leafTriangles += meshletHeader.triangleCount;
        } else {
            evidence.parentVertices += meshletHeader.vertexCount;
            evidence.parentTriangles += meshletHeader.triangleCount;
        }
        vertexCursor += vertexBytes;
    }
    return output;
}

struct TriangleOccurrence {
    std::array<std::uint32_t, 3> key;
    std::uint32_t meshlet;
    std::uint32_t triangle;
};

std::array<std::uint32_t, 3> OrientedTriangle(std::uint32_t a, std::uint32_t b, std::uint32_t c) {
    return std::min({std::array<std::uint32_t, 3>{a, b, c}, {b, c, a}, {c, a, b}});
}

struct ClodOutput {
    const MaterialDomain& source;
    std::vector<std::array<float, 3>> positions;
    std::vector<Meshlet> meshlets;
    std::vector<Group> groups;
    std::vector<TriangleOccurrence> leaves;

    static int Append(void* opaque, clodGroup input, const clodCluster* clusters, std::size_t count) {
        auto& output = *static_cast<ClodOutput*>(opaque);
        if (input.depth < 0 || input.depth >= 255 || count == 0u || count > 128u || output.groups.size() >= 0x01000000u) {
            throw std::runtime_error("clod group exceeds product identity capacity");
        }
        Group group;
        group.id = std::uint32_t(output.groups.size());
        group.lodLevel = std::uint8_t(input.depth);
        group.parentError = input.simplified.error;
        std::copy_n(input.simplified.center, 3u, group.sphere);
        group.sphere[3] = std::nextafter(input.simplified.radius, kInfinity);
        std::fill_n(group.bboxMin, 3u, kInfinity);
        std::fill_n(group.bboxMax, 3u, -kInfinity);
        for (std::size_t i = 0u; i < count; ++i) {
            const auto& cluster = clusters[i];
            Meshlet meshlet;
            meshlet.vertices.resize(cluster.vertex_count);
            meshlet.triangles.resize(cluster.index_count);
            if (clodLocalIndices(meshlet.vertices.data(), meshlet.triangles.data(), cluster.indices, cluster.index_count) != cluster.vertex_count) {
                throw std::runtime_error("clod local indices disagree with vertex count");
            }
            meshlet.groupId = group.id;
            meshlet.refineGroupId = cluster.refined < 0 ? kInvalidId : std::uint32_t(cluster.refined);
            ComputeBounds(output.source, meshlet, output.positions);
            if (!output.positions.empty()) {
                meshlet.positions.reserve(meshlet.vertices.size());
                for (auto vertex : meshlet.vertices) meshlet.positions.push_back(output.positions[vertex]);
            }
            // Keep the donor's support/error untouched. Dilation is already
            // reflected by ComputeBounds; render AABBs never include fine LODs.
            MergeAabb(group.bboxMin, group.bboxMax, meshlet.bboxMin, meshlet.bboxMax, group.bboxMin, group.bboxMax);
            const auto id = std::uint32_t(output.meshlets.size());
            meshlet.stablePrimitiveIds.resize(cluster.index_count / 3u, kInvalidId);
            if (cluster.refined < 0) {
                for (std::uint32_t t = 0u; t < cluster.index_count / 3u; ++t) {
                    const auto at = t * 3u;
                    output.leaves.push_back({OrientedTriangle(cluster.indices[at], cluster.indices[at + 1u], cluster.indices[at + 2u]), id, t});
                }
            }
            group.meshletIds.push_back(id);
            output.meshlets.push_back(std::move(meshlet));
        }
        output.groups.push_back(std::move(group));
        return int(output.groups.size() - 1u);
    }
};

// Locks are input semantics; clod adds its changing inter-partition locks.
// Keep real contacts, non-manifold hazards and authored hard seams. Natural
// two-sided open contours must remain simplifiable for boundary-area dilation.
std::vector<unsigned char> SourceLocks(const MaterialDomain& source, CookEvidenceV4& evidence) {
    std::vector<unsigned int> remap(source.vertices.size());
    meshopt_generatePositionRemap(remap.data(), source.vertices.front().position, source.vertices.size(), sizeof(CanonicalVertex));
    std::vector<unsigned char> locks(source.vertices.size(), 0u);
    std::vector<std::array<unsigned int, 3>> edges;
    edges.reserve(source.indices.size());
    for (std::size_t i = 0u; i < source.indices.size(); i += 3u) {
        for (unsigned j = 0u; j < 3u; ++j) {
            auto a = remap[source.indices[i + j]], b = remap[source.indices[i + (j + 1u) % 3u]];
            const auto direction = unsigned(a < b);
            if (a > b) std::swap(a, b);
            edges.push_back({a, b, direction});
        }
    }
    std::sort(edges.begin(), edges.end());
    for (std::size_t i = 0u; i < edges.size();) {
        std::size_t end = i + 1u;
        while (end < edges.size() && edges[end][0] == edges[i][0] && edges[end][1] == edges[i][1]) ++end;
        const auto count = end - i;
        // The donor preserves geometric borders with its constrained edge
        // collapses. A natural open contour is not a cross-domain attachment;
        // only independently cooked spatial cuts require a position lock.
        const bool naturalOpen = count == 1u && !source.preserveOpenBoundary;
        if (count == 1u) evidence.sourceOpenEdges++;
        else if (count != 2u) evidence.sourceNonManifoldEdges++;
        else if (edges[i][2] == edges[i + 1u][2]) evidence.sourceConflictingEdges++;
        if ((!naturalOpen && count != 2u) || edges[i][0] == edges[i][1] ||
            (count == 2u && edges[i][2] == edges[i + 1u][2])) {
            locks[edges[i][0]] |= meshopt_SimplifyVertex_Lock;
            locks[edges[i][1]] |= meshopt_SimplifyVertex_Lock;
        }
        i = end;
    }
    for (std::size_t i = 0u; i < remap.size(); ++i) {
        if (!source.boundaryLocks.empty() && source.boundaryLocks.at(i)) locks[remap[i]] |= meshopt_SimplifyVertex_Lock;
        const auto& a = source.vertices[i];
        const auto& b = source.vertices[remap[i]];
        // Normal discontinuities use donor Protect below, not position Lock.
        if ((source.attributeMask & kAttributeTangent) && a.tangent[3] != b.tangent[3]) {
            locks[remap[i]] |= meshopt_SimplifyVertex_Lock;
        }
    }
    for (std::size_t i = 0u; i < remap.size(); ++i) locks[i] = locks[remap[i]];
    return locks;
}

/** Per-group transition measurements of a border-dilated domain. Each group
 * reads only immutable clod output, so groups are measured independently. */
struct DilationTransition {
    double displacementSquared = 0.0; // coarse vertex vs its fine snapshot
    double coverage = 0.0;            // certified fine->coarse bound (certified profile only)
    double fineArea = 0.0;            // sum of fine triangle areas (m^2)
    double coarseArea = 0.0;          // sum of coarse triangle areas (m^2)
};

double MeshletTriangleAreaSum(const Meshlet& meshlet) {
    double area = 0.0;
    const std::size_t triCount = meshlet.triangles.size() / 3u;
    for (std::size_t t = 0u; t < triCount; ++t) {
        const auto& p0 = meshlet.positions[meshlet.triangles[t * 3u + 0u]];
        const auto& p1 = meshlet.positions[meshlet.triangles[t * 3u + 1u]];
        const auto& p2 = meshlet.positions[meshlet.triangles[t * 3u + 2u]];
        const double ux = double(p1[0]) - double(p0[0]);
        const double uy = double(p1[1]) - double(p0[1]);
        const double uz = double(p1[2]) - double(p0[2]);
        const double vx = double(p2[0]) - double(p0[0]);
        const double vy = double(p2[1]) - double(p0[1]);
        const double vz = double(p2[2]) - double(p0[2]);
        const double cx = uy * vz - uz * vy;
        const double cy = uz * vx - ux * vz;
        const double cz = ux * vy - uy * vx;
        area += 0.5 * std::sqrt(cx * cx + cy * cy + cz * cz);
    }
    return area;
}

DilationTransition MeasureDilationTransition(const Group& group, const std::vector<Meshlet>& meshlets,
    const std::vector<std::uint32_t>& coarse, bool certified) {
    struct IndexedPosition {
        std::uint32_t vertex;
        std::array<float, 3> position;
    };
    DilationTransition result;
    std::vector<IndexedPosition> finePositions;
    for (const auto meshletId : group.meshletIds) {
        const auto& meshlet = meshlets[meshletId];
        result.fineArea += MeshletTriangleAreaSum(meshlet);
        for (std::size_t local = 0u; local < meshlet.vertices.size(); ++local) {
            finePositions.push_back({meshlet.vertices[local], meshlet.positions[local]});
        }
    }
    std::sort(finePositions.begin(), finePositions.end(), [](const auto& a, const auto& b) {
        return a.vertex < b.vertex;
    });
    for (const auto meshletId : coarse) {
        const auto& meshlet = meshlets[meshletId];
        result.coarseArea += MeshletTriangleAreaSum(meshlet);
        for (std::size_t local = 0u; local < meshlet.vertices.size(); ++local) {
            const auto vertex = meshlet.vertices[local];
            const auto first = std::lower_bound(finePositions.begin(), finePositions.end(), vertex,
                [](const auto& point, auto key) { return point.vertex < key; });
            if (first == finePositions.end() || first->vertex != vertex)
                throw std::runtime_error("Coarse dilation vertex has no fine snapshot witness");
            // A shared wedge can occur in several fine meshlets. Keep
            // every occurrence; no arbitrary last-writer position.
            for (auto at = first; at != finePositions.end() && at->vertex == vertex; ++at) {
                double squared = 0.0;
                for (unsigned axis = 0u; axis < 3u; ++axis) {
                    const double delta = double(meshlet.positions[local][axis]) - at->position[axis];
                    squared += delta * delta;
                }
                result.displacementSquared = std::max(result.displacementSquared, squared);
            }
        }
    }
    if (!certified) return result;
    // Quadric error is an appearance metric, not a Hausdorff bound.
    // Certify the directed fine-surface -> coarse-surface transition
    // separately, using the real post-dilation snapshots. This adds
    // geometric coverage to, rather than replacing, attribute error.
    const auto triangleAt = [](const Meshlet& meshlet, std::size_t triangle) {
        coverage::Triangle triangleOut;
        for (unsigned corner = 0u; corner < 3u; ++corner) {
            const auto& p = meshlet.positions[meshlet.triangles[triangle * 3u + corner]];
            triangleOut[corner] = {p[0], p[1], p[2]};
        }
        return triangleOut;
    };
    std::vector<coverage::Triangle> coarseTriangles;
    for (const auto meshletId : coarse) {
        const auto& meshlet = meshlets[meshletId];
        for (std::size_t t = 0u; t < meshlet.triangles.size() / 3u; ++t)
            coarseTriangles.push_back(triangleAt(meshlet, t));
    }
    coverage::Surface coarseSurface;
    coarseSurface.Reset(coarseTriangles);
    const double tolerance = group.parentError;
    for (const auto meshletId : group.meshletIds) {
        const auto& meshlet = meshlets[meshletId];
        for (std::size_t t = 0u; t < meshlet.triangles.size() / 3u; ++t) {
            const auto fine = triangleAt(meshlet, t);
            const double bound = coarseSurface.TriangleUpperBound(fine, tolerance);
            double magnitude = 0.0;
            for (const auto& p : fine) for (const auto v : p) magnitude = std::max(magnitude, std::abs(v));
            result.coverage = std::max(result.coverage,
                bound + (magnitude + bound) * (64.0 * std::numeric_limits<double>::epsilon()));
        }
    }
    return result;
}

DomainProduct CookDomain(const MaterialDomain& source, const GeometryCookRecipeV4& recipe,
    const GeometryCookExecutionV4& execution, CookEvidenceV4& evidence) {
    const bool certified = UsesCertifiedCoverage(recipe);
    auto phaseStart = std::chrono::steady_clock::now();
    const auto phaseMs = [&]() {
        const auto now = std::chrono::steady_clock::now();
        const auto elapsed = std::chrono::duration<double, std::milli>(now - phaseStart).count();
        phaseStart = now;
        return elapsed;
    };
    ClodOutput output{source, {}, {}, {}, {}};
    const bool twoSided = (source.meshletFlags & kMeshletTwoSided) != 0u;
    const bool cutout = (source.meshletFlags & (kMeshletMask | kMeshletBlend)) != 0u;
    // G2: ALL cutout (kMeshletMask / kMeshletBlend) domains — both single-sided and two-sided —
    // require border dilation + projected coverage-area preservation so distant foliage cards
    // maintain 0.95-1.05x energy instead of collapsing under quadric simplification.
    const bool dilate = cutout || (twoSided && recipe.borderDilation == kBorderDilationTwoSidedV1);
    if (dilate) {
        output.positions.reserve(source.vertices.size());
        for (const auto& v : source.vertices) output.positions.push_back({v.position[0], v.position[1], v.position[2]});
    }
    auto locks = SourceLocks(source, evidence);
    evidence.sourceLockedVertices += std::count_if(locks.begin(), locks.end(), [](auto v) { return (v & meshopt_SimplifyVertex_Lock) != 0; });
    evidence.sourceContactVertices += std::count(source.boundaryLocks.begin(), source.boundaryLocks.end(), 1u);
    evidence.lockWallMilliseconds += phaseMs();
    std::vector<float> attributes;
    std::vector<float> weights{0.5f, 0.5f, 0.5f};
    if (source.attributeMask & kAttributeTangent) weights.insert(weights.end(), {0.5f, 0.5f, 0.5f, 0.5f});
    if (source.attributeMask & kAttributeUv0) weights.insert(weights.end(), source.uvWeights, source.uvWeights + 2u);
    if (source.attributeMask & kAttributeUv1) weights.insert(weights.end(), source.uvWeights + 2u, source.uvWeights + 4u);
    if (source.attributeMask & kAttributeColor) weights.insert(weights.end(), 4u, 0.05f);
    attributes.reserve(source.vertices.size() * weights.size());
    for (const auto& vertex : source.vertices) {
        attributes.insert(attributes.end(), vertex.normal, vertex.normal + 3u);
        if (source.attributeMask & kAttributeTangent) attributes.insert(attributes.end(), vertex.tangent, vertex.tangent + 4u);
        if (source.attributeMask & kAttributeUv0) attributes.insert(attributes.end(), vertex.uv0, vertex.uv0 + 2u);
        if (source.attributeMask & kAttributeUv1) attributes.insert(attributes.end(), vertex.uv1, vertex.uv1 + 2u);
        if (source.attributeMask & kAttributeColor) attributes.insert(attributes.end(), vertex.color, vertex.color + 4u);
    }
    clodMesh mesh{};
    mesh.indices = source.indices.data(); mesh.index_count = source.indices.size();
    mesh.vertex_count = source.vertices.size();
    mesh.vertex_positions = dilate ? output.positions.front().data() : source.vertices.front().position;
    mesh.vertex_positions_stride = dilate ? sizeof(std::array<float, 3>) : sizeof(CanonicalVertex);
    mesh.vertex_attributes = attributes.data(); mesh.vertex_attributes_stride = weights.size() * sizeof(float);
    mesh.attribute_weights = weights.data(); mesh.attribute_count = weights.size();
    // Protect authored discontinuities, independently of soft metric weights.
    // Generated normals remain in the 0.5 metric and in the shaded product.
    const auto authored = source.attributeMask & ~source.generatedAttributeMask;
    unsigned attributeCursor = 0u;
    const auto protect = [&](unsigned bit, unsigned width) {
        if (authored & bit) mesh.attribute_protect_mask |= ((1u << width) - 1u) << attributeCursor;
        attributeCursor += width;
    };
    protect(kAttributeNormal, 3u);
    if (source.attributeMask & kAttributeTangent) protect(kAttributeTangent, 4u);
    if (source.attributeMask & kAttributeUv0) protect(kAttributeUv0, 2u);
    if (source.attributeMask & kAttributeUv1) protect(kAttributeUv1, 2u);
    if (source.attributeMask & kAttributeColor) protect(kAttributeColor, 4u);
    mesh.vertex_lock = locks.data();
    auto config = clodDefaultConfig(recipe.meshletMaxTriangles);
    config.max_vertices = recipe.meshletMaxVertices; config.min_triangles = recipe.meshletMinTriangles;
    config.partition_size = recipe.groupTargetMeshlets; config.cluster_split_factor = recipe.clusterSplitFactor;
    config.partition_sort = true;
    config.optimize_clusters_level = 3;
    config.simplify_ratio = recipe.simplifyTargetRatio; config.simplify_threshold = recipe.simplifyFailureRatio;
    config.simplify_permissive = recipe.simplifyPermissive;
    config.simplify_error_merge_previous = 1.0f;
    // Certified: a second simplification acts on the previous approximation.
    // Retaining only max(previous,current) loses successive contour
    // displacement, so use the donor's additive propagation profile
    // (triangle-inequality envelope). Max error keeps max(previous,current).
    config.simplify_error_merge_additive = certified ? 1.0f : 0.0f;
    config.simplify_fallback_sloppy = false;
    config.simplify_preserve_folds = true; config.simplify_error_clamped = true;
    config.simplify_dilate_borders = dilate;
    clodBuild(config, mesh, &output, ClodOutput::Append);
    evidence.clodWallMilliseconds += phaseMs();
    auto& groups = output.groups;
    auto& meshlets = output.meshlets;
    if (dilate) {
        // The donor reports the group before dilateBorders relocates vertices.
        // It expands the following render sphere, but not that already emitted
        // transition's error. Include actual displacement from immutable source
        // positions; this bounds cumulative dilation, including earlier levels.
        // No source/Exact vertex or leaf is moved by this accounting step.
        std::vector<double> dilationSquared(groups.size(), 0.0);
        for (const auto& meshlet : meshlets) {
            if (meshlet.refineGroupId == kInvalidId) continue;
            double squared = 0.0;
            for (std::size_t local = 0u; local < meshlet.positions.size(); ++local) {
                const auto& original = source.vertices[meshlet.vertices[local]];
                const auto& position = meshlet.positions[local];
                const double dx = double(position[0]) - original.position[0];
                const double dy = double(position[1]) - original.position[1];
                const double dz = double(position[2]) - original.position[2];
                squared = std::max(squared, dx * dx + dy * dy + dz * dz);
            }
            dilationSquared.at(meshlet.refineGroupId) =
                std::max(dilationSquared.at(meshlet.refineGroupId), squared);
        }
        // A source-to-current offset is not an additive transition bound:
        // successive dilations may cancel at one surviving vertex, while a
        // different vertex carries the previous transition's worst error.
        // Measure each displacement against the actual fine snapshot, then
        // carry the correction along the same fine-first DAG as donor error.
        std::vector<std::vector<std::uint32_t>> coarse(groups.size());
        for (std::uint32_t id = 0u; id < meshlets.size(); ++id) {
            const auto fine = meshlets[id].refineGroupId;
            if (fine != kInvalidId) coarse.at(fine).push_back(id);
        }
        // Measurements are independent per group (see MeasureDilationTransition).
        std::vector<DilationTransition> transitions(groups.size());
        ParallelFor(groups.size(), execution.threads, [&](std::size_t id) {
            if (groups[id].parentError == FLT_MAX) return;
            transitions[id] = MeasureDilationTransition(groups[id], meshlets, coarse[id], certified);
        });
        // Propagation is fine-first and serial; it only combines scalars.
        std::vector<double> corrections(groups.size(), 0.0);
        std::vector<double> coverageErrors(groups.size(), 0.0);
        std::vector<double> propagated(groups.size(), 0.0);
        std::vector<double> areaRetentionMin(groups.size(), 1.0);
        std::vector<double> areaRetentionMax(groups.size(), 1.0);
        for (std::size_t id = 0u; id < groups.size(); ++id) {
            auto& group = groups[id];
            if (group.parentError == FLT_MAX) continue;
            double previousCorrection = 0.0;
            double previousCoverageError = 0.0;
            double previousError = 0.0;
            double inheritedMinRetention = 1.0;
            double inheritedMaxRetention = 1.0;
            for (const auto meshletId : group.meshletIds) {
                const auto fine = meshlets[meshletId].refineGroupId;
                if (fine != kInvalidId) {
                    if (fine >= id) throw std::runtime_error("clod error propagation requires fine-first output");
                    previousCorrection = std::max(previousCorrection, corrections[fine]);
                    previousCoverageError = std::max(previousCoverageError, coverageErrors[fine]);
                    previousError = std::max(previousError, propagated[fine]);
                    inheritedMinRetention = std::min(inheritedMinRetention, areaRetentionMin[fine]);
                    inheritedMaxRetention = std::max(inheritedMaxRetention, areaRetentionMax[fine]);
                }
            }
            // G2 MASK coverage preservation: track cumulative projected surface-area retention
            // along the fine-first DAG. Whenever cumulative retention leaves [0.97, 1.05] (strictly
            // inside the 0.95-1.05x energy gate), convert excess fractional area deficit/surplus
            // to equivalent linear world-meter error sqrt(excessFraction * fineArea) so runtime SSE
            // holds the finer LOD until the missing/excess coverage projects below 1 px^2.
            double coverageAreaError = 0.0;
            if (cutout && transitions[id].fineArea > 1e-12) {
                const double stepRatio = transitions[id].coarseArea / transitions[id].fineArea;
                const double cumMin = inheritedMinRetention * std::min(1.0, stepRatio);
                const double cumMax = inheritedMaxRetention * std::max(1.0, stepRatio);
                areaRetentionMin[id] = cumMin;
                areaRetentionMax[id] = cumMax;
                const double underExcess = std::max(0.0, 0.97 - cumMin);
                const double overExcess = std::max(0.0, cumMax - 1.05);
                coverageAreaError = std::sqrt(std::max(underExcess, overExcess) * transitions[id].fineArea);
            }
            const double displacement = std::sqrt(transitions[id].displacementSquared);
            double error = 0.0;
            if (certified) {
                corrections[id] = std::max(previousCorrection + displacement, std::sqrt(dilationSquared[id]));
                coverageErrors[id] = previousCoverageError + transitions[id].coverage;
                error = std::max({double(group.parentError) + corrections[id], coverageErrors[id], coverageAreaError});
            } else {
                error = std::max({
                    double(group.parentError),
                    previousError,
                    displacement,
                    std::sqrt(dilationSquared[id]),
                    coverageAreaError
                });
            }
            propagated[id] = error;
            group.parentError = std::nextafter(float(error), kInfinity);
        }
    }
    evidence.coverageWallMilliseconds += phaseMs();
    if (execution.terminalCapture) {
        // Terminal clusters as rendered: dilated positions, source attributes, own error.
        TerminalDomainCaptureV5 capture;
        capture.meshletFlags = source.meshletFlags;
        capture.attributeMask = source.attributeMask;
        for (const auto& group : groups) {
            if (group.parentError != FLT_MAX) continue;
            for (const auto meshletId : group.meshletIds) {
                const auto& meshlet = meshlets[meshletId];
                TerminalClusterV5 cluster;
                cluster.vertices.reserve(meshlet.vertices.size());
                for (std::size_t local = 0u; local < meshlet.vertices.size(); ++local) {
                    CanonicalVertex vertex = source.vertices[meshlet.vertices[local]];
                    if (!meshlet.positions.empty()) std::copy_n(meshlet.positions[local].data(), 3u, vertex.position);
                    cluster.vertices.push_back(vertex);
                }
                cluster.indices.assign(meshlet.triangles.begin(), meshlet.triangles.end());
                cluster.ownError = meshlet.refineGroupId == kInvalidId ? 0.0f : groups[meshlet.refineGroupId].parentError;
                capture.maxOwnError = std::max(capture.maxOwnError, cluster.ownError);
                capture.clusters.push_back(std::move(cluster));
            }
        }
        execution.terminalCapture->push_back(std::move(capture));
    }
    std::vector<TriangleOccurrence> sourceTriangles;
    sourceTriangles.reserve(source.indices.size() / 3u);
    for (std::uint32_t i = 0u; i < source.indices.size() / 3u; ++i) {
        sourceTriangles.push_back({OrientedTriangle(source.indices[i * 3u], source.indices[i * 3u + 1u], source.indices[i * 3u + 2u]), 0u, i});
    }
    const auto compare = [](const TriangleOccurrence& a, const TriangleOccurrence& b) {
        if (a.key != b.key) return a.key < b.key;
        if (a.meshlet != b.meshlet) return a.meshlet < b.meshlet;
        return a.triangle < b.triangle;
    };
    std::sort(sourceTriangles.begin(), sourceTriangles.end(), compare);
    std::sort(output.leaves.begin(), output.leaves.end(), compare);
    if (output.leaves.size() != sourceTriangles.size()) throw std::runtime_error("clod lost source triangle occurrences");
    for (std::size_t i = 0u; i < sourceTriangles.size(); ++i) {
        const auto& leaf = output.leaves[i];
        if (leaf.key != sourceTriangles[i].key) throw std::runtime_error("clod changed a source oriented triangle");
        auto& meshlet = meshlets[leaf.meshlet];
        const auto primitive = sourceTriangles[i].triangle;
        meshlet.stablePrimitiveIds[leaf.triangle] = primitive;
        // clod may cyclically rotate a triangle. Restore the source corner
        // order before publishing exact barycentric/vertex correspondence.
        for (unsigned corner = 0u; corner < 3u; ++corner) {
            const auto vertex = source.indices[primitive * 3u + corner];
            const auto found = std::find(meshlet.vertices.begin(), meshlet.vertices.end(), vertex);
            if (found == meshlet.vertices.end()) throw std::runtime_error("Exact leaf corner disappeared");
            meshlet.triangles[leaf.triangle * 3u + corner] = std::uint8_t(found - meshlet.vertices.begin());
        }
    }
    ValidateLodBuild(groups, meshlets);
    evidence.identityWallMilliseconds += phaseMs();
    const bool quantize = UsesQuantizedPositions(recipe);
    DomainProduct product;
    std::vector<QuantizedMeshletV5> quantized;
    if (quantize) {
        quantized = QuantizeDomainV5(source, groups, meshlets, recipe.positionStepLog2, product.maxQuantizationError);
        product.wideMeshlets = std::uint32_t(std::count_if(quantized.begin(), quantized.end(), [](const auto& q) { return q.wide; }));
    }
    std::vector<std::uint32_t> order(groups.size()); std::iota(order.begin(), order.end(), 0u);
    std::stable_sort(order.begin(), order.end(), [&](std::uint32_t a, std::uint32_t b) {
        return groups[a].lodLevel != groups[b].lodLevel ? groups[a].lodLevel > groups[b].lodLevel : a < b;
    });
    std::vector<std::uint32_t> oldToSerialized(groups.size());
    for (std::uint32_t i = 0u; i < order.size(); ++i) oldToSerialized[order[i]] = i;
    const auto liveMask = std::uint16_t(source.attributeMask & source.emissionMask);
    const bool exactSigns = (liveMask & kAttributeTangent) && std::all_of(source.vertices.begin(), source.vertices.end(),
        [](const auto& vertex) { return vertex.tangent[3] == -1.0f || vertex.tangent[3] == 1.0f; });
    product.vertexFormat = MakeVertexFormat(liveMask);
    if (exactSigns) {
        product.vertexFormat.tangentSignEncoding = 1u;
        product.vertexFormat.streamBytesPerVertex -= 2u;
    }
    if (quantize)
        product.vertexFormatV5 = GeometryVertexFormatV5(liveMask, (liveMask & kAttributeTangent) ? (exactSigns ? 1u : 2u) : 0u,
                                                        std::int8_t(recipe.positionStepLog2));
    std::vector<std::uint8_t> hasCoarseParent(groups.size(), 0u);
    std::uint32_t leafCount = 0u, nextPrimitive = std::uint32_t(source.indices.size() / 3u);
    for (auto& meshlet : meshlets) {
        if (meshlet.refineGroupId == kInvalidId) { ++leafCount; continue; }
        hasCoarseParent[meshlet.refineGroupId] = 1u;
        for (auto& primitive : meshlet.stablePrimitiveIds) {
            if (nextPrimitive == kInvalidId) throw std::runtime_error("Query primitive identity exhausted");
            primitive = nextPrimitive++;
        }
    }
    for (const auto oldId : order) {
        auto serialized = quantize
            ? SerializeGroupV5(source, groups[oldId], meshlets, quantized, oldToSerialized, 0u, product.vertexFormatV5, evidence)
            : SerializeGroup(source, groups[oldId], meshlets, oldToSerialized, 0u, product.vertexFormat, evidence);
        serialized.localStableId = oldToSerialized[oldId];
        if (!hasCoarseParent[oldId]) {
            serialized.flags |= kGroupBootstrap;
            evidence.terminalGroups++;
            evidence.terminalPayloadBytes += serialized.bytes.size();
        }
        product.groups.push_back(std::move(serialized));
    }
    product.hierarchy = BuildGeometryHierarchy(groups, oldToSerialized, product.rootNode);
    product.leafMeshlets = leafCount; product.totalMeshlets = std::uint32_t(meshlets.size());
    evidence.groupSerializationMilliseconds += phaseMs();
    return product;
}

void PatchGroupIds(SerializedGroupV4& group, std::uint32_t groupBase, std::uint8_t vertexFormatId) {
    GroupHeaderV4 header{}; DecodeRecordV4(group.bytes.data(), &header);
    header.vertexFormatId = vertexFormatId; EncodeRecordV4(group.bytes.data(), header);
    for (std::uint32_t i = 0; i < header.meshletCount; ++i) {
        std::uint8_t* address = group.bytes.data() + header.meshletHeaderOffset + i * sizeof(MeshletHeaderV4);
        MeshletHeaderV4 meshlet{}; DecodeRecordV4(address, &meshlet);
        if (meshlet.refineGroupId != kInvalidId) meshlet.refineGroupId += groupBase;
        EncodeRecordV4(address, meshlet);
    }
}

void PatchGroupIdsV5(SerializedGroupV4& group, std::uint32_t groupBase, std::uint8_t vertexFormatId) {
    GroupHeaderV5 header{}; DecodeRecordV4(group.bytes.data(), &header);
    header.vertexFormatId = vertexFormatId; EncodeRecordV4(group.bytes.data(), header);
    for (std::uint32_t i = 0; i < header.meshletCount; ++i) {
        std::uint8_t* address = group.bytes.data() + header.meshletHeaderOffset + i * layout_v5::meshletHeaderBytes;
        MeshletHeaderV5 meshlet{}; DecodeRecordV5(address, &meshlet);
        if (meshlet.refineGroupId != kInvalidId) meshlet.refineGroupId += groupBase;
        EncodeRecordV5(address, meshlet);
    }
}

}  // namespace

namespace {

/** Shared asset loop of the V4 and V5 cooks; only serialization differs (CookDomain). */
template <typename Output>
Output CookGeometryAssetImpl(
    const CanonicalGeometryAsset& source, const GeometryCookRecipeV4& recipe,
    CookEvidenceV4& evidence, const GeometryCookExecutionV4& execution) {
    constexpr bool kV5 = std::is_same_v<Output, CookedAssetV5>;
    ValidateRecipe(recipe);
    if (UsesQuantizedPositions(recipe) != kV5)
        throw std::runtime_error(kV5 ? "ABI V5 cook requires the quantized position profile" : "ABI V4 cook cannot write quantized positions");
    const auto started = std::chrono::steady_clock::now();
    Output output;
    if constexpr (kV5) output.positionStepLog2 = recipe.positionStepLog2;
    Sha256Builder identity;
    identity.Add("OEG3", 4u); identity.Add(source.sourceHash.data(), source.sourceHash.size());
    const Hash256 recipeHash = Sha256(CanonicalRecipeJson(recipe));
    output.recipeHash = recipeHash;
    identity.Add(recipeHash.data(), recipeHash.size()); output.assetId = identity.Finish();
    std::copy(source.boundsSphere, source.boundsSphere + 4, output.boundsSphere);
    std::copy(source.boundsMin, source.boundsMin + 3, output.boundsMin);
    std::copy(source.boundsMax, source.boundsMax + 3, output.boundsMax);
    std::uint32_t primitiveBase = 0u;
    std::uint64_t sourcePrimitiveCount = 0u;
    for (const auto& domain : source.domains) {
        sourcePrimitiveCount += domain.indices.size() / 3u;
    }
    if (sourcePrimitiveCount >= kInvalidId) {
        throw std::runtime_error("Query source primitive domain exceeds u32");
    }
    std::uint32_t nextCoarsePrimitive = std::uint32_t(sourcePrimitiveCount);
    std::uint32_t vertexBase = 0u;
    for (const MaterialDomain& domain : source.domains) {
        const auto surfaceDomainBase = output.sourceTriangleCount;
        const auto triangleCount = domain.indices.size() / 3u;
        if (triangleCount > std::uint64_t(UINT32_MAX) - surfaceDomainBase)
            throw std::runtime_error("Source primitive identity exceeds u32 capacity");
        output.sourceTriangleCount += std::uint32_t(triangleCount);
        evidence.uniqueReferencedVertexBytes += domain.vertices.size() * sizeof(CanonicalVertex);
        evidence.sourceCanonicalVertices += domain.vertices.size();
        evidence.sourceTriangles += triangleCount;
        DomainProduct product = CookDomain(domain, recipe, execution, evidence);
        // Asset culling must enclose relocated parent geometry as well as leaves.
        for (const auto& serialized : product.groups) {
            GroupHeaderV4 header{}; DecodeRecordV4(serialized.bytes.data(), &header);
            MergeSphere(output.boundsSphere, header.boundsSphere, output.boundsSphere);
            MergeAabb(output.boundsMin, output.boundsMax, header.bboxMin, header.bboxMax, output.boundsMin, output.boundsMax);
        }
        const std::uint32_t groupBase = std::uint32_t(output.groups.size());
        const std::uint32_t nodeBase = std::uint32_t(output.hierarchy.size());
        const std::uint8_t formatId = std::uint8_t(output.vertexFormats.size());
        if (formatId == 0xffu) throw std::runtime_error("asset requires too many vertex formats");
        if constexpr (kV5) {
            output.vertexFormats.push_back(product.vertexFormatV5);
            output.wideMeshlets += product.wideMeshlets;
            output.maxQuantizationError = std::max(output.maxQuantizationError, product.maxQuantizationError);
        } else {
            output.vertexFormats.push_back(product.vertexFormat);
        }
        for (SerializedGroupV4& group : product.groups) {
            for (auto& primitive : group.stablePrimitiveIds) {
                if (primitive < triangleCount) {
                    primitive += primitiveBase;
                } else {
                    if (nextCoarsePrimitive == kInvalidId) {
                        throw std::runtime_error("Query primitive identity exhausted");
                    }
                    primitive = nextCoarsePrimitive++;
                }
            }
            for (auto& vertex : group.sourceVertexIds) {
                // Coarse dilation may relocate a source-indexed vertex. Query4
                // already represents such non-exact correspondence as invalid.
                if (vertex == kInvalidId) continue;
                if (vertex >= domain.vertices.size()) {
                    throw std::runtime_error("clod returned a vertex outside the exact source domain");
                } else {
                    if (vertex >= kInvalidId - vertexBase)
                        throw std::runtime_error("Query source vertex identity exhausted");
                    vertex += vertexBase;
                }
            }
            if constexpr (kV5) PatchGroupIdsV5(group, groupBase, formatId);
            else PatchGroupIds(group, groupBase, formatId);
            output.groups.push_back(std::move(group));
        }
        for (GeometryHierarchyNodeV4 node : product.hierarchy) {
            if (IsGroupLeafV4(node.packedNodeData)) {
                const std::uint32_t group = (node.packedNodeData >> 1u) & 0x00ffffffu;
                const std::uint32_t count = ((node.packedNodeData >> 25u) & 0x7fu) + 1u;
                node.packedNodeData = PackGroupLeafV4(groupBase + group, count);
            } else {
                const std::uint32_t child = (node.packedNodeData >> 1u) & 0x07ffffffu;
                const std::uint32_t count = (node.packedNodeData >> 28u) & 0x0fu;
                node.packedNodeData = PackInternalNodeV4(nodeBase + child, count);
            }
            output.hierarchy.push_back(node);
        }
        output.rootNodeIndices.push_back(nodeBase + product.rootNode);
        output.leafMeshletCount += product.leafMeshlets;
        output.totalMeshletCount += product.totalMeshlets;
        primitiveBase += std::uint32_t(triangleCount);
        if (domain.vertices.size() >= kInvalidId - vertexBase)
            throw std::runtime_error("Query source vertex domain exceeds u32");
        vertexBase += std::uint32_t(domain.vertices.size());
    }
    evidence.leafMeshlets += output.leafMeshletCount;
    evidence.parentMeshlets += output.totalMeshletCount - output.leafMeshletCount;
    evidence.groups += output.groups.size();
    evidence.hierarchyNodes += output.hierarchy.size();
    evidence.hierarchyBytes += output.hierarchy.size() * sizeof(GeometryHierarchyNodeV4);
    evidence.vertexDuplicationRatio = evidence.uniqueReferencedVertexBytes == 0u ? 0.0 :
        double(evidence.serializedVertexBytes) / double(evidence.uniqueReferencedVertexBytes);
    evidence.cookWallMilliseconds += std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
    return output;
}

}  // namespace

CookedAssetV4 CookGeometryAssetV4(
    const CanonicalGeometryAsset& source, const GeometryCookRecipeV4& recipe,
    CookEvidenceV4& evidence, const GeometryCookExecutionV4& execution) {
    return CookGeometryAssetImpl<CookedAssetV4>(source, recipe, evidence, execution);
}

CookedAssetV5 CookGeometryAssetV5(
    const CanonicalGeometryAsset& source, const GeometryCookRecipeV4& recipe,
    CookEvidenceV4& evidence, const GeometryCookExecutionV4& execution) {
    return CookGeometryAssetImpl<CookedAssetV5>(source, recipe, evidence, execution);
}

// Vegetation coarse layer (§5.6). Same loop as clodBuild (vendor/meshoptimizer/clusterlod.h,
// MIT, revision in source.json), except for level 0: the caller's clusters are every part
// instance's terminal clusters (error E_proxy, instance ordinal encoded as refined <= -2); they
// are partitioned by whole instance, simplified (first ratio, patches 1/8) and emitted only as
// PART_PROXY groups without clusters (M1-4b), so storage starts at level 1.
// Sloppy fallback is enabled so disconnected foliage always reaches a single root cluster.
void BuildCoarseClusterLodV5(const CoarseLodInputV5& input, const GeometryCookRecipeV4& recipe, CoarseLodOutputV5& output) {
    using namespace clod;
    const MaterialDomain& source = *input.mesh;
    if (input.clusters.empty() || source.vertices.empty()) throw std::runtime_error("Coarse layer has no level-0 clusters");
    std::vector<float> weights{0.5f, 0.5f, 0.5f};
    if (source.attributeMask & kAttributeTangent) weights.insert(weights.end(), {0.5f, 0.5f, 0.5f, 0.5f});
    if (source.attributeMask & kAttributeUv0) weights.insert(weights.end(), source.uvWeights, source.uvWeights + 2u);
    if (source.attributeMask & kAttributeUv1) weights.insert(weights.end(), source.uvWeights + 2u, source.uvWeights + 4u);
    if (source.attributeMask & kAttributeColor) weights.insert(weights.end(), 4u, 0.05f);
    std::vector<float> attributes;
    attributes.reserve(source.vertices.size() * weights.size());
    for (const auto& vertex : source.vertices) {
        attributes.insert(attributes.end(), vertex.normal, vertex.normal + 3u);
        if (source.attributeMask & kAttributeTangent) attributes.insert(attributes.end(), vertex.tangent, vertex.tangent + 4u);
        if (source.attributeMask & kAttributeUv0) attributes.insert(attributes.end(), vertex.uv0, vertex.uv0 + 2u);
        if (source.attributeMask & kAttributeUv1) attributes.insert(attributes.end(), vertex.uv1, vertex.uv1 + 2u);
        if (source.attributeMask & kAttributeColor) attributes.insert(attributes.end(), vertex.color, vertex.color + 4u);
    }
    std::vector<unsigned char> vertexLock(source.vertices.size(), 0u);
    clodMesh mesh{};
    mesh.vertex_count = source.vertices.size();
    mesh.vertex_positions = source.vertices.front().position;
    mesh.vertex_positions_stride = sizeof(CanonicalVertex);
    mesh.vertex_attributes = attributes.data();
    mesh.vertex_attributes_stride = weights.size() * sizeof(float);
    mesh.attribute_weights = weights.data();
    mesh.attribute_count = weights.size();
    mesh.vertex_lock = vertexLock.data();
    auto config = clodDefaultConfig(recipe.meshletMaxTriangles);
    config.max_vertices = recipe.meshletMaxVertices; config.min_triangles = recipe.meshletMinTriangles;
    config.partition_size = recipe.groupTargetMeshlets; config.cluster_split_factor = recipe.clusterSplitFactor;
    config.partition_sort = true;
    config.optimize_clusters_level = 3;
    config.simplify_ratio = recipe.simplifyTargetRatio; config.simplify_threshold = recipe.simplifyFailureRatio;
    config.simplify_permissive = recipe.simplifyPermissive;
    config.simplify_error_merge_previous = 1.0f;
    config.simplify_error_merge_additive = 0.0f;
    config.simplify_fallback_sloppy = true;
    config.simplify_preserve_folds = true; config.simplify_error_clamped = true;
    config.simplify_dilate_borders = false;
    const float firstRatio = input.firstSimplifyRatio > 0.0f ? input.firstSimplifyRatio : config.simplify_ratio;
    if (!(firstRatio > 0.0f && firstRatio < 1.0f)) throw std::runtime_error("Coarse layer first simplification ratio must be in (0, 1)");

    std::vector<unsigned char> locks(mesh.vertex_count);
    std::vector<unsigned int> remap(mesh.vertex_count);
    meshopt_generatePositionRemap(&remap[0], mesh.vertex_positions, mesh.vertex_count, mesh.vertex_positions_stride);

    // Level 0 (memory only, M1-4b): clusters ordered by part instance.
    std::vector<std::size_t> seedOrder(input.clusters.size());
    std::iota(seedOrder.begin(), seedOrder.end(), std::size_t{0});
    std::stable_sort(seedOrder.begin(), seedOrder.end(), [&](std::size_t a, std::size_t b) { return input.clusters[a].proxy < input.clusters[b].proxy; });
    std::vector<unsigned int> cluster_indices;
    std::vector<Cluster> clusters;
    std::vector<std::uint32_t> instanceOf;           // per level-0 cluster
    std::vector<std::size_t> instanceBegin;          // first level-0 cluster of each instance
    for (const auto s : seedOrder) {
        const auto& seed = input.clusters[s];
        if (seed.indices.empty() || seed.indices.size() % 3u != 0u || seed.indices.size() / 3u > recipe.meshletMaxTriangles)
            throw std::runtime_error("Coarse layer level-0 cluster is not a valid meshlet");
        if (!(seed.error >= 0.0f) || !std::isfinite(seed.error) || seed.proxy > 0x3fffffffu)
            throw std::runtime_error("Coarse layer level-0 cluster has an invalid proxy or error");
        std::vector<unsigned int> unique(seed.indices.begin(), seed.indices.end());
        std::sort(unique.begin(), unique.end());
        unique.erase(std::unique(unique.begin(), unique.end()), unique.end());
        if (unique.back() >= mesh.vertex_count || unique.size() > recipe.meshletMaxVertices)
            throw std::runtime_error("Coarse layer level-0 cluster exceeds the vertex buffer or meshlet limit");
        if (instanceOf.empty() || instanceOf.back() != seed.proxy) instanceBegin.push_back(clusters.size());
        Cluster cluster{};
        cluster.vertices = unique.size();
        cluster.index_offset = cluster_indices.size();
        cluster.index_count = seed.indices.size();
        cluster.refined = -2 - int(seed.proxy);
        cluster_indices.insert(cluster_indices.end(), seed.indices.begin(), seed.indices.end());
        cluster.bounds = boundsCompute(mesh, cluster_indices.data() + cluster.index_offset, cluster.index_count, seed.error);
        clusters.push_back(cluster);
        instanceOf.push_back(seed.proxy);
    }
    instanceBegin.push_back(clusters.size());
    const std::size_t instanceCount = instanceBegin.size() - 1u;

    output = {};
    const auto append = [](void* opaque, clodGroup group, const clodCluster* emitted, std::size_t count) -> int {
        auto& out = *static_cast<CoarseLodOutputV5*>(opaque);
        if (out.groups.size() >= 0x01000000u || count == 0u || count > 128u || group.depth < 1)
            throw std::runtime_error("Coarse layer group exceeds product identity capacity");
        CoarseLodOutputV5::Group g;
        g.depth = group.depth;
        g.error = group.simplified.error;
        std::copy_n(group.simplified.center, 3u, g.sphere);
        g.sphere[3] = group.simplified.radius;
        const auto id = std::uint32_t(out.groups.size());
        for (std::size_t i = 0u; i < count; ++i) {
            CoarseLodOutputV5::Cluster c;
            c.indices.assign(emitted[i].indices, emitted[i].indices + emitted[i].index_count);
            if (emitted[i].refined < 0) throw std::runtime_error("Coarse layer emitted a level-0 or source cluster");
            c.refinedGroup = emitted[i].refined;
            c.ownError = emitted[i].bounds.error;
            std::copy_n(emitted[i].bounds.center, 3u, c.sphere);
            c.sphere[3] = emitted[i].bounds.radius;
            c.group = id;
            g.clusters.push_back(std::uint32_t(out.clusters.size()));
            out.clusters.push_back(std::move(c));
        }
        out.groups.push_back(std::move(g));
        out.levels = std::max(out.levels, std::uint32_t(group.depth + 1));
        return int(id);
    };
    // A PART_PROXY group: whole part instances, no stored clusters.
    const auto proxyGroup = [&](const Cluster* group, std::size_t groupSize, const clodBounds& bounds) {
        CoarseLodOutputV5::Group g;
        g.depth = 0;
        g.partProxy = true;
        g.error = bounds.error;
        std::copy_n(bounds.center, 3u, g.sphere);
        g.sphere[3] = bounds.radius;
        for (std::size_t j = 0u; j < groupSize; ++j) g.partInstances.push_back(std::uint32_t(-2 - group[j].refined));
        std::sort(g.partInstances.begin(), g.partInstances.end());
        g.partInstances.erase(std::unique(g.partInstances.begin(), g.partInstances.end()), g.partInstances.end());
        output.groups.push_back(std::move(g));
        output.levels = std::max(output.levels, 1u);
        return int(output.groups.size() - 1u);
    };

    std::vector<Cluster> pending;
    std::vector<unsigned int> pending_indices;
    std::vector<unsigned int> merged, simplified;
    if (clusters.size() == 1u) {
        // A single terminal cluster: no coarse layer, its PART_REF never collapses.
        clodBounds bounds = clusters[0].bounds;
        bounds.error = FLT_MAX;
        proxyGroup(clusters.data(), 1u, bounds);
        return;
    }
    {
        // Partition whole instances: one partition item per instance (all its clusters).
        std::vector<unsigned int> group_offsets;
        const double meanClusters = double(clusters.size()) / double(instanceCount);
        const auto targetInstances = std::size_t(std::max(1.0, std::round(double(config.partition_size) / meanClusters)));
        std::vector<unsigned int> part(instanceCount, 0u);
        std::size_t partitions = 1u;
        if (instanceCount > targetInstances) {
            std::vector<unsigned int> counts(instanceCount), flat;
            flat.reserve(cluster_indices.size());
            for (std::size_t i = 0u; i < instanceCount; ++i) {
                std::size_t n = 0u;
                for (std::size_t c = instanceBegin[i]; c < instanceBegin[i + 1u]; ++c) {
                    for (std::size_t k = 0u; k < clusters[c].index_count; ++k) flat.push_back(remap[cluster_indices[clusters[c].index_offset + k]]);
                    n += clusters[c].index_count;
                }
                counts[i] = unsigned(n);
            }
            partitions = meshopt_partitionClusters(part.data(), flat.data(), flat.size(), counts.data(), instanceCount,
                mesh.vertex_positions, remap.size(), mesh.vertex_positions_stride, targetInstances);
            std::vector<float> point(partitions * 3u);
            for (std::size_t i = 0u; i < instanceCount; ++i) std::copy_n(clusters[instanceBegin[i]].bounds.center, 3u, &point[part[i] * 3u]);
            std::vector<unsigned int> order(partitions);
            meshopt_spatialSortRemap(order.data(), point.data(), partitions, sizeof(float) * 3u);
            for (auto& p : part) p = order[p];
        }
        std::vector<unsigned int> offsets(partitions + 1u, 0u);
        for (std::size_t i = 0u; i < instanceCount; ++i) offsets[part[i] + 1u] += unsigned(instanceBegin[i + 1u] - instanceBegin[i]);
        for (std::size_t p = 1u; p <= partitions; ++p) offsets[p] += offsets[p - 1u];
        std::vector<unsigned int> write = offsets;
        std::vector<Cluster> grouped(clusters.size());
        for (std::size_t i = 0u; i < instanceCount; ++i)
            for (std::size_t c = instanceBegin[i]; c < instanceBegin[i + 1u]; ++c) grouped[write[part[i]]++] = clusters[c];
        clusters.swap(grouped);
        group_offsets = offsets;
        lockBoundary(locks, clusters.data(), group_offsets.data(), group_offsets.size() - 1, cluster_indices, remap, mesh.vertex_lock);
        for (std::size_t i = 0; i + 1 < group_offsets.size(); ++i) {
            const Cluster* group = clusters.data() + group_offsets[i];
            const std::size_t group_size = group_offsets[i + 1] - group_offsets[i];
            if (group_size == 0u) throw std::runtime_error("Coarse layer produced an empty PART_PROXY group");
            merged.clear();
            for (std::size_t j = 0; j < group_size; ++j)
                merged.insert(merged.end(), cluster_indices.begin() + group[j].index_offset,
                              cluster_indices.begin() + group[j].index_offset + group[j].index_count);
            const std::size_t target_size = std::size_t((merged.size() / 3) * firstRatio) * 3;
            clodBounds bounds = boundsMerge(&group[0].bounds, group_size, sizeof(Cluster));
            float error = 0.f;
            simplify(simplified, config, mesh, merged, locks, target_size, &error);
            if (simplified.size() > merged.size() * config.simplify_threshold) {
                bounds.error = FLT_MAX;
                proxyGroup(group, group_size, bounds);
                continue;
            }
            bounds.error = std::max(bounds.error, error);
            const int refined = proxyGroup(group, group_size, bounds);
            const std::size_t cluster_offset = pending.size();
            clusterize(pending, pending_indices, config, mesh, simplified.data(), simplified.size(), refined);
            for (std::size_t j = cluster_offset; j < pending.size(); ++j) pending[j].bounds = bounds;
        }
        clusters.swap(pending);
        cluster_indices.swap(pending_indices);
    }
    int depth = 1;
    while (clusters.size() > 1) {
        pending.clear();
        pending_indices.clear();
        std::vector<unsigned int> group_offsets = partition(clusters, config, mesh, cluster_indices, remap);
        lockBoundary(locks, clusters.data(), group_offsets.data(), group_offsets.size() - 1, cluster_indices, remap, mesh.vertex_lock);
        for (std::size_t i = 0; i + 1 < group_offsets.size(); ++i) {
            const Cluster* group = clusters.data() + group_offsets[i];
            const std::size_t group_size = group_offsets[i + 1] - group_offsets[i];
            merged.clear();
            for (std::size_t j = 0; j < group_size; ++j)
                merged.insert(merged.end(), cluster_indices.begin() + group[j].index_offset,
                              cluster_indices.begin() + group[j].index_offset + group[j].index_count);
            const std::size_t target_size = std::size_t((merged.size() / 3) * config.simplify_ratio) * 3;
            clodBounds bounds = boundsMerge(&group[0].bounds, group_size, sizeof(Cluster));
            float error = 0.f;
            simplify(simplified, config, mesh, merged, locks, target_size, &error);
            if (simplified.size() > merged.size() * config.simplify_threshold) {
                bounds.error = FLT_MAX;
                outputGroup(config, mesh, group, group_size, cluster_indices, bounds, depth, &output, append);
                continue;
            }
            bounds.error = std::max(bounds.error * config.simplify_error_merge_previous, error) + error * config.simplify_error_merge_additive;
            const int refined = outputGroup(config, mesh, group, group_size, cluster_indices, bounds, depth, &output, append);
            const std::size_t cluster_offset = pending.size();
            clusterize(pending, pending_indices, config, mesh, simplified.data(), simplified.size(), refined);
            for (std::size_t j = cluster_offset; j < pending.size(); ++j) pending[j].bounds = bounds;
        }
        clusters.swap(pending);
        cluster_indices.swap(pending_indices);
        depth++;
    }
    if (!clusters.empty()) {
        clodBounds bounds = clusters[0].bounds;
        bounds.error = FLT_MAX;
        outputGroup(config, mesh, clusters.data(), clusters.size(), cluster_indices, bounds, depth, &output, append);
    }
}

namespace {

GeometryHierarchyNodeV5 PartRefNodeV5(const PartRefRecordV5& ref) {
    GeometryHierarchyNodeV5 node{};
    std::copy_n(ref.boundsSphere, 4u, node.boundsSphere);
    std::copy_n(ref.bboxMin, 3u, node.bboxMin);
    std::copy_n(ref.bboxMax, 3u, node.bboxMax);
    node.maxParentError = ref.switchError;
    node.packedNodeData = PackPartRefV5(ref.partInstance);
    return node;
}

/** Appends PART_REF leaves (and fanout-8 internal levels) for `instances`; returns the top level range. */
std::pair<std::uint32_t, std::uint32_t> AppendPartRefTreeV5(std::vector<GeometryHierarchyNodeV5>& nodes,
    const std::vector<PartRefRecordV5>& refs, const std::vector<std::uint32_t>& instances) {
    std::uint32_t begin = std::uint32_t(nodes.size()), count = std::uint32_t(instances.size());
    for (const auto i : instances) nodes.push_back(PartRefNodeV5(refs.at(i)));
    while (count > 8u) {
        const auto parentBegin = std::uint32_t(nodes.size());
        for (std::uint32_t i = 0u; i < count; i += 8u) {
            const auto children = std::min(8u, count - i);
            GeometryHierarchyNodeV5 parent = nodes[begin + i];
            parent.packedNodeData = PackInternalNodeV4(begin + i, children);
            for (std::uint32_t j = 1u; j < children; ++j) {
                const auto& child = nodes[begin + i + j];
                MergeSphere(parent.boundsSphere, child.boundsSphere, parent.boundsSphere);
                MergeAabb(parent.bboxMin, parent.bboxMax, child.bboxMin, child.bboxMax, parent.bboxMin, parent.bboxMax);
                parent.maxParentError = std::max(parent.maxParentError, child.maxParentError);
            }
            nodes.push_back(parent);
        }
        begin = parentBegin;
        count = (count + 7u) / 8u;
    }
    return {begin, count};
}

}  // namespace

CookedAssetV5 SerializeAssemblyDomainV5(AssemblyDomainResultV5& result, std::uint32_t materialId,
                                        int positionStepLog2, std::uint32_t bootstrapLevels, CookEvidenceV4& evidence,
                                        std::vector<std::uint32_t>& proxyGroupOf) {
    MaterialDomain& source = result.coarseMesh;
    source.materialId = materialId;
    const auto& lod = result.lod;
    auto& refs = result.partRefs;
    proxyGroupOf.assign(refs.size(), kInvalidId);
    CookedAssetV5 output;
    output.positionStepLog2 = positionStepLog2;
    std::vector<Group> groups(lod.groups.size());
    std::vector<Meshlet> meshlets;
    std::uint32_t nextPrimitive = 0u;
    std::uint8_t maxPayloadLevel = 0u;
    for (std::size_t g = 0u; g < lod.groups.size(); ++g) {
        const auto& in = lod.groups[g];
        if (in.depth < 0 || in.depth > 254) throw std::runtime_error("Coarse layer depth exceeds the group LOD range");
        auto& group = groups[g];
        group.id = std::uint32_t(g);
        group.lodLevel = std::uint8_t(in.depth);
        group.parentError = in.error;
        std::copy_n(in.sphere, 3u, group.sphere);
        group.sphere[3] = std::nextafter(in.sphere[3], kInfinity);
        std::fill_n(group.bboxMin, 3u, kInfinity);
        std::fill_n(group.bboxMax, 3u, -kInfinity);
        if (!in.partProxy) maxPayloadLevel = std::max(maxPayloadLevel, group.lodLevel);
        for (const auto c : in.clusters) {
            const auto& cluster = lod.clusters.at(c);
            Meshlet meshlet;
            meshlet.vertices.resize(cluster.indices.size());
            meshlet.triangles.resize(cluster.indices.size());
            meshlet.vertices.resize(clodLocalIndices(meshlet.vertices.data(), meshlet.triangles.data(), cluster.indices.data(), cluster.indices.size()));
            meshlet.groupId = group.id;
            meshlet.refineGroupId = std::uint32_t(cluster.refinedGroup);
            ComputeBounds(source, meshlet, {});
            MergeAabb(group.bboxMin, group.bboxMax, meshlet.bboxMin, meshlet.bboxMax, group.bboxMin, group.bboxMax);
            for (std::size_t t = 0u; t < cluster.indices.size() / 3u; ++t) meshlet.stablePrimitiveIds.push_back(nextPrimitive++);
            group.meshletIds.push_back(std::uint32_t(meshlets.size()));
            meshlets.push_back(std::move(meshlet));
        }
    }
    std::vector<QuantizedMeshletV5> quantized = QuantizeDomainV5(source, groups, meshlets, positionStepLog2, output.maxQuantizationError);
    output.wideMeshlets = std::uint32_t(std::count_if(quantized.begin(), quantized.end(), [](const auto& q) { return q.wide; }));
    // PART_PROXY groups: bounds of their part instances; PART_REFs switch at the quantized error.
    for (std::size_t g = 0u; g < lod.groups.size(); ++g) {
        if (!lod.groups[g].partProxy) continue;
        auto& group = groups[g];
        bool first = true;
        for (const auto i : lod.groups[g].partInstances) {
            auto& ref = refs.at(i);
            ref.switchError = group.parentError;
            if (first) { std::copy_n(ref.boundsSphere, 4u, group.sphere); first = false; }
            else MergeSphere(group.sphere, ref.boundsSphere, group.sphere);
            MergeAabb(group.bboxMin, group.bboxMax, ref.bboxMin, ref.bboxMax, group.bboxMin, group.bboxMax);
        }
    }
    for (const auto& ref : refs)
        if (!(ref.switchError >= ref.eProxy)) throw std::runtime_error("Serialized PART_REF switches below E_proxy");

    const auto liveMask = std::uint16_t(source.attributeMask & source.emissionMask);
    const bool exactSigns = (liveMask & kAttributeTangent) && std::all_of(source.vertices.begin(), source.vertices.end(),
        [](const auto& vertex) { return vertex.tangent[3] == -1.0f || vertex.tangent[3] == 1.0f; });
    const auto format = GeometryVertexFormatV5(liveMask, (liveMask & kAttributeTangent) ? (exactSigns ? 1u : 2u) : 0u, std::int8_t(positionStepLog2));
    if (!meshlets.empty()) output.vertexFormats.push_back(format);

    std::vector<std::uint32_t> order(groups.size());
    std::iota(order.begin(), order.end(), 0u);
    std::stable_sort(order.begin(), order.end(), [&](std::uint32_t a, std::uint32_t b) {
        return groups[a].lodLevel != groups[b].lodLevel ? groups[a].lodLevel > groups[b].lodLevel : a < b;
    });
    std::vector<std::uint32_t> oldToSerialized(groups.size());
    for (std::uint32_t i = 0u; i < order.size(); ++i) oldToSerialized[order[i]] = i;
    std::vector<std::uint8_t> hasCoarseParent(groups.size(), 0u);
    for (const auto& meshlet : meshlets) hasCoarseParent.at(meshlet.refineGroupId) = 1u;
    const int bootstrapFloor = int(maxPayloadLevel) + 1 - int(std::max(1u, bootstrapLevels));
    for (const auto oldId : order) {
        const bool proxy = lod.groups[oldId].partProxy;
        // PART_PROXY groups are never paged, so they never carry bootstrap (§3.9, decision M1-8).
        const bool bootstrap = !proxy && (!hasCoarseParent[oldId] || int(groups[oldId].lodLevel) >= bootstrapFloor);
        SerializedGroupV4 serialized;
        if (proxy) {
            // Header only (meshletCount 0); never paged, payloadBytes 0 in the group directory.
            GroupHeaderV5 header{};
            std::copy_n(groups[oldId].sphere, 4u, header.boundsSphere);
            std::copy_n(groups[oldId].bboxMin, 3u, header.bboxMin);
            std::copy_n(groups[oldId].bboxMax, 3u, header.bboxMax);
            header.parentError = groups[oldId].parentError;
            header.meshletHeaderOffset = header.triangleDataOffset = header.vertexDataOffset = 64u;
            serialized.bytes.resize(64u, 0u);
            EncodeRecordV4(serialized.bytes.data(), header);
            serialized.lodLevel = 0u;
            serialized.flags = kGroupV5PartProxy;
            for (const auto i : lod.groups[oldId].partInstances) proxyGroupOf[i] = oldToSerialized[oldId];
        } else {
            serialized = SerializeGroupV5(source, groups[oldId], meshlets, quantized, oldToSerialized, 0u, format, evidence);
        }
        if (bootstrap) serialized.flags |= kGroupBootstrap;
        serialized.localStableId = oldToSerialized[oldId];
        output.groups.push_back(std::move(serialized));
    }

    // Hierarchy: clod spatial hierarchy over the groups, PART_PROXY leaves replaced by PART_REF trees.
    std::uint32_t root = 0u;
    if (!groups.empty()) {
        output.hierarchy = BuildGeometryHierarchy(groups, oldToSerialized, root);
        std::vector<std::uint32_t> serializedToOld(groups.size());
        for (std::uint32_t i = 0u; i < order.size(); ++i) serializedToOld[i] = order[i];
        const auto leaves = output.hierarchy.size();
        for (std::size_t n = 0u; n < leaves; ++n) {
            const auto packed = output.hierarchy[n].packedNodeData;
            if (!IsGroupLeafV4(packed)) continue;
            const auto old = serializedToOld.at((packed >> 1u) & 0x00ffffffu);
            if (!lod.groups[old].partProxy) continue;
            const auto [begin, count] = AppendPartRefTreeV5(output.hierarchy, refs, lod.groups[old].partInstances);
            auto& node = output.hierarchy[n];
            node.packedNodeData = PackInternalNodeV4(begin, count);
            node.maxParentError = groups[old].parentError;
        }
    } else {
        // Ground handoff: PART_REFs only, spatially ordered.
        std::vector<std::uint32_t> instances(refs.size());
        std::iota(instances.begin(), instances.end(), 0u);
        std::vector<float> points;
        for (const auto& ref : refs) points.insert(points.end(), ref.boundsSphere, ref.boundsSphere + 3);
        std::vector<unsigned int> remap(refs.size());
        meshopt_spatialSortRemap(remap.data(), points.data(), refs.size(), sizeof(float) * 3u);
        for (std::uint32_t i = 0u; i < refs.size(); ++i) instances[remap[i]] = i;
        const auto [begin, count] = AppendPartRefTreeV5(output.hierarchy, refs, instances);
        if (count == 1u) root = begin;
        else {
            GeometryHierarchyNodeV5 top = output.hierarchy[begin];
            top.packedNodeData = PackInternalNodeV4(begin, count);
            for (std::uint32_t j = 1u; j < count; ++j) {
                const auto& child = output.hierarchy[begin + j];
                MergeSphere(top.boundsSphere, child.boundsSphere, top.boundsSphere);
                MergeAabb(top.bboxMin, top.bboxMax, child.bboxMin, child.bboxMax, top.bboxMin, top.bboxMax);
                top.maxParentError = std::max(top.maxParentError, child.maxParentError);
            }
            root = std::uint32_t(output.hierarchy.size());
            output.hierarchy.push_back(top);
        }
    }
    output.rootNodeIndices.push_back(root);
    // Asset bounds: every payload group and every part instance.
    bool first = true;
    const auto add = [&](const float* sphere, const float* bmin, const float* bmax) {
        if (first) { std::copy_n(sphere, 4u, output.boundsSphere); std::copy_n(bmin, 3u, output.boundsMin); std::copy_n(bmax, 3u, output.boundsMax); first = false; return; }
        MergeSphere(output.boundsSphere, sphere, output.boundsSphere);
        MergeAabb(output.boundsMin, output.boundsMax, bmin, bmax, output.boundsMin, output.boundsMax);
    };
    for (const auto& ref : refs) add(ref.boundsSphere, ref.bboxMin, ref.bboxMax);
    for (std::size_t g = 0u; g < groups.size(); ++g) if (!lod.groups[g].partProxy) add(groups[g].sphere, groups[g].bboxMin, groups[g].bboxMax);
    output.sourceTriangleCount = 0u;
    output.leafMeshletCount = 0u;
    output.totalMeshletCount = std::uint32_t(meshlets.size());
    Sha256Builder identity;
    identity.Add("EENGINE-VEGETATION-DOMAIN-V5", 28u);
    for (const auto& group : output.groups) { const auto d = Sha256(group.bytes); identity.Add(d.data(), d.size()); }
    for (const auto& node : output.hierarchy) identity.Add(&node, sizeof(node));
    for (const auto& ref : refs) { identity.Add(ref.boundsSphere, sizeof(ref.boundsSphere)); identity.Add(&ref.switchError, 4u); identity.Add(&ref.eProxy, 4u); }
    output.assetId = identity.Finish();
    evidence.groups += output.groups.size();
    evidence.hierarchyNodes += output.hierarchy.size();
    evidence.parentMeshlets += meshlets.size();
    return output;
}

}  // namespace eengine::asset

