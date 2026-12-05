#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <vector>
#include <algorithm>
#include <cstring>
#include <string>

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

extern "C" int image_resample(const uint8_t*, uint32_t, uint32_t, uint8_t*, uint32_t, uint32_t, uint32_t, uint32_t);

namespace {
#ifdef _WIN32
FILE* openNativeFile(const wchar_t* path, const wchar_t* mode) {
    return _wfopen(path, mode);
}
#else
FILE* openNativeFile(const char* path, const char* mode) {
    return std::fopen(path, mode);
}
#endif
}

int main(int argc, char** argv) {
#ifdef _WIN32
    (void)argc;
    (void)argv;
    int wargc = 0;
    LPWSTR* wargv = CommandLineToArgvW(GetCommandLineW(), &wargc);
    if (!wargv) return 2;
    auto freeArgs = [&]() { LocalFree(wargv); };
    if (wargc != 8 || std::wcscmp(wargv[1], L"--chain") != 0) {
        freeArgs();
        return 2;
    }
    uint32_t sw = std::wcstoul(wargv[2], nullptr, 10), sh = std::wcstoul(wargv[3], nullptr, 10);
    const int filterArg = static_cast<int>(std::wcstol(wargv[4], nullptr, 10));
    const int srgbArg = static_cast<int>(std::wcstol(wargv[5], nullptr, 10));
    const wchar_t* inputPath = wargv[6];
    const wchar_t* outputPath = wargv[7];
#else
    auto freeArgs = []() {};
    if (argc != 8 || std::strcmp(argv[1], "--chain") != 0) return 2;
    uint32_t sw = std::strtoul(argv[2], nullptr, 10), sh = std::strtoul(argv[3], nullptr, 10);
    const int filterArg = std::atoi(argv[4]);
    const int srgbArg = std::atoi(argv[5]);
    const char* inputPath = argv[6];
    const char* outputPath = argv[7];
#endif
    if (!sw || !sh || sw > 16384 || sh > 16384) {
        freeArgs();
        return 2;
    }
    std::vector<uint8_t> input(size_t(sw) * sh * 4);
    FILE* file = openNativeFile(inputPath,
#ifdef _WIN32
        L"rb"
#else
        "rb"
#endif
    );
    if (!file) {
        freeArgs();
        return 3;
    }
    const bool valid = std::fread(input.data(), 1, input.size(), file) == input.size() && std::fgetc(file) == EOF;
    std::fclose(file);
    if (!valid) {
        freeArgs();
        return 4;
    }
    file = openNativeFile(outputPath,
#ifdef _WIN32
        L"wb"
#else
        "wb"
#endif
    );
    if (!file) {
        freeArgs();
        return 6;
    }
    while (sw > 1 || sh > 1) {
        const uint32_t dw = std::max(1u, sw / 2u), dh = std::max(1u, sh / 2u);
        std::vector<uint8_t> output(size_t(dw) * dh * 4);
        if (!image_resample(input.data(), sw, sh, output.data(), dw, dh, filterArg, srgbArg)) {
            std::fclose(file);
            freeArgs();
            return 5;
        }
        if (std::fwrite(output.data(), 1, output.size(), file) != output.size()) {
            std::fclose(file);
            freeArgs();
            return 7;
        }
        input.swap(output);
        sw = dw;
        sh = dh;
    }
    const int status = std::fclose(file) == 0 ? 0 : 7;
    freeArgs();
    return status;
}
