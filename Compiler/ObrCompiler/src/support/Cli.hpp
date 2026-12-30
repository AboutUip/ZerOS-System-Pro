#pragma once

/*
 * Standardized, backwards-compatible obrc command-line parser and catalogues.
 *
 * Existing single-dash options keep their historical spelling, validation
 * messages (in human compatibility mode) and exit codes.  New long options
 * support both `--option value` and `--option=value`; `--` terminates option
 * parsing.  The option table below is also the single source of truth for
 * --print-options, --capabilities and docs/CLI.md.
 */

#include "Support.hpp"
#include "../module/Version.hpp"

#include <cstdint>
#include <string>
#include <vector>

namespace obr::cli {

struct Options {
  std::vector<std::string> inputs;
  std::string output;
  bool outputSet = false;
  std::vector<std::string> includes;
  std::vector<std::string> publicHeaders;
  int slot = 0;
  int languageVersion = 2;
  bool shared = false;
  bool driver = false;
  bool pie = false;
  bool flat = false;
  bool writeZap = false;
  bool blockLower = true;
  bool debug = false;
  bool compileOnly = false;
  bool sourceOnly = false;
  bool zbin = false;
  bool zbinRequested = false;
  bool legacy = false;
  bool guestPanic = false;
  bool zcp3Opt = true;
  bool zcp3OptExplicit = false;
  int constBase = 0;
  int staticBase = 0;
  bool constBaseSet = false;
  uint64_t heapBytes = 1048576u;
  bool heapBytesSet = false;
  bool bitMemory = false;
  std::string moduleName;
  obr::ModuleVersion moduleVersion;
  int moduleAbi = obr::kCurrentModuleAbi;

  /* Product semantics. */
  bool lint = false;
  bool denyWarnings = false;
  support::DiagnosticFormat diagnosticFormat = support::DiagnosticFormat::Human;
  support::ColorMode color = support::ColorMode::Auto;
  support::ProgressMode progress = support::ProgressMode::Auto;
  support::LogLevel logLevel = support::LogLevel::Warn;
  bool progressExplicit = false;
  bool logLevelExplicit = false;
  bool quiet = false;
  bool verbose = false;
  bool timings = false;
  std::string logFile;

  /* Query actions (standalone; never compile inputs). */
  bool help = false;
  bool versionQuery = false;
  bool printOptions = false;
  bool capabilities = false;
  bool listRules = false;
  bool explain = false;
  std::string explainCode;
};

struct ParseIssue {
  std::string code;
  std::string message;
  int exitCode = 2;
  /* Historical single-dash validation errors print only their raw message in
   * human mode and exit 1; new CLI errors print error[CODE] and exit 2. */
  bool legacyRaw = false;
  bool suppressHuman = false;
  std::string help;
};

struct ParseResult {
  Options options;
  std::vector<ParseIssue> issues;
  bool ok() const { return issues.empty(); }
  int issueExitCode() const {
    int code = 0;
    for (const ParseIssue& issue : issues) {
      if (issue.exitCode > code) code = issue.exitCode;
    }
    return code;
  }
};

ParseResult parse(int argc, char** argv);

std::string helpText();
std::string versionText();
std::string optionsCatalogJson();
std::string capabilitiesJson();

}  // namespace obr::cli
