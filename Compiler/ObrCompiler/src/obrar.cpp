#include "support/Path.hpp"
#include "Diagnostic.hpp"
#include "image/Zbin.hpp"
#include "image/ZbinEmitter.hpp"
#include "zcp3/Zcp3Backend.hpp"
#include "protocol/ProtocolConstants.generated.hpp"

#include <algorithm>
#include <cstdio>
#include <fstream>
#include <iostream>
#include <iterator>
#include <string>
#include <vector>

static_assert(obr::protocol::kFormatCount == std::size(obr::protocol::kFormats));
static_assert(obr::protocol::kRightsMask == 31U);

namespace {

std::string baseName(const std::string& path) {
  const std::size_t slash = path.find_last_of("/\\");
  return slash == std::string::npos ? path : path.substr(slash + 1);
}

std::vector<uint8_t> readBinary(const std::string& path) {
  std::ifstream input(obr::host::nativePath(path), std::ios::binary);
  if (!input) obr::fail("打不开 " + path);
  std::vector<uint8_t> bytes((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>());
  if (!input && !input.eof()) obr::fail("读不出 " + path);
  return bytes;
}

bool isZbinMagic(const std::vector<uint8_t>& bytes) {
  return bytes.size() >= 4 && bytes[0] == 'Z' && bytes[1] == 'B' && bytes[2] == 'I' && bytes[3] == 'N';
}

void usage() {
  std::cerr << "用法: obrar r 归档.zla 文件.zlo [更多.zlo ...] [--debug] [--sort input|name]\n";
  std::cerr << "      将 ZBIN kind=4 对象打包为 kind=5 归档，供 obrld 按需提取。\n";
  std::cerr << "      obrar t 归档.zla：列出成员及其字节数。\n";
  std::cerr << "      --debug 要求每个 ZBIN 成员有同名 .debug 侧车，并写 <归档>.debug 成员映射侧车（存在成员侧车时默认也会写）。\n";
}

}  // namespace

int toolMain(int argc, char** argv) {
  try {
    std::vector<std::string> positional;
    bool sortName = false;
    bool debug = false;
    for (int index = 1; index < argc; index += 1) {
      const std::string arg = argv[index];
      if (arg == "-h" || arg == "--help") {
        usage();
        return 0;
      }
      if (arg == "-zbin" || arg == "--zbin" || arg == "-zcp3" || arg == "--zcp3") {
        continue;
      }
      if (arg == "-debug" || arg == "--debug") {
        debug = true;
        continue;
      }
      if (arg == "--sort") {
        if (index + 1 >= argc) obr::fail("--sort 需要 input 或 name");
        const std::string value = argv[++index];
        if (value == "name") sortName = true;
        else if (value == "input") sortName = false;
        else obr::fail("--sort 只接受 input 或 name");
        continue;
      }
      if (arg.starts_with('-')) obr::fail("未知选项 " + arg);
      positional.push_back(arg);
    }
    if (positional.size() < 2) {
      usage();
      return 2;
    }
    const std::string command = positional[0];
    const std::string archive = positional[1];
    if (command == "t") {
      if (positional.size() != 2) obr::fail("obrar t 只接受一个归档");
      const std::vector<uint8_t> bytes = readBinary(archive);
      if (!isZbinMagic(bytes)) obr::fail(archive + " 不是 ZBIN kind=5 归档");
      const obr::ZbinImage image = obr::parseZbinBytes(bytes, archive);
      if (image.header.kind != static_cast<uint16_t>(obr::ZbinKind::Archive)) {
        obr::fail(archive + " 不是 ZBIN kind=5 归档");
      }
      for (const obr::ZbinArchiveMember& member : image.members) {
        std::cout << member.name << " " << member.object.size() << "\n";
      }
      return 0;
    }
    if (command != "r" && command != "rc" && command != "rcs" && command != "rvc") {
      obr::fail("未知 obrar 命令 " + command);
    }
    if (positional.size() < 3) obr::fail("obrar r 至少需要一个对象");
    obr::ZbinArchiveSpec spec;
    spec.order = sortName ? obr::ZbinArchiveOrder::NameAscending : obr::ZbinArchiveOrder::InputOrder;
    std::vector<obr::Zcp3ArchiveDebugMember> debugMembers;
    for (std::size_t index = 2; index < positional.size(); ++index) {
      auto bytes = readBinary(positional[index]);
      if (!isZbinMagic(bytes)) obr::fail("不是 ZBIN kind=4 对象: " + positional[index]);
      const obr::ZbinImage image = obr::parseZbinBytes(bytes, positional[index]);
      if (image.header.kind != static_cast<uint16_t>(obr::ZbinKind::Object)) {
        obr::fail("ZBIN 归档成员必须是 kind=4 对象: " + positional[index] +
                  " kind=" + std::to_string(image.header.kind));
      }
      obr::ZbinArchiveMember member;
      member.name = baseName(positional[index]);
      const std::string sidecarPath = positional[index] + ".debug";
      const bool hasSidecar = [&]() {
        std::ifstream probe(obr::host::nativePath(sidecarPath), std::ios::binary);
        return static_cast<bool>(probe);
      }();
      if (hasSidecar) {
        obr::Zcp3ArchiveDebugMember debugMember;
        debugMember.name = member.name;
        debugMember.records = obr::parseZcp3DebugSidecar(sidecarPath);
        debugMembers.push_back(std::move(debugMember));
      } else if (debug) {
        obr::fail("--debug 缺少成员侧车: " + sidecarPath);
      }
      member.object = std::move(bytes);
      spec.members.push_back(std::move(member));
    }
    if (sortName) {
      std::sort(debugMembers.begin(), debugMembers.end(),
                [](const obr::Zcp3ArchiveDebugMember& left, const obr::Zcp3ArchiveDebugMember& right) {
                  return left.name < right.name;
                });
    }
    obr::writeZbinArchive(archive, spec);
    if (!debugMembers.empty()) {
      obr::writeZcp3ArchiveDebugSidecar(archive + ".debug", debugMembers);
    } else {
      std::filesystem::remove(obr::host::nativePath(archive + ".debug"));
    }
    return 0;
  } catch (const obr::Error& error) {
    std::cerr << "obrar: " << error.what() << "\n";
    return 1;
  }
}
