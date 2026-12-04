#pragma once

#include <filesystem>
#include <stdexcept>
#include <string>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <shellapi.h>
#ifdef near
#undef near
#endif
#ifdef far
#undef far
#endif
#ifndef WC_ERR_INVALID_CHARS
#define WC_ERR_INVALID_CHARS 0x00000080u
#endif
#endif

namespace eengine::asset {

#ifdef _WIN32
inline std::wstring Utf8ToWide(const std::string& text) {
    if (text.empty()) return {};
    const int needed = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), int(text.size()), nullptr, 0);
    if (needed <= 0) throw std::runtime_error("Invalid UTF-8 path");
    std::wstring wide(static_cast<std::size_t>(needed), L'\0');
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), int(text.size()), wide.data(), needed);
    return wide;
}

inline std::string WideToUtf8(const std::wstring& wide) {
    if (wide.empty()) return {};
    const int needed = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, wide.data(), int(wide.size()), nullptr, 0, nullptr, nullptr);
    if (needed <= 0) throw std::runtime_error("Invalid UTF-16 argument");
    std::string utf8(static_cast<std::size_t>(needed), '\0');
    WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, wide.data(), int(wide.size()), utf8.data(), needed, nullptr, nullptr);
    return utf8;
}

inline std::filesystem::path NativePath(const std::string& utf8) {
    if (utf8.empty()) return {};
    return std::filesystem::path(Utf8ToWide(utf8));
}
#else
inline std::filesystem::path NativePath(const std::string& utf8) {
    return std::filesystem::path(utf8);
}
#endif

}  // namespace eengine::asset
