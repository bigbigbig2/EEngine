#pragma once

// Asset block encoding and Geometry Product identity shared by the OEGPACK 6 writer
// (OegPackWriter.cpp) and the OEGPACK 7 writer (OegPackWriterV7.cpp). Moved verbatim from
// OegPackWriter.cpp; V4 output is byte-identical.

#include "eengine_asset/CanonicalGeometry.h"
#include "eengine_asset/OegPackCodec.h"
#include "eengine_asset/OegPackFormat.h"
#include "eengine_asset/GeometryZstd.h"
#include "eengine_asset/GeometryMeshTransport.h"

#include <algorithm>
#include <cstdint>
#include <cstring>
#include <fstream>
#include <stdexcept>
#include <vector>

namespace eengine::asset::pack_detail {

struct EncodedBlock {
    Hash256 blobId{};
    std::uint64_t offset = 0u;
    std::vector<std::uint8_t> encoded;
    std::uint32_t encodedBytes = 0u, decodedBytes = 0u, codec = 0u, checksum = 0u, kind = 0u, logicalId = 0u;
};

/** `meshTransport` = false keeps geometry blocks on raw / Zstd (codec 0 / 1). */
inline EncodedBlock EncodeBlock(const std::vector<std::uint8_t>& decoded, std::uint32_t kind, std::uint32_t id,
                                bool meshTransport = true) {
    EncodedBlock block;
    block.encoded = EncodeGeometryZstd(decoded);
    block.encodedBytes = std::uint32_t(block.encoded.size());
    block.decodedBytes = std::uint32_t(decoded.size());
    block.codec = block.encoded.size() < decoded.size() ? 1u : 0u;
    if (kind == 0u && meshTransport) {
        auto meshlet = EncodeGeometryMeshTransport(decoded);
        if (!meshlet.empty() && meshlet.size() < block.encoded.size()) {
            block.encoded = std::move(meshlet);
            block.encodedBytes = std::uint32_t(block.encoded.size());
            block.codec = 2u;
        }
    }
    block.blobId = Sha256(block.encoded);
    block.checksum = Crc32(block.encoded.data(),block.encoded.size());
    block.kind = kind; block.logicalId = id;
    return block;
}

inline void WriteBlockRecord(std::uint8_t* out, const EncodedBlock& block) {
    std::copy(block.blobId.begin(),block.blobId.end(),out);
    EncodeRecordV4(out+32u,std::uint32_t(block.offset));
    EncodeRecordV4(out+36u,std::uint32_t(block.offset>>32u));
    EncodeRecordV4(out+40u,block.encodedBytes);
    EncodeRecordV4(out+44u,block.decodedBytes);EncodeRecordV4(out+48u,block.codec);
    EncodeRecordV4(out+52u,block.checksum);EncodeRecordV4(out+56u,block.kind);EncodeRecordV4(out+60u,block.logicalId);
}

inline std::uint32_t Word(const std::uint8_t* bytes,std::size_t at) {
    std::uint32_t value;DecodeRecordV4(bytes+at,&value);return value;
}

inline std::vector<std::uint8_t> DecodeBlock(std::ifstream& file, std::uint64_t fileBytes, const std::uint8_t* record,
    std::uint32_t kind,std::uint32_t id,std::uint64_t& cursor,bool decode) {
    const std::uint64_t offset=Word(record,32u)|(std::uint64_t(Word(record,36u))<<32u);
    const auto encoded=Word(record,40u),decoded=Word(record,44u),codec=Word(record,48u);
    if (offset!=cursor || offset>fileBytes || encoded>fileBytes-offset || encoded==0u || encoded>524288u ||
        decoded==0u || decoded>(kind==0u?262144u:524288u) || codec>2u || (codec==0u && encoded!=decoded) ||
        Word(record,56u)!=kind || Word(record,60u)!=id) throw std::runtime_error("Invalid independent asset block extent/identity");
    cursor+=encoded;
    if (!decode) return {};
    std::vector<std::uint8_t> encodedBytes(encoded);
    file.seekg(std::streamoff(offset));
    file.read(reinterpret_cast<char*>(encodedBytes.data()), encoded);
    if (!file) throw std::runtime_error("Short page block read");
    const auto* input=encodedBytes.data();
    const auto digest=Sha256(input,encoded);
    if (!std::equal(digest.begin(),digest.end(),record) || Crc32(input,encoded)!=Word(record,52u))
        throw std::runtime_error("Asset block content identity mismatch");
    std::vector<std::uint8_t> result(decoded);
    if (codec==0u) std::memcpy(result.data(),input,decoded);
    else if (codec==2u) {
        if (!DecodeGeometryMeshTransport(input,encoded,result.data(),decoded))
            throw std::runtime_error("Asset mesh transport decode failed");
    } else {
        if (!IsGeometryZstdFrame(input,encoded,decoded)) throw std::runtime_error("Invalid independent asset Zstd frame");
        const auto count=ZSTD_decompress(result.data(),result.size(),input,encoded);
        if (ZSTD_isError(count) || count!=decoded) throw std::runtime_error("Asset block decode failed");
    }
    return result;
}

/** Same identity for OEGPACK 6 and 7: the V7 header keeps the V4 fields at the same offsets. */
template <typename HeaderT>
Hash256 ProductIdentity(const std::vector<std::uint8_t>& bytes,const HeaderT& h) {
    Sha256Builder hash;hash.Add("EENGINE-GEOMETRY-PRODUCT-V5");
    const std::uint64_t starts[]={h.assetDirectoryOffset,h.rootNodeIndexOffset,h.hierarchyOffset,h.groupDirectoryOffset,
        h.pageDirectoryOffset,h.bootstrapPageOffset,h.vertexFormatOffset,h.querySectionOffset,h.controlSectionOffset};
    const std::uint64_t sizes[]={std::uint64_t(h.assetCount)*128u,std::uint64_t(h.rootNodeIndexCount)*4u,
        std::uint64_t(h.hierarchyNodeCount)*48u,std::uint64_t(h.groupCount)*16u,std::uint64_t(h.pageCount)*32u,
        std::uint64_t(h.bootstrapPageCount)*4u,std::uint64_t(h.vertexFormatCount)*16u,h.querySectionBytes,h.controlSectionBytes};
    hash.Add(h.recipeHash,32u);
    for (std::uint32_t i=0u;i<9u;++i) {
        if (starts[i]>bytes.size() || sizes[i]>bytes.size()-starts[i]) throw std::runtime_error("Product identity range exceeds metadata");
        std::uint8_t record[12];EncodeRecordV4(record,i);EncodeRecordV4(record+4u,std::uint32_t(sizes[i]));EncodeRecordV4(record+8u,std::uint32_t(sizes[i]>>32u));
        hash.Add(record,sizeof(record));const auto digest=Sha256(bytes.data()+starts[i],std::size_t(sizes[i]));hash.Add(digest.data(),digest.size());
    }
    return hash.Finish();
}

}  // namespace eengine::asset::pack_detail
