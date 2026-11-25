#include "eengine_asset/DecodedGeometryProduct.h"

#include "eengine_asset/Hash.h"
#include "eengine_asset/OegPackCodec.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <iterator>
#include <limits>
#include <numeric>
#include <stdexcept>

namespace eengine::asset {

std::array<std::uint8_t, 16> ComputeGeometryPageIdentityV1(
    const std::vector<std::uint32_t>& groupIds,
    const std::vector<std::uint32_t>& payloadBytes,
    const std::vector<Hash256>& payloadDigests) {
    if (groupIds.size() != payloadBytes.size() ||
        groupIds.size() != payloadDigests.size()) {
        throw std::runtime_error("page identity inputs must have equal length");
    }
    if (groupIds.empty()) {
        throw std::runtime_error("page identity requires at least one group");
    }
    Sha256Builder builder;
    builder.Add(std::string("EENGINE-GEOMETRY-PAGE-IDENTITY-V1"));
    const auto addU32 = [&builder](std::uint32_t value) {
        const std::uint8_t bytes[4] = {
            std::uint8_t(value), std::uint8_t(value >> 8u),
            std::uint8_t(value >> 16u), std::uint8_t(value >> 24u)};
        builder.Add(bytes, sizeof(bytes));
    };
    addU32(std::uint32_t(groupIds.size()));
    for (std::size_t index = 0u; index < groupIds.size(); ++index) {
        if (index > 0u && groupIds[index] <= groupIds[index - 1u]) {
            throw std::runtime_error("page identity groups must be strictly ascending");
        }
        addU32(groupIds[index]);
        addU32(payloadBytes[index]);
        builder.Add(payloadDigests[index].data(), payloadDigests[index].size());
    }
    const Hash256 identity = builder.Finish();
    std::array<std::uint8_t, 16> output{};
    std::copy(identity.begin(), identity.begin() + output.size(), output.begin());
    return output;
}

namespace {

struct PendingPage {
    std::vector<std::uint8_t> decoded;
    std::vector<std::uint32_t> groups;
    /** Per-Group payload digest, parallel to `groups`, used for page identity. */
    std::vector<Hash256> groupDigests;
    std::uint32_t usedBytes = 0u;
    std::uint8_t lodLevel = 0u;
    bool bootstrap = false;
};

// Meshlet header codecs: the only difference between the V4 and V5 packing paths (44 / 56 B).
inline void DecodeMeshletHeader(const std::uint8_t* at, MeshletHeaderV4* meshlet) { DecodeRecordV4(at, meshlet); }
inline void DecodeMeshletHeader(const std::uint8_t* at, MeshletHeaderV5* meshlet) { DecodeRecordV5(at, meshlet); }
inline void EncodeMeshletHeader(std::uint8_t* at, const MeshletHeaderV4& meshlet) { EncodeRecordV4(at, meshlet); }
inline void EncodeMeshletHeader(std::uint8_t* at, const MeshletHeaderV5& meshlet) { EncodeRecordV5(at, meshlet); }

// G5 control is independently readable and contains no exact correspondence or
// descendant query bounds. Metric, actual Render bounds and refinement IDs
// have distinct fields even where their topology happens to coincide.
template <typename MeshletT, typename ProductT>
void BuildControlProduct(ProductT& product,
    const std::vector<SerializedGroupV4>& groups) {
    std::uint64_t clusters = 0u;
    std::vector<GroupHeaderV4> headers(groups.size());
    for (std::size_t g = 0u; g < groups.size(); ++g) {
        DecodeRecordV4(groups[g].bytes.data(), &headers[g]);
        clusters += headers[g].meshletCount;
    }
    const auto clusterOffset = 64ull + groups.size() * 80ull;
    const auto bytes = clusterOffset + clusters * 16ull;
    if (bytes > 64ull * 1024u * 1024u || clusters >= kInvalidId)
        throw std::runtime_error("G5 control directory exceeds capacity");
    auto& output = product.controlIndex;
    output.assign(std::size_t(bytes), 0u);
    const auto put = [&](std::size_t at, std::uint32_t value) { EncodeRecordV4(output.data() + at, value); };
    put(0u, 0x3543474fu); put(4u, 5u); put(8u, std::uint32_t(bytes));
    put(12u, std::uint32_t(groups.size())); put(16u, std::uint32_t(clusters));
    put(20u, 64u); put(24u, std::uint32_t(clusterOffset));
    std::uint32_t cluster = 0u, asset = 0u;
    for (std::uint32_t g = 0u; g < groups.size(); ++g) {
        while (asset + 1u < product.assets.size() && g >= product.assets[asset].groupBegin + product.assets[asset].groupCount) ++asset;
        const auto& h = headers[g];
        const auto at = 64u + g * 80u;
        put(at, product.groups[g].pageId); put(at + 4u, asset);
        put(at + 8u, cluster); put(at + 12u, h.meshletCount);
        put(at + 16u, h.vertexFormatId); put(at + 20u, h.lodLevel);
        put(at + 24u, groups[g].flags);
        for (unsigned i = 0u; i < 4u; ++i) {
            std::uint32_t bits; std::memcpy(&bits, h.boundsSphere + i, 4u); put(at + 32u + i * 4u, bits);
        }
        std::uint32_t error; std::memcpy(&error, &h.parentError, 4u); put(at + 28u, error);
        for (unsigned i = 0u; i < 3u; ++i) {
            std::uint32_t low, high;
            std::memcpy(&low, h.bboxMin + i, 4u); std::memcpy(&high, h.bboxMax + i, 4u);
            put(at + 48u + i * 4u, low); put(at + 60u + i * 4u, high);
        }
        for (unsigned local = 0u; local < h.meshletCount; ++local, ++cluster) {
            MeshletT meshlet{};
            const auto header = h.meshletHeaderOffset + local * sizeof(MeshletT);
            DecodeMeshletHeader(groups[g].bytes.data() + header, &meshlet);
            const auto c = std::size_t(clusterOffset) + cluster * 16u;
            put(c, meshlet.refineGroupId);
            put(c + 4u, std::uint32_t(meshlet.triangleCount) | (std::uint32_t(meshlet.vertexCount) << 16u));
            put(c + 8u, meshlet.materialId); put(c + 12u, std::uint32_t(header));
        }
    }
}


/** Small group graph + per-page identity payload. The graph does not expand
 * refinement children or source maps, and never contains package locators. */
template <typename MeshletT, bool kV5, typename ProductT>
void BuildQueryProduct(ProductT& product,
    const std::vector<SerializedGroupV4>& groups, const Hash256& recipeHash) {
    constexpr std::uint32_t headerBytes = 128u, groupBytes = 64u, clusterBytes = 8u, pageBytes = 48u;
    std::vector<GroupHeaderV4> headers(groups.size());
    std::vector<std::uint32_t> begins(groups.size()+1u, 0u), owners(groups.size());
    for (std::uint32_t a = 0u; a < product.assets.size(); ++a) {
        const auto& asset = product.assets[a];
        for (auto g = asset.groupBegin; g < asset.groupBegin + asset.groupCount; ++g) owners[g] = a;
    }
    for (std::uint32_t g = 0u; g < groups.size(); ++g) {
        DecodeRecordV4(groups[g].bytes.data(), &headers[g]);
        const auto& h = headers[g];
        // OEGPACK 7: PART_PROXY groups carry no cluster and own no query page record (§3.9).
        const bool proxy = kV5 && (groups[g].flags & kGroupV5PartProxy) != 0u;
        if (proxy ? h.meshletCount != 0u :
            (h.meshletCount < 1u || h.meshletCount > 128u ||
             std::uint64_t(h.meshletHeaderOffset)+std::uint64_t(h.meshletCount)*sizeof(MeshletT)>groups[g].bytes.size()))
            throw std::runtime_error("Query group meshlet domain is invalid");
        if (std::uint64_t(begins[g])+h.meshletCount >= kInvalidId) throw std::runtime_error("Query cluster identity exhausted");
        begins[g+1u] = begins[g]+h.meshletCount;
    }
    const std::uint64_t total = headerBytes + std::uint64_t(groups.size())*groupBytes +
        std::uint64_t(begins.back())*clusterBytes + std::uint64_t(product.pages.size())*pageBytes;
    if (total > 32u*1024u*1024u) throw std::runtime_error("Query graph exceeds admitted root capacity; partition the product");
    product.queryIndex.assign(std::size_t(total), 0u);
    auto& index = product.queryIndex;
    const auto put = [&](std::size_t at, std::uint32_t value) { EncodeRecordV4(index.data()+at,value); };
    const auto bits = [](float value) {
        if (!std::isfinite(value)) throw std::runtime_error("Nonfinite query bounds/error");
        std::uint32_t result; std::memcpy(&result,&value,4u); return result;
    };
    const auto groupsOffset = headerBytes;
    const auto clustersOffset = groupsOffset+std::uint32_t(groups.size())*groupBytes;
    const auto pagesOffset = clustersOffset+begins.back()*clusterBytes;
    put(0u,0x3549474fu); put(4u,5u); put(8u,headerBytes); put(12u,std::uint32_t(total));
    std::copy(recipeHash.begin(),recipeHash.end(),index.begin()+16u);
    put(48u,std::uint32_t(groups.size())); put(52u,begins.back());
    put(56u,std::uint32_t(product.pages.size())); put(60u,std::uint32_t(product.assets.size()));
    put(64u,groupsOffset); put(68u,clustersOffset); put(72u,pagesOffset);
    std::vector<std::vector<std::array<std::uint32_t,5>>> records(product.pages.size());
    std::vector<std::vector<std::uint32_t>> values(product.pages.size());
    std::vector<std::vector<std::uint8_t>> leafSeen(product.assets.size());
    std::vector<std::uint32_t> leafCounts(product.assets.size(),0u);
    for (std::uint32_t a=0u;a<product.assets.size();++a) leafSeen[a].resize((std::uint64_t(product.assets[a].sourceTriangleCount)+7u)/8u,0u);
    const auto appendMap = [](const std::vector<std::uint32_t>& map, std::size_t begin, std::size_t count,
        bool vertices, std::vector<std::uint32_t>& target) -> std::pair<std::uint32_t,std::uint32_t> {
        if (begin > map.size() || count > map.size()-begin || count == 0u) throw std::runtime_error("Missing source correspondence");
        bool sequence = map[begin] != kInvalidId && std::uint64_t(map[begin])+count <= kInvalidId;
        bool invalid = vertices;
        for (std::size_t i=0u;i<count;++i) {
            sequence &= map[begin+i] == std::uint64_t(map[begin])+i;
            invalid &= map[begin+i] == kInvalidId;
            if (!vertices && map[begin+i] == kInvalidId) throw std::runtime_error("Invalid source primitive identity");
        }
        if (invalid) return {2u,kInvalidId};
        if (sequence) return {0u,map[begin]};
        const auto offset = std::uint32_t(target.size());
        target.insert(target.end(),map.begin()+begin,map.begin()+begin+count);
        return {1u,offset};
    };
    for (std::uint32_t g=0u;g<groups.size();++g) {
        const auto& h=headers[g]; const auto& source=groups[g]; const auto& directory=product.groups[g];
        const auto a=owners[g], at=groupsOffset+g*groupBytes;
        put(at,directory.pageId); put(at+4u,a); put(at+8u,begins[g]); put(at+12u,h.meshletCount);
        put(at+16u,h.vertexFormatId); put(at+20u,h.lodLevel); put(at+24u,source.flags);
        put(at+28u,bits(h.parentError));
        for (unsigned axis=0u;axis<3u;++axis) {put(at+32u+axis*4u,bits(h.bboxMin[axis]));put(at+44u+axis*4u,bits(h.bboxMax[axis]));}
        std::size_t primitive=0u, vertex=0u;
        for (std::uint32_t m=0u;m<h.meshletCount;++m) {
            MeshletT meshlet{}; DecodeMeshletHeader(source.bytes.data()+h.meshletHeaderOffset+m*sizeof(meshlet),&meshlet);
            const auto c=begins[g]+m;
            const bool leaf=meshlet.refineGroupId==kInvalidId;
            if (!leaf && (meshlet.refineGroupId>=groups.size() || owners[meshlet.refineGroupId]!=a || headers[meshlet.refineGroupId].lodLevel>=h.lodLevel))
                throw std::runtime_error("Query refinement cycle/asset escape");
            put(clustersOffset+c*clusterBytes,meshlet.refineGroupId);
            put(clustersOffset+c*clusterBytes+4u,std::uint32_t(meshlet.triangleCount)|(std::uint32_t(meshlet.vertexCount)<<16u));
            auto& data=values[directory.pageId];
            const auto p=appendMap(source.stablePrimitiveIds,primitive,meshlet.triangleCount,false,data);
            const auto v=appendMap(source.sourceVertexIds,vertex,meshlet.vertexCount,true,data);
            records[directory.pageId].push_back({c,p.first,p.second,v.first,v.second});
            if (leaf) {
                if (h.lodLevel!=0u) throw std::runtime_error("Exact query leaf has nonzero LOD");
                for (std::uint32_t t=0u;t<meshlet.triangleCount;++t) {
                    const auto id=source.stablePrimitiveIds[primitive+t];
                    if (id>=product.assets[a].sourceTriangleCount || (leafSeen[a][id/8u]&(1u<<(id%8u))))
                        throw std::runtime_error("Exact query primitive mapping is not a bijection");
                    leafSeen[a][id/8u]|=std::uint8_t(1u<<(id%8u)); ++leafCounts[a];
                }
                for (std::uint32_t t=0u;t<meshlet.vertexCount;++t)
                    if (source.sourceVertexIds[vertex+t]==kInvalidId) throw std::runtime_error("Exact query leaf has no source vertex correspondence");
            }
            primitive+=meshlet.triangleCount; vertex+=meshlet.vertexCount;
        }
        if (primitive!=source.stablePrimitiveIds.size() || vertex!=source.sourceVertexIds.size()) throw std::runtime_error("Unowned query correspondence");
    }
    for (std::uint32_t a=0u;a<product.assets.size();++a)
        if (leafCounts[a]!=product.assets[a].sourceTriangleCount) throw std::runtime_error("Exact query cut omits source primitives");
    // Fine groups precede their coarse consumers in this pass, regardless of
    // serialized GroupID order. Union includes every reachable descendant.
    std::vector<std::uint32_t> order(groups.size()); std::iota(order.begin(),order.end(),0u);
    std::stable_sort(order.begin(),order.end(),[&](auto a,auto b){return headers[a].lodLevel<headers[b].lodLevel;});
    for (auto g:order) for (auto c=begins[g];c<begins[g+1u];++c) {
        std::uint32_t fine; DecodeRecordV4(index.data()+clustersOffset+c*clusterBytes,&fine);
        if (fine==kInvalidId) continue;
        for (unsigned axis=0u;axis<3u;++axis) {
            const auto low=groupsOffset+g*groupBytes+32u+axis*4u, high=low+12u;
            float a,b,x,y; DecodeRecordV4(index.data()+low,&a);DecodeRecordV4(index.data()+high,&b);
            DecodeRecordV4(index.data()+groupsOffset+fine*groupBytes+32u+axis*4u,&x);
            DecodeRecordV4(index.data()+groupsOffset+fine*groupBytes+44u+axis*4u,&y);
            put(low,bits(std::min(a,x)));put(high,bits(std::max(b,y)));
        }
    }
    product.queryPages.resize(product.pages.size());
    for (std::uint32_t p=0u;p<product.pages.size();++p) {
        const auto dataOffset=64u+std::uint32_t(records[p].size())*20u;
        const auto bytes=std::uint64_t(dataOffset)+values[p].size()*4u;
        if (bytes>512u*1024u) throw std::runtime_error("Query page exceeds independent decode capacity");
        auto& page=product.queryPages[p]; page.assign(std::size_t(bytes),0u);
        const auto write=[&](std::size_t at,std::uint32_t value){EncodeRecordV4(page.data()+at,value);};
        write(0u,0x3550514fu);write(4u,5u);write(8u,p);write(12u,std::uint32_t(records[p].size()));
        write(16u,std::uint32_t(bytes));write(20u,64u);write(24u,dataOffset);
        for (std::size_t i=0u;i<records[p].size();++i) for (std::size_t field=0u;field<5u;++field)
            write(64u+i*20u+field*4u,records[p][i][field]);
        for (std::size_t i=0u;i<values[p].size();++i) write(dataOffset+i*4u,values[p][i]);
        const auto digest=Sha256(page);
        const auto at=pagesOffset+p*pageBytes;
        std::copy(digest.begin(),digest.end(),index.begin()+at);
        put(at+32u,std::uint32_t(bytes));put(at+36u,std::uint32_t(records[p].size()));
    }
    const auto digest=Sha256(index);
    std::copy(digest.begin(),digest.end(),index.begin()+80u);
}

std::uint64_t AlignUp64(std::uint64_t value, std::uint64_t alignment) {
    return (value + alignment - 1u) & ~(alignment - 1u);
}

template <typename MeshletT, bool kV5, typename AssetT>
void PatchAssetForProduct(
    AssetT& asset, std::uint32_t groupBase, std::uint32_t nodeBase,
    const std::vector<std::uint8_t>& formatRemap) {
    for (SerializedGroupV4& group : asset.groups) {
        GroupHeaderV4 header{};
        DecodeRecordV4(group.bytes.data(), &header);
        // PART_PROXY groups have no vertex data; their format id stays 0 (§3.9).
        const bool proxy = kV5 && (group.flags & kGroupV5PartProxy) != 0u;
        if (!proxy) {
            if (header.vertexFormatId >= formatRemap.size()) {
                throw std::runtime_error("asset vertex format id is invalid");
            }
            header.vertexFormatId = formatRemap[header.vertexFormatId];
            EncodeRecordV4(group.bytes.data(), header);
        }
        for (std::uint32_t i = 0u; i < header.meshletCount; ++i) {
            std::uint8_t* address = group.bytes.data() +
                header.meshletHeaderOffset + i * sizeof(MeshletT);
            MeshletT meshlet{};
            DecodeMeshletHeader(address, &meshlet);
            if (meshlet.refineGroupId != kInvalidId) meshlet.refineGroupId += groupBase;
            EncodeMeshletHeader(address, meshlet);
        }
    }
    for (auto& node : asset.hierarchy) {
        if (kV5 && IsPartRefV5(node.packedNodeData)) {
            // PART_REF carries a domain-local part-instance ordinal, not a node id (decision M1-8).
            continue;
        }
        if (IsGroupLeafV4(node.packedNodeData)) {
            const std::uint32_t group = (node.packedNodeData >> 1u) & 0x00ffffffu;
            const std::uint32_t count = ((node.packedNodeData >> 25u) & 0x7fu) + 1u;
            node.packedNodeData = PackGroupLeafV4(groupBase + group, count);
        } else {
            const std::uint32_t child = (node.packedNodeData >> 1u) & 0x07ffffffu;
            const std::uint32_t count = (node.packedNodeData >> 28u) & 0x0fu;
            node.packedNodeData = PackInternalNodeV4(nodeBase + child, count);
        }
    }
    for (std::uint32_t& root : asset.rootNodeIndices) root += nodeBase;
}

/**
 * Shared packing core for both the monolithic and the two-phase paths.
 *
 * Page layout, Group assignment, page identity and the activation cut are
 * decided here and nowhere else, so a plan produced by the descriptor stage and
 * a product produced by the monolithic path cannot drift. `materializePages`
 * only controls whether 256 KiB payload buffers are actually filled.
 */
inline constexpr std::uint32_t kAssetV5DomainMask = kAssetV5AssemblyDomain | kAssetV5ScatterPatch;

/**
 * Packing core, parameterised by the meshlet header (44 B V4 / 56 B V5). With kV5 the §3.9
 * relaxations apply; with !kV5 every branch below is the V4 behaviour, byte for byte.
 */
template <typename MeshletT, bool kV5, typename PlanT, typename AssetT>
PlanT PackDecodedGeometryProductCore(
    std::vector<AssetT> cooked,
    const Hash256* productRecipeHash,
    std::vector<SerializedGroupV4>* retainedGroups,
    bool materializePages) {
    if (cooked.empty()) throw std::runtime_error("decoded Geometry Product has no assets");

    PlanT product;
    // V5 assets carry their own quantization step in the recipe; the product recipe is the
    // step-zero V5 recipe (§3.9) and each step lives in the vertex format record.
    const auto recipeHash = kV5 ? *productRecipeHash : cooked.front().recipeHash;
    if constexpr (!kV5) {
        for (const auto& asset : cooked) {
            if (asset.recipeHash != recipeHash) throw std::runtime_error("query Product mixes cook recipes");
        }
    }
    std::vector<SerializedGroupV4> serializedGroups;
    std::vector<std::vector<std::uint32_t>> assetBootstrapPages(cooked.size());
    for (std::size_t assetIndex = 0u; assetIndex < cooked.size(); ++assetIndex) {
        AssetT& asset = cooked[assetIndex];
        std::uint32_t assetFlags = 0u;
        if constexpr (kV5) {
            assetFlags = asset.assetFlags | kAssetV5Quantized;
            if ((assetFlags & kAssetV5ReservedMustBeZero) != 0u) throw std::runtime_error("asset reserved flag bit 3 must be zero");
            if ((assetFlags & ~kAssetV5KnownMask) != 0u) throw std::runtime_error("V5 asset flags are invalid");
        }
        const bool groupless = kV5 && (assetFlags & kAssetV5DomainMask) != 0u;
        if ((asset.groups.empty() && !groupless) || asset.hierarchy.empty() || asset.rootNodeIndices.empty()) {
            throw std::runtime_error("decoded Geometry Product asset is incomplete");
        }
        const std::uint32_t groupBase = std::uint32_t(product.groups.size());
        const std::uint32_t nodeBase = std::uint32_t(product.hierarchy.size());
        std::vector<std::uint8_t> formatRemap;
        for (const auto& format : asset.vertexFormats) {
            const auto found = std::find_if(
                product.formats.begin(), product.formats.end(),
                [&](const auto& candidate) {
                    return std::memcmp(&candidate, &format, sizeof(format)) == 0;
                });
            if (found == product.formats.end()) {
                if (product.formats.size() >= 255u) {
                    throw std::runtime_error("product has more than 255 distinct vertex formats");
                }
                formatRemap.push_back(std::uint8_t(product.formats.size()));
                product.formats.push_back(format);
            } else {
                formatRemap.push_back(std::uint8_t(found - product.formats.begin()));
            }
        }
        PatchAssetForProduct<MeshletT, kV5>(asset, groupBase, nodeBase, formatRemap);

        GeometryAssetRecordV4 record{};
        record.flags = assetFlags;
        std::copy(asset.assetId.begin(), asset.assetId.end(), record.assetId);
        std::copy(asset.boundsSphere, asset.boundsSphere + 4, record.boundsSphere);
        std::copy(asset.boundsMin, asset.boundsMin + 3, record.boundsMin);
        std::copy(asset.boundsMax, asset.boundsMax + 3, record.boundsMax);
        record.rootNodeBegin = std::uint32_t(product.roots.size());
        record.rootNodeCount = std::uint32_t(asset.rootNodeIndices.size());
        record.hierarchyBegin = nodeBase;
        record.hierarchyCount = std::uint32_t(asset.hierarchy.size());
        record.groupBegin = groupBase;
        record.groupCount = std::uint32_t(asset.groups.size());
        record.sourceTriangleCount = asset.sourceTriangleCount;
        record.leafMeshletCount = asset.leafMeshletCount;
        record.totalMeshletCount = asset.totalMeshletCount;
        product.roots.insert(
            product.roots.end(), asset.rootNodeIndices.begin(), asset.rootNodeIndices.end());
        product.hierarchy.insert(
            product.hierarchy.end(), asset.hierarchy.begin(), asset.hierarchy.end());
        product.groups.resize(product.groups.size() + asset.groups.size());
        serializedGroups.insert(
            serializedGroups.end(),
            std::make_move_iterator(asset.groups.begin()),
            std::make_move_iterator(asset.groups.end()));
        product.assets.push_back(record);
    }

    // Geometry Product V1 page records describe one contiguous GroupID range.
    // Preserve group identity and tier locality while bounding best-fit search.
    std::vector<PendingPage> pendingPages;
    constexpr std::size_t kBestFitCandidateWindow = 16u;
    for (std::uint32_t groupId = 0u; groupId < serializedGroups.size(); ++groupId) {
        const SerializedGroupV4& group = serializedGroups[groupId];
        const bool bootstrap = (group.flags & kGroupBootstrap) != 0u;
        if (kV5 && (group.flags & kGroupV5PartProxy) != 0u) {
            // PART_PROXY: header only, never paged and never bootstrap (§3.9).
            if (bootstrap || group.bytes.size() != sizeof(GroupHeaderV4))
                throw std::runtime_error("PART_PROXY group must be an unpaged, non-bootstrap header");
            GeometryGroupDirectoryV4& directory = product.groups[groupId];
            directory.pageId = kInvalidId;
            directory.offsetInDecodedPage = 0u;
            directory.payloadBytes = 0u;
            directory.flags = group.flags;
            continue;
        }
        std::size_t bestPage = pendingPages.size();
        std::uint32_t bestRemaining = std::numeric_limits<std::uint32_t>::max();
        std::size_t matchingCandidates = 0u;
        for (std::size_t reverse = pendingPages.size();
             reverse-- > 0u && matchingCandidates < kBestFitCandidateWindow;) {
            PendingPage& candidate = pendingPages[reverse];
            if (candidate.groups.empty() || candidate.groups.back() + 1u != groupId) continue;
            if (candidate.bootstrap != bootstrap || candidate.lodLevel != group.lodLevel) continue;
            ++matchingCandidates;
            const std::uint32_t aligned = std::uint32_t(AlignUp64(candidate.usedBytes, 16u));
            if (group.bytes.size() > kGeometryPageBytesV4 - aligned) continue;
            const std::uint32_t remaining =
                kGeometryPageBytesV4 - aligned - std::uint32_t(group.bytes.size());
            if (remaining <= bestRemaining) {
                bestRemaining = remaining;
                bestPage = reverse;
            }
        }
        if (bestPage == pendingPages.size()) {
            pendingPages.emplace_back();
            bestPage = pendingPages.size() - 1u;
            pendingPages[bestPage].bootstrap = bootstrap;
            pendingPages[bestPage].lodLevel = group.lodLevel;
        }
        PendingPage& page = pendingPages[bestPage];
        const std::uint32_t offset = std::uint32_t(AlignUp64(page.usedBytes, 16u));
        if (offset + group.bytes.size() > kGeometryPageBytesV4) {
            throw std::runtime_error("group does not fit in an empty decoded page");
        }
        (void)materializePages;
        GeometryGroupDirectoryV4& directory = product.groups[groupId];
        directory.offsetInDecodedPage = offset;
        directory.payloadBytes = std::uint32_t(group.bytes.size());
        directory.flags = group.flags;
        page.groups.push_back(groupId);
        page.groupDigests.push_back(Sha256(group.bytes));
        page.usedBytes = offset + directory.payloadBytes;
    }

    std::stable_sort(
        pendingPages.begin(), pendingPages.end(),
        [](const PendingPage& a, const PendingPage& b) {
            if (a.bootstrap != b.bootstrap) return a.bootstrap > b.bootstrap;
            if (a.lodLevel != b.lodLevel) return a.lodLevel > b.lodLevel;
            return a.groups.front() < b.groups.front();
        });
    product.pages.reserve(pendingPages.size());
    for (std::uint32_t pageId = 0u; pageId < pendingPages.size(); ++pageId) {
        PendingPage& pending = pendingPages[pageId];
        for (std::uint32_t group : pending.groups) product.groups[group].pageId = pageId;
        DecodedGeometryPagePlanV1 page;
        // Page identity is rolled up from the page's Group payloads, not from the
        // packed page buffer. This keeps identity stable under padding and lets a
        // producer freeze it before any payload buffer exists.
        std::vector<std::uint32_t> identityPayloadBytes;
        identityPayloadBytes.reserve(pending.groups.size());
        for (std::uint32_t group : pending.groups) {
            identityPayloadBytes.push_back(product.groups[group].payloadBytes);
        }
        page.decodedHash128 = ComputeGeometryPageIdentityV1(
            pending.groups, identityPayloadBytes, pending.groupDigests);
        page.firstGroup = pending.groups.front();
        page.groupCount = std::uint32_t(pending.groups.size());
        page.usedBytes = pending.usedBytes;
        page.lodLevel = pending.lodLevel;
        page.bootstrap = pending.bootstrap;
        product.pages.push_back(page);
        if (pending.bootstrap) {
            for (std::size_t assetIndex = 0u; assetIndex < product.assets.size(); ++assetIndex) {
                const GeometryAssetRecordV4& asset = product.assets[assetIndex];
                if (asset.groupCount == 0u) continue;
                const std::uint32_t assetLast = asset.groupBegin + asset.groupCount - 1u;
                if (std::any_of(
                        pending.groups.begin(), pending.groups.end(),
                        [&](std::uint32_t group) {
                            return group >= asset.groupBegin && group <= assetLast;
                        })) {
                    assetBootstrapPages[assetIndex].push_back(pageId);
                }
            }
        }
    }

    for (std::size_t assetIndex = 0u; assetIndex < product.assets.size(); ++assetIndex) {
        GeometryAssetRecordV4& asset = product.assets[assetIndex];
        asset.bootstrapPageBegin = std::uint32_t(product.bootstrapPages.size());
        asset.bootstrapPageCount = std::uint32_t(assetBootstrapPages[assetIndex].size());
        product.bootstrapPages.insert(
            product.bootstrapPages.end(),
            assetBootstrapPages[assetIndex].begin(), assetBootstrapPages[assetIndex].end());
        if (asset.bootstrapPageCount == 0u) {
            // V5: an assembly / patch domain without payload groups (ground handoff, or a single
            // terminal PART_PROXY group) is answered by its parts' bootstrap pages (§3.9).
            bool payloadless = kV5 && (asset.flags & kAssetV5DomainMask) != 0u;
            for (std::uint32_t g = asset.groupBegin; payloadless && g < asset.groupBegin + asset.groupCount; ++g)
                payloadless = (serializedGroups[g].flags & kGroupV5PartProxy) != 0u;
            if (!payloadless) throw std::runtime_error("asset has no complete bootstrap page cut");
        }
    }
    BuildControlProduct<MeshletT>(product, serializedGroups);
    BuildQueryProduct<MeshletT, kV5>(product, serializedGroups, recipeHash);
    if (retainedGroups) *retainedGroups = std::move(serializedGroups);
    return product;
}

DecodedGeometryProductPlanV1 PackDecodedGeometryProductV1(
    std::vector<CookedAssetV4> cooked,
    std::vector<SerializedGroupV4>* retainedGroups,
    bool materializePages) {
    return PackDecodedGeometryProductCore<MeshletHeaderV4, false, DecodedGeometryProductPlanV1>(
        std::move(cooked), nullptr, retainedGroups, materializePages);
}

}  // namespace

DecodedGeometryProductPlanV1 PlanDecodedGeometryProductV1(
    std::vector<CookedAssetV4> cooked,
    std::vector<SerializedGroupV4>& retainedGroups) {
    DecodedGeometryProductPlanV1 plan = PackDecodedGeometryProductV1(
        std::move(cooked), &retainedGroups, /*materializePages=*/false);
    if (retainedGroups.size() != plan.groups.size()) {
        throw std::runtime_error("planned Geometry Product lost Group payloads");
    }
    return plan;
}

DecodedGeometryPageV1 MaterializeDecodedGeometryPageV1(
    const DecodedGeometryProductPlanV1& plan,
    const std::vector<SerializedGroupV4>& retainedGroups,
    std::uint32_t pageId) {
    if (pageId >= plan.pages.size()) {
        throw std::runtime_error("decoded page index is out of range");
    }
    const DecodedGeometryPagePlanV1& planned = plan.pages[pageId];
    if (planned.groupCount == 0u) {
        throw std::runtime_error("planned decoded page has no groups");
    }
    const std::uint32_t lastGroup = planned.firstGroup + planned.groupCount - 1u;
    if (lastGroup >= retainedGroups.size()) {
        throw std::runtime_error("planned decoded page references an unknown group");
    }
    DecodedGeometryPageV1 page;
    page.bytes.assign(planned.usedBytes, 0u);
    std::vector<std::uint32_t> identityGroupIds;
    std::vector<std::uint32_t> identityPayloadBytes;
    std::vector<Hash256> identityPayloadDigests;
    identityGroupIds.reserve(planned.groupCount);
    identityPayloadBytes.reserve(planned.groupCount);
    identityPayloadDigests.reserve(planned.groupCount);
    for (std::uint32_t groupId = planned.firstGroup; groupId <= lastGroup; ++groupId) {
        const GeometryGroupDirectoryV4& directory = plan.groups[groupId];
        if (directory.pageId != pageId) {
            throw std::runtime_error("planned decoded page owns a non-contiguous group range");
        }
        const SerializedGroupV4& group = retainedGroups[groupId];
        if (group.bytes.size() != directory.payloadBytes) {
            throw std::runtime_error("retained Group payload bytes do not match the plan");
        }
        const std::uint32_t offset = directory.offsetInDecodedPage;
        if (std::uint64_t(offset) + directory.payloadBytes > page.bytes.size()) {
            throw std::runtime_error("planned Group payload escapes its decoded page");
        }
        std::copy(group.bytes.begin(), group.bytes.end(), page.bytes.begin() + offset);
        identityGroupIds.push_back(groupId);
        identityPayloadBytes.push_back(directory.payloadBytes);
        identityPayloadDigests.push_back(Sha256(group.bytes));
    }
    const std::array<std::uint8_t, 16> identity = ComputeGeometryPageIdentityV1(
        identityGroupIds, identityPayloadBytes, identityPayloadDigests);
    if (identity != planned.decodedHash128) {
        throw std::runtime_error("materialized page identity does not match the plan");
    }
    page.decodedHash128 = identity;
    page.firstGroup = planned.firstGroup;
    page.groupCount = planned.groupCount;
    page.usedBytes = planned.usedBytes;
    page.lodLevel = planned.lodLevel;
    page.bootstrap = planned.bootstrap;
    return page;
}

DecodedGeometryProductV1 AssembleDecodedGeometryProductV1(
    std::vector<CookedAssetV4> cooked) {
    std::vector<SerializedGroupV4> retained;
    DecodedGeometryProductPlanV1 plan = PackDecodedGeometryProductV1(
        std::move(cooked), &retained, /*materializePages=*/true);
    // Materialise every page before `plan` is consumed by the moves below:
    // MaterializeDecodedGeometryPageV1 reads plan.pages and plan.groups, and the
    // monolithic path must not observe a half-moved plan.
    std::vector<DecodedGeometryPageV1> pages;
    pages.reserve(plan.pages.size());
    for (std::uint32_t pageId = 0u; pageId < plan.pages.size(); ++pageId) {
        pages.push_back(
            MaterializeDecodedGeometryPageV1(plan, retained, pageId));
    }
    DecodedGeometryProductV1 product;
    product.controlIndex = std::move(plan.controlIndex);
    product.queryIndex = std::move(plan.queryIndex);
    product.queryPages = std::move(plan.queryPages);
    product.assets = std::move(plan.assets);
    product.roots = std::move(plan.roots);
    product.hierarchy = std::move(plan.hierarchy);
    product.groups = std::move(plan.groups);
    product.formats = std::move(plan.formats);
    product.bootstrapPages = std::move(plan.bootstrapPages);
    product.pages = std::move(pages);
    return product;
}

DecodedGeometryProductPlanV5 PlanDecodedGeometryProductV5(
    std::vector<CookedAssetV5> cooked, const Hash256& recipeHash,
    std::vector<SerializedGroupV4>& retainedGroups) {
    DecodedGeometryProductPlanV5 plan = PackDecodedGeometryProductCore<MeshletHeaderV5, true, DecodedGeometryProductPlanV5>(
        std::move(cooked), &recipeHash, &retainedGroups, /*materializePages=*/false);
    if (retainedGroups.size() != plan.groups.size()) throw std::runtime_error("planned V5 Geometry Product lost Group payloads");
    return plan;
}

DecodedGeometryPageV1 MaterializeDecodedGeometryPageV5(
    const DecodedGeometryProductPlanV5& plan,
    const std::vector<SerializedGroupV4>& retained,
    std::uint32_t pageId) {
    if (pageId >= plan.pages.size()) throw std::runtime_error("decoded V5 page index is out of range");
    const DecodedGeometryPagePlanV1& planned = plan.pages[pageId];
    DecodedGeometryPageV1 page;
    page.bytes.assign(planned.usedBytes, 0u);
    std::vector<std::uint32_t> ids, sizes;
    std::vector<Hash256> digests;
    for (std::uint32_t g = planned.firstGroup; g < planned.firstGroup + planned.groupCount; ++g) {
        const auto& directory = plan.groups.at(g);
        const auto& group = retained.at(g);
        if (directory.pageId != pageId || group.bytes.size() != directory.payloadBytes ||
            std::uint64_t(directory.offsetInDecodedPage) + directory.payloadBytes > page.bytes.size())
            throw std::runtime_error("planned V5 page layout is inconsistent");
        std::copy(group.bytes.begin(), group.bytes.end(), page.bytes.begin() + directory.offsetInDecodedPage);
        ids.push_back(g); sizes.push_back(directory.payloadBytes); digests.push_back(Sha256(group.bytes));
    }
    page.decodedHash128 = ComputeGeometryPageIdentityV1(ids, sizes, digests);
    if (page.decodedHash128 != planned.decodedHash128) throw std::runtime_error("materialized V5 page identity does not match the plan");
    page.firstGroup = planned.firstGroup; page.groupCount = planned.groupCount;
    page.usedBytes = planned.usedBytes; page.lodLevel = planned.lodLevel; page.bootstrap = planned.bootstrap;
    return page;
}

DecodedGeometryProductV5 PackDecodedGeometryProductV5(
    std::vector<CookedAssetV5> cooked, const Hash256& recipeHash) {
    std::vector<SerializedGroupV4> retained;
    DecodedGeometryProductPlanV5 plan = PackDecodedGeometryProductCore<MeshletHeaderV5, true, DecodedGeometryProductPlanV5>(
        std::move(cooked), &recipeHash, &retained, /*materializePages=*/true);
    DecodedGeometryProductV5 product;
    product.pages.reserve(plan.pages.size());
    for (std::uint32_t pageId = 0u; pageId < plan.pages.size(); ++pageId)
        product.pages.push_back(MaterializeDecodedGeometryPageV5(plan, retained, pageId));
    product.controlIndex = std::move(plan.controlIndex);
    product.queryIndex = std::move(plan.queryIndex);
    product.queryPages = std::move(plan.queryPages);
    product.assets = std::move(plan.assets);
    product.roots = std::move(plan.roots);
    product.hierarchy = std::move(plan.hierarchy);
    product.groups = std::move(plan.groups);
    product.formats = std::move(plan.formats);
    product.bootstrapPages = std::move(plan.bootstrapPages);
    return product;
}

}  // namespace eengine::asset
