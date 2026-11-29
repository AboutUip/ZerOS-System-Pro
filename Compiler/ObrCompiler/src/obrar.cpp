#include "Diagnostic.hpp"
#include "image/Archive.hpp"
#include "image/Object.hpp"

#include <fstream>
#include <iostream>
#include <string>
#include <vector>

namespace {

std::string baseName(const std::string& path) {
  const std::size_t slash = path.find_last_of("/\\");
  return slash == std::string::npos ? path : path.substr(slash + 1);
}

void usage() {
  std::cerr << "用法: obrar r 归档.zla 文件.zlo [更多.zlo ...]\n";
  std::cerr << "      obrar t 归档.zla：列出成员。\n";
  std::cerr << "      `.zla` 是可选静态归档；obrld 可直接链接。\n";
}

}  // namespace

int main(int argc, char** argv) {
  try {
    if (argc >= 2 && (std::string(argv[1]) == "-h" || std::string(argv[1]) == "--help")) {
      usage();
      return 0;
    }
    if (argc < 3) {
      usage();
      return 2;
    }
    const std::string command = argv[1];
    const std::string archive = argv[2];
    if (command == "t") {
      for (const obr::ArchiveMember& member : obr::readArchive(archive)) {
        std::cout << member.name << " " << member.data.size() << "\n";
      }
      return 0;
    }
    if (command != "r" && command != "rc" && command != "rcs" && command != "rvc") {
      obr::fail("未知 obrar 命令 " + command);
    }
    if (argc < 4) obr::fail("obrar r 至少需要一个 .zlo");
    std::vector<obr::ArchiveMember> members;
    for (int index = 3; index < argc; index += 1) {
      const std::string path = argv[index];
      if (path.size() < 5 || path.compare(path.size() - 4, 4, ".zlo") != 0) {
        obr::fail("只接受 .zlo 成员 " + path);
      }
      obr::ObjectData object = obr::readObject(path);
      (void)object;
      std::ifstream input(path, std::ios::binary);
      if (!input) obr::fail("打不开 " + path);
      obr::ArchiveMember member;
      member.name = baseName(path);
      member.data.assign(std::istreambuf_iterator<char>(input), std::istreambuf_iterator<char>());
      members.push_back(std::move(member));
    }
    obr::writeArchive(archive, members);
    return 0;
  } catch (const obr::Error& error) {
    std::cerr << "obrar: " << error.what() << "\n";
    return 1;
  }
}
