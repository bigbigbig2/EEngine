#include <vector>
#include <cstring>
#include "meshoptimizer.h"
#include "nv-arithmetic.h"

extern "C" int candidate_mesh_decode(const unsigned char* input, size_t bytes,
    unsigned char* output, size_t decoded, size_t stride) {
    if (!input || !output || !bytes || bytes > 524288 || !decoded || decoded > 524288 ||
        (stride != 4 && stride != 16) || decoded % stride) return 1;
    return meshopt_decodeVertexBuffer(output, decoded / stride, stride, input, bytes);
}

extern "C" int candidate_nv_decode(const unsigned char* input, size_t bytes,
    unsigned char* output, size_t decoded) {
    if (!input || !output || !decoded || decoded > 524288 || decoded % 4 || bytes > 528384) return 1;
    size_t cursor = 0;
    for (size_t at = 0; at < decoded; at += 1024) {
        if (bytes - cursor < 4) return 2;
        uint32_t header;
        std::memcpy(&header, input + cursor, 4);
        cursor += 4;
        const size_t size = std::min(size_t(1024), decoded - at), count = size / 4;
        if (!header) {
            if (size > bytes - cursor) return 3;
            std::memcpy(output + at, input + cursor, size);
            cursor += size;
        } else {
            // Validate the entire untrusted bit domain before upstream's asserted reader.
            if (header < 8 || header >= size || header % 4 || header > bytes - cursor) return 4;
            uint16_t shift, precision;
            std::memcpy(&shift, input + cursor, 2);
            std::memcpy(&precision, input + cursor + 2, 2);
            if (shift > 31 || precision > 31 || shift + precision + 1 > 32 ||
                header != 4 * ((64 + count * (precision + 1) + 31) / 32)) return 5;
            std::vector<uint32_t> words(header / 4), restored(count);
            std::memcpy(words.data(), input + cursor, header);
            compression::ArithmeticDeCompressor<uint32_t, 1> decoder;
            decoder.init(header, words.data());
            if (decoder.readVertices(count, restored.data(), 1) != header) return 6;
            std::memcpy(output + at, restored.data(), size);
            cursor += header;
        }
    }
    return cursor == bytes ? 0 : 7;
}
