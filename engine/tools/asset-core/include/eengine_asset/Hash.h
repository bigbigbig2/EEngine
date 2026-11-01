#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace eengine::asset {

using Hash256 = std::array<std::uint8_t, 32>;

Hash256 Sha256(const void* bytes, std::size_t size);
Hash256 Sha256(const std::vector<std::uint8_t>& bytes);
Hash256 Sha256(const std::string& text);
std::string Hex(const Hash256& hash);
std::uint32_t Crc32(const void* bytes, std::size_t size);

class Sha256Builder {
public:
    void Add(const void* bytes, std::size_t size);
    void Add(const std::string& text);
    Hash256 Finish() const;

private:
    void Block(const std::uint8_t* bytes);
    std::array<std::uint32_t, 8> state_{0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au,
        0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u};
    std::array<std::uint8_t, 64> block_{};
    std::uint64_t bytes_ = 0u;
    std::size_t used_ = 0u;
};

}  // namespace eengine::asset
