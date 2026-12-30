#pragma once

#include "Zcp3Generator.hpp"
#include "../image/Zbin.hpp"
#include "../image/ZbinEmitter.hpp"

#include <string>
#include <vector>

namespace obr {

/** Compile an Obr unit (already checked) to ZBIN via the ZCP3 backend subset. */
Zcp3UnitResult compileZcp3Unit(Unit& unit, ZbinKind kind, uint64_t stackBytes = 0,
                               bool guestPanic = false,
                               uint64_t heapBytes = zcp3::Generator::kDefaultHeapBytes,
                               bool bitMemory = false, bool optimize = true);

/** Parse an `obr-zbin-debug 1` sidecar emitted by this backend. */
std::vector<Zcp3DebugSiteRecord> parseZcp3DebugSidecar(const std::string& path);

struct Zcp3ArchiveDebugMember {
  std::string name;
  std::vector<Zcp3DebugSiteRecord> records;
};

/** Format/parse deterministic member sidecars for ZBIN static archives. */
std::string formatZcp3ArchiveDebugSidecar(const std::vector<Zcp3ArchiveDebugMember>& members);
void writeZcp3ArchiveDebugSidecar(const std::string& path, const std::vector<Zcp3ArchiveDebugMember>& members);
std::vector<Zcp3ArchiveDebugMember> parseZcp3ArchiveDebugSidecar(const std::string& path);

/** Write already-compiled ZBIN bytes and optional debug sidecar (staged CLI reuse). */
void writeZcp3UnitArtifacts(const Zcp3UnitResult& result, const std::string& output, bool debug);

/** CLI helper: emit a ZBIN executable/driver/shared image or kind=4 object (+ sidecar). */
int writeZcp3CompiledUnit(Unit& unit, const std::string& output, bool compileOnly, bool shared, bool debug,
                          bool guestPanic = false, bool driver = false,
                          uint64_t heapBytes = zcp3::Generator::kDefaultHeapBytes,
                          bool bitMemory = false, bool optimize = true);

/** CLI helper: link ZBIN objects/archives for `obrld -zbin` (+ merged sidecar). */
int linkZbinCli(const std::vector<std::string>& inputs, const std::string& output,
                bool shared, bool driver, bool debug, bool writeZap, bool pie, bool flat, int slot,
                bool objectMode, bool dynamicAll, const std::vector<std::string>& dynamicModules,
                bool entrySet, const std::string& entrySymbol, uint64_t stackBytes);

}  // namespace obr
