#pragma once

#include "../Ast.hpp"
#include <string>

namespace obr {

/** Shared by scalar and block loop lowering. */
void setBlockLowerEnabled(bool enabled);
bool blockLowerEnabled();

/** Stable symbol spelling for imports, exports and overloads. */
std::string linkSymbol(const std::string& name);
std::string paramSymbol(const Function& function);

}  // namespace obr
