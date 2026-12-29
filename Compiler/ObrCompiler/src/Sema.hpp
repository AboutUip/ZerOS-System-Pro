#pragma once

#include "Ast.hpp"

namespace obr {

void check(Unit& unit);
void markUsed(Unit& unit);
Unit combine(std::vector<SourceFile> sources, std::vector<HeaderFile> headers, bool linkMode = false,
             bool allowNewFloatTypes = true);

}  // namespace obr
