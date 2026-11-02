#pragma once

#include "GeometryCooker.h"

namespace eengine::asset {

// Compiler-only, location-free LOD result. Runtime consumes only OEGPACK5.
void WriteCookedGeometryDomain(const std::string& path, const CookedAssetV4& asset);
CookedAssetV4 ReadCookedGeometryDomain(const std::string& path);

}  // namespace eengine::asset
