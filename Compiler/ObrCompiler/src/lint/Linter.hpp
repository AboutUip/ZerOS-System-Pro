#pragma once

/*
 * Conservative Obr lint pass.
 *
 * Runs on the resolved, pre-Sema Unit so declarations and references are still
 * intact (notably local constants have not been folded into literals).  The
 * pass never rejects a program; it only emits structured warning diagnostics
 * whose codes are registered in the support catalogue.
 */

#include "../Ast.hpp"
#include "../support/Support.hpp"

#include <vector>

namespace obr::lint {

/* Rules:
 *   LINT001 unused-local-variable
 *   LINT002 unreachable-code
 *   LINT003 unused-local-constant
 *   LINT004 self-assignment
 * All diagnostics have severity Warning and stage Stage::Lint.
 */
support::LintResult run(const Unit& unit);

}  // namespace obr::lint
