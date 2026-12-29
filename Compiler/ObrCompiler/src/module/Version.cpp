#include "Version.hpp"

#include <cctype>
#include <limits>
#include <sstream>
#include <vector>

namespace obr {
namespace {

void trimInPlace(std::string& text) {
  std::size_t begin = 0;
  while (begin < text.size() && (text[begin] == ' ' || text[begin] == '\t')) begin += 1;
  std::size_t end = text.size();
  while (end > begin && (text[end - 1] == ' ' || text[end - 1] == '\t')) end -= 1;
  text = text.substr(begin, end - begin);
}

bool parseNumber(const std::string& text, std::size_t begin, std::size_t end, int& out) {
  if (begin >= end) return false;
  long long value = 0;
  for (std::size_t index = begin; index < end; index += 1) {
    const char ch = text[index];
    if (ch < '0' || ch > '9') return false;
    value = value * 10 + (ch - '0');
    if (value > std::numeric_limits<int>::max()) return false;
  }
  out = static_cast<int>(value);
  return true;
}

}  // namespace

bool parseModuleVersion(const std::string& text, ModuleVersion& out) {
  ModuleVersion parsed;
  std::vector<int> parts;
  std::size_t start = 0;
  for (;;) {
    const std::size_t dot = text.find('.', start);
    const std::size_t end = dot == std::string::npos ? text.size() : dot;
    int value = 0;
    if (!parseNumber(text, start, end, value)) return false;
    parts.push_back(value);
    if (dot == std::string::npos) break;
    start = dot + 1;
    if (parts.size() > 3 || start >= text.size()) return false;
  }
  if (parts.empty() || parts.size() > 3) return false;
  parsed.major = parts[0];
  if (parts.size() > 1) parsed.minor = parts[1];
  if (parts.size() > 2) parsed.patch = parts[2];
  out = parsed;
  return true;
}

std::string moduleVersionText(const ModuleVersion& version) {
  return std::to_string(version.major) + "." + std::to_string(version.minor) + "." +
         std::to_string(version.patch);
}

int compareModuleVersions(const ModuleVersion& left, const ModuleVersion& right) {
  if (left.major != right.major) return left.major < right.major ? -1 : 1;
  if (left.minor != right.minor) return left.minor < right.minor ? -1 : 1;
  if (left.patch != right.patch) return left.patch < right.patch ? -1 : 1;
  return 0;
}

bool parseVersionConstraint(const std::string& text, VersionConstraint& out) {
  VersionConstraint parsed;
  std::string compact;
  for (const char ch : text) {
    if (ch == ' ' || ch == '\t') continue;
    compact.push_back(ch);
  }
  if (compact.empty()) return false;
  parsed.text = compact;
  if (compact == "*") {
    parsed.any = true;
    out = parsed;
    return true;
  }
  parsed.any = false;
  std::size_t start = 0;
  while (start <= compact.size()) {
    const std::size_t comma = compact.find(',', start);
    std::string part = compact.substr(start, comma == std::string::npos ? std::string::npos : comma - start);
    if (part.empty()) return false;
    VersionBound bound;
    std::size_t at = 0;
    if (part.compare(0, 2, ">=") == 0) {
      bound.op = VersionBound::Op::GreaterEqual;
      at = 2;
    } else if (part.compare(0, 2, "<=") == 0) {
      bound.op = VersionBound::Op::LessEqual;
      at = 2;
    } else if (part[0] == '>') {
      bound.op = VersionBound::Op::Greater;
      at = 1;
    } else if (part[0] == '<') {
      bound.op = VersionBound::Op::Less;
      at = 1;
    } else if (part[0] == '=') {
      bound.op = VersionBound::Op::Equal;
      at = 1;
    } else if (part[0] == '^') {
      bound.op = VersionBound::Op::Caret;
      at = 1;
    } else if (part[0] == '~') {
      bound.op = VersionBound::Op::Tilde;
      at = 1;
    }
    if (at >= part.size()) return false;
    ModuleVersion version;
    if (!parseModuleVersion(part.substr(at), version)) return false;
    bound.version = version;
    parsed.bounds.push_back(bound);
    if (comma == std::string::npos) break;
    start = comma + 1;
    if (start >= compact.size()) return false;
  }
  if (parsed.bounds.empty()) return false;
  out = parsed;
  return true;
}

bool versionSatisfies(const VersionConstraint& constraint, const ModuleVersion& version) {
  if (constraint.any) return true;
  for (const VersionBound& bound : constraint.bounds) {
    const int cmp = compareModuleVersions(version, bound.version);
    switch (bound.op) {
      case VersionBound::Op::Equal:
        if (cmp != 0) return false;
        break;
      case VersionBound::Op::GreaterEqual:
        if (cmp < 0) return false;
        break;
      case VersionBound::Op::Greater:
        if (cmp <= 0) return false;
        break;
      case VersionBound::Op::LessEqual:
        if (cmp > 0) return false;
        break;
      case VersionBound::Op::Less:
        if (cmp >= 0) return false;
        break;
      case VersionBound::Op::Caret: {
        ModuleVersion upper = bound.version;
        if (upper.major > 0) {
          upper.major += 1;
          upper.minor = 0;
          upper.patch = 0;
        } else if (upper.minor > 0) {
          upper.minor += 1;
          upper.patch = 0;
        } else {
          upper.patch += 1;
        }
        if (cmp < 0 || compareModuleVersions(version, upper) >= 0) return false;
        break;
      }
      case VersionBound::Op::Tilde: {
        ModuleVersion upper = bound.version;
        upper.minor += 1;
        upper.patch = 0;
        if (cmp < 0 || compareModuleVersions(version, upper) >= 0) return false;
        break;
      }
    }
  }
  return true;
}

std::string describeVersionConstraint(const VersionConstraint& constraint) {
  if (constraint.text.empty()) return "*";
  return constraint.text;
}

}  // namespace obr
