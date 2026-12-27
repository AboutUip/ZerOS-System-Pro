#pragma once

#include "Ast.hpp"
#include "image/Debug.hpp"

namespace obr {

Generated generate(Unit& unit);

/** 安全块指令降级开关（-no-block-lower 用于标量/优化对拍）。 */
void setBlockLowerEnabled(bool enabled);
bool blockLowerEnabled();

/** 把语言名收成链接符号（`::` -> `_`）。对象/链接器诊断共用。 */
std::string linkSymbol(const std::string& name);

/** 参数类型收成符号里允许的字符；重载符号在链接目录里靠它区分。 */
std::string paramSymbol(const Function& function);

}  // namespace obr
