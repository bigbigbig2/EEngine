// Offline glue only. The simplification algorithm is the repository's pinned
// meshoptimizer implementation; no substitute edge-collapse algorithm lives here.
#include "meshoptimizer.h"
#include <cmath>
#include <cstddef>
#include <cstdint>

#if defined(_WIN32)
#define PINE_EXPORT extern "C" __declspec(dllexport)
#else
#define PINE_EXPORT extern "C"
#endif

PINE_EXPORT std::size_t pine_simplify(unsigned* destination, const unsigned* indices,
    std::size_t index_count, const float* positions, std::size_t vertex_count,
    const float* attributes, std::size_t attribute_count, const float* weights,
    std::size_t target_index_count, float target_error, float* result_error) {
    if (!destination || !indices || !positions || !attributes || !weights || !result_error ||
        !vertex_count || vertex_count > 262144 || !index_count || index_count % 3 ||
        index_count > 3 * 262144 || attribute_count != 5 || target_index_count > index_count ||
        target_index_count % 3 || !std::isfinite(target_error) || target_error < 0) return 0;
    for (std::size_t i = 0; i < index_count; ++i) if (indices[i] >= vertex_count) return 0;
    for (std::size_t i = 0; i < vertex_count * 3; ++i) if (!std::isfinite(positions[i])) return 0;
    for (std::size_t i = 0; i < vertex_count * attribute_count; ++i) if (!std::isfinite(attributes[i])) return 0;
    for (std::size_t i = 0; i < attribute_count; ++i) if (!std::isfinite(weights[i]) || weights[i] < 0) return 0;
    return meshopt_simplifyWithAttributes(destination, indices, index_count, positions, vertex_count,
        3 * sizeof(float), attributes, attribute_count * sizeof(float), weights, attribute_count,
        nullptr, target_index_count, target_error,
        meshopt_SimplifyPreserveFolds | meshopt_SimplifyErrorClamped, result_error);
}
