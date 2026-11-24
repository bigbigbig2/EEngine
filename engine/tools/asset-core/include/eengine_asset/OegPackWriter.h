#pragma once

#include "GeometryCooker.h"
#include "OegPackFormat.h"

#include <cstdint>
#include <string>
#include <vector>

namespace eengine::asset {

struct WrittenPackV4 {
    std::string path;
    Hash256 packId{};
    std::vector<std::uint32_t> sourceAssetIndices;
};

struct WriteSceneResultV4 {
    std::string scenePath;
    std::vector<WrittenPackV4> packs;
    CookEvidenceV4 evidence;
};

WriteSceneResultV4 CookAndWriteSceneV4(
    const std::string& inputPath,
    const std::string& outputDirectory,
    const GeometryCookRecipeV4& recipe,
    std::uint64_t targetShardBytes,
    std::uint32_t workerCount,
    GltfImportSelection selection = {},
    // Threads for the mesh SDF (0 = workerCount). Output never depends on it.
    std::uint32_t sdfThreads = 0u);

void ValidateOegPackV4File(const std::string& path, bool verifyPagePayloads);

}  // namespace eengine::asset
