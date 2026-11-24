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

}  // namespace eengine::asset
