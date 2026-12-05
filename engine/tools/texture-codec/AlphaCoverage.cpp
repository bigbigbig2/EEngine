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
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <shellapi.h>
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
#ifdef _WIN32
    (void)argc;
    (void)argv;
    int wargc = 0;
    LPWSTR* wargv = CommandLineToArgvW(GetCommandLineW(), &wargc);
    if (!wargv) return 2;
    auto freeArgs = [&]() { LocalFree(wargv); };
    if (wargc != 9) {
        freeArgs();
        return 2;
    }
    const uint32_t width = std::wcstoul(wargv[1], nullptr, 10);
    const uint32_t height = std::wcstoul(wargv[2], nullptr, 10);
    const float cutoff = std::wcstof(wargv[3], nullptr);
    const int wrapU = static_cast<int>(std::wcstol(wargv[4], nullptr, 10));
    const int wrapV = static_cast<int>(std::wcstol(wargv[5], nullptr, 10));
    const double desired = std::wcstod(wargv[6], nullptr);
    const wchar_t* inputPath = wargv[7];
    const wchar_t* outputPath = wargv[8];
#else
    auto freeArgs = []() {};
    if (argc != 9) {
        return 2;
    }
    const uint32_t width = std::strtoul(argv[1], nullptr, 10);
    const uint32_t height = std::strtoul(argv[2], nullptr, 10);
    const float cutoff = std::strtof(argv[3], nullptr);
    const int wrapU = std::atoi(argv[4]), wrapV = std::atoi(argv[5]);
    const double desired = std::strtod(argv[6], nullptr);
    const char* inputPath = argv[7];
    const char* outputPath = argv[8];
#endif
    if (!width || !height || width > 16384 || height > 16384 || !std::isfinite(cutoff) ||
        cutoff < 0 || cutoff > 1 || !std::isfinite(desired) || desired < -1 || desired > 1 ||
        wrapU < 0 || wrapU > 2 || wrapV < 0 || wrapV > 2) {
        freeArgs();
        return 2;
    }
    Image image{width, height, std::vector<uint8_t>(size_t(width) * height * 4)};
#ifdef _WIN32
    FILE* input = _wfopen(inputPath, L"rb");
#else
    FILE* input = std::fopen(inputPath, "rb");
#endif
    if (!input) {
        freeArgs();
        return 3;
    }
    const bool valid = std::fread(image.rgba.data(), 1, image.rgba.size(), input) == image.rgba.size() && std::fgetc(input) == EOF;
    std::fclose(input);
    if (!valid) {
        freeArgs();
        return 4;
    }
    const double before = coverage(image, cutoff, 1.f, wrapU, wrapV, 16);
    const float scale = desired < 0 ? 1.f : scaleAlphaToCoverage(image, desired, cutoff, wrapU, wrapV);
    for (size_t index = 3; index < image.rgba.size(); index += 4) {
        image.rgba[index] = uint8_t(std::floor(std::clamp(float(image.rgba[index]) * scale, 0.f, 255.f) + .5f));
    }
    const double after = coverage(image, cutoff, 1.f, wrapU, wrapV, 16);
    if (desired >= 0) {
#ifdef _WIN32
        FILE* output = _wfopen(outputPath, L"wb");
#else
        FILE* output = std::fopen(outputPath, "wb");
#endif
        if (!output) {
            freeArgs();
            return 5;
        }
        const bool written = std::fwrite(image.rgba.data(), 1, image.rgba.size(), output) == image.rgba.size();
        if (std::fclose(output) != 0 || !written) {
            freeArgs();
            return 6;
        }
    }
    std::printf("{\"before\":%.17g,\"after\":%.17g,\"scale\":%.9g}\n", before, after, scale);
    freeArgs();
    return 0;
}
