// Adapted from NVTT aeddd65f81d36d8cb7b169b469ef25156666077e,
// src/nvimage/FloatImage.cpp::alphaTestCoverage/scaleAlphaToCoverage.
// Copyright (c) 2009-2020 Ignacio Castano; 2007-2009 NVIDIA Corporation.
// MIT; see nvtt-alpha-LICENSE.txt. Full adaptation map: docs/porting/renderer.md.
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <limits>
#include <vector>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

struct Image {
    uint32_t width, height;
    std::vector<uint8_t> rgba;
};

static uint32_t address(int64_t x, uint32_t size, int mode) {
    if (mode == 1) {
        return uint32_t((x % size + size) % size);
    }
    if (mode == 2) {
        const int64_t period = int64_t(size) * 2;
        const int64_t value = (x % period + period) % period;
        return uint32_t(value < size ? value : period - value - 1);
    }
    return uint32_t(std::clamp<int64_t>(x, 0, size - 1));
}

// Integrate the full normalized texture domain, including the half-texel
// boundary cells. Integer quarter-cell weights avoid loss of tiny coverage
// increments on 8K images. The donor's 4x4 bilinear quadrature is retained.
static double coverage(const Image& image, float cutoff, float scale, int wrapU, int wrapV,
                       uint32_t samples = 4, bool quantized = false) {
    uint64_t covered = 0;
    const uint32_t columns = image.width + (wrapU == 1 ? 0 : 1);
    const uint32_t rows = image.height + (wrapV == 1 ? 0 : 1);
    for (uint32_t y = 0; y < rows; ++y) {
        const bool firstY = wrapV != 1 && y == 0;
        const bool lastY = wrapV != 1 && y == image.height;
        const int64_t originY = int64_t(y) - (wrapV == 1 ? 0 : 1);
        const uint32_t y0 = address(originY, image.height, wrapV);
        const uint32_t y1 = address(originY + 1, image.height, wrapV);
        for (uint32_t x = 0; x < columns; ++x) {
            const bool firstX = wrapU != 1 && x == 0;
            const bool lastX = wrapU != 1 && x == image.width;
            const int64_t originX = int64_t(x) - (wrapU == 1 ? 0 : 1);
            const uint32_t x0 = address(originX, image.width, wrapU);
            const uint32_t x1 = address(originX + 1, image.width, wrapU);
            const auto alpha = [&](uint32_t px, uint32_t py) {
                const float value = std::clamp(float(image.rgba[(size_t(py) * image.width + px) * 4 + 3]) / 255.f * scale, 0.f, 1.f);
                return quantized ? std::floor(value * 255.f + .5f) / 255.f : value;
            };
            const float a00 = alpha(x0, y0), a10 = alpha(x1, y0);
            const float a01 = alpha(x0, y1), a11 = alpha(x1, y1);
            const uint64_t weight = uint64_t(firstX || lastX ? 1 : 2) * (firstY || lastY ? 1 : 2);
            // Exact bounds on a convex bilinear combination; no samples dropped.
            if (std::min({a00, a10, a01, a11}) >= cutoff) {
                covered += samples * samples * weight;
                continue;
            }
            if (std::max({a00, a10, a01, a11}) < cutoff) {
                continue;
            }
            for (uint32_t sy = 0; sy < samples; ++sy) {
                const float fy = (firstY ? .5f : 0.f) + (float(sy) + .5f) / float(samples) * (firstY || lastY ? .5f : 1.f);
                for (uint32_t sx = 0; sx < samples; ++sx) {
                    const float fx = (firstX ? .5f : 0.f) + (float(sx) + .5f) / float(samples) * (firstX || lastX ? .5f : 1.f);
                    const float value = a00 * (1 - fx) * (1 - fy) + a10 * fx * (1 - fy) +
                        a01 * (1 - fx) * fy + a11 * fx * fy;
                    if (value >= cutoff) {
                        covered += weight;
                    }
                }
            }
        }
    }
    return double(covered) / (double(image.width) * image.height * 4.0 * samples * samples);
}

static float scaleAlphaToCoverage(const Image& image, double desired, float cutoff, int wrapU, int wrapV) {
    float minimum = 0.f, maximum = 4.f, scale = 1.f, bestScale = 1.f;
    double bestError = std::numeric_limits<double>::max();
    for (int iteration = 0; iteration < 10; ++iteration) {
        const double current = coverage(image, cutoff, scale, wrapU, wrapV);
        const double error = std::abs(current - desired);
        if (error < bestError) {
            bestError = error;
            bestScale = scale;
        }
        if (current < desired) {
            minimum = scale;
        } else if (current > desired) {
            maximum = scale;
        } else {
            break;
        }
        scale = (minimum + maximum) * .5f;
    }
    // Local precision refinement follows the complete donor search. A 4x4
    // estimate can hit its target plateau while bilinear R8 coverage still
    // differs by 1/8. Keep the same bounded scale domain and best-error rule,
    // but verify quantized candidates with 16x16 quadrature before publication.
    minimum = 0.f;
    maximum = 4.f;
    scale = bestScale;
    bestError = std::numeric_limits<double>::max();
    for (int iteration = 0; iteration < 10; ++iteration) {
        const double current = coverage(image, cutoff, scale, wrapU, wrapV, 16, true);
        const double error = std::abs(current - desired);
        if (error < bestError) {
            bestError = error;
            bestScale = scale;
        }
        if (current < desired) {
            minimum = scale;
        } else if (current > desired) {
            maximum = scale;
        } else {
            break;
        }
        scale = (minimum + maximum) * .5f;
    }
    return bestScale;
}

int main(int argc, char** argv) {
    if (argc != 7) {
        return 2;
    }
    const uint32_t width = std::strtoul(argv[1], nullptr, 10);
    const uint32_t height = std::strtoul(argv[2], nullptr, 10);
    const float cutoff = std::strtof(argv[3], nullptr);
    const int wrapU = std::atoi(argv[4]), wrapV = std::atoi(argv[5]);
    const double desired = std::strtod(argv[6], nullptr);
    if (!width || !height || width > 16384 || height > 16384 || !std::isfinite(cutoff) ||
        cutoff < 0 || cutoff > 1 || !std::isfinite(desired) || desired < -1 || desired > 1 ||
        wrapU < 0 || wrapU > 2 || wrapV < 0 || wrapV > 2) {
        return 2;
    }
#ifdef _WIN32
    if (_setmode(_fileno(stdin), _O_BINARY) == -1 || _setmode(_fileno(stdout), _O_BINARY) == -1) {
        std::perror("configuring Alpha coverage streams");
        return 3;
    }
#endif
    Image image{width, height, std::vector<uint8_t>(size_t(width) * height * 4)};
    if (std::fread(image.rgba.data(), 1, image.rgba.size(), stdin) != image.rgba.size() ||
        std::fgetc(stdin) != EOF || std::ferror(stdin)) {
        std::fputs("Alpha coverage input does not match its declared byte length\n", stderr);
        return 4;
    }
    const double before = coverage(image, cutoff, 1.f, wrapU, wrapV, 16);
    const float scale = desired < 0 ? 1.f : scaleAlphaToCoverage(image, desired, cutoff, wrapU, wrapV);
    if (desired >= 0) {
        for (size_t index = 3; index < image.rgba.size(); index += 4) {
            image.rgba[index] = uint8_t(std::floor(std::clamp(float(image.rgba[index]) * scale, 0.f, 255.f) + .5f));
        }
    }
    const double after = desired < 0 ? before : coverage(image, cutoff, 1.f, wrapU, wrapV, 16);
    if (std::fwrite(image.rgba.data(), 1, image.rgba.size(), stdout) != image.rgba.size() || std::fflush(stdout) != 0) {
        std::perror("writing Alpha coverage output");
        return 6;
    }
    std::fprintf(stderr, "{\"before\":%.17g,\"after\":%.17g,\"scale\":%.9g}\n", before, after, scale);
    return 0;
}
