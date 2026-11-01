#include "eengine_asset/GeometryMeshTransport.h"
#include <fstream>
#include <iostream>
#include <random>

int main(int argc, char** argv) {
    try {
        if (argc != 2) return 2;
        std::vector<unsigned char> raw(262144);
        const std::uint32_t special[] = {0,0x80000000,1,0x80000001,0x7f7fffff,0xff7fffff,0x7f800000,0xff800000,0x7fc00001,0xffc00102};
        std::mt19937 random(91);
        for (std::size_t word = 0; word < raw.size() / 4; word++) {
            const auto value = word % 3 ? std::uint32_t(random() & 0xffff) : special[word % 10];
            std::memcpy(raw.data() + word * 4, &value, 4);
        }
        const auto encoded = eengine::asset::EncodeGeometryMeshTransport(raw);
        std::vector<unsigned char> restored(raw.size());
        if (encoded.empty() || !eengine::asset::DecodeGeometryMeshTransport(encoded.data(), encoded.size(), restored.data(), restored.size()) || restored != raw)
            throw std::runtime_error("native exact mesh transport failed");
        for (std::size_t at : {0u,4u,8u,12u}) {
            auto corrupt = encoded; corrupt[at] ^= 128;
            if (eengine::asset::DecodeGeometryMeshTransport(corrupt.data(), corrupt.size(), restored.data(), raw.size()))
                throw std::runtime_error("native malformed header accepted");
        }
        for (auto size : {0u,1u,11u,unsigned(encoded.size()-1)})
            if (eengine::asset::DecodeGeometryMeshTransport(encoded.data(), size, restored.data(), raw.size()))
                throw std::runtime_error("native truncated input accepted");
        std::ofstream(std::string(argv[1]) + "/mesh-raw.bin", std::ios::binary).write(reinterpret_cast<const char*>(raw.data()), raw.size());
        std::ofstream(std::string(argv[1]) + "/mesh-encoded.bin", std::ios::binary).write(reinterpret_cast<const char*>(encoded.data()), encoded.size());
        std::cout << "Native exact mesh transport and malformed cases passed\n";
    } catch (const std::exception& error) { std::cerr << error.what(); return 1; }
}
