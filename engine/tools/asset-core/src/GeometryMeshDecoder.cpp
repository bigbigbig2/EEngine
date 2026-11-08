#include "eengine_asset/GeometryMeshTransport.h"
#include "meshoptimizer.h"

extern "C" int geometry_mesh_zstd_decode(const unsigned char* input, unsigned bytes,
    unsigned char* output, unsigned decoded) {
    return eengine::asset::DecodeGeometryMeshTransport(input, bytes, output, decoded) ? 0 : -1;
}

// Once per immutable cluster. Complete donor valence/rotation/remap algorithm.
extern "C" unsigned geometry_provoking_indices(unsigned* destination, unsigned* reorder,
    const unsigned* indices, unsigned triangles, unsigned vertices) {
    if (!destination || !reorder || !indices || !triangles || triangles > 128u ||
        !vertices || vertices > 128u) return 0u;
    for (unsigned i = 0u; i < triangles * 3u; ++i) if (indices[i] >= vertices) return 0u;
    return unsigned(meshopt_generateProvokingIndexBuffer(destination, reorder, indices, triangles * 3u, vertices));
}
