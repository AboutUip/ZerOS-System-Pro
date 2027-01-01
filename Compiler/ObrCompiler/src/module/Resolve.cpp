#include "../support/Path.hpp"
#include "Resolve.hpp"

#include "../Diagnostic.hpp"
#include "../Parser.hpp"

#include <algorithm>
#include <array>
#include <cstdint>
#include <cstring>
#include <deque>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <map>
#include <optional>
#include <set>
#include <sstream>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <sys/stat.h>
#endif

namespace obr {
namespace {

std::string readText(const std::string& path) {
  std::ifstream input(obr::host::nativePath(path), std::ios::binary);
  if (!input) fail("打不开 " + path);
  std::ostringstream buffer;
  buffer << input.rdbuf();
  return buffer.str();
}

bool fileExists(const std::string& path) {
  std::ifstream input(obr::host::nativePath(path), std::ios::binary);
  return static_cast<bool>(input);
}

bool sameFile(const std::string& left, const std::string& right) {
  if (left == right) return true;
  std::error_code error;
  return std::filesystem::equivalent(host::nativePath(left), host::nativePath(right), error);
}

// Deduplicate by the file reached through a path. String normalization alone
// cannot distinguish case-sensitive directories or recognize hard links.
using FileId = std::array<std::uint64_t, 3>;

std::optional<FileId> fileIdentity(const std::string& path) {
#ifdef _WIN32
  const auto name = host::nativePath(path);
  const HANDLE handle = CreateFileW(name.c_str(), 0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                    nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr);
  if (handle == INVALID_HANDLE_VALUE) return std::nullopt;
#if _WIN32_WINNT >= 0x0602
  FILE_ID_INFO info{};
  const bool ok = GetFileInformationByHandleEx(handle, FileIdInfo, &info, sizeof(info));
  CloseHandle(handle);
  if (!ok) return std::nullopt;
  FileId id{info.VolumeSerialNumber, 0, 0};
  std::memcpy(&id[1], info.FileId.Identifier, sizeof(info.FileId.Identifier));
#else
  BY_HANDLE_FILE_INFORMATION info{};
  const bool ok = GetFileInformationByHandle(handle, &info);
  CloseHandle(handle);
  if (!ok) return std::nullopt;
  FileId id{info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow};
#endif
  if (id[1] == 0 && id[2] == 0) return std::nullopt;
  return id;
#else
  struct stat info{};
  if (::stat(path.c_str(), &info) != 0) return std::nullopt;
  return FileId{static_cast<std::uint64_t>(info.st_dev), static_cast<std::uint64_t>(info.st_ino), 0};
#endif
}

// Keep this cache on the stack of one resolution, never across invocations.
struct FileCache {
  std::unordered_map<std::string, bool> readable;
  std::unordered_map<std::string, std::optional<FileId>> ids;

  bool exists(const std::string& path) {
    auto [pos, fresh] = readable.try_emplace(path);
    if (fresh) pos->second = fileExists(path);
    return pos->second;
  }

  const std::optional<FileId>& identity(const std::string& path) {
    auto [pos, fresh] = ids.try_emplace(path);
    if (fresh) pos->second = fileIdentity(path);
    return pos->second;
  }
};

struct SeenFiles {
  FileCache& files;
  std::map<FileId, std::string> known;
  std::vector<std::string> unknown;

  bool insert(const std::string& path) {
    const auto& id = files.identity(path);
    for (const auto& earlier : unknown) if (sameFile(earlier, path)) return false;
    if (id) return known.emplace(*id, path).second;
    // Some filesystems do not support stable file IDs. Preserve the normal
    // equivalent() comparison there, including against identified entries.
    for (const auto& item : known) if (sameFile(item.second, path)) return false;
    unknown.push_back(path);
    return true;
  }
};

std::string parentDirectory(const std::string& path) {
  const std::size_t slash = path.find_last_of("/\\");
  if (slash == std::string::npos) return ".";
  if (slash == 0) return std::string(1, path[0]);
  return path.substr(0, slash);
}

std::string fileNameOf(const std::string& path) {
  const std::size_t slash = path.find_last_of("/\\");
  return slash == std::string::npos ? path : path.substr(slash + 1);
}

std::string joinPath(const std::string& directory, const std::string& relative) {
  if (directory.empty() || directory == ".") return relative;
  if (directory.back() == '/' || directory.back() == '\\') return directory + relative;
  return directory + "/" + relative;
}

std::string trimLine(const std::string& text) {
  std::size_t begin = 0;
  while (begin < text.size() && (text[begin] == ' ' || text[begin] == '\t' || text[begin] == '\r')) begin += 1;
  std::size_t end = text.size();
  while (end > begin && (text[end - 1] == ' ' || text[end - 1] == '\t' || text[end - 1] == '\r')) end -= 1;
  return text.substr(begin, end - begin);
}

std::vector<std::string> splitSpaces(const std::string& text) {
  std::vector<std::string> parts;
  std::size_t index = 0;
  while (index < text.size()) {
    while (index < text.size() && (text[index] == ' ' || text[index] == '\t')) index += 1;
    if (index >= text.size()) break;
    std::size_t end = index;
    while (end < text.size() && text[end] != ' ' && text[end] != '\t') end += 1;
    parts.push_back(text.substr(index, end - index));
    index = end;
  }
  return parts;
}

bool identChar(char unit, bool first) {
  if (unit == '_') return true;
  if (unit >= 'A' && unit <= 'Z') return true;
  if (unit >= 'a' && unit <= 'z') return true;
  return !first && unit >= '0' && unit <= '9';
}

void validateModuleName(const std::string& name) {
  if (name.empty() || name.find('/') != std::string::npos || name.find('\\') != std::string::npos) {
    fail("模块名不合法 " + name);
  }
  std::string segment;
  const auto flush = [&]() {
    if (segment.empty() || segment == "." || segment == "..") fail("模块名不合法 " + name);
    if (!identChar(segment[0], true)) fail("模块名不合法 " + name);
    for (std::size_t index = 1; index < segment.size(); index += 1) {
      if (!identChar(segment[index], false)) fail("模块名不合法 " + name);
    }
    segment.clear();
  };
  for (char unit : name) {
    if (unit == '.') flush();
    else segment.push_back(unit);
  }
  flush();
}

std::vector<std::string> headerRelatives(const std::string& module) {
  std::vector<std::string> relatives;
  relatives.push_back(module + ".mr");
  if (module.find('.') == std::string::npos) return relatives;
  std::string nested;
  nested.reserve(module.size() + 3);
  for (char unit : module) nested.push_back(unit == '.' ? '/' : unit);
  nested += ".mr";
  relatives.push_back(std::move(nested));
  return relatives;
}

/* 清单在 lib/obr/<组>/ 时，impl 可以向上一层再进兄弟组。其它清单仍拒绝 ..。 */
bool officialGroupDirectory(const std::string& directory) {
  const std::string obrDir = parentDirectory(directory);
  if (fileNameOf(obrDir) != "obr") return false;
  return fileNameOf(parentDirectory(obrDir)) == "lib";
}

void rejectManifestRelative(const std::string& path, bool allowOfficialSibling) {
  if (path.empty()) fail("清单路径不合法");
  if (path[0] == '/' || path[0] == '\\') fail("清单路径不能是绝对路径 " + path);
  if (path.size() >= 3 && identChar(path[0], true) && path[1] == ':' && (path[2] == '/' || path[2] == '\\')) {
    fail("清单路径不能是绝对路径 " + path);
  }
  int climbed = 0;
  int down = 0;
  std::string segment;
  const auto flush = [&]() {
    if (segment == "..") {
      if (down > 0) down -= 1;
      else {
        climbed += 1;
        if (!allowOfficialSibling || climbed > 1) fail("清单路径不能包含 .. " + path);
      }
      segment.clear();
      return;
    }
    if (segment.empty()) fail("清单路径不合法 " + path);
    down += 1;
    segment.clear();
  };
  for (char unit : path) {
    if (unit != '/' && unit != '\\') {
      segment.push_back(unit);
      continue;
    }
    if (segment == ".") {
      segment.clear();
      continue;
    }
    flush();
  }
  if (segment == ".") fail("清单路径不合法 " + path);
  flush();
}

void rejectImplPath(const std::string& path, const std::string& manifestDirectory) {
  rejectManifestRelative(path, officialGroupDirectory(manifestDirectory));
  if (path.size() < 4 || path.compare(path.size() - 4, 4, ".obr") != 0) {
    fail("清单里的实现必须是 .obr " + path);
  }
}

std::string manifestPathFor(const std::string& headerPath) {
  if (headerPath.size() >= 3 && headerPath.compare(headerPath.size() - 3, 3, ".mr") == 0) {
    return headerPath.substr(0, headerPath.size() - 3) + ".manifest";
  }
  return headerPath + ".manifest";
}

HeaderFile headerFrom(const std::string& name, const std::string& path) {
  const std::string text = readText(path);
  SourceFile parsed = parseSource(text, true);
  HeaderFile header;
  header.name = name;
  header.path = path;
  header.text = text;
  header.imports = std::move(parsed.imports);
  header.importConstraints = std::move(parsed.importConstraints);
  header.importConstraints.resize(header.imports.size());
  for (UsingDecl& decl : parsed.usings) {
    decl.file = path;
    decl.module = name;
    header.usings.push_back(std::move(decl));
  }
  header.namespaces = std::move(parsed.namespaces);
  for (Function& decl : parsed.functions) {
    decl.file = path;
    decl.fromHeader = true;
  }
  for (StructDecl& decl : parsed.structs) {
    decl.file = path;
    decl.fromHeader = true;
  }
  for (UnionDecl& decl : parsed.unions) {
    decl.file = path;
    decl.fromHeader = true;
  }
  for (EnumDecl& decl : parsed.enums) {
    decl.file = path;
    decl.fromHeader = true;
  }
  for (ConstDecl& decl : parsed.consts) {
    decl.file = path;
    decl.fromHeader = true;
  }
  header.decls = std::move(parsed.functions);
  header.structs = std::move(parsed.structs);
  header.unions = std::move(parsed.unions);
  header.enums = std::move(parsed.enums);
  header.consts = std::move(parsed.consts);
  header.aliases = std::move(parsed.aliases);
  for (TypeAliasDecl& decl : header.aliases) {
    decl.file = path;
    decl.module = name;
    decl.fromHeader = true;
  }
  return header;
}

std::string stemOf(const std::string& path, const char* extension) {
  std::string name = fileNameOf(path);
  const std::string suffix = extension;
  if (name.size() > suffix.size() && name.compare(name.size() - suffix.size(), suffix.size(), suffix) == 0) {
    name.resize(name.size() - suffix.size());
  }
  return name;
}

std::vector<std::pair<std::string, std::string>> retainedZdllPaths;

void publishRetainedZdll(const std::vector<HeaderFile>& headers,
                         const std::map<std::string, std::string>& found) {
  retainedZdllPaths.clear();
  for (const HeaderFile& header : headers) {
    const auto item = found.find(header.name);
    if (item == found.end() || item->second.empty()) continue;
    retainedZdllPaths.emplace_back(header.name, item->second);
  }
  for (const auto& item : retainedZdllPaths) {
    std::cout << "zdll " << item.first << ' ' << item.second << '\n';
  }
  std::cout.flush();
}

std::vector<std::string> builtinLibraries(const char* argv0) {
  std::vector<std::string> directories;
  if (argv0 == nullptr) return directories;
  std::error_code error;
  const std::filesystem::path executable = std::filesystem::absolute(obr::host::nativePath(argv0), error);
  if (error) return directories;
  const std::filesystem::path parent = executable.parent_path();
  directories.push_back(obr::host::utf8Path(parent / "lib"));
  directories.push_back(obr::host::utf8Path(parent.parent_path() / "lib"));
  return directories;
}

bool starImport(const std::string& name) {
  const std::size_t star = name.find('*');
  if (star == std::string::npos) return false;
  const bool atEnd = name.size() >= 3 && name[name.size() - 1] == '*' && name[name.size() - 2] == '.'
    && name.find('*', star + 1) == std::string::npos;
  if (!atEnd) fail("星号不能出现在模块名中间");
  return true;
}

std::filesystem::path childDirectory(const std::string& directory, const std::string& prefix) {
  std::filesystem::path folder = host::nativePath(directory.empty() ? "." : directory);
  if (folder.empty()) return {};
  std::string segment;
  const auto push = [&]() {
    if (!segment.empty()) folder /= host::nativePath(segment);
    segment.clear();
  };
  for (char unit : prefix) {
    if (unit == '.') push();
    else segment.push_back(unit);
  }
  push();
  return folder;
}

std::vector<std::string> directChildModules(const std::string& prefix, const std::vector<std::string>& directories) {
  validateModuleName(prefix);
  std::map<std::string, std::string> found;
  for (const std::string& directory : directories) {
    std::filesystem::path folder;
    try {
      folder = childDirectory(directory, prefix);
    } catch (const std::filesystem::filesystem_error&) {
      continue;
    }
    if (folder.empty()) continue;
    try {
      std::error_code error;
      if (!std::filesystem::is_directory(folder, error) || error) continue;
      const std::filesystem::directory_iterator end;
      std::filesystem::directory_iterator cursor(folder, error);
      while (!error && cursor != end) {
        const std::filesystem::directory_entry item = *cursor;
        cursor.increment(error);
        std::error_code kind;
        if (!item.is_regular_file(kind) || kind) continue;
        const std::string filename = host::utf8Path(item.path().filename());
        if (filename.size() < 4 || filename.compare(filename.size() - 3, 3, ".mr") != 0) continue;
        const std::string stem = filename.substr(0, filename.size() - 3);
        if (stem.empty()) continue;
        const std::string module = prefix + "." + stem;
        validateModuleName(module);
        const std::string path = host::utf8Path(item.path());
        const auto earlier = found.find(module);
        if (earlier != found.end()) {
          if (!sameFile(earlier->second, path)) fail("模块名对应了两个头文件 " + module);
          continue;
        }
        found.emplace(module, path);
      }
    } catch (const std::filesystem::filesystem_error&) {
      continue;
    }
  }
  if (found.empty()) fail("星号导入没有子模块 " + prefix);
  std::vector<std::string> names;
  names.reserve(found.size());
  for (const auto& item : found) names.push_back(item.first);
  return names;
}

void syncConstraintSlots(const std::vector<std::string>& imports, std::vector<std::string>& constraints) {
  constraints.resize(imports.size());
}

void expandStarImports(std::vector<std::string>& imports, std::vector<std::string>& constraints,
                       const std::vector<std::string>& directories) {
  syncConstraintSlots(imports, constraints);
  std::vector<std::string> expanded;
  std::vector<std::string> expandedConstraints;
  std::set<std::string> included;
  std::set<std::string> explicitSeen;
  expanded.reserve(imports.size());
  for (std::size_t index = 0; index < imports.size(); index += 1) {
    const std::string& name = imports[index];
    const std::string constraint = index < constraints.size() ? constraints[index] : std::string();
    if (!starImport(name)) {
      if (included.count(name) != 0 && explicitSeen.count(name) == 0) {
        explicitSeen.insert(name);
        continue;
      }
      explicitSeen.insert(name);
      included.insert(name);
      expanded.push_back(name);
      expandedConstraints.push_back(constraint);
      continue;
    }
    const std::string prefix = name.substr(0, name.size() - 2);
    const std::vector<std::string> children = directChildModules(prefix, directories);
    for (const std::string& child : children) {
      if (!included.insert(child).second) continue;
      expanded.push_back(child);
      expandedConstraints.push_back(std::string());
    }
  }
  imports.swap(expanded);
  constraints.swap(expandedConstraints);
}

}  // namespace

std::vector<std::string> moduleSearchDirectories(const std::vector<std::string>& inputs,
                                                 const std::vector<std::string>& includes,
                                                 const char* argv0) {
  std::vector<std::string> directories;
  std::unordered_set<std::string> seen;
  const auto add = [&](const std::string& path) {
    if (seen.insert(path).second) directories.push_back(path);
  };
  for (const std::string& input : inputs) add(parentDirectory(input));
  for (const std::string& include : includes) add(include);
  for (const std::string& builtin : builtinLibraries(argv0)) add(builtin);
  return directories;
}

namespace {

std::vector<std::string> collectCandidateHeaders(const std::string& module,
                                                 const std::vector<std::string>& directories, FileCache& files) {
  validateModuleName(module);
  const std::vector<std::string> relatives = headerRelatives(module);
  std::vector<std::string> found;
  SeenFiles seen{files};
  for (const std::string& directory : directories) {
    std::vector<std::string> hits;
    for (const std::string& relative : relatives) {
      const std::string candidate = joinPath(directory, relative);
      if (!files.exists(candidate)) continue;
      hits.push_back(candidate);
    }
    if (hits.size() > 1) fail("模块名对应了两个头文件 " + module);
    if (hits.empty()) continue;
    if (seen.insert(hits[0])) found.push_back(hits[0]);
  }
  if (found.empty()) fail("找不到 " + module + ".mr");
  return found;
}

}  // namespace

std::string resolveModuleHeader(const std::string& module, const std::vector<std::string>& directories) {
  FileCache files;
  const std::vector<std::string> candidates = collectCandidateHeaders(module, directories, files);
  if (candidates.size() > 1) fail("模块名对应了两个头文件 " + module);
  return candidates[0];
}

bool readModuleSidecar(const std::string& path, ModuleSidecarMeta& out, std::string& error) {
  std::ifstream input(obr::host::nativePath(path), std::ios::binary);
  if (!input) {
    error = "打不开 " + path;
    return false;
  }
  std::string text((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>());
  ModuleSidecarMeta meta;
  bool sawHeader = false;
  bool sawModule = false;
  bool sawVersion = false;
  bool sawAbi = false;
  std::size_t cursor = 0;
  while (cursor <= text.size()) {
    const std::size_t end = text.find('\n', cursor);
    const std::string raw = text.substr(cursor, (end == std::string::npos ? text.size() : end) - cursor);
    cursor = end == std::string::npos ? text.size() + 1 : end + 1;
    const std::string line = trimLine(raw);
    if (line.empty() || line[0] == '#') continue;
    if (!sawHeader) {
      if (line != "obr-module-meta 1") {
        error = "元数据头不对 " + path;
        return false;
      }
      sawHeader = true;
      continue;
    }
    const std::vector<std::string> tokens = splitSpaces(line);
    if (tokens.size() != 2) {
      error = "元数据字段不合法 " + path;
      return false;
    }
    if (tokens[0] == "module") {
      if (sawModule) { error = "元数据模块重复 " + path; return false; }
      sawModule = true;
      meta.module = tokens[1];
    } else if (tokens[0] == "version") {
      if (sawVersion) { error = "元数据版本重复 " + path; return false; }
      sawVersion = true;
      if (!parseModuleVersion(tokens[1], meta.version)) {
        error = "元数据版本不合法 " + tokens[1];
        return false;
      }
    } else if (tokens[0] == "abi") {
      if (sawAbi) { error = "元数据 abi 重复 " + path; return false; }
      sawAbi = true;
      long long value = 0;
      for (const char ch : tokens[1]) {
        if (ch < '0' || ch > '9') { error = "元数据 abi 不合法 " + tokens[1]; return false; }
        value = value * 10 + (ch - '0');
        if (value > 1000000) { error = "元数据 abi 超出范围 " + tokens[1]; return false; }
      }
      meta.abi = static_cast<int>(value);
    } else {
      error = "元数据不认识的字段 " + tokens[0];
      return false;
    }
  }
  if (!sawHeader || !sawModule || !sawVersion || !sawAbi) {
    error = "元数据不完整 " + path;
    return false;
  }
  out = std::move(meta);
  return true;
}

void writeModuleMetadataSidecar(const std::string& binaryPath, const std::string& module,
                                const ModuleVersion& version, int abi) {
  validateModuleName(module);
  if (abi < 0) fail("模块 ABI 必须是非负整数");
  const std::string path = binaryPath + ".obrmeta";
  std::ofstream output(obr::host::nativePath(path), std::ios::binary);
  if (!output) fail("写不出 " + path);
  output << "obr-module-meta 1\n";
  output << "module " << module << "\n";
  output << "version " << moduleVersionText(version) << "\n";
  output << "abi " << abi << "\n";
  if (!output) fail("写不出 " + path);
}

ModuleManifest readModuleManifest(const std::string& module, const std::string& headerPath) {
  const std::string path = manifestPathFor(headerPath);
  std::error_code error;
  if (!std::filesystem::exists(host::nativePath(path), error) || error) return {};
  std::ifstream input(obr::host::nativePath(path), std::ios::binary);
  if (!input) fail("清单打不开 " + path);
  std::string text((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>());
  bool sawModule = false;
  bool sawZdll = false;
  bool sawVersion = false;
  bool sawAbi = false;
  ModuleManifest manifest;
  FileCache files;
  SeenFiles implementations{files};
  std::size_t cursor = 0;
  while (cursor <= text.size()) {
    const std::size_t end = text.find('\n', cursor);
    const std::string raw = text.substr(cursor, (end == std::string::npos ? text.size() : end) - cursor);
    cursor = end == std::string::npos ? text.size() + 1 : end + 1;
    const std::string line = trimLine(raw);
    if (line.empty() || line[0] == '#') continue;
    const std::size_t gap = line.find_first_of(" \t");
    const std::string key = gap == std::string::npos ? line : line.substr(0, gap);
    const std::string rest = gap == std::string::npos ? std::string() : trimLine(line.substr(gap));
    if (key == "module") {
      if (sawModule) fail("清单里的模块重复 " + module);
      sawModule = true;
      validateModuleName(rest);
      if (rest != module) fail("清单模块名不一致 " + rest);
      continue;
    }
    if (key == "impl") {
      rejectImplPath(rest, parentDirectory(path));
      const std::string full = joinPath(parentDirectory(path), rest);
      if (!fileExists(full)) fail("清单里的实现不存在 " + rest);
      if (!implementations.insert(full)) fail("清单里的实现重复 " + rest);
      manifest.impls.push_back(full);
      continue;
    }
    if (key == "zdll") {
      if (sawZdll) fail("清单里的 zdll 重复 " + rest);
      rejectManifestRelative(rest, false);
      sawZdll = true;
      manifest.zdll = rest;
      continue;
    }
    if (key == "version") {
      if (sawVersion) fail("清单里的 version 重复 " + rest);
      sawVersion = true;
      if (!parseModuleVersion(rest, manifest.version)) fail("清单里的 version 不合法 " + rest);
      manifest.versionSet = true;
      continue;
    }
    if (key == "abi") {
      if (sawAbi) fail("清单里的 abi 重复 " + rest);
      sawAbi = true;
      if (rest.empty()) fail("清单里的 abi 不合法");
      long long value = 0;
      for (const char ch : rest) {
        if (ch < '0' || ch > '9') fail("清单里的 abi 不合法 " + rest);
        value = value * 10 + (ch - '0');
        if (value > 1000000) fail("清单里的 abi 不合法 " + rest);
      }
      manifest.abi = static_cast<int>(value);
      manifest.abiSet = true;
      continue;
    }
    if (key == "depends" || key == "requires") {
      const std::vector<std::string> tokens = splitSpaces(rest);
      if (tokens.size() != 2 && tokens.size() != 4) {
        fail("清单里的依赖要写成 " + key + " 模块 约束 [abi N]");
      }
      validateModuleName(tokens[0]);
      ModuleDependency dep;
      dep.module = tokens[0];
      if (!parseVersionConstraint(tokens[1], dep.constraint)) {
        fail("清单里的版本约束不合法 " + tokens[1]);
      }
      if (tokens.size() == 4) {
        if (tokens[2] != "abi") fail("清单里的依赖只接受可选的 abi N: " + rest);
        long long value = 0;
        for (const char ch : tokens[3]) {
          if (ch < '0' || ch > '9') fail("清单里的依赖 abi 不合法 " + tokens[3]);
          value = value * 10 + (ch - '0');
          if (value > 1000000) fail("清单里的依赖 abi 不合法 " + tokens[3]);
        }
        dep.hasAbi = true;
        dep.requiredAbi = static_cast<int>(value);
      }
      manifest.depends.push_back(std::move(dep));
      continue;
    }
    fail("清单里有不认识的字段 " + key);
  }
  if (!sawModule) fail("清单缺少模块名 " + path);
  if (manifest.abi > kCurrentModuleAbi) {
    fail("模块 " + module + " 的 ABI 版本 " + std::to_string(manifest.abi) + " 不受支持（当前支持 0.." +
         std::to_string(kCurrentModuleAbi) + "）");
  }
  /* 方向 B：动态库元数据检查。旧清单没有 zdll 或旁边没有 .obrmeta 时不要求文件存在。 */
  if (!manifest.zdll.empty()) {
    const std::string sidecar = joinPath(parentDirectory(path), manifest.zdll) + ".obrmeta";
    if (fileExists(sidecar)) {
      ModuleSidecarMeta meta;
      std::string reason;
      if (!readModuleSidecar(sidecar, meta, reason)) fail("动态库元数据不合法 " + manifest.zdll + ": " + reason);
      if (meta.module != module) {
        fail("动态库元数据的模块名不一致：清单 " + module + "，侧车 " + meta.module);
      }
      if (meta.abi > kCurrentModuleAbi) {
        fail("动态库 " + manifest.zdll + " 的 ABI 版本 " + std::to_string(meta.abi) + " 不受支持");
      }
      if (manifest.abiSet && meta.abi != manifest.abi) {
        fail("动态库 ABI 不兼容：模块 " + module + " 清单 abi " + std::to_string(manifest.abi) +
             "，侧车 abi " + std::to_string(meta.abi));
      }
      if (manifest.versionSet && compareModuleVersions(meta.version, manifest.version) != 0) {
        fail("动态库版本不兼容：模块 " + module + " 清单版本 " + moduleVersionText(manifest.version) +
             "，侧车版本 " + moduleVersionText(meta.version));
      }
    }
  }
  return manifest;
}

std::string moduleZdllPath(const std::string& module) {
  for (const auto& item : retainedZdllPaths) {
    if (item.first == module) return item.second;
  }
  return {};
}

void collectModuleOrder(const std::vector<SourceFile>& sources,
                        const std::function<std::vector<std::string>(const std::string&)>& importsOf,
                        std::vector<std::string>& order) {
  std::map<std::string, std::vector<std::string>> imports;
  std::set<std::string> known;
  const auto importsOfCached = [&](const std::string& name) {
    const auto found = imports.find(name);
    if (found != imports.end()) return found->second;
    const std::vector<std::string> list = importsOf(name);
    imports.emplace(name, list);
    return list;
  };
  for (const SourceFile& source : sources) {
    for (const std::string& imported : source.imports) {
      if (!known.insert(imported).second) continue;
      importsOfCached(imported);
      order.push_back(imported);
    }
  }
  std::set<std::string> visiting;
  const auto collectMissing = [&](const auto& self, const std::string& name, std::vector<std::string>& chain) -> void {
    if (known.count(name) != 0 || visiting.count(name) != 0) return;
    visiting.insert(name);
    const std::vector<std::string> nested = importsOfCached(name);
    for (const std::string& inner : nested) self(self, inner, chain);
    visiting.erase(name);
    if (known.insert(name).second) chain.push_back(name);
  };
  std::size_t index = 0;
  while (index < order.size()) {
    const std::vector<std::string> nested = importsOfCached(order[index]);
    std::vector<std::string> chain;
    for (const std::string& inner : nested) collectMissing(collectMissing, inner, chain);
    if (!chain.empty()) {
      order.insert(order.begin() + static_cast<std::ptrdiff_t>(index), chain.begin(), chain.end());
      continue;
    }
    index += 1;
  }
}

namespace {

struct ConstraintEntry {
  int id = 0;
  VersionConstraint constraint;
  std::string origin;
  int requiredAbi = -1;
};

struct SelectedModule {
  std::string module;
  std::string path;
  ModuleVersion version;
  ModuleManifest manifest;
  bool manifestRead = false;
  HeaderFile header;
  std::vector<int> contributionIds;
};

struct ResolutionCache {
  FileCache files;
  std::map<std::string, ModuleManifest> manifestCache;
  std::map<std::string, HeaderFile> headerCache;

  const ModuleManifest& manifestFor(const std::string& module, const std::string& path) {
    const std::string key = module + "\n" + path;
    const auto found = manifestCache.find(key);
    if (found != manifestCache.end()) return found->second;
    ModuleManifest manifest = readModuleManifest(module, path);
    return manifestCache.emplace(key, std::move(manifest)).first->second;
  }

  const HeaderFile& parsedHeader(const std::string& module, const std::string& path) {
    const auto key = module + "\n" + path;
    auto [pos, fresh] = headerCache.try_emplace(key);
    if (fresh) pos->second = headerFrom(module, path);
    return pos->second;
  }
};

struct HeaderResolver {
  const std::vector<std::string>& directories;
  bool fullCompile;
  ResolutionCache& cache;
  // Candidate order and wildcard expansion depend on the current search
  // directories, which can grow as manifests introduce more source files.
  std::unordered_map<std::string, std::vector<std::string>> candidatesByName;

  static std::string constraintSummary(const std::vector<ConstraintEntry>& entries) {
    std::string text;
    for (const ConstraintEntry& entry : entries) {
      if (!text.empty()) text += ", ";
      if (!entry.origin.empty()) text += entry.origin + ": ";
      text += describeVersionConstraint(entry.constraint);
    }
    return text.empty() ? "*" : text;
  }

  SelectedModule selectModule(const std::string& module, const std::vector<ConstraintEntry>& constraints) {
    auto [pos, fresh] = candidatesByName.try_emplace(module);
    if (fresh) pos->second = collectCandidateHeaders(module, directories, cache.files);
    const auto& candidates = pos->second;
    bool allAny = true;
    for (const ConstraintEntry& entry : constraints) {
      if (!entry.constraint.any) allAny = false;
    }
    const bool readManifests = fullCompile || !allAny || candidates.size() > 1;
    SelectedModule selected;
    selected.module = module;
    if (!readManifests && candidates.size() == 1) {
      selected.path = candidates[0];
      return selected;
    }
    struct Info {
      std::string path;
      ModuleManifest manifest;
    };
    std::vector<Info> infos;
    infos.reserve(candidates.size());
    bool anyVersioned = false;
    for (const std::string& path : candidates) {
      Info info;
      info.path = path;
      info.manifest = cache.manifestFor(module, path);
      if (info.manifest.versionSet || info.manifest.abiSet || !info.manifest.depends.empty()) anyVersioned = true;
      infos.push_back(std::move(info));
    }
    if (candidates.size() > 1 && !anyVersioned && allAny) {
      fail("模块名对应了两个头文件 " + module);
    }
    std::vector<Info*> matching;
    for (Info& info : infos) {
      bool ok = true;
      for (const ConstraintEntry& entry : constraints) {
        if (!versionSatisfies(entry.constraint, info.manifest.version)) {
          ok = false;
          break;
        }
      }
      if (ok) matching.push_back(&info);
    }
    if (matching.empty()) {
      std::string available;
      for (const Info& info : infos) {
        if (!available.empty()) available += ", ";
        available += moduleVersionText(info.manifest.version);
      }
      fail("模块 " + module + " 的版本冲突：需要 " + constraintSummary(constraints) + "，候选 " + available);
    }
    Info* best = matching[0];
    for (Info* item : matching) {
      if (compareModuleVersions(item->manifest.version, best->manifest.version) > 0) best = item;
    }
    int tieCount = 0;
    for (Info* item : matching) {
      if (compareModuleVersions(item->manifest.version, best->manifest.version) == 0) tieCount += 1;
    }
    if (tieCount > 1) {
      if (best->manifest.version.major == 0 && best->manifest.version.minor == 0 &&
          best->manifest.version.patch == 0 && !anyVersioned) {
        fail("模块名对应了两个头文件 " + module);
      }
      fail("模块版本歧义 " + module + " " + moduleVersionText(best->manifest.version) + " 对应多个头文件");
    }
    for (const ConstraintEntry& entry : constraints) {
      if (entry.requiredAbi < 0) continue;
      if (entry.requiredAbi != best->manifest.abi) {
        fail("模块依赖的 ABI 不兼容：" + entry.origin + " 需要 " + module + " 的 ABI " +
             std::to_string(entry.requiredAbi) + "，实际 " + std::to_string(best->manifest.abi));
      }
    }
    selected.path = best->path;
    selected.version = best->manifest.version;
    selected.manifest = best->manifest;
    selected.manifestRead = true;
    return selected;
  }
};

std::vector<HeaderFile> resolveHeaders(const std::vector<std::string>& directories,
                                       std::vector<SourceFile>& sources,
                                       bool fullCompile, ResolutionCache& cache) {
  for (SourceFile& source : sources) {
    syncConstraintSlots(source.imports, source.importConstraints);
    expandStarImports(source.imports, source.importConstraints, directories);
  }
  HeaderResolver resolver{directories, fullCompile, cache};
  std::map<std::string, std::vector<ConstraintEntry>> constraints;
  std::map<std::string, SelectedModule> selected;
  std::set<std::string> baseModules;
  std::deque<std::string> queue;
  std::set<std::string> inQueue;
  int nextConstraintId = 1;
  auto enqueue = [&](const std::string& name) {
    if (selected.count(name) == 0 && constraints.find(name) == constraints.end()) return;
    if (inQueue.insert(name).second) queue.push_back(name);
  };
  auto addConstraint = [&](const std::string& target, const std::string& text, const std::string& origin,
                           int requiredAbi, std::vector<int>* ids) {
    ConstraintEntry entry;
    entry.id = nextConstraintId++;
    entry.origin = origin;
    entry.requiredAbi = requiredAbi;
    const std::string effective = text.empty() ? "*" : text;
    if (!parseVersionConstraint(effective, entry.constraint)) {
      fail("模块版本约束不合法 " + effective);
    }
    if (ids != nullptr) ids->push_back(entry.id);
    constraints[target].push_back(entry);
    enqueue(target);
  };
  for (const SourceFile& source : sources) {
    for (std::size_t index = 0; index < source.imports.size(); index += 1) {
      const std::string& imported = source.imports[index];
      const std::string constraint = index < source.importConstraints.size() ? source.importConstraints[index] : "";
      baseModules.insert(imported);
      addConstraint(imported, constraint, "源文件 " + source.path, -1, nullptr);
    }
  }
  auto removeContributions = [&](SelectedModule& item) {
    for (const int id : item.contributionIds) {
      for (auto it = constraints.begin(); it != constraints.end(); ++it) {
        auto& list = it->second;
        list.erase(std::remove_if(list.begin(), list.end(),
                                  [&](const ConstraintEntry& entry) { return entry.id == id; }),
                   list.end());
      }
    }
    item.contributionIds.clear();
  };
  auto reachableModules = [&]() {
    std::set<std::string> reachable;
    std::deque<std::string> work;
    for (const std::string& name : baseModules) {
      if (reachable.insert(name).second) work.push_back(name);
    }
    while (!work.empty()) {
      const std::string name = work.front();
      work.pop_front();
      const auto found = selected.find(name);
      if (found == selected.end()) continue;
      const SelectedModule& item = found->second;
      for (const std::string& inner : item.header.imports) {
        if (reachable.insert(inner).second) work.push_back(inner);
      }
      if (fullCompile) {
        for (const ModuleDependency& dep : item.manifest.depends) {
          if (reachable.insert(dep.module).second) work.push_back(dep.module);
        }
      }
    }
    return reachable;
  };
  std::size_t iterations = 0;
  for (;;) {
    while (!queue.empty()) {
      if (++iterations > 200000) fail("模块版本求解不收敛");
      const std::string module = queue.front();
      queue.pop_front();
      inQueue.erase(module);
      const auto constraintIt = constraints.find(module);
      if (constraintIt == constraints.end() || constraintIt->second.empty()) continue;
      SelectedModule next = resolver.selectModule(module, constraintIt->second);
      const auto existing = selected.find(module);
      if (existing != selected.end() && existing->second.path == next.path &&
          compareModuleVersions(existing->second.version, next.version) == 0 &&
          existing->second.manifestRead == next.manifestRead) {
        continue;
      }
      if (existing != selected.end()) removeContributions(existing->second);
      next.header = cache.parsedHeader(module, next.path);
      expandStarImports(next.header.imports, next.header.importConstraints, directories);
      next.header.name = module;
      selected[module] = std::move(next);
      SelectedModule& stored = selected[module];
      for (std::size_t index = 0; index < stored.header.imports.size(); index += 1) {
        const std::string constraint = index < stored.header.importConstraints.size()
                                           ? stored.header.importConstraints[index]
                                           : std::string();
        addConstraint(stored.header.imports[index], constraint, "头文件 " + module, -1,
                      &stored.contributionIds);
      }
      if (fullCompile) {
        for (const ModuleDependency& dep : stored.manifest.depends) {
          addConstraint(dep.module, dep.constraint.text, "清单 " + module,
                        dep.hasAbi ? dep.requiredAbi : -1, &stored.contributionIds);
        }
      }
      // Initial selection can only add constraints, and addConstraint has
      // already scheduled their targets. Replacement also removes old edges.
      if (existing != selected.end()) for (const auto& item : selected) enqueue(item.first);
    }
    const std::set<std::string> reachable = reachableModules();
    bool pruned = false;
    for (auto it = selected.begin(); it != selected.end();) {
      if (reachable.count(it->first) == 0) {
        removeContributions(it->second);
        it = selected.erase(it);
        pruned = true;
      } else {
        ++it;
      }
    }
    if (!pruned) break;
    for (const auto& item : selected) enqueue(item.first);
  }
  if (fullCompile) {
    std::map<std::string, int> state;
    std::vector<std::string> stack;
    const auto visit = [&](const auto& self, const std::string& name) -> void {
      if (state[name] == 2) return;
      if (state[name] == 1) {
        std::string chain;
        bool started = false;
        for (const std::string& item : stack) {
          if (item == name) started = true;
          if (started) chain += item + " -> ";
        }
        chain += name;
        fail("模块依赖成环 " + chain);
      }
      state[name] = 1;
      stack.push_back(name);
      const auto found = selected.find(name);
      if (found != selected.end()) {
        for (const ModuleDependency& dep : found->second.manifest.depends) {
          if (selected.count(dep.module) != 0) self(self, dep.module);
        }
      }
      stack.pop_back();
      state[name] = 2;
    };
    for (const auto& item : selected) visit(visit, item.first);
  }
  const auto importsOf = [&](const std::string& name) {
    const auto found = selected.find(name);
    if (found == selected.end()) return std::vector<std::string>();
    std::vector<std::string> list = found->second.header.imports;
    if (fullCompile) {
      for (const ModuleDependency& dep : found->second.manifest.depends) list.push_back(dep.module);
    }
    return list;
  };
  std::vector<std::string> order;
  collectModuleOrder(sources, importsOf, order);
  std::vector<HeaderFile> headers;
  SeenFiles seenPaths{cache.files};
  for (const std::string& name : order) {
    const auto found = selected.find(name);
    if (found == selected.end()) continue;
    if (!seenPaths.insert(found->second.header.path)) continue;
    headers.push_back(std::move(found->second.header));
  }
  return headers;
}

}  // namespace

std::vector<HeaderFile> loadHeaderFiles(const std::vector<std::string>& directories,
                                        std::vector<SourceFile>& sources) {
  ResolutionCache cache;
  return resolveHeaders(directories, sources, false, cache);
}

void expandManifestSources(std::vector<SourceFile>& sources, std::vector<HeaderFile>& headers,
                           const std::vector<std::string>& includes, const char* argv0,
                           const std::function<SourceFile(const std::string& path)>& parseFile) {
  retainedZdllPaths.clear();
  std::map<std::string, std::string> foundZdll;
  std::vector<std::string> paths;
  ResolutionCache cache;
  SeenFiles seenSources{cache.files};
  for (const SourceFile& source : sources) {
    paths.push_back(source.path);
    seenSources.insert(source.path);
  }
  for (;;) {
    const std::vector<std::string> directories = moduleSearchDirectories(paths, includes, argv0);
    headers = resolveHeaders(directories, sources, true, cache);
    bool grew = false;
    for (const HeaderFile& header : headers) {
      const auto& manifest = cache.manifestFor(header.name, header.path);
      if (!manifest.zdll.empty()) foundZdll[header.name] = manifest.zdll;
      for (const std::string& impl : manifest.impls) {
        if (!seenSources.insert(impl)) continue;
        sources.push_back(parseFile(impl));
        paths.push_back(sources.back().path);
        grew = true;
      }
    }
    if (!grew) {
      publishRetainedZdll(headers, foundZdll);
      return;
    }
  }
}

void assignModuleNames(std::vector<SourceFile>& sources, const std::vector<HeaderFile>& headers) {
  std::unordered_map<std::string, std::vector<const HeaderFile*>> byStem;
  for (const auto& header : headers) byStem[stemOf(header.path, ".mr")].push_back(&header);
  for (SourceFile& source : sources) {
    const std::string directory = parentDirectory(source.path);
    const std::string stem = stemOf(source.path, ".obr");
    std::string matched;
    std::string matchedPath;
    for (const auto* item : byStem[stem]) {
      const auto& header = *item;
      if (!sameFile(parentDirectory(header.path), directory)) continue;
      if (!matched.empty() && matched != header.name) {
        if (!sameFile(matchedPath, header.path)) fail("模块名对应了两个头文件 " + stem);
        if (header.name.find('.') != std::string::npos && matched.find('.') == std::string::npos) {
          matched = header.name;
          matchedPath = header.path;
        }
        continue;
      }
      matched = header.name;
      matchedPath = header.path;
    }
    source.moduleName = matched.empty() ? stem : matched;
  }
}

}  // namespace obr
