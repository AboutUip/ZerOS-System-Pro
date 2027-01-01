#include "../src/protocol/ProtocolConstants.generated.hpp"

#include <string_view>
#include <iterator>
#include <iostream>

int main() {
  using namespace obr::protocol;
  static_assert(kProtocolCount == std::size(kProtocolIds));
  static_assert(kProtocolCount == std::size(kProtocolCacheKeys));
  static_assert(kFormatCount == std::size(kFormats));
  static_assert(kWireWordBytes == 8);
  static_assert(kWireSqWords == 12 && kWireSqBytes == 96 && kWireSqAlignBytes == 8);
  static_assert(kWireCqWords == 8 && kWireCqBytes == 64);
  static_assert(kWireVectorWords == 2 && kWireVectorBytes == 16 && kWireVectorAlignBytes == 8);
  static_assert(kImageHeaderBytes == 64 && kImageDirectoryEntryBytes == 48);
  static_assert(kRightsMask == 31);
  static_assert(kFormats[0].magic == "ZBIN");
  static_assert(kSourceIdentitySha256.size() == 64);
  static_assert(kLayoutSha256.size() == 64);
  static_assert(kProtocolTreeSha256.size() == 64);
  static_assert(kFormats[0].magic == "ZBIN" && kFormats[0].version == 1 && kFormats[0].kindCode == 1);
  static_assert(kFormats[4].kindCode == 5);
  static_assert(kSections[0].code == 1 && kSections[0].name == "CODE");
  static_assert(kSections[0].rights == 5 && kSections[0].alignmentMin == 16 && kSections[0].sizeMultiple == 16);
  static_assert(kSections[6].code == 7 && kSections[6].name == "MEMBERS");

  std::cout << kRegistryVersion << ' ' << kProtocolCount << ' ' << kTombstoneCount << ' ' << kFormatCount << '\n';
  for (std::size_t index = 0; index < std::size(kProtocolIds); ++index) {
    if (kProtocolIds[index].empty() || kProtocolCacheKeys[index].empty()) return 9;
    if (kProtocolCacheKeys[index].find(kProtocolIds[index]) != 0) return 10;
    std::cout << kProtocolIds[index] << ' ' << kProtocolCacheKeys[index] << '\n';
  }
  for (const auto& field : kConfigFields) {
    if (field.protocol.empty() || field.name.empty() || field.unit.empty()) return 1;
    if (field.min > field.max) return 2;
  }
  if (kVectorsJson.empty()) return 3;
  if (kVectorsJson.find(kVectorsSha256) == std::string_view::npos) return 4;
  if (kVectorsJson.find("zeros.protocol.vectors/1") == std::string_view::npos) return 5;
  if (kVectorsJson.find(kSourceIdentitySha256) == std::string_view::npos) return 11;
  if (kVectorsJson.find(kLayoutSha256) == std::string_view::npos) return 12;
  if (kVectorsJson.find("zeros.protocol.source/1") == std::string_view::npos) return 13;
  for (const auto& format : kFormats) {
    if (format.id.empty() || format.magic.size() != 4 || format.version != 1) return 6;
  }
  for (const auto& section : kSections) {
    if (section.code == 0 || section.name.empty() || section.rights == 0 || section.rights > kRightsMask) return 7;
    if ((section.rights & 2U) != 0 && (section.rights & 4U) != 0) return 8;
    if (section.alignmentMin == 0 || (section.alignmentMin & (section.alignmentMin - 1U)) != 0) return 14;
    if (section.sizeMultiple == 0) return 15;
  }
  return 0;
}
