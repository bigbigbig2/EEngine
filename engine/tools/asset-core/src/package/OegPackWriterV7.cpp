// OEGPACK 7 writer (vegetation M1-7 + M1-8). Contract: docs/design/eengine-vegetation-implementation-2026-11.md
// §3.1, §3.9 and §5.11 step 5. Block encoding and Product identity are shared with the OEGPACK 6 writer
// (OegPackBlocks.h); the OEGPACK 6 path is untouched.
#include "eengine_asset/OegPackWriter.h"
#include "eengine_asset/DecodedGeometryProduct.h"
#include "eengine_asset/NativePath.h"
#include "eengine_asset/OegPackCodec.h"
#include "eengine_asset/VegetationFormat.h"

#include "OegPackBlocks.h"
#include "../ParallelFor.h"

#include <algorithm>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <stdexcept>
#include <string>
#include <vector>
#include <windows.h>

namespace eengine::asset {
namespace {

using pack_detail::EncodedBlock;
using pack_detail::EncodeBlock;
using pack_detail::WriteBlockRecord;

std::uint64_t AlignUpV7(std::uint64_t value, std::uint64_t alignment) {
    return (value + alignment - 1u) & ~(alignment - 1u);
}

std::string JoinPathV7(const std::string& directory, const std::string& name) {
    if (directory.empty()) return name;
    const char tail = directory.back();
    return directory + ((tail == '/' || tail == '\\') ? "" : "/") + name;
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

WrittenPackV7 WritePackV7(const std::string& outputDirectory, std::vector<CookedAssetV5> assets,
                          const std::vector<std::uint32_t>& sourceIndices, const Hash256& productRecipeHash,
                          const std::vector<std::uint8_t>& vegetationSection, std::uint32_t workerCount) {
    const std::uint32_t marker = 0x01020304u;
    if (*reinterpret_cast<const std::uint8_t*>(&marker) != 0x04u) throw std::runtime_error("OEGPACK 7 writer requires a little-endian host");
    if (!vegetationSection.empty() && (vegetationSection.size() < kVegetationDirectoryBytesV5 || vegetationSection.size() % 16u != 0u))
        throw std::runtime_error("vegetation section must hold its directory and be 16-byte sized");
    DecodedGeometryProductV5 product = PackDecodedGeometryProductV5(std::move(assets), productRecipeHash);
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
    // §3.9: no mesh SDF on the vegetation path; the vegetation section follows the block directory.
    header.sdfSectionOffset = 0u; header.sdfSectionBytes = 0u;
    if (!vegetationSection.empty()) {
        header.vegetationSectionOffset = AlignUpV7(cursor, 16u);
        header.vegetationSectionBytes = vegetationSection.size();
        cursor = header.vegetationSectionOffset + header.vegetationSectionBytes;
    }
    // Atlas and ground blobs arrive with M4 / M5; bakeEnvironmentHash128 stays zero without bakes.
    header.pageBlobOffset = AlignUpV7(cursor, 256u);

    const std::string pending = JoinPathV7(outputDirectory, "geometry-" + std::to_string(GetCurrentProcessId()) + ".v7.partial");
    struct PendingFile {
        std::filesystem::path path;
        bool committed = false;
        ~PendingFile() { if (!committed) { std::error_code ignored; std::filesystem::remove(path, ignored); } }
    } pendingFile{NativePath(pending)};
    std::ofstream stream(pendingFile.path, std::ios::binary | std::ios::trunc);
    if (!stream) throw std::runtime_error("Cannot create OEGPACK 7 stream");
    {
        const std::vector<char> zeros(64u * 1024u, 0);
        for (std::uint64_t at = 0u; at < header.pageBlobOffset;) {
            const auto count = std::min<std::uint64_t>(zeros.size(), header.pageBlobOffset - at);
            stream.write(zeros.data(), std::streamsize(count));
            at += count;
        }
    }
    // Bounded window: at most `window` encoded page pairs are live; blocks stream in page order,
    // so the bootstrap prefix of the page ids is the first-frame prefix of the file.
    cursor = header.pageBlobOffset;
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
            auto& block = blocks[index];
            block.offset = cursor;
            cursor += block.encodedBytes;
            stream.write(reinterpret_cast<const char*>(block.encoded.data()), block.encodedBytes);
            std::vector<std::uint8_t>().swap(block.encoded);
        }
        if (!stream) throw std::runtime_error("Cannot append OEGPACK 7 page window");
    }
    header.fileBytes = cursor;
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
    if (!vegetationSection.empty())
        std::copy(vegetationSection.begin(), vegetationSection.end(), bytes.begin() + std::ptrdiff_t(header.vegetationSectionOffset));
    const auto productId = pack_detail::ProductIdentity(bytes, header);
    std::copy(productId.begin(), productId.end(), header.productId);
    WriteHeaderV7(bytes, header);
    const Hash256 packHash = Sha256(bytes.data(), std::size_t(header.pageBlobOffset));
    std::copy(packHash.begin(), packHash.end(), header.packContentHash);
    WriteHeaderV7(bytes, header);

    const std::string id = Hex(packHash);
    const std::string path = JoinPathV7(outputDirectory, "geometry-" + id.substr(0u, 20u) + ".oegpack");
    stream.seekp(0);
    stream.write(reinterpret_cast<const char*>(bytes.data()), std::streamsize(bytes.size()));
    stream.flush();
    if (!stream) throw std::runtime_error("Cannot finalize OEGPACK 7 metadata");
    stream.close();
    if (!stream) throw std::runtime_error("Cannot close OEGPACK 7 stream");
    if (!MoveFileExW(pendingFile.path.c_str(), NativePath(path).c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH))
        throw std::runtime_error("Cannot commit OEGPACK 7 stream");
    pendingFile.committed = true;

    WrittenPackV7 written;
    written.path = path; written.packId = packHash; written.sourceAssetIndices = sourceIndices;
    written.fileBytes = header.fileBytes; written.pageBlobOffset = header.pageBlobOffset;
    written.firstFrameEnd = bootstrapPages == 0u ? header.pageBlobOffset
        : blocks[bootstrapPages * 2u - 1u].offset + blocks[bootstrapPages * 2u - 1u].encodedBytes;
    written.bootstrapPageCount = bootstrapPages;
    return written;
}

}  // namespace eengine::asset
