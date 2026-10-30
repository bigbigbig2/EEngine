#pragma once

#include "GeometryCooker.h"

namespace eengine::asset {

void GenerateCanonicalNormalsV4(MaterialDomain& domain);
void FinalizeCanonicalGeometryAssetV4(CanonicalGeometryAsset& asset);

}  // namespace eengine::asset
