#include "Resolve.hpp"

#include "../Diagnostic.hpp"
#include "../Parser.hpp"

#include <filesystem>
#include <fstream>
#include <iostream>
#include <map>
#include <set>
#include <sstream>
#include <string>
#include <utility>
#include <vector>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#endif

namespace obr {
namespace {

std::string readText(const std::string& path) {
  std::ifstream input(path, std::ios::binary);
  if (!input) fail("打不开 " + path);
  std::ostringstream buffer;
  buffer << input.rdbuf();
  return buffer.str();
}

bool fileExists(const std::string& path) {
  std::ifstream input(path, std::ios::binary);
  return static_cast<bool>(input);
}

bool sameFile(const std::string& left, const std::string& right) {
  if (left == right) return true;
  std::error_code error;
  return std::filesystem::equivalent(left, right, error);
}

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

/**
 * 清单路径都相对清单文件所在目录。这里只看字符串，不访问磁盘。
 * 空串、空段和单独的 `.` 是「清单路径不合法」。
 * 以 `/`、`\` 开头，或盘符后紧跟斜线，是「清单路径不能是绝对路径」。
 * `zdll` 不接受 `..`。官方库组目录里的 `impl` 可以有一层 `..`，
 * 例如 `../text/num.obr`，再向上仍是「清单路径不能包含 ..」。
 * `impl` 还要再要求 `.obr` 并检查文件在不在。
 * `zdll` 停在这一步：不打开、不要求存在、不链入。通过后原样留下那一串相对路径。
 */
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

/* 这些库的函数体在头文件旁边的同名 .obr。完整链接时自动并进，调用方不必再写上命令行。
   atomic 仍是内建，不在这里。 */
bool linkSiblingObr(const std::string& module) {
  return module == "obr.sys.math" || module == "obr.sys.os" || module == "obr.sys.smp" || module == "obr.draw.font" || module == "obr.draw.ui" || module == "obr.gpu";
}

std::string siblingObrPath(const std::string& headerPath) {
  if (headerPath.size() < 3 || headerPath.compare(headerPath.size() - 3, 3, ".mr") != 0) return {};
  const std::string path = headerPath.substr(0, headerPath.size() - 3) + ".obr";
  if (!fileExists(path)) return {};
  return path;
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
  header.decls = std::move(parsed.functions);
  header.structs = std::move(parsed.structs);
  header.unions = std::move(parsed.unions);
  header.enums = std::move(parsed.enums);
  header.consts = std::move(parsed.consts);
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

/** 最近一次 `expandManifestSources` 正常返回后留下的 `模块名 → 相对路径`。失败或尚未展开时为空。 */
std::vector<std::pair<std::string, std::string>> retainedZdllPaths;

/**
 * 按这次装载到的头文件顺序发布路径。
 * 标准输出一行 `zdll 模块名 相对路径`，路径就是清单里的那一串，方便完整编译后读回。
 * 不写进程序二进制，也不打开那个文件。
 */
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
  const std::filesystem::path executable = std::filesystem::absolute(argv0, error);
  if (error) return directories;
  const std::filesystem::path parent = executable.parent_path();
  directories.push_back((parent / "lib").string());
  directories.push_back((parent.parent_path() / "lib").string());
  return directories;
}

/* `import obr.a.*;` 的前缀。星号只能贴在末尾，中间出现星号直接拒绝。 */
bool starImport(const std::string& name) {
  const std::size_t star = name.find('*');
  if (star == std::string::npos) return false;
  const bool atEnd = name.size() >= 3 && name[name.size() - 1] == '*' && name[name.size() - 2] == '.'
    && name.find('*', star + 1) == std::string::npos;
  if (!atEnd) fail("星号不能出现在模块名中间");
  return true;
}

/* 命令行路径在 Windows 上是系统 ANSI。窄字符串直接交给 filesystem 会按 UTF-8 解码，
   中文目录会抛 filesystem_error 把进程打掉。先换成宽路径再列目录。 */
std::filesystem::path nativeDirectory(const std::string& directory) {
  if (directory.empty() || directory == ".") return std::filesystem::path(".");
#ifdef _WIN32
  const int count = MultiByteToWideChar(CP_ACP, 0, directory.data(), static_cast<int>(directory.size()), nullptr, 0);
  if (count <= 0) return {};
  std::wstring wide(static_cast<std::size_t>(count), L'\0');
  MultiByteToWideChar(CP_ACP, 0, directory.data(), static_cast<int>(directory.size()), wide.data(), count);
  return std::filesystem::path(std::move(wide));
#else
  return std::filesystem::path(directory);
#endif
}

std::filesystem::path childDirectory(const std::string& directory, const std::string& prefix) {
  std::filesystem::path folder = nativeDirectory(directory);
  if (folder.empty()) return {};
  std::string segment;
  const auto push = [&]() {
    if (!segment.empty()) folder /= segment;
    segment.clear();
  };
  for (char unit : prefix) {
    if (unit == '.') push();
    else segment.push_back(unit);
  }
  push();
  return folder;
}

/**
 * `obr/a/` 目录里的 `*.mr` 是直接子模块，名字是前缀加文件主名。
 * 子目录不进去。同一模块在两个目录各有一份不同文件时，和点名 import 一样拒绝。
 */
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
        const std::string filename = item.path().filename().string();
        if (filename.size() < 4 || filename.compare(filename.size() - 3, 3, ".mr") != 0) continue;
        const std::string stem = filename.substr(0, filename.size() - 3);
        if (stem.empty()) continue;
        const std::string module = prefix + "." + stem;
        validateModuleName(module);
        const std::string path = item.path().string();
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

/**
 * 把末尾星号换成这一层的直接子模块。已经点名 import 过的，或星号里重复的，不再加第二次。
 * 连续两次写出的同一个点名 import 仍各留一次。源码库的函数体仍走清单；这里不链动态库的 .obr。
 */
void expandStarImports(std::vector<std::string>& imports, const std::vector<std::string>& directories) {
  std::vector<std::string> expanded;
  std::set<std::string> included;
  std::set<std::string> explicitSeen;
  expanded.reserve(imports.size());
  for (const std::string& name : imports) {
    if (!starImport(name)) {
      if (included.count(name) != 0 && explicitSeen.count(name) == 0) {
        explicitSeen.insert(name);
        continue;
      }
      explicitSeen.insert(name);
      included.insert(name);
      expanded.push_back(name);
      continue;
    }
    const std::string prefix = name.substr(0, name.size() - 2);
    const std::vector<std::string> children = directChildModules(prefix, directories);
    for (const std::string& child : children) {
      if (!included.insert(child).second) continue;
      expanded.push_back(child);
    }
  }
  imports.swap(expanded);
}

}  // namespace

std::vector<std::string> moduleSearchDirectories(const std::vector<std::string>& inputs,
                                                 const std::vector<std::string>& includes,
                                                 const char* argv0) {
  std::vector<std::string> directories;
  for (const std::string& input : inputs) directories.push_back(parentDirectory(input));
  for (const std::string& include : includes) directories.push_back(include);
  for (const std::string& builtin : builtinLibraries(argv0)) directories.push_back(builtin);
  return directories;
}

std::string resolveModuleHeader(const std::string& module, const std::vector<std::string>& directories) {
  validateModuleName(module);
  const std::vector<std::string> relatives = headerRelatives(module);
  std::string found;
  for (const std::string& directory : directories) {
    std::vector<std::string> hits;
    for (const std::string& relative : relatives) {
      const std::string candidate = joinPath(directory, relative);
      if (!fileExists(candidate)) continue;
      hits.push_back(candidate);
    }
    /* 同一目录里平铺文件和目录文件同时存在，即使指向同一内容也拒绝。 */
    if (hits.size() > 1) fail("模块名对应了两个头文件 " + module);
    if (hits.empty()) continue;
    if (!found.empty() && !sameFile(found, hits[0])) fail("模块名对应了两个头文件 " + module);
    if (found.empty()) found = hits[0];
  }
  if (found.empty()) fail("找不到 " + module + ".mr");
  return found;
}

ModuleManifest readModuleManifest(const std::string& module, const std::string& headerPath) {
  const std::string path = manifestPathFor(headerPath);
  std::error_code error;
  if (!std::filesystem::exists(path, error) || error) return {};
  std::ifstream input(path, std::ios::binary);
  if (!input) fail("清单打不开 " + path);
  std::string text((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>());
  bool sawModule = false;
  bool sawZdll = false;
  ModuleManifest manifest;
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
      for (const std::string& earlier : manifest.impls) {
        if (sameFile(earlier, full)) fail("清单里的实现重复 " + rest);
      }
      manifest.impls.push_back(full);
      continue;
    }
    if (key == "zdll") {
      /* 本地动态库路径。任何 Obr 程序的清单都能写，不限于内核。
         至多一行。只核相对路径：空、`..`、绝对路径、写两次。
         通过后原样留下 `rest`。不打开文件，不要求文件存在，不链进这次编译，
         不下载，不求解版本，不热重载。 */
      if (sawZdll) fail("清单里的 zdll 重复 " + rest);
      rejectManifestRelative(rest, false);
      sawZdll = true;
      manifest.zdll = rest;
      continue;
    }
    /* version、registry、url 仍不认识。不把它们当成已经支持。 */
    fail("清单里有不认识的字段 " + key);
  }
  if (!sawModule) fail("清单缺少模块名 " + path);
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

std::vector<HeaderFile> loadHeaderFiles(const std::vector<std::string>& directories,
                                        std::vector<SourceFile>& sources) {
  for (SourceFile& source : sources) expandStarImports(source.imports, directories);
  std::map<std::string, HeaderFile> loaded;
  const auto importsOf = [&](const std::string& name) {
    const auto found = loaded.find(name);
    if (found != loaded.end()) return found->second.imports;
    HeaderFile header = headerFrom(name, resolveModuleHeader(name, directories));
    expandStarImports(header.imports, directories);
    const std::vector<std::string> imports = header.imports;
    loaded.emplace(name, std::move(header));
    return imports;
  };
  std::vector<std::string> order;
  collectModuleOrder(sources, importsOf, order);
  std::vector<HeaderFile> headers;
  headers.reserve(order.size());
  std::vector<std::string> seenPaths;
  for (const std::string& name : order) {
    HeaderFile header = std::move(loaded.find(name)->second);
    bool seen = false;
    for (const std::string& earlier : seenPaths) {
      if (sameFile(earlier, header.path)) seen = true;
    }
    if (seen) continue;
    seenPaths.push_back(header.path);
    headers.push_back(std::move(header));
  }
  return headers;
}

void expandManifestSources(std::vector<SourceFile>& sources, std::vector<HeaderFile>& headers,
                           const std::vector<std::string>& includes, const char* argv0,
                           const std::function<SourceFile(const std::string& path)>& parseFile) {
  /* 这次还没成功结束。失败路径不能继续报告上一次编译留下的路径。 */
  retainedZdllPaths.clear();
  std::map<std::string, std::string> foundZdll;
  std::vector<std::string> paths;
  for (const SourceFile& source : sources) paths.push_back(source.path);
  for (;;) {
    const std::vector<std::string> directories = moduleSearchDirectories(paths, includes, argv0);
    headers = loadHeaderFiles(directories, sources);
    bool grew = false;
    for (const HeaderFile& header : headers) {
      const ModuleManifest manifest = readModuleManifest(header.name, header.path);
      if (!manifest.zdll.empty()) foundZdll[header.name] = manifest.zdll;
      for (const std::string& impl : manifest.impls) {
        bool seen = false;
        for (const SourceFile& source : sources) {
          if (sameFile(source.path, impl)) seen = true;
        }
        if (seen) continue;
        sources.push_back(parseFile(impl));
        paths.push_back(sources.back().path);
        grew = true;
      }
      if (!linkSiblingObr(header.name)) continue;
      const std::string sibling = siblingObrPath(header.path);
      if (sibling.empty()) continue;
      bool seen = false;
      for (const SourceFile& source : sources) {
        if (sameFile(source.path, sibling)) seen = true;
      }
      if (seen) continue;
      sources.push_back(parseFile(sibling));
      paths.push_back(sources.back().path);
      grew = true;
    }
    if (!grew) {
      publishRetainedZdll(headers, foundZdll);
      return;
    }
  }
}

void assignModuleNames(std::vector<SourceFile>& sources, const std::vector<HeaderFile>& headers) {
  for (SourceFile& source : sources) {
    const std::string directory = parentDirectory(source.path);
    const std::string stem = stemOf(source.path, ".obr");
    std::string matched;
    std::string matchedPath;
    for (const HeaderFile& header : headers) {
      if (!sameFile(parentDirectory(header.path), directory)) continue;
      if (stemOf(header.path, ".mr") != stem) continue;
      if (!matched.empty() && matched != header.name) {
        /* 分组模块会同时以 text 和 obr.text.text 装到同一份 text.mr。这不是两份头文件。 */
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
