#pragma once

/*
 * Obr compiler product-support layer.
 *
 * This module is deliberately independent from the legacy code generator and
 * from the ZCP3 backend internals.  It provides one stable boundary for:
 *   - buffered output routing (stdout / stderr / log file);
 *   - structured diagnostics (human-compatible + machine-readable JSON);
 *   - progress, log-level and timing events on stderr (or a log file);
 *   - the error / rule documentation catalogue used by --explain;
 *   - lint rule metadata shared by --list-rules and --explain.
 *
 * Backends report through this layer instead of writing directly to streams.
 * Linker, cache and plugin front-ends can reuse the same Session / OutputRouter
 * contract without depending on obrc's option parser.
 */

#include "../Diagnostic.hpp"

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace obr::support {

inline constexpr std::string_view kCompilerName = "obrc";
inline constexpr std::string_view kCompilerVersion = "1.0.0";
inline constexpr int kDiagnosticSchemaVersion = 1;
inline constexpr int kProgressSchemaVersion = 1;

enum class Severity { Error, Warning, Note, Info };

enum class Stage { Cli, Parse, Resolve, Sema, Lower, Emit, Validate, Link, Lint };

const char* severityName(Severity severity);
const char* stageName(Stage stage);
const char* logLevelName(int level);

enum class DiagnosticFormat { Human, Json };
enum class ColorMode { Auto, Always, Never };
enum class ProgressMode { Auto, Always, Never, Plain, Json };

enum class LogLevel { Error = 0, Warn = 1, Info = 2, Debug = 3, Trace = 4 };

/*
 * One diagnostic record.  The JSON form always carries schema/version plus
 * every field below; absent optional fields serialize as JSON null.
 * `legacyHuman` and `suppressHuman` are presentation hints only and are never
 * serialized.
 */
struct DiagnosticRecord {
  std::string code;
  Severity severity = Severity::Error;
  std::string message;
  std::optional<std::string> file;
  std::optional<int> line;
  std::optional<int> column;
  std::optional<int> endLine;
  std::optional<int> endColumn;
  Stage stage = Stage::Cli;
  std::vector<std::string> notes;
  std::optional<std::string> help;
  std::optional<std::string> doc;
  bool legacyHuman = false;
  bool suppressHuman = false;
};

struct StageTiming {
  std::string stage;
  std::string status;
  double elapsedMs = 0.0;
};

struct ErrorDoc {
  std::string code;
  std::string category;
  std::string title;
  std::string description;
  std::string cause;
  std::string example;
  std::string fix;
  std::string doc;
};

struct LintRuleInfo {
  std::string code;
  std::string name;
  std::string severity;
  std::string summary;
  std::string description;
  std::string example;
  std::string fix;
  std::string doc;
};

/* Result value returned by the lint pass and reusable by embedders/tools. */
struct LintResult {
  std::vector<DiagnosticRecord> diagnostics;
  std::size_t errors = 0;
  std::size_t warnings = 0;
  bool ok(bool denyWarnings = false) const {
    return errors == 0 && (!denyWarnings || warnings == 0);
  }
};

/* Documentation catalogue.  Every code emitted by the product support layer
 * has an entry; --explain resolves both error codes and LINT rule codes. */
const std::vector<ErrorDoc>& errorCatalog();
const ErrorDoc* findErrorDoc(std::string_view code);
const std::vector<LintRuleInfo>& lintRuleCatalog();
const LintRuleInfo* findLintRule(std::string_view code);

std::string diagnosticDocLink(std::string_view code);
std::string formatErrorDocHuman(const ErrorDoc& doc);
std::string formatErrorDocJson(const ErrorDoc& doc);
std::string formatLintRuleLine(const LintRuleInfo& rule);
std::string formatLintRuleJson(const LintRuleInfo& rule);
std::string formatLintRulesJson();

/* Returns a JSON string literal including surrounding double quotes. */
std::string jsonEscape(std::string_view text);
std::string formatDiagnosticJson(const DiagnosticRecord& record);
std::string formatStageTimingsJson(const std::vector<StageTiming>& stages, double totalMs);

/*
 * Buffers all output until flush().  stdout is reserved for compiler data
 * (object/image files are written to paths, query results go to stdout);
 * diagnostics always go to stderr; log/progress/timing events go to stderr or
 * to the file selected by setLogFile().
 */
class OutputRouter {
 public:
  void writeStdout(std::string text);
  void writeStderr(std::string text);
  void writeLog(std::string text);
  void setLogFile(std::string path);
  const std::string& logFile() const { return logFile_; }

  bool logTargetIsTty() const;
  bool diagnosticTargetIsTty() const;

  /* Flush buffers in deterministic order.  Returns false and fills `error`
   * when the log file cannot be written. */
  bool flush(std::string& error);
  bool flushed() const { return flushed_; }

 private:
  std::string stdoutBuffer_;
  std::string stderrBuffer_;
  std::string logBuffer_;
  std::string logFile_;
  bool flushed_ = false;
};

struct SessionConfig {
  DiagnosticFormat diagnosticFormat = DiagnosticFormat::Human;
  ColorMode color = ColorMode::Auto;
  ProgressMode progress = ProgressMode::Auto;
  LogLevel logLevel = LogLevel::Warn;
  bool quiet = false;
  bool verbose = false;
  bool timings = false;
  std::string backend = "zcp3";
  std::string mode = "compile";
};

/*
 * Product support session.  One instance lives for one command invocation.
 * Diagnostics, progress and log events are buffered; finalize() renders the
 * final diagnostic channel and finish() flushes every buffer exactly once.
 */
class Session {
 public:
  explicit Session(OutputRouter& router);

  void configure(SessionConfig config);
  const SessionConfig& config() const { return config_; }
  OutputRouter& router() { return router_; }

  void legacyStderrLine(std::string_view line);
  void add(DiagnosticRecord record);
  void addError(std::string code, Stage stage, std::string message,
                std::optional<std::string> file = std::nullopt,
                std::optional<int> line = std::nullopt,
                std::optional<std::string> help = std::nullopt);
  void addWarning(std::string code, Stage stage, std::string message,
                  std::optional<std::string> file = std::nullopt,
                  std::optional<int> line = std::nullopt,
                  std::optional<std::string> help = std::nullopt);
  void reportThrownError(const Error& error);
  void reportException(const std::exception& error);

  const std::vector<DiagnosticRecord>& diagnostics() const { return diagnostics_; }
  bool hasErrors() const;
  bool hasWarnings() const;

  bool progressEnabled() const;
  bool colorEnabled() const;
  void log(LogLevel level, const std::string& message);

  void beginStage(Stage stage);
  void endStage(Stage stage, bool ok, double elapsedMs, const std::string& message = {});
  const std::vector<StageTiming>& stageTimings() const { return timings_; }
  std::string activeStageName() const;
  std::string formatTimingsJson() const;

  /* Render final diagnostics/timings into router buffers.  Safe to call once. */
  void finalize(int exitCode);
  /* finalize + flush; returns exitCode (or 1 if flushing the log file failed). */
  int finish(int exitCode);
  int finishQuery(int exitCode);

 private:
  void emitProgressEvent(const std::string& stage, const std::string& status,
                         double elapsedMs, const std::string& message);
  std::string renderHuman(const DiagnosticRecord& record) const;

  OutputRouter& router_;
  SessionConfig config_;
  std::vector<DiagnosticRecord> diagnostics_;
  std::vector<StageTiming> timings_;
  std::chrono::steady_clock::time_point started_;
  std::string activeStage_;
  std::string lastStage_;
  bool finalized_ = false;
};

/*
 * RAII pipeline stage guard.  Emits start/end progress events, records timing,
 * keeps the active stage available to thrown-error classification, and marks
 * the stage failed if the scope is left through an exception.
 */
class StageScope {
 public:
  StageScope(Session& session, Stage stage);
  ~StageScope();
  StageScope(const StageScope&) = delete;
  StageScope& operator=(const StageScope&) = delete;
  void ok();
  void fail(const std::string& message = {});

 private:
  void complete(bool ok, const std::string& message);

  Session& session_;
  Stage stage_;
  std::chrono::steady_clock::time_point started_;
  bool finished_ = false;
};

/* Error codes used by the support layer and CLI.  Kept as string constants so
 * the catalogue, parser, linter and tests share one spelling. */
namespace codes {
inline constexpr std::string_view kCliUnknownOption = "CLI001";
inline constexpr std::string_view kCliMissingValue = "CLI002";
inline constexpr std::string_view kCliInvalidValue = "CLI003";
inline constexpr std::string_view kCliConflict = "CLI004";
inline constexpr std::string_view kCliUsage = "CLI005";
inline constexpr std::string_view kCliUnknownCode = "CLI006";
inline constexpr std::string_view kFrontParse = "FRONT001";
inline constexpr std::string_view kFrontVersion = "FRONT002";
inline constexpr std::string_view kModNotFound = "MOD001";
inline constexpr std::string_view kModConflict = "MOD002";
inline constexpr std::string_view kModManifest = "MOD003";
inline constexpr std::string_view kModDependency = "MOD004";
inline constexpr std::string_view kModVersion = "MOD005";
inline constexpr std::string_view kSemaType = "SEMA001";
inline constexpr std::string_view kSemaName = "SEMA002";
inline constexpr std::string_view kSemaDuplicate = "SEMA003";
inline constexpr std::string_view kSemaControl = "SEMA004";
inline constexpr std::string_view kSemaConst = "SEMA005";
inline constexpr std::string_view kSemaMain = "SEMA006";
inline constexpr std::string_view kSemaOwnership = "SEMA007";
inline constexpr std::string_view kSemaCall = "SEMA008";
inline constexpr std::string_view kSemaGeneric = "SEMA009";
inline constexpr std::string_view kSemaNamespace = "SEMA010";
inline constexpr std::string_view kSemaAccess = "SEMA011";
inline constexpr std::string_view kSemaInterface = "SEMA012";
inline constexpr std::string_view kSemaAtomic = "SEMA013";
inline constexpr std::string_view kSemaCollection = "SEMA014";
inline constexpr std::string_view kSemaClosure = "SEMA015";
inline constexpr std::string_view kSemaValue = "SEMA016";
inline constexpr std::string_view kSemaFeatureGate = "SEMA017";
inline constexpr std::string_view kSemaOther = "SEMA099";
inline constexpr std::string_view kIoRead = "IO001";
inline constexpr std::string_view kIoWrite = "IO002";
inline constexpr std::string_view kIoInputKind = "IO003";
inline constexpr std::string_view kBackendZcp3 = "BACKEND001";
inline constexpr std::string_view kBackendLegacy = "BACKEND002";
inline constexpr std::string_view kLintInternal = "LINT000";
inline constexpr std::string_view kLintUnusedVar = "LINT001";
inline constexpr std::string_view kLintUnreachable = "LINT002";
inline constexpr std::string_view kLintUnusedConst = "LINT003";
inline constexpr std::string_view kLintSelfAssign = "LINT004";
inline constexpr std::string_view kInternal = "GEN001";
}  // namespace codes

}  // namespace obr::support
