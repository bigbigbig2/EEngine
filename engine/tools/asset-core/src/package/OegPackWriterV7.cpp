// OEGPACK 7 writer (vegetation M1-7 + M1-8). Contract: docs/design/eengine-vegetation-2026-11.md
// §3.1, §3.9 and §5.11 step 5. Block encoding and Product identity are shared with the OEGPACK 6 writer
// (OegPackBlocks.h); the OEGPACK 6 path is untouched.
#include "eengine_asset/OegPackWriter.h"
#include "eengine_asset/DecodedGeometryProduct.h"
#include "eengine_asset/NativePath.h"
#include "eengine_asset/OegPackCodec.h"
#include "eengine_asset/PositionQuantization.h"
#include "eengine_asset/VegetationFormat.h"

#include "OegPackBlocks.h"
#include "../ParallelFor.h"

#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <set>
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
                          const VegetationPackInputV7& vegetation, std::uint32_t workerCount,
                          const std::vector<std::string>& importPaths) {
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
        if (!pad.empty()) stream.write(pad.data(), std::streamsize(pad.size()));
        partInstanceOffset = aligned;
        const std::uint64_t bytes = std::uint64_t(partInstances.size()) * sizeof(PartInstanceV5);
        stream.write(reinterpret_cast<const char*>(partInstances.data()), std::streamsize(bytes));
        cursor = aligned + bytes;
        if (!stream) throw std::runtime_error("Cannot write OEGPACK 7 PartInstance blob");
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
            stream.write(reinterpret_cast<const char*>(block.encoded.data()), block.encodedBytes);
            std::vector<std::uint8_t>().swap(block.encoded);
        }
        if (!stream) throw std::runtime_error("Cannot append OEGPACK 7 page window");
    }
    writePartInstanceBlob();  // all pages bootstrap (or none): the blob follows them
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
    ValidateOegPackV7File(path, true, importPaths);

    WrittenPackV7 written;
    written.path = path; written.packId = packHash; written.sourceAssetIndices = sourceIndices;
    written.fileBytes = header.fileBytes; written.pageBlobOffset = header.pageBlobOffset;
    written.firstFrameEnd = firstFrameEnd;
    written.bootstrapPageCount = bootstrapPages;
    return written;
}

// ---------------------------------------------------------------------------
// OEGPACK 7 validation (§3.9). Template: ValidateOegPackV4File; V4 is untouched.
// ---------------------------------------------------------------------------
namespace {

using pack_detail::Word;
using pack_detail::DecodeBlock;

template <typename T>
std::vector<T> ReadRecordsV7(const std::vector<std::uint8_t>& bytes, std::uint64_t offset, std::uint32_t count) {
    const std::uint64_t size = std::uint64_t(count) * sizeof(T);
    if (offset > bytes.size() || size > bytes.size() - offset) throw std::runtime_error("OEGPACK 7 record table is outside metadata");
    std::vector<T> output(count);
    for (std::uint32_t i = 0u; i < count; ++i) DecodeRecordV4(bytes.data() + offset + std::uint64_t(i) * sizeof(T), &output[i]);
    return output;
}

float RealV7(const std::uint8_t* bytes, std::size_t at) { float v; DecodeRecordV4(bytes + at, &v); return v; }

constexpr std::uint32_t kDomainFlagsV7 = kAssetV5AssemblyDomain | kAssetV5ScatterPatch;

bool IsProxyV7(const GeometryGroupDirectoryV5& g) { return (g.flags & kGroupV5PartProxy) != 0u; }

/** V7 query section: the V4 contract with the §3.9 relaxations (PART_PROXY groups: no clusters,
 *  pageId 0xffffffff). Root/bootstrap agreement is checked per asset by the caller. Returns refine edges. */
std::vector<std::pair<std::uint32_t, std::uint32_t>> ValidateQueryIndexV7(const std::uint8_t* bytes, std::size_t size,
    const OegPackHeaderV5& h, const std::vector<GeometryAssetRecordV5>& assets, const std::vector<GeometryGroupDirectoryV5>& groups,
    const std::vector<GeometryHierarchyNodeV5>& hierarchy, std::uint32_t& clusterOffset, std::uint32_t& pageOffset) {
    if (size < 128u || size > 32u*1024u*1024u || Word(bytes,0u) != 0x3549474fu || Word(bytes,4u) != 5u ||
        Word(bytes,8u) != 128u || Word(bytes,12u) != size || !std::equal(bytes+16u, bytes+48u, h.recipeHash))
        throw std::runtime_error("Unsupported OEGPACK 7 query index contract");
    auto copy = std::vector<std::uint8_t>(bytes, bytes+size); std::fill(copy.begin()+80u, copy.begin()+112u, 0u);
    const auto digest = Sha256(copy);
    if (!std::equal(digest.begin(), digest.end(), bytes+80u) || Word(bytes,76u) != 0u ||
        std::any_of(bytes+112u, bytes+128u, [](auto v){ return v != 0u; })) throw std::runtime_error("Invalid query index content hash/revision");
    const auto nGroups = Word(bytes,48u), nClusters = Word(bytes,52u), nPages = Word(bytes,56u), nAssets = Word(bytes,60u);
    const auto groupOffset = Word(bytes,64u); clusterOffset = Word(bytes,68u); pageOffset = Word(bytes,72u);
    if (nGroups != groups.size() || nAssets != assets.size() || nPages != h.pageCount || groupOffset != 128u ||
        clusterOffset != 128ull + std::uint64_t(nGroups)*64u || pageOffset != clusterOffset + std::uint64_t(nClusters)*8u ||
        std::uint64_t(pageOffset) + std::uint64_t(nPages)*48u != size) throw std::runtime_error("Invalid query index tables");
    std::vector<std::uint32_t> counts(groups.size(), 0u);
    for (const auto& node : hierarchy) if (IsGroupLeafV4(node.packedNodeData)) {
        const auto g = (node.packedNodeData >> 1u) & 0x00ffffffu;
        if (g >= counts.size()) throw std::runtime_error("Query hierarchy group invalid");
        counts[g] = (node.packedNodeData >> 25u) + 1u;
    }
    std::vector<std::pair<std::uint32_t, std::uint32_t>> edges;
    std::uint32_t next = 0u;
    for (std::uint32_t g = 0u; g < nGroups; ++g) {
        const auto at = groupOffset + g*64u, owner = Word(bytes,at+4u), begin = Word(bytes,at+8u), count = Word(bytes,at+12u);
        const bool proxy = IsProxyV7(groups[g]);
        if (owner >= assets.size() || g < assets[owner].groupBegin || std::uint64_t(g) >= std::uint64_t(assets[owner].groupBegin) + assets[owner].groupCount ||
            Word(bytes,at) != groups[g].pageId || begin != next || (proxy ? count != 0u : (count != counts[g] || count == 0u || count > 128u)) ||
            std::uint64_t(begin) + count > nClusters || (proxy ? Word(bytes,at+16u) != 0u : Word(bytes,at+16u) >= h.vertexFormatCount) || Word(bytes,at+20u) > 254u ||
            Word(bytes,at+24u) != groups[g].flags || Word(bytes,at+56u) != 0u || Word(bytes,at+60u) != 0u ||
            !std::isfinite(RealV7(bytes,at+28u)) || RealV7(bytes,at+28u) < 0.0f) throw std::runtime_error("Invalid OEGPACK 7 query group/cluster domain");
        next += count;
        for (unsigned axis = 0u; axis < 3u; ++axis) if (!std::isfinite(RealV7(bytes,at+32u+axis*4u)) ||
            !std::isfinite(RealV7(bytes,at+44u+axis*4u)) || RealV7(bytes,at+32u+axis*4u) > RealV7(bytes,at+44u+axis*4u)) throw std::runtime_error("Invalid query graph bounds");
        for (auto c = begin; c < begin + count; ++c) {
            const auto fine = Word(bytes, clusterOffset + c*8u), packed = Word(bytes, clusterOffset + c*8u + 4u);
            if ((packed & 65535u) == 0u || (packed & 65535u) > 128u || (packed >> 16u) == 0u || (packed >> 16u) > 128u) throw std::runtime_error("Invalid query cluster counts");
            if (fine == kInvalidId) { if (Word(bytes,at+20u) != 0u) throw std::runtime_error("Exact leaf has nonzero LOD"); continue; }
            if (fine >= nGroups) throw std::runtime_error("Invalid refinement group");
            const auto child = groupOffset + fine*64u;
            if (Word(bytes,child+4u) != owner || Word(bytes,child+20u) >= Word(bytes,at+20u)) throw std::runtime_error("Query refinement cycle/asset escape");
            for (unsigned axis = 0u; axis < 3u; ++axis) if (RealV7(bytes,at+32u+axis*4u) > RealV7(bytes,child+32u+axis*4u) ||
                RealV7(bytes,at+44u+axis*4u) < RealV7(bytes,child+44u+axis*4u)) throw std::runtime_error("Query bounds omit descendants");
            edges.push_back({g, fine});
        }
    }
    if (next != nClusters) throw std::runtime_error("Unowned query clusters");
    return edges;
}

}  // namespace

std::uint32_t ReadOegPackFormatMajor(const std::string& path) {
    std::ifstream input(NativePath(path), std::ios::binary);
    std::uint8_t head[12]{};
    input.read(reinterpret_cast<char*>(head), sizeof(head));
    if (!input || !std::equal(kOegPackMagicV4.begin(), kOegPackMagicV4.end(), head)) throw std::runtime_error("invalid OEGPACK magic");
    return Word(head, 8u);
}

OegPackV7Summary ValidateOegPackV7File(const std::string& path, bool verifyPages, const std::vector<std::string>& importPaths) {
    const std::uint32_t marker = 0x01020304u;
    if (*reinterpret_cast<const std::uint8_t*>(&marker) != 0x04u) throw std::runtime_error("OEGPACK 7 reader requires a little-endian host");
    std::error_code sizeError;
    const std::uint64_t fileBytes = std::filesystem::file_size(NativePath(path), sizeError);
    if (sizeError) throw std::runtime_error("cannot size file: " + path);
    std::ifstream input(NativePath(path), std::ios::binary);
    if (!input || fileBytes < sizeof(OegPackHeaderV5)) throw std::runtime_error("pack is shorter than the OEGPACK 7 header");
    OegPackHeaderV5 header{};
    input.read(reinterpret_cast<char*>(&header), sizeof(header));
    if (!input) throw std::runtime_error("Short OEGPACK 7 header read");
    if (!std::equal(kOegPackMagicV4.begin(), kOegPackMagicV4.end(), header.magic)) throw std::runtime_error("invalid OEGPACK magic");
    if (header.formatMajor != kOegPackFormatMajorV5 || header.formatMinor != kOegPackFormatMinorV5) throw std::runtime_error("not an OEGPACK 7.0 pack");
    if (header.endianMarker != kOegPackEndianMarker || header.headerBytes != kOegPackHeaderBytesV5) throw std::runtime_error("invalid endian/header contract");
    if (header.pageShift != 18u || header.pageBytes != kGeometryPageBytesV4) throw std::runtime_error("invalid page size contract");
    if (header.flags != 0u || header.defaultCodec != kPageCodecZstdFrame || header.reserved0 != 0u) throw std::runtime_error("header flags/default codec/reserved bytes are invalid");
    // Vegetation path: no mesh SDF (§3.9); atlas / ground blobs and bakes arrive with M4 / M5.
    if (header.sdfSectionOffset != 0u || header.sdfSectionBytes != 0u) throw std::runtime_error("OEGPACK 7 vegetation pack carries a mesh SDF section");
    if (header.atlasBlobOffset != 0u || header.atlasBlobBytes != 0u || header.groundBlobOffset != 0u || header.groundBlobBytes != 0u)
        throw std::runtime_error("atlas / ground blobs are not admitted before M4 / M5");
    if (std::any_of(header.bakeEnvironmentHash128, header.bakeEnvironmentHash128 + 16u, [](auto v){ return v != 0u; }))
        throw std::runtime_error("bake environment hash must be zero without bakes");
    if ((header.vegetationSectionBytes == 0u) != (header.vegetationSectionOffset == 0u)) throw std::runtime_error("vegetation section range is noncanonical");
    if (header.fileBytes != fileBytes || header.pageBlobOffset > fileBytes || header.pageBlobOffset > 512ull*1024u*1024u ||
        header.pageBlobOffset % 256u != 0u) throw std::runtime_error("pack file size / page blob offset is inconsistent");
    std::vector<std::uint8_t> bytes(std::size_t(header.pageBlobOffset));
    input.seekg(0);
    input.read(reinterpret_cast<char*>(bytes.data()), std::streamsize(bytes.size()));
    if (!input) throw std::runtime_error("Short resident metadata read");
    std::uint64_t previousTableEnd = sizeof(OegPackHeaderV5);
    const auto validateTable = [&](std::uint64_t start, std::uint64_t count, std::uint64_t stride, const char* name) {
        const std::uint64_t size = count * stride;
        if (start % 16u != 0u || start < previousTableEnd || start > header.pageBlobOffset || size > header.pageBlobOffset - start)
            throw std::runtime_error(std::string(name) + " table range/alignment is invalid");
        previousTableEnd = start + size;
    };
    validateTable(header.assetDirectoryOffset, header.assetCount, sizeof(GeometryAssetRecordV5), "asset");
    validateTable(header.rootNodeIndexOffset, header.rootNodeIndexCount, 4u, "root node");
    validateTable(header.hierarchyOffset, header.hierarchyNodeCount, sizeof(GeometryHierarchyNodeV5), "hierarchy");
    validateTable(header.groupDirectoryOffset, header.groupCount, sizeof(GeometryGroupDirectoryV5), "group");
    validateTable(header.pageDirectoryOffset, header.pageCount, 32u, "page");
    validateTable(header.bootstrapPageOffset, header.bootstrapPageCount, 4u, "bootstrap");
    validateTable(header.vertexFormatOffset, header.vertexFormatCount, sizeof(VertexFormatRecordV5), "vertex format");
    if (header.querySectionBytes < 128u || header.querySectionBytes >= kInvalidId) throw std::runtime_error("query section size is invalid");
    validateTable(header.querySectionOffset, header.querySectionBytes, 1u, "query section");
    if (header.controlSectionBytes < 64u || header.controlSectionBytes > 64u*1024u*1024u) throw std::runtime_error("Invalid control section extent");
    validateTable(header.controlSectionOffset, header.controlSectionBytes, 1u, "control section");
    const auto blockOffset = AlignUpV7(header.controlSectionOffset + header.controlSectionBytes, 16u);
    validateTable(blockOffset, std::uint64_t(header.pageCount) * 2u, 64u, "asset blocks");
    std::uint64_t partInstanceOffset = 0u;
    std::uint32_t partInstanceCount = 0u;
    if (header.vegetationSectionBytes != 0u) {
        if (header.vegetationSectionOffset != AlignUpV7(previousTableEnd, 16u)) throw std::runtime_error("vegetation section does not follow the block directory");
        if (header.vegetationSectionBytes < kVegetationDirectoryBytesV5) throw std::runtime_error("vegetation section is shorter than its directory");
        validateTable(header.vegetationSectionOffset, header.vegetationSectionBytes, 1u, "vegetation section");
        const auto* section = bytes.data() + header.vegetationSectionOffset;
        for (std::uint32_t t = 0u; t < kVegetationTableCountV5; ++t) {
            const std::uint64_t offset = Word(section, t*16u) | (std::uint64_t(Word(section, t*16u + 4u)) << 32u);
            const auto count = Word(section, t*16u + 8u), stride = Word(section, t*16u + 12u);
            if (t == kVegetationPartInstance) {
                // Decision (17): absolute file offset; range / hashes are checked after the page walk.
                if (stride != kVegetationTableStrideV5[t] || (count == 0u ? offset != 0u : offset % kPartInstanceBlobAlignmentV5 != 0u || offset == 0u))
                    throw std::runtime_error("PartInstance table entry is invalid");
                partInstanceOffset = offset; partInstanceCount = count;
                continue;
            }
            if (stride != kVegetationTableStrideV5[t] || (count != 0u && (offset < kVegetationDirectoryBytesV5 || offset % 16u != 0u ||
                offset > header.vegetationSectionBytes || std::uint64_t(count)*stride > header.vegetationSectionBytes - offset)))
                throw std::runtime_error("vegetation table range is invalid");
        }
    }
    if (AlignUpV7(previousTableEnd, 256u) != header.pageBlobOffset) throw std::runtime_error("Noncanonical metadata extent");
    {
        std::vector<std::uint8_t> metadata(bytes);
        std::fill(metadata.begin() + 176u, metadata.begin() + 208u, 0u);
        const auto digest = Sha256(metadata);
        if (!std::equal(digest.begin(), digest.end(), header.packContentHash)) throw std::runtime_error("pack content hash mismatch");
    }
    const auto productId = pack_detail::ProductIdentity(bytes, header);
    if (!std::equal(productId.begin(), productId.end(), header.productId)) throw std::runtime_error("Geometry Product identity mismatch");

    const auto assets = ReadRecordsV7<GeometryAssetRecordV5>(bytes, header.assetDirectoryOffset, header.assetCount);
    const auto roots = ReadRecordsV7<std::uint32_t>(bytes, header.rootNodeIndexOffset, header.rootNodeIndexCount);
    const auto hierarchy = ReadRecordsV7<GeometryHierarchyNodeV5>(bytes, header.hierarchyOffset, header.hierarchyNodeCount);
    const auto groups = ReadRecordsV7<GeometryGroupDirectoryV5>(bytes, header.groupDirectoryOffset, header.groupCount);
    const auto bootstrap = ReadRecordsV7<std::uint32_t>(bytes, header.bootstrapPageOffset, header.bootstrapPageCount);
    std::vector<VertexFormatRecordV5> formats(header.vertexFormatCount);
    for (std::uint32_t i = 0u; i < header.vertexFormatCount; ++i)
        DecodeRecordV5(bytes.data() + header.vertexFormatOffset + std::uint64_t(i) * sizeof(VertexFormatRecordV5), &formats[i]);
    std::vector<GeometryPageDirectoryV5> pages(header.pageCount);
    for (std::uint32_t p = 0u; p < header.pageCount; ++p) {
        const auto* record = bytes.data() + header.pageDirectoryOffset + std::size_t(p) * 32u;
        auto& page = pages[p]; std::copy(record, record + 16u, page.decodedContentHash128);
        page.firstGroup = Word(record,16u); page.groupCount = Word(record,20u); page.decodedBytes = Word(record,24u); page.flags = Word(record,28u);
    }
    // Decision (26) / F15: only groups with vertex data need formats; a pack whose groups are all
    // PART_PROXY (or that has no groups) carries no vertex formats.
    const bool needsFormats = std::any_of(groups.begin(), groups.end(), [](const auto& g) { return !IsProxyV7(g); });
    if (assets.empty() || roots.empty() || hierarchy.empty() || (formats.empty() && needsFormats))
        throw std::runtime_error(std::string("required resident metadata table is empty (") + (assets.empty() ? "assets " : "") +
                                 (roots.empty() ? "roots " : "") + (hierarchy.empty() ? "hierarchy " : "") + (formats.empty() ? "formats" : "") + ")");
    for (const auto& format : formats) if (!IsGeometryVertexFormatV5(format)) throw std::runtime_error("noncanonical V5 vertex format");
    for (std::uint32_t root : roots) if (root >= hierarchy.size()) throw std::runtime_error("root node index is invalid");
    for (const auto& g : groups) {
        if ((g.flags & kGroupV5ReservedMustBeZero) != 0u) throw std::runtime_error("group reserved flag bit 6 must be zero");
        if ((g.flags & ~kGroupV5CookMask) != 0u) throw std::runtime_error("group flags are invalid");
        if (IsProxyV7(g) && (g.pageId != kInvalidId || g.payloadBytes != 0u || g.offsetInDecodedPage != 0u || (g.flags & kGroupBootstrap) != 0u))
            throw std::runtime_error("PART_PROXY group must be an unpaged, non-bootstrap header");
        if (!IsProxyV7(g) && g.pageId >= pages.size()) throw std::runtime_error("payload group page id is invalid");
    }
    std::vector<std::uint32_t> groupOwner(groups.size(), kInvalidId);
    for (std::uint32_t a = 0u; a < assets.size(); ++a) {
        const auto& asset = assets[a];
        if (std::uint64_t(asset.rootNodeBegin) + asset.rootNodeCount > roots.size() || std::uint64_t(asset.hierarchyBegin) + asset.hierarchyCount > hierarchy.size() ||
            std::uint64_t(asset.groupBegin) + asset.groupCount > groups.size() || std::uint64_t(asset.bootstrapPageBegin) + asset.bootstrapPageCount > bootstrap.size())
            throw std::runtime_error("asset metadata range is invalid");
        if ((asset.flags & kAssetV5ReservedMustBeZero) != 0u) throw std::runtime_error("asset reserved flag bit 3 must be zero");
        if ((asset.flags & ~kAssetV5KnownMask) != 0u || (asset.flags & kAssetV5Quantized) == 0u || asset.reserved[0] != 0u || asset.reserved[1] != 0u)
            throw std::runtime_error("asset flags/reserved fields are invalid");
        const bool domain = (asset.flags & kDomainFlagsV7) != 0u;
        if (domain && asset.sourceTriangleCount != 0u) throw std::runtime_error("assembly / patch domain must have sourceTriangleCount = 0");
        if (asset.rootNodeCount == 0u) throw std::runtime_error("asset has no root");
        for (auto g = asset.groupBegin; g < asset.groupBegin + asset.groupCount; ++g) {
            if (groupOwner[g] != kInvalidId) throw std::runtime_error("asset group ranges overlap");
            groupOwner[g] = a;
            if (IsProxyV7(groups[g]) && !domain) throw std::runtime_error("PART_PROXY group outside an assembly / patch domain");
        }
        if (asset.groupCount == 0u && (asset.flags & kAssetV5ScatterPatch) == 0u) throw std::runtime_error("only scatter-patch domains may have 0 groups");
    }
    // Hierarchy: group leaves, internal nodes and (domain only) PART_REF nodes.
    for (const auto& asset : assets) {
        const bool domain = (asset.flags & kDomainFlagsV7) != 0u;
        const std::uint32_t nodeEnd = asset.hierarchyBegin + asset.hierarchyCount, groupEnd = asset.groupBegin + asset.groupCount;
        std::vector<std::uint8_t> reachedNodes(asset.hierarchyCount, 0u), reachedGroups(asset.groupCount, 0u);
        std::vector<std::uint32_t> stack;
        for (std::uint32_t i = 0u; i < asset.rootNodeCount; ++i) {
            const auto root = roots[asset.rootNodeBegin + i];
            if (root < asset.hierarchyBegin || root >= nodeEnd) throw std::runtime_error("asset root escapes its hierarchy range");
            stack.push_back(root);
        }
        while (!stack.empty()) {
            const auto nodeId = stack.back(); stack.pop_back();
            auto& reached = reachedNodes[nodeId - asset.hierarchyBegin];
            if (reached) continue;
            reached = 1u;
            const auto& node = hierarchy[nodeId];
            for (float v : node.boundsSphere) if (!std::isfinite(v)) throw std::runtime_error("hierarchy sphere is non-finite");
            for (unsigned axis = 0u; axis < 3u; ++axis) if (!std::isfinite(node.bboxMin[axis]) || !std::isfinite(node.bboxMax[axis])) throw std::runtime_error("hierarchy bounds are non-finite");
            if (!std::isfinite(node.maxParentError)) throw std::runtime_error("hierarchy error is non-finite");
            if (IsGroupLeafV4(node.packedNodeData)) {
                const auto group = (node.packedNodeData >> 1u) & 0x00ffffffu;
                if (group < asset.groupBegin || group >= groupEnd || IsProxyV7(groups[group])) throw std::runtime_error("asset hierarchy leaf escapes its payload groups");
                reachedGroups[group - asset.groupBegin] = 1u;
            } else if (IsPartRefV5(node.packedNodeData)) {
                if (!domain || PartRefInstanceV5(node.packedNodeData) >= kMaxPartInstancesPerDomainV5) throw std::runtime_error("PART_REF node is invalid");
            } else {
                const auto start = (node.packedNodeData >> 1u) & 0x07ffffffu, count = (node.packedNodeData >> 28u) & 0x0fu;
                if (count == 0u || count > 8u || start < asset.hierarchyBegin || start + count > nodeEnd) throw std::runtime_error("asset hierarchy child escapes its hierarchy range");
                for (auto child = start; child < start + count; ++child) stack.push_back(child);
            }
        }
        if (std::find(reachedNodes.begin(), reachedNodes.end(), 0u) != reachedNodes.end()) throw std::runtime_error("asset contains a hierarchy node unreachable from its roots");
        // PART_PROXY groups are exempt: their leaves became PART_REF subtrees; they are reached by refine edges.
        for (auto g = asset.groupBegin; g < groupEnd; ++g)
            if (!reachedGroups[g - asset.groupBegin] && !IsProxyV7(groups[g])) throw std::runtime_error("asset contains a group unreachable from its roots");
    }
    std::uint32_t queryClusterOffset = 0u, queryPageOffset = 0u;
    const auto* query = bytes.data() + header.querySectionOffset;
    const auto edges = ValidateQueryIndexV7(query, std::size_t(header.querySectionBytes), header, assets, groups, hierarchy, queryClusterOffset, queryPageOffset);

    // Bootstrap pages are page ids 0..k-1 (§3.9 page order), so their blocks are the first-frame prefix.
    std::uint32_t bootstrapPrefix = 0u;
    while (bootstrapPrefix < pages.size() && (pages[bootstrapPrefix].flags & kGroupBootstrap) != 0u) ++bootstrapPrefix;
    for (std::uint32_t p = bootstrapPrefix; p < pages.size(); ++p)
        if ((pages[p].flags & kGroupBootstrap) != 0u) throw std::runtime_error("bootstrap pages are not a page-id prefix");
    std::set<std::uint32_t> bootstrapSet(bootstrap.begin(), bootstrap.end());
    for (auto id : bootstrap) if (id >= bootstrapPrefix) throw std::runtime_error("bootstrap page id is invalid");

    std::vector<std::vector<std::uint8_t>> leafSeen(assets.size());
    std::vector<std::uint32_t> leafCount(assets.size(), 0u);
    if (verifyPages) for (std::size_t a = 0u; a < assets.size(); ++a) leafSeen[a].resize((std::uint64_t(assets[a].sourceTriangleCount) + 7u) / 8u, 0u);
    std::vector<std::uint8_t> decodedGroupPresent(groups.size(), 0u);
    std::uint64_t cursor = header.pageBlobOffset, firstFrameEnd = header.pageBlobOffset;
    // §3.11: the PartInstance blob follows the bootstrap pages, 64 KiB aligned, outside the first frame;
    // PartInstancePage tiles it (page i starts at entry i × 1024) and carries per-page SHA-256 prefixes.
    std::vector<PartInstanceV5> partInstances;
    bool partInstanceSkipped = false;
    const auto skipPartInstanceBlob = [&]() {
        if (partInstanceSkipped) return;
        partInstanceSkipped = true;
        if (firstFrameEnd > kVegetationFirstFrameLimitBytesV5) throw std::runtime_error("OEGPACK 7 first frame exceeds the 64 MiB limit");
        const auto* section = header.vegetationSectionBytes != 0u ? bytes.data() + header.vegetationSectionOffset : nullptr;
        const auto tableAt = [&](std::uint32_t t, std::uint32_t& count) -> const std::uint8_t* {
            count = section ? Word(section, t*16u + 8u) : 0u;
            return count ? section + Word(section, t*16u) : nullptr;
        };
        std::uint32_t pageCount = 0u;
        const auto* pageTable = tableAt(kVegetationPartInstancePage, pageCount);
        const std::uint32_t expectedPages = (partInstanceCount + kPartInstancesPerPageV5 - 1u) / kPartInstancesPerPageV5;
        if (pageCount != expectedPages) throw std::runtime_error("PartInstancePage table does not tile the PartInstance table");
        if (partInstanceCount == 0u) return;
        if (partInstanceOffset != AlignUpV7(cursor, kPartInstanceBlobAlignmentV5) || partInstanceOffset < firstFrameEnd)
            throw std::runtime_error("PartInstance blob is not the aligned block after the first frame");
        const std::uint64_t blobBytes = std::uint64_t(partInstanceCount) * sizeof(PartInstanceV5);
        if (partInstanceOffset > fileBytes || blobBytes > fileBytes - partInstanceOffset) throw std::runtime_error("PartInstance blob lies outside the file");
        if (partInstanceOffset > cursor) {
            // Decision (19): the alignment padding [firstFrameEnd, blob) must be zero.
            std::vector<char> pad(std::size_t(partInstanceOffset - cursor));
            input.clear(); input.seekg(std::streamoff(cursor));
            input.read(pad.data(), std::streamsize(pad.size()));
            if (!input || std::any_of(pad.begin(), pad.end(), [](char v){ return v != 0; })) throw std::runtime_error("PartInstance blob padding is not zero");
        }
        partInstances.resize(partInstanceCount);
        input.clear(); input.seekg(std::streamoff(partInstanceOffset));
        input.read(reinterpret_cast<char*>(partInstances.data()), std::streamsize(blobBytes));
        if (!input) throw std::runtime_error("Short PartInstance blob read");
        for (std::uint32_t p = 0u; p < pageCount; ++p) {
            PartInstancePageV5 page{}; std::memcpy(&page, pageTable + std::size_t(p) * sizeof(page), sizeof(page));
            const std::uint32_t first = p * kPartInstancesPerPageV5;
            const std::uint32_t count = std::min(kPartInstancesPerPageV5, partInstanceCount - first);
            if (page.firstEntry != first || page.entryCount != count || page.reserved != 0u) throw std::runtime_error("PartInstancePage record is noncanonical");
            const auto digest = Sha256(reinterpret_cast<const std::uint8_t*>(partInstances.data() + first), std::size_t(count) * sizeof(PartInstanceV5));
            if (!std::equal(page.sha256Prefix, page.sha256Prefix + 16, digest.begin())) throw std::runtime_error("PartInstance page hash mismatch");
        }
        cursor = partInstanceOffset + blobBytes;
    };
    // Decision (25): reject an over-limit first frame from the claimed extent of the last bootstrap query
    // block before walking block coverage, so the 64 MiB rule is reported as itself.
    if (bootstrapPrefix != 0u) {
        const auto* lastQuery = bytes.data() + blockOffset + std::size_t(bootstrapPrefix - 1u) * 128u + 64u;
        std::uint64_t claimedOffset = 0u; std::memcpy(&claimedOffset, lastQuery + 32u, sizeof(claimedOffset));
        const std::uint64_t claimedEnd = claimedOffset + Word(lastQuery, 40u);
        if (claimedOffset > kVegetationFirstFrameLimitBytesV5 || claimedEnd > kVegetationFirstFrameLimitBytesV5)
            throw std::runtime_error("OEGPACK 7 first frame exceeds the 64 MiB limit");
    }
    for (std::uint32_t pageId = 0u; pageId < pages.size(); ++pageId) {
        const auto& page = pages[pageId];
        if ((page.flags & ~kGroupBootstrap) != 0u || page.decodedBytes == 0u || page.decodedBytes > 262144u ||
            page.firstGroup >= groups.size() || page.groupCount == 0u) throw std::runtime_error("Invalid geometry page record");
        const auto* geometryBlock = bytes.data() + blockOffset + std::size_t(pageId) * 128u;
        if (pageId == bootstrapPrefix) skipPartInstanceBlob();
        if (Word(geometryBlock,48u) > 1u || Word(geometryBlock + 64u,48u) > 1u) throw std::runtime_error("OEGPACK 7 blocks admit raw / Zstd only");
        auto decoded = DecodeBlock(input, fileBytes, geometryBlock, 0u, pageId, cursor, verifyPages);
        auto queryPage = DecodeBlock(input, fileBytes, geometryBlock + 64u, 1u, pageId, cursor, verifyPages);
        if (pageId < bootstrapPrefix) firstFrameEnd = cursor;
        if (Word(geometryBlock,44u) != page.decodedBytes) throw std::runtime_error("Geometry block differs from authenticated page prefix");
        if (!verifyPages) continue;
        const auto queryAt = queryPageOffset + pageId * 48u;
        const auto queryDigest = Sha256(queryPage);
        const auto* qp = queryPage.data();
        if (!std::equal(queryDigest.begin(), queryDigest.end(), query + queryAt) || queryPage.size() != Word(query,queryAt+32u) ||
            queryPage.size() < 64u || Word(qp,0u) != 0x3550514fu || Word(qp,4u) != 5u || Word(qp,8u) != pageId ||
            Word(qp,12u) != Word(query,queryAt+36u) || Word(qp,16u) != queryPage.size() || Word(qp,20u) != 64u ||
            Word(qp,24u) != 64ull + Word(qp,12u) * 20ull || Word(qp,24u) > queryPage.size() ||
            std::any_of(queryPage.begin() + 28u, queryPage.begin() + 64u, [](auto v){ return v != 0u; }))
            throw std::runtime_error("Query page identity/extent mismatch");
        std::uint32_t queryRecord = 0u, queryValue = 0u;
        const auto mapValue = [&](std::uint32_t at, std::uint32_t mode, std::uint32_t count, std::uint32_t local, bool vertex) {
            const auto base = Word(qp, at);
            if (mode == 0u) { if (std::uint64_t(base) + count > kInvalidId) throw std::runtime_error("Query sequence overflows identity domain"); return base + local; }
            if (mode == 2u && vertex && base == kInvalidId) return kInvalidId;
            if (mode != 1u || base != queryValue || std::uint64_t(Word(qp,24u)) + (std::uint64_t(base) + count) * 4u > queryPage.size())
                throw std::runtime_error("Invalid query correspondence range/encoding");
            return Word(qp, Word(qp,24u) + std::size_t(base + local) * 4u);
        };
        std::uint32_t groupsOnPage = 0u, minimumGroup = kInvalidId;
        bool pageContainsBootstrap = false;
        std::vector<std::uint32_t> identityGroupIds, identityPayloadBytes;
        std::vector<Hash256> identityPayloadDigests;
        for (std::uint32_t groupId = page.firstGroup; groupId < std::uint64_t(page.firstGroup) + page.groupCount; ++groupId) {
            if (groupId >= groups.size()) throw std::runtime_error("Page group range exceeds directory");
            const auto& directory = groups[groupId];
            if (IsProxyV7(directory)) throw std::runtime_error("PART_PROXY group inside a page range");
            ++groupsOnPage; minimumGroup = std::min(minimumGroup, groupId);
            pageContainsBootstrap = pageContainsBootstrap || (directory.flags & kGroupBootstrap) != 0u;
            if (directory.pageId != pageId || directory.offsetInDecodedPage % 16u != 0u ||
                std::uint64_t(directory.offsetInDecodedPage) + directory.payloadBytes > decoded.size() || directory.payloadBytes < sizeof(GroupHeaderV5))
                throw std::runtime_error("group page mapping is invalid");
            const auto* groupBytes = decoded.data() + directory.offsetInDecodedPage;
            identityGroupIds.push_back(groupId); identityPayloadBytes.push_back(directory.payloadBytes);
            identityPayloadDigests.push_back(Sha256(groupBytes, directory.payloadBytes));
            GroupHeaderV5 group{}; DecodeRecordV4(groupBytes, &group);
            if (group.payloadBytes != directory.payloadBytes || group.meshletCount == 0u || group.meshletCount > 128u || group.vertexFormatId >= formats.size())
                throw std::runtime_error("group header is invalid");
            for (float v : group.boundsSphere) if (!std::isfinite(v)) throw std::runtime_error("group sphere is non-finite");
            if (!std::isfinite(group.parentError)) throw std::runtime_error("group parent error is non-finite");
            if (group.meshletHeaderOffset != 64u || group.meshletHeaderOffset + group.meshletCount * sizeof(MeshletHeaderV5) > group.triangleDataOffset ||
                group.triangleDataOffset > group.vertexDataOffset || group.vertexDataOffset > group.payloadBytes) throw std::runtime_error("group section offsets are invalid");
            decodedGroupPresent[groupId] = 1u;
            const auto& format = formats[group.vertexFormatId];
            const auto graphAt = 128u + groupId * 64u;
            const auto owner = Word(query, graphAt + 4u);
            for (std::uint32_t m = 0u; m < group.meshletCount; ++m) {
                MeshletHeaderV5 meshlet{};
                DecodeRecordV5(groupBytes + group.meshletHeaderOffset + m * sizeof(MeshletHeaderV5), &meshlet);
                if (meshlet.vertexCount == 0u || meshlet.vertexCount > 128u || meshlet.triangleCount == 0u || meshlet.triangleCount > 128u)
                    throw std::runtime_error("meshlet count exceeds limits");
                if ((meshlet.flags & ~kMeshletV5KnownFlags) != 0u) throw std::runtime_error("meshlet flags are invalid");
                const auto cluster = Word(query, graphAt + 8u) + m;
                const auto record = 64u + queryRecord++ * 20u;
                if (queryRecord > Word(qp,12u) || Word(qp,record) != cluster || Word(query,graphAt+12u) != group.meshletCount ||
                    Word(query,graphAt+16u) != group.vertexFormatId || Word(query,graphAt+20u) != group.lodLevel ||
                    Word(query, queryClusterOffset + cluster*8u) != meshlet.refineGroupId ||
                    Word(query, queryClusterOffset + cluster*8u + 4u) != (std::uint32_t(meshlet.triangleCount) | (std::uint32_t(meshlet.vertexCount) << 16u)))
                    throw std::runtime_error("Query graph/page disagrees with shared geometry");
                const auto primitiveMode = Word(qp, record + 4u), vertexMode = Word(qp, record + 12u);
                for (std::uint32_t t = 0u; t < meshlet.triangleCount; ++t) {
                    const auto id = mapValue(record + 8u, primitiveMode, meshlet.triangleCount, t, false);
                    if (id == kInvalidId) throw std::runtime_error("Invalid query primitive identity");
                    if (meshlet.refineGroupId == kInvalidId) {
                        if (id >= assets[owner].sourceTriangleCount || (leafSeen[owner][id/8u] & (1u << (id%8u)))) throw std::runtime_error("Query leaf mapping is not bijective");
                        leafSeen[owner][id/8u] |= std::uint8_t(1u << (id%8u)); ++leafCount[owner];
                    }
                }
                if (primitiveMode == 1u) queryValue += meshlet.triangleCount;
                for (std::uint32_t v = 0u; v < meshlet.vertexCount; ++v) {
                    const auto id = mapValue(record + 16u, vertexMode, meshlet.vertexCount, v, true);
                    if (meshlet.refineGroupId == kInvalidId && id == kInvalidId) throw std::runtime_error("Exact leaf lacks source vertex correspondence");
                }
                if (vertexMode == 1u) queryValue += meshlet.vertexCount;
                const bool wide = (meshlet.flags & kMeshletV5WidePosition) != 0u;
                const std::uint64_t triangleEnd = std::uint64_t(meshlet.triangleByteOffset) + meshlet.triangleCount * 3u;
                const std::uint64_t vertexEnd = std::uint64_t(meshlet.vertexByteOffset) + GeometryMeshletVertexBytesV5(meshlet.vertexCount, format, wide);
                if (meshlet.triangleByteOffset < group.triangleDataOffset || triangleEnd > group.vertexDataOffset ||
                    meshlet.vertexByteOffset < group.vertexDataOffset || vertexEnd > group.payloadBytes) throw std::runtime_error("meshlet data offset is invalid");
                const auto* triangles = groupBytes + meshlet.triangleByteOffset;
                for (std::uint32_t i = 0u; i < meshlet.triangleCount * 3u; ++i) if (triangles[i] >= meshlet.vertexCount) throw std::runtime_error("meshlet local triangle index is invalid");
                for (unsigned axis = 0u; axis < 3u; ++axis)
                    if (std::llabs(std::int64_t(meshlet.positionOrigin[axis])) >= kMaxQuantizedMagnitudeV5) throw std::runtime_error("meshlet position origin exceeds the 2^24 lattice");
                for (std::uint32_t vertex = 0u; vertex < meshlet.vertexCount; ++vertex) {
                    const auto position = DecodeMeshletPositionV5(groupBytes, meshlet, format, vertex);
                    for (unsigned axis = 0u; axis < 3u; ++axis) {
                        const float p = position[axis];
                        if (!std::isfinite(p) || p < meshlet.bboxMin[axis] || p > meshlet.bboxMax[axis] || p < group.bboxMin[axis] || p > group.bboxMax[axis] ||
                            p < RealV7(query, graphAt + 32u + axis*4u) || p > RealV7(query, graphAt + 44u + axis*4u))
                            throw std::runtime_error("query/shared bounds do not contain decoded quantized vertex");
                    }
                }
            }
        }
        if (queryRecord != Word(qp,12u) || std::uint64_t(Word(qp,24u)) + std::uint64_t(queryValue) * 4u != queryPage.size())
            throw std::runtime_error("Query page has unowned clusters/correspondence");
        if (groupsOnPage != page.groupCount || minimumGroup != page.firstGroup) throw std::runtime_error("page group summary is inconsistent");
        if (((page.flags & kGroupBootstrap) != 0u) != pageContainsBootstrap) throw std::runtime_error("page bootstrap summary is inconsistent");
        const auto pageIdentity = ComputeGeometryPageIdentityV1(identityGroupIds, identityPayloadBytes, identityPayloadDigests);
        if (!std::equal(pageIdentity.begin(), pageIdentity.end(), page.decodedContentHash128)) throw std::runtime_error("decoded page identity mismatch");
    }
    skipPartInstanceBlob();  // all pages bootstrap (or none)
    if (cursor != fileBytes) throw std::runtime_error("pack has trailing or unindexed page bytes");
    // §3.11 imports: depth 1, no cycle; asset ordinal space = imported assets → own assets.
    std::uint64_t importedAssets = 0u;
    std::uint32_t importCount = 0u;
    std::vector<std::uint8_t> importedDomain;
    {
        const auto* section = header.vegetationSectionBytes != 0u ? bytes.data() + header.vegetationSectionOffset : nullptr;
        importCount = section ? Word(section, kVegetationPackImport*16u + 8u) : 0u;
        const auto* importTable = importCount ? section + Word(section, kVegetationPackImport*16u) : nullptr;
        if (!importPaths.empty() && importPaths.size() != importCount) throw std::runtime_error("import path list does not match the PackImport table");
        for (std::uint32_t i = 0u; i < importCount; ++i) {
            PackImportV5 record{}; std::memcpy(&record, importTable + std::size_t(i) * sizeof(record), sizeof(record));
            if (record.reserved[0] != 0u || record.reserved[1] != 0u || record.reserved[2] != 0u || record.assetCount == 0u)
                throw std::runtime_error("PackImport record is noncanonical");
            if (std::equal(record.packContentHash, record.packContentHash + 32, header.packContentHash)) throw std::runtime_error("pack imports itself");
            importedAssets += record.assetCount;
            if (importPaths.empty()) continue;
            const auto imported = ValidateOegPackV7File(importPaths[i], false);
            if (!std::equal(record.packContentHash, record.packContentHash + 32, imported.packContentHash.begin()) || record.assetCount != imported.assetCount)
                throw std::runtime_error("imported pack hash / asset count mismatch: " + importPaths[i]);
            if (imported.importCount != 0u) throw std::runtime_error("imported pack has imports (depth must be 1): " + importPaths[i]);
            importedDomain.insert(importedDomain.end(), imported.assetIsDomain.begin(), imported.assetIsDomain.end());
        }
    }
    // Decision (20): with import paths, imported ordinals are checked too; without, only own ordinals.
    const auto isDomainOrdinal = [&](std::uint64_t ordinal) {
        if (ordinal >= importedAssets) return (assets[std::size_t(ordinal - importedAssets)].flags & kDomainFlagsV7) != 0u;
        return !importedDomain.empty() && importedDomain[std::size_t(ordinal)] != 0u;
    };
    // M2-0-1 (F3): TS validateVegetationReferences ported rule for rule, same order and messages.
    std::vector<AssemblyDomainV5> vegetationDomains;
    std::vector<PartProxyRecordV5> partProxies;
    if (header.vegetationSectionBytes != 0u) {
        const auto* section = bytes.data() + header.vegetationSectionOffset;
        const auto check = [](bool ok, const char* message) {
            if (!ok) throw std::runtime_error(std::string("Vegetation section: ") + message);
        };
        const auto tableAt = [&](std::uint32_t t, std::uint32_t& count) { count = Word(section, t*16u + 8u); return section + Word(section, t*16u); };
        const auto record = [](const std::uint8_t* base, std::size_t i, auto& out) { std::memcpy(&out, base + i * sizeof(out), sizeof(out)); };
        std::uint32_t nA2A = 0u, nAssembly = 0u, nDomain = 0u, nProxy = 0u, nImpostor = 0u, nFrame = 0u, nAtlas = 0u, nDepth = 0u;
        const auto* a2aTable = tableAt(kVegetationAssetToAssembly, nA2A);
        const auto* assemblyTable = tableAt(kVegetationAssembly, nAssembly);
        const auto* domainTable = tableAt(kVegetationAssemblyDomain, nDomain);
        const auto* proxyTable = tableAt(kVegetationPartProxy, nProxy);
        const auto* impostorTable = tableAt(kVegetationImpostorDescriptor, nImpostor);
        tableAt(kVegetationFrameLocation, nFrame);
        const auto* atlasTable = tableAt(kVegetationAtlasPage, nAtlas);
        tableAt(kVegetationImpostorDepthGrid, nDepth);
        std::vector<std::uint32_t> assetToAssembly(nA2A);
        for (std::uint32_t i = 0u; i < nA2A; ++i) record(a2aTable, i, assetToAssembly[i]);
        vegetationDomains.resize(nDomain);
        for (std::uint32_t i = 0u; i < nDomain; ++i) record(domainTable, i, vegetationDomains[i]);
        check(nA2A == 0u || nA2A == assets.size(), "AssetToAssembly must have one entry per asset");
        for (const auto assembly : assetToAssembly) check(assembly == kInvalidId || assembly < nAssembly, "asset maps to a missing assembly");
        std::uint64_t nextDomain = 0u;
        for (std::uint32_t index = 0u; index < nAssembly; ++index) {
            AssemblyRecordV5 assembly{}; record(assemblyTable, index, assembly);
            check((assembly.flags & kAssemblyReservedMustBeZero) == 0u, "assembly reserved flag bit 2 must be zero");
            check(assembly.firstDomain == nextDomain && assembly.domainCount > 0u, "assembly domains must be contiguous");
            nextDomain += assembly.domainCount;
            check(nextDomain <= nDomain, "assembly domain range exceeds the table");
            check(assembly.impostor == kInvalidId || assembly.impostor < nImpostor, "assembly references a missing impostor");
            check((assembly.flags & kAssemblyScatterPatch) == 0u || assembly.impostor == kInvalidId, "scatter patches have no impostor (I20)");
            // M2-0-3 (V1): AssetToAssembly is indexed by local asset; domain.asset is an ordinal.
            for (std::uint64_t d = assembly.firstDomain; d < std::uint64_t(assembly.firstDomain) + assembly.domainCount; ++d) {
                const auto local = std::int64_t(vegetationDomains[std::size_t(d)].asset) - std::int64_t(importedAssets);
                check(local >= 0 && local < std::int64_t(nA2A) && assetToAssembly[std::size_t(local)] == index,
                      "domain asset does not map back to its assembly");
            }
        }
        check(nAssembly == 0u || nextDomain == nDomain, "every domain belongs to exactly one assembly");
        std::uint64_t nextPart = 0u;
        for (const auto& domain : vegetationDomains) {
            const auto own = std::int64_t(domain.asset) - std::int64_t(importedAssets);
            check(own >= 0 && own < std::int64_t(assets.size()), "domain asset or material out of range");
            check(domain.firstPartInstance == nextPart, "domain part instances must be contiguous");
            check(domain.partInstanceCount <= kMaxPartInstancesPerDomainV5, "domain exceeds the PART_REF ordinal limit");
            nextPart += domain.partInstanceCount;
        }
        check(nextPart == partInstances.size(), "every part instance belongs to exactly one domain");
        for (const auto& part : partInstances) {
            check(std::uint64_t(part.partAsset) < importedAssets + assets.size(), "part asset out of range");
            const auto local = std::int64_t(part.partAsset) - std::int64_t(importedAssets);
            check(local < 0 || nA2A == 0u || assetToAssembly[std::size_t(local)] == kInvalidId, "a part asset cannot be an assembly domain");
            check(part.proxyGroup == kInvalidId || part.proxyGroup < groups.size(), "part proxy group out of range");
        }
        partProxies.resize(nProxy);
        for (std::uint32_t i = 0u; i < nProxy; ++i) {
            auto& proxy = partProxies[i]; record(proxyTable, i, proxy);
            check(proxy.group < groups.size() && proxy.domainAsset < assets.size(), "proxy group or asset out of range");
            check(proxy.partInstance < partInstances.size(), "proxy references a missing part instance");
            check(partInstances[proxy.partInstance].proxyGroup == proxy.group, "proxy and part instance disagree on the group");
            check(std::isfinite(proxy.error) && proxy.error >= 0.0f, "proxy error must be finite and non-negative");
        }
        std::uint64_t nextFrame = 0u, baseFrames = 0u;
        for (std::uint32_t i = 0u; i < nImpostor; ++i) {
            ImpostorDescriptorV5 impostor{}; record(impostorTable, i, impostor);
            check(impostor.firstFrameLocation == nextFrame, "impostor frame locations must be contiguous");
            const std::uint64_t frames = std::uint64_t(impostor.grid) * impostor.grid;
            nextFrame += (impostor.flags & 1u) ? frames * 2u : frames;
            baseFrames += frames;
        }
        check(nextFrame == nFrame, "frame location count mismatch");
        check(nDepth == baseFrames, "one depth grid per base-level frame");
        std::uint64_t atlasBlobBytes = 0u; std::memcpy(&atlasBlobBytes, bytes.data() + 312u, sizeof(atlasBlobBytes));
        for (std::uint32_t i = 0u; i < nAtlas; ++i) {
            AtlasPageV5 page{}; record(atlasTable, i, page);
            check(page.blobOffset + page.bytes <= atlasBlobBytes, "atlas page is outside the atlas blob");
        }
    }
    for (const auto& instance : partInstances) {
        if (std::uint64_t(instance.partAsset) >= importedAssets + assets.size()) throw std::runtime_error("PartInstance part asset is outside the ordinal space");
        if (isDomainOrdinal(instance.partAsset)) throw std::runtime_error("PartInstance part asset is an assembly / patch domain");
    }
    // M2-0-1 F1 / F2: after serialization, every PART_REF is re-checked against its domain record, its
    // PART_PROXY group (query graph error, bit-exact) and E_proxy. Ground handoff (proxyGroup INVALID) skips F2.
    {
        std::vector<const AssemblyDomainV5*> domainOf(assets.size(), nullptr);
        for (const auto& domain : vegetationDomains)
            if (domain.asset >= importedAssets && domain.asset - importedAssets < assets.size()) domainOf[std::size_t(domain.asset - importedAssets)] = &domain;
        std::vector<float> eProxy(partInstances.size(), 0.0f);
        std::vector<std::uint8_t> hasProxy(partInstances.size(), 0u);
        for (const auto& proxy : partProxies) { eProxy[proxy.partInstance] = proxy.error; hasProxy[proxy.partInstance] = 1u; }
        for (std::size_t a = 0u; a < assets.size(); ++a) {
            const auto& asset = assets[a];
            if ((asset.flags & kDomainFlagsV7) == 0u) continue;
            for (std::uint32_t n = asset.hierarchyBegin; n < asset.hierarchyBegin + asset.hierarchyCount; ++n) {
                const auto& node = hierarchy[n];
                if (IsGroupLeafV4(node.packedNodeData) || !IsPartRefV5(node.packedNodeData)) continue;
                const auto* domain = domainOf[a];
                if (!domain) throw std::runtime_error("PART_REF domain asset has no AssemblyDomain record");
                const auto ref = PartRefInstanceV5(node.packedNodeData);
                if (ref >= domain->partInstanceCount) throw std::runtime_error("PART_REF ordinal exceeds its domain partInstanceCount");
                const auto instance = domain->firstPartInstance + ref;
                const auto proxyGroup = partInstances[instance].proxyGroup;
                if (proxyGroup == kInvalidId) continue;
                if (proxyGroup >= asset.groupCount || !IsProxyV7(groups[asset.groupBegin + proxyGroup]))
                    throw std::runtime_error("PART_REF proxy group is not a PART_PROXY group of its domain");
                std::uint32_t switchBits = 0u; std::memcpy(&switchBits, &node.maxParentError, 4u);
                if (Word(query, 128u + std::size_t(asset.groupBegin + proxyGroup) * 64u + 28u) != switchBits)
                    throw std::runtime_error("PART_REF switch error differs from its PART_PROXY group error");
                if (hasProxy[instance] && !(node.maxParentError >= eProxy[instance])) throw std::runtime_error("PART_REF switch error is below E_proxy");
            }
        }
    }
    if (verifyPages) {
        for (std::uint32_t g = 0u; g < groups.size(); ++g)
            if (!IsProxyV7(groups[g]) && !decodedGroupPresent[g]) throw std::runtime_error("a group payload was not decoded from any page");
        for (std::size_t a = 0u; a < assets.size(); ++a) if (leafCount[a] != assets[a].sourceTriangleCount) throw std::runtime_error("Query exact cut omits primitives");
    }
    // §3.9 first-frame range: every bootstrap page block and the vegetation section inside, the rest outside.
    if (header.vegetationSectionBytes != 0u && header.vegetationSectionOffset + header.vegetationSectionBytes > firstFrameEnd)
        throw std::runtime_error("vegetation section lies outside the first-frame range");
    for (std::uint32_t p = bootstrapPrefix; p < pages.size(); ++p) {
        const auto* record = bytes.data() + blockOffset + std::size_t(p) * 128u;
        const std::uint64_t offset = Word(record,32u) | (std::uint64_t(Word(record,36u)) << 32u);
        if (offset < firstFrameEnd) throw std::runtime_error("non-bootstrap page block lies inside the first-frame range");
    }

    // §3.9 bootstrap rules, per asset and on payload groups only.
    std::vector<std::vector<std::uint32_t>> parents(groups.size()), children(groups.size());
    for (const auto& edge : edges) { parents[edge.second].push_back(edge.first); children[edge.first].push_back(edge.second); }
    for (const auto& asset : assets) {
        const bool domain = (asset.flags & kDomainFlagsV7) != 0u;
        const auto groupEnd = asset.groupBegin + asset.groupCount;
        std::set<std::uint32_t> assetBootstrap, requiredBootstrap;
        for (std::uint32_t i = 0u; i < asset.bootstrapPageCount; ++i) {
            const auto pageId = bootstrap[asset.bootstrapPageBegin + i];
            if (!bootstrapSet.count(pageId) || !assetBootstrap.insert(pageId).second) throw std::runtime_error("asset bootstrap range is invalid");
        }
        bool hasPayload = false;
        std::vector<std::uint32_t> stack;
        for (auto g = asset.groupBegin; g < groupEnd; ++g) {
            if (IsProxyV7(groups[g])) continue;
            hasPayload = true;
            const bool boot = (groups[g].flags & kGroupBootstrap) != 0u;
            const bool root = parents[g].empty();
            if (boot) { requiredBootstrap.insert(groups[g].pageId); stack.push_back(g); }
            if (domain) {
                if (root && !boot) throw std::runtime_error("domain bootstrap set omits a refine-DAG root");
                if (boot) for (auto parent : parents[g])
                    if ((groups[parent].flags & kGroupBootstrap) == 0u) throw std::runtime_error("domain bootstrap set is not upward closed");
            } else if (boot != root) throw std::runtime_error("bootstrap group set does not equal refine-DAG roots");
        }
        if (requiredBootstrap != assetBootstrap) throw std::runtime_error("asset bootstrap cut is incomplete or contains unrelated pages");
        if (hasPayload ? assetBootstrap.empty() : !domain) throw std::runtime_error("asset has no complete bootstrap page cut");
        if (!hasPayload) continue;  // answered by its parts' bootstrap pages (§3.9)
        std::vector<std::uint8_t> reached(groups.size(), 0u);
        while (!stack.empty()) {
            const auto g = stack.back(); stack.pop_back();
            if (reached[g]) continue;
            reached[g] = 1u;
            for (auto child : children[g]) stack.push_back(child);
        }
        for (auto g = asset.groupBegin; g < groupEnd; ++g)
            if (!reached[g]) throw std::runtime_error("bootstrap refine-DAG cut leaves an unreachable group hole");
    }

    OegPackV7Summary summary;
    summary.fileBytes = fileBytes; summary.pageBlobOffset = header.pageBlobOffset;
    summary.firstFrameEnd = firstFrameEnd; summary.bootstrapPageCount = bootstrapPrefix;
    std::copy(header.packContentHash, header.packContentHash + 32, summary.packContentHash.begin());
    summary.assetCount = std::uint32_t(assets.size()); summary.importCount = importCount;
    summary.partInstanceBlobOffset = partInstanceOffset; summary.partInstanceCount = partInstanceCount;
    for (const auto& asset : assets) summary.assetIsDomain.push_back((asset.flags & kDomainFlagsV7) != 0u ? 1u : 0u);
    return summary;
}

}  // namespace eengine::asset
