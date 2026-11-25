#include "eengine_asset/OegPackWriter.h"
#include "eengine_asset/CanonicalGeometry.h"
#include "eengine_asset/CookedGeometryDomain.h"
#include "eengine_asset/NativePath.h"
#include <filesystem>
#include "eengine_asset/DecodedGeometryProduct.h"
#include "eengine_asset/OegPackCodec.h"
#include "eengine_asset/MeshSdf.h"
#include "eengine_asset/MeshSdfMask.h"

#include "eengine_asset/GeometryZstd.h"
#include "eengine_asset/GeometryMeshTransport.h"

#include "OegPackBlocks.h"
#include "../ParallelFor.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <fstream>
#include <future>
#include <thread>
#include <atomic>
#include <mutex>
#include <condition_variable>
#include <iomanip>
#include <iostream>
#include <limits>
#include <numeric>
#include <set>
#include <map>
#include <unordered_map>
#include <sstream>
#include <stdexcept>
#include <windows.h>
#include <psapi.h>

namespace eengine::asset {
namespace {


using pack_detail::EncodedBlock;
using pack_detail::EncodeBlock;
using pack_detail::WriteBlockRecord;
using pack_detail::Word;
using pack_detail::DecodeBlock;
using pack_detail::ProductIdentity;


struct QueryIndex {
    const std::uint8_t* bytes;
    std::uint32_t groups,clusters,pages,assets,groupOffset,clusterOffset,pageOffset;
    std::uint32_t word(std::size_t at) const {return Word(bytes,at);}
    float real(std::size_t at) const {float value;DecodeRecordV4(bytes+at,&value);return value;}
};

QueryIndex ValidateQueryIndex(const std::uint8_t* bytes,std::size_t size,const OegPackHeaderV4& h,
    const std::vector<GeometryAssetRecordV4>& assets,const std::vector<GeometryGroupDirectoryV4>& groups,
    const std::vector<GeometryHierarchyNodeV4>& hierarchy) {
    if (size<128u || size>32u*1024u*1024u || Word(bytes,0u)!=0x3549474fu || Word(bytes,4u)!=5u ||
        Word(bytes,8u)!=128u || Word(bytes,12u)!=size || !std::equal(bytes+16u,bytes+48u,h.recipeHash))
        throw std::runtime_error("Unsupported query index contract");
    auto copy=std::vector<std::uint8_t>(bytes,bytes+size);std::fill(copy.begin()+80u,copy.begin()+112u,0u);
    const auto digest=Sha256(copy);
    if (!std::equal(digest.begin(),digest.end(),bytes+80u) || Word(bytes,76u)!=0u ||
        std::any_of(bytes+112u,bytes+128u,[](auto v){return v!=0u;})) throw std::runtime_error("Invalid query index content hash/revision");
    QueryIndex q{bytes,Word(bytes,48u),Word(bytes,52u),Word(bytes,56u),Word(bytes,60u),Word(bytes,64u),Word(bytes,68u),Word(bytes,72u)};
    if (q.groups!=groups.size() || q.assets!=assets.size() || q.pages!=h.pageCount || q.groupOffset!=128u ||
        q.clusterOffset!=128ull+std::uint64_t(q.groups)*64u || q.pageOffset!=q.clusterOffset+std::uint64_t(q.clusters)*8u ||
        std::uint64_t(q.pageOffset)+std::uint64_t(q.pages)*48u!=size) throw std::runtime_error("Invalid query index tables");
    std::vector<std::uint32_t> counts(groups.size(),0u);
    for (const auto& node:hierarchy) if (IsGroupLeafV4(node.packedNodeData)) {
        const auto g=(node.packedNodeData>>1u)&0x00ffffffu;
        if (g>=counts.size()) throw std::runtime_error("Query hierarchy group invalid");
        counts[g]=(node.packedNodeData>>25u)+1u;
    }
    std::vector<std::uint8_t> incoming(groups.size(),0u);
    std::uint32_t next=0u;
    for (std::uint32_t g=0u;g<q.groups;++g) {
        const auto at=q.groupOffset+g*64u, owner=q.word(at+4u),begin=q.word(at+8u),count=q.word(at+12u);
        if (owner>=assets.size() || g<assets[owner].groupBegin || std::uint64_t(g)>=std::uint64_t(assets[owner].groupBegin)+assets[owner].groupCount ||
            q.word(at)!=groups[g].pageId || begin!=next || count!=counts[g] || count==0u || count>128u ||
            std::uint64_t(begin)+count>q.clusters || q.word(at+16u)>=h.vertexFormatCount || q.word(at+20u)>254u ||
            q.word(at+24u)!=groups[g].flags || q.word(at+56u)!=0u || q.word(at+60u)!=0u ||
            !std::isfinite(q.real(at+28u)) || q.real(at+28u)<0u) throw std::runtime_error("Invalid query group/cluster domain");
        next+=count;
        for(unsigned axis=0u;axis<3u;++axis) if (!std::isfinite(q.real(at+32u+axis*4u)) ||
            !std::isfinite(q.real(at+44u+axis*4u)) || q.real(at+32u+axis*4u)>q.real(at+44u+axis*4u)) throw std::runtime_error("Invalid query graph bounds");
        for(auto c=begin;c<begin+count;++c) {
            const auto fine=q.word(q.clusterOffset+c*8u),packed=q.word(q.clusterOffset+c*8u+4u);
            if ((packed&65535u)==0u || (packed&65535u)>128u || (packed>>16u)==0u || (packed>>16u)>128u) throw std::runtime_error("Invalid query cluster counts");
            if(fine==kInvalidId) {if(q.word(at+20u)!=0u)throw std::runtime_error("Exact leaf has nonzero LOD");continue;}
            if(fine>=q.groups)throw std::runtime_error("Invalid refinement group");
            const auto child=q.groupOffset+fine*64u;
            if(q.word(child+4u)!=owner || q.word(child+20u)>=q.word(at+20u))throw std::runtime_error("Query refinement cycle/asset escape");
            incoming[fine]=1u;
            for(unsigned axis=0u;axis<3u;++axis) if(q.real(at+32u+axis*4u)>q.real(child+32u+axis*4u) ||
                q.real(at+44u+axis*4u)<q.real(child+44u+axis*4u))throw std::runtime_error("Query bounds omit descendants");
        }
    }
    if(next!=q.clusters)throw std::runtime_error("Unowned query clusters");
    for(std::uint32_t g=0u;g<q.groups;++g) if(((groups[g].flags&kGroupBootstrap)!=0u)!=(incoming[g]==0u))throw std::runtime_error("Query roots disagree with refinement graph");
    return q;
}

std::string JoinPath(const std::string& directory, const std::string& name) {
    if (directory.empty()) return name;
    const char tail = directory.back();
    return directory + ((tail == '/' || tail == '\\') ? "" : "/") + name;
}

std::string FileName(const std::string& path) {
    const std::size_t split = path.find_last_of("/\\");
    return split == std::string::npos ? path : path.substr(split + 1u);
}

void CreateDirectories(const std::string& path) {
    if (path.empty()) return;
    std::filesystem::create_directories(NativePath(path));
}

std::uint64_t FileSize(const std::string& path) {
    std::ifstream input(NativePath(path), std::ios::binary | std::ios::ate);
    if (!input) throw std::runtime_error("cannot open file: " + path);
    const std::streamoff size = input.tellg();
    if (size < 0) throw std::runtime_error("cannot size file: " + path);
    return std::uint64_t(size);
}

std::uint64_t PeakWorkingSetBytes() {
    PROCESS_MEMORY_COUNTERS counters{};
    counters.cb = sizeof(counters);
    if (!GetProcessMemoryInfo(GetCurrentProcess(), &counters, sizeof(counters))) return 0u;
    return std::uint64_t(counters.PeakWorkingSetSize);
}

std::uint64_t AlignUp64(std::uint64_t value, std::uint64_t alignment) {
    return (value + alignment - 1u) & ~(alignment - 1u);
}

void RequireLittleEndian() {
    const std::uint32_t marker = 0x01020304u;
    if (*reinterpret_cast<const std::uint8_t*>(&marker) != 0x04u) throw std::runtime_error("OEGPACK V3 writer requires a little-endian host");
}

template <typename T>
void WriteRecord(std::vector<std::uint8_t>& bytes, std::uint64_t offset, const T& value) {
    if (offset + sizeof(T) > bytes.size()) throw std::runtime_error("record write exceeds pack allocation");
    EncodeRecordV4(bytes.data() + offset, value);
}

template <typename T>
void WriteRecords(std::vector<std::uint8_t>& bytes, std::uint64_t offset, const std::vector<T>& values) {
    if (!values.empty()) {
        const std::uint64_t size = values.size() * sizeof(T);
        if (offset + size > bytes.size()) throw std::runtime_error("record table exceeds pack allocation");
        for (std::size_t index = 0u; index < values.size(); ++index) EncodeRecordV4(bytes.data() + offset + index * sizeof(T), values[index]);
    }
}

template <typename T>
std::vector<T> ReadRecords(const std::vector<std::uint8_t>& bytes, std::uint64_t offset, std::uint32_t count) {
    const std::uint64_t size = std::uint64_t(count) * sizeof(T);
    if (offset > bytes.size() || size > bytes.size() - offset) throw std::runtime_error("record table is outside file bounds");
    std::vector<T> output(count);
    for (std::uint32_t index = 0u; index < count; ++index) DecodeRecordV4(bytes.data() + offset + std::uint64_t(index) * sizeof(T), &output[index]);
    return output;
}

/**
 * Mesh SDF of every asset of one pack, from its exact leaf cut (GI P2-1). `maskCoverages[i]` is the
 * alpha coverage of asset i's MASK material, or null: then its MASK triangles stay excluded.
 */
MeshSdfSectionV1 BuildMeshSdfSection(const std::vector<CookedAssetV4>& assets, const std::vector<double>& maxInstanceScales,
                                     const std::vector<const CoverageImageV5*>& maskCoverages,
                                     std::uint32_t threads, CookEvidenceV4& evidence) {
    if (maxInstanceScales.size() != assets.size()) throw std::runtime_error("mesh SDF needs one instance scale per asset");
    if (maskCoverages.size() != assets.size()) throw std::runtime_error("mesh SDF needs one MASK coverage slot per asset");
    std::vector<MeshSdfAssetV1> sdf(assets.size());
    for (std::size_t index = 0u; index < assets.size(); ++index) {
        MeshSdfTriangleSoupV1 soup = ExtractMeshSdfLeafTrianglesV1(assets[index]);
        if (maskCoverages[index] != nullptr) {
            MeshSdfMaskReportV1 mask;
            ResolveMeshSdfMaskV1(soup, *maskCoverages[index], maxInstanceScales[index], threads, mask);
            evidence.sdfMaskTrianglesResolved += mask.sourceTriangles;
            evidence.sdfMaskOutputTriangles += mask.outputTriangles;
            evidence.sdfWallMilliseconds += mask.wallMilliseconds;
        }
        sdf[index] = BuildMeshSdfAssetV1(soup, MeshSdfAssetBrixelSizeV1(maxInstanceScales[index]), threads);
        evidence.sdfMaskTrianglesExcluded += soup.maskTrianglesExcluded;
        evidence.sdfBlendTrianglesExcluded += soup.blendTrianglesExcluded;
        evidence.sdfWallMilliseconds += sdf[index].stats.wallMilliseconds;
    }
    MeshSdfSectionV1 section = SerializeMeshSdfSectionV1(sdf);
    evidence.sdfBricks += section.brickCount;
    evidence.sdfPages += section.pages.size();
    evidence.sdfDecodedBytes += std::uint64_t(section.brickCount) * kMeshSdfBrickBytesV1;
    return section;
}

WrittenPackV4 WritePack(
    const std::string& outputDirectory, std::vector<CookedAssetV4> assets,
    const std::vector<std::uint32_t>& sourceIndices, const std::vector<double>& maxInstanceScales, const GeometryCookRecipeV4& recipe,
    std::uint32_t workerCount, CookEvidenceV4& evidence, std::vector<double>& pageFills,
    const std::vector<const CoverageImageV5*>& maskCoverages, std::uint32_t sdfThreads) {
    // From the exact leaf cut, before the assets are consumed by the product assembly.
    MeshSdfSectionV1 sdf = BuildMeshSdfSection(assets, maxInstanceScales, maskCoverages,
        sdfThreads != 0u ? sdfThreads : std::max(1u, workerCount), evidence);
    DecodedGeometryProductV1 product = AssembleDecodedGeometryProductV1(std::move(assets));
    if (product.assets.size() != sdf.assetCount) throw std::runtime_error("mesh SDF asset count differs from the product");
    // Only the directory survives each bounded compression window.
    std::vector<EncodedBlock> blocks(product.pages.size() * 2u);
    const auto concurrency = std::max(1u, std::min(std::max(workerCount, 1u), std::uint32_t(product.pages.size())));
    OegPackHeaderV4 header{};
    std::copy(kOegPackMagicV4.begin(), kOegPackMagicV4.end(), header.magic);
    header.formatMajor = kOegPackFormatMajorV4; header.formatMinor = kOegPackFormatMinorV4;
    header.endianMarker = kOegPackEndianMarker; header.headerBytes = kOegPackHeaderBytesV4;
    header.pageShift = kGeometryPageShiftV4; header.pageBytes = kGeometryPageBytesV4;
    header.defaultCodec = kPageCodecZstdFrame;
    header.assetCount = std::uint32_t(product.assets.size()); header.rootNodeIndexCount = std::uint32_t(product.roots.size());
    header.hierarchyNodeCount = std::uint32_t(product.hierarchy.size()); header.groupCount = std::uint32_t(product.groups.size());
    header.pageCount = std::uint32_t(product.pages.size()); header.vertexFormatCount = std::uint32_t(product.formats.size());
    header.bootstrapPageCount = std::uint32_t(product.bootstrapPages.size());
    std::uint64_t cursor = sizeof(header);
    header.assetDirectoryOffset = cursor; cursor = AlignUp64(cursor + product.assets.size() * sizeof(GeometryAssetRecordV4), 16u);
    header.rootNodeIndexOffset = cursor; cursor = AlignUp64(cursor + product.roots.size() * sizeof(std::uint32_t), 16u);
    header.hierarchyOffset = cursor; cursor = AlignUp64(cursor + product.hierarchy.size() * sizeof(GeometryHierarchyNodeV4), 16u);
    header.groupDirectoryOffset = cursor; cursor = AlignUp64(cursor + product.groups.size() * sizeof(GeometryGroupDirectoryV4), 16u);
    header.pageDirectoryOffset = cursor; cursor = AlignUp64(cursor + product.pages.size() * 32u, 16u);
    header.bootstrapPageOffset = cursor; cursor = AlignUp64(cursor + product.bootstrapPages.size() * sizeof(std::uint32_t), 16u);
    header.vertexFormatOffset = cursor; cursor = AlignUp64(cursor + product.formats.size() * sizeof(VertexFormatRecordV4), 16u);
    header.querySectionOffset = cursor; header.querySectionBytes = product.queryIndex.size();
    header.controlSectionOffset = AlignUp64(cursor + header.querySectionBytes,16u);
    header.controlSectionBytes = product.controlIndex.size();
    const auto blockOffset = AlignUp64(header.controlSectionOffset + header.controlSectionBytes,16u);
    // Mesh SDF directory follows the block directory inside metadata; its pages follow the geometry blocks.
    header.sdfSectionOffset = AlignUp64(blockOffset + blocks.size()*64u,16u);
    header.sdfSectionBytes = sdf.section.size();
    cursor = AlignUp64(header.sdfSectionOffset + header.sdfSectionBytes,256u);
    header.pageBlobOffset = cursor;
    // Finalize metadata in place after the sequential payload stream: no
    // second payload spool and at most workerCount encoded page pairs live.
    const std::string pending = JoinPath(outputDirectory,
        "geometry-" + std::to_string(GetCurrentProcessId()) + ".partial");
    struct PendingFile {
        std::filesystem::path path;
        bool committed = false;
        ~PendingFile() { if (!committed) { std::error_code ignored; std::filesystem::remove(path, ignored); } }
    } pendingFile{NativePath(pending)};
    std::ofstream stream(pendingFile.path, std::ios::binary | std::ios::trunc);
    if (!stream) throw std::runtime_error("Cannot create pack stream");
    const std::vector<char> zeros(64u * 1024u, 0);
    for (std::uint64_t at = 0u; at < header.pageBlobOffset;) {
        const auto count = std::min<std::uint64_t>(zeros.size(), header.pageBlobOffset - at);
        stream.write(zeros.data(), std::streamsize(count));
        at += count;
    }
    std::mutex windowMutex;
    std::condition_variable windowChanged;
    std::size_t nextPage = 0u, consumedPage = 0u;
    std::vector<bool> ready(product.pages.size(), false);
    std::exception_ptr failure;
    bool stop = false;
    std::vector<std::thread> workers;
    const auto joinWorkers = [&]() {
        { std::lock_guard<std::mutex> lock(windowMutex); stop = true; }
        windowChanged.notify_all();
        for (auto& worker : workers) if (worker.joinable()) worker.join();
    };
    try {
        for (auto worker = 0u; worker < concurrency; ++worker) workers.emplace_back([&]() {
            try {
                for (;;) {
                    std::size_t page;
                    {
                        std::unique_lock<std::mutex> lock(windowMutex);
                        windowChanged.wait(lock, [&]() {
                            return stop || failure || nextPage >= product.pages.size() ||
                                nextPage < consumedPage + concurrency;
                        });
                        if (stop || failure || nextPage >= product.pages.size()) return;
                        page = nextPage++;
                    }
                    auto geometry = EncodeBlock(product.pages[page].bytes, 0u, std::uint32_t(page));
                    auto query = EncodeBlock(product.queryPages[page], 1u, std::uint32_t(page));
                    {
                        std::lock_guard<std::mutex> lock(windowMutex);
                        blocks[page * 2u] = std::move(geometry);
                        blocks[page * 2u + 1u] = std::move(query);
                        ready[page] = true;
                    }
                    windowChanged.notify_all();
                }
            } catch (...) {
                { std::lock_guard<std::mutex> lock(windowMutex); if (!failure) failure = std::current_exception(); }
                windowChanged.notify_all();
            }
        });
        for (std::size_t page = 0u; page < product.pages.size(); ++page) {
            {
                std::unique_lock<std::mutex> lock(windowMutex);
                windowChanged.wait(lock, [&]() { return ready[page] || failure; });
                if (failure) std::rethrow_exception(failure);
            }
            for (auto index = page * 2u; index < page * 2u + 2u; ++index) {
                auto& block = blocks[index];
                block.offset = cursor;
                cursor += block.encodedBytes;
                stream.write(reinterpret_cast<const char*>(block.encoded.data()), block.encodedBytes);
                std::vector<std::uint8_t>().swap(block.encoded);
            }
            if (!stream) throw std::runtime_error("Cannot append pack payload window");
            { std::lock_guard<std::mutex> lock(windowMutex); consumedPage = page + 1u; }
            windowChanged.notify_all();
        }
    } catch (...) { joinWorkers(); throw; }
    joinWorkers();
    std::vector<EncodedBlock> sdfBlocks(sdf.pages.size());
    ParallelFor(sdf.pages.size(), std::max(1u, workerCount), [&](std::size_t page) {
        sdfBlocks[page] = EncodeBlock(sdf.pages[page], kAssetBlockKindMeshSdf, std::uint32_t(page));
    });
    for (auto& block : sdfBlocks) {
        block.offset = cursor;
        cursor += block.encodedBytes;
        stream.write(reinterpret_cast<const char*>(block.encoded.data()), block.encodedBytes);
        evidence.sdfCompressedBytes += block.encodedBytes;
        std::vector<std::uint8_t>().swap(block.encoded);
    }
    if (!stream) throw std::runtime_error("Cannot append mesh SDF pages");
    header.fileBytes = cursor;
    const Hash256 recipeHash = Sha256(CanonicalRecipeJson(recipe));
    std::copy(recipeHash.begin(), recipeHash.end(), header.recipeHash);
    std::vector<std::uint8_t> bytes(std::size_t(header.pageBlobOffset), 0u);
    WriteRecord(bytes, 0u, header);
    WriteRecords(bytes, header.assetDirectoryOffset, product.assets);
    WriteRecords(bytes, header.rootNodeIndexOffset, product.roots);
    WriteRecords(bytes, header.hierarchyOffset, product.hierarchy);
    WriteRecords(bytes, header.groupDirectoryOffset, product.groups);
    for(std::size_t p=0u;p<product.pages.size();++p) {
        const auto& page=product.pages[p];auto* record=bytes.data()+header.pageDirectoryOffset+p*32u;
        std::copy(page.decodedHash128.begin(),page.decodedHash128.end(),record);
        EncodeRecordV4(record+16u,page.firstGroup);EncodeRecordV4(record+20u,page.groupCount);
        EncodeRecordV4(record+24u,page.usedBytes);EncodeRecordV4(record+28u,page.bootstrap?kGroupBootstrap:0u);
    }
    WriteRecords(bytes, header.bootstrapPageOffset, product.bootstrapPages);
    WriteRecords(bytes, header.vertexFormatOffset, product.formats);
    std::copy(product.queryIndex.begin(), product.queryIndex.end(), bytes.begin() + header.querySectionOffset);
    std::copy(product.controlIndex.begin(), product.controlIndex.end(), bytes.begin() + header.controlSectionOffset);
    for(std::size_t i=0u;i<blocks.size();++i) {
        WriteBlockRecord(bytes.data()+blockOffset+i*64u,blocks[i]);
    }
    for (std::size_t page = 0u; page < sdfBlocks.size(); ++page) {
        WriteBlockRecord(sdf.section.data() + sdf.layout.pageDirectoryOffset + page * kAssetBlockRecordBytes, sdfBlocks[page]);
    }
    std::copy(sdf.section.begin(), sdf.section.end(), bytes.begin() + std::ptrdiff_t(header.sdfSectionOffset));
    const auto productId=ProductIdentity(bytes,header);
    std::copy(productId.begin(),productId.end(),header.productId);
    WriteRecord(bytes,0u,header);
    const Hash256 packHash = Sha256(bytes.data(), std::size_t(header.pageBlobOffset));
    std::copy(packHash.begin(), packHash.end(), header.packContentHash);
    WriteRecord(bytes, 0u, header);
    const std::string id = Hex(packHash);
    const std::string path = JoinPath(outputDirectory, "geometry-" + id.substr(0u, 20u) + ".oegpack");
    stream.seekp(0);
    stream.write(reinterpret_cast<const char*>(bytes.data()), std::streamsize(bytes.size()));
    stream.flush();
    if (!stream) throw std::runtime_error("Cannot finalize pack metadata");
    stream.close();
    if (!stream) throw std::runtime_error("Cannot close pack stream");
    if (!MoveFileExW(pendingFile.path.c_str(), NativePath(path).c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH))
        throw std::runtime_error("Cannot commit pack stream");
    pendingFile.committed = true;
    ValidateOegPackV4File(path, true);

    evidence.pageCount += product.pages.size();
    for (std::size_t pageIndex = 0u; pageIndex < product.pages.size(); ++pageIndex) {
        const DecodedGeometryPageV1& page = product.pages[pageIndex];
        evidence.compressedPageBytes += blocks[pageIndex*2u].encodedBytes; evidence.decodedPageBytes += page.bytes.size(); evidence.wastedPaddingBytes += kGeometryPageBytesV4 - page.usedBytes;
        if (page.bootstrap) { ++evidence.bootstrapPageCount; evidence.bootstrapGeometryBytes += page.usedBytes; }
        pageFills.push_back(double(page.usedBytes) / double(kGeometryPageBytesV4));
    }
    WrittenPackV4 written; written.path = path; written.packId = packHash; written.sourceAssetIndices = sourceIndices;
    return written;
}

std::string JsonEscape(const std::string& text) {
    std::ostringstream output;
    for (unsigned char c : text) {
        if (c == '\\' || c == '"') output << '\\' << char(c);
        else if (c >= 0x20u) output << char(c);
    }
    return output.str();
}

void WriteSceneManifest(
    const std::string& path, const ImportedSceneV4& imported,
    const std::vector<CookedAssetV4>& cooked, const std::vector<WrittenPackV4>& packs, bool prototype = false) {
    struct Location { std::uint32_t pack = 0u; std::uint32_t record = 0u; };
    std::vector<Location> locations(cooked.size());
    for (std::uint32_t packIndex = 0; packIndex < packs.size(); ++packIndex) for (std::uint32_t record = 0; record < packs[packIndex].sourceAssetIndices.size(); ++record) locations[packs[packIndex].sourceAssetIndices[record]] = {packIndex, record};
    std::ofstream output(NativePath(path), std::ios::binary | std::ios::trunc);
    if (!output) throw std::runtime_error("cannot create scene manifest");
    output << std::setprecision(9) << "{\n  \"schema\": " << (prototype ? "\"eengine-geometry-prototype-v1\"" : "\"eengine-scene-v4\"") << ",\n";
    if (!prototype) output << "  \"instanceSemantics\": \"cast-receive-explicit-v1\",\n";
    output << "  \"packs\": [\n";
    for (std::size_t i = 0; i < packs.size(); ++i) {
        output << "    {\"packId\":\"" << Hex(packs[i].packId) << "\",\"uri\":\"" << JsonEscape(FileName(packs[i].path)) << "\"}" << (i + 1u == packs.size() ? "\n" : ",\n");
    }
    output << "  ],\n  \"assets\": [\n";
    for (std::size_t i = 0; i < cooked.size(); ++i) {
        output << "    {\"assetId\":\"" << Hex(cooked[i].assetId) << "\",\"pack\":" << locations[i].pack << ",\"assetRecordIndex\":" << locations[i].record << "}" << (i + 1u == cooked.size() ? "\n" : ",\n");
    }
    output << "  ],\n  \"" << (prototype ? "domains" : "instances") << "\": [\n";
    for (std::size_t i = 0; i < imported.instances.size(); ++i) {
        const SceneInstanceV4& instance = imported.instances[i];
        if (prototype) {
            output << "    {\"asset\":" << instance.assetIndex << "}" << (i + 1u == imported.instances.size() ? "\n" : ",\n");
            continue;
        }
        output << "    {\"asset\":" << instance.assetIndex << ",\"materialBindingTable\":0,\"flags\":" << instance.flags << ",\"transform\":[";
        for (std::size_t m = 0; m < 16u; ++m) output << (m ? "," : "") << instance.worldTransform[m];
        output << "]}" << (i + 1u == imported.instances.size() ? "\n" : ",\n");
    }
    output << "  ]\n}\n";
    if (!output) throw std::runtime_error("cannot write scene manifest");
}

}  // namespace

WriteSceneResultV4 CookAndWriteSceneV4(
    const std::string& inputPath, const std::string& outputDirectory,
    const GeometryCookRecipeV4& recipe, std::uint64_t targetShardBytes,
    std::uint32_t workerCount, GltfImportSelection selection, std::uint32_t sdfThreads) {
    RequireLittleEndian(); ValidateRecipe(recipe);
    const auto started = std::chrono::steady_clock::now();
    CreateDirectories(outputDirectory);
    std::cerr << "phase=import\n";
    ImportedSceneV4 imported;
    // maxInstanceScale: largest linear scale of any placement of the domain (mesh SDF resolution).
    // coverage: absolute path of the MASK material's alpha coverage image (.ecov), or empty.
    struct DomainExtent { std::string path; std::uint64_t offset, bytes; double maxInstanceScale; std::string coverage; };
    std::vector<DomainExtent> domainPaths;
    std::map<std::string, CoverageImageV5> coverageImages;
    if (selection.domainList) {
        std::ifstream list(NativePath(inputPath));
        std::string path;
        std::uint64_t domainBytes = 0u;
        while (std::getline(list, path)) {
            if (path.empty() || domainPaths.size() >= 64u) throw std::runtime_error("Prototype domain list exceeds capacity");
            const auto first = path.find('\t');
            const auto second = first == std::string::npos ? std::string::npos : path.find('\t', first + 1u);
            const auto third = second == std::string::npos ? std::string::npos : path.find('\t', second + 1u);
            const auto fourth = third == std::string::npos ? std::string::npos : path.find('\t', third + 1u);
            if (fourth == std::string::npos)
                throw std::runtime_error("Prototype domain requires offset, length, max instance scale, MASK coverage and absolute path");
            const auto parse = [](const std::string& text) {
                if (text.empty() || text.find_first_not_of("0123456789") != std::string::npos)
                    throw std::runtime_error("Invalid domain extent number");
                return std::uint64_t(std::stoull(text));
            };
            const auto offset = parse(path.substr(0, first)), bytes = parse(path.substr(first + 1u, second - first - 1u));
            const std::string scaleText = path.substr(second + 1u, third - second - 1u);
            if (scaleText.empty() || scaleText.find_first_not_of("0123456789.eE+-") != std::string::npos)
                throw std::runtime_error("Invalid domain instance scale");
            const double maxInstanceScale = std::stod(scaleText);
            MeshSdfAssetBrixelSizeV1(maxInstanceScale); // rejects zero, negative and non-finite scales
            std::string coverage = path.substr(third + 1u, fourth - third - 1u);
            if (coverage == "-") {
                coverage.clear();
            } else {
                if (coverage.empty() || !NativePath(coverage).is_absolute())
                    throw std::runtime_error("Domain MASK coverage must be '-' or an absolute path");
                if (!coverageImages.count(coverage)) coverageImages.emplace(coverage, ReadCoverageImageV5(coverage));
            }
            path = path.substr(fourth + 1u);
            if (!NativePath(path).is_absolute()) throw std::runtime_error("Domain extent path must be absolute");
            const auto sourceBytes = FileSize(path);
            if (offset > sourceBytes || bytes > sourceBytes - offset) throw std::runtime_error("Domain extent exceeds source");
            if (bytes > selection.cookedDomainCapacityBytes - domainBytes)
                throw std::runtime_error("Prototype cooked input exceeds domain capacity");
            domainBytes += bytes;
            SceneInstanceV4 instance;
            instance.sourceMesh = 0u;
            instance.sourcePrimitive = std::uint32_t(domainPaths.size());
            instance.worldTransform = {1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1};
            imported.instances.push_back(instance);
            domainPaths.push_back({path, offset, bytes, maxInstanceScale, coverage});
        }
        if (!list.eof()) throw std::runtime_error("Cannot read prototype domain list");
    } else if (selection.canonicalInput) {
        imported.assets.push_back(ReadCanonicalPrototype(inputPath));
        SceneInstanceV4 instance;
        instance.worldTransform = {1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1};
        imported.instances.push_back(instance);
        selection.prototypeOnly = true;
    } else if (selection.prototypeOnly) {
        imported = ImportGltfCanonical(inputPath, selection);
    } else {
        imported = ImportGltfPlacements(inputPath);
        imported.instances.erase(std::remove_if(imported.instances.begin(), imported.instances.end(), [&](const auto& instance) {
            return (selection.mesh != kInvalidId && instance.sourceMesh != selection.mesh) ||
                (selection.primitive != kInvalidId && instance.sourcePrimitive != selection.primitive);
        }), imported.instances.end());
    }
    if (imported.instances.empty()) throw std::runtime_error("Selected source has no primitive placements");
    // The direct glTF path writes one pack per asset as it goes, so it uses the largest instance
    // scale of the whole selection for every asset: never coarser than 0.1 m for any instance.
    double sceneMaxInstanceScale = 0.0;
    for (const auto& instance : imported.instances) sceneMaxInstanceScale = std::max(sceneMaxInstanceScale, MaxLinearScaleV1(instance.worldTransform));
    WriteSceneResultV4 result;
    result.evidence.sourceBytes = FileSize(inputPath);
    std::map<std::pair<std::uint32_t, std::uint32_t>, std::uint32_t> tasks;
    for (const auto& instance : imported.instances) tasks.emplace(std::make_pair(instance.sourceMesh, instance.sourcePrimitive), kInvalidId);
    std::unordered_map<std::string, std::uint32_t> assetsByContent;
    std::vector<CookedAssetV4> cooked;
    std::vector<CookedAssetV4> prototypeDomains;
    std::vector<std::uint32_t> prototypeIndices;
    std::vector<double> prototypeScales;
    std::vector<std::string> prototypeCoverages;
    std::vector<double> pageFills;
    std::uint64_t bootstrapPayloadBytes = 0u;
    for (auto& [task, assetIndex] : tasks) {
        ImportedSceneV4 primitive;
        CookedAssetV4 asset;
        std::string identity;
        if (selection.domainList) {
            const auto& domain = domainPaths.at(task.second);
            asset = ReadCookedGeometryDomain(domain.path, selection.cookedDomainCapacityBytes, domain.offset, domain.bytes);
            if (asset.recipeHash != Sha256(CanonicalRecipeJson(recipe))) throw std::runtime_error("Cooked domain recipe mismatch");
            identity = Hex(asset.assetId);
        } else {
            if (selection.prototypeOnly) {
                primitive.assets = std::move(imported.assets);
            } else {
                GltfImportSelection selected = selection;
                selected.mesh = task.first; selected.primitive = task.second;
                selected.prototypeOnly = true;
                primitive = ImportGltfCanonical(inputPath, selected);
            }
            if (primitive.assets.size() != 1u) throw std::runtime_error("Primitive task has more than one canonical asset");
            const auto& canonical = primitive.assets[0];
            identity = Hex(canonical.sourceHash);
            const auto found = assetsByContent.find(identity);
            if (found != assetsByContent.end()) { assetIndex = found->second; continue; }
            CookEvidenceV4 evidence;
            asset = CookGeometryAssetV4(canonical, recipe, evidence);
            AddEvidence(result.evidence, evidence);
            for (const auto& domain : canonical.domains)
                result.evidence.uniqueGeometryBytes += domain.vertices.size() * sizeof(CanonicalVertex) + domain.indices.size() * sizeof(std::uint32_t);
        }
        const auto existing = assetsByContent.find(identity);
        if (existing != assetsByContent.end()) {
            assetIndex = existing->second;
            // A shared prototype serves every placement of every domain that dedups to it.
            if (selection.domainList) {
                const auto slot = std::find(prototypeIndices.begin(), prototypeIndices.end(), assetIndex);
                if (slot == prototypeIndices.end()) throw std::runtime_error("Deduplicated domain has no prototype slot");
                auto& scale = prototypeScales[std::size_t(slot - prototypeIndices.begin())];
                scale = std::max(scale, domainPaths.at(task.second).maxInstanceScale);
                // Asset identity excludes the material (bindings are external), so two domains with the same
                // geometry may carry different alpha. No single coverage is right for both: leave MASK excluded.
                auto& coverage = prototypeCoverages[std::size_t(slot - prototypeIndices.begin())];
                if (coverage != "\n" && coverage != domainPaths.at(task.second).coverage) {
                    coverage = "\n"; // conflict marker, never a path
                    ++result.evidence.sdfMaskCoverageConflicts;
                }
            }
            continue;
        }
        assetIndex = std::uint32_t(cooked.size());
        assetsByContent.emplace(identity, assetIndex);
        for (const auto& group : asset.groups) if (group.flags & kGroupBootstrap) bootstrapPayloadBytes += group.bytes.size();
        if (bootstrapPayloadBytes > recipe.bootstrapGeometryBudgetBytes) throw std::runtime_error("scene bootstrap geometry budget exceeded");
        // A task owns one canonical/LOD/encoded candidate at a time. Shard
        // affinity is a release-planner concern; the target is not a RAM limit.
        (void)targetShardBytes;
        std::vector<CookedAssetV4> packAssets;
        packAssets.push_back(std::move(asset));
        CookedAssetV4 metadata;
        metadata.assetId = packAssets[0].assetId;
        primitive.assets.clear();
        cooked.push_back(std::move(metadata));
        if (selection.domainList) {
            prototypeDomains.push_back(std::move(packAssets[0]));
            prototypeIndices.push_back(assetIndex);
            prototypeScales.push_back(domainPaths.at(task.second).maxInstanceScale);
            prototypeCoverages.push_back(domainPaths.at(task.second).coverage);
        } else {
            result.packs.push_back(WritePack(outputDirectory, std::move(packAssets), {assetIndex}, {sceneMaxInstanceScale}, recipe,
                std::max(1u, workerCount), result.evidence, pageFills, {nullptr}, sdfThreads));
        }
    }
    if (selection.domainList) {
        std::vector<const CoverageImageV5*> coverages;
        for (const auto& coverage : prototypeCoverages) {
            const auto found = coverageImages.find(coverage);
            coverages.push_back(found == coverageImages.end() ? nullptr : &found->second);
        }
        result.packs.push_back(WritePack(outputDirectory, std::move(prototypeDomains), prototypeIndices, prototypeScales, recipe,
            std::max(1u, workerCount), result.evidence, pageFills, coverages, sdfThreads));
    }
    for (auto& instance : imported.instances) instance.assetIndex = tasks.at({instance.sourceMesh, instance.sourcePrimitive});
    result.scenePath = JoinPath(outputDirectory, selection.domainList ? "prototype.json" : "scene.oescene");
    WriteSceneManifest(result.scenePath, imported, cooked, result.packs, selection.domainList);
    // Provenance is compiler metadata, separate from the strict Runtime root.
    if (!selection.domainList) {
        std::ofstream sourceMap(NativePath(JoinPath(outputDirectory, "source-map.json")), std::ios::binary | std::ios::trunc);
        sourceMap << "{\"instances\":[";
        for (std::size_t i = 0; i < imported.instances.size(); ++i) {
            const auto& instance = imported.instances[i];
            sourceMap << (i ? "," : "") << "{\"node\":" << instance.sourceNode << ",\"mesh\":" << instance.sourceMesh
                << ",\"primitive\":" << instance.sourcePrimitive << ",\"instance\":" << instance.sourceInstance
                << ",\"material\":" << instance.material << "}";
        }
        sourceMap << "]}\n";
        if (!sourceMap) throw std::runtime_error("Cannot write source provenance");
    }
    result.evidence.vertexDuplicationRatio = result.evidence.uniqueReferencedVertexBytes == 0u ? 0.0 :
        double(result.evidence.serializedVertexBytes) / double(result.evidence.uniqueReferencedVertexBytes);
    std::sort(pageFills.begin(), pageFills.end());
    if (!pageFills.empty()) {
        result.evidence.meanPageFill = std::accumulate(pageFills.begin(), pageFills.end(), 0.0) / pageFills.size();
        result.evidence.p50PageFill = pageFills[std::size_t((pageFills.size() - 1u) * 0.50)];
        result.evidence.p95PageFill = pageFills[std::size_t((pageFills.size() - 1u) * 0.95)];
    }
    result.evidence.peakWorkingBytes = std::max(result.evidence.peakWorkingBytes, PeakWorkingSetBytes());
    result.evidence.cookWallMilliseconds =
        std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
    return result;
}

// M2-1b: the plain (non-vegetation) glTF cook written as OEGPACK 7 / ABI V5 (no vegetation section,
// no mesh SDF). One pack per unique asset, like the V4 direct path. Quantization step per asset from
// the §3.5 tolerance 0.125 mm divided by the largest placement scale of the selection (same rule as
// vegetation parts) unless positionStepLog2 is explicit. Canonical input (M2-1c-i) cooks one prototype
// with an identity placement; domain lists stay V4-only until 1d.
// P1-2: domain list written as one OEGPACK 7 pack. Each line names the exact V4 domain (mesh SDF
// source, the same bytes the OEGPACK 6 path reads) and the ABI V5 domain cooked from the same
// canonical input in the same `--domain-output` run. Columns (tab separated):
//   v4 offset, v4 bytes, max instance scale, MASK coverage ('-' = none), v5 offset, v5 bytes, v5 path, v4 path.
// Deduplication follows OEGPACK 6 exactly (V4 asset identity; scale = max; coverage conflict excludes
// MASK), so the SDF section is byte-identical to the V6 pack of the same list. When duplicates carry
// different V5 steps (different meshes, different placement scales) the finest step is kept.
static WriteSceneResultV4 CookDomainListV7(
    const std::string& inputPath, const std::string& outputDirectory,
    const GeometryCookRecipeV4& recipe, std::uint32_t workerCount, const GltfImportSelection& selection,
    std::uint32_t sdfThreads) {
    const auto started = std::chrono::steady_clock::now();
    CreateDirectories(outputDirectory);
    struct Line { std::string v4Path, v5Path, coverage; std::uint64_t v4Offset, v4Bytes, v5Offset, v5Bytes; double scale; };
    std::vector<Line> lines;
    std::map<std::string, CoverageImageV5> coverageImages;
    {
        std::ifstream list(NativePath(inputPath));
        std::string text;
        std::uint64_t domainBytes = 0u;
        const auto parse = [](const std::string& value) {
            if (value.empty() || value.find_first_not_of("0123456789") != std::string::npos)
                throw std::runtime_error("Invalid domain extent number");
            return std::uint64_t(std::stoull(value));
        };
        while (std::getline(list, text)) {
            if (text.empty() || lines.size() >= 64u) throw std::runtime_error("Prototype domain list exceeds capacity");
            std::vector<std::string> cells;
            std::size_t at = 0u;
            for (int column = 0; column < 7; ++column) {
                const auto tab = text.find('\t', at);
                if (tab == std::string::npos)
                    throw std::runtime_error("OEGPACK 7 domain requires v4 offset, v4 length, max instance scale, MASK coverage, v5 offset, v5 length, v5 path and v4 path");
                cells.push_back(text.substr(at, tab - at));
                at = tab + 1u;
            }
            cells.push_back(text.substr(at));
            Line line;
            line.v4Offset = parse(cells[0]); line.v4Bytes = parse(cells[1]);
            if (cells[2].empty() || cells[2].find_first_not_of("0123456789.eE+-") != std::string::npos)
                throw std::runtime_error("Invalid domain instance scale");
            line.scale = std::stod(cells[2]);
            MeshSdfAssetBrixelSizeV1(line.scale); // rejects zero, negative and non-finite scales
            line.coverage = cells[3];
            if (line.coverage == "-") line.coverage.clear();
            else {
                if (line.coverage.empty() || !NativePath(line.coverage).is_absolute())
                    throw std::runtime_error("Domain MASK coverage must be '-' or an absolute path");
                if (!coverageImages.count(line.coverage)) coverageImages.emplace(line.coverage, ReadCoverageImageV5(line.coverage));
            }
            line.v5Offset = parse(cells[4]); line.v5Bytes = parse(cells[5]);
            line.v5Path = cells[6]; line.v4Path = cells[7];
            for (const auto* path : {&line.v4Path, &line.v5Path})
                if (path->empty() || !NativePath(*path).is_absolute()) throw std::runtime_error("Domain extent path must be absolute");
            const auto v4Size = FileSize(line.v4Path), v5Size = FileSize(line.v5Path);
            if (line.v4Offset > v4Size || line.v4Bytes > v4Size - line.v4Offset ||
                line.v5Offset > v5Size || line.v5Bytes > v5Size - line.v5Offset) throw std::runtime_error("Domain extent exceeds source");
            for (const auto bytes : {line.v4Bytes, line.v5Bytes}) {
                if (bytes > selection.cookedDomainCapacityBytes - domainBytes)
                    throw std::runtime_error("Prototype cooked input exceeds domain capacity");
                domainBytes += bytes;
            }
            lines.push_back(std::move(line));
        }
        if (!list.eof()) throw std::runtime_error("Cannot read prototype domain list");
    }
    if (lines.empty()) throw std::runtime_error("Selected source has no primitive placements");
    const Hash256 v4RecipeHash = Sha256(CanonicalRecipeJson(recipe));
    GeometryCookRecipeV4 productRecipe = recipe;
    productRecipe.positionQuantization = kPositionQuantizedV5;
    productRecipe.positionStepLog2 = 0;
    const Hash256 productRecipeHash = Sha256(CanonicalRecipeJson(productRecipe));
    WriteSceneResultV4 result;
    result.evidence.sourceBytes = FileSize(inputPath);
    ImportedSceneV4 imported;
    std::unordered_map<std::string, std::uint32_t> assetsByContent;
    std::vector<CookedAssetV4> cooked;       // assetId only (V5 asset of the pack), for the manifest
    std::vector<CookedAssetV4> sdfLeaves;    // exact V4 leaves, one per pack asset
    std::vector<CookedAssetV5> packAssets;
    std::vector<std::uint32_t> prototypeIndices;
    std::vector<double> prototypeScales;
    std::vector<std::string> prototypeCoverages;
    for (std::uint32_t index = 0u; index < lines.size(); ++index) {
        const auto& line = lines[index];
        CookedAssetV4 leaves = ReadCookedGeometryDomain(line.v4Path, selection.cookedDomainCapacityBytes, line.v4Offset, line.v4Bytes);
        if (leaves.recipeHash != v4RecipeHash) throw std::runtime_error("Cooked domain recipe mismatch");
        CookedAssetV5 asset = ReadCookedGeometryDomainV5(line.v5Path, selection.cookedDomainCapacityBytes, line.v5Offset, line.v5Bytes);
        GeometryCookRecipeV4 v5 = recipe;
        v5.positionQuantization = kPositionQuantizedV5;
        v5.positionStepLog2 = asset.positionStepLog2;
        if (asset.recipeHash != Sha256(CanonicalRecipeJson(v5))) throw std::runtime_error("V5 cooked domain recipe mismatch");
        if (asset.sourceTriangleCount != leaves.sourceTriangleCount)
            throw std::runtime_error("V4 and V5 cooked domains do not describe the same source");
        SceneInstanceV4 instance;
        instance.sourceMesh = 0u;
        instance.sourcePrimitive = index;
        instance.worldTransform = {1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1};
        const std::string identity = Hex(leaves.assetId);
        const auto existing = assetsByContent.find(identity);
        if (existing != assetsByContent.end()) {
            const auto slot = std::size_t(existing->second);
            instance.assetIndex = existing->second;
            prototypeScales[slot] = std::max(prototypeScales[slot], line.scale);
            auto& coverage = prototypeCoverages[slot];
            if (coverage != "\n" && coverage != line.coverage) {
                coverage = "\n"; // conflict marker, never a path
                ++result.evidence.sdfMaskCoverageConflicts;
            }
            if (asset.positionStepLog2 < packAssets[slot].positionStepLog2) {
                cooked[slot].assetId = asset.assetId;
                packAssets[slot] = std::move(asset);
            }
            imported.instances.push_back(instance);
            continue;
        }
        const auto assetIndex = std::uint32_t(cooked.size());
        assetsByContent.emplace(identity, assetIndex);
        instance.assetIndex = assetIndex;
        imported.instances.push_back(instance);
        CookedAssetV4 metadata;
        metadata.assetId = asset.assetId;
        cooked.push_back(std::move(metadata));
        sdfLeaves.push_back(std::move(leaves));
        packAssets.push_back(std::move(asset));
        prototypeIndices.push_back(assetIndex);
        prototypeScales.push_back(line.scale);
        prototypeCoverages.push_back(line.coverage);
    }
    std::vector<const CoverageImageV5*> coverages;
    for (const auto& coverage : prototypeCoverages) {
        const auto found = coverageImages.find(coverage);
        coverages.push_back(found == coverageImages.end() ? nullptr : &found->second);
    }
    const MeshSdfSectionV1 meshSdf = BuildMeshSdfSection(sdfLeaves, prototypeScales, coverages,
        sdfThreads != 0u ? sdfThreads : std::max(1u, workerCount), result.evidence);
    sdfLeaves.clear();
    const auto written = WritePackV7(outputDirectory, std::move(packAssets), prototypeIndices, productRecipeHash, {},
        std::max(1u, workerCount), {}, &meshSdf);
    result.evidence.bootstrapPageCount += written.bootstrapPageCount;
    result.packs.push_back({written.path, written.packId, prototypeIndices});
    result.scenePath = JoinPath(outputDirectory, "prototype.json");
    WriteSceneManifest(result.scenePath, imported, cooked, result.packs, true);
    result.evidence.peakWorkingBytes = std::max(result.evidence.peakWorkingBytes, PeakWorkingSetBytes());
    result.evidence.cookWallMilliseconds =
        std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
    return result;
}

WriteSceneResultV4 CookAndWriteSceneV7(
    const std::string& inputPath, const std::string& outputDirectory,
    const GeometryCookRecipeV4& recipe, std::uint32_t workerCount, GltfImportSelection selection,
    std::int32_t positionStepLog2, std::uint32_t sdfThreads) {
    RequireLittleEndian(); ValidateRecipe(recipe);
    if (selection.domainList) {
        if (positionStepLog2 != kAutoPositionStepV7)
            throw std::runtime_error("--position-step-log2 does not apply to domain lists (the step is part of each V5 domain)");
        return CookDomainListV7(inputPath, outputDirectory, recipe, workerCount, selection, sdfThreads);
    }
    if (positionStepLog2 != kAutoPositionStepV7 && (positionStepLog2 < -40 || positionStepLog2 > 0))
        throw std::runtime_error("--position-step-log2 must be in [-40, 0]");
    const auto started = std::chrono::steady_clock::now();
    CreateDirectories(outputDirectory);
    std::cerr << "phase=import\n";
    ImportedSceneV4 imported;
    if (selection.canonicalInput) {
        imported.assets.push_back(ReadCanonicalPrototype(inputPath));
        SceneInstanceV4 instance;
        instance.worldTransform = {1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1};
        imported.instances.push_back(instance);
        selection.prototypeOnly = true;
    } else if (selection.prototypeOnly) {
        imported = ImportGltfCanonical(inputPath, selection);
    } else {
        imported = ImportGltfPlacements(inputPath);
        imported.instances.erase(std::remove_if(imported.instances.begin(), imported.instances.end(), [&](const auto& instance) {
            return (selection.mesh != kInvalidId && instance.sourceMesh != selection.mesh) ||
                (selection.primitive != kInvalidId && instance.sourcePrimitive != selection.primitive);
        }), imported.instances.end());
    }
    if (imported.instances.empty()) throw std::runtime_error("Selected source has no primitive placements");
    double sceneMaxInstanceScale = 0.0;
    for (const auto& instance : imported.instances) sceneMaxInstanceScale = std::max(sceneMaxInstanceScale, MaxLinearScaleV1(instance.worldTransform));
    GeometryCookRecipeV4 productRecipe = recipe;
    productRecipe.positionQuantization = kPositionQuantizedV5;
    productRecipe.positionStepLog2 = 0;
    const Hash256 productRecipeHash = Sha256(CanonicalRecipeJson(productRecipe));
    WriteSceneResultV4 result;
    result.evidence.sourceBytes = FileSize(inputPath);
    std::map<std::pair<std::uint32_t, std::uint32_t>, std::uint32_t> tasks;
    for (const auto& instance : imported.instances) tasks.emplace(std::make_pair(instance.sourceMesh, instance.sourcePrimitive), kInvalidId);
    std::unordered_map<std::string, std::uint32_t> assetsByContent;
    std::vector<CookedAssetV4> cooked;  // assetId only, for the scene manifest
    for (auto& [task, assetIndex] : tasks) {
        ImportedSceneV4 primitive;
        if (selection.prototypeOnly) {
            primitive.assets = std::move(imported.assets);
        } else {
            GltfImportSelection selected = selection;
            selected.mesh = task.first; selected.primitive = task.second;
            selected.prototypeOnly = true;
            primitive = ImportGltfCanonical(inputPath, selected);
        }
        if (primitive.assets.size() != 1u) throw std::runtime_error("Primitive task has more than one canonical asset");
        const auto& canonical = primitive.assets[0];
        const std::string identity = Hex(canonical.sourceHash);
        const auto found = assetsByContent.find(identity);
        if (found != assetsByContent.end()) { assetIndex = found->second; continue; }
        GeometryCookRecipeV4 v5 = recipe;
        v5.positionQuantization = kPositionQuantizedV5;
        double extent = 0.0;
        for (int k = 0; k < 3; ++k) extent = std::max({extent, std::abs(double(canonical.boundsMin[k])), std::abs(double(canonical.boundsMax[k]))});
        v5.positionStepLog2 = positionStepLog2 != kAutoPositionStepV7 ? positionStepLog2
            : ChoosePositionStepLog2V5(1.25e-4 / std::max(sceneMaxInstanceScale, 1e-6), extent * 1.01 + 1e-3);
        CookEvidenceV4 evidence;
        GeometryCookExecutionV4 execution;
        execution.threads = std::max(1u, workerCount);
        auto asset = CookGeometryAssetV5(canonical, v5, evidence, execution);
        AddEvidence(result.evidence, evidence);
        // Decision (28) option 1: the mesh SDF comes from the unquantized exact leaf cut, the same
        // CookedAssetV4 the OEGPACK 6 path feeds BuildMeshSdfSection, so V6 and V7 SDF bytes agree.
        CookEvidenceV4 sdfCookEvidence;
        const CookedAssetV4 sdfLeaves = CookGeometryAssetV4(canonical, recipe, sdfCookEvidence, execution);
        const MeshSdfSectionV1 meshSdf = BuildMeshSdfSection({sdfLeaves}, {sceneMaxInstanceScale}, {nullptr},
            std::max(1u, workerCount), result.evidence);
        for (const auto& domain : canonical.domains)
            result.evidence.uniqueGeometryBytes += domain.vertices.size() * sizeof(CanonicalVertex) + domain.indices.size() * sizeof(std::uint32_t);
        assetIndex = std::uint32_t(cooked.size());
        assetsByContent.emplace(identity, assetIndex);
        CookedAssetV4 metadata;
        metadata.assetId = asset.assetId;
        cooked.push_back(std::move(metadata));
        std::vector<CookedAssetV5> packAssets;
        packAssets.push_back(std::move(asset));
        const auto written = WritePackV7(outputDirectory, std::move(packAssets), {assetIndex}, productRecipeHash, {}, std::max(1u, workerCount), {}, &meshSdf);
        result.evidence.bootstrapPageCount += written.bootstrapPageCount;
        result.packs.push_back({written.path, written.packId, {assetIndex}});
    }
    for (auto& instance : imported.instances) instance.assetIndex = tasks.at({instance.sourceMesh, instance.sourcePrimitive});
    result.scenePath = JoinPath(outputDirectory, "scene.oescene");
    WriteSceneManifest(result.scenePath, imported, cooked, result.packs, false);
    std::ofstream sourceMap(NativePath(JoinPath(outputDirectory, "source-map.json")), std::ios::binary | std::ios::trunc);
    sourceMap << "{\"instances\":[";
    for (std::size_t i = 0; i < imported.instances.size(); ++i) {
        const auto& instance = imported.instances[i];
        sourceMap << (i ? "," : "") << "{\"node\":" << instance.sourceNode << ",\"mesh\":" << instance.sourceMesh
            << ",\"primitive\":" << instance.sourcePrimitive << ",\"instance\":" << instance.sourceInstance
            << ",\"material\":" << instance.material << "}";
    }
    sourceMap << "]}\n";
    if (!sourceMap) throw std::runtime_error("Cannot write source provenance");
    result.evidence.peakWorkingBytes = std::max(result.evidence.peakWorkingBytes, PeakWorkingSetBytes());
    result.evidence.cookWallMilliseconds =
        std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();
    return result;
}

void ValidateOegPackV4File(const std::string& path, bool verifyPages) {
    RequireLittleEndian();
    const auto fileBytes = FileSize(path);
    std::ifstream input(NativePath(path), std::ios::binary);
    std::vector<std::uint8_t> bytes(sizeof(OegPackHeaderV4));
    input.read(reinterpret_cast<char*>(bytes.data()), bytes.size());
    if (!input || fileBytes < sizeof(OegPackHeaderV4)) throw std::runtime_error("pack is shorter than V3 header");
    OegPackHeaderV4 header{}; DecodeRecordV4(bytes.data(), &header);
    if (!std::equal(kOegPackMagicV4.begin(), kOegPackMagicV4.end(), header.magic)) throw std::runtime_error("invalid OEGPACK magic");
    if (header.formatMajor != kOegPackFormatMajorV4 || header.formatMinor != 0u) throw std::runtime_error("OEGPACK geometry requires V6.0; recook source");
    if (header.endianMarker != kOegPackEndianMarker || header.headerBytes != kOegPackHeaderBytesV4)
        throw std::runtime_error("invalid endian/header contract");
    if ((header.sdfSectionBytes == 0u) != (header.sdfSectionOffset == 0u) || header.sdfSectionBytes >= kInvalidId)
        throw std::runtime_error("mesh SDF section range is noncanonical");
    if (header.pageShift != 18u || header.pageBytes != kGeometryPageBytesV4) throw std::runtime_error("invalid V3 page size contract");
    if (header.flags != 0u || header.defaultCodec != kPageCodecZstdFrame || header.reserved0 != 0u) throw std::runtime_error("header flags/default codec/reserved bytes are invalid");
    if (header.fileBytes != fileBytes || header.pageBlobOffset > fileBytes || header.pageBlobOffset > 512ull * 1024u * 1024u) throw std::runtime_error("pack file size is inconsistent");
    bytes.resize(std::size_t(header.pageBlobOffset));
    input.seekg(0);
    input.read(reinterpret_cast<char*>(bytes.data()), bytes.size());
    if (!input) throw std::runtime_error("Short resident metadata read");
    if (header.pageBlobOffset % 256u != 0u) throw std::runtime_error("page blob is not 256-byte aligned");
    std::uint64_t previousTableEnd = sizeof(OegPackHeaderV4);
    const auto validateTable = [&](std::uint64_t start, std::uint32_t count, std::uint64_t stride, std::uint64_t alignment, const char* name) {
        const std::uint64_t size = std::uint64_t(count) * stride;
        if (start % alignment != 0u || start < previousTableEnd || start > header.pageBlobOffset || size > header.pageBlobOffset - start) {
            throw std::runtime_error(std::string(name) + " table range/alignment is invalid");
        }
        previousTableEnd = start + size;
    };
    validateTable(header.assetDirectoryOffset, header.assetCount, sizeof(GeometryAssetRecordV4), 16u, "asset");
    validateTable(header.rootNodeIndexOffset, header.rootNodeIndexCount, sizeof(std::uint32_t), 16u, "root node");
    validateTable(header.hierarchyOffset, header.hierarchyNodeCount, sizeof(GeometryHierarchyNodeV4), 16u, "hierarchy");
    validateTable(header.groupDirectoryOffset, header.groupCount, sizeof(GeometryGroupDirectoryV4), 16u, "group");
    validateTable(header.pageDirectoryOffset, header.pageCount, 32u, 16u, "page");
    validateTable(header.bootstrapPageOffset, header.bootstrapPageCount, sizeof(std::uint32_t), 16u, "bootstrap");
    validateTable(header.vertexFormatOffset, header.vertexFormatCount, sizeof(VertexFormatRecordV4), 16u, "vertex format");
    if (header.querySectionBytes < 128u || header.querySectionBytes >= kInvalidId)
        throw std::runtime_error("query section size is invalid");
    validateTable(header.querySectionOffset, std::uint32_t(header.querySectionBytes), 1u, 16u, "query section");
    if (header.controlSectionBytes < 64u || header.controlSectionBytes > 64u*1024u*1024u)
        throw std::runtime_error("Invalid G5 control section extent");
    validateTable(header.controlSectionOffset, std::uint32_t(header.controlSectionBytes), 1u, 16u, "control section");
    const auto blockOffset=AlignUp64(header.controlSectionOffset+header.controlSectionBytes,16u);
    validateTable(blockOffset,header.pageCount*2u,64u,16u,"asset blocks");
    if (header.sdfSectionBytes != 0u) {
        if (header.sdfSectionOffset != AlignUp64(previousTableEnd,16u)) throw std::runtime_error("mesh SDF section does not follow the block directory");
        validateTable(header.sdfSectionOffset, std::uint32_t(header.sdfSectionBytes), 1u, 16u, "mesh SDF section");
    }
    if (AlignUp64(previousTableEnd,256u)!=header.pageBlobOffset) throw std::runtime_error("Noncanonical block directory extent");
    std::vector<std::uint8_t> metadata(bytes.begin(), bytes.begin() + header.pageBlobOffset);
    const Hash256 expectedPackHash = [&]() { Hash256 h{}; std::copy(header.packContentHash, header.packContentHash + 32u, h.begin()); return h; }();
    std::fill(metadata.begin() + 176u, metadata.begin() + 208u, 0u);
    if (Sha256(metadata) != expectedPackHash) throw std::runtime_error("pack content hash mismatch");

    const auto assets = ReadRecords<GeometryAssetRecordV4>(bytes, header.assetDirectoryOffset, header.assetCount);
    const auto roots = ReadRecords<std::uint32_t>(bytes, header.rootNodeIndexOffset, header.rootNodeIndexCount);
    const auto hierarchy = ReadRecords<GeometryHierarchyNodeV4>(bytes, header.hierarchyOffset, header.hierarchyNodeCount);
    const auto groups = ReadRecords<GeometryGroupDirectoryV4>(bytes, header.groupDirectoryOffset, header.groupCount);
    std::vector<GeometryPageDirectoryV4> pages(header.pageCount);
    for(std::uint32_t p=0u;p<header.pageCount;++p) {
        const auto* record=bytes.data()+header.pageDirectoryOffset+std::size_t(p)*32u;
        auto& page=pages[p];std::copy(record,record+16u,page.decodedContentHash128);
        page.firstGroup=Word(record,16u);page.groupCount=Word(record,20u);page.decodedBytes=Word(record,24u);page.flags=Word(record,28u);
    }
    const auto productId=ProductIdentity(bytes,header);
    if(!std::equal(productId.begin(),productId.end(),header.productId)) throw std::runtime_error("Geometry Product identity mismatch");
    const auto formats = ReadRecords<VertexFormatRecordV4>(bytes, header.vertexFormatOffset, header.vertexFormatCount);
    const auto bootstrap = ReadRecords<std::uint32_t>(bytes, header.bootstrapPageOffset, header.bootstrapPageCount);
    if (assets.empty() || roots.empty() || hierarchy.empty() || groups.empty() || pages.empty() || formats.empty() || bootstrap.empty()) throw std::runtime_error("required resident metadata table is empty");
    for (const GeometryAssetRecordV4& asset : assets) {
        if (asset.rootNodeBegin + asset.rootNodeCount > roots.size() || asset.hierarchyBegin + asset.hierarchyCount > hierarchy.size() || asset.groupBegin + asset.groupCount > groups.size() || asset.bootstrapPageBegin + asset.bootstrapPageCount > bootstrap.size()) throw std::runtime_error("asset metadata range is invalid");
        if (asset.rootNodeCount == 0u || asset.bootstrapPageCount == 0u) throw std::runtime_error("asset has no root/bootstrap cut");
        if (asset.flags != 0u || asset.reserved[0] != 0u || asset.reserved[1] != 0u) throw std::runtime_error("asset flags/reserved fields are invalid");
    }
    for (const VertexFormatRecordV4& format : formats) {
        if (!IsGeometryVertexFormatV4(format)) throw std::runtime_error("noncanonical SoA vertex format");
    }
    for (std::uint32_t root : roots) if (root >= hierarchy.size()) throw std::runtime_error("root node index is invalid");
    for (const GeometryHierarchyNodeV4& node : hierarchy) {
        for (float value : node.boundsSphere) if (!std::isfinite(value)) throw std::runtime_error("hierarchy sphere is non-finite");
        for (float value : node.bboxMin) if (!std::isfinite(value)) throw std::runtime_error("hierarchy bboxMin is non-finite");
        for (float value : node.bboxMax) if (!std::isfinite(value)) throw std::runtime_error("hierarchy bboxMax is non-finite");
        if (!std::isfinite(node.maxParentError)) throw std::runtime_error("hierarchy error is non-finite");
        if (IsGroupLeafV4(node.packedNodeData)) {
            const std::uint32_t start = (node.packedNodeData >> 1u) & 0x00ffffffu;
            if (start >= groups.size()) throw std::runtime_error("hierarchy leaf group is invalid");
        } else {
            const std::uint32_t start = (node.packedNodeData >> 1u) & 0x07ffffffu;
            const std::uint32_t count = (node.packedNodeData >> 28u) & 0x0fu;
            if (count == 0u || count > 8u || start + count > hierarchy.size()) throw std::runtime_error("hierarchy child range is invalid");
        }
    }
    for (const GeometryAssetRecordV4& asset : assets) {
        const std::uint32_t nodeEnd = asset.hierarchyBegin + asset.hierarchyCount;
        const std::uint32_t groupEnd = asset.groupBegin + asset.groupCount;
        std::vector<std::uint8_t> reachedNodes(asset.hierarchyCount, 0u);
        std::vector<std::uint8_t> reachedGroups(asset.groupCount, 0u);
        std::vector<std::uint32_t> stack;
        for (std::uint32_t i = 0u; i < asset.rootNodeCount; ++i) {
            const std::uint32_t root = roots[asset.rootNodeBegin + i];
            if (root < asset.hierarchyBegin || root >= nodeEnd) throw std::runtime_error("asset root escapes its hierarchy range");
            stack.push_back(root);
        }
        while (!stack.empty()) {
            const std::uint32_t nodeId = stack.back(); stack.pop_back();
            std::uint8_t& reached = reachedNodes[nodeId - asset.hierarchyBegin];
            if (reached) continue;
            reached = 1u;
            const GeometryHierarchyNodeV4& node = hierarchy[nodeId];
            if (IsGroupLeafV4(node.packedNodeData)) {
                const std::uint32_t group = (node.packedNodeData >> 1u) & 0x00ffffffu;
                if (group < asset.groupBegin || group >= groupEnd) throw std::runtime_error("asset hierarchy leaf escapes its group range");
                reachedGroups[group - asset.groupBegin] = 1u;
            } else {
                const std::uint32_t start = (node.packedNodeData >> 1u) & 0x07ffffffu;
                const std::uint32_t count = (node.packedNodeData >> 28u) & 0x0fu;
                if (start < asset.hierarchyBegin || start + count > nodeEnd) throw std::runtime_error("asset hierarchy child escapes its hierarchy range");
                for (std::uint32_t child = start; child < start + count; ++child) stack.push_back(child);
            }
        }
        if (std::find(reachedNodes.begin(), reachedNodes.end(), 0u) != reachedNodes.end()) throw std::runtime_error("asset contains a hierarchy node unreachable from its roots");
        if (std::find(reachedGroups.begin(), reachedGroups.end(), 0u) != reachedGroups.end()) throw std::runtime_error("asset contains a group unreachable from its roots");
    }
    const auto query=ValidateQueryIndex(bytes.data()+header.querySectionOffset,std::size_t(header.querySectionBytes),header,assets,groups,hierarchy);
    const MeshSdfSectionViewV1 sdf = header.sdfSectionBytes == 0u ? MeshSdfSectionViewV1{} :
        ValidateMeshSdfSectionV1(bytes.data() + header.sdfSectionOffset, header.sdfSectionBytes, header.assetCount);
    std::vector<std::vector<std::uint8_t>> leafSeen(assets.size());
    std::vector<std::uint32_t> leafCount(assets.size(),0u);
    if(verifyPages)for(std::size_t a=0u;a<assets.size();++a)leafSeen[a].resize((std::uint64_t(assets[a].sourceTriangleCount)+7u)/8u,0u);
    std::uint64_t previousEnd = header.pageBlobOffset;
    std::set<std::uint32_t> bootstrapSet(bootstrap.begin(), bootstrap.end());
    for (std::uint32_t id : bootstrap) if (id >= pages.size()) throw std::runtime_error("bootstrap page id is invalid");
    std::vector<GroupHeaderV4> decodedGroups(groups.size());
    std::vector<std::uint8_t> decodedGroupPresent(groups.size(), 0u);
    struct RefineEdge { std::uint32_t coarseGroup; std::uint32_t fineGroup; };
    std::vector<RefineEdge> refineEdges;
    for (std::uint32_t pageId = 0u; pageId < pages.size(); ++pageId) {
        const GeometryPageDirectoryV4& page = pages[pageId];
        if ((page.flags & ~kGroupBootstrap)!=0u || page.decodedBytes==0u || page.decodedBytes>262144u ||
            page.firstGroup>=groups.size() || page.groupCount==0u) throw std::runtime_error("Invalid geometry page record");
        const auto* geometryBlock=bytes.data()+blockOffset+std::size_t(pageId)*128u;
        auto decoded=DecodeBlock(input,fileBytes,geometryBlock,0u,pageId,previousEnd,verifyPages);
        auto queryPage=DecodeBlock(input,fileBytes,geometryBlock+64u,1u,pageId,previousEnd,verifyPages);
        if(Word(geometryBlock,44u)!=page.decodedBytes)throw std::runtime_error("Geometry block differs from authenticated page prefix");
        if (!verifyPages) continue;
        const auto queryAt=query.pageOffset+pageId*48u;
        const auto queryDigest=Sha256(queryPage);
        if(!std::equal(queryDigest.begin(),queryDigest.end(),query.bytes+queryAt) || queryPage.size()!=query.word(queryAt+32u) ||
            queryPage.size()<64u || Word(queryPage.data(),0u)!=0x3550514fu || Word(queryPage.data(),4u)!=5u ||
            Word(queryPage.data(),8u)!=pageId || Word(queryPage.data(),12u)!=query.word(queryAt+36u) ||
            Word(queryPage.data(),16u)!=queryPage.size() || Word(queryPage.data(),20u)!=64u ||
            Word(queryPage.data(),24u)!=64ull+Word(queryPage.data(),12u)*20ull ||
            Word(queryPage.data(),24u)>queryPage.size() || std::any_of(queryPage.begin()+28u,queryPage.begin()+64u,[](auto v){return v!=0u;}))
            throw std::runtime_error("Query page identity/extent mismatch");
        std::uint32_t queryRecord=0u,queryValue=0u;
        const auto mapValue=[&](std::uint32_t at,std::uint32_t mode,std::uint32_t count,std::uint32_t local,bool vertex) {
            const auto base=Word(queryPage.data(),at);
            if(mode==0u) {
                if(std::uint64_t(base)+count>kInvalidId)throw std::runtime_error("Query sequence overflows identity domain");
                return base+local;
            }
            if(mode==2u && vertex && base==kInvalidId)return kInvalidId;
            if(mode!=1u || base!=queryValue || std::uint64_t(Word(queryPage.data(),24u))+(std::uint64_t(base)+count)*4u>queryPage.size())
                throw std::runtime_error("Invalid query correspondence range/encoding");
            return Word(queryPage.data(),Word(queryPage.data(),24u)+std::size_t(base+local)*4u);
        };
        // Page identity is rolled up from the page's Group payloads and checked
        // once those payloads are located below; there is deliberately no
        // whole-page digest assertion here.
        std::uint32_t groupsOnPage = 0u;
        std::uint32_t minimumGroup = kInvalidId;
        bool pageContainsBootstrap = false;
        std::vector<std::uint32_t> identityGroupIds;
        std::vector<std::uint32_t> identityPayloadBytes;
        std::vector<Hash256> identityPayloadDigests;
        for (std::uint32_t groupId = page.firstGroup; groupId < std::uint64_t(page.firstGroup) + page.groupCount; ++groupId) {
            if (groupId >= groups.size()) throw std::runtime_error("Page group range exceeds directory");
            const GeometryGroupDirectoryV4& directory = groups[groupId];
            ++groupsOnPage;
            constexpr std::uint32_t kKnownGroupFlags = kGroupBootstrap | kGroupOpaque | kGroupMask | kGroupBlend | kGroupTwoSided | kGroupSimplificationFallback;
            if ((directory.flags & ~kKnownGroupFlags) != 0u) throw std::runtime_error("group flags are invalid");
            minimumGroup = std::min(minimumGroup, groupId);
            pageContainsBootstrap = pageContainsBootstrap || (directory.flags & kGroupBootstrap) != 0u;
            if (directory.pageId != pageId || directory.offsetInDecodedPage % 16u != 0u || directory.offsetInDecodedPage + directory.payloadBytes > decoded.size()) throw std::runtime_error("group page mapping is invalid");
            if (directory.payloadBytes < sizeof(GroupHeaderV4)) throw std::runtime_error("group payload is too small");
            identityGroupIds.push_back(groupId);
            identityPayloadBytes.push_back(directory.payloadBytes);
            identityPayloadDigests.push_back(Sha256(
                decoded.data() + directory.offsetInDecodedPage, directory.payloadBytes));
            GroupHeaderV4 group{}; DecodeRecordV4(decoded.data() + directory.offsetInDecodedPage, &group);
            if (group.payloadBytes != directory.payloadBytes || group.meshletCount == 0u || group.meshletCount > 128u || group.vertexFormatId >= formats.size()) throw std::runtime_error("group header is invalid");
            for (float value : group.boundsSphere) if (!std::isfinite(value)) throw std::runtime_error("group sphere is non-finite");
            for (float value : group.bboxMin) if (!std::isfinite(value)) throw std::runtime_error("group bboxMin is non-finite");
            for (float value : group.bboxMax) if (!std::isfinite(value)) throw std::runtime_error("group bboxMax is non-finite");
            if (!std::isfinite(group.parentError)) throw std::runtime_error("group parent error is non-finite");
            if (group.meshletHeaderOffset != 64u || group.meshletHeaderOffset + group.meshletCount * sizeof(MeshletHeaderV4) > group.triangleDataOffset || group.triangleDataOffset > group.vertexDataOffset || group.vertexDataOffset > group.payloadBytes) throw std::runtime_error("group section offsets are invalid");
            decodedGroups[groupId] = group; decodedGroupPresent[groupId] = 1u;
            for (std::uint32_t meshletIndex = 0u; meshletIndex < group.meshletCount; ++meshletIndex) {
                MeshletHeaderV4 meshlet{};
                DecodeRecordV4(decoded.data() + directory.offsetInDecodedPage + group.meshletHeaderOffset + meshletIndex * sizeof(meshlet), &meshlet);
                if (meshlet.vertexCount == 0u || meshlet.vertexCount > 128u || meshlet.triangleCount == 0u || meshlet.triangleCount > 128u) throw std::runtime_error("meshlet count exceeds V3 limits");
                constexpr std::uint32_t kKnownMeshletFlags = kMeshletOpaque | kMeshletMask | kMeshletBlend | kMeshletTwoSided | kMeshletCastsShadow;
                if ((meshlet.flags & ~kKnownMeshletFlags) != 0u) throw std::runtime_error("meshlet flags are invalid");
                const auto graphAt=query.groupOffset+groupId*64u;
                const auto cluster=query.word(graphAt+8u)+meshletIndex;
                const auto record=64u+queryRecord++*20u;
                if(queryRecord>Word(queryPage.data(),12u) || Word(queryPage.data(),record)!=cluster ||
                    query.word(graphAt+12u)!=group.meshletCount || query.word(graphAt+16u)!=group.vertexFormatId || query.word(graphAt+20u)!=group.lodLevel ||
                    query.word(query.clusterOffset+cluster*8u)!=meshlet.refineGroupId ||
                    query.word(query.clusterOffset+cluster*8u+4u)!=(std::uint32_t(meshlet.triangleCount)|(std::uint32_t(meshlet.vertexCount)<<16u)))
                    throw std::runtime_error("Query graph/page disagrees with shared geometry");
                const auto owner=query.word(graphAt+4u);
                const auto primitiveMode=Word(queryPage.data(),record+4u),vertexMode=Word(queryPage.data(),record+12u);
                for(std::uint32_t t=0u;t<meshlet.triangleCount;++t) {
                    const auto id=mapValue(record+8u,primitiveMode,meshlet.triangleCount,t,false);
                    if(id==kInvalidId)throw std::runtime_error("Invalid query primitive identity");
                    if(meshlet.refineGroupId==kInvalidId) {
                        if(id>=assets[owner].sourceTriangleCount || (leafSeen[owner][id/8u]&(1u<<(id%8u))))throw std::runtime_error("Query leaf mapping is not bijective");
                        leafSeen[owner][id/8u]|=std::uint8_t(1u<<(id%8u));++leafCount[owner];
                    }
                }
                if(primitiveMode==1u)queryValue+=meshlet.triangleCount;
                for(std::uint32_t v=0u;v<meshlet.vertexCount;++v) {
                    const auto id=mapValue(record+16u,vertexMode,meshlet.vertexCount,v,true);
                    if(meshlet.refineGroupId==kInvalidId && id==kInvalidId)throw std::runtime_error("Exact leaf lacks source vertex correspondence");
                }
                if(vertexMode==1u)queryValue+=meshlet.vertexCount;
                if (meshlet.refineGroupId != kInvalidId) {
                    if (meshlet.refineGroupId >= groups.size()) throw std::runtime_error("meshlet refineGroupId is invalid");
                    refineEdges.push_back({groupId, meshlet.refineGroupId});
                }
                const std::uint64_t triangleEnd = std::uint64_t(meshlet.triangleByteOffset) + meshlet.triangleCount * 3u;
                const std::uint64_t vertexEnd = std::uint64_t(meshlet.vertexByteOffset) + GeometryVertexPayloadBytes(meshlet.vertexCount, formats[group.vertexFormatId]);
                if (meshlet.triangleByteOffset < group.triangleDataOffset || triangleEnd > group.vertexDataOffset || meshlet.vertexByteOffset < group.vertexDataOffset || vertexEnd > group.payloadBytes) throw std::runtime_error("meshlet data offset is invalid");
                const std::uint8_t* triangles = decoded.data() + directory.offsetInDecodedPage + meshlet.triangleByteOffset;
                for (std::uint32_t i = 0; i < meshlet.triangleCount * 3u; ++i) if (triangles[i] >= meshlet.vertexCount) throw std::runtime_error("meshlet local triangle index is invalid");
                for (std::uint32_t vertex = 0u; vertex < meshlet.vertexCount; ++vertex) {
                    const auto at = directory.offsetInDecodedPage + meshlet.vertexByteOffset +
                        std::size_t(vertex) * 4u;
                    for (std::uint32_t axis = 0u; axis < 3u; ++axis) {
                        float position;
                        const auto queryLow=query.real(graphAt+32u+axis*4u),queryHigh=query.real(graphAt+44u+axis*4u);
                        std::memcpy(&position, decoded.data() + at + axis * meshlet.vertexCount * 4u, sizeof(position));
                        if (!std::isfinite(position) || position < meshlet.bboxMin[axis] ||
                            position > meshlet.bboxMax[axis] || position < group.bboxMin[axis] ||
                            position > group.bboxMax[axis] || position < queryLow || position > queryHigh) {
                            throw std::runtime_error("query/shared bounds do not contain decoded vertex");
                        }
                    }
                }
            }
        }
        if(queryRecord!=Word(queryPage.data(),12u) || std::uint64_t(Word(queryPage.data(),24u))+std::uint64_t(queryValue)*4u!=queryPage.size())
            throw std::runtime_error("Query page has unowned clusters/correspondence");
        if (groupsOnPage != page.groupCount || minimumGroup != page.firstGroup) throw std::runtime_error("page group summary is inconsistent");
        if (((page.flags & kGroupBootstrap) != 0u) != pageContainsBootstrap) throw std::runtime_error("page bootstrap summary is inconsistent");
        // Page identity is recomputed from the page's Group payloads and must
        // match the value recorded in the pack directory.
        const std::array<std::uint8_t, 16> pageIdentity = ComputeGeometryPageIdentityV1(
            identityGroupIds, identityPayloadBytes, identityPayloadDigests);
        if (!std::equal(pageIdentity.begin(), pageIdentity.end(), page.decodedContentHash128)) {
            throw std::runtime_error("decoded page identity mismatch");
        }
    }
    for (std::uint32_t page = 0u; page < sdf.pageCount; ++page) {
        const auto* record = bytes.data() + header.sdfSectionOffset + sdf.pageDirectoryOffset + std::size_t(page) * kAssetBlockRecordBytes;
        const std::uint32_t pageBricks = std::min(kMeshSdfBricksPerPageV1, sdf.brickCount - page * kMeshSdfBricksPerPageV1);
        if (Word(record, 48u) > 1u || Word(record, 44u) != pageBricks * kMeshSdfBrickBytesV1)
            throw std::runtime_error("mesh SDF page record is invalid");
        const auto decoded = DecodeBlock(input, fileBytes, record, kAssetBlockKindMeshSdf, page, previousEnd, verifyPages);
        if (!verifyPages) continue;
        for (std::uint32_t brick = 0u; brick < pageBricks; ++brick) {
            const auto* samples = decoded.data() + std::size_t(brick) * kMeshSdfBrickBytesV1;
            if (std::all_of(samples, samples + kMeshSdfBrickBytesV1, [](std::uint8_t v) { return v == 255u; }))
                throw std::runtime_error("mesh SDF stores a brick without any sample inside the band");
        }
    }
    if (previousEnd != fileBytes) throw std::runtime_error("pack has trailing or unindexed page bytes");
    if (verifyPages) {
        if (std::find(decodedGroupPresent.begin(), decodedGroupPresent.end(), 0u) != decodedGroupPresent.end()) throw std::runtime_error("a group payload was not decoded from any page");
        for (const RefineEdge& edge : refineEdges) {
            const GroupHeaderV4& coarse = decodedGroups[edge.coarseGroup];
            const GroupHeaderV4& fine = decodedGroups[edge.fineGroup];
            if (coarse.lodLevel <= fine.lodLevel) throw std::runtime_error("refinement LOD is not strictly finer");
            if (coarse.parentError + 1.0e-5f < fine.parentError) throw std::runtime_error("refinement parent error is not monotonic");
        }

    }
    if(verifyPages)for(std::size_t a=0u;a<assets.size();++a)if(leafCount[a]!=assets[a].sourceTriangleCount)throw std::runtime_error("Query exact cut omits primitives");
    for (const GeometryAssetRecordV4& asset : assets) {
        std::set<std::uint32_t> assetBootstrap;
        for (std::uint32_t i = 0u; i < asset.bootstrapPageCount; ++i) {
            const std::uint32_t pageId = bootstrap[asset.bootstrapPageBegin + i];
            if (!bootstrapSet.count(pageId) || !assetBootstrap.insert(pageId).second) throw std::runtime_error("asset bootstrap range is invalid");
        }
        std::set<std::uint32_t> requiredBootstrap;
        for (std::uint32_t group = asset.groupBegin; group < asset.groupBegin + asset.groupCount; ++group) {
            if (groups[group].flags & kGroupBootstrap) requiredBootstrap.insert(groups[group].pageId);
        }
        if (requiredBootstrap.empty() || requiredBootstrap != assetBootstrap) throw std::runtime_error("asset bootstrap cut is incomplete or contains unrelated pages");
        if (verifyPages) {
            std::vector<std::vector<std::uint32_t>> refineChildren(asset.groupCount);
            std::vector<std::uint32_t> incomingRefineEdges(asset.groupCount, 0u);
            for (const RefineEdge& edge : refineEdges) {
                if (edge.coarseGroup < asset.groupBegin || edge.coarseGroup >= asset.groupBegin + asset.groupCount) continue;
                if (edge.fineGroup < asset.groupBegin || edge.fineGroup >= asset.groupBegin + asset.groupCount) throw std::runtime_error("refinement edge escapes its asset group range");
                refineChildren[edge.coarseGroup - asset.groupBegin].push_back(edge.fineGroup - asset.groupBegin);
                ++incomingRefineEdges[edge.fineGroup - asset.groupBegin];
            }
            std::vector<std::uint8_t> reached(asset.groupCount, 0u);
            std::vector<std::uint32_t> stack;
            for (std::uint32_t group = asset.groupBegin; group < asset.groupBegin + asset.groupCount; ++group) {
                const bool bootstrapGroup = (groups[group].flags & kGroupBootstrap) != 0u;
                const bool dagRoot = incomingRefineEdges[group - asset.groupBegin] == 0u;
                if (bootstrapGroup != dagRoot) throw std::runtime_error("bootstrap group set does not equal refine-DAG roots");
                if (bootstrapGroup) stack.push_back(group - asset.groupBegin);
            }
            while (!stack.empty()) {
                const std::uint32_t group = stack.back(); stack.pop_back();
                if (reached[group]) continue;
                reached[group] = 1u;
                for (std::uint32_t child : refineChildren[group]) stack.push_back(child);
            }
            if (std::find(reached.begin(), reached.end(), 0u) != reached.end()) throw std::runtime_error("bootstrap refine-DAG cut leaves an unreachable group hole");
        }
    }
}

}  // namespace eengine::asset
