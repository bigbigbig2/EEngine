#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <vector>
#include <algorithm>
#include <cstring>

extern "C" int image_resample(const uint8_t*, uint32_t, uint32_t, uint8_t*, uint32_t, uint32_t, uint32_t, uint32_t);

int main(int argc, char** argv) {
    if (argc != 8 || std::strcmp(argv[1], "--chain") != 0) return 2;
    uint32_t sw = std::strtoul(argv[2], nullptr, 10), sh = std::strtoul(argv[3], nullptr, 10);
    if (!sw || !sh || sw > 16384 || sh > 16384) return 2;
    std::vector<uint8_t> input(size_t(sw) * sh * 4);
    FILE* file = std::fopen(argv[6], "rb");
    if (!file) return 3;
    const bool valid = std::fread(input.data(), 1, input.size(), file) == input.size() && std::fgetc(file) == EOF;
    std::fclose(file);
    if (!valid) return 4;
    file = std::fopen(argv[7], "wb");
    if (!file) return 6;
    while (sw > 1 || sh > 1) {
        const uint32_t dw = std::max(1u, sw / 2u), dh = std::max(1u, sh / 2u);
        std::vector<uint8_t> output(size_t(dw) * dh * 4);
        if (!image_resample(input.data(), sw, sh, output.data(), dw, dh, std::atoi(argv[4]), std::atoi(argv[5]))) {
            std::fclose(file);
            return 5;
        }
        if (std::fwrite(output.data(), 1, output.size(), file) != output.size()) {
            std::fclose(file);
            return 7;
        }
        input.swap(output);
        sw = dw;
        sh = dh;
    }
    return std::fclose(file) == 0 ? 0 : 7;
}
