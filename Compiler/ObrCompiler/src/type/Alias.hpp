#pragma once

#include "../Ast.hpp"

#include <vector>

namespace obr {

/* 方向 B：在 combine 前把 `using Alias = Type;` 展开为真实目标类型。
   别名只改类型文本/kind，不产生运行时槽、符号或 ABI 名字；链、成环、
   同名冲突、未知目标与 using/namespace 交互都在这里给出 file:line 诊断。 */
void resolveTypeAliases(std::vector<SourceFile>& sources, std::vector<HeaderFile>& headers,
                        bool allowNewFloatTypes = true);

}  // namespace obr
