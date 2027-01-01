#pragma once

#include <filesystem>
#include <string>

namespace obr::host {

// Source text, diagnostics, module names and internal paths use UTF-8. On
// Windows the ordinary path(string) constructor uses a narrow code page.
inline std::filesystem::path nativePath(const std::string& text) {
#ifdef _WIN32
  return std::filesystem::path(std::u8string(text.begin(), text.end()));
#else
  return std::filesystem::path(text);
#endif
}

inline std::string utf8Path(const std::filesystem::path& path) {
  const std::u8string text = path.u8string();
  return std::string(text.begin(), text.end());
}

}  // namespace obr::host
