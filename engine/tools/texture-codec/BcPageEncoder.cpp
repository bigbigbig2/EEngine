#include "bc7decomp.h"
#include "bc7e_ispc.h"
#include "eengine_asset/GeometryZstd.h"
#include "eengine_asset/Hash.h"
#include "ert.h"
#define RGBCX_IMPLEMENTATION
#include "rgbcx.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <unordered_set>
#include <unordered_map>
#include <vector>

#ifdef _WIN32
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0601
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <shellapi.h>
#ifndef WC_ERR_INVALID_CHARS
#define WC_ERR_INVALID_CHARS 0x00000080u
#endif
#else
#include <unistd.h>
#endif

namespace {

constexpr std::uint32_t kJobMagic = 0x424a4342u;
constexpr std::uint32_t kResultMagic = 0x53524342u;
constexpr std::uint32_t kPageInterior = 128u;
constexpr std::uint32_t kPageGutter = 8u;
constexpr std::uint32_t kPageSize = kPageInterior + 2u * kPageGutter;
constexpr std::uint32_t kBlocksPerAxis = kPageSize / 4u;
constexpr std::uint32_t kBlocksPerPage = kBlocksPerAxis * kBlocksPerAxis;

constexpr std::uint32_t kTailOrigins[7][2] = {
    {0u, 0u},
    {80u, 0u},
    {0u, 80u},
    {32u, 80u},
    {56u, 80u},
    {76u, 80u},
    {96u, 80u},
};

enum class TargetFormat : std::uint8_t {
    Bc7Rgb = 0,
    Bc7Rgba = 1,
    Bc5Rg = 2,
    Bc4R = 3,
    R8 = 4,
};

enum class AddressMode : std::uint8_t {
    Clamp = 0,
    Repeat = 1,
    Mirror = 2,
};

struct MipInput {
    std::uint32_t width = 0;
    std::uint32_t height = 0;
    std::vector<std::uint8_t> rgba;
};

struct JobSpec {
    std::uint32_t width = 0;
    std::uint32_t height = 0;
    std::uint32_t mipCount = 0;
    std::uint32_t tailFirst = 0;
    TargetFormat target = TargetFormat::Bc7Rgb;
    AddressMode addressU = AddressMode::Clamp;
    AddressMode addressV = AddressMode::Clamp;
    std::uint8_t uber = 4;
    float lambda = 1.0f;
    std::uint32_t lookbackBytes = 128;
    std::uint32_t threads = 0;
    std::uint8_t perceptual = 0;
    std::uint8_t zstdLevel = 9;
    std::int32_t constants[4] = {-1, -1, -1, -1};
    std::vector<MipInput> mips;
};

struct PageJob {
    std::uint16_t mip = 0;
    std::uint16_t x = 0;
    std::uint16_t y = 0;
    bool tail = false;
};

struct PageOutput {
    std::uint16_t mip = 0;
    std::uint16_t x = 0;
    std::uint16_t y = 0;
    std::uint8_t codec = 2;
    std::uint8_t reserved = 0;
    std::uint32_t bytes = 0;
    std::uint32_t decodedBytes = 0;
    std::uint64_t offset = 0;
    eengine::asset::Hash256 sha256{};
};

#ifdef _WIN32
std::wstring Utf8ToWide(const std::string& text) {
    if (text.empty()) return {};
    const int needed = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), int(text.size()), nullptr, 0);
    if (needed <= 0) throw std::runtime_error("Invalid UTF-8 path");
    std::wstring wide(static_cast<std::size_t>(needed), L'\0');
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), int(text.size()), wide.data(), needed);
    return wide;
}

std::string WideToUtf8(const std::wstring& wide) {
    if (wide.empty()) return {};
    const int needed = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, wide.data(), int(wide.size()), nullptr, 0, nullptr, nullptr);
    if (needed <= 0) throw std::runtime_error("Invalid UTF-16 command line argument");
    std::string utf8(static_cast<std::size_t>(needed), '\0');
    WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, wide.data(), int(wide.size()), utf8.data(), needed, nullptr, nullptr);
    return utf8;
}

std::vector<std::string> GetUtf8Args() {
    int argc = 0;
    LPWSTR* argvW = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (!argvW) throw std::runtime_error("CommandLineToArgvW failed");
    std::vector<std::string> args;
    args.reserve(static_cast<std::size_t>(argc));
    for (int i = 0; i < argc; ++i) {
        args.push_back(WideToUtf8(argvW[i]));
    }
    LocalFree(argvW);
    return args;
}

FILE* OpenReadBinary(const std::string& path) {
    return _wfopen(Utf8ToWide(path).c_str(), L"rb");
}

FILE* OpenWriteBinary(const std::string& path) {
    return _wfopen(Utf8ToWide(path).c_str(), L"wb");
}

void AtomicReplaceFile(const std::string& tempPath, const std::string& finalPath) {
    const std::wstring wTemp = Utf8ToWide(tempPath);
    const std::wstring wFinal = Utf8ToWide(finalPath);
    if (!MoveFileExW(wTemp.c_str(), wFinal.c_str(), MOVEFILE_REPLACE_EXISTING)) {
        DeleteFileW(wTemp.c_str());
        throw std::runtime_error("MoveFileExW failed writing " + finalPath);
    }
}
#else
FILE* OpenReadBinary(const std::string& path) { return std::fopen(path.c_str(), "rb"); }
FILE* OpenWriteBinary(const std::string& path) { return std::fopen(path.c_str(), "wb"); }
void AtomicReplaceFile(const std::string& tempPath, const std::string& finalPath) {
    if (std::rename(tempPath.c_str(), finalPath.c_str()) != 0) {
        std::remove(tempPath.c_str());
        throw std::runtime_error("rename failed writing " + finalPath);
    }
}
#endif

struct ScopedFile {
    FILE* handle = nullptr;
    explicit ScopedFile(FILE* f) : handle(f) {}
    ~ScopedFile() {
        if (handle) std::fclose(handle);
    }
    ScopedFile(const ScopedFile&) = delete;
    ScopedFile& operator=(const ScopedFile&) = delete;
};

void ReadExact(FILE* file, void* dst, std::size_t bytes) {
    if (bytes == 0u) return;
    if (std::fread(dst, 1, bytes, file) != bytes) {
        throw std::runtime_error("Unexpected EOF reading binary input");
    }
}

void WriteExact(FILE* file, const void* src, std::size_t bytes) {
    if (bytes == 0u) return;
    if (std::fwrite(src, 1, bytes, file) != bytes) {
        throw std::runtime_error("Short write writing binary output");
    }
}

std::uint32_t ReadU32(const std::uint8_t* p) {
    return std::uint32_t(p[0]) | (std::uint32_t(p[1]) << 8u) |
           (std::uint32_t(p[2]) << 16u) | (std::uint32_t(p[3]) << 24u);
}

std::int32_t ReadI32(const std::uint8_t* p) {
    const std::uint32_t v = ReadU32(p);
    std::int32_t out = 0;
    std::memcpy(&out, &v, sizeof(out));
    return out;
}

std::uint64_t ReadU64(const std::uint8_t* p) {
    return std::uint64_t(ReadU32(p)) | (std::uint64_t(ReadU32(p + 4u)) << 32u);
}

float ReadF32(const std::uint8_t* p) {
    const std::uint32_t v = ReadU32(p);
    float out = 0.0f;
    std::memcpy(&out, &v, sizeof(out));
    return out;
}

void WriteU16(std::uint8_t* p, std::uint16_t v) {
    p[0] = std::uint8_t(v & 0xffu);
    p[1] = std::uint8_t(v >> 8u);
}

void WriteU32(std::uint8_t* p, std::uint32_t v) {
    p[0] = std::uint8_t(v & 0xffu);
    p[1] = std::uint8_t((v >> 8u) & 0xffu);
    p[2] = std::uint8_t((v >> 16u) & 0xffu);
    p[3] = std::uint8_t(v >> 24u);
}

void WriteF64(std::uint8_t* p, double v) {
    std::uint64_t bits = 0;
    std::memcpy(&bits, &v, sizeof(bits));
    WriteU32(p, static_cast<std::uint32_t>(bits & 0xffffffffu));
    WriteU32(p + 4u, static_cast<std::uint32_t>(bits >> 32u));
}

std::string JoinPath(const std::string& dir, const std::string& file) {
    if (dir.empty()) return file;
    const char tail = dir.back();
    if (tail == '/' || tail == '\\') return dir + file;
    return dir + "/" + file;
}

JobSpec LoadJob(const std::string& jobPath) {
    ScopedFile f(OpenReadBinary(jobPath));
    if (!f.handle) throw std::runtime_error("Cannot open job file: " + jobPath);
    std::uint8_t hdr[60]{};
    ReadExact(f.handle, hdr, sizeof(hdr));
    if (ReadU32(hdr) != kJobMagic || ReadU32(hdr + 4u) != 1u) {
        throw std::runtime_error("Unsupported BcPageEncoder job header");
    }
    JobSpec spec;
    spec.width = ReadU32(hdr + 8u);
    spec.height = ReadU32(hdr + 12u);
    spec.mipCount = ReadU32(hdr + 16u);
    spec.tailFirst = ReadU32(hdr + 20u);
    if (hdr[24] > 4u || hdr[25] > 2u || hdr[26] > 2u || hdr[27] > 6u) {
        throw std::runtime_error("Invalid target/address/uber parameter");
    }
    spec.target = static_cast<TargetFormat>(hdr[24]);
    spec.addressU = static_cast<AddressMode>(hdr[25]);
    spec.addressV = static_cast<AddressMode>(hdr[26]);
    spec.uber = hdr[27];
    spec.lambda = ReadF32(hdr + 28u);
    spec.lookbackBytes = ReadU32(hdr + 32u);
    spec.threads = ReadU32(hdr + 36u);
    spec.perceptual = hdr[40];
    spec.zstdLevel = hdr[41] == 0u ? 9u : hdr[41];
    if (spec.zstdLevel != 255u && (spec.zstdLevel < 1u || spec.zstdLevel > 19u)) {
        throw std::runtime_error("Invalid Zstd compression level");
    }
    for (int i = 0; i < 4; ++i) {
        spec.constants[i] = ReadI32(hdr + 44u + i * 4u);
    }
    if (spec.width < 1u || spec.width > 65536u || spec.height < 1u || spec.height > 65536u ||
        spec.mipCount < 1u || spec.mipCount > 17u || spec.tailFirst >= spec.mipCount ||
        spec.mipCount - spec.tailFirst > 7u || !std::isfinite(spec.lambda) || spec.lambda < 0.0f) {
        throw std::runtime_error("Job dimensions/mips/lambda out of bounds");
    }

    struct MipDesc {
        std::uint32_t width;
        std::uint32_t height;
        std::uint64_t offset;
        std::string path;
    };
    std::vector<MipDesc> descs(spec.mipCount);
    for (std::uint32_t m = 0; m < spec.mipCount; ++m) {
        std::uint8_t mh[20]{};
        ReadExact(f.handle, mh, sizeof(mh));
        const std::uint32_t mw = ReadU32(mh);
        const std::uint32_t mhPx = ReadU32(mh + 4u);
        const std::uint64_t offset = ReadU64(mh + 8u);
        const std::uint32_t pathLen = ReadU32(mh + 16u);
        if (pathLen == 0u || pathLen > 32768u) throw std::runtime_error("Invalid mip path length");
        std::string path(pathLen, '\0');
        ReadExact(f.handle, path.data(), pathLen);
        const std::uint32_t expW = std::max(1u, spec.width >> m);
        const std::uint32_t expH = std::max(1u, spec.height >> m);
        if (mw != expW || mhPx != expH) throw std::runtime_error("Mip dimensions differ from logical chain");
        descs[m] = {mw, mhPx, offset, std::move(path)};
    }

    spec.mips.resize(spec.mipCount);
    std::string openPath;
    FILE* openMip = nullptr;
    struct Guard {
        FILE*& handle;
        ~Guard() {
            if (handle) std::fclose(handle);
        }
    } mipGuard{openMip};

    for (std::uint32_t m = 0; m < spec.mipCount; ++m) {
        const auto& desc = descs[m];
        if (desc.path != openPath) {
            if (openMip) {
                std::fclose(openMip);
                openMip = nullptr;
            }
            openMip = OpenReadBinary(desc.path);
            if (!openMip) throw std::runtime_error("Cannot open mip input: " + desc.path);
            openPath = desc.path;
        }
#ifdef _WIN32
        if (_fseeki64(openMip, static_cast<long long>(desc.offset), SEEK_SET) != 0) {
            throw std::runtime_error("Seek failed in mip input");
        }
#else
        if (fseeko(openMip, static_cast<off_t>(desc.offset), SEEK_SET) != 0) {
            throw std::runtime_error("Seek failed in mip input");
        }
#endif
        const std::size_t bytes = static_cast<std::size_t>(desc.width) * desc.height * 4u;
        spec.mips[m].width = desc.width;
        spec.mips[m].height = desc.height;
        spec.mips[m].rgba.resize(bytes);
        ReadExact(openMip, spec.mips[m].rgba.data(), bytes);
    }
    return spec;
}

inline std::uint32_t AddressedCoord(std::int32_t value, std::uint32_t size, AddressMode mode) {
    if (mode == AddressMode::Clamp) {
        if (value <= 0) return 0u;
        if (static_cast<std::uint32_t>(value) >= size) return size - 1u;
        return static_cast<std::uint32_t>(value);
    }
    const std::int32_t s = static_cast<std::int32_t>(size);
    const std::int32_t period = (mode == AddressMode::Repeat) ? s : s * 2;
    std::int32_t wrapped = value % period;
    if (wrapped < 0) wrapped += period;
    return static_cast<std::uint32_t>(wrapped < s ? wrapped : period - 1 - wrapped);
}

inline void SampleMipTexel(
    const MipInput& mip,
    std::int32_t x,
    std::int32_t y,
    AddressMode addrU,
    AddressMode addrV,
    const std::int32_t constants[4],
    std::uint8_t out[4]) {
    const std::uint32_t sx = AddressedCoord(x, mip.width, addrU);
    const std::uint32_t sy = AddressedCoord(y, mip.height, addrV);
    const std::size_t offset = (static_cast<std::size_t>(sy) * mip.width + sx) * 4u;
    for (int c = 0; c < 4; ++c) {
        out[c] = constants[c] >= 0 ? static_cast<std::uint8_t>(constants[c]) : mip.rgba[offset + c];
    }
}

void ExtractPageRgba(const JobSpec& spec, const PageJob& job, std::uint8_t outRgba[kPageSize * kPageSize * 4u]) {
    if (!job.tail) {
        const MipInput& mip = spec.mips[job.mip];
        const std::int32_t originX = static_cast<std::int32_t>(job.x) - static_cast<std::int32_t>(kPageGutter);
        const std::int32_t originY = static_cast<std::int32_t>(job.y) - static_cast<std::int32_t>(kPageGutter);
        for (std::uint32_t dy = 0; dy < kPageSize; ++dy) {
            for (std::uint32_t dx = 0; dx < kPageSize; ++dx) {
                SampleMipTexel(
                    mip,
                    originX + static_cast<std::int32_t>(dx),
                    originY + static_cast<std::int32_t>(dy),
                    spec.addressU,
                    spec.addressV,
                    spec.constants,
                    outRgba + (dy * kPageSize + dx) * 4u);
            }
        }
        return;
    }

    std::memset(outRgba, 0, kPageSize * kPageSize * 4u);
    for (std::uint32_t m = spec.tailFirst; m < spec.mipCount; ++m) {
        const MipInput& mip = spec.mips[m];
        const std::uint32_t ox = kTailOrigins[m - spec.tailFirst][0];
        const std::uint32_t oy = kTailOrigins[m - spec.tailFirst][1];
        const std::uint32_t pw = ((mip.width + 16u + 3u) / 4u) * 4u;
        const std::uint32_t ph = ((mip.height + 16u + 3u) / 4u) * 4u;
        for (std::uint32_t dy = 0; dy < ph; ++dy) {
            for (std::uint32_t dx = 0; dx < pw; ++dx) {
                SampleMipTexel(
                    mip,
                    static_cast<std::int32_t>(dx) - static_cast<std::int32_t>(kPageGutter),
                    static_cast<std::int32_t>(dy) - static_cast<std::int32_t>(kPageGutter),
                    spec.addressU,
                    spec.addressV,
                    spec.constants,
                    outRgba + ((oy + dy) * kPageSize + (ox + dx)) * 4u);
            }
        }
    }
}

// Faithful local port of rdo_bc::compute_block_mse_scales (rdo_bc_encoder.cpp:29-148)
// operating over block-aligned 144x144 (36x36 blocks) without lodepng/utils.cpp.
std::vector<float> ComputeBlockMseScales(const ert::color_rgba* blockPixels) {
    constexpr float kUltrasmoothStdDevThreshold = 2.9f;
    constexpr float kDarkThreshold = 13.0f;
    constexpr float kBrightThreshold = 222.0f;
    constexpr float kUltrasmoothBlockMseScale = 120.0f;
    constexpr std::uint32_t kMinRegionBlocks = 64u;

    std::array<std::uint8_t, kBlocksPerPage> vis{};
    for (std::uint32_t by = 0; by < kBlocksPerAxis; ++by) {
        for (std::uint32_t bx = 0; bx < kBlocksPerAxis; ++bx) {
            const ert::color_rgba* blk = blockPixels + (by * kBlocksPerAxis + bx) * 16u;
            std::uint32_t lumaSum = 0;
            std::uint64_t compSum[3]{};
            std::uint64_t compSum2[3]{};
            for (std::uint32_t i = 0; i < 16u; ++i) {
                const int luma = (13938u * blk[i].m_c[0] + 46869u * blk[i].m_c[1] + 4729u * blk[i].m_c[2] + 32768u) >> 16u;
                lumaSum += static_cast<std::uint32_t>(luma);
                for (int c = 0; c < 3; ++c) {
                    const std::uint32_t v = blk[i].m_c[c];
                    compSum[c] += v;
                    compSum2[c] += v * v;
                }
            }
            float maxStdDev = 0.0f;
            for (int c = 0; c < 3; ++c) {
                const float stdDev = std::sqrt(static_cast<float>(16ull * compSum2[c] - compSum[c] * compSum[c])) / 16.0f;
                maxStdDev = std::max(maxStdDev, stdDev);
            }
            float yl = std::clamp(maxStdDev / kUltrasmoothStdDevThreshold, 0.0f, 1.0f);
            yl *= yl;
            const float yAvg = static_cast<float>(lumaSum) / 16.0f;
            if (yAvg < kDarkThreshold || yAvg >= kBrightThreshold) {
                yl = 1.0f;
            }
            const int k = std::min<int>(static_cast<int>(yl * 255.0f + 0.5f), 255);
            vis[by * kBlocksPerAxis + bx] = static_cast<std::uint8_t>(k);
        }
    }

    {
        std::array<std::uint8_t, kBlocksPerPage> next = vis;
        for (int y = 0; y < static_cast<int>(kBlocksPerAxis); ++y) {
            for (int x = 0; x < static_cast<int>(kBlocksPerAxis); ++x) {
                int m = 0;
                for (int dy = -1; dy <= 1; ++dy) {
                    for (int dx = -1; dx <= 1; ++dx) {
                        const int cx = std::clamp(x + dx, 0, static_cast<int>(kBlocksPerAxis) - 1);
                        const int cy = std::clamp(y + dy, 0, static_cast<int>(kBlocksPerAxis) - 1);
                        if (vis[static_cast<std::size_t>(cy) * kBlocksPerAxis + static_cast<std::size_t>(cx)] == 255) {
                            m = 255;
                        }
                    }
                }
                next[static_cast<std::size_t>(y) * kBlocksPerAxis + static_cast<std::size_t>(x)] = static_cast<std::uint8_t>(m);
            }
        }
        vis = next;
    }

    for (std::uint32_t pass = 0; pass < 32u; ++pass) {
        std::array<std::uint8_t, kBlocksPerPage> next = vis;
        for (int y = 0; y < static_cast<int>(kBlocksPerAxis); ++y) {
            for (int x = 0; x < static_cast<int>(kBlocksPerAxis); ++x) {
                const std::size_t idx = static_cast<std::size_t>(y) * kBlocksPerAxis + static_cast<std::size_t>(x);
                if (vis[idx] < 255) {
                    int m = 0;
                    for (int dy = -1; dy <= 1; ++dy) {
                        for (int dx = -1; dx <= 1; ++dx) {
                            const int cx = std::clamp(x + dx, 0, static_cast<int>(kBlocksPerAxis) - 1);
                            const int cy = std::clamp(y + dy, 0, static_cast<int>(kBlocksPerAxis) - 1);
                            if (vis[static_cast<std::size_t>(cy) * kBlocksPerAxis + static_cast<std::size_t>(cx)] == 255) {
                                ++m;
                            }
                        }
                    }
                    if (m >= 5) next[idx] = 255;
                }
            }
        }
        vis = next;
    }

    std::array<std::uint8_t, kBlocksPerPage> orig = vis;
    std::vector<std::uint32_t> stack;
    std::vector<std::uint32_t> filled;
    stack.reserve(256);
    filled.reserve(256);
    for (std::uint32_t by = 0; by < kBlocksPerAxis; ++by) {
        for (std::uint32_t bx = 0; bx < kBlocksPerAxis; ++bx) {
            const std::uint32_t startIdx = by * kBlocksPerAxis + bx;
            if (vis[startIdx] != 0) continue;
            filled.clear();
            stack.clear();
            vis[startIdx] = 255;
            stack.push_back(startIdx);
            filled.push_back(startIdx);
            while (!stack.empty()) {
                const std::uint32_t cur = stack.back();
                stack.pop_back();
                const std::uint32_t cx = cur % kBlocksPerAxis;
                const std::uint32_t cy = cur / kBlocksPerAxis;
                const std::uint32_t neighbors[4] = {
                    cx > 0 ? cur - 1u : cur,
                    cx + 1u < kBlocksPerAxis ? cur + 1u : cur,
                    cy > 0 ? cur - kBlocksPerAxis : cur,
                    cy + 1u < kBlocksPerAxis ? cur + kBlocksPerAxis : cur,
                };
                for (const std::uint32_t nb : neighbors) {
                    if (vis[nb] == 0) {
                        vis[nb] = 255;
                        stack.push_back(nb);
                        filled.push_back(nb);
                    }
                }
            }
            if (filled.size() < kMinRegionBlocks) {
                for (const std::uint32_t idx : filled) {
                    orig[idx] = 255;
                }
            }
        }
    }

    std::vector<float> scales(kBlocksPerPage);
    for (std::uint32_t i = 0; i < kBlocksPerPage; ++i) {
        scales[i] = (orig[i] == 0) ? kUltrasmoothBlockMseScale : -1.0f;
    }
    return scales;
}

bool UnpackBc7Block(const void* pBlock, ert::color_rgba* pPixels, std::uint32_t, void*) {
    return bc7decomp::unpack_bc7(pBlock, reinterpret_cast<bc7decomp::color_rgba*>(pPixels));
}

bool UnpackBc4Block(const void* pBlock, ert::color_rgba* pPixels, std::uint32_t, void*) {
    std::memset(pPixels, 0, sizeof(ert::color_rgba) * 16u);
    rgbcx::unpack_bc4(pBlock, reinterpret_cast<std::uint8_t*>(pPixels), 4u);
    return true;
}

struct PageEncodeTiming {
    std::uint64_t bcNs = 0;
    std::uint64_t rdoNs = 0;
};

std::vector<std::uint8_t> EncodePageRaw(
    const JobSpec& spec,
    const std::uint8_t pageRgba[kPageSize * kPageSize * 4u],
    const ispc::bc7e_compress_block_params& bc7eParams,
    PageEncodeTiming& timing) {
    const auto started = std::chrono::steady_clock::now();
    const auto elapsed = [](auto a, auto b) {
        return static_cast<std::uint64_t>(std::chrono::duration_cast<std::chrono::nanoseconds>(b - a).count());
    };
    if (spec.target == TargetFormat::R8) {
        std::vector<std::uint8_t> r8(kPageSize * kPageSize);
        for (std::uint32_t i = 0; i < kPageSize * kPageSize; ++i) {
            r8[i] = pageRgba[i * 4u + 3u];
        }
        timing.bcNs = elapsed(started, std::chrono::steady_clock::now());
        return r8;
    }

    std::vector<ert::color_rgba> blockPixels(kBlocksPerPage * 16u);
    for (std::uint32_t by = 0; by < kBlocksPerAxis; ++by) {
        for (std::uint32_t bx = 0; bx < kBlocksPerAxis; ++bx) {
            ert::color_rgba* dst = blockPixels.data() + (by * kBlocksPerAxis + bx) * 16u;
            for (std::uint32_t py = 0; py < 4u; ++py) {
                const std::uint8_t* srcRow = pageRgba + ((by * 4u + py) * kPageSize + bx * 4u) * 4u;
                std::memcpy(dst + py * 4u, srcRow, 16u);
            }
        }
    }

    const std::size_t blockBytes = (spec.target == TargetFormat::Bc4R) ? 8u : 16u;
    std::vector<std::uint8_t> blocks(kBlocksPerPage * blockBytes);

    if (spec.target == TargetFormat::Bc7Rgb || spec.target == TargetFormat::Bc7Rgba) {
        ispc::bc7e_compress_blocks(
            kBlocksPerPage,
            reinterpret_cast<std::uint64_t*>(blocks.data()),
            reinterpret_cast<const std::uint32_t*>(blockPixels.data()),
            &bc7eParams);

        const auto rdoStarted = std::chrono::steady_clock::now();
        timing.bcNs = elapsed(started, rdoStarted);
        if (spec.lambda > 0.0f) {
            ert::reduce_entropy_params ertParams;
            ertParams.m_lambda = spec.lambda;
            ertParams.m_lookback_window_size = std::max<std::uint32_t>(16u, spec.lookbackBytes);
            ertParams.m_max_smooth_block_std_dev = 18.0f;
            ertParams.m_try_two_matches = true;
            ertParams.m_allow_relative_movement = false;
            ertParams.m_skip_zero_mse_blocks = false;
            ertParams.m_smooth_block_max_mse_scale = 15.0f + (50.0f - 15.0f) * std::min(1.0f, spec.lambda / 4.0f);

            std::vector<float> mseScales = ComputeBlockMseScales(blockPixels.data());
            for (float& scale : mseScales) {
                if (scale > 0.0f) {
                    scale = std::max(ertParams.m_smooth_block_max_mse_scale, scale * std::min(spec.lambda, 3.0f));
                }
            }
            std::uint32_t modified = 0;
            if (!ert::reduce_entropy(
                    blocks.data(),
                    kBlocksPerPage,
                    16u,
                    16u,
                    4u,
                    4u,
                    4u,
                    blockPixels.data(),
                    ertParams,
                    modified,
                    UnpackBc7Block,
                    nullptr,
                    &mseScales)) {
                throw std::runtime_error("ert::reduce_entropy failed on BC7 page");
            }
        }
        timing.rdoNs = elapsed(rdoStarted, std::chrono::steady_clock::now());
        return blocks;
    }

    if (spec.target == TargetFormat::Bc5Rg) {
        for (std::uint32_t i = 0; i < kBlocksPerPage; ++i) {
            rgbcx::encode_bc5_hq(
                blocks.data() + i * 16u,
                reinterpret_cast<const std::uint8_t*>(blockPixels.data() + i * 16u),
                0u,
                1u,
                4u,
                5u,
                rgbcx::BC4_USE_ALL_MODES);
        }
        const auto rdoStarted = std::chrono::steady_clock::now();
        timing.bcNs = elapsed(started, rdoStarted);
        const float bc5Lambda = spec.lambda * 0.5f;
        if (bc5Lambda > 0.0f) {
            std::vector<ert::color_rgba> pixelsR(kBlocksPerPage * 16u);
            std::vector<ert::color_rgba> pixelsG(kBlocksPerPage * 16u);
            for (std::size_t i = 0; i < kBlocksPerPage * 16u; ++i) {
                pixelsR[i] = {blockPixels[i].m_c[0], 0, 0, 0};
                pixelsG[i] = {blockPixels[i].m_c[1], 0, 0, 0};
            }
            ert::reduce_entropy_params ertParams;
            ertParams.m_lambda = bc5Lambda;
            ertParams.m_lookback_window_size = std::max<std::uint32_t>(16u, spec.lookbackBytes);
            ertParams.m_max_smooth_block_std_dev = 18.0f;
            ertParams.m_try_two_matches = true;
            ertParams.m_allow_relative_movement = false;
            ertParams.m_skip_zero_mse_blocks = false;
            ertParams.m_color_weights[0] = 1u;
            ertParams.m_color_weights[1] = 0u;
            ertParams.m_color_weights[2] = 0u;
            ertParams.m_color_weights[3] = 0u;
            ertParams.m_smooth_block_max_mse_scale = 10.0f + (30.0f - 10.0f) * std::min(1.0f, bc5Lambda / 4.0f);

            std::uint32_t modifiedR = 0;
            std::uint32_t modifiedG = 0;
            if (!ert::reduce_entropy(
                    blocks.data(),
                    kBlocksPerPage,
                    16u,
                    8u,
                    4u,
                    4u,
                    1u,
                    pixelsR.data(),
                    ertParams,
                    modifiedR,
                    UnpackBc4Block,
                    nullptr) ||
                !ert::reduce_entropy(
                    blocks.data() + 8u,
                    kBlocksPerPage,
                    16u,
                    8u,
                    4u,
                    4u,
                    1u,
                    pixelsG.data(),
                    ertParams,
                    modifiedG,
                    UnpackBc4Block,
                    nullptr)) {
                throw std::runtime_error("ert::reduce_entropy failed on BC5 page");
            }
        }
        timing.rdoNs = elapsed(rdoStarted, std::chrono::steady_clock::now());
        return blocks;
    }

    for (std::uint32_t i = 0; i < kBlocksPerPage; ++i) {
        rgbcx::encode_bc4_hq(
            blocks.data() + i * 8u,
            reinterpret_cast<const std::uint8_t*>(blockPixels.data() + i * 16u),
            4u,
            5u,
            rgbcx::BC4_USE_ALL_MODES);
    }
    const auto rdoStarted = std::chrono::steady_clock::now();
    timing.bcNs = elapsed(started, rdoStarted);
    if (spec.lambda > 0.0f) {
        ert::reduce_entropy_params ertParams;
        ertParams.m_lambda = spec.lambda;
        ertParams.m_lookback_window_size = std::max<std::uint32_t>(16u, spec.lookbackBytes);
        ertParams.m_max_smooth_block_std_dev = 18.0f;
        ertParams.m_try_two_matches = true;
        ertParams.m_allow_relative_movement = false;
        ertParams.m_skip_zero_mse_blocks = false;
        ertParams.m_color_weights[0] = 1u;
        ertParams.m_color_weights[1] = 0u;
        ertParams.m_color_weights[2] = 0u;
        ertParams.m_color_weights[3] = 0u;
        ertParams.m_smooth_block_max_mse_scale = 10.0f + (30.0f - 10.0f) * std::min(1.0f, spec.lambda / 4.0f);

        std::uint32_t modified = 0;
        if (!ert::reduce_entropy(
                blocks.data(),
                kBlocksPerPage,
                8u,
                8u,
                4u,
                4u,
                1u,
                blockPixels.data(),
                ertParams,
                modified,
                UnpackBc4Block,
                nullptr)) {
            throw std::runtime_error("ert::reduce_entropy failed on BC4 page");
        }
    }
    timing.rdoNs = elapsed(rdoStarted, std::chrono::steady_clock::now());
    return blocks;
}

struct ZstdCtxOwner {
    ZSTD_CCtx* ctx = ZSTD_createCCtx();
    ZstdCtxOwner() {
        if (!ctx) throw std::runtime_error("ZSTD_createCCtx failed");
    }
    ~ZstdCtxOwner() {
        if (ctx) ZSTD_freeCCtx(ctx);
    }
    ZstdCtxOwner(const ZstdCtxOwner&) = delete;
    ZstdCtxOwner& operator=(const ZstdCtxOwner&) = delete;
};

std::vector<std::uint8_t> CompressBestZstd(
    const std::vector<std::uint8_t>& raw,
    std::uint8_t zstdLevel,
    std::uint8_t& outCodec,
    ZSTD_CCtx* ctx) {

    std::vector<std::uint8_t> best;
    std::vector<std::uint8_t> candidate(ZSTD_compressBound(raw.size()));
    const std::array<int, 3> multiLevels = {9, 15, 19};
    const int singleLevel = static_cast<int>(zstdLevel);
    const int* begin = zstdLevel == 255u ? multiLevels.data() : &singleLevel;
    const int* end = zstdLevel == 255u ? multiLevels.data() + multiLevels.size() : (&singleLevel + 1);
    for (const int* lp = begin; lp != end; ++lp) {
        const int level = *lp;
        for (const auto rc : {
                 ZSTD_CCtx_reset(ctx, ZSTD_reset_session_and_parameters),
                 ZSTD_CCtx_setParameter(ctx, ZSTD_c_compressionLevel, level),
                 ZSTD_CCtx_setParameter(ctx, ZSTD_c_windowLog, 19),
                 ZSTD_CCtx_setParameter(ctx, ZSTD_c_checksumFlag, 1),
                 ZSTD_CCtx_setParameter(ctx, ZSTD_c_contentSizeFlag, 1),
                 ZSTD_CCtx_setParameter(ctx, ZSTD_c_dictIDFlag, 0),
             }) {
            if (ZSTD_isError(rc)) throw std::runtime_error(ZSTD_getErrorName(rc));
        }
        const std::size_t size = ZSTD_compress2(ctx, candidate.data(), candidate.size(), raw.data(), raw.size());
        if (ZSTD_isError(size)) throw std::runtime_error(ZSTD_getErrorName(size));
        if (size < raw.size() && (best.empty() || size < best.size())) {
            if (!eengine::asset::IsGeometryZstdFrame(candidate.data(), size, raw.size())) {
                throw std::runtime_error("Zstd output violated single-frame contract");
            }
            best.assign(candidate.data(), candidate.data() + size);
        }
    }
    if (!best.empty()) {
        outCodec = 3u;
        return best;
    }
    outCodec = 2u;
    return raw;
}

ispc::bc7e_compress_block_params InitBc7eParams(const JobSpec& spec) {
    ispc::bc7e_compress_block_params params{};
    const bool perceptual = (spec.lambda > 0.0f) ? false : (spec.perceptual != 0u);
    switch (spec.uber) {
        case 0: ispc::bc7e_compress_block_params_init_ultrafast(&params, perceptual); break;
        case 1: ispc::bc7e_compress_block_params_init_veryfast(&params, perceptual); break;
        case 2: ispc::bc7e_compress_block_params_init_fast(&params, perceptual); break;
        case 3: ispc::bc7e_compress_block_params_init_basic(&params, perceptual); break;
        case 4: ispc::bc7e_compress_block_params_init_slow(&params, perceptual); break;
        case 5: ispc::bc7e_compress_block_params_init_veryslow(&params, perceptual); break;
        default: ispc::bc7e_compress_block_params_init_slowest(&params, perceptual); break;
    }
    return params;
}

}  // namespace

int main(int argc, char** argv) {
    try {
#ifdef _WIN32
        (void)argc;
        (void)argv;
        const std::vector<std::string> args = GetUtf8Args();
#else
        std::vector<std::string> args(argv, argv + argc);
#endif
        if (args.size() != 4u) {
            std::fprintf(stderr, "Usage: %s <job.bin> <outDir> <result.bin>\n", args.empty() ? "eengine-bc-encoder" : args[0].c_str());
            return 2;
        }
        const std::string& jobPath = args[1];
        const std::string& outDir = args[2];
        const std::string& resultPath = args[3];

        rgbcx::init(rgbcx::bc1_approx_mode::cBC1Ideal);
        ispc::bc7e_compress_block_init();

        const auto started = std::chrono::steady_clock::now();
        const JobSpec spec = LoadJob(jobPath);
        const ispc::bc7e_compress_block_params bc7eParams = InitBc7eParams(spec);

        std::vector<PageJob> jobs;
        for (std::uint32_t m = 0; m < spec.tailFirst; ++m) {
            const std::uint32_t mw = spec.mips[m].width;
            const std::uint32_t mh = spec.mips[m].height;
            const std::uint32_t cols = (mw + kPageInterior - 1u) / kPageInterior;
            const std::uint32_t rows = (mh + kPageInterior - 1u) / kPageInterior;
            for (std::uint32_t ty = 0; ty < rows; ++ty) {
                for (std::uint32_t tx = 0; tx < cols; ++tx) {
                    jobs.push_back({
                        static_cast<std::uint16_t>(m),
                        static_cast<std::uint16_t>(tx * kPageInterior),
                        static_cast<std::uint16_t>(ty * kPageInterior),
                        false,
                    });
                }
            }
        }
        jobs.push_back({static_cast<std::uint16_t>(spec.tailFirst), 0u, 0u, true});

        std::vector<PageOutput> outputs(jobs.size());
        std::atomic<std::size_t> nextIndex{0u};
        std::mutex writeMutex;
        std::unordered_map<std::string, std::uint64_t> writtenBlobs;
        std::uint64_t packedBytes = 0;
        const std::string packedPath = JoinPath(outDir, "pages.bin");
        const std::string pendingPacked = packedPath + ".partial";
        ScopedFile packed(OpenWriteBinary(pendingPacked));
        if (!packed.handle) throw std::runtime_error("Cannot create packed BC output");
        std::atomic<std::uint64_t> extractNs{0}, bcNs{0}, rdoNs{0}, zstdNs{0}, writeNs{0};
        std::mutex errMutex;
        std::string failure;

#ifdef _WIN32
        const unsigned long pid = static_cast<unsigned long>(GetCurrentProcessId());
#else
        const unsigned long pid = static_cast<unsigned long>(getpid());
#endif
        const unsigned hwThreads = std::max(1u, std::thread::hardware_concurrency());
        const std::size_t threadCount = std::min<std::size_t>(
            jobs.size(),
            spec.threads > 0u ? spec.threads : hwThreads);

        std::vector<std::thread> workers;
        workers.reserve(threadCount);
        for (std::size_t t = 0; t < threadCount; ++t) {
            workers.emplace_back([&]() {
                try {
                    ZstdCtxOwner zstdOwner;
                    std::vector<std::uint8_t> pageRgba(kPageSize * kPageSize * 4u);
                    for (;;) {
                        const std::size_t idx = nextIndex.fetch_add(1u, std::memory_order_relaxed);
                        if (idx >= jobs.size()) break;
                        const PageJob& job = jobs[idx];
                        const auto extractStart = std::chrono::steady_clock::now();
                        ExtractPageRgba(spec, job, pageRgba.data());
                        const auto bcStart = std::chrono::steady_clock::now();
                        PageEncodeTiming pageTiming;
                        const std::vector<std::uint8_t> raw = EncodePageRaw(spec, pageRgba.data(), bc7eParams, pageTiming);
                        const auto zstdStart = std::chrono::steady_clock::now();
                        std::uint8_t codec = 2u;
                        const std::vector<std::uint8_t> blob = CompressBestZstd(raw, spec.zstdLevel, codec, zstdOwner.ctx);
                        const eengine::asset::Hash256 digest = eengine::asset::Sha256(blob);
                        const std::string hex = eengine::asset::Hex(digest);

                        const auto writeStart = std::chrono::steady_clock::now();
                        std::uint64_t packedOffset = 0;
                        {
                            std::lock_guard<std::mutex> lock(writeMutex);
                            const auto prior = writtenBlobs.find(hex);
                            if (prior != writtenBlobs.end()) {
                                packedOffset = prior->second;
                            } else {
                                packedOffset = packedBytes;
                                WriteExact(packed.handle, blob.data(), blob.size());
                                packedBytes += blob.size();
                                writtenBlobs.emplace(hex, packedOffset);
                            }
                        }
                        const auto writeEnd = std::chrono::steady_clock::now();
                        const auto nanos = [](auto a, auto b) {
                            return static_cast<std::uint64_t>(std::chrono::duration_cast<std::chrono::nanoseconds>(b - a).count());
                        };
                        extractNs.fetch_add(nanos(extractStart, bcStart), std::memory_order_relaxed);
                        bcNs.fetch_add(pageTiming.bcNs, std::memory_order_relaxed);
                        rdoNs.fetch_add(pageTiming.rdoNs, std::memory_order_relaxed);
                        zstdNs.fetch_add(nanos(zstdStart, writeStart), std::memory_order_relaxed);
                        writeNs.fetch_add(nanos(writeStart, writeEnd), std::memory_order_relaxed);

                        PageOutput out{};
                        out.mip = job.mip;
                        out.x = job.x;
                        out.y = job.y;
                        out.codec = codec;
                        out.bytes = static_cast<std::uint32_t>(blob.size());
                        out.decodedBytes = static_cast<std::uint32_t>(raw.size());
                        out.offset = packedOffset;
                        out.sha256 = digest;
                        outputs[idx] = out;
                    }
                } catch (const std::exception& ex) {
                    std::lock_guard<std::mutex> lock(errMutex);
                    if (failure.empty()) failure = ex.what();
                } catch (...) {
                    std::lock_guard<std::mutex> lock(errMutex);
                    if (failure.empty()) failure = "Unknown BcPageEncoder worker failure";
                }
            });
        }
        for (auto& worker : workers) worker.join();
        if (!failure.empty()) throw std::runtime_error(failure);
        if (std::fflush(packed.handle) != 0) throw std::runtime_error("Packed BC flush failed");
        if (std::fclose(packed.handle) != 0) {
            packed.handle = nullptr;
            throw std::runtime_error("Packed BC close failed");
        }
        packed.handle = nullptr;
        AtomicReplaceFile(pendingPacked, packedPath);

        const double encodeMs = std::chrono::duration<double, std::milli>(
            std::chrono::steady_clock::now() - started).count();
        std::vector<std::uint8_t> resultBuf(20u + outputs.size() * 56u);
        WriteU32(resultBuf.data(), kResultMagic);
        WriteU32(resultBuf.data() + 4u, 2u);
        WriteU32(resultBuf.data() + 8u, static_cast<std::uint32_t>(outputs.size()));
        WriteF64(resultBuf.data() + 12u, encodeMs);
        for (std::size_t i = 0; i < outputs.size(); ++i) {
            std::uint8_t* rec = resultBuf.data() + 20u + i * 56u;
            WriteU16(rec, outputs[i].mip);
            WriteU16(rec + 2u, outputs[i].x);
            WriteU16(rec + 4u, outputs[i].y);
            rec[6] = outputs[i].codec;
            rec[7] = 0u;
            WriteU32(rec + 8u, outputs[i].bytes);
            WriteU32(rec + 12u, outputs[i].decodedBytes);
            std::memcpy(rec + 16u, outputs[i].sha256.data(), 32u);
            WriteU32(rec + 48u, static_cast<std::uint32_t>(outputs[i].offset));
            WriteU32(rec + 52u, static_cast<std::uint32_t>(outputs[i].offset >> 32u));
        }
        const std::string tempResult = resultPath + "." + std::to_string(pid) + ".tmp";
        {
            ScopedFile out(OpenWriteBinary(tempResult));
            if (!out.handle) throw std::runtime_error("Failed creating result file " + tempResult);
            WriteExact(out.handle, resultBuf.data(), resultBuf.size());
            std::fflush(out.handle);
        }
        AtomicReplaceFile(tempResult, resultPath);
        std::printf("{\"pages\":%zu,\"uniqueBlobs\":%zu,\"threads\":%zu,\"packedBytes\":%llu,"
                    "\"wallMs\":%.6f,\"extractThreadMs\":%.6f,\"bcThreadMs\":%.6f,\"rdoThreadMs\":%.6f,"
                    "\"zstdHashThreadMs\":%.6f,\"writeWaitThreadMs\":%.6f}\n",
                    jobs.size(), writtenBlobs.size(), threadCount, static_cast<unsigned long long>(packedBytes),
                    encodeMs, extractNs.load() / 1e6, bcNs.load() / 1e6, rdoNs.load() / 1e6,
                    zstdNs.load() / 1e6, writeNs.load() / 1e6);
        return 0;
    } catch (const std::exception& ex) {
        std::fprintf(stderr, "eengine-bc-encoder: %s\n", ex.what());
        return 1;
    }
}
