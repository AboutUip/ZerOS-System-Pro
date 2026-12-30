#pragma once

#include "../Ast.hpp"
#include "../image/Debug.hpp"
#include "../image/ZbinEmitter.hpp"
#include "../image/Zcp3.hpp"

#include <cstdint>
#include <utility>
#include <vector>

namespace obr::zcp3 {

/** Branch label fixup shared with Generator::resolveBranches(). */
struct BranchFixup {
  std::size_t instruction = 0;
  int label = 0;
};

/** Label binding in instruction-index coordinates. */
struct LabelInfo {
  std::size_t instruction = 0;
  bool bound = false;
};

/** Pending relocation before ZbinProgramSpec materialization. */
struct PendingReloc {
  ZbinSectionType section = ZbinSectionType::Code;
  uint64_t offset = 0;
  std::size_t symbol = 0;
  int64_t addend = 0;
};

/**
 * Compute the conservative set of functions whose bodies must be emitted.
 *
 * For ZbinKind::Object all eligible functions are kept to match the legacy
 * backend's `-c` keepAll_ behavior (peephole optimization still runs).
 * Executable/driver/shared images prune using these roots: main, every
 * exported/separateExport symbol visible outside the unit, every function
 * whose address is taken (Function::addressed, including synthetic closure
 * entries), and closure lambdas.  Forward edges follow direct calls, virtual
 * and interface dispatch sites (including bound-method closures), function
 * addresses, lambda entries, class constructors, destructor cleanups and
 * dispatch candidates, Iterable hasNext/next implementations, labels
 * mentioned by __zap__ text, and constructor-failure base destructors.  The
 * walk is deterministic and returns one byte per Unit::functions entry
 * (1 = keep).
 */
std::vector<char> computeReachableFunctions(const Unit& unit, ZbinKind kind);

/** True when a function's AST may dereference volatile storage. */
bool functionMayUseVolatile(const Function& function);

/**
 * Default ZCP3 instruction optimizer.
 *
 * Performs unreachable-code removal, constant folding/propagation, redundant
 * const/mov/load elimination, local stack-slot (r63-relative) forwarding,
 * branch simplification, idempotent shift/sign-extension folding, register
 * move coalescing, and CFG liveness based dead-code elimination over existing
 * canonical ZCP3 instructions only (never adds/changes an opcode).
 *
 * `noMemoryOptRanges` lists half-open old instruction-index ranges belonging
 * to functions that may access volatile storage; memory forwarding is disabled
 * inside those ranges.  Branch fixups are expected unresolved (I==0).
 *
 * Returns true when at least one instruction was removed or rewritten.  On
 * success code/sites/branches/labels/relocs/symbols are compacted and remapped
 * consistently.  Returns false (and leaves every vector untouched) if the input
 * cannot be safely analyzed (e.g. untracked raw relative branches).
 */
bool optimizeZcp3Code(std::vector<Zcp3Instruction>& code,
                      std::vector<DebugSite>& sites,
                      std::vector<BranchFixup>& branches,
                      std::vector<LabelInfo>& labels,
                      std::vector<PendingReloc>& relocs,
                      std::vector<ZbinSymbolSpec>& symbols,
                      const std::vector<std::pair<std::size_t, std::size_t>>& noMemoryOptRanges);

}  // namespace obr::zcp3
