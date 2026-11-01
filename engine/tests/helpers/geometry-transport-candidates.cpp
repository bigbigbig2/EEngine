// Test-only complete upstream kernels. No candidate codec is registered here.
#include <fstream>
#include <iostream>
#include <vector>
#include <cstring>
#include <chrono>
#include <numeric>
#include "meshoptimizer.h"
#include "eengine_asset/GeometryZstd.h"
#include "nv-arithmetic.h"

using Bytes = std::vector<unsigned char>;
using Clock = std::chrono::steady_clock;
static void append(Bytes& out, const void* data, size_t bytes) {
    auto p = static_cast<const unsigned char*>(data);
    out.insert(out.end(), p, p + bytes);
}
static Bytes arithmetic(const Bytes& raw) {
    Bytes result;
    for (size_t at = 0; at < raw.size(); at += 1024) {
        const size_t size = std::min(size_t(1024), raw.size() - at), count = size / 4;
        std::vector<uint32_t> input(count), indices(count);
        std::memcpy(input.data(), raw.data() + at, size);
        std::iota(indices.begin(), indices.end(), 0u);
        compression::ArithmeticCompressor<uint32_t, 1> encoder;
        encoder.registerVertices(count, indices.data(), count, input.data(), 1);
        const size_t encoded = encoder.getOutputByteSize();
        const uint32_t header = encoded < size ? uint32_t(encoded) : 0;
        append(result, &header, 4);
        if (header) {
            std::vector<uint32_t> words(encoded / 4);
            encoder.beginOutput(encoded, words.data());
            encoder.outputVertices(count, indices.data(), count, input.data(), 1);
            compression::ArithmeticDeCompressor<uint32_t, 1> decoder;
            decoder.init(encoded, words.data());
            std::vector<uint32_t> restored(count);
            if (decoder.readVertices(count, restored.data(), 1) != encoded || restored != input)
                throw std::runtime_error("NVIDIA byte-exact oracle failed");
            append(result, words.data(), encoded);
        } else append(result, input.data(), size);
    }
    return result;
}
int main(int argc, char** argv) {
    try {
        if (argc != 2) return 2;
        std::ifstream list(argv[1]);
        std::string path;
        while (std::getline(list, path)) {
            std::ifstream file(path, std::ios::binary);
            Bytes raw((std::istreambuf_iterator<char>(file)), {});
            if (raw.empty() || raw.size() % 4) throw std::runtime_error("unaligned candidate input");
            const auto baseline = eengine::asset::EncodeGeometryZstd(raw);
            std::cout << path << '\t' << raw.size() << '\t' << baseline.size();
            for (size_t stride : {4u, 16u}) {
                Bytes padded = raw;
                padded.resize((raw.size() + stride - 1) / stride * stride);
                const size_t count = padded.size() / stride;
                Bytes encoded(meshopt_encodeVertexBufferBound(count, stride));
                const auto size = meshopt_encodeVertexBufferLevel(encoded.data(), encoded.size(), padded.data(), count, stride, 3, 1);
                if (!size) throw std::runtime_error("meshoptimizer encoding failed");
                encoded.resize(size);
                { std::ofstream file(path + ".mesh" + std::to_string(stride), std::ios::binary);
                  file.write(reinterpret_cast<const char*>(encoded.data()), encoded.size()); }
                Bytes restored(padded.size());
                const auto start = Clock::now();
                for (int repeat = 0; repeat < 8; repeat++)
                    if (meshopt_decodeVertexBuffer(restored.data(), count, stride, encoded.data(), encoded.size()))
                        throw std::runtime_error("meshoptimizer decoding failed");
                if (restored != padded) throw std::runtime_error("meshoptimizer byte-exact failed");
                const auto ns = std::chrono::duration_cast<std::chrono::nanoseconds>(Clock::now() - start).count() / 8;
                // 12-byte wrapper: original extent, intermediate extent, stride/version.
                const auto packed = encoded.size() <= 524288 ? eengine::asset::EncodeGeometryZstd(encoded) : encoded;
                std::cout << '\t' << size + 12 << '\t' << packed.size() + 12 << '\t' << ns;
            }
            const auto nv = arithmetic(raw);
            { std::ofstream file(path + ".nv", std::ios::binary);
              file.write(reinterpret_cast<const char*>(nv.data()), nv.size()); }
            const auto packed = nv.size() <= 524288 ? eengine::asset::EncodeGeometryZstd(nv) : nv;
            std::cout << '\t' << nv.size() << '\t' << packed.size() << '\n';
        }
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
