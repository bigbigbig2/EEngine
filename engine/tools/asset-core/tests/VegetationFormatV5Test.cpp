// Layout oracle for geometry ABI V5 / OEGPACK 7 / vegetation records.
// Writes every record, filled with fixed sample values, to <out>/vegetation-v5-layout.bin.
// engine/tests/contract/vegetation-format-v5.test.mjs encodes the same values in TS
// and compares bytes in both directions. Keep the order and values in sync with that test.
#include "eengine_asset/GeometryAbi.h"
#include "eengine_asset/OegPackFormat.h"
#include "eengine_asset/VegetationFormat.h"

#include <cstdio>
#include <cstring>
#include <fstream>
#include <string>
#include <tuple>
#include <vector>

using namespace eengine::asset;

namespace {

std::vector<unsigned char> output;

template <typename T>
void emit(const T& value) {
    const auto* bytes = reinterpret_cast<const unsigned char*>(&value);
    output.insert(output.end(), bytes, bytes + sizeof(T));
}

template <typename T>
T zeroed() {
    T value;
    std::memset(&value, 0, sizeof(T));
    return value;
}

}  // namespace

int main(int argc, char** argv) {
    if (argc != 2) {
        std::fprintf(stderr, "usage: vegetation-format-oracle <out-dir>\n");
        return 2;
    }

    auto header = zeroed<OegPackHeaderV5>();
    std::memcpy(header.magic, kOegPackMagicV4.data(), 8);
    header.formatMajor = kOegPackFormatMajorV5;
    header.formatMinor = kOegPackFormatMinorV5;
    header.endianMarker = kOegPackEndianMarker;
    header.headerBytes = kOegPackHeaderBytesV5;
    header.pageShift = kGeometryPageShiftV4;
    header.pageBytes = kGeometryPageBytesV4;
    header.fileBytes = 0x40000ull;
    header.vegetationSectionOffset = 0x1000ull;
    header.vegetationSectionBytes = 0x2345ull;
    header.atlasBlobOffset = 0x10000ull;
    header.atlasBlobBytes = 0x20000ull;
    header.groundBlobOffset = 0x30000ull;
    header.groundBlobBytes = 0x400ull;
    for (unsigned i = 0; i < 16; ++i) header.bakeEnvironmentHash128[i] = static_cast<std::uint8_t>(i + 1u);
    emit(header);

    auto meshlet = zeroed<MeshletHeaderV5>();
    meshlet.vertexCount = 64;
    meshlet.triangleCount = 124;
    meshlet.flags = 0x11;
    meshlet.vertexByteOffset = 256;
    meshlet.triangleByteOffset = 1024;
    meshlet.refineGroupId = 7;
    meshlet.materialId = 3;
    const float bmin[3] = {-1.0f, -2.0f, -3.0f}, bmax[3] = {4.0f, 5.0f, 6.0f};
    std::memcpy(meshlet.bboxMin, bmin, sizeof bmin);
    std::memcpy(meshlet.bboxMax, bmax, sizeof bmax);
    meshlet.positionOrigin[0] = -100000;
    meshlet.positionOrigin[1] = 2;
    meshlet.positionOrigin[2] = 16777000;
    emit(meshlet);

    for (const auto& [mask, sign, step] : {std::tuple<std::uint16_t, std::uint8_t, std::int8_t>{63u, 2u, -14},
                                           {3u, 0u, -10}, {7u, 1u, -20}}) {
        const auto format = GeometryVertexFormatV5(mask, sign, step);
        if (!IsGeometryVertexFormatV5(format)) return 3;
        emit(format);
    }

    auto cluster = zeroed<VoxelClusterHeaderV5>();
    cluster.origin[0] = 1.5f;
    cluster.origin[1] = -2.25f;
    cluster.origin[2] = 3.0f;
    cluster.voxelSize = 0.125f;
    cluster.firstBrick = 9;
    cluster.brickCount = 128;
    cluster.flags = 1;
    cluster.firstAttribute = 77;
    cluster.refineGroupId = kInvalidId;
    emit(cluster);

    auto brick = zeroed<VoxelBrickV5>();
    brick.occupancy[0] = 0xdeadbeefu;
    brick.occupancy[1] = 0x01234567u;
    brick.brickCoord = PackBrickCoordV5(1, 2, 3);
    brick.attributeOffset = 11;
    emit(brick);

    auto attribute = zeroed<VoxelAttributeV5>();
    attribute.sqrtAlbedoRgb565 = 0xf81f;
    attribute.normalOct[0] = -127;
    attribute.normalOct[1] = 64;
    attribute.normalCoherence = 200;
    attribute.coverage = 255;
    attribute.transmission = 17;
    attribute.ao = 99;
    emit(attribute);

    for (std::uint32_t i = 0; i < kVegetationTableCountV5; ++i) {
        VegetationTableEntryV5 entry{208ull + i * 1000ull, i, kVegetationTableStrideV5[i]};
        emit(entry);
    }

    auto assembly = zeroed<AssemblyRecordV5>();
    const float sphere[4] = {0.0f, 10.0f, 0.0f, 12.0f}, amin[3] = {-6.0f, 0.0f, -6.0f}, amax[3] = {6.0f, 20.0f, 6.0f};
    std::memcpy(assembly.boundsSphere, sphere, sizeof sphere);
    std::memcpy(assembly.boundsMin, amin, sizeof amin);
    std::memcpy(assembly.boundsMax, amax, sizeof amax);
    assembly.firstDomain = 5;
    assembly.domainCount = 3;
    assembly.flags = static_cast<std::uint16_t>(kAssemblyClassTree) | static_cast<std::uint16_t>(kAssemblyHasImpostor);
    assembly.impostor = 2;
    assembly.lodScale = 1.25f;
    assembly.cullDistance = 0.0f;
    assembly.queryCutError = 0.05f;
    emit(assembly);

    emit(AssemblyDomainV5{40u, 100u, 25u, 7u});

    auto part = zeroed<PartInstanceV5>();
    for (unsigned i = 0; i < 12; ++i) part.partToAssembly[i] = static_cast<float>(i) * 0.5f - 2.0f;
    part.partAsset = 41;
    part.bone = 0xffffu;
    part.flags = 1;
    part.proxyGroup = 900;
    emit(part);

    emit(PartProxyRecordV5{900u, 40u, 13u, 0.0625f});

    auto impostor = zeroed<ImpostorDescriptorV5>();
    const float cr[4] = {0.0f, 9.0f, 0.0f, 11.0f}, imin[3] = {-5.0f, 0.0f, -5.0f}, imax[3] = {5.0f, 18.0f, 5.0f};
    std::memcpy(impostor.centerRadius, cr, sizeof cr);
    std::memcpy(impostor.boxMin, imin, sizeof imin);
    std::memcpy(impostor.boxMax, imax, sizeof imax);
    impostor.grid = 12;
    impostor.mips = 6;
    impostor.klass = 0;
    impostor.flags = 1;
    impostor.texelMetres = 0.02f;
    impostor.frameHalfExtentF16[0] = 0x48c0u; // 9.5
    impostor.frameHalfExtentF16[1] = 0x4980u; // 11
    impostor.frameRes[0] = 256;
    impostor.frameRes[1] = 384;
    impostor.firstFrameLocation = 288;
    impostor.transmissionRgb8 = 0x00336699u;
    emit(impostor);

    emit(PackFrameLocationV5(5u, 17u, 1023u));

    auto page = zeroed<AtlasPageV5>();
    page.pool = kAtlasPoolFull;
    page.codec = kAtlasCodecBc;
    page.layer = 63;
    page.bytes = 4194304u;
    page.blobOffset = 0x123456789ull;
    emit(page);

    emit(GroundTileV5{12u, 400u, 8u, 4u, 0.5f});
    emit(zeroed<SkeletonRecordV5>());

    auto grid = zeroed<ImpostorDepthGridV5>();
    for (unsigned i = 0; i < 289; ++i) grid.height[i] = static_cast<std::uint8_t>((i * 7u) & 0xffu);
    for (unsigned i = 0; i < 8; ++i) grid.emptyCellMask[i] = 0x11111111u * i;
    emit(grid);

    auto instancePage = zeroed<PartInstancePageV5>();
    for (unsigned i = 0; i < 16; ++i) instancePage.sha256Prefix[i] = static_cast<std::uint8_t>(0xa0u + i);
    instancePage.firstEntry = 2048u;
    instancePage.entryCount = 1024u;
    emit(instancePage);

    auto packImport = zeroed<PackImportV5>();
    for (unsigned i = 0; i < 32; ++i) packImport.packContentHash[i] = static_cast<std::uint8_t>(i * 5u + 1u);
    packImport.assetCount = 173u;
    emit(packImport);

    auto plant = zeroed<PlantRecordV5>();
    plant.firstInstanceRow = 1000;
    plant.domainCount = 2;
    plant.flags = kPlantImpostorAllowed | kPlantHasCullDistance;
    plant.assembly = 4;
    plant.cell = 77;
    plant.seed = 0xcafebabeu;
    plant.tint = 0x8040ff20u;
    plant.lodScaleF16 = 0x3e00u;    // 1.5
    plant.cullDistanceF16 = 0x5bd0u; // 250
    emit(plant);

    auto cell = zeroed<CellRecordV5>();
    const float cmin[3] = {-64.0f, 0.0f, -64.0f}, cmax[3] = {64.0f, 40.0f, 64.0f};
    std::memcpy(cell.boundsMin, cmin, sizeof cmin);
    std::memcpy(cell.boundsMax, cmax, sizeof cmax);
    cell.firstPlant = 300;
    cell.plantCount = 120;
    cell.maxCullDistance = 500.0f;
    cell.firstGroundTile = 9;
    cell.groundTileCount = 4;
    emit(cell);

    // Quantized decode samples: origin + u, scaled by 2^step.
    const float decoded[3] = {DecodeQuantizedAxisV5(-100000, 65535u, -14), DecodeQuantizedAxisV5(2, 7u, 3),
                              DecodeQuantizedAxisV5(16777000, 215u, -24)};
    emit(decoded);

    std::ofstream file(std::string(argv[1]) + "/vegetation-v5-layout.bin", std::ios::binary);
    if (!file) return 4;
    file.write(reinterpret_cast<const char*>(output.data()), static_cast<std::streamsize>(output.size()));
    const bool ok = static_cast<bool>(file);
    std::printf("%zu\n", output.size());
    return ok ? 0 : 5;
}
