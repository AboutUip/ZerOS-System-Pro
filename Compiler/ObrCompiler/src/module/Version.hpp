#pragma once

#include <string>
#include <vector>

namespace obr {

/* 方向 B：本地模块版本与约束。版本是 MAJOR.MINOR.PATCH（允许写 1 或 1.2，
   缺省段补 0）；清单与源码 import 共用同一套约束语法。 */
struct ModuleVersion {
  int major = 0;
  int minor = 0;
  int patch = 0;
};

bool parseModuleVersion(const std::string& text, ModuleVersion& out);
std::string moduleVersionText(const ModuleVersion& version);
int compareModuleVersions(const ModuleVersion& left, const ModuleVersion& right);

struct VersionBound {
  enum class Op { Equal, GreaterEqual, Greater, LessEqual, Less, Caret, Tilde };
  Op op = Op::Equal;
  ModuleVersion version;
};

/* 约束表达式：`*`，或逗号分隔的比较项，如 `>=1.0.0,<2.0.0`、`^1.2.0`、`~1.2.0`、`=1.2.3`、`1.2.3`。 */
struct VersionConstraint {
  std::string text;
  bool any = true;
  std::vector<VersionBound> bounds;
};

bool parseVersionConstraint(const std::string& text, VersionConstraint& out);
bool versionSatisfies(const VersionConstraint& constraint, const ModuleVersion& version);
std::string describeVersionConstraint(const VersionConstraint& constraint);

/* 当前编译器支持的最高模块 ABI（0 = 老清单缺省，1 = 版本化模块 ABI）。
   超过这个值的模块/动态库元数据会被明确拒绝。 */
inline constexpr int kCurrentModuleAbi = 1;

}  // namespace obr
