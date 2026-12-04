#pragma once

#include "GeometryZstd.h"
#include "meshoptimizer.h"
#include <algorithm>
#include <array>
#include <cstdint>
#include <cstring>

namespace eengine::asset {
namespace mesh_transport {
inline constexpr std::uint32_t magic = 0x314c4d45u; // EML1
inline constexpr std::size_t headerBytes = 24u;
inline std::uint32_t Word(const unsigned char* bytes, std::size_t at) {
    std::uint32_t value = 0u;
    for (unsigned i = 0u; i < 4u; ++i) value |= std::uint32_t(bytes[at + i]) << (i * 8u);
    return value;
}
inline void Put(std::vector<unsigned char>& bytes, std::uint32_t value) {
    for (unsigned i = 0u; i < 4u; ++i) bytes.push_back(std::uint8_t(value >> (i * 8u)));
}
}

// Complete fixed meshoptimizer meshlet codec. Attributes and headers remain
// byte-exact in a residual. Explicit inverse cyclic rotations preserve original
// corner order, primitive identity and source barycentric correspondence.
inline std::vector<unsigned char> EncodeGeometryMeshTransport(const std::vector<unsigned char>& decoded) {
    using namespace mesh_transport;
    if (decoded.size() < 64u || decoded.size() > 262144u || decoded.size() % 16u) return {};
    std::vector<unsigned char> intermediate(decoded);
    std::uint32_t count = 0u;
    for (std::size_t group = 0u; group < decoded.size();) {
        if (decoded.size() - group < 64u) return {};
        const auto* header = decoded.data() + group;
        const auto meshlets = Word(header, 44u) & 65535u;
        const auto headers = Word(header, 48u), triangleBegin = Word(header, 52u);
        const auto vertexBegin = Word(header, 56u), payload = Word(header, 60u);
        if (!meshlets || meshlets > 128u || payload < 64u || payload > decoded.size() - group ||
            payload % 16u || headers < 64u || triangleBegin > vertexBegin || vertexBegin > payload) return {};
        // Support both V4 (44 B) and OEGPACK 7 V5 (56 B) meshlet headers.
        // V4 and V5 share identical offsets for vertexCount (0), triangleCount (1) and triangleByteOffset (8).
        const std::uint64_t headerSpan = triangleBegin >= headers ? (triangleBegin - headers) : 0ull;
        const std::uint64_t v5Span = std::uint64_t(meshlets) * 56ull;
        const std::uint64_t v4Span = std::uint64_t(meshlets) * 44ull;
        std::size_t meshletStride = 0u;
        if (headerSpan >= v5Span && headerSpan - v5Span < 16ull) {
            meshletStride = 56u;
        } else if (headerSpan >= v4Span && headerSpan - v4Span < 16ull) {
            meshletStride = 44u;
        } else {
            return {};
        }
        for (std::size_t local = 0u; local < meshlets; ++local) {
            const auto* meshlet = header + headers + local * meshletStride;
            const auto vertices = meshlet[0], triangles = meshlet[1];
            const auto at = Word(meshlet, 8u);
            if (!vertices || vertices > 128u || !triangles || triangles > 128u ||
                at < triangleBegin || std::uint64_t(at) + triangles * 3ull > vertexBegin) return {};
            const auto* input = header + at;
            for (unsigned i = 0u; i < triangles * 3u; ++i) if (input[i] >= vertices) return {};
            std::vector<unsigned char> stream(meshopt_encodeMeshletBound(0u, triangles));
            const auto size = meshopt_encodeMeshlet(stream.data(), stream.size(), nullptr, 0u, input, triangles);
            if (!size) throw std::runtime_error("meshlet codec encoder failed");
            stream.resize(size);
            std::array<unsigned char, 384> restored{};
            if (meshopt_decodeMeshlet(nullptr, 0u, 4u, restored.data(), triangles, 3u, stream.data(), size))
                throw std::runtime_error("meshlet codec failed its independent decode");
            std::vector<unsigned char> rotations((triangles + 3u) / 4u, 0u);
            for (unsigned t = 0u; t < triangles; ++t) {
                unsigned rotation = 0u;
                for (; rotation < 3u; ++rotation) {
                    bool same = true;
                    for (unsigned c = 0u; c < 3u; ++c)
                        same &= restored[t * 3u + (c + rotation) % 3u] == input[t * 3u + c];
                    if (same) break;
                }
                if (rotation == 3u) throw std::runtime_error("meshlet codec changed oriented topology");
                rotations[t / 4u] |= std::uint8_t(rotation << ((t % 4u) * 2u));
            }
            Put(intermediate, std::uint32_t(group + at));
            Put(intermediate, triangles);
            Put(intermediate, std::uint32_t(size));
            intermediate.insert(intermediate.end(), stream.begin(), stream.end());
            intermediate.insert(intermediate.end(), rotations.begin(), rotations.end());
            std::fill_n(intermediate.begin() + group + at, triangles * 3u, 0u);
            ++count;
        }
        group += payload;
    }
    if (!count || intermediate.size() > 524288u) return {};
    auto encoded = EncodeGeometryZstd(intermediate);
    const bool zstd = encoded.size() < intermediate.size();
    std::vector<unsigned char> result;
    result.reserve(headerBytes + encoded.size());
    for (auto field : {magic, std::uint32_t(decoded.size()), std::uint32_t(intermediate.size()),
            count, std::uint32_t(zstd), 0u}) Put(result, field);
    result.insert(result.end(), encoded.begin(), encoded.end());
    return result;
}

inline bool DecodeGeometryMeshTransport(const unsigned char* input, std::size_t bytes,
    unsigned char* output, std::size_t decoded) {
    using namespace mesh_transport;
    if (!input || !output || bytes <= headerBytes || bytes > 524288u ||
        !decoded || decoded > 262144u || Word(input, 0u) != magic || Word(input, 4u) != decoded ||
        Word(input, 20u) != 0u) return false;
    const auto size = Word(input, 8u), count = Word(input, 12u), codec = Word(input, 16u);
    if (size <= decoded || size > 524288u || !count || count > decoded / 44u || codec > 1u) return false;
    std::vector<unsigned char> intermediate(size);
    if (codec == 0u) {
        if (bytes - headerBytes != size) return false;
        std::memcpy(intermediate.data(), input + headerBytes, size);
    } else {
        if (!IsGeometryZstdFrame(input + headerBytes, bytes - headerBytes, size)) return false;
        const auto result = ZSTD_decompress(intermediate.data(), size, input + headerBytes, bytes - headerBytes);
        if (ZSTD_isError(result) || result != size) return false;
    }
    std::memcpy(output, intermediate.data(), decoded);
    std::size_t cursor = decoded, previousEnd = 0u;
    for (std::uint32_t i = 0u; i < count; ++i) {
        if (size - cursor < 12u) return false;
        const auto at = Word(intermediate.data(), cursor);
        const auto triangles = Word(intermediate.data(), cursor + 4u);
        const auto encoded = Word(intermediate.data(), cursor + 8u);
        cursor += 12u;
        if (!triangles || triangles > 128u || at < previousEnd || at > decoded ||
            triangles * 3u > decoded - at || !encoded || encoded > size - cursor) return false;
        const auto rotationBytes = (triangles + 3u) / 4u;
        if (rotationBytes > size - cursor - encoded) return false;
        std::array<unsigned char, 384> topology{};
        if (meshopt_decodeMeshlet(nullptr, 0u, 4u, topology.data(), triangles, 3u,
                intermediate.data() + cursor, encoded)) return false;
        const auto* rotations = intermediate.data() + cursor + encoded;
        for (unsigned t = 0u; t < triangles; ++t) {
            const auto rotation = (rotations[t / 4u] >> ((t % 4u) * 2u)) & 3u;
            if (rotation == 3u) return false;
            for (unsigned c = 0u; c < 3u; ++c)
                output[at + t * 3u + c] = topology[t * 3u + (c + rotation) % 3u];
        }
        cursor += encoded + rotationBytes;
        previousEnd = at + triangles * 3u;
    }
    return cursor == size;
}
} // namespace eengine::asset
