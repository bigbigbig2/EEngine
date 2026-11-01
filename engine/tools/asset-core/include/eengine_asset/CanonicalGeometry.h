#pragma once

#include "GeometryCooker.h"

namespace eengine::asset {

void GenerateCanonicalNormalsV4(MaterialDomain& domain);
void FinalizeCanonicalGeometryAssetV4(CanonicalGeometryAsset& asset);
/** Compiler intermediate: one finalized prototype, no placement/material ID. */
void WriteCanonicalPrototype(const std::string& path, const CanonicalGeometryAsset& asset);
CanonicalGeometryAsset ReadCanonicalPrototype(const std::string& path);

}  // namespace eengine::asset
