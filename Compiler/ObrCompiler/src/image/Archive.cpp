#include "Archive.hpp"

#include "../Diagnostic.hpp"

#include <algorithm>
#include <fstream>
#include <set>

namespace obr {
namespace {

constexpr uint8_t kMagic[4] = {'Z', 'L', 'A', '1'};
constexpr uint32_t kFormatVersion = 1;
constexpr uint64_t kHeaderSize = 64;
constexpr uint64_t kEntrySize = 32;

void append32(std::vector<uint8_t>& out, uint32_t value) {
  for (int shift = 0; shift < 32; shift += 8) out.push_back(static_cast<uint8_t>(value >> shift));
}

void append64(std::vector<uint8_t>& out, uint64_t value) {
  for (int shift = 0; shift < 64; shift += 8) out.push_back(static_cast<uint8_t>(value >> shift));
}

void patch32(std::vector<uint8_t>& out, std::size_t at, uint32_t value) {
  for (int shift = 0; shift < 32; shift += 8) out[at + static_cast<std::size_t>(shift / 8)] = static_cast<uint8_t>(value >> shift);
}

void patch64(std::vector<uint8_t>& out, std::size_t at, uint64_t value) {
  for (int shift = 0; shift < 64; shift += 8) out[at + static_cast<std::size_t>(shift / 8)] = static_cast<uint8_t>(value >> shift);
}

uint8_t at8(const std::vector<uint8_t>& data, std::size_t at, const std::string& label) {
  if (at >= data.size()) fail("ZLA1 截断 " + label);
  return data[at];
}

uint32_t at32(const std::vector<uint8_t>& data, std::size_t at, const std::string& label) {
  uint32_t value = 0;
  for (int shift = 0; shift < 32; shift += 8) value |= static_cast<uint32_t>(at8(data, at + static_cast<std::size_t>(shift / 8), label)) << shift;
  return value;
}

uint64_t at64(const std::vector<uint8_t>& data, std::size_t at, const std::string& label) {
  uint64_t value = 0;
  for (int shift = 0; shift < 64; shift += 8) value |= static_cast<uint64_t>(at8(data, at + static_cast<std::size_t>(shift / 8), label)) << shift;
  return value;
}

uint64_t alignTo(uint64_t value, uint64_t align) {
  return (value + align - 1) & ~(align - 1);
}

}  // namespace

std::vector<ArchiveMember> readArchiveBytes(const std::vector<uint8_t>& data, const std::string& label) {
  if (data.size() < kHeaderSize) fail("ZLA1 归档太短 " + label);
  for (int index = 0; index < 4; index += 1) {
    if (data[static_cast<std::size_t>(index)] != kMagic[index]) fail("不是 ZLA1 归档 " + label);
  }
  const uint32_t version = at32(data, 4, label);
  if (version != kFormatVersion) fail("ZLA1 格式版本不支持 " + std::to_string(version));
  const uint64_t count = at64(data, 8, label);
  const uint64_t table = at64(data, 16, label);
  if (table < kHeaderSize || table + count * kEntrySize > data.size()) fail("ZLA1 成员表越界 " + label);
  std::vector<ArchiveMember> members;
  std::set<std::string> names;
  for (uint64_t index = 0; index < count; index += 1) {
    const std::size_t entry = static_cast<std::size_t>(table + index * kEntrySize);
    const uint32_t nameOffset = at32(data, entry, label);
    const uint32_t nameLength = at32(data, entry + 4, label);
    const uint64_t offset = at64(data, entry + 8, label);
    const uint64_t size = at64(data, entry + 16, label);
    if (nameOffset + nameLength > data.size()) fail("ZLA1 成员名越界 " + label);
    if (offset + size > data.size()) fail("ZLA1 成员数据越界 " + label);
    ArchiveMember member;
    member.name.assign(reinterpret_cast<const char*>(data.data() + nameOffset), nameLength);
    if (!names.insert(member.name).second) fail("ZLA1 成员重名 " + member.name);
    member.data.assign(data.begin() + static_cast<std::ptrdiff_t>(offset),
                       data.begin() + static_cast<std::ptrdiff_t>(offset + size));
    members.push_back(std::move(member));
  }
  return members;
}

std::vector<ArchiveMember> readArchive(const std::string& path) {
  std::ifstream input(path, std::ios::binary);
  if (!input) fail("打不开 " + path);
  std::vector<uint8_t> data((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>());
  return readArchiveBytes(data, path);
}

void writeArchive(const std::string& path, const std::vector<ArchiveMember>& members) {
  std::set<std::string> names;
  for (const ArchiveMember& member : members) {
    if (member.name.empty()) fail("ZLA1 成员名不能为空");
    if (!names.insert(member.name).second) fail("ZLA1 成员重名 " + member.name);
  }
  const uint64_t table = kHeaderSize;
  const uint64_t namesAt = table + static_cast<uint64_t>(members.size()) * kEntrySize;
  uint64_t namesSize = 0;
  for (const ArchiveMember& member : members) namesSize += member.name.size();
  uint64_t cursor = alignTo(namesAt + namesSize, 8);
  std::vector<uint64_t> offsets;
  offsets.reserve(members.size());
  for (const ArchiveMember& member : members) {
    offsets.push_back(cursor);
    cursor = alignTo(cursor + member.data.size(), 8);
  }
  std::vector<uint8_t> file(static_cast<std::size_t>(cursor), 0);
  for (int index = 0; index < 4; index += 1) file[static_cast<std::size_t>(index)] = kMagic[index];
  patch32(file, 4, kFormatVersion);
  patch64(file, 8, members.size());
  patch64(file, 16, table);
  uint64_t nameAt = namesAt;
  for (std::size_t index = 0; index < members.size(); index += 1) {
    const std::size_t entry = static_cast<std::size_t>(table + index * kEntrySize);
    patch32(file, entry, static_cast<uint32_t>(nameAt));
    patch32(file, entry + 4, static_cast<uint32_t>(members[index].name.size()));
    patch64(file, entry + 8, offsets[index]);
    patch64(file, entry + 16, members[index].data.size());
    std::copy(members[index].name.begin(), members[index].name.end(), file.begin() + static_cast<std::ptrdiff_t>(nameAt));
    nameAt += members[index].name.size();
    std::copy(members[index].data.begin(), members[index].data.end(), file.begin() + static_cast<std::ptrdiff_t>(offsets[index]));
  }
  std::ofstream output(path, std::ios::binary);
  if (!output) fail("写不出 " + path);
  output.write(reinterpret_cast<const char*>(file.data()), static_cast<std::streamsize>(file.size()));
  if (!output) fail("写不出 " + path);
}

}  // namespace obr
