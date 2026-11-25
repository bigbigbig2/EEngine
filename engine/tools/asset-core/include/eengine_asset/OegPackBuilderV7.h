#pragma once
// M2-1c-i: OEGPACK 7 builder without windows.h or filesystem access, so it compiles for the Web
// cooker WASM. The native WritePackV7 drives the same core through a file sink (bounded memory,
// streamed pages) and only adds the atomic commit and validation; BuildOegPackV7Bytes drives it
// through an in-memory sink. Both produce identical bytes for identical inputs.

#include "GeometryCooker.h"
#include "OegPackFormat.h"
#include "VegetationFormat.h"

#include <cstddef>
#include <cstdint>
#include <vector>

namespace eengine::asset {

struct VegetationPackInputV7;

struct BuiltOegPackV7 {
    std::vector<std::uint8_t> bytes;  // the complete file (empty when built through a custom sink)
    Hash256 packId{};                 // packContentHash
    std::uint64_t fileBytes = 0u;
    std::uint64_t pageBlobOffset = 0u;
    std::uint64_t firstFrameEnd = 0u;
    std::uint32_t bootstrapPageCount = 0u;
};

/** Output of the core: data is appended in file order, then the metadata prefix is overwritten once. */
class OegPackSinkV7 {
public:
    virtual ~OegPackSinkV7() = default;
    virtual void Append(const std::uint8_t* data, std::size_t size) = 0;
    virtual void WritePrefix(const std::uint8_t* data, std::size_t size) = 0;
};

BuiltOegPackV7 BuildOegPackV7(std::vector<CookedAssetV5> assets, const Hash256& productRecipeHash,
                              const VegetationPackInputV7& vegetation, std::uint32_t workerCount,
                              OegPackSinkV7& sink);

/** Pure in-memory build; byte-identical to the file WritePackV7 commits for the same inputs. */
BuiltOegPackV7 BuildOegPackV7Bytes(std::vector<CookedAssetV5> assets, const Hash256& productRecipeHash,
                                   const VegetationPackInputV7& vegetation, std::uint32_t workerCount);

}  // namespace eengine::asset
