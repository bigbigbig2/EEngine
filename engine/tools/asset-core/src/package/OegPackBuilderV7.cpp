// M2-1c-i: OEGPACK 7 build core shared by the native writer and the Web cooker. No windows.h,
// no filesystem. Moved verbatim from WritePackV7 (M1-7 / M1-8); output bytes are unchanged.
#include "eengine_asset/OegPackBuilderV7.h"
#include "eengine_asset/OegPackWriter.h"
#include "eengine_asset/DecodedGeometryProduct.h"
#include "eengine_asset/OegPackCodec.h"
#include "eengine_asset/PositionQuantization.h"
#include "eengine_asset/VegetationFormat.h"

#include "OegPackBlocks.h"
#include "../ParallelFor.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <stdexcept>
#include <string>
#include <vector>

namespace eengine::asset {
namespace {

using pack_detail::EncodedBlock;
using pack_detail::EncodeBlock;
using pack_detail::WriteBlockRecord;

std::uint64_t AlignUpV7(std::uint64_t value, std::uint64_t alignment) {
    return (value + alignment - 1u) & ~(alignment - 1u);
}

template <typename T>
void WriteRecordsV7(std::vector<std::uint8_t>& bytes, std::uint64_t offset, const std::vector<T>& values) {
    if (values.empty()) return;
    if (offset + values.size() * sizeof(T) > bytes.size()) throw std::runtime_error("OEGPACK 7 record table exceeds metadata");
    for (std::size_t i = 0u; i < values.size(); ++i) EncodeRecordV4(bytes.data() + offset + i * sizeof(T), values[i]);
}

void WriteFormatsV7(std::vector<std::uint8_t>& bytes, std::uint64_t offset, const std::vector<VertexFormatRecordV5>& formats) {
    if (offset + formats.size() * sizeof(VertexFormatRecordV5) > bytes.size()) throw std::runtime_error("OEGPACK 7 vertex formats exceed metadata");
    for (std::size_t i = 0u; i < formats.size(); ++i) EncodeRecordV5(bytes.data() + offset + i * sizeof(VertexFormatRecordV5), formats[i]);
}

void WriteHeaderV7(std::vector<std::uint8_t>& bytes, const OegPackHeaderV5& header) {
    // Little-endian host (checked by the caller); the struct layout is pinned by static_asserts.
    std::memcpy(bytes.data(), &header, sizeof(header));
}

}  // namespace

BuiltOegPackV7 BuildOegPackV7(std::vector<CookedAssetV5> assets, const Hash256& productRecipeHash,
                              const VegetationPackInputV7& vegetation, std::uint32_t workerCount,
                              OegPackSinkV7& sink, const MeshSdfSectionV1* meshSdf) {
    const std::uint32_t marker = 0x01020304u;
    if (*reinterpret_cast<const std::uint8_t*>(&marker) != 0x04u) throw std::runtime_error("OEGPACK 7 writer requires a little-endian host");
    // §3.11 / decision (18): the writer owns tables 3, 11 and 12; it appends 11 and 12 to the section end.
    std::vector<std::uint8_t> vegetationSection = vegetation.section;
    const auto& partInstances = vegetation.partInstances;
    if (vegetationSection.empty() && (!partInstances.empty() || !vegetation.imports.empty())) {
        vegetationSection.assign(kVegetationDirectoryBytesV5, 0u);
        for (std::uint32_t t = 0u; t < kVegetationTableCountV5; ++t) {
            const VegetationTableEntryV5 entry{0u, 0u, kVegetationTableStrideV5[t]};
            std::memcpy(vegetationSection.data() + t * sizeof(entry), &entry, sizeof(entry));
        }
    }
    if (!vegetationSection.empty() && (vegetationSection.size() < kVegetationDirectoryBytesV5 || vegetationSection.size() % 16u != 0u))
        throw std::runtime_error("vegetation section must hold its directory and be 16-byte sized");
    if (partInstances.size() >= kInvalidId || vegetation.imports.size() >= kInvalidId) throw std::runtime_error("vegetation table count overflows u32");
    std::vector<PartInstancePageV5> instancePages;
    for (std::size_t first = 0u; first < partInstances.size(); first += kPartInstancesPerPageV5) {
        PartInstancePageV5 page{};
        page.firstEntry = std::uint32_t(first);
        page.entryCount = std::uint32_t(std::min<std::size_t>(kPartInstancesPerPageV5, partInstances.size() - first));
        const auto digest = Sha256(reinterpret_cast<const std::uint8_t*>(partInstances.data() + first), std::size_t(page.entryCount) * sizeof(PartInstanceV5));
        std::copy(digest.begin(), digest.begin() + 16, page.sha256Prefix);
        instancePages.push_back(page);
    }
    if (!vegetationSection.empty()) {
        for (std::uint32_t t : {std::uint32_t(kVegetationPartInstance), std::uint32_t(kVegetationPartInstancePage), std::uint32_t(kVegetationPackImport)}) {
            VegetationTableEntryV5 entry{};
            std::memcpy(&entry, vegetationSection.data() + t * sizeof(entry), sizeof(entry));
            if (entry.offset != 0u || entry.count != 0u || entry.stride != kVegetationTableStrideV5[t])
                throw std::runtime_error("vegetation tables 3 / 11 / 12 are owned by the writer");
        }
        const auto appendTable = [&](std::uint32_t t, const void* data, std::size_t count) {
            if (count == 0u) return;
            const std::size_t at = vegetationSection.size(), bytes = count * kVegetationTableStrideV5[t];
            vegetationSection.resize(std::size_t(AlignUpV7(at + bytes, 16u)), 0u);
            std::memcpy(vegetationSection.data() + at, data, bytes);
            const VegetationTableEntryV5 entry{at, std::uint32_t(count), kVegetationTableStrideV5[t]};
            std::memcpy(vegetationSection.data() + t * sizeof(entry), &entry, sizeof(entry));
        };
        appendTable(kVegetationPartInstancePage, instancePages.data(), instancePages.size());
        appendTable(kVegetationPackImport, vegetation.imports.data(), vegetation.imports.size());
    }
    if (!vegetationSection.empty()) {
        VegetationTableEntryV5 entry{};
        std::memcpy(&entry, vegetationSection.data() + kVegetationAssembly * sizeof(entry), sizeof(entry));
        if (entry.offset + std::uint64_t(entry.count) * sizeof(AssemblyRecordV5) > vegetationSection.size())
            throw std::runtime_error("vegetation assembly table exceeds the section");
        for (std::uint32_t i = 0u; i < entry.count; ++i) {
            AssemblyRecordV5 assembly{};
            std::memcpy(&assembly, vegetationSection.data() + entry.offset + std::uint64_t(i) * sizeof(assembly), sizeof(assembly));
            if ((assembly.flags & kAssemblyReservedMustBeZero) != 0u) throw std::runtime_error("Vegetation section: assembly reserved flag bit 2 must be zero");
        }
    }
    DecodedGeometryProductV5 product = PackDecodedGeometryProductV5(std::move(assets), productRecipeHash);
    // Decision (27): reserved (former voxel) bits stay 0 before anything is written.
    for (const auto& asset : product.assets) if ((asset.flags & kAssetV5ReservedMustBeZero) != 0u) throw std::runtime_error("asset reserved flag bit 3 must be zero");
    for (const auto& group : product.groups) if ((group.flags & kGroupV5ReservedMustBeZero) != 0u) throw std::runtime_error("group reserved flag bit 6 must be zero");
    // §3.9: bootstrap pages come first (the packing core sorts them to page ids 0..k-1).
    std::uint32_t bootstrapPages = 0u;
    for (const auto& page : product.pages) {
        if (page.bootstrap) { if (bootstrapPages != std::uint32_t(&page - product.pages.data())) throw std::runtime_error("bootstrap pages are not a page-id prefix"); ++bootstrapPages; }
    }

    OegPackHeaderV5 header{};
    std::copy(kOegPackMagicV4.begin(), kOegPackMagicV4.end(), header.magic);
    header.formatMajor = kOegPackFormatMajorV5; header.formatMinor = kOegPackFormatMinorV5;
    header.endianMarker = kOegPackEndianMarker; header.headerBytes = kOegPackHeaderBytesV5;
    header.pageShift = kGeometryPageShiftV4; header.pageBytes = kGeometryPageBytesV4;
    header.defaultCodec = kPageCodecZstdFrame;
    header.assetCount = std::uint32_t(product.assets.size()); header.rootNodeIndexCount = std::uint32_t(product.roots.size());
    header.hierarchyNodeCount = std::uint32_t(product.hierarchy.size()); header.groupCount = std::uint32_t(product.groups.size());
    header.pageCount = std::uint32_t(product.pages.size()); header.vertexFormatCount = std::uint32_t(product.formats.size());
    header.bootstrapPageCount = std::uint32_t(product.bootstrapPages.size());
    std::uint64_t cursor = sizeof(header);
    header.assetDirectoryOffset = cursor; cursor = AlignUpV7(cursor + product.assets.size() * sizeof(GeometryAssetRecordV5), 16u);
    header.rootNodeIndexOffset = cursor; cursor = AlignUpV7(cursor + product.roots.size() * 4u, 16u);
    header.hierarchyOffset = cursor; cursor = AlignUpV7(cursor + product.hierarchy.size() * sizeof(GeometryHierarchyNodeV5), 16u);
    header.groupDirectoryOffset = cursor; cursor = AlignUpV7(cursor + product.groups.size() * sizeof(GeometryGroupDirectoryV5), 16u);
    header.pageDirectoryOffset = cursor; cursor = AlignUpV7(cursor + product.pages.size() * 32u, 16u);
    header.bootstrapPageOffset = cursor; cursor = AlignUpV7(cursor + product.bootstrapPages.size() * 4u, 16u);
    header.vertexFormatOffset = cursor; cursor = AlignUpV7(cursor + product.formats.size() * sizeof(VertexFormatRecordV5), 16u);
    header.querySectionOffset = cursor; header.querySectionBytes = product.queryIndex.size();
    header.controlSectionOffset = AlignUpV7(cursor + header.querySectionBytes, 16u);
    header.controlSectionBytes = product.controlIndex.size();
    const std::uint64_t blockOffset = AlignUpV7(header.controlSectionOffset + header.controlSectionBytes, 16u);
    std::vector<EncodedBlock> blocks(product.pages.size() * 2u);
    cursor = blockOffset + blocks.size() * 64u;
    // §1 / decision (28): the mesh SDF section directory follows the block directory, before the
    // vegetation section; its pages follow every geometry page (outside the first frame).
    std::vector<std::uint8_t> sdfSection;
    if (meshSdf != nullptr) {
        if (meshSdf->assetCount != product.assets.size()) throw std::runtime_error("mesh SDF asset count differs from the product");
        if (meshSdf->pages.size() >= kInvalidId || meshSdf->section.empty()) throw std::runtime_error("mesh SDF section is invalid");
        sdfSection = meshSdf->section;
        header.sdfSectionOffset = AlignUpV7(cursor, 16u);
        header.sdfSectionBytes = sdfSection.size();
        cursor = header.sdfSectionOffset + header.sdfSectionBytes;
    } else {
        header.sdfSectionOffset = 0u; header.sdfSectionBytes = 0u;
    }
    if (!vegetationSection.empty()) {
        header.vegetationSectionOffset = AlignUpV7(cursor, 16u);
        header.vegetationSectionBytes = vegetationSection.size();
        cursor = header.vegetationSectionOffset + header.vegetationSectionBytes;
    }
    // Atlas and ground blobs arrive with M4 / M5; bakeEnvironmentHash128 stays zero without bakes.
    header.pageBlobOffset = AlignUpV7(cursor, 256u);

    {
        const std::vector<char> zeros(64u * 1024u, 0);
        for (std::uint64_t at = 0u; at < header.pageBlobOffset;) {
            const auto count = std::min<std::uint64_t>(zeros.size(), header.pageBlobOffset - at);
            sink.Append(reinterpret_cast<const std::uint8_t*>(zeros.data()), std::size_t(count));
            at += count;
        }
    }
    // Bounded window: at most `window` encoded page pairs are live; blocks stream in page order,
    // so the bootstrap prefix of the page ids is the first-frame prefix of the file.
    cursor = header.pageBlobOffset;
    // §3.11 page data order: bootstrap pages → (atlas, empty) → PartInstance blob (64 KiB aligned) → rest.
    std::uint64_t firstFrameEnd = 0u, partInstanceOffset = 0u;
    bool partInstanceWritten = false;
    const auto writePartInstanceBlob = [&]() {
        if (partInstanceWritten) return;
        partInstanceWritten = true;
        firstFrameEnd = cursor;
        if (firstFrameEnd > kVegetationFirstFrameLimitBytesV5)
            throw std::runtime_error("OEGPACK 7 first frame " + std::to_string(firstFrameEnd) + " B exceeds the 64 MiB limit");
        if (partInstances.empty()) return;
        const std::uint64_t aligned = AlignUpV7(cursor, kPartInstanceBlobAlignmentV5);
        const std::vector<char> pad(std::size_t(aligned - cursor), 0);
        if (!pad.empty()) sink.Append(reinterpret_cast<const std::uint8_t*>(pad.data()), std::size_t(pad.size()));
        partInstanceOffset = aligned;
        const std::uint64_t bytes = std::uint64_t(partInstances.size()) * sizeof(PartInstanceV5);
        sink.Append(reinterpret_cast<const std::uint8_t*>(reinterpret_cast<const char*>(partInstances.data())), std::size_t(bytes));
        cursor = aligned + bytes;
    };
    if (bootstrapPages == 0u) writePartInstanceBlob();
    const std::size_t window = std::max<std::size_t>(1u, std::max(workerCount, 1u)) * 2u;
    for (std::size_t first = 0u; first < product.pages.size(); first += window) {
        const std::size_t count = std::min(window, product.pages.size() - first);
        ParallelFor(count, std::max(1u, workerCount), [&](std::size_t local) {
            const std::size_t page = first + local;
            // Mesh transport (codec 2) parses 44-byte V4 meshlet headers; V5 pages stay on Zstd (decision M1-8 (7)).
            blocks[page * 2u] = EncodeBlock(product.pages[page].bytes, 0u, std::uint32_t(page), false);
            blocks[page * 2u + 1u] = EncodeBlock(product.queryPages[page], 1u, std::uint32_t(page), false);
        });
        for (std::size_t index = first * 2u; index < (first + count) * 2u; ++index) {
            if (index == std::size_t(bootstrapPages) * 2u) writePartInstanceBlob();
            auto& block = blocks[index];
            block.offset = cursor;
            cursor += block.encodedBytes;
            sink.Append(block.encoded.data(), std::size_t(block.encodedBytes));
            std::vector<std::uint8_t>().swap(block.encoded);
        }
    }
    writePartInstanceBlob();  // all pages bootstrap (or none): the blob follows them
    if (meshSdf != nullptr) {
        // Same block encoding as OEGPACK 6 (OegPackWriter.cpp WritePack): kind kAssetBlockKindMeshSdf, page order.
        std::vector<EncodedBlock> sdfBlocks(meshSdf->pages.size());
        ParallelFor(sdfBlocks.size(), std::max(1u, workerCount), [&](std::size_t page) {
            sdfBlocks[page] = EncodeBlock(meshSdf->pages[page], kAssetBlockKindMeshSdf, std::uint32_t(page));
        });
        for (std::size_t page = 0u; page < sdfBlocks.size(); ++page) {
            auto& block = sdfBlocks[page];
            block.offset = cursor;
            cursor += block.encodedBytes;
            sink.Append(block.encoded.data(), std::size_t(block.encodedBytes));
            std::vector<std::uint8_t>().swap(block.encoded);
            WriteBlockRecord(sdfSection.data() + meshSdf->layout.pageDirectoryOffset + page * kAssetBlockRecordBytes, block);
        }
    }
    header.fileBytes = cursor;
    if (!partInstances.empty()) {
        // Decision (17): table 3 offset is back-filled with the absolute blob offset.
        const VegetationTableEntryV5 entry{partInstanceOffset, std::uint32_t(partInstances.size()), kVegetationTableStrideV5[kVegetationPartInstance]};
        std::memcpy(vegetationSection.data() + kVegetationPartInstance * sizeof(entry), &entry, sizeof(entry));
    }
    std::copy(productRecipeHash.begin(), productRecipeHash.end(), header.recipeHash);

    std::vector<std::uint8_t> bytes(std::size_t(header.pageBlobOffset), 0u);
    WriteHeaderV7(bytes, header);
    WriteRecordsV7(bytes, header.assetDirectoryOffset, product.assets);
    WriteRecordsV7(bytes, header.rootNodeIndexOffset, product.roots);
    WriteRecordsV7(bytes, header.hierarchyOffset, product.hierarchy);
    WriteRecordsV7(bytes, header.groupDirectoryOffset, product.groups);
    for (std::size_t p = 0u; p < product.pages.size(); ++p) {
        const auto& page = product.pages[p];
        auto* record = bytes.data() + header.pageDirectoryOffset + p * 32u;
        std::copy(page.decodedHash128.begin(), page.decodedHash128.end(), record);
        EncodeRecordV4(record + 16u, page.firstGroup); EncodeRecordV4(record + 20u, page.groupCount);
        EncodeRecordV4(record + 24u, page.usedBytes); EncodeRecordV4(record + 28u, page.bootstrap ? kGroupBootstrap : 0u);
    }
    WriteRecordsV7(bytes, header.bootstrapPageOffset, product.bootstrapPages);
    WriteFormatsV7(bytes, header.vertexFormatOffset, product.formats);
    std::copy(product.queryIndex.begin(), product.queryIndex.end(), bytes.begin() + std::ptrdiff_t(header.querySectionOffset));
    std::copy(product.controlIndex.begin(), product.controlIndex.end(), bytes.begin() + std::ptrdiff_t(header.controlSectionOffset));
    for (std::size_t i = 0u; i < blocks.size(); ++i) WriteBlockRecord(bytes.data() + blockOffset + i * 64u, blocks[i]);
    if (!sdfSection.empty())
        std::copy(sdfSection.begin(), sdfSection.end(), bytes.begin() + std::ptrdiff_t(header.sdfSectionOffset));
    if (!vegetationSection.empty())
        std::copy(vegetationSection.begin(), vegetationSection.end(), bytes.begin() + std::ptrdiff_t(header.vegetationSectionOffset));
    const auto productId = pack_detail::ProductIdentity(bytes, header);
    std::copy(productId.begin(), productId.end(), header.productId);
    WriteHeaderV7(bytes, header);
    const Hash256 packHash = Sha256(bytes.data(), std::size_t(header.pageBlobOffset));
    std::copy(packHash.begin(), packHash.end(), header.packContentHash);
    WriteHeaderV7(bytes, header);
    sink.WritePrefix(bytes.data(), bytes.size());

    BuiltOegPackV7 built;
    built.packId = packHash; built.fileBytes = header.fileBytes; built.pageBlobOffset = header.pageBlobOffset;
    built.firstFrameEnd = firstFrameEnd; built.bootstrapPageCount = bootstrapPages;
    return built;
}

namespace {
class MemorySinkV7 final : public OegPackSinkV7 {
public:
    std::vector<std::uint8_t> bytes;
    void Append(const std::uint8_t* data, std::size_t size) override { bytes.insert(bytes.end(), data, data + size); }
    void WritePrefix(const std::uint8_t* data, std::size_t size) override {
        if (size > bytes.size()) throw std::runtime_error("OEGPACK 7 metadata prefix exceeds the built file");
        std::memcpy(bytes.data(), data, size);
    }
};
}  // namespace

BuiltOegPackV7 BuildOegPackV7Bytes(std::vector<CookedAssetV5> assets, const Hash256& productRecipeHash,
                                   const VegetationPackInputV7& vegetation, std::uint32_t workerCount,
                                   const MeshSdfSectionV1* meshSdf) {
    MemorySinkV7 sink;
    auto built = BuildOegPackV7(std::move(assets), productRecipeHash, vegetation, workerCount, sink, meshSdf);
    if (sink.bytes.size() != built.fileBytes) throw std::runtime_error("OEGPACK 7 in-memory build size mismatch");
    built.bytes = std::move(sink.bytes);
    return built;
}

}  // namespace eengine::asset
