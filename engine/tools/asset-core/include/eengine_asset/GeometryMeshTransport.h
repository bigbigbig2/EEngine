#pragma once
#include "GeometryZstd.h"
#include "meshoptimizer.h"
#include <cstdint>
#include <cstring>

namespace eengine::asset {
// A byte-preserving vertex codec: every four original bytes are one record.
// No vertex remap, float filter, topology codec or triangle corner rotation.
inline std::vector<unsigned char> EncodeGeometryMeshTransport(const std::vector<unsigned char>& decoded) {
    if (decoded.empty() || decoded.size() > 524288u || decoded.size() % 4u) return {};
    std::vector<unsigned char> mesh(meshopt_encodeVertexBufferBound(decoded.size() / 4u, 4u));
    const auto size = meshopt_encodeVertexBufferLevel(mesh.data(), mesh.size(), decoded.data(),
        decoded.size() / 4u, 4u, 3, 1);
    if (!size || size > 524288u) return {};
    mesh.resize(size);
    auto encoded = EncodeGeometryZstd(mesh);
    if (!IsGeometryZstdFrame(encoded.data(), encoded.size(), mesh.size())) return {};
    std::vector<unsigned char> result(12u + encoded.size());
    const std::uint32_t fields[] = {0x31564d45u, std::uint32_t(decoded.size()), std::uint32_t(mesh.size())};
    for (unsigned field = 0; field < 3; field++)
        for (unsigned byte = 0; byte < 4; byte++) result[field * 4u + byte] = fields[field] >> (byte * 8u);
    std::memcpy(result.data() + 12u, encoded.data(), encoded.size());
    return result;
}

inline bool DecodeGeometryMeshTransport(const unsigned char* input, std::size_t bytes,
    unsigned char* output, std::size_t decoded) {
    if (bytes <= 12u || bytes > 524288u || !decoded || decoded > 524288u || decoded % 4u) return false;
    std::uint32_t fields[3]{};
    for (unsigned field = 0; field < 3; field++)
        for (unsigned byte = 0; byte < 4; byte++) fields[field] |= std::uint32_t(input[field * 4u + byte]) << (byte * 8u);
    if (fields[0] != 0x31564d45u || fields[1] != decoded || !fields[2] || fields[2] > 524288u ||
        !IsGeometryZstdFrame(input + 12u, bytes - 12u, fields[2])) return false;
    std::vector<unsigned char> mesh(fields[2]);
    const auto count = ZSTD_decompress(mesh.data(), mesh.size(), input + 12u, bytes - 12u);
    return !ZSTD_isError(count) && count == mesh.size() &&
        meshopt_decodeVertexVersion(mesh.data(), mesh.size()) == 1 &&
        meshopt_decodeVertexBuffer(output, decoded / 4u, 4u, mesh.data(), mesh.size()) == 0;
}
}
