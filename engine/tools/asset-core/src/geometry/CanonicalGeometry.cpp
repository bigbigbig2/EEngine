#include "eengine_asset/CanonicalGeometry.h"
#include "eengine_asset/NativePath.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <limits>
#include <stdexcept>
#include <fstream>
#include <filesystem>

namespace eengine::asset {
namespace {
constexpr std::size_t kCanonicalHeaderBytes = 96u;
using CanonicalHeader = std::array<std::uint8_t, kCanonicalHeaderBytes>;
void StoreCanonicalWord(CanonicalHeader& header, std::size_t at, std::uint32_t value) {
    for (unsigned i = 0; i < 4; ++i) header[at + i] = std::uint8_t(value >> (i * 8u));
}
std::uint32_t CanonicalWord(const CanonicalHeader& header, std::size_t at) {
    std::uint32_t value = 0u;
    for (unsigned i = 0; i < 4; ++i) value |= std::uint32_t(header[at + i]) << (i * 8u);
    return value;
}
void RequireCanonicalHost() {
    const std::uint32_t marker = 1u;
    if (*reinterpret_cast<const std::uint8_t*>(&marker) != 1u) throw std::runtime_error("Canonical intermediate requires a little-endian host");
    static_assert(sizeof(CanonicalVertex) == 72u);
}
}

void WriteCanonicalPrototype(const std::string& path, const CanonicalGeometryAsset& asset) {
    RequireCanonicalHost();
    if (asset.domains.size() != 1u) throw std::runtime_error("Canonical intermediate requires one primitive");
    const auto& domain = asset.domains.front();
    if (domain.vertices.size() >= kInvalidId || domain.indices.size() >= kInvalidId) throw std::runtime_error("Canonical intermediate exceeds u32");
    CanonicalHeader header{};
    std::memcpy(header.data(), "OECAN003", 8u);
    StoreCanonicalWord(header, 8u, domain.meshletFlags);
    if (domain.preserveOpenBoundary) throw std::runtime_error("Native canonical prototype cannot encode a spatial cut");
    StoreCanonicalWord(header, 12u, domain.attributeMask);
    StoreCanonicalWord(header, 16u, domain.emissionMask);
    StoreCanonicalWord(header, 20u, std::uint32_t(domain.normalUvSet));
    std::memcpy(header.data() + 24u, domain.uvWeights, 16u);
    StoreCanonicalWord(header, 40u, std::uint32_t(domain.vertices.size()));
    StoreCanonicalWord(header, 44u, std::uint32_t(domain.indices.size()));
    std::copy(asset.sourceHash.begin(), asset.sourceHash.end(), header.begin() + 48u);
    StoreCanonicalWord(header, 80u, domain.generatedAttributeMask);
    std::ofstream output(NativePath(path), std::ios::binary | std::ios::trunc);
    output.write(reinterpret_cast<const char*>(header.data()), header.size());
    output.write(reinterpret_cast<const char*>(domain.vertices.data()), domain.vertices.size() * sizeof(CanonicalVertex));
    output.write(reinterpret_cast<const char*>(domain.indices.data()), domain.indices.size() * 4u);
    if (!domain.boundaryLocks.empty()) {
        output.write(reinterpret_cast<const char*>(domain.boundaryLocks.data()), domain.boundaryLocks.size());
    } else {
        const std::array<char, 65536> zeros{};
        for (std::size_t begin = 0u; begin < domain.vertices.size();) {
            const auto count = std::min(zeros.size(), domain.vertices.size() - begin);
            output.write(zeros.data(), count);
            begin += count;
        }
    }
    if (!output) throw std::runtime_error("Cannot write canonical intermediate");
}

CanonicalGeometryAsset ReadCanonicalPrototype(const std::string& path) {
    RequireCanonicalHost();
    const auto nativePath = NativePath(path);
    const auto bytes = std::filesystem::file_size(nativePath);
    if (bytes < kCanonicalHeaderBytes || bytes > 2ull * 1024u * 1024u * 1024u) throw std::runtime_error("Canonical intermediate exceeds capacity");
    std::ifstream input(nativePath, std::ios::binary);
    CanonicalHeader header{};
    input.read(reinterpret_cast<char*>(header.data()), header.size());
    if (!input || std::memcmp(header.data(), "OECAN003", 8u)) throw std::runtime_error("Invalid canonical intermediate version");
    const auto vertices = CanonicalWord(header, 40u), indices = CanonicalWord(header, 44u);
    if (kCanonicalHeaderBytes + std::uint64_t(vertices) * 73u + std::uint64_t(indices) * 4u != bytes ||
        CanonicalWord(header, 12u) > 63u ||
        (CanonicalWord(header, 16u) != 65535u && ((CanonicalWord(header, 16u) & ~63u) || (CanonicalWord(header, 16u) & 3u) != 3u))) {
        throw std::runtime_error("Canonical intermediate has invalid extents/masks");
    }
    CanonicalGeometryAsset asset;
    asset.domains.emplace_back();
    auto& domain = asset.domains.front();
    domain.materialId = 0u;
    domain.meshletFlags = CanonicalWord(header, 8u);
    domain.attributeMask = std::uint16_t(CanonicalWord(header, 12u));
    domain.generatedAttributeMask = std::uint16_t(CanonicalWord(header, 80u));
    if (CanonicalWord(header, 80u) != domain.generatedAttributeMask ||
        CanonicalWord(header, 84u) || CanonicalWord(header, 88u) || CanonicalWord(header, 92u))
        throw std::runtime_error("Invalid canonical provenance/reserved fields");
    domain.emissionMask = std::uint16_t(CanonicalWord(header, 16u));
    domain.normalUvSet = std::int32_t(CanonicalWord(header, 20u));
    std::memcpy(domain.uvWeights, header.data() + 24u, 16u);
    domain.vertices.resize(vertices); domain.indices.resize(indices);
    input.read(reinterpret_cast<char*>(domain.vertices.data()), std::uint64_t(vertices) * 72u);
    input.read(reinterpret_cast<char*>(domain.indices.data()), std::uint64_t(indices) * 4u);
    domain.boundaryLocks.resize(vertices);
    input.read(reinterpret_cast<char*>(domain.boundaryLocks.data()), vertices);
    if (!input) throw std::runtime_error("Truncated canonical intermediate");
    FinalizeCanonicalGeometryAssetV4(asset);
    if (!std::equal(asset.sourceHash.begin(), asset.sourceHash.end(), header.begin() + 48u)) throw std::runtime_error("Canonical intermediate identity mismatch");
    return asset;
}

namespace {

void AddU32(Sha256Builder& hash, std::uint32_t value) {
    const std::uint8_t bytes[4] = {
        std::uint8_t(value), std::uint8_t(value >> 8u),
        std::uint8_t(value >> 16u), std::uint8_t(value >> 24u)};
    hash.Add(bytes, sizeof(bytes));
}

void AddF32(Sha256Builder& hash, float value) {
    std::uint32_t bits = 0u;
    std::memcpy(&bits, &value, sizeof(bits));
    AddU32(hash, bits);
}

void ValidateDomain(const MaterialDomain& domain) {
    constexpr std::uint16_t kKnownAttributes =
        kAttributePosition | kAttributeNormal | kAttributeTangent |
        kAttributeUv0 | kAttributeUv1 | kAttributeColor;
    constexpr std::uint32_t kKnownMeshletFlags =
        kMeshletOpaque | kMeshletMask | kMeshletBlend |
        kMeshletTwoSided | kMeshletCastsShadow;
    if (domain.vertices.size() < 3u || domain.indices.empty() || domain.indices.size() % 3u != 0u) {
        throw std::runtime_error("canonical geometry domain is not a triangle list");
    }
    if (!domain.boundaryLocks.empty() && (domain.boundaryLocks.size() != domain.vertices.size() ||
        std::any_of(domain.boundaryLocks.begin(), domain.boundaryLocks.end(), [](auto v) { return v > 1u; })))
        throw std::runtime_error("Invalid canonical contact constraints");
    if ((domain.attributeMask & (kAttributePosition | kAttributeNormal)) !=
        (kAttributePosition | kAttributeNormal) ||
        (domain.attributeMask & ~kKnownAttributes) != 0u ||
        (domain.generatedAttributeMask & ~domain.attributeMask) != 0u) {
        throw std::runtime_error("canonical geometry attribute mask is invalid");
    }
    const std::uint32_t alphaModes = domain.meshletFlags &
        (kMeshletOpaque | kMeshletMask | kMeshletBlend);
    if ((domain.meshletFlags & ~kKnownMeshletFlags) != 0u ||
        alphaModes == 0u || (alphaModes & (alphaModes - 1u)) != 0u) {
        throw std::runtime_error("canonical geometry material flags are invalid");
    }
    if (domain.normalUvSet < -1 || domain.normalUvSet > 1 ||
        (domain.normalUvSet >= 0 && !(domain.attributeMask & (domain.normalUvSet == 0 ? kAttributeUv0 : kAttributeUv1))))
        throw std::runtime_error("canonical normal texture UV set is invalid");
    for (float weight : domain.uvWeights) if (!std::isfinite(weight) || weight < 0)
        throw std::runtime_error("canonical UV weight is invalid");
    for (const CanonicalVertex& vertex : domain.vertices) {
        const auto finite = [](const float* values, std::size_t count) {
            return std::all_of(values, values + count, [](float value) {
                return std::isfinite(value);
            });
        };
        if (!finite(vertex.position, 3u) || !finite(vertex.normal, 3u) ||
            !finite(vertex.tangent, 4u) || !finite(vertex.uv0, 2u) ||
            !finite(vertex.uv1, 2u) || !finite(vertex.color, 4u)) {
            throw std::runtime_error("canonical geometry contains non-finite vertex data");
        }
    }
    for (std::uint32_t index : domain.indices) {
        if (index >= domain.vertices.size()) {
            throw std::runtime_error("canonical geometry index exceeds vertex count");
        }
    }
}

}  // namespace

void GenerateCanonicalNormalsV4(MaterialDomain& domain) {
    for (CanonicalVertex& vertex : domain.vertices) {
        vertex.normal[0] = vertex.normal[1] = vertex.normal[2] = 0.0f;
    }
    for (std::size_t i = 0u; i < domain.indices.size(); i += 3u) {
        CanonicalVertex& a = domain.vertices[domain.indices[i]];
        CanonicalVertex& b = domain.vertices[domain.indices[i + 1u]];
        CanonicalVertex& c = domain.vertices[domain.indices[i + 2u]];
        const float ab[3] = {
            b.position[0] - a.position[0], b.position[1] - a.position[1],
            b.position[2] - a.position[2]};
        const float ac[3] = {
            c.position[0] - a.position[0], c.position[1] - a.position[1],
            c.position[2] - a.position[2]};
        const float normal[3] = {
            ab[1] * ac[2] - ab[2] * ac[1],
            ab[2] * ac[0] - ab[0] * ac[2],
            ab[0] * ac[1] - ab[1] * ac[0]};
        for (std::uint32_t axis = 0u; axis < 3u; ++axis) {
            a.normal[axis] += normal[axis];
            b.normal[axis] += normal[axis];
            c.normal[axis] += normal[axis];
        }
    }
    for (CanonicalVertex& vertex : domain.vertices) {
        const float length = std::sqrt(
            vertex.normal[0] * vertex.normal[0] +
            vertex.normal[1] * vertex.normal[1] +
            vertex.normal[2] * vertex.normal[2]);
        if (length > 1e-20f) {
            vertex.normal[0] /= length;
            vertex.normal[1] /= length;
            vertex.normal[2] /= length;
        } else {
            vertex.normal[2] = 1.0f;
        }
    }
    domain.attributeMask |= kAttributeNormal;
    domain.generatedAttributeMask |= kAttributeNormal;
}

void ProtectCanonicalContactsV4(MaterialDomain& domain, std::vector<std::array<float, 3>> positions) {
    if (positions.empty()) return;
    std::sort(positions.begin(), positions.end());
    positions.erase(std::unique(positions.begin(), positions.end()), positions.end());
    if (domain.boundaryLocks.empty()) domain.boundaryLocks.resize(domain.vertices.size(), 0u);
    for (std::size_t i = 0u; i < domain.vertices.size(); ++i) {
        const auto* p = domain.vertices[i].position;
        if (std::binary_search(positions.begin(), positions.end(), std::array<float, 3>{p[0], p[1], p[2]})) domain.boundaryLocks[i] = 1u;
    }
}

void ProtectCanonicalMaterialBoundariesV4(CanonicalGeometryAsset& asset) {
    for (auto& domain : asset.domains) {
        if (!domain.boundaryLocks.empty() && domain.boundaryLocks.size() != domain.vertices.size())
            throw std::runtime_error("Invalid canonical contact constraint length");
        std::vector<std::array<float, 3>> contacts;
        for (const auto& sibling : asset.domains) {
            if (&domain == &sibling) continue;
            std::vector<std::uint8_t> seen(sibling.vertices.size(), 0u);
            for (auto index : sibling.indices) if (!seen.at(index)) {
                seen[index] = 1u;
                const auto* p = sibling.vertices[index].position;
                contacts.push_back({p[0], p[1], p[2]});
            }
        }
        ProtectCanonicalContactsV4(domain, std::move(contacts));
    }
}

void FinalizeCanonicalGeometryAssetV4(CanonicalGeometryAsset& asset) {
    if (asset.domains.empty()) throw std::runtime_error("canonical geometry asset has no domains");
    const CanonicalVertex defaults;
    for (auto& domain : asset.domains) {
        if (!domain.boundaryLocks.empty() && domain.boundaryLocks.size() != domain.vertices.size())
            throw std::runtime_error("Invalid canonical contact constraint length");
        domain.emissionMask &= domain.attributeMask;
        // Full-record meshopt welds must not observe authored-only padding/data.
        for (auto& vertex : domain.vertices) {
            if (!(domain.attributeMask & kAttributeTangent)) std::copy_n(defaults.tangent, 4u, vertex.tangent);
            if (!(domain.attributeMask & kAttributeUv0)) std::copy_n(defaults.uv0, 2u, vertex.uv0);
            if (!(domain.attributeMask & kAttributeUv1)) std::copy_n(defaults.uv1, 2u, vertex.uv1);
            if (!(domain.attributeMask & kAttributeColor)) std::copy_n(defaults.color, 4u, vertex.color);
        }
        if (!(domain.attributeMask & kAttributeUv0)) domain.uvWeights[0] = domain.uvWeights[1] = 0.0f;
        if (!(domain.attributeMask & kAttributeUv1)) domain.uvWeights[2] = domain.uvWeights[3] = 0.0f;
    }
    float minimum[3] = {
        std::numeric_limits<float>::infinity(),
        std::numeric_limits<float>::infinity(),
        std::numeric_limits<float>::infinity()};
    float maximum[3] = {-minimum[0], -minimum[1], -minimum[2]};
    for (const MaterialDomain& domain : asset.domains) {
        ValidateDomain(domain);
        for (const CanonicalVertex& vertex : domain.vertices) {
            for (std::uint32_t axis = 0u; axis < 3u; ++axis) {
                minimum[axis] = std::min(minimum[axis], vertex.position[axis]);
                maximum[axis] = std::max(maximum[axis], vertex.position[axis]);
            }
        }
    }
    float center[3]{};
    for (std::uint32_t axis = 0u; axis < 3u; ++axis) {
        center[axis] = 0.5f * (minimum[axis] + maximum[axis]);
    }
    float radius = 0.0f;
    for (const MaterialDomain& domain : asset.domains) {
        for (const CanonicalVertex& vertex : domain.vertices) {
            const float dx = vertex.position[0] - center[0];
            const float dy = vertex.position[1] - center[1];
            const float dz = vertex.position[2] - center[2];
            radius = std::max(radius, std::sqrt(dx * dx + dy * dy + dz * dz));
        }
    }
    std::copy(minimum, minimum + 3, asset.boundsMin);
    std::copy(maximum, maximum + 3, asset.boundsMax);
    asset.boundsSphere[0] = center[0];
    asset.boundsSphere[1] = center[1];
    asset.boundsSphere[2] = center[2];
    asset.boundsSphere[3] = radius;

    Sha256Builder hash;
    hash.Add("EENGINE-CANONICAL-GEOMETRY-V5-PROVENANCE");
    AddU32(hash, std::uint32_t(asset.domains.size()));
    for (const MaterialDomain& domain : asset.domains) {
        AddU32(hash, domain.meshletFlags);
        AddU32(hash, domain.attributeMask);
        AddU32(hash, domain.generatedAttributeMask);
        AddU32(hash, domain.emissionMask & domain.attributeMask);
        AddU32(hash, domain.preserveOpenBoundary ? 1u : 0u);
        AddU32(hash, std::uint32_t(domain.normalUvSet));
        for (float weight : domain.uvWeights) AddF32(hash, weight);
        AddU32(hash, std::uint32_t(domain.vertices.size()));
        AddU32(hash, std::uint32_t(domain.indices.size()));
        for (std::size_t i = 0u; i < domain.vertices.size(); ++i) {
            const std::uint8_t lock = domain.boundaryLocks.empty() ? 0u : domain.boundaryLocks[i];
            hash.Add(&lock, 1u);
        }
        for (const CanonicalVertex& vertex : domain.vertices) {
            for (float value : vertex.position) AddF32(hash, value);
            for (float value : vertex.normal) AddF32(hash, value);
            if (domain.attributeMask & kAttributeTangent) {
                for (float value : vertex.tangent) AddF32(hash, value);
            }
            if (domain.attributeMask & kAttributeUv0) {
                for (float value : vertex.uv0) AddF32(hash, value);
            }
            if (domain.attributeMask & kAttributeUv1) {
                for (float value : vertex.uv1) AddF32(hash, value);
            }
            if (domain.attributeMask & kAttributeColor) {
                for (float value : vertex.color) AddF32(hash, value);
            }
        }
        for (std::uint32_t index : domain.indices) AddU32(hash, index);
    }
    asset.sourceHash = hash.Finish();
}

}  // namespace eengine::asset
