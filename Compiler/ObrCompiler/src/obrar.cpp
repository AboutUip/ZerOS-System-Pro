#include "Diagnostic.hpp"
#include "image/Archive.hpp"
#include "image/Object.hpp"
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

static_assert(obr::protocol::kFormatCount == 5);
static_assert(obr::protocol::kRightsMask == 31U);

namespace {

std::string baseName(const std::string& path) {
  const std::size_t slash = path.find_last_of("/\\");
  return slash == std::string::npos ? path : path.substr(slash + 1);
}

std::vector<uint8_t> readBinary(const std::string& path) {
  std::ifstream input(path, std::ios::binary);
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
  std::cerr << "      默认归档 ZBIN kind=4 对象为 kind=5 归档；--legacy 归档旧 ZLO1 对象为 ZLA1。\n";
  std::cerr << "      obrar t 归档.zla：列出成员。\n";
  std::cerr << "      `.zla` 是可选静态归档；obrld 可直接链接。ZBIN kind=4 成员写 kind=5 归档，--legacy 的旧 ZLO1 成员写 ZLA1。\n";
  std::cerr << "      --debug 要求每个 ZBIN 成员有同名 .debug 侧车，并写 <归档>.debug 成员映射侧车（存在成员侧车时默认也会写）。\n";
}

}  // namespace

int main(int argc, char** argv) {
  try {
    std::vector<std::string> positional;
    bool forceZbin = false;
    bool forceLegacy = false;
    bool sortName = false;
    bool debug = false;
    for (int index = 1; index < argc; index += 1) {
      const std::string arg = argv[index];
      if (arg == "-h" || arg == "--help") {
        usage();
        return 0;
      }
      if (arg == "-zbin" || arg == "--zbin" || arg == "-zcp3") {
        forceZbin = true;
        continue;
      }
      if (arg == "-legacy" || arg == "--legacy") {
        forceLegacy = true;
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
      positional.push_back(arg);
    }
    if (positional.size() < 2) {
      usage();
      return 2;
    }
    const std::string command = positional[0];
    const std::string archive = positional[1];
    if (forceZbin && forceLegacy) obr::fail("-legacy/--legacy 不能与 --zbin/-zcp3 同时使用");
    if (command == "t") {
      const std::vector<uint8_t> bytes = readBinary(archive);
      if (isZbinMagic(bytes)) {
        const obr::ZbinImage image = obr::parseZbinBytes(bytes, archive);
        if (image.header.kind != static_cast<uint16_t>(obr::ZbinKind::Archive)) {
          obr::fail(archive + " 不是 ZBIN kind=5 归档");
        }
        for (const obr::ZbinArchiveMember& member : image.members) {
          std::cout << member.name << " " << member.object.size() << "\n";
        }
        return 0;
      }
      for (const obr::ArchiveMember& member : obr::readArchive(archive)) {
        std::cout << member.name << " " << member.data.size() << "\n";
      }
      return 0;
    }
    if (command != "r" && command != "rc" && command != "rcs" && command != "rvc") {
      obr::fail("未知 obrar 命令 " + command);
    }
    if (positional.size() < 3) obr::fail("obrar r 至少需要一个对象");
    std::vector<std::vector<uint8_t>> memberBytes;
    memberBytes.reserve(positional.size() - 2);
    const bool anyZbinMode = !forceLegacy;
    for (std::size_t index = 2; index < positional.size(); index += 1) {
      const std::string& path = positional[index];
      std::vector<uint8_t> bytes = readBinary(path);
      const bool zbin = isZbinMagic(bytes);
      if (anyZbinMode) {
        if (!zbin) {
          if (bytes.size() >= 4 && bytes[0] == 'Z' && bytes[1] == 'L' && bytes[2] == 'O' && bytes[3] == '1') {
            obr::fail("旧 ZLO1 对象不能进入默认 ZBIN 归档（用 --legacy 写 ZLA1）: " + path);
          }
          obr::fail("不是 ZBIN kind=4 对象: " + path);
        }
      } else {
        if (zbin) obr::fail("ZBIN 对象需要默认 ZBIN 归档模式（不要同时加 --legacy）: " + path);
        if (bytes.size() < 4 || bytes[0] != 'Z' || bytes[1] != 'L' || bytes[2] != 'O' || bytes[3] != '1') {
          obr::fail("--legacy 只接受 ZLO1 对象: " + path);
        }
        if (path.size() < 5 || path.compare(path.size() - 4, 4, ".zlo") != 0) {
          obr::fail("只接受 .zlo 成员 " + path);
        }
      }
      memberBytes.push_back(std::move(bytes));
    }
    if (anyZbinMode) {
      obr::ZbinArchiveSpec spec;
      spec.order = sortName ? obr::ZbinArchiveOrder::NameAscending : obr::ZbinArchiveOrder::InputOrder;
      std::vector<obr::Zcp3ArchiveDebugMember> debugMembers;
      for (std::size_t index = 0; index < memberBytes.size(); index += 1) {
        if (!isZbinMagic(memberBytes[index])) obr::fail("不是 ZBIN kind=4 对象: " + positional[index + 2]);
        const obr::ZbinImage image = obr::parseZbinBytes(memberBytes[index], positional[index + 2]);
        if (image.header.kind != static_cast<uint16_t>(obr::ZbinKind::Object)) {
          obr::fail("ZBIN 归档成员必须是 kind=4 对象: " + positional[index + 2] +
                    " kind=" + std::to_string(image.header.kind));
        }
        obr::ZbinArchiveMember member;
        member.name = baseName(positional[index + 2]);
        const std::string sidecarPath = positional[index + 2] + ".debug";
        const bool hasSidecar = [&]() {
          std::ifstream probe(sidecarPath, std::ios::binary);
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
        member.object = std::move(memberBytes[index]);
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
        std::remove((archive + ".debug").c_str());
      }
      return 0;
    }
    std::vector<obr::ArchiveMember> members;
    for (std::size_t index = 0; index < memberBytes.size(); index += 1) {
      const std::string& path = positional[index + 2];
      if (path.size() < 5 || path.compare(path.size() - 4, 4, ".zlo") != 0) {
        obr::fail("只接受 .zlo 成员 " + path);
      }
      obr::ObjectData object = obr::readObjectBytes(memberBytes[index], path);
      (void)object;
      obr::ArchiveMember member;
      member.name = baseName(path);
      member.data = std::move(memberBytes[index]);
      members.push_back(std::move(member));
    }
    obr::writeArchive(archive, members);
    return 0;
  } catch (const obr::Error& error) {
    std::cerr << "obrar: " << error.what() << "\n";
    return 1;
  }
}
