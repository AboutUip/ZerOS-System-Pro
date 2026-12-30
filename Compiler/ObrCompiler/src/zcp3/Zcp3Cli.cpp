#include "Zcp3Backend.hpp"

#include "../Diagnostic.hpp"

#include <fstream>
#include <iterator>
#include <limits>
#include <map>
#include <string>
#include <vector>

namespace obr {
namespace {

std::vector<uint8_t> readBinaryFile(const std::string& path) {
  std::ifstream input(path, std::ios::binary);
  if (!input) fail("打不开 " + path);
  std::vector<uint8_t> bytes((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>());
  if (!input && !input.eof()) fail("读不出 " + path);
  return bytes;
}

void writeBinaryFile(const std::string& path, const std::vector<uint8_t>& bytes) {
  std::ofstream output(path, std::ios::binary);
  if (!output) fail("写不出 " + path);
  if (!bytes.empty()) {
    output.write(reinterpret_cast<const char*>(bytes.data()), static_cast<std::streamsize>(bytes.size()));
  }
  if (!output) fail("写不出 " + path);
}

bool existsFile(const std::string& path) {
  std::ifstream input(path, std::ios::binary);
  return static_cast<bool>(input);
}

}  // namespace

void writeZcp3UnitArtifacts(const Zcp3UnitResult& result, const std::string& output, bool debug) {
  writeBinaryFile(output, result.bytes);
  if (debug) {
    const ZbinDebugMap map = buildZbinDebugMap(result.image, result.spec.module.codeSites, 0);
    writeZbinDebugSidecar(output + ".debug", result.image, map);
  }
}

int writeZcp3CompiledUnit(Unit& unit, const std::string& output, bool compileOnly, bool shared, bool debug,
                          bool guestPanic, bool driver, uint64_t heapBytes, bool bitMemory, bool optimize) {
  if (driver && (compileOnly || shared)) {
    fail("-zbin -driver cannot be combined with -c or -shared");
  }
  const ZbinKind kind = compileOnly ? ZbinKind::Object
      : (shared ? ZbinKind::Shared : (driver ? ZbinKind::Driver : ZbinKind::Executable));
  const uint64_t stackBytes = (kind == ZbinKind::Executable || kind == ZbinKind::Driver) ? 65536u : 0u;
  const Zcp3UnitResult result = compileZcp3Unit(unit, kind, stackBytes, guestPanic, heapBytes, bitMemory, optimize);
  writeZcp3UnitArtifacts(result, output, debug);
  return 0;
}

int linkZbinCli(const std::vector<std::string>& inputs, const std::string& output,
                bool shared, bool driver, bool debug, bool writeZap, bool pie, bool flat, int slot,
                bool objectMode, bool dynamicAll, const std::vector<std::string>& dynamicModules,
                bool entrySet, const std::string& entrySymbol, uint64_t stackBytes) {
  // ZBIN executables are loader-relocated. -pie/-flat/-slot are accepted as
  // build-command compatibility flags; the unified ZCP3 layout is independent
  // of legacy core-slot and task-window address math.
  (void)pie;
  (void)flat;
  (void)slot;
  if (objectMode) fail("-zbin 不接受旧 --object 对象级链接");
  if (writeZap) fail("-zap 是旧 ZAP 文本；-zbin 用 -debug 写 obr-zbin-debug 侧车");
  if (shared && entrySet) fail("-zbin -shared 不能指定 --entry");
  if (shared && driver) fail("-zbin -driver cannot be combined with -shared");
  std::vector<std::string> rootPaths;
  std::vector<std::string> archivePaths;
  ZbinLinkInput input;
  for (const std::string& path : inputs) {
    const std::vector<uint8_t> bytes = readBinaryFile(path);
    if (bytes.size() < 4) fail("不是 ZBIN 对象/归档: " + path);
    const bool magic = bytes[0] == 'Z' && bytes[1] == 'B' && bytes[2] == 'I' && bytes[3] == 'N';
    if (!magic) {
      const bool legacyMagic = bytes[0] == 'Z' && (bytes[1] == 'L' || bytes[1] == 'Z' || bytes[1] == 'P' || bytes[1] == 'N');
      if (legacyMagic) fail("旧 ZLO1/ZLA1 对象不能直接用于 -zbin；请用 obrc -c -zbin 编译: " + path);
      fail("不是 ZBIN 对象/归档: " + path);
    }
    const ZbinImage image = parseZbinBytes(bytes, path);
    if (image.header.kind == static_cast<uint16_t>(ZbinKind::Object)) {
      input.objects.push_back(bytes);
      rootPaths.push_back(path);
    } else if (image.header.kind == static_cast<uint16_t>(ZbinKind::Archive)) {
      input.archives.push_back(bytes);
      archivePaths.push_back(path);
    } else {
      fail("-zbin 只接受 ZBIN kind=4 对象或 kind=5 归档: " + path +
           " kind=" + std::to_string(image.header.kind));
    }
  }
  if (input.objects.empty()) fail("-zbin 至少需要一个 ZBIN kind=4 根对象");
  ZbinLinkOptions linkOptions;
  linkOptions.kind = shared ? ZbinKind::Shared : (driver ? ZbinKind::Driver : ZbinKind::Executable);
  linkOptions.entrySymbol = shared ? std::string() : entrySymbol;
  linkOptions.stackBytes = shared ? 0u : stackBytes;
  if ((linkOptions.kind == ZbinKind::Executable || linkOptions.kind == ZbinKind::Driver) &&
      (linkOptions.stackBytes == 0 || linkOptions.stackBytes % kZbinStackAlignment != 0)) {
    fail("-zbin --stack 必须是正的 16 字节倍数");
  }
  const ZbinLinkPlan plan = planZbinLink(input, linkOptions);
  // Dynamic-import preflight: unresolved module-0 strong imports have already
  // been rejected by planZbinLink; module-scoped imports are emitted as ZBIN
  // Import symbols. When dynamic flags are supplied, every module-scoped
  // import must be covered before any output file is written.
  if (!dynamicAll && !dynamicModules.empty()) {
    for (const ZbinSymbolSpec& symbol : plan.symbols) {
      if (symbol.binding != ZbinSymbolBinding::Import) continue;
      if (symbol.module.empty()) continue;
      bool allowed = false;
      for (const std::string& module : dynamicModules) {
        if (module == symbol.module) {
          allowed = true;
          break;
        }
      }
      if (!allowed) {
        fail("unresolved dynamic import '" + symbol.name + "' in module '" + symbol.module +
             "' is not covered by --dynamic-module");
      }
    }
  }
  const std::vector<uint8_t> bytes = emitZbinLink(input, linkOptions);
  std::string debugText;
  if (debug) {
    const ZbinImage image = parseZbinBytes(bytes, output);
    std::vector<DebugSite> sites(plan.code.size());
    auto applyRecords = [&](const ZbinLinkObjectSpan& span,
                            const std::vector<Zcp3DebugSiteRecord>& records,
                            const std::string& sidecarPath) {
      if (records.size() != span.instructionCount) {
        fail(sidecarPath + ": sidecar instruction count " + std::to_string(records.size()) +
             " does not match object instruction count " + std::to_string(span.instructionCount));
      }
      const std::size_t baseInstruction = static_cast<std::size_t>(span.codeOffset / kZcp3InstructionBytes);
      for (const Zcp3DebugSiteRecord& record : records) {
        const std::size_t at = baseInstruction + record.instruction;
        if (at >= sites.size()) continue;
        sites[at].line = record.line;
        sites[at].file = record.file;
        sites[at].function = record.function;
      }
    };
    std::map<std::size_t, std::vector<Zcp3ArchiveDebugMember>> archiveSidecars;
    auto loadArchiveSidecar = [&](std::size_t archiveIndex) -> const std::vector<Zcp3ArchiveDebugMember>& {
      const auto cached = archiveSidecars.find(archiveIndex);
      if (cached != archiveSidecars.end()) return cached->second;
      std::vector<Zcp3ArchiveDebugMember> members;
      if (archiveIndex < archivePaths.size()) {
        const std::string sidecarPath = archivePaths[archiveIndex] + ".debug";
        if (existsFile(sidecarPath)) members = parseZcp3ArchiveDebugSidecar(sidecarPath);
      }
      return archiveSidecars.emplace(archiveIndex, std::move(members)).first->second;
    };
    for (std::size_t index = 0; index < plan.objectSpans.size(); index += 1) {
      const ZbinLinkObjectSpan& span = plan.objectSpans[index];
      if (index < rootPaths.size()) {
        const std::string sidecarPath = rootPaths[index] + ".debug";
        if (!existsFile(sidecarPath)) continue;
        applyRecords(span, parseZcp3DebugSidecar(sidecarPath), sidecarPath);
        continue;
      }
      if (span.label.rfind("archive#", 0) == 0) {
        const std::size_t slash = span.label.find('/', 8);
        if (slash == std::string::npos) continue;
        std::size_t archiveIndex = 0;
        try {
          archiveIndex = static_cast<std::size_t>(std::stoull(span.label.substr(8, slash - 8)));
        } catch (const std::exception&) {
          continue;
        }
        const std::string memberName = span.label.substr(slash + 1);
        const std::vector<Zcp3ArchiveDebugMember>& members = loadArchiveSidecar(archiveIndex);
        for (const Zcp3ArchiveDebugMember& member : members) {
          if (member.name != memberName) continue;
          const std::string sidecarPath = archiveIndex < archivePaths.size()
                                              ? archivePaths[archiveIndex] + ".debug"
                                              : std::string("archive#") + std::to_string(archiveIndex);
          applyRecords(span, member.records, sidecarPath);
          break;
        }
      }
    }
    const ZbinDebugMap map = buildZbinDebugMap(image, sites, 0);
    debugText = formatZbinDebugSidecar(image, map);
  }
  writeBinaryFile(output, bytes);
  if (debug) {
    std::ofstream sidecar(output + ".debug", std::ios::binary);
    if (!sidecar) fail("写不出 " + output + ".debug");
    sidecar.write(debugText.data(), static_cast<std::streamsize>(debugText.size()));
    if (!sidecar) fail("写不出 " + output + ".debug");
  }
  return 0;
}

}  // namespace obr
