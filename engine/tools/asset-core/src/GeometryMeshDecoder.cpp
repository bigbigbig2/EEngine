#include <cstdint>
#include "meshoptimizer.h"
extern "C" int geometry_zstd_decode(const void*, unsigned, void*, unsigned);
static unsigned char intermediate[524288];

extern "C" int geometry_mesh_zstd_decode(const unsigned char* input, unsigned bytes,
    unsigned char* output, unsigned decoded) {
    if (!input || !output || bytes <= 12 || bytes > 524288 || !decoded || decoded > 524288 || decoded % 4) return -1;
    std::uint32_t fields[3]{};
    for (unsigned field = 0; field < 3; field++)
        for (unsigned byte = 0; byte < 4; byte++) fields[field] |= std::uint32_t(input[field * 4 + byte]) << (byte * 8);
    if (fields[0] != 0x31564d45u || fields[1] != decoded || !fields[2] || fields[2] > sizeof(intermediate)) return -2;
    const auto status = geometry_zstd_decode(input + 12, bytes - 12, intermediate, fields[2]);
    if (status) return status;
    if (meshopt_decodeVertexVersion(intermediate, fields[2]) != 1) return -3;
    return meshopt_decodeVertexBuffer(output, decoded / 4, 4, intermediate, fields[2]);
}
