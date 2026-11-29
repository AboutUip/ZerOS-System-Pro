#pragma once

#include <cstdint>
#include <string>
#include <vector>

namespace obr {

struct ArchiveMember {
  std::string name;
  std::vector<uint8_t> data;
};

/** `.zla`：`ZLA1` 静态归档，成员是完整 `.zlo` 字节，不改变对象格式。 */
std::vector<ArchiveMember> readArchive(const std::string& path);
std::vector<ArchiveMember> readArchiveBytes(const std::vector<uint8_t>& data, const std::string& label);
void writeArchive(const std::string& path, const std::vector<ArchiveMember>& members);

}  // namespace obr
