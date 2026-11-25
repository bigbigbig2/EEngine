#include "eengine_web_geometry_cooker/WebGeometryCookerAbi.h"

#include "eengine_asset/GeometryAbi.h"
#include "eengine_asset/GeometryCooker.h"
#include "eengine_asset/CanonicalGeometry.h"
#include "eengine_asset/OegPackCodec.h"
#include <cfloat>
#include <set>
#include "eengine_asset/GeometryCookRecipe.h"
#include "eengine_asset/DecodedGeometryProduct.h"
#include "eengine_asset/Hash.h"
#include "eengine_asset/MeshSdf.h"
#include "meshoptimizer.h"
#include "../../asset-core/src/geometry/GeometryCoverageError.h"

#include <algorithm>
#include <array>
#include <cassert>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <vector>

namespace {

using namespace eengine::asset;

constexpr std::uint32_t kTestAbiVersion = 14u;

constexpr std::size_t AlignUp(std::size_t value, std::size_t alignment) {
    return (value + alignment - 1u) & ~(alignment - 1u);
}

void U16(std::vector<std::uint8_t>& bytes, std::size_t at, std::uint16_t value) {
    bytes[at] = std::uint8_t(value);
    bytes[at + 1u] = std::uint8_t(value >> 8u);
}

void U32(std::vector<std::uint8_t>& bytes, std::size_t at, std::uint32_t value) {
    for (std::uint32_t i = 0u; i < 4u; ++i) bytes[at + i] = std::uint8_t(value >> (i * 8u));
}

std::uint32_t U32(const std::vector<std::uint8_t>& bytes, std::size_t at) {
    std::uint32_t value = 0u;
    for (std::uint32_t i = 0u; i < 4u; ++i) value |= std::uint32_t(bytes[at + i]) << (i * 8u);
    return value;
}

void F32(std::vector<std::uint8_t>& bytes, std::size_t at, float value) {
    std::uint32_t bits = 0u;
    std::memcpy(&bits, &value, sizeof(bits));
    U32(bytes, at, bits);
}

std::vector<std::uint8_t> Recipe() {
    std::vector<std::uint8_t> bytes(96u, 0u);
    const std::uint8_t magic[8] = {'O','E','W','G','R','C','P',0};
    std::copy(magic, magic + 8u, bytes.begin());
    U32(bytes, 8u, kTestAbiVersion); U32(bytes, 12u, 96u);
    U32(bytes, 16u, 64u); U32(bytes, 20u, 32u); U32(bytes, 24u, 128u);
    U32(bytes, 28u, 16u); F32(bytes, 36u, 2.0f);
    F32(bytes, 40u, 0.5f); F32(bytes, 44u, 0.85f);
    U32(bytes, 52u, 1u);
    U32(bytes, 68u, 8u); U32(bytes, 72u, 18u);
    U32(bytes, 76u, 0u); U32(bytes, 80u, 64u * 1024u * 1024u);
    U32(bytes, 84u, 0u); U32(bytes, 88u, 0u);
    return bytes;
}

std::vector<std::uint8_t> CanonicalCube() {
    constexpr std::array<std::array<float, 3>, 8> positions = {{
        {{-1.0f,-1.0f,-1.0f}}, {{1.0f,-1.0f,-1.0f}},
        {{1.0f,1.0f,-1.0f}}, {{-1.0f,1.0f,-1.0f}},
        {{-1.0f,-1.0f,1.0f}}, {{1.0f,-1.0f,1.0f}},
        {{1.0f,1.0f,1.0f}}, {{-1.0f,1.0f,1.0f}}
    }};
    constexpr std::array<std::uint32_t, 36> indices = {{
        0,2,1, 0,3,2, 4,5,6, 4,6,7, 0,1,5, 0,5,4,
        1,2,6, 1,6,5, 2,3,7, 2,7,6, 3,0,4, 3,4,7
    }};
    constexpr std::size_t domainOffset = 128u;
    constexpr std::size_t vertexOffset = 176u;
    constexpr std::size_t indexOffset = AlignUp(vertexOffset + positions.size() * 72u, 16u);
    constexpr std::size_t contactOffset = AlignUp(indexOffset + indices.size() * 4u, 16u);
    constexpr std::size_t totalBytes = AlignUp(contactOffset + positions.size(), 16u);
    std::vector<std::uint8_t> bytes(totalBytes, 0u);
    const std::uint8_t magic[8] = {'O','E','W','G','C','A','N',0};
    std::copy(magic, magic + 8u, bytes.begin());
    U32(bytes, 8u, kTestAbiVersion); U32(bytes, 12u, 128u); U32(bytes, 16u, totalBytes);
    U32(bytes, 20u, 1u); U32(bytes, 24u, positions.size()); U32(bytes, 28u, indices.size());
    U32(bytes, 32u, domainOffset); U32(bytes, 36u, vertexOffset); U32(bytes, 40u, indexOffset);
    U32(bytes, 44u, 72u); U32(bytes, 48u, 48u); U32(bytes, 52u, contactOffset);
    U32(bytes, domainOffset + 28u, 0xffffffffu);
    for (unsigned i=0;i<4;++i) F32(bytes,domainOffset+32u+i*4u,0.1f);
    U32(bytes, domainOffset, 7u);
    U32(bytes, domainOffset + 4u, kMeshletOpaque | kMeshletCastsShadow);
    U16(bytes, domainOffset + 8u, kAttributePosition);
    U16(bytes, domainOffset + 10u, 1u);
    U32(bytes, domainOffset + 12u, 0u); U32(bytes, domainOffset + 16u, positions.size());
    U32(bytes, domainOffset + 20u, 0u); U32(bytes, domainOffset + 24u, indices.size());
    for (std::size_t vertex = 0u; vertex < positions.size(); ++vertex) {
        const std::size_t at = vertexOffset + vertex * 72u;
        for (std::size_t axis = 0u; axis < 3u; ++axis) F32(bytes, at + axis * 4u, positions[vertex][axis]);
        F32(bytes, at + 24u, 1.0f); F32(bytes, at + 36u, 1.0f);
        for (std::size_t channel = 0u; channel < 4u; ++channel) F32(bytes, at + 56u + channel * 4u, 1.0f);
    }
    for (std::size_t index = 0u; index < indices.size(); ++index) U32(bytes, indexOffset + index * 4u, indices[index]);
    return bytes;
}

std::vector<std::uint8_t> CanonicalDomains(std::size_t domainCount, std::size_t firstDomain = 0u) {
    constexpr std::array<std::array<float, 3>, 8> positions = {{
        {{-1.0f,-1.0f,-1.0f}}, {{1.0f,-1.0f,-1.0f}},
        {{1.0f,1.0f,-1.0f}}, {{-1.0f,1.0f,-1.0f}},
        {{-1.0f,-1.0f,1.0f}}, {{1.0f,-1.0f,1.0f}},
        {{1.0f,1.0f,1.0f}}, {{-1.0f,1.0f,1.0f}}
    }};
    constexpr std::array<std::uint32_t, 36> indices = {{
        0,2,1, 0,3,2, 4,5,6, 4,6,7, 0,1,5, 0,5,4,
        1,2,6, 1,6,5, 2,3,7, 2,7,6, 3,0,4, 3,4,7
    }};
    const std::size_t domainVertexCount = positions.size();
    const std::size_t domainIndexCount = indices.size();
    const std::size_t vertexCount = domainVertexCount * domainCount;
    const std::size_t indexCount = domainIndexCount * domainCount;
    const std::size_t domainOffset = 128u;
    const std::size_t vertexOffset = AlignUp(domainOffset + domainCount * 48u, 16u);
    const std::size_t indexOffset = AlignUp(vertexOffset + vertexCount * 72u, 16u);
    const std::size_t contactOffset = AlignUp(indexOffset + indexCount * 4u, 16u);
    const std::size_t totalBytes = AlignUp(contactOffset + vertexCount, 16u);
    std::vector<std::uint8_t> bytes(totalBytes, 0u);
    const std::uint8_t magic[8] = {'O','E','W','G','C','A','N',0};
    std::copy(magic, magic + 8u, bytes.begin());
    U32(bytes, 8u, kTestAbiVersion); U32(bytes, 12u, 128u); U32(bytes, 16u, totalBytes);
    U32(bytes, 20u, std::uint32_t(domainCount)); U32(bytes, 24u, std::uint32_t(vertexCount)); U32(bytes, 28u, std::uint32_t(indexCount));
    U32(bytes, 32u, domainOffset); U32(bytes, 36u, vertexOffset); U32(bytes, 40u, indexOffset);
    U32(bytes, 44u, 72u); U32(bytes, 48u, 48u); U32(bytes, 52u, contactOffset);
    for (std::size_t domain = 0u; domain < domainCount; ++domain) {
        const std::size_t sourceDomain = firstDomain + domain;
        const std::size_t at = domainOffset + domain * 48u;
        U32(bytes, at + 28u, 0xffffffffu);
        for (unsigned i=0;i<4;++i) F32(bytes,at+32u+i*4u,0.1f);
        U32(bytes, at, 7u);
        U32(bytes, at + 4u, kMeshletOpaque | kMeshletCastsShadow);
        U16(bytes, at + 8u, kAttributePosition);
        U16(bytes, at + 10u, 1u);
        U32(bytes, at + 12u, std::uint32_t(domain * domainVertexCount));
        U32(bytes, at + 16u, std::uint32_t(domainVertexCount));
        U32(bytes, at + 20u, std::uint32_t(domain * domainIndexCount));
        U32(bytes, at + 24u, std::uint32_t(domainIndexCount));
        for (std::size_t vertex = 0u; vertex < domainVertexCount; ++vertex) {
            const std::size_t target = vertexOffset + (domain * domainVertexCount + vertex) * 72u;
            for (std::size_t axis = 0u; axis < 3u; ++axis) F32(bytes, target + axis * 4u, positions[vertex][axis] + float(sourceDomain) * 4.0f);
            F32(bytes, target + 24u, 1.0f); F32(bytes, target + 36u, 1.0f);
            for (std::size_t channel = 0u; channel < 4u; ++channel) F32(bytes, target + 56u + channel * 4u, 1.0f);
        }
        for (std::size_t index = 0u; index < domainIndexCount; ++index) U32(bytes, indexOffset + (domain * domainIndexCount + index) * 4u, indices[index]);
    }
    return bytes;
}

std::string LastError() {
    const std::size_t size = eengine_web_geometry_cook_last_error_size();
    std::string value(size, '\0');
    if (size) assert(eengine_web_geometry_cook_copy_last_error(value.data(), size) == 1u);
    return value;
}

std::vector<std::uint8_t> Section(
    std::uintptr_t handle, std::uint32_t section, std::uint32_t index = 0u) {
    const std::size_t size = eengine_web_geometry_cook_section_size(handle, section, index);
    if (size == 0u) throw std::runtime_error(LastError());
    std::vector<std::uint8_t> bytes(size);
    if (!eengine_web_geometry_cook_copy_section(handle, section, index, bytes.data(), bytes.size())) {
        throw std::runtime_error(LastError());
    }
    return bytes;
}

}  // namespace

namespace {

/** Unsigned distance to the surface of the box [-1, 1]^3 (the CanonicalCube fixture). */
double CubeSurfaceDistance(double x, double y, double z) {
    const double qx = std::abs(x) - 1.0, qy = std::abs(y) - 1.0, qz = std::abs(z) - 1.0;
    const double outside = std::sqrt(std::max(qx, 0.0) * std::max(qx, 0.0) + std::max(qy, 0.0) * std::max(qy, 0.0) +
                                     std::max(qz, 0.0) * std::max(qz, 0.0));
    return std::abs(outside + std::min(std::max({qx, qy, qz}), 0.0));
}

struct WebSdf {
    std::vector<std::uint8_t> section;
    std::vector<std::vector<std::uint8_t>> pages;
};

WebSdf BuildWebSdf(std::uintptr_t handle, const std::vector<double>& scales, std::uint32_t threads) {
    if (!eengine_web_geometry_cook_build_sdf(handle, scales.data(), scales.size(), threads)) throw std::runtime_error(LastError());
    WebSdf sdf;
    sdf.section = Section(handle, EENGINE_WEB_COOK_SECTION_MESH_SDF);
    const MeshSdfSectionViewV1 view = ValidateMeshSdfSectionV1(sdf.section.data(), sdf.section.size(), std::uint32_t(scales.size()));
    std::uint64_t offset = 0u;
    for (std::uint32_t page = 0u; page < view.pageCount; ++page) {
        sdf.pages.push_back(Section(handle, EENGINE_WEB_COOK_SECTION_MESH_SDF_PAGE, page));
        const std::uint8_t* record = sdf.section.data() + view.pageDirectoryOffset + std::size_t(page) * kAssetBlockRecordBytes;
        const Hash256 digest = Sha256(sdf.pages.back());
        if (!std::equal(digest.begin(), digest.end(), record)) throw std::runtime_error("mesh SDF page hash differs from its record");
        std::uint32_t words[8];
        std::memcpy(words, record + 32u, sizeof words);
        if (words[0] != std::uint32_t(offset) || words[1] != std::uint32_t(offset >> 32u) || words[2] != sdf.pages.back().size() ||
            words[3] != sdf.pages.back().size() || words[4] != 0u || words[6] != kAssetBlockKindMeshSdf || words[7] != page) {
            throw std::runtime_error("mesh SDF page record is not a raw block at its payload offset");
        }
        offset += sdf.pages.back().size();
    }
    return sdf;
}

/**
 * GI P2-1c: the Web cooker's mesh SDF stage builds the same section the offline pack writer
 * builds (same C++), never delays the descriptor, and is checked here against the analytic
 * distance of the cube fixture.
 */
void AssertMeshSdfStage(const std::vector<std::uint8_t>& canonical, const std::vector<std::uint8_t>& recipe) {
    const std::uintptr_t monolithic = eengine_web_geometry_cook(
        canonical.data(), canonical.size(), recipe.data(), recipe.size(), 8u * 1024u * 1024u);
    const std::uintptr_t plan = eengine_web_geometry_cook_plan(
        canonical.data(), canonical.size(), recipe.data(), recipe.size(), 8u * 1024u * 1024u);
    if (!monolithic || !plan) throw std::runtime_error(LastError());
    // Before the stage runs there is no SDF; a wrong scale count is rejected without consuming the leaf cut.
    assert(eengine_web_geometry_cook_section_size(monolithic, EENGINE_WEB_COOK_SECTION_MESH_SDF, 0u) == 0u);
    assert(!LastError().empty());
    const std::vector<double> two = {1.0, 1.0};
    assert(eengine_web_geometry_cook_build_sdf(monolithic, two.data(), two.size(), 1u) == 0u);
    const std::vector<double> bad = {0.0};
    assert(eengine_web_geometry_cook_build_sdf(monolithic, bad.data(), bad.size(), 1u) == 0u);
    assert(eengine_web_geometry_cook_set_sdf_coverage(monolithic, 1u, nullptr, 0u) == 0u);
    // A plan handle has produced no page payload, and still carries the leaf cut.
    assert(eengine_web_geometry_cook_page_status(plan, 0u) == EENGINE_WEB_COOK_PAGE_PENDING);

    const WebSdf serial = BuildWebSdf(monolithic, {1.0}, 1u);
    const WebSdf threaded = BuildWebSdf(plan, {1.0}, 4u);
    if (serial.section != threaded.section || serial.pages != threaded.pages) {
        throw std::runtime_error("mesh SDF depends on the handle kind or the thread count");
    }
    assert(eengine_web_geometry_cook_page_status(plan, 0u) == EENGINE_WEB_COOK_PAGE_PENDING);
    const std::vector<double> one = {1.0};
    assert(eengine_web_geometry_cook_build_sdf(monolithic, one.data(), one.size(), 1u) == 0u);

    MeshSdfSectionHeaderV1 header{};
    std::memcpy(&header, serial.section.data(), sizeof header);
    MeshSdfAssetRecordV1 record{};
    std::memcpy(&record, serial.section.data() + header.assetRecordOffset, sizeof record);
    if (header.brickCount == 0u || record.flags != 0u || record.brixelSize != kMeshSdfBrixelMetresV1) {
        throw std::runtime_error("mesh SDF of the opaque cube is empty or flagged");
    }
    std::vector<std::uint8_t> payload;
    for (const auto& page : serial.pages) payload.insert(payload.end(), page.begin(), page.end());
    std::size_t checked = 0u;
    for (std::uint32_t mip = 0u; mip < kMeshSdfMipCountV1; ++mip) {
        const double h = MeshSdfMipBrixelMetresV1(record.brixelSize, mip);
        const double band = h * kMeshSdfBandBrixelsV1;
        for (std::uint32_t local = 0u; local < record.brickCount[mip]; ++local) {
            const std::uint32_t brick = record.firstBrick[mip] + local;
            MeshSdfBrickV1 coord{};
            std::memcpy(&coord, serial.section.data() + header.brickTableOffset + std::size_t(brick) * sizeof coord, sizeof coord);
            const std::uint8_t* samples = payload.data() + std::size_t(brick) * kMeshSdfBrickBytesV1;
            for (std::uint32_t k = 0u; k < 8u; ++k) {
                for (std::uint32_t j = 0u; j < 8u; ++j) {
                    for (std::uint32_t i = 0u; i < 8u; ++i) {
                        const double d = CubeSurfaceDistance(record.origin[0] + double(coord.coord[0] * 7u + i) * h,
                                                             record.origin[1] + double(coord.coord[1] * 7u + j) * h,
                                                             record.origin[2] + double(coord.coord[2] * 7u + k) * h);
                        const int expected = QuantizeMeshSdfDistanceV1(d, band);
                        if (std::abs(int(samples[(k * 8u + j) * 8u + i]) - expected) > 1) {
                            throw std::runtime_error("Web mesh SDF differs from the analytic cube distance");
                        }
                        ++checked;
                    }
                }
            }
        }
    }
    assert(checked == std::size_t(header.brickCount) * kMeshSdfBrickBytesV1);

    // A finer placement scale stores more bricks: h is 0.1 m in world space for every instance.
    const std::uintptr_t scaled = eengine_web_geometry_cook(
        canonical.data(), canonical.size(), recipe.data(), recipe.size(), 8u * 1024u * 1024u);
    if (!scaled) throw std::runtime_error(LastError());
    const WebSdf doubled = BuildWebSdf(scaled, {2.0}, 2u);
    MeshSdfSectionHeaderV1 doubledHeader{};
    std::memcpy(&doubledHeader, doubled.section.data(), sizeof doubledHeader);
    MeshSdfAssetRecordV1 doubledRecord{};
    std::memcpy(&doubledRecord, doubled.section.data() + doubledHeader.assetRecordOffset, sizeof doubledRecord);
    assert(doubledRecord.brixelSize == MeshSdfAssetBrixelSizeV1(2.0) && doubledHeader.brickCount > header.brickCount);
    eengine_web_geometry_cook_destroy(scaled);

    // The incremental stage (one asset per step) builds the same section as the one-shot call.
    const std::vector<std::uint8_t> three = CanonicalDomains(3u);
    const std::uintptr_t oneShot = eengine_web_geometry_cook(
        three.data(), three.size(), recipe.data(), recipe.size(), 8u * 1024u * 1024u);
    const std::uintptr_t stepped = eengine_web_geometry_cook_plan(
        three.data(), three.size(), recipe.data(), recipe.size(), 8u * 1024u * 1024u);
    if (!oneShot || !stepped) throw std::runtime_error(LastError());
    const WebSdf whole = BuildWebSdf(oneShot, {1.0, 0.5, 2.0}, 1u);
    assert(eengine_web_geometry_cook_sdf_step(stepped, 1u) == 0xffffffffu);
    const std::vector<double> threeScales = {1.0, 0.5, 2.0};
    assert(eengine_web_geometry_cook_sdf_begin(stepped, threeScales.data(), threeScales.size(), 2u) == 1u);
    assert(eengine_web_geometry_cook_section_size(stepped, EENGINE_WEB_COOK_SECTION_MESH_SDF, 0u) == 0u);
    std::uint32_t steps = 0u, remaining = 0u;
    do {
        remaining = eengine_web_geometry_cook_sdf_step(stepped, 1u);
        if (remaining == 0xffffffffu) throw std::runtime_error(LastError());
        ++steps;
    } while (remaining != 0u);
    assert(steps == 3u);
    assert(Section(stepped, EENGINE_WEB_COOK_SECTION_MESH_SDF) == whole.section);
    for (std::size_t page = 0u; page < whole.pages.size(); ++page) {
        assert(Section(stepped, EENGINE_WEB_COOK_SECTION_MESH_SDF_PAGE, std::uint32_t(page)) == whole.pages[page]);
    }
    assert(eengine_web_geometry_cook_sdf_step(stepped, 1u) == 0u);
    eengine_web_geometry_cook_destroy(stepped);
    eengine_web_geometry_cook_destroy(oneShot);
    eengine_web_geometry_cook_destroy(plan);
    eengine_web_geometry_cook_destroy(monolithic);
}

}  // namespace

/**
 * Page identity must depend on Group payload content and order only. These
 * cases pin the two properties the incremental publication design relies on:
 * identity is computable from payload digests alone, and it is independent of
 * any page-level packing or padding.
 */
void AssertPageIdentityRollup() {
    const std::vector<std::uint32_t> groupIds{4u, 7u, 9u};
    const std::vector<std::uint32_t> payloadBytes{128u, 256u, 64u};
    const std::vector<Hash256> digests{
        Sha256(std::string("payload-a")),
        Sha256(std::string("payload-b")),
        Sha256(std::string("payload-c"))};

    const std::array<std::uint8_t, 16> baseline =
        ComputeGeometryPageIdentityV1(groupIds, payloadBytes, digests);

    // Deterministic across repeated evaluation.
    assert(ComputeGeometryPageIdentityV1(groupIds, payloadBytes, digests) == baseline);

    // Sensitive to payload content: changing one Group payload digest changes identity.
    std::vector<Hash256> mutatedDigests = digests;
    mutatedDigests[1] = Sha256(std::string("payload-b-mutated"));
    assert(ComputeGeometryPageIdentityV1(groupIds, payloadBytes, mutatedDigests) != baseline);

    // Sensitive to payload length.
    std::vector<std::uint32_t> mutatedBytes = payloadBytes;
    mutatedBytes[2] = 65u;
    assert(ComputeGeometryPageIdentityV1(groupIds, mutatedBytes, digests) != baseline);

    // Order-sensitive: the same Group set in a different ascending order that
    // carries different payloads is a different page.
    const std::vector<std::uint32_t> reorderedIds{5u, 8u, 9u};
    const std::vector<std::uint32_t> reorderedBytes{256u, 128u, 64u};
    const std::vector<Hash256> reorderedDigests{digests[1], digests[0], digests[2]};
    assert(ComputeGeometryPageIdentityV1(reorderedIds, reorderedBytes, reorderedDigests) != baseline);

    // Non-ascending GroupID order is rejected rather than silently normalised.
    bool descendingRejected = false;
    try {
        ComputeGeometryPageIdentityV1({7u, 4u, 9u}, reorderedBytes, reorderedDigests);
    } catch (const std::runtime_error&) {
        descendingRejected = true;
    }
    assert(descendingRejected);

    // Duplicate GroupID is rejected as well.
    bool duplicateRejected = false;
    try {
        ComputeGeometryPageIdentityV1({4u, 4u, 9u}, payloadBytes, digests);
    } catch (const std::runtime_error&) {
        duplicateRejected = true;
    }
    assert(duplicateRejected);

    // Mismatched input lengths are rejected.
    bool lengthRejected = false;
    try {
        ComputeGeometryPageIdentityV1(groupIds, payloadBytes, {digests[0]});
    } catch (const std::runtime_error&) {
        lengthRejected = true;
    }
    assert(lengthRejected);

    // An empty page is not addressable.
    bool emptyRejected = false;
    try {
        ComputeGeometryPageIdentityV1({}, {}, {});
    } catch (const std::runtime_error&) {
        emptyRejected = true;
    }
    assert(emptyRejected);

    std::cout << "page identity rollup: ok" << std::endl;
}

/**
 * ADR-0017 two-phase ABI: the descriptor stage must freeze the complete ID graph
 * without producing payload, and the payload stage must tolerate out-of-order,
 * repeated and undeclared PageIDs while reproducing the monolithic cook exactly.
 */
void AssertTwoPhaseParity(
    const std::vector<std::uint8_t>& canonical,
    const std::vector<std::uint8_t>& recipe) {
    const std::uintptr_t monolithic = eengine_web_geometry_cook(
        canonical.data(), canonical.size(), recipe.data(), recipe.size(), 8u * 1024u * 1024u);
    if (!monolithic) throw std::runtime_error(LastError());
    const std::uintptr_t planned = eengine_web_geometry_cook_plan(
        canonical.data(), canonical.size(), recipe.data(), recipe.size(), 8u * 1024u * 1024u);
    if (!planned) throw std::runtime_error(LastError());

    const std::uint32_t pageCount = eengine_web_geometry_cook_page_count(planned);
    assert(pageCount > 0u);
    assert(pageCount == eengine_web_geometry_cook_page_count(monolithic));

    // Descriptor stage must already freeze every descriptor-only section.
    for (std::uint32_t section = EENGINE_WEB_COOK_SECTION_ASSET_RECORDS;
         section <= EENGINE_WEB_COOK_SECTION_RECIPE_HASH; ++section) {
        assert(Section(planned, section) == Section(monolithic, section));
    }
    assert(eengine_web_geometry_cook_section_size(
        planned, EENGINE_WEB_COOK_SECTION_PAGE_BYTES, 0u) ==
        eengine_web_geometry_cook_section_size(monolithic, EENGINE_WEB_COOK_SECTION_PAGE_BYTES, 0u));

    // Before any produce call every declared page is PENDING, not missing.
    for (std::uint32_t page = 0u; page < pageCount; ++page) {
        assert(eengine_web_geometry_cook_page_status(planned, page) ==
               EENGINE_WEB_COOK_PAGE_PENDING);
    }
    // An undeclared PageID is refused and must not extend the ID graph.
    assert(eengine_web_geometry_cook_page_status(planned, pageCount) ==
           EENGINE_WEB_COOK_PAGE_UNDECLARED);
    assert(eengine_web_geometry_cook_page_status(planned, pageCount + 4096u) ==
           EENGINE_WEB_COOK_PAGE_UNDECLARED);
    assert(eengine_web_geometry_cook_page_count(planned) == pageCount);

    std::vector<std::uint8_t> page(eengine_web_geometry_cook_section_size(
        planned, EENGINE_WEB_COOK_SECTION_PAGE_BYTES, pageCount - 1u), 0u);
    const std::vector<std::uint8_t> monolithicPage =
        Section(monolithic, EENGINE_WEB_COOK_SECTION_PAGE_BYTES, 0u);

    // Producing the last PageID first proves out-of-order production.
    assert(eengine_web_geometry_cook_produce_page(
        planned, pageCount - 1u, page.data(), page.size()) == EENGINE_WEB_COOK_PAGE_READY);
    assert(page == Section(monolithic, EENGINE_WEB_COOK_SECTION_PAGE_BYTES, pageCount - 1u));
    assert(eengine_web_geometry_cook_page_status(planned, pageCount - 1u) ==
           EENGINE_WEB_COOK_PAGE_READY);

    // Producing undeclared ids must be refused and must leave the destination untouched.
    std::fill(page.begin(), page.end(), std::uint8_t(0xa5));
    assert(eengine_web_geometry_cook_produce_page(
        planned, pageCount, page.data(), page.size()) == EENGINE_WEB_COOK_PAGE_UNDECLARED);
    assert(std::all_of(page.begin(), page.end(), [](std::uint8_t value) {
        return value == std::uint8_t(0xa5);
    }));

    // A repeated produce returns the byte-identical payload.
    assert(eengine_web_geometry_cook_produce_page(
        planned, pageCount - 1u, page.data(), page.size()) == EENGINE_WEB_COOK_PAGE_READY);
    assert(page == Section(monolithic, EENGINE_WEB_COOK_SECTION_PAGE_BYTES, pageCount - 1u));

    // Fill the rest in ascending order and compare every page to the monolithic cook.
    for (std::uint32_t pageIndex = 0u; pageIndex < pageCount; ++pageIndex) {
        page.resize(eengine_web_geometry_cook_section_size(
            planned, EENGINE_WEB_COOK_SECTION_PAGE_BYTES, pageIndex));
        assert(eengine_web_geometry_cook_produce_page(
            planned, pageIndex, page.data(), page.size()) == EENGINE_WEB_COOK_PAGE_READY);
        assert(page == Section(monolithic, EENGINE_WEB_COOK_SECTION_PAGE_BYTES, pageIndex));
    }
    for (std::uint32_t pageIndex = 0u; pageIndex < pageCount; ++pageIndex) {
        assert(eengine_web_geometry_cook_page_status(planned, pageIndex) ==
               EENGINE_WEB_COOK_PAGE_READY);
    }

    // Two plans of the same input must agree on the whole ID graph.
    const std::uintptr_t plannedAgain = eengine_web_geometry_cook_plan(
        canonical.data(), canonical.size(), recipe.data(), recipe.size(), 8u * 1024u * 1024u);
    if (!plannedAgain) throw std::runtime_error(LastError());
    for (std::uint32_t section = EENGINE_WEB_COOK_SECTION_ASSET_RECORDS;
         section <= EENGINE_WEB_COOK_SECTION_RECIPE_HASH; ++section) {
        assert(Section(planned, section) == Section(plannedAgain, section));
    }
    eengine_web_geometry_cook_destroy(plannedAgain);
    eengine_web_geometry_cook_destroy(planned);
    eengine_web_geometry_cook_destroy(monolithic);
}

/** ADR-0018 Phase B: two canonical windows must freeze the same plan as one input. */
void AssertWindowedBuilderParity(const std::vector<std::uint8_t>& recipe) {
    const std::vector<std::uint8_t> combined = CanonicalDomains(2u);
    const std::vector<std::uint8_t> firstWindow = CanonicalDomains(1u, 0u);
    const std::vector<std::uint8_t> secondWindow = CanonicalDomains(1u, 1u);
    const std::uintptr_t expected = eengine_web_geometry_cook_plan(
        combined.data(), combined.size(), recipe.data(), recipe.size(), 8u * 1024u * 1024u);
    if (!expected) throw std::runtime_error(LastError());
    const std::uintptr_t builder = eengine_web_geometry_cook_builder_begin(
        recipe.data(), recipe.size(), 8u * 1024u * 1024u);
    if (!builder) throw std::runtime_error(LastError());
    assert(eengine_web_geometry_cook_builder_append(builder, firstWindow.data(), firstWindow.size()) == 1u);
    assert(eengine_web_geometry_cook_builder_append(builder, secondWindow.data(), secondWindow.size()) == 1u);
    const std::uintptr_t actual = eengine_web_geometry_cook_builder_finish(builder);
    if (!actual) throw std::runtime_error(LastError());
    assert(eengine_web_geometry_cook_page_count(actual) == eengine_web_geometry_cook_page_count(expected));
    for (std::uint32_t section = EENGINE_WEB_COOK_SECTION_ASSET_RECORDS;
         section <= EENGINE_WEB_COOK_SECTION_RECIPE_HASH; ++section) {
        assert(Section(actual, section) == Section(expected, section));
    }
    assert(Section(actual, EENGINE_WEB_COOK_SECTION_CONTENT_MANIFEST_HASH) ==
           Section(expected, EENGINE_WEB_COOK_SECTION_CONTENT_MANIFEST_HASH));
    eengine_web_geometry_cook_destroy(actual);
    eengine_web_geometry_cook_destroy(expected);

    const std::uintptr_t unfinished = eengine_web_geometry_cook_builder_begin(
        recipe.data(), recipe.size(), 8u * 1024u * 1024u);
    assert(unfinished != 0u);
    eengine_web_geometry_cook_builder_destroy(unfinished);
    const std::uintptr_t empty = eengine_web_geometry_cook_builder_begin(
        recipe.data(), recipe.size(), 8u * 1024u * 1024u);
    assert(empty != 0u);
    assert(eengine_web_geometry_cook_builder_finish(empty) == 0u);
    assert(!LastError().empty());
}

// Exercise the actual producer: non-grid-aligned shared vertices must retain
// bit-identical positions across meshlets and across the accepted LODs.
void AssertMeshletSeamsAndTerminalLod() {
    CanonicalGeometryAsset source;
    source.sourceName = "shared-seam-regression";
    MaterialDomain domain;
    constexpr std::uint32_t side = 33;
    std::set<std::array<std::uint32_t, 3>> sourcePositions;
    for (std::uint32_t y = 0; y < side; ++y) for (std::uint32_t x = 0; x < side; ++x) {
        CanonicalVertex v;
        v.position[0] = float(x) * 0.137f + 0.031f;
        v.position[1] = float(y) * 0.193f + 0.017f;
        v.position[2] = float((x * y) % 11) * 0.00013f;
        domain.vertices.push_back(v);
        std::array<std::uint32_t, 3> bits;
        std::memcpy(bits.data(), v.position, 12);
        sourcePositions.insert(bits);
    }
    for (std::uint32_t y = 0; y + 1 < side; ++y) for (std::uint32_t x = 0; x + 1 < side; ++x) {
        const auto i = y * side + x;
        domain.indices.insert(domain.indices.end(), {i, i + 1, i + side, i + 1, i + side + 1, i + side});
    }
    source.domains.push_back(domain);
    {
        GeometryCookRecipeV4 recipe;
        recipe.groupTargetMeshlets = 4;
        CookEvidenceV4 evidence;
        const auto cooked = CookGeometryAssetV4(source, recipe, evidence);
        assert(cooked.groups.size() > 1);
        std::set<std::array<std::uint32_t, 3>> seen;
        std::size_t shared = 0;
        for (const auto& group : cooked.groups) {
            GroupHeaderV4 header{}; DecodeRecordV4(group.bytes.data(), &header);
            const auto& format = cooked.vertexFormats[header.vertexFormatId];
            assert(format.positionEncoding == 2 && format.normalOffset == 12);
            for (std::uint32_t m = 0; m < header.meshletCount; ++m) {
                MeshletHeaderV4 meshlet{};
                DecodeRecordV4(group.bytes.data() + header.meshletHeaderOffset + m * 44, &meshlet);
                for (std::uint32_t v = 0; v < meshlet.vertexCount; ++v) {
                    std::array<std::uint32_t, 3> bits;
                    for (unsigned axis = 0; axis < 3; ++axis) std::memcpy(&bits[axis], group.bytes.data() + meshlet.vertexByteOffset + (axis * meshlet.vertexCount + v) * 4u, 4u);
                    assert(sourcePositions.count(bits) == 1);
                    if (!seen.insert(bits).second) ++shared;
                }
            }
        }
        assert(shared > 0);
    }
}

void AssertNaturalContoursAndSpatialCuts() {
    CanonicalGeometryAsset source;
    MaterialDomain domain;
    constexpr unsigned side = 33u;
    for (unsigned y = 0u; y < side; ++y) for (unsigned x = 0u; x < side; ++x) {
        CanonicalVertex vertex;
        vertex.position[0] = float(x);
        vertex.position[1] = float(y);
        domain.vertices.push_back(vertex);
    }
    for (unsigned y = 0u; y + 1u < side; ++y) for (unsigned x = 0u; x + 1u < side; ++x) {
        const auto i = y * side + x;
        domain.indices.insert(domain.indices.end(), {i, i + 1u, i + side, i + 1u, i + side + 1u, i + side});
    }
    source.domains.push_back(domain);
    FinalizeCanonicalGeometryAssetV4(source);
    CookEvidenceV4 natural;
    const auto cooked = CookGeometryAssetV4(source, GeometryCookRecipeV4{}, natural);
    assert(natural.sourceOpenEdges == 128u && natural.sourceLockedVertices == 0u);
    assert(natural.leafTriangles == 2048u && natural.terminalGroups > 0u);
    // The donor may collapse collinear boundary edges, but every coarse vertex
    // must stay in the exact planar source rectangle. No dilation for one side.
    for (const auto& group : cooked.groups) {
        GroupHeaderV4 header{}; DecodeRecordV4(group.bytes.data(), &header);
        assert(header.bboxMin[0] >= 0.0f && header.bboxMax[0] <= 32.0f);
        assert(header.bboxMin[1] >= 0.0f && header.bboxMax[1] <= 32.0f);
        assert(header.bboxMin[2] == 0.0f && header.bboxMax[2] == 0.0f);
    }
    source.domains.front().preserveOpenBoundary = true;
    CookEvidenceV4 spatial;
    CookGeometryAssetV4(source, GeometryCookRecipeV4{}, spatial);
    assert(spatial.sourceLockedVertices == 128u);
    source.domains.front().preserveOpenBoundary = false;
    ProtectCanonicalContactsV4(source.domains.front(), {{{0.0f, 0.0f, 0.0f}}});
    CookEvidenceV4 contact;
    CookGeometryAssetV4(source, GeometryCookRecipeV4{}, contact);
    assert(contact.sourceLockedVertices == 1u && contact.sourceContactVertices == 1u);
}

void AssertContinuousCoverageBounds() {
    using namespace eengine::asset::coverage;
    const Triangle plane{{Point{0, 0, 0}, Point{4, 0, 0}, Point{0, 4, 0}}};
    assert(DistanceSquared({1, 1, 3}, plane) == 9.0);
    assert(DistanceSquared({-2, 0, 0}, plane) == 4.0);
    assert(DistanceSquared({3, 3, 0}, plane) == 2.0);
    const Triangle line{{Point{0, 0, 0}, Point{0, 0, 0}, Point{4, 0, 0}}};
    assert(DistanceSquared({2, 3, 0}, line) == 9.0);
    // All three source corners have zero nearest distance, but the middle is
    // uncovered. This rejects the incorrect independent-corner max shortcut.
    std::vector<Triangle> points;
    for (const auto& p : plane) points.push_back({p, p, p});
    Surface target; target.Reset(points);
    const double upper = target.TriangleUpperBound(plane, 0.0);
    assert(upper >= std::sqrt(32.0 / 9.0));
    for (unsigned x = 0u; x <= 40u; ++x) for (unsigned y = 0u; y <= 40u - x; ++y) {
        const Point p{double(x) / 10.0, double(y) / 10.0, 0.0};
        double nearest = std::numeric_limits<double>::infinity();
        for (const auto& corner : plane) {
            const auto delta = Subtract(p, corner); nearest = std::min(nearest, Dot(delta, delta));
        }
        assert(nearest <= upper * upper);
    }
    points = {plane}; target.Reset(points);
    const Triangle displaced{{Point{0, 0, 0.125}, Point{4, 0, 0.125}, Point{0, 4, 0.125}}};
    assert(target.TriangleUpperBound(displaced, 0.0) == 0.125);
}

CanonicalGeometryAsset FoliageCardsFixture() {
    CanonicalGeometryAsset source;
    MaterialDomain domain;
    domain.meshletFlags = kMeshletOpaque | kMeshletTwoSided;
    for (unsigned leaf = 0u; leaf < 128u; ++leaf) {
        const auto base = std::uint32_t(domain.vertices.size());
        for (unsigned y = 0u; y < 5u; ++y) for (unsigned x = 0u; x < 5u; ++x) {
            CanonicalVertex vertex;
            vertex.position[0] = float(leaf % 16u) * 2.0f + float(x) * 0.2f;
            vertex.position[1] = float(leaf / 16u) * 2.0f + float(y) * 0.2f;
            vertex.position[2] = 0.05f * float((leaf * 7u + x * 3u + y) % 5u);
            domain.vertices.push_back(vertex);
        }
        for (unsigned y = 0u; y < 4u; ++y) for (unsigned x = 0u; x < 4u; ++x) {
            const auto i = base + y * 5u + x;
            domain.indices.insert(domain.indices.end(), {i, i + 1u, i + 5u, i + 1u, i + 6u, i + 5u});
        }
    }
    source.domains.push_back(domain);
    FinalizeCanonicalGeometryAssetV4(source);
    return source;
}

// Per-group transition measurement runs in parallel; outputs must not depend on
// the thread count. The max-error algorithm changes recorded errors only.
void AssertParallelCookAndHierarchyAlgorithms() {
    const auto source = FoliageCardsFixture();
    const auto bytes = [](const CookedAssetV4& cooked) {
        std::vector<std::uint8_t> all;
        for (const auto& group : cooked.groups) all.insert(all.end(), group.bytes.begin(), group.bytes.end());
        return all;
    };
    CookEvidenceV4 serialEvidence;
    const auto serial = CookGeometryAssetV4(source, GeometryCookRecipeV4{}, serialEvidence, {1u});
    for (const std::uint32_t threads : {4u, 16u}) {
        CookEvidenceV4 evidence;
        const auto parallel = CookGeometryAssetV4(source, GeometryCookRecipeV4{}, evidence, {threads});
        assert(parallel.assetId == serial.assetId && parallel.groups.size() == serial.groups.size());
        assert(bytes(parallel) == bytes(serial));
    }
    GeometryCookRecipeV4 maxError;
    maxError.hierarchyAlgorithmVersion = kHierarchyMaxErrorV1;
    CookEvidenceV4 maxEvidence;
    const auto relaxed = CookGeometryAssetV4(source, maxError, maxEvidence, {4u});
    assert(relaxed.assetId != serial.assetId && relaxed.groups.size() == serial.groups.size());
    assert(maxEvidence.leafTriangles == serialEvidence.leafTriangles && maxEvidence.parentTriangles == serialEvidence.parentTriangles);
    bool smaller = false;
    for (std::size_t i = 0u; i < serial.groups.size(); ++i) {
        GroupHeaderV4 a{}, b{};
        DecodeRecordV4(serial.groups[i].bytes.data(), &a);
        DecodeRecordV4(relaxed.groups[i].bytes.data(), &b);
        assert(a.meshletCount == b.meshletCount && a.lodLevel == b.lodLevel);
        assert(b.parentError <= a.parentError);
        smaller = smaller || b.parentError < a.parentError;
    }
    assert(smaller);
    // foliage-v1: opaque two-sided cards are not dilated (every coarse vertex
    // keeps an exact source witness); MASK cards still are.
    const auto movedVertices = [](const CookedAssetV4& cooked) {
        std::size_t moved = 0u;
        for (const auto& group : cooked.groups)
            for (const auto id : group.sourceVertexIds) moved += id == kInvalidId ? 1u : 0u;
        return moved;
    };
    GeometryCookRecipeV4 foliage;
    foliage.borderDilation = kBorderDilationFoliageV1;
    CookEvidenceV4 opaqueEvidence;
    assert(movedVertices(serial) > 0u);
    assert(movedVertices(CookGeometryAssetV4(source, foliage, opaqueEvidence, {4u})) == 0u);
    auto masked = source;
    masked.domains.front().meshletFlags = kMeshletMask | kMeshletTwoSided;
    CookEvidenceV4 maskEvidence, maskDefaultEvidence;
    const auto maskedFoliage = CookGeometryAssetV4(masked, foliage, maskEvidence, {4u});
    assert(movedVertices(maskedFoliage) > 0u);
    // Only the non-default policy enters the canonical recipe, so default IDs are unchanged.
    assert(CanonicalRecipeJson(GeometryCookRecipeV4{}).find("borderDilation") == std::string::npos);
    assert(CanonicalRecipeJson(foliage).find("\"borderDilation\":\"foliage-v1\"") != std::string::npos);
    (void)maskDefaultEvidence;
    GeometryCookRecipeV4 unknown;
    unknown.hierarchyAlgorithmVersion = "unknown";
    bool rejected = false;
    try { ValidateRecipe(unknown); } catch (const std::runtime_error&) { rejected = true; }
    assert(rejected);
}

void AssertFoliageSnapshotsAndContacts() {
    CanonicalGeometryAsset source;
    MaterialDomain domain;
    domain.meshletFlags = kMeshletOpaque | kMeshletTwoSided;
    for (unsigned leaf = 0u; leaf < 128u; ++leaf) {
        const auto base = std::uint32_t(domain.vertices.size());
        for (unsigned y = 0u; y < 5u; ++y) for (unsigned x = 0u; x < 5u; ++x) {
            CanonicalVertex vertex;
            vertex.position[0] = float(leaf % 16u) * 2.0f + float(x) * 0.2f;
            vertex.position[1] = float(leaf / 16u) * 2.0f + float(y) * 0.2f;
            domain.vertices.push_back(vertex);
        }
        for (unsigned y = 0u; y < 4u; ++y) for (unsigned x = 0u; x < 4u; ++x) {
            const auto i = base + y * 5u + x;
            domain.indices.insert(domain.indices.end(), {i, i + 1u, i + 5u, i + 1u, i + 6u, i + 5u});
        }
    }
    ProtectCanonicalContactsV4(domain, {{{0.0f, 0.0f, 0.0f}}});
    source.domains.push_back(domain);
    FinalizeCanonicalGeometryAssetV4(source);
    const auto original = source.domains.front().vertices;
    CookEvidenceV4 evidence;
    const auto cooked = CookGeometryAssetV4(source, GeometryCookRecipeV4{}, evidence);
    assert(evidence.sourceContactVertices == 1u && evidence.sourceLockedVertices == 1u);
    assert(evidence.leafTriangles == 4096u && evidence.parentTriangles > 0u);
    assert(std::memcmp(original.data(), source.domains.front().vertices.data(), original.size() * sizeof(CanonicalVertex)) == 0);
    std::size_t leafVertices = 0u, movedCoarse = 0u;
    for (const auto& group : cooked.groups) {
        GroupHeaderV4 header{}; DecodeRecordV4(group.bytes.data(), &header);
        std::size_t vertexBase = 0u;
        for (std::uint32_t m = 0u; m < header.meshletCount; ++m) {
            MeshletHeaderV4 meshlet{}; DecodeRecordV4(group.bytes.data() + header.meshletHeaderOffset + m * sizeof(MeshletHeaderV4), &meshlet);
            for (std::uint32_t v = 0u; v < meshlet.vertexCount; ++v) {
                float p[3];
                for (unsigned axis = 0u; axis < 3u; ++axis) DecodeRecordV4(group.bytes.data() + meshlet.vertexByteOffset + (axis * meshlet.vertexCount + v) * 4u, &p[axis]);
                const auto id = group.sourceVertexIds[vertexBase + v];
                if (meshlet.refineGroupId == kInvalidId) {
                    assert(id < original.size());
                    assert(std::memcmp(p, original[id].position, 12u) == 0);
                    leafVertices++;
                } else if (id == kInvalidId) {
                    movedCoarse++;
                    // Independent lower bound on coverage displacement: every
                    // immutable source-index witness is at least as far away
                    // as the nearest original point. Dilation cannot claim a
                    // zero-error transition merely because its patch is planar.
                    double nearest = std::numeric_limits<double>::infinity();
                    for (const auto& candidate : original) {
                        const double dx = double(p[0]) - candidate.position[0];
                        const double dy = double(p[1]) - candidate.position[1];
                        const double dz = double(p[2]) - candidate.position[2];
                        nearest = std::min(nearest, dx * dx + dy * dy + dz * dz);
                    }
                    GroupHeaderV4 fine{};
                    DecodeRecordV4(cooked.groups.at(meshlet.refineGroupId).bytes.data(), &fine);
                    assert(double(fine.parentError) * fine.parentError >= nearest);
                }
                for (unsigned axis = 0u; axis < 3u; ++axis) assert(p[axis] >= cooked.boundsMin[axis] && p[axis] <= cooked.boundsMax[axis]);
            }
            vertexBase += meshlet.vertexCount;
        }
    }
    assert(leafVertices > 0u && movedCoarse > 0u);
    // Independent transition lower bound, using the serialized product only:
    // a coarse vertex is at least its nearest fine-vertex distance away from
    // its pre-dilation witness. This contribution must add to earlier error;
    // a monotonic max alone cannot account for successive moved contours.
    std::vector<std::vector<std::array<float, 3>>> positions(cooked.groups.size());
    std::vector<std::vector<std::array<float, 3>>> coarse(cooked.groups.size());
    std::vector<float> errors(cooked.groups.size());
    std::vector<float> previous(cooked.groups.size(), 0.0f);
    for (std::size_t id = 0u; id < cooked.groups.size(); ++id) {
        const auto& group = cooked.groups[id];
        GroupHeaderV4 header{}; DecodeRecordV4(group.bytes.data(), &header);
        errors[id] = header.parentError;
        for (std::uint32_t m = 0u; m < header.meshletCount; ++m) {
            MeshletHeaderV4 meshlet{};
            DecodeRecordV4(group.bytes.data() + header.meshletHeaderOffset + m * sizeof(meshlet), &meshlet);
            for (std::uint32_t v = 0u; v < meshlet.vertexCount; ++v) {
                std::array<float, 3> p;
                for (unsigned axis = 0u; axis < 3u; ++axis)
                    DecodeRecordV4(group.bytes.data() + meshlet.vertexByteOffset + (axis * meshlet.vertexCount + v) * 4u, &p[axis]);
                positions[id].push_back(p);
                if (meshlet.refineGroupId != kInvalidId) coarse.at(meshlet.refineGroupId).push_back(p);
            }
        }
    }
    for (std::size_t id = 0u; id < cooked.groups.size(); ++id) {
        const auto& group = cooked.groups[id];
        GroupHeaderV4 header{}; DecodeRecordV4(group.bytes.data(), &header);
        for (std::uint32_t m = 0u; m < header.meshletCount; ++m) {
            MeshletHeaderV4 meshlet{};
            DecodeRecordV4(group.bytes.data() + header.meshletHeaderOffset + m * sizeof(meshlet), &meshlet);
            if (meshlet.refineGroupId != kInvalidId)
                previous[id] = std::max(previous[id], errors.at(meshlet.refineGroupId));
        }
        if (errors[id] == std::numeric_limits<float>::max()) continue;
        double step = 0.0;
        for (const auto& p : coarse[id]) {
            double nearest = std::numeric_limits<double>::infinity();
            for (const auto& q : positions[id]) {
                double squared = 0.0;
                for (unsigned axis = 0u; axis < 3u; ++axis) {
                    const double delta = double(p[axis]) - q[axis]; squared += delta * delta;
                }
                nearest = std::min(nearest, squared);
            }
            step = std::max(step, std::sqrt(nearest));
        }
        assert(double(errors[id]) >= double(previous[id]) + step);
    }
}

void AssertSurfaceMetadataAndPageCapacity() {
    CanonicalGeometryAsset source;
    source.sourceName = "surface-page-capacity";
    MaterialDomain domain;
    domain.attributeMask = kAttributePosition | kAttributeNormal | kAttributeTangent |
        kAttributeUv0 | kAttributeUv1 | kAttributeColor;
    domain.meshletFlags = kMeshletOpaque;
    constexpr std::uint32_t side = 97u;
    for (std::uint32_t row = 0; row < side; ++row) for (std::uint32_t column = 0; column < side; ++column) {
        CanonicalVertex vertex;
        vertex.position[0] = float(column); vertex.position[1] = float(row);
        vertex.normal[0] = 0.0f; vertex.normal[1] = 0.0f; vertex.normal[2] = 1.0f;
        vertex.uv0[0] = float(column) / float(side - 1u);
        vertex.uv0[1] = float(row) / float(side - 1u);
        std::copy(vertex.uv0, vertex.uv0 + 2u, vertex.uv1);
        domain.vertices.push_back(vertex);
    }
    for (std::uint32_t row = 0; row + 1u < side; ++row) for (std::uint32_t column = 0; column + 1u < side; ++column) {
        const auto first = row * side + column;
        domain.indices.insert(domain.indices.end(), {first, first + 1u, first + side,
            first + 1u, first + side + 1u, first + side});
    }
    source.domains.push_back(domain);
    GeometryCookRecipeV4 recipe;
    recipe.groupTargetMeshlets = 16u;
    CookEvidenceV4 evidence;
    const auto cooked = CookGeometryAssetV4(source, recipe, evidence);
    assert(cooked.groups.size() >= 3u);
    std::uint32_t primitiveCount = 0u;
    for (const auto& group : cooked.groups) {
        assert(group.bytes.size() <= kGeometryPageBytesV4);
        assert((group.flags & 0xc0u) == 0u);
        GroupHeaderV4 header{}; DecodeRecordV4(group.bytes.data(), &header);
        assert(header.meshletCount <= 128u);
        for (std::uint32_t meshletIndex = 0; meshletIndex < header.meshletCount; ++meshletIndex) {
            MeshletHeaderV4 meshlet{};
            DecodeRecordV4(group.bytes.data() + header.meshletHeaderOffset + meshletIndex * 44u, &meshlet);
            assert(meshlet.triangleByteOffset + meshlet.triangleCount * 3u <= header.vertexDataOffset);
            const auto end = AlignUp(meshlet.triangleByteOffset + meshlet.triangleCount * 3u, 4u);
            if (meshletIndex + 1u < header.meshletCount) {
                MeshletHeaderV4 next{};
                DecodeRecordV4(group.bytes.data() + header.meshletHeaderOffset + (meshletIndex + 1u) * 44u, &next);
                assert(next.triangleByteOffset == end);
            } else {
                assert(header.vertexDataOffset == AlignUp(end, 16u));
            }
            for (std::uint32_t corner = 0; corner < meshlet.triangleCount * 3u; ++corner)
                assert(group.bytes[meshlet.triangleByteOffset + corner] < meshlet.vertexCount);
            if (meshlet.refineGroupId == kInvalidId) primitiveCount += meshlet.triangleCount;
        }
    }
    assert(primitiveCount == domain.indices.size() / 3u);
    CanonicalGeometryAsset duplicated;
    duplicated.sourceName = "separate-material-domains";
    MaterialDomain triangle;
    triangle.attributeMask = kAttributePosition | kAttributeNormal;
    triangle.vertices.resize(3u);
    triangle.vertices[1].position[0] = 1.0f; triangle.vertices[2].position[1] = 1.0f;
    triangle.indices = {0u, 1u, 2u}; triangle.materialId = 0u;
    duplicated.domains = {triangle, triangle};
    CookEvidenceV4 duplicateEvidence;
    const auto separate = CookGeometryAssetV4(duplicated, recipe, duplicateEvidence);
    assert(separate.groups.size() == 2u);
    assert(separate.groups[0].stablePrimitiveIds[0] != separate.groups[1].stablePrimitiveIds[0]);
}

void AssertConservativeTranslatedHierarchy() {
    // Object-space coordinates can be much larger than a local meshlet. Check
    // the serialized spheres in double precision, independently of the cooker's
    // validation epsilon and without comparing to a generated golden hash.
    for (const float origin : {0.0f, -87651.0f, 1048576.0f}) {
        CanonicalGeometryAsset source;
        source.sourceName = "translated-hierarchy-bounds";
        MaterialDomain domain;
        domain.attributeMask = kAttributePosition | kAttributeNormal;
        constexpr std::uint32_t side = 49u;
        for (std::uint32_t y = 0; y < side; ++y) for (std::uint32_t x = 0; x < side; ++x) {
            CanonicalVertex vertex;
            vertex.position[0] = origin + float(x) * 0.137f;
            vertex.position[1] = origin + float(y) * 0.193f;
            vertex.position[2] = float((x * y) % 11u) * 0.017f;
            domain.vertices.push_back(vertex);
        }
        for (std::uint32_t y = 0; y + 1 < side; ++y) for (std::uint32_t x = 0; x + 1 < side; ++x) {
            const auto first = y * side + x;
            domain.indices.insert(domain.indices.end(), {first, first + 1u, first + side,
                first + 1u, first + side + 1u, first + side});
        }
        source.domains.push_back(domain);
        GeometryCookRecipeV4 recipe;
        recipe.groupTargetMeshlets = 4u;
        CookEvidenceV4 evidence;
        const auto cooked = CookGeometryAssetV4(source, recipe, evidence);
        assert(cooked.hierarchy.size() > 1u);
        for (const auto& node : cooked.hierarchy) {
            if (IsGroupLeafV4(node.packedNodeData)) continue;
            const auto first = (node.packedNodeData >> 1u) & 0x07ffffffu;
            const auto count = (node.packedNodeData >> 28u) & 0x0fu;
            for (std::uint32_t i = 0; i < count; ++i) {
                const auto& child = cooked.hierarchy.at(first + i);
                const double dx = double(child.boundsSphere[0]) - node.boundsSphere[0];
                const double dy = double(child.boundsSphere[1]) - node.boundsSphere[1];
                const double dz = double(child.boundsSphere[2]) - node.boundsSphere[2];
                assert(std::sqrt(dx * dx + dy * dy + dz * dz) + child.boundsSphere[3] <= node.boundsSphere[3]);
            }
        }
    }
}

void AssertCompactTangentAndPositionBytes() {
    for (const bool signOnly : {true, false}) {
        CanonicalGeometryAsset source;
        MaterialDomain domain;
        domain.attributeMask = kAttributePosition | kAttributeNormal | kAttributeTangent;
        for (std::uint32_t i = 0; i < 3u; ++i) {
            CanonicalVertex vertex;
            vertex.position[0] = i == 0u ? -0.0f : float(i);
            vertex.position[1] = i == 2u ? 1.25f : 0.0f;
            vertex.position[2] = 65536.125f;
            vertex.tangent[3] = signOnly ? (i == 1u ? -1.0f : 1.0f) :
                (i == 0u ? 0.0f : i == 1u ? 0.5f : -0.25f);
            domain.vertices.push_back(vertex);
        }
        domain.indices = {0u, 1u, 2u};
        source.domains.push_back(domain);
        CookEvidenceV4 evidence;
        const auto cooked = CookGeometryAssetV4(source, GeometryCookRecipeV4{}, evidence);
        std::uint32_t checked = 0u;
        for (const auto& group : cooked.groups) {
            GroupHeaderV4 header{};
            DecodeRecordV4(group.bytes.data(), &header);
            const auto& format = cooked.vertexFormats[header.vertexFormatId];
            assert(IsGeometryVertexFormatV4(format));
            assert(format.tangentSignEncoding == (signOnly ? 1u : 2u));
            for (std::uint32_t m = 0; m < header.meshletCount; ++m) {
                MeshletHeaderV4 meshlet{};
                DecodeRecordV4(group.bytes.data() + header.meshletHeaderOffset + m * sizeof(meshlet), &meshlet);
                const auto* vertices = group.bytes.data() + meshlet.vertexByteOffset;
                for (std::uint32_t i = 0; i < meshlet.vertexCount; ++i) {
                    float x;
                    std::memcpy(&x, vertices + i * 4u, 4u);
                    const auto sourceIndex = std::uint32_t(x);
                    assert(sourceIndex < 3u);
                    const auto& original = domain.vertices[sourceIndex];
                    for (std::uint32_t axis = 0; axis < 3u; ++axis) {
                        assert(std::memcmp(vertices + (axis * meshlet.vertexCount + i) * 4u,
                            &original.position[axis], 4u) == 0);
                    }
                    const auto signAt = meshlet.vertexCount * 20u;
                    if (signOnly) {
                        assert(((vertices[signAt + i / 8u] >> (i & 7u)) & 1u) ==
                            (original.tangent[3] < 0.0f ? 1u : 0u));
                    } else {
                        std::int16_t actual;
                        std::memcpy(&actual, vertices + signAt + i * 2u, 2u);
                        assert(actual == std::int16_t(std::lround(original.tangent[3] * 32767.0f)));
                    }
                    ++checked;
                }
            }
        }
        assert(checked == 3u);
    }
}

// Decode the serialized lanes independently of the producer's encoders. This
// keeps the retired TS cooker's attribute assertions on the production owner.
void AssertLeafAttributeFidelity() {
    const auto half = [](std::uint16_t bits) {
        const auto exponent = (bits >> 10u) & 31u;
        const auto mantissa = bits & 1023u;
        assert(exponent != 31u);
        const double value = exponent == 0u ? std::ldexp(double(mantissa), -24) :
            std::ldexp(1.0 + double(mantissa) / 1024.0, int(exponent) - 15);
        return bits & 0x8000u ? -value : value;
    };
    const auto u16 = [](const std::uint8_t* bytes) {
        return std::uint16_t(bytes[0] | (std::uint16_t(bytes[1]) << 8u));
    };
    const auto oct = [&](const std::uint8_t* bytes) {
        double x = double(std::int16_t(u16(bytes))) / 32767.0;
        double y = double(std::int16_t(u16(bytes + 2))) / 32767.0;
        const double z = 1.0 - std::abs(x) - std::abs(y);
        if (z < 0.0) {
            const double oldX = x;
            x = (1.0 - std::abs(y)) * (oldX >= 0.0 ? 1.0 : -1.0);
            y = (1.0 - std::abs(oldX)) * (y >= 0.0 ? 1.0 : -1.0);
        }
        const double length = std::sqrt(x*x + y*y + z*z);
        return std::array<double, 3>{x/length, y/length, z/length};
    };
    CanonicalGeometryAsset source;
    MaterialDomain domain;
    domain.attributeMask = kAttributePosition | kAttributeNormal | kAttributeTangent |
        kAttributeUv0 | kAttributeUv1 | kAttributeColor;
    for (std::uint32_t i = 0; i < 3u; ++i) {
        CanonicalVertex vertex;
        vertex.position[0] = float(i);
        vertex.position[1] = i == 2u ? 1.0f : 0.0f;
        vertex.normal[0] = i == 0u ? 1.0f : 0.0f;
        vertex.normal[1] = i == 1u ? 1.0f : 0.0f;
        vertex.normal[2] = i == 2u ? -1.0f : 0.0f;
        vertex.tangent[0] = 0.6f; vertex.tangent[1] = 0.8f; vertex.tangent[2] = 0.0f;
        vertex.tangent[3] = i == 1u ? -1.0f : 1.0f;
        // Odd exponent carry, even exponent carry, negative and subnormal UV.
        vertex.uv0[0] = i == 0u ? 1.9999f : i == 1u ? 3.9999f : -1.9999f;
        vertex.uv0[1] = i == 0u ? std::ldexp(1.0f, -24) : i == 1u ? 0.5f : -0.25f;
        vertex.uv1[0] = 1024.0f; vertex.uv1[1] = -65504.0f;
        vertex.color[0] = 1.0f; vertex.color[1] = 128.0f / 255.0f;
        vertex.color[2] = 0.0f; vertex.color[3] = 64.0f / 255.0f;
        domain.vertices.push_back(vertex);
    }
    domain.indices = {0u, 1u, 2u};
    source.domains.push_back(domain);
    CookEvidenceV4 evidence;
    const auto cooked = CookGeometryAssetV4(source, GeometryCookRecipeV4{}, evidence);
    std::uint32_t checked = 0;
    for (const auto& group : cooked.groups) {
        GroupHeaderV4 header{}; DecodeRecordV4(group.bytes.data(), &header);
        const auto& format = cooked.vertexFormats[header.vertexFormatId];
        for (std::uint32_t m = 0; m < header.meshletCount; ++m) {
            MeshletHeaderV4 meshlet{};
            DecodeRecordV4(group.bytes.data() + header.meshletHeaderOffset + m * sizeof(meshlet), &meshlet);
            const auto* vertices = group.bytes.data() + meshlet.vertexByteOffset;
            const auto count = meshlet.vertexCount;
            for (std::uint32_t i = 0; i < count; ++i) {
                float x; std::memcpy(&x, vertices + i * 4u, 4u);
                const auto index = std::uint32_t(x); assert(index < 3u);
                const auto& expected = domain.vertices[index];
                const auto normal = oct(vertices + format.normalOffset * count + i * 4u);
                const auto tangent = oct(vertices + format.tangentOffset * count + i * 4u);
                double n = 0, t = 0;
                for (unsigned axis = 0; axis < 3u; ++axis) {
                    assert(std::memcmp(vertices + (axis * count + i) * 4u, &expected.position[axis], 4u) == 0);
                    n += normal[axis] * expected.normal[axis]; t += tangent[axis] * expected.tangent[axis];
                }
                assert(n >= std::cos(0.001)); assert(t >= std::cos(0.001));
                const auto* uv = vertices + format.uv0Offset * count + i * 4u;
                assert(half(u16(uv)) == (index == 0u ? 2.0 : index == 1u ? 4.0 : -2.0));
                assert(half(u16(uv + 2u)) == expected.uv0[1]);
                const auto* uv1 = vertices + format.uv1Offset * count + i * 4u;
                assert(half(u16(uv1)) == 1024.0); assert(half(u16(uv1 + 2u)) == -65504.0);
                const auto* color = vertices + format.colorOffset * count + i * 4u;
                assert(color[0] == 255u && color[1] == 128u && color[2] == 0u && color[3] == 64u);
                ++checked;
            }
        }
    }
    assert(checked == 3u);
    source.domains[0].vertices[0].uv0[0] = 65536.0f;
    bool rejected = false;
    try { CookGeometryAssetV4(source, GeometryCookRecipeV4{}, evidence); }
    catch (const std::runtime_error&) { rejected = true; }
    assert(rejected && "out-of-profile UV must not be silently clamped");
}

int main() try {
    AssertContinuousCoverageBounds();
    AssertNaturalContoursAndSpatialCuts();
    AssertFoliageSnapshotsAndContacts();
    AssertParallelCookAndHierarchyAlgorithms();
    AssertLeafAttributeFidelity();
    AssertCompactTangentAndPositionBytes();
    AssertConservativeTranslatedHierarchy();
    AssertSurfaceMetadataAndPageCapacity();
    AssertMeshletSeamsAndTerminalLod();
    AssertPageIdentityRollup();
    assert(eengine_web_geometry_cook_abi_version() == kTestAbiVersion);
    const std::vector<std::uint8_t> canonical = CanonicalCube();
    const std::vector<std::uint8_t> recipe = Recipe();
    // Golden freeze of the fixture encoding itself: these digests pin the exact
    // recipe/canonical byte layout (including the ABI version word) so that any
    // accidental edit to the fixture is caught before it can mask a real
    // regression in the cooker.
    // ABI 12->14 (2026-11-25): both fixtures embed the ABI version word at byte 8, so both
    // digests changed. Recipe word 76 is now the V5 position step log2 (0 = auto, same rule
    // as the native canonical cook); the fixture already wrote 0 there, so no other byte moved.
    if (Hex(Sha256(canonical)) != "db6a091efc46fd58ffb6a9e0304c0c271d4f53fe63fd5eba4f704e7d669b7717") throw std::runtime_error("canonical fixture digest " + Hex(Sha256(canonical)));
    if (Hex(Sha256(recipe)) != "09d81dde98c9f9ed72a858781e360ba8b759a9ea9aacbdd30b4050a4b899df8f") throw std::runtime_error("recipe fixture digest " + Hex(Sha256(recipe)));
    AssertTwoPhaseParity(canonical, recipe);
    AssertWindowedBuilderParity(recipe);
    AssertMeshSdfStage(canonical, recipe);
    const std::uintptr_t first = eengine_web_geometry_cook(
        canonical.data(), canonical.size(), recipe.data(), recipe.size(), 8u * 1024u * 1024u);
    if (!first) throw std::runtime_error(LastError());
    const std::uintptr_t second = eengine_web_geometry_cook(
        canonical.data(), canonical.size(), recipe.data(), recipe.size(), 8u * 1024u * 1024u);
    if (!second) throw std::runtime_error(LastError());

    const std::uint32_t pageCount = eengine_web_geometry_cook_page_count(first);
    assert(pageCount > 0u);
    assert(Section(first, EENGINE_WEB_COOK_SECTION_ASSET_RECORDS).size() == 128u);
    assert(Section(first, EENGINE_WEB_COOK_SECTION_ROOT_NODE_IDS).size() >= 4u);
    assert(Section(first, EENGINE_WEB_COOK_SECTION_HIERARCHY_NODES).size() % 48u == 0u);
    const std::vector<std::uint8_t> groups = Section(first, EENGINE_WEB_COOK_SECTION_GROUP_DIRECTORY);
    const std::vector<std::uint8_t> pageRecords = Section(first, EENGINE_WEB_COOK_SECTION_PAGE_RECORDS);
    assert(groups.size() % 16u == 0u);
    assert(pageRecords.size() == std::size_t(pageCount) * 32u);
    assert(Section(first, EENGINE_WEB_COOK_SECTION_BOOTSTRAP_PAGE_IDS).size() >= 4u);
    assert(Section(first, EENGINE_WEB_COOK_SECTION_VERTEX_FORMATS).size() % 16u == 0u);
    assert(Section(first, EENGINE_WEB_COOK_SECTION_RECIPE_HASH).size() == 32u);
    assert(Section(first, EENGINE_WEB_COOK_SECTION_CONTENT_MANIFEST_HASH).size() == 32u);
    for (std::uint32_t group = 0u; group < groups.size() / 16u; ++group) {
        assert(U32(groups, group * 16u) < pageCount);
    }
    for (std::uint32_t page = 0u; page < pageCount; ++page) {
        const std::vector<std::uint8_t> pageBytes = Section(first, EENGINE_WEB_COOK_SECTION_PAGE_BYTES, page);
        assert(!pageBytes.empty() && pageBytes.size() <= kGeometryPageBytesV4);
        assert(pageBytes.size() == U32(pageRecords, page * 32u + 24u));
        // Page identity is rolled up from Group payloads, so it is deliberately
        // NOT the whole-page digest. Both must stay independently verifiable.
        const Hash256 wholePageHash = Sha256(pageBytes);
        assert(!std::equal(
            wholePageHash.begin(), wholePageHash.begin() + 16u,
            pageRecords.begin() + page * 32u));
        assert(U32(pageRecords, page * 32u + 20u) > 0u);
        std::uint32_t bootstrap = 0u;
        const auto bootstrapIds = Section(first, EENGINE_WEB_COOK_SECTION_BOOTSTRAP_PAGE_IDS);
        for (std::size_t at = 0u; at < bootstrapIds.size(); at += 4u) {
            if (U32(bootstrapIds, at) == page) bootstrap = kGroupBootstrap;
        }
        assert(U32(pageRecords, page * 32u + 28u) == bootstrap);
    }
    for (std::uint32_t section = EENGINE_WEB_COOK_SECTION_ASSET_RECORDS;
         section <= EENGINE_WEB_COOK_SECTION_RECIPE_HASH; ++section) {
        assert(Section(first, section) == Section(second, section));
    }
    assert(Section(first, EENGINE_WEB_COOK_SECTION_CONTENT_MANIFEST_HASH) ==
           Section(second, EENGINE_WEB_COOK_SECTION_CONTENT_MANIFEST_HASH));
    for (std::uint32_t page = 0u; page < pageCount; ++page) {
        assert(Section(first, EENGINE_WEB_COOK_SECTION_PAGE_BYTES, page) ==
               Section(second, EENGINE_WEB_COOK_SECTION_PAGE_BYTES, page));
    }

    // The Web profile emits one Product asset per canonical material domain so
    // a GLB mesh's primitives stay independently addressable by instance.
    const std::vector<std::uint8_t> twoDomains = CanonicalDomains(2u);
    const std::uintptr_t multi = eengine_web_geometry_cook(
        twoDomains.data(), twoDomains.size(), recipe.data(), recipe.size(),
        8u * 1024u * 1024u);
    if (!multi) throw std::runtime_error(LastError());
    assert(Section(multi, EENGINE_WEB_COOK_SECTION_ASSET_RECORDS).size() == 256u);
    assert(Section(multi, EENGINE_WEB_COOK_SECTION_ROOT_NODE_IDS).size() >= 8u);
    eengine_web_geometry_cook_destroy(multi);

    // A multi-mesh GLB can exceed the 255 vertex-format limit of a single merged
    // asset. Each domain must therefore stay its own asset.
    constexpr std::size_t manyDomains = 260u;
    const std::vector<std::uint8_t> many = CanonicalDomains(manyDomains);
    const std::uintptr_t manyHandle = eengine_web_geometry_cook(
        many.data(), many.size(), recipe.data(), recipe.size(),
        64u * 1024u * 1024u);
    if (!manyHandle) throw std::runtime_error(LastError());
    assert(Section(manyHandle, EENGINE_WEB_COOK_SECTION_ASSET_RECORDS).size() == manyDomains * 128u);
    eengine_web_geometry_cook_destroy(manyHandle);

    std::vector<std::uint8_t> corrupt = canonical;
    U32(corrupt, 16u, std::uint32_t(corrupt.size() - 16u));
    assert(eengine_web_geometry_cook(
        corrupt.data(), corrupt.size(), recipe.data(), recipe.size(),
        8u * 1024u * 1024u) == 0u);
    assert(!LastError().empty());
    assert(eengine_web_geometry_cook(
        canonical.data(), canonical.size(), recipe.data(), recipe.size(),
        kGeometryPageBytesV4 - 1u) == 0u);
    assert(!LastError().empty());

    eengine_web_geometry_cook_destroy(second);
    eengine_web_geometry_cook_destroy(first);
    std::cout << "web geometry cooker ABI oracle passed\n";
    return 0;
} catch (const std::exception& error) {
    std::cerr << "web geometry cooker ABI oracle failed: " << error.what() << std::endl;
    return 1;
}
