#pragma once

#include "GeometryCooker.h"

namespace eengine::asset {

// Compiler-only, location-free LOD result. Runtime consumes only OEGPACK6.
inline constexpr std::uint64_t kDefaultCookedDomainCapacityBytes = 512ull * 1024u * 1024u;
// File admission is independent of the process commit limit and Runtime page size.
void WriteCookedGeometryDomain(const std::string& path, const CookedAssetV4& asset,
    std::uint64_t capacityBytes = kDefaultCookedDomainCapacityBytes);
CookedAssetV4 ReadCookedGeometryDomain(const std::string& path,
    std::uint64_t capacityBytes = kDefaultCookedDomainCapacityBytes,
    std::uint64_t offset = 0u, std::uint64_t length = UINT64_MAX);

// P1-2 (OEGPACK 7 domain list): the ABI V5 cooked domain (OELOD005) of the same canonical input,
// written next to the V4 domain by `--pack-format 7 --domain-output`. The V4 domain stays the exact
// leaf source of the mesh SDF; this one is the geometry written into the OEGPACK 7 pack. The reader
// validates the full V5 group/meshlet/vertex layout and rejects trailing bytes.
void WriteCookedGeometryDomainV5(const std::string& path, const CookedAssetV5& asset,
    std::uint64_t capacityBytes = kDefaultCookedDomainCapacityBytes);
CookedAssetV5 ReadCookedGeometryDomainV5(const std::string& path,
    std::uint64_t capacityBytes = kDefaultCookedDomainCapacityBytes,
    std::uint64_t offset = 0u, std::uint64_t length = UINT64_MAX);

}  // namespace eengine::asset
