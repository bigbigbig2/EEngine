// Position quantization oracle (vegetation M1-5).
//   position-quantization-oracle <out-dir>
// 1. A UV sphere split into two material domains (a contact seam) and a 200 m terrain grid
//    cooked as ABI V5: ValidateQuantizedAssetV5 passes (no cracks across meshlets, LOD levels
//    and domains; per-axis error ≤ q/2; bounds contain the decoded geometry); the terrain
//    exercises wide meshlets.
// 2. The terrain split into two assets sharing a column of vertices, cooked independently
//    with the same step: every shared vertex decodes to identical bits in both assets.
// 3. Determinism (two cooks, 1 vs 4 threads), corruption rejection, step selection, recipe
//    profile checks.
// 4. Writes group-v5.bin (format record + one serialized group + C++ decoded positions) for
//    the TS decoder cross-check in vegetation-position-quantization.test.mjs.
#include "eengine_asset/CanonicalGeometry.h"
#include "eengine_asset/OegPackCodec.h"
#include "eengine_asset/PositionQuantization.h"

#include <cfloat>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <iostream>
#include <map>

using namespace eengine::asset;

namespace {

int failures = 0;
void Check(bool ok, const char* what) {
    if (!ok) { std::fprintf(stderr, "FAIL: %s\n", what); ++failures; }
}

CanonicalVertex Vertex(float x, float y, float z, float nx, float ny, float nz, float u, float v) {
    CanonicalVertex c;
    c.position[0] = x; c.position[1] = y; c.position[2] = z;
    c.normal[0] = nx; c.normal[1] = ny; c.normal[2] = nz;
    c.uv0[0] = u; c.uv0[1] = v;
    return c;
}

MaterialDomain Domain(std::uint32_t material) {
    MaterialDomain d;
    d.materialId = material;
    d.meshletFlags = kMeshletOpaque | kMeshletCastsShadow;
    d.attributeMask = kAttributePosition | kAttributeNormal | kAttributeUv0;
    return d;
}

/** UV sphere; rings above `split` go to domain 0, below to domain 1 (shared seam ring). */
CanonicalGeometryAsset Sphere(int rings, int sectors, float radius, int split) {
    CanonicalGeometryAsset a;
    a.sourceName = "sphere";
    for (int part = 0; part < 2; ++part) {
        auto d = Domain(std::uint32_t(part));
        const int r0 = part == 0 ? 0 : split, r1 = part == 0 ? split : rings;
        for (int r = r0; r <= r1; ++r)
            for (int s = 0; s <= sectors; ++s) {
                const float th = 3.14159265f * float(r) / float(rings), ph = 6.2831853f * float(s) / float(sectors);
                const float x = std::sin(th) * std::cos(ph), y = std::cos(th), z = std::sin(th) * std::sin(ph);
                d.vertices.push_back(Vertex(x * radius + 0.3f, y * radius - 1.7f, z * radius + 2.9f, x, y, z, float(s) / float(sectors), float(r) / float(rings)));
            }
        const auto at = [&](int r, int s) { return std::uint32_t((r - r0) * (sectors + 1) + s); };
        for (int r = r0; r < r1; ++r)
            for (int s = 0; s < sectors; ++s) {
                d.indices.insert(d.indices.end(), {at(r, s), at(r + 1, s), at(r + 1, s + 1)});
                d.indices.insert(d.indices.end(), {at(r, s), at(r + 1, s + 1), at(r, s + 1)});
            }
        a.domains.push_back(std::move(d));
    }
    ProtectCanonicalMaterialBoundariesV4(a);
    FinalizeCanonicalGeometryAssetV4(a);
    return a;
}

float Height(float x, float z) { return 6.0f * std::sin(x * 0.041f) * std::cos(z * 0.037f) + 1.5f * std::sin(x * 0.21f + z * 0.17f); }

/** Terrain grid of cellsX × cellsZ quads over [x0, x1] × [-100, 100]. */
CanonicalGeometryAsset Terrain(float x0, float x1, int cellsX, int cellsZ) {
    CanonicalGeometryAsset a;
    a.sourceName = "terrain";
    auto d = Domain(7u);
    for (int j = 0; j <= cellsZ; ++j)
        for (int i = 0; i <= cellsX; ++i) {
            const float x = x0 + (x1 - x0) * float(i) / float(cellsX), z = -100.0f + 200.0f * float(j) / float(cellsZ);
            d.vertices.push_back(Vertex(x, Height(x, z), z, 0, 1, 0, x / 200.0f, z / 200.0f));
        }
    const auto at = [&](int i, int j) { return std::uint32_t(j * (cellsX + 1) + i); };
    for (int j = 0; j < cellsZ; ++j)
        for (int i = 0; i < cellsX; ++i) {
            d.indices.insert(d.indices.end(), {at(i, j), at(i, j + 1), at(i + 1, j + 1)});
            d.indices.insert(d.indices.end(), {at(i, j), at(i + 1, j + 1), at(i + 1, j)});
        }
    // Spatial cuts keep their open border, like the cooker's domain split.
    d.preserveOpenBoundary = true;
    a.domains.push_back(std::move(d));
    FinalizeCanonicalGeometryAssetV4(a);
    return a;
}

GeometryCookRecipeV4 RecipeV5(int step) {
    GeometryCookRecipeV4 r;
    r.positionQuantization = kPositionQuantizedV5;
    r.positionStepLog2 = step;
    return r;
}

/** Decoded positions of every source-identified vertex, keyed by source position bits. */
std::map<std::array<std::uint32_t, 3>, std::array<std::uint32_t, 3>> DecodedBySource(const CookedAssetV5& asset, const CanonicalGeometryAsset& source) {
    std::vector<const float*> positions;
    for (const auto& d : source.domains) for (const auto& v : d.vertices) positions.push_back(v.position);
    std::map<std::array<std::uint32_t, 3>, std::array<std::uint32_t, 3>> out;
    for (const auto& group : asset.groups) {
        GroupHeaderV5 header{};
        DecodeRecordV4(group.bytes.data(), &header);
        std::size_t cursor = 0u;
        for (std::uint32_t i = 0u; i < header.meshletCount; ++i) {
            MeshletHeaderV5 m{};
            DecodeRecordV5(group.bytes.data() + header.meshletHeaderOffset + i * layout_v5::meshletHeaderBytes, &m);
            for (std::uint32_t local = 0u; local < m.vertexCount; ++local, ++cursor) {
                const auto id = group.sourceVertexIds[cursor];
                if (id == kInvalidId) continue;
                const auto decoded = DecodeMeshletPositionV5(group.bytes.data(), m, asset.vertexFormats[header.vertexFormatId], local);
                std::array<std::uint32_t, 3> key{}, value{};
                std::memcpy(key.data(), positions[id], 12u);
                std::memcpy(value.data(), decoded.data(), 12u);
                out.emplace(key, value);
            }
        }
    }
    return out;
}

bool Rejects(const CookedAssetV5& asset, const CanonicalGeometryAsset& source) {
    try { ValidateQuantizedAssetV5(asset, source); return false; } catch (const std::exception&) { return true; }
}

}  // namespace

int main(int argc, char** argv) {
    if (argc != 2) { std::fprintf(stderr, "usage: position-quantization-oracle <out-dir>\n"); return 2; }
    try {
        // Step selection.
        Check(ChoosePositionStepLog2V5(1.25e-4, 100.0) == -13, "0.125 mm tolerance selects q = 2^-13");
        Check(ChoosePositionStepLog2V5(2.5e-4, 100.0) == -12, "0.25 mm tolerance selects q = 2^-12");
        Check(ChoosePositionStepLog2V5(1.25e-4, 5000.0) == -11, "coordinates beyond 2^24·q raise the step");
        bool threw = false;
        try { ChoosePositionStepLog2V5(0.0, 1.0); } catch (const std::exception&) { threw = true; }
        Check(threw, "zero tolerance is rejected");

        // Recipe profiles.
        GeometryCookRecipeV4 v4;
        Check(CanonicalRecipeJson(v4).find("positionStepLog2") == std::string::npos, "V4 recipe JSON is unchanged");
        Check(CanonicalRecipeJson(RecipeV5(-13)).find("\"positionStepLog2\":-13") != std::string::npos, "V5 recipe JSON carries the step");
        auto bad = RecipeV5(-30);
        threw = false;
        try { ValidateRecipe(bad); } catch (const std::exception&) { threw = true; }
        Check(threw, "step outside [-24, 8] is rejected");

        const auto sphere = Sphere(48, 96, 3.0f, 20);
        const int step = ChoosePositionStepLog2V5(1.25e-4, 6.0);
        CookEvidenceV4 evidence;
        threw = false;
        try { CookGeometryAssetV4(sphere, RecipeV5(step), evidence); } catch (const std::exception&) { threw = true; }
        Check(threw, "V4 cook refuses the quantized profile");
        threw = false;
        try { CookGeometryAssetV5(sphere, v4, evidence); } catch (const std::exception&) { threw = true; }
        Check(threw, "V5 cook refuses the float profile");

        const auto cookedSphere = CookGeometryAssetV5(sphere, RecipeV5(step), evidence, {1u});
        const auto sphereCheck = ValidateQuantizedAssetV5(cookedSphere, sphere);
        Check(sphereCheck.sharedOccurrences > 1000u, "sphere shares vertices across meshlets and LODs");
        Check(cookedSphere.vertexFormats.size() == 2u, "two material domains, two format records");
        CookEvidenceV4 e2;
        const auto again = CookGeometryAssetV5(sphere, RecipeV5(step), e2, {4u});
        bool identical = again.groups.size() == cookedSphere.groups.size();
        for (std::size_t i = 0u; identical && i < again.groups.size(); ++i) identical = again.groups[i].bytes == cookedSphere.groups[i].bytes;
        Check(identical, "V5 cook is deterministic and thread-count independent");

        const int terrainStep = ChoosePositionStepLog2V5(2.5e-4, 120.0);
        const auto terrain = Terrain(-100.0f, 100.0f, 160, 160);
        CookEvidenceV4 e3;
        const auto cookedTerrain = CookGeometryAssetV5(terrain, RecipeV5(terrainStep), e3);
        const auto terrainCheck = ValidateQuantizedAssetV5(cookedTerrain, terrain);
        Check(terrainCheck.wideMeshlets > 0u, "large terrain triangles exercise wide meshlets");
        Check(terrainCheck.wideMeshlets < terrainCheck.meshlets, "not every terrain meshlet is wide");

        // Two spatial cuts with a shared column at x = 0, cooked independently with one step.
        const auto left = Terrain(-100.0f, 0.0f, 80, 160), right = Terrain(0.0f, 100.0f, 80, 160);
        CookEvidenceV4 el, er;
        const auto cookedLeft = CookGeometryAssetV5(left, RecipeV5(terrainStep), el);
        const auto cookedRight = CookGeometryAssetV5(right, RecipeV5(terrainStep), er);
        ValidateQuantizedAssetV5(cookedLeft, left);
        ValidateQuantizedAssetV5(cookedRight, right);
        const auto a = DecodedBySource(cookedLeft, left), b = DecodedBySource(cookedRight, right);
        std::uint64_t seam = 0u, seamMismatch = 0u;
        for (const auto& [key, value] : a) {
            const auto it = b.find(key);
            if (it == b.end()) continue;
            ++seam;
            if (it->second != value) ++seamMismatch;
        }
        Check(seam >= 161u, "the shared column is present in both cuts");
        Check(seamMismatch == 0u, "cross-asset seam decodes bit-identically");

        // Corruption.
        int attempted = 0, rejected = 0;
        const auto corrupt = [&](auto mutate, const char* what) {
            auto copy = cookedSphere;
            mutate(copy);
            ++attempted;
            if (Rejects(copy, sphere)) ++rejected; else std::fprintf(stderr, "FAIL: corruption accepted: %s\n", what);
        };
        const auto meshletAt = [](CookedAssetV5& asset, std::size_t group, std::uint32_t index) {
            GroupHeaderV5 header{};
            DecodeRecordV4(asset.groups[group].bytes.data(), &header);
            return asset.groups[group].bytes.data() + header.meshletHeaderOffset + index * layout_v5::meshletHeaderBytes;
        };
        const std::size_t leaf = cookedSphere.groups.size() - 1u;
        corrupt([&](CookedAssetV5& c) { auto* p = meshletAt(c, leaf, 0); MeshletHeaderV5 m{}; DecodeRecordV5(p, &m); m.positionOrigin[1] += 1; EncodeRecordV5(p, m); }, "origin + 1");
        corrupt([&](CookedAssetV5& c) { auto* p = meshletAt(c, leaf, 0); MeshletHeaderV5 m{}; DecodeRecordV5(p, &m); m.flags |= kMeshletV5WidePosition; EncodeRecordV5(p, m); }, "spurious wide flag");
        corrupt([&](CookedAssetV5& c) { auto* p = meshletAt(c, leaf, 0); MeshletHeaderV5 m{}; DecodeRecordV5(p, &m); m.bboxMax[0] = std::nextafter(m.bboxMax[0], -FLT_MAX); EncodeRecordV5(p, m); }, "meshlet bounds shrunk by one ulp");
        corrupt([&](CookedAssetV5& c) { c.vertexFormats[0].positionStepLog2 = std::int8_t(step + 1); }, "format step differs");
        corrupt([&](CookedAssetV5& c) {
            for (auto& g : c.groups) {
                GroupHeaderV5 h{}; DecodeRecordV4(g.bytes.data(), &h);
                if (h.parentError != FLT_MAX) { h.parentError = 0.0f; EncodeRecordV4(g.bytes.data(), h); return; }
            }
        }, "group error without the quantization term");
        corrupt([&](CookedAssetV5& c) {
            auto* p = meshletAt(c, leaf, 0); MeshletHeaderV5 m{}; DecodeRecordV5(p, &m);
            c.groups[leaf].bytes[m.vertexByteOffset] ^= 0x01u;
        }, "one position bit flipped");
        Check(rejected == attempted, "every corruption is rejected");

        // TS cross-check payload: format record, group bytes, decoded positions of every meshlet.
        const auto& group = cookedSphere.groups[leaf];
        GroupHeaderV5 header{};
        DecodeRecordV4(group.bytes.data(), &header);
        std::vector<float> decoded;
        for (std::uint32_t i = 0u; i < header.meshletCount; ++i) {
            MeshletHeaderV5 m{};
            DecodeRecordV5(group.bytes.data() + header.meshletHeaderOffset + i * layout_v5::meshletHeaderBytes, &m);
            for (std::uint32_t local = 0u; local < m.vertexCount; ++local) {
                const auto p = DecodeMeshletPositionV5(group.bytes.data(), m, cookedSphere.vertexFormats[header.vertexFormatId], local);
                decoded.insert(decoded.end(), p.begin(), p.end());
            }
        }
        // Same for one wide terrain group.
        std::size_t wideGroup = cookedTerrain.groups.size();
        for (std::size_t g = 0u; g < cookedTerrain.groups.size() && wideGroup == cookedTerrain.groups.size(); ++g) {
            GroupHeaderV5 h{}; DecodeRecordV4(cookedTerrain.groups[g].bytes.data(), &h);
            for (std::uint32_t i = 0u; i < h.meshletCount; ++i) {
                MeshletHeaderV5 m{}; DecodeRecordV5(cookedTerrain.groups[g].bytes.data() + h.meshletHeaderOffset + i * layout_v5::meshletHeaderBytes, &m);
                if (m.flags & kMeshletV5WidePosition) { wideGroup = g; break; }
            }
        }
        std::vector<float> wideDecoded;
        const auto& wg = cookedTerrain.groups.at(wideGroup);
        GroupHeaderV5 wh{};
        DecodeRecordV4(wg.bytes.data(), &wh);
        for (std::uint32_t i = 0u; i < wh.meshletCount; ++i) {
            MeshletHeaderV5 m{}; DecodeRecordV5(wg.bytes.data() + wh.meshletHeaderOffset + i * layout_v5::meshletHeaderBytes, &m);
            for (std::uint32_t local = 0u; local < m.vertexCount; ++local) {
                const auto p = DecodeMeshletPositionV5(wg.bytes.data(), m, cookedTerrain.vertexFormats[wh.vertexFormatId], local);
                wideDecoded.insert(wideDecoded.end(), p.begin(), p.end());
            }
        }
        std::ofstream file(std::string(argv[1]) + "/group-v5.bin", std::ios::binary);
        const auto writeU32 = [&](std::uint32_t v) { file.write(reinterpret_cast<const char*>(&v), 4); };
        const auto writeBlock = [&](const VertexFormatRecordV5& format, const std::vector<std::uint8_t>& bytes, const std::vector<float>& values) {
            std::uint8_t record[16];
            EncodeRecordV5(record, format);
            file.write(reinterpret_cast<const char*>(record), 16);
            writeU32(std::uint32_t(bytes.size()));
            file.write(reinterpret_cast<const char*>(bytes.data()), std::streamsize(bytes.size()));
            writeU32(std::uint32_t(values.size()));
            file.write(reinterpret_cast<const char*>(values.data()), std::streamsize(values.size() * 4u));
        };
        writeU32(2u);
        writeBlock(cookedSphere.vertexFormats[header.vertexFormatId], group.bytes, decoded);
        writeBlock(cookedTerrain.vertexFormats[wh.vertexFormatId], wg.bytes, wideDecoded);
        if (!file) throw std::runtime_error("cannot write group-v5.bin");

        std::cout << "{\"failures\":" << failures << ",\"step\":" << step << ",\"terrainStep\":" << terrainStep
                  << ",\"sphere\":" << QuantizationCheckJsonV5(sphereCheck) << ",\"terrain\":" << QuantizationCheckJsonV5(terrainCheck)
                  << ",\"seamVertices\":" << seam << ",\"rejected\":" << rejected << ",\"attempted\":" << attempted << "}\n";
        return failures == 0 ? 0 : 1;
    } catch (const std::exception& error) {
        std::fprintf(stderr, "position-quantization-oracle: %s\n", error.what());
        return 3;
    }
}
