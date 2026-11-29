#pragma once

#include "Ast.hpp"

namespace obr {

void check(Unit& unit);
void markUsed(Unit& unit);
Unit combine(std::vector<SourceFile> sources, const std::vector<HeaderFile>& headers, bool linkMode = false);

}  // namespace obr
