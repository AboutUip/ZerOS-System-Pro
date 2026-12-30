#include "Support.hpp"

#include <algorithm>
#include <cctype>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <locale>
#include <set>
#include <sstream>

#ifdef _WIN32
#include <io.h>
#else
#include <unistd.h>
#endif

namespace obr::support {
namespace {

bool streamIsTty(std::FILE* stream) {
#ifdef _WIN32
  return _isatty(_fileno(stream)) != 0;
#else
  return isatty(fileno(stream)) != 0;
#endif
}

std::string formatMs(double value) {
  if (!(value > 0.0)) value = 0.0;
  std::ostringstream out;
  out.imbue(std::locale::classic());
  out << std::fixed << std::setprecision(3) << value;
  return out.str();
}

std::string jsonString(const std::string& text) {
  return jsonEscape(text);
}

std::string jsonOptionalString(const std::optional<std::string>& value) {
  return value ? jsonString(*value) : std::string("null");
}

std::string jsonOptionalInt(const std::optional<int>& value) {
  return value ? std::to_string(*value) : std::string("null");
}

Stage stageFromName(const std::string& name) {
  if (name == "parse") return Stage::Parse;
  if (name == "resolve") return Stage::Resolve;
  if (name == "sema") return Stage::Sema;
  if (name == "lower") return Stage::Lower;
  if (name == "emit") return Stage::Emit;
  if (name == "validate") return Stage::Validate;
  if (name == "link") return Stage::Link;
  if (name == "lint") return Stage::Lint;
  return Stage::Cli;
}

bool containsAny(const std::string& text, std::initializer_list<const char*> needles) {
  for (const char* needle : needles) {
    if (needle != nullptr && *needle != '\0' && text.find(needle) != std::string::npos) return true;
  }
  return false;
}

void extractLocation(const std::string& message, std::optional<std::string>& file,
                     std::optional<int>& line) {
  const std::string marker = ": line ";
  const std::size_t markerAt = message.find(marker);
  if (markerAt != std::string::npos) {
    std::size_t at = markerAt + marker.size();
    long long value = 0;
    std::size_t digits = 0;
    while (at < message.size() && std::isdigit(static_cast<unsigned char>(message[at]))) {
      if (value < 1000000000LL) value = value * 10 + (message[at] - '0');
      at += 1;
      digits += 1;
    }
    if (digits > 0 && markerAt > 0) {
      file = message.substr(0, markerAt);
      line = static_cast<int>(value);
      return;
    }
  }
  for (std::size_t index = 0; index < message.size(); index += 1) {
    if (message[index] != ':') continue;
    std::size_t at = index + 1;
    if (at >= message.size() || !std::isdigit(static_cast<unsigned char>(message[at]))) continue;
    long long value = 0;
    std::size_t digits = 0;
    while (at < message.size() && std::isdigit(static_cast<unsigned char>(message[at]))) {
      if (value < 1000000000LL) value = value * 10 + (message[at] - '0');
      at += 1;
      digits += 1;
    }
    if (digits == 0) continue;
    if (at < message.size() && message[at] != ':' && !std::isspace(static_cast<unsigned char>(message[at]))) continue;
    if (index > 0) {
      file = message.substr(0, index);
      line = static_cast<int>(value);
      return;
    }
  }
}

std::string classifyError(const std::string& message, Stage stage) {
  using namespace codes;
  // Options and CLI compatibility checks.
  if (containsAny(message, {"不能与", "cannot be combined", "is supported only by",
                            "只属于旧", "属于旧布局", "只用于", "不能同时",
                            "只能和 -c", "只能用于完整", "只配 ZBIN",
                            "一次只接受一个主", "只在链接阶段使用",
                            "动态库必须", "动态库不要", "可重定位程序必须"})) {
    return std::string(kCliConflict);
  }
  if (containsAny(message, {"-slot 超出", "-slot 不是十进制", "-slot 缺少",
                            "-slot 超出编译器核心槽上限", "-version 只接受",
                            "--language-version 只接受", "--heap-bytes 必须",
                            "heap-bytes must", "-module-version 不合法",
                            "-module-abi 缺少", "-module-abi 不是",
                            "-module-abi 超出", "-const-base 缺少",
                            "-const-base 只接受", "-const-base 超出",
                            "-static-base 缺少", "-static-base 只接受",
                            "-static-base 超出"})) {
    return std::string(kCliInvalidValue);
  }
  // IO failures.
  if (containsAny(message, {"打不开", "读不出", "cannot open", "cannot read"})) {
    return std::string(kIoRead);
  }
  if (containsAny(message, {"写不出", "cannot write"})) {
    return std::string(kIoWrite);
  }
  if (containsAny(message, {"只接受 .obr"})) {
    return std::string(kIoInputKind);
  }
  // Language version diagnostics.
  if (containsAny(message, {"#VERSION", "语言版本"})) {
    return std::string(kFrontVersion);
  }
  // Backend diagnostics.
  if (containsAny(message, {"ZCP3 backend", "ZBIN backend", "ZCP3/ZBIN backend",
                            "ZCP3 UnknownOpcode"})) {
    return std::string(kBackendZcp3);
  }
  if (stage == Stage::Lint) return std::string(kLintInternal);
  if ((stage == Stage::Lower || stage == Stage::Emit || stage == Stage::Validate) &&
      !containsAny(message, {"ZCP3", "ZBIN"})) {
    return std::string(kBackendLegacy);
  }
  // Module/manifest diagnostics also occur while parsing headers.
  if (containsAny(message, {"清单"})) return std::string(kModManifest);
  if (containsAny(message, {"没有头文件", "星号导入没有匹配模块", "找不到模块"}) ||
      (message.find("找不到") != std::string::npos && message.find(".mr") != std::string::npos)) {
    return std::string(kModNotFound);
  }
  if (containsAny(message, {"动态库", "ABI", "依赖", "成环", "侧车", "zdll"})) {
    return std::string(kModDependency);
  }
  if (containsAny(message, {"版本冲突", "版本约束", "版本不合法", "版本格式"})) {
    return std::string(kModVersion);
  }
  if (containsAny(message, {"模块", "头文件", "import"})) {
    return std::string(kModConflict);
  }
  if (stage == Stage::Parse || message.find(": line ") != std::string::npos) {
    return std::string(kFrontParse);
  }
  if (stage == Stage::Resolve || stage == Stage::Sema || stage == Stage::Cli) {
    if (containsAny(message, {"只支持 ZCP3", "只支持 ZCP3/ZBIN", "ZBIN 不支持",
                              "--legacy 不支持", "-legacy 不支持",
                              "只属于 ZCP3", "需要 #VERSION 2",
                              "只支持语言版本 2", "只支持 #VERSION 2",
                              "只支持旧后端", "仅 ZCP3"})) {
      return std::string(kSemaFeatureGate);
    }
    if (containsAny(message, {"main 只能", "main 要么", "缺少 main", "入口 main"})) {
      return std::string(kSemaMain);
    }
    if (containsAny(message, {"重复"})) return std::string(kSemaDuplicate);
    if (containsAny(message, {"析构", "所有权", "defer"})) return std::string(kSemaOwnership);
    if (message.find("常量") != std::string::npos &&
        containsAny(message, {"不合法", "超出", "范围", "除数为", "不支持", "类型不匹配",
                              "初值", "缺少", "不是常量", "无法", "溢出"})) {
      return std::string(kSemaConst);
    }
    if (containsAny(message, {"标号", "goto", "break", "continue", "fallthrough",
                              "必须返回", "返回值", "void 函数"})) {
      return std::string(kSemaControl);
    }
    if (containsAny(message, {"接口", "interface", "override", "@Overwrite",
                              "基类", "继承", "方法表"})) {
      return std::string(kSemaInterface);
    }
    if (containsAny(message, {"私有", "private", "访问", "@Friend"})) {
      return std::string(kSemaAccess);
    }
    if (containsAny(message, {"volatile", "atomic", "原子", "fence", "内存序", "屏障"})) {
      return std::string(kSemaAtomic);
    }
    if (containsAny(message, {"lambda", "闭包", "函数指针", "绑定方法", "失败传播",
                              "可失败", "@Fails", "throw", "catch", "try 需要",
                              "失败值", "fn 类型", "fn("})) {
      return std::string(kSemaClosure);
    }
    if (containsAny(message, {"tuple", "Option", "Result", "complex", "fixed",
                              "vector", "float32", "long double", "元组", "向量",
                              "复数", "定点", "float128"})) {
      return std::string(kSemaValue);
    }
    if (containsAny(message, {"泛型", "模板", "类型参数", "实例化", "类型约束"})) {
      return std::string(kSemaGeneric);
    }
    if (containsAny(message, {"namespace", "using", "作用域", "限定名"})) {
      return std::string(kSemaNamespace);
    }
    if (containsAny(message, {"集合", "切片", "下标", "数组", "span", "list[", "set[", "map[", "array["})) {
      return std::string(kSemaCollection);
    }
    if (containsAny(message, {"没有找到", "找不到", "未定义", "没有声明", "不存在", "未知的"})) {
      return std::string(kSemaName);
    }
    if (containsAny(message, {"实参", "参数", "调用", "重载", "签名"})) {
      return std::string(kSemaCall);
    }
    if (containsAny(message, {"类型", "不匹配", "不兼容", "不能隐式", "不能转",
                              "转换", "可赋值", "左值", "只读指针", "不能把",
                              "赋给", "赋值"})) {
      return std::string(kSemaType);
    }
  }
  if (stage == Stage::Sema) return std::string(kSemaOther);
  if (stage == Stage::Resolve) return std::string(kSemaOther);
  if (stage == Stage::Lower || stage == Stage::Emit || stage == Stage::Validate) {
    return std::string(kBackendLegacy);
  }
  if (stage == Stage::Parse) return std::string(kFrontParse);
  return std::string(kInternal);
}

}  // namespace

const char* severityName(Severity severity) {
  switch (severity) {
    case Severity::Error: return "error";
    case Severity::Warning: return "warning";
    case Severity::Note: return "note";
    case Severity::Info: return "info";
  }
  return "error";
}

const char* stageName(Stage stage) {
  switch (stage) {
    case Stage::Cli: return "cli";
    case Stage::Parse: return "parse";
    case Stage::Resolve: return "resolve";
    case Stage::Sema: return "sema";
    case Stage::Lower: return "lower";
    case Stage::Emit: return "emit";
    case Stage::Validate: return "validate";
    case Stage::Link: return "link";
    case Stage::Lint: return "lint";
  }
  return "cli";
}

const char* logLevelName(int level) {
  switch (level) {
    case 0: return "error";
    case 1: return "warn";
    case 2: return "info";
    case 3: return "debug";
    case 4: return "trace";
    default: return "info";
  }
}

std::string jsonEscape(std::string_view text) {
  std::string out = "\"";
  static const char kHex[] = "0123456789abcdef";
  for (const char ch : text) {
    const unsigned char byte = static_cast<unsigned char>(ch);
    switch (ch) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\b': out += "\\b"; break;
      case '\f': out += "\\f"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (byte < 0x20) {
          out += "\\u00";
          out.push_back(kHex[(byte >> 4) & 0x0f]);
          out.push_back(kHex[byte & 0x0f]);
        } else {
          out.push_back(ch);
        }
        break;
    }
  }
  out.push_back('"');
  return out;
}

std::string formatDiagnosticJson(const DiagnosticRecord& record) {
  std::string out = "{\"schema\":\"obr-diagnostic\",\"version\":1";
  out += ",\"code\":" + jsonString(record.code);
  out += ",\"severity\":";
  out += jsonString(severityName(record.severity));
  out += ",\"stage\":";
  out += jsonString(stageName(record.stage));
  out += ",\"message\":" + jsonString(record.message);
  out += ",\"file\":" + jsonOptionalString(record.file);
  out += ",\"line\":" + jsonOptionalInt(record.line);
  out += ",\"column\":" + jsonOptionalInt(record.column);
  out += ",\"endLine\":" + jsonOptionalInt(record.endLine);
  out += ",\"endColumn\":" + jsonOptionalInt(record.endColumn);
  out += ",\"notes\":[";
  for (std::size_t index = 0; index < record.notes.size(); index += 1) {
    if (index > 0) out += ",";
    out += jsonString(record.notes[index]);
  }
  out += "]";
  out += ",\"help\":" + jsonOptionalString(record.help);
  out += ",\"doc\":" + jsonOptionalString(record.doc);
  out += "}";
  return out;
}

std::string formatStageTimingsJson(const std::vector<StageTiming>& stages, double totalMs) {
  std::string out = "{\"schema\":\"obr-timings\",\"version\":1,\"total_ms\":";
  out += formatMs(totalMs);
  out += ",\"stages\":[";
  for (std::size_t index = 0; index < stages.size(); index += 1) {
    if (index > 0) out += ",";
    out += "{\"stage\":" + jsonString(stages[index].stage);
    out += ",\"status\":" + jsonString(stages[index].status);
    out += ",\"elapsed_ms\":" + formatMs(stages[index].elapsedMs);
    out += "}";
  }
  out += "]}";
  return out;
}

void OutputRouter::writeStdout(std::string text) { stdoutBuffer_ += text; }
void OutputRouter::writeStderr(std::string text) { stderrBuffer_ += text; }
void OutputRouter::writeLog(std::string text) { logBuffer_ += text; }
void OutputRouter::setLogFile(std::string path) { logFile_ = std::move(path); }

bool OutputRouter::logTargetIsTty() const {
  return logFile_.empty() && streamIsTty(stderr);
}

bool OutputRouter::diagnosticTargetIsTty() const { return streamIsTty(stderr); }

bool OutputRouter::flush(std::string& error) {
  if (flushed_) return true;
  flushed_ = true;
  error.clear();
  bool ok = true;
  if (!logFile_.empty()) {
    std::ofstream output(logFile_, std::ios::binary | std::ios::trunc);
    if (!output) {
      error = "写不出 " + logFile_;
      ok = false;
    } else {
      if (!logBuffer_.empty()) {
        output.write(logBuffer_.data(), static_cast<std::streamsize>(logBuffer_.size()));
      }
      if (!output) {
        error = "写不出 " + logFile_;
        ok = false;
      }
    }
  } else if (!logBuffer_.empty()) {
    stderrBuffer_.insert(0, logBuffer_);
  }
  if (!stdoutBuffer_.empty()) {
    std::cout.write(stdoutBuffer_.data(), static_cast<std::streamsize>(stdoutBuffer_.size()));
    std::cout.flush();
  }
  if (!stderrBuffer_.empty()) {
    std::cerr.write(stderrBuffer_.data(), static_cast<std::streamsize>(stderrBuffer_.size()));
    std::cerr.flush();
  }
  stdoutBuffer_.clear();
  stderrBuffer_.clear();
  logBuffer_.clear();
  return ok;
}

Session::Session(OutputRouter& router)
    : router_(router), started_(std::chrono::steady_clock::now()) {}

void Session::configure(SessionConfig config) { config_ = std::move(config); }

void Session::legacyStderrLine(std::string_view line) {
  if (config_.diagnosticFormat == DiagnosticFormat::Json || line.empty()) return;
  std::string text(line);
  if (text.back() != '\n') text.push_back('\n');
  router_.writeStderr(std::move(text));
}

void Session::add(DiagnosticRecord record) {
  if (!record.doc) record.doc = diagnosticDocLink(record.code);
  diagnostics_.push_back(std::move(record));
}

void Session::addError(std::string code, Stage stage, std::string message,
                       std::optional<std::string> file, std::optional<int> line,
                       std::optional<std::string> help) {
  DiagnosticRecord record;
  record.code = std::move(code);
  record.severity = Severity::Error;
  record.stage = stage;
  record.message = std::move(message);
  record.file = std::move(file);
  record.line = line;
  record.help = std::move(help);
  add(std::move(record));
}

void Session::addWarning(std::string code, Stage stage, std::string message,
                         std::optional<std::string> file, std::optional<int> line,
                         std::optional<std::string> help) {
  DiagnosticRecord record;
  record.code = std::move(code);
  record.severity = Severity::Warning;
  record.stage = stage;
  record.message = std::move(message);
  record.file = std::move(file);
  record.line = line;
  record.help = std::move(help);
  add(std::move(record));
}

void Session::reportThrownError(const Error& error) {
  const std::string message = error.what();
  Stage stage = stageFromName(activeStageName());
  std::string code = classifyError(message, stage);
  if (code.rfind("CLI", 0) == 0) stage = Stage::Cli;
  DiagnosticRecord record;
  record.code = std::move(code);
  record.severity = Severity::Error;
  record.stage = stage;
  record.message = message;
  extractLocation(message, record.file, record.line);
  const ErrorDoc* doc = findErrorDoc(record.code);
  if (doc != nullptr && !doc->fix.empty()) record.help = doc->fix;
  record.legacyHuman = true;
  add(std::move(record));
}

void Session::reportException(const std::exception& error) {
  DiagnosticRecord record;
  record.code = std::string(codes::kInternal);
  record.severity = Severity::Error;
  record.stage = stageFromName(activeStageName());
  record.message = std::string("内部错误: ") + error.what();
  const ErrorDoc* doc = findErrorDoc(record.code);
  if (doc != nullptr && !doc->fix.empty()) record.help = doc->fix;
  record.legacyHuman = true;
  add(std::move(record));
}

bool Session::hasErrors() const {
  for (const DiagnosticRecord& record : diagnostics_) {
    if (record.severity == Severity::Error) return true;
  }
  return false;
}

bool Session::hasWarnings() const {
  for (const DiagnosticRecord& record : diagnostics_) {
    if (record.severity == Severity::Warning) return true;
  }
  return false;
}

bool Session::progressEnabled() const {
  if (config_.quiet) return false;
  switch (config_.progress) {
    case ProgressMode::Never: return false;
    case ProgressMode::Always:
    case ProgressMode::Plain:
    case ProgressMode::Json: return true;
    case ProgressMode::Auto: return router_.logTargetIsTty();
  }
  return false;
}

bool Session::colorEnabled() const {
  if (config_.diagnosticFormat == DiagnosticFormat::Json) return false;
  switch (config_.color) {
    case ColorMode::Always: return true;
    case ColorMode::Never: return false;
    case ColorMode::Auto:
      if (!router_.diagnosticTargetIsTty()) return false;
      if (std::getenv("NO_COLOR") != nullptr) return false;
      if (const char* term = std::getenv("TERM"); term != nullptr && std::string(term) == "dumb") return false;
      return true;
  }
  return false;
}

void Session::log(LogLevel level, const std::string& message) {
  if (config_.quiet) return;
  if (static_cast<int>(level) > static_cast<int>(config_.logLevel)) return;
  const std::string levelText = logLevelName(static_cast<int>(level));
  if (config_.progress == ProgressMode::Json || config_.diagnosticFormat == DiagnosticFormat::Json) {
    std::string line = "{\"schema\":\"obr-log\",\"version\":1,\"level\":";
    line += jsonString(levelText);
    line += ",\"message\":" + jsonString(message) + "}\n";
    router_.writeLog(std::move(line));
    return;
  }
  std::string prefix = "[obrc] " + levelText + ": ";
  if (colorEnabled()) {
    const char* color = "\x1b[36m";
    if (level == LogLevel::Error || level == LogLevel::Warn) color = "\x1b[33m";
    prefix = std::string(color) + "[obrc] " + levelText + ":\x1b[0m ";
  }
  router_.writeLog(prefix + message + "\n");
}

void Session::emitProgressEvent(const std::string& stage, const std::string& status,
                                double elapsedMs, const std::string& message) {
  if (config_.progress == ProgressMode::Json || config_.diagnosticFormat == DiagnosticFormat::Json) {
    std::string line = "{\"schema\":\"obr-progress\",\"version\":1,\"event\":\"stage\",\"stage\":";
    line += jsonString(stage);
    line += ",\"status\":" + jsonString(status);
    line += ",\"elapsed_ms\":" + formatMs(elapsedMs);
    if (!message.empty()) line += ",\"message\":" + jsonString(message);
    line += "}\n";
    router_.writeLog(std::move(line));
    return;
  }
  std::string line = "[obrc] " + stage + ": " + status + " (" + formatMs(elapsedMs) + " ms)";
  if (status == "start") line = "[obrc] " + stage + ": start";
  if (!message.empty()) line += " - " + message;
  router_.writeLog(line + "\n");
}

void Session::beginStage(Stage stage) {
  const std::string name = stageName(stage);
  activeStage_ = name;
  lastStage_ = name;
  if (progressEnabled()) emitProgressEvent(name, "start", 0.0, {});
}

void Session::endStage(Stage stage, bool ok, double elapsedMs, const std::string& message) {
  const std::string name = stageName(stage);
  activeStage_.clear();
  lastStage_ = name;
  const std::string status = ok ? "ok" : "failed";
  timings_.push_back(StageTiming{name, status, elapsedMs});
  if (progressEnabled()) emitProgressEvent(name, status, elapsedMs, message);
}

std::string Session::activeStageName() const {
  if (!activeStage_.empty()) return activeStage_;
  return lastStage_;
}

std::string Session::formatTimingsJson() const {
  const auto now = std::chrono::steady_clock::now();
  const double totalMs = std::chrono::duration<double, std::milli>(now - started_).count();
  return formatStageTimingsJson(timings_, totalMs);
}

std::string Session::renderHuman(const DiagnosticRecord& record) const {
  if (record.suppressHuman) return {};
  if (record.legacyHuman) return record.message + "\n";
  std::string out;
  if (record.file) {
    out += *record.file;
    if (record.line) {
      out += ":" + std::to_string(*record.line);
      if (record.column) out += ":" + std::to_string(*record.column);
    }
    out += ": ";
  }
  std::string label = std::string(severityName(record.severity)) + "[" + record.code + "]";
  if (colorEnabled()) {
    const char* color = "\x1b[31m";
    if (record.severity == Severity::Warning) color = "\x1b[33m";
    else if (record.severity == Severity::Note) color = "\x1b[36m";
    else if (record.severity == Severity::Info) color = "\x1b[34m";
    label = std::string(color) + label + "\x1b[0m";
  }
  out += label + ": " + record.message + "\n";
  for (const std::string& note : record.notes) out += "  note: " + note + "\n";
  if (record.help) out += "  help: " + *record.help + "\n";
  if (record.doc) out += "  doc: " + *record.doc + "\n";
  return out;
}

void Session::finalize(int exitCode) {
  if (finalized_) return;
  finalized_ = true;
  if (config_.diagnosticFormat == DiagnosticFormat::Json) {
    std::string doc = "{\"schema\":\"obr-diagnostics\",\"version\":";
    doc += std::to_string(kDiagnosticSchemaVersion);
    doc += ",\"success\":" + std::string(exitCode == 0 ? "true" : "false");
    doc += ",\"exit_code\":" + std::to_string(exitCode);
    doc += ",\"compiler\":{\"name\":" + jsonString(std::string(kCompilerName));
    doc += ",\"version\":" + jsonString(std::string(kCompilerVersion)) + "}";
    doc += ",\"backend\":" + jsonString(config_.backend);
    doc += ",\"mode\":" + jsonString(config_.mode);
    doc += ",\"diagnostics\":[";
    for (std::size_t index = 0; index < diagnostics_.size(); index += 1) {
      if (index > 0) doc += ",";
      doc += formatDiagnosticJson(diagnostics_[index]);
    }
    doc += "]";
    if (config_.timings) doc += ",\"timings\":" + formatTimingsJson();
    doc += "}\n";
    router_.writeStderr(std::move(doc));
    return;
  }
  for (const DiagnosticRecord& record : diagnostics_) {
    const std::string text = renderHuman(record);
    if (!text.empty()) router_.writeStderr(text);
  }
  if (config_.timings) router_.writeStderr(formatTimingsJson() + "\n");
}

int Session::finish(int exitCode) {
  finalize(exitCode);
  std::string error;
  const bool ok = router_.flush(error);
  if (!ok && !error.empty()) {
    std::cerr << "obrc: " << error << "\n";
    std::cerr.flush();
  }
  if (!ok && exitCode == 0) return 1;
  return exitCode;
}

int Session::finishQuery(int exitCode) {
  std::string error;
  const bool ok = router_.flush(error);
  if (!ok) {
    if (!error.empty()) {
      std::cerr << "obrc: " << error << "\n";
      std::cerr.flush();
    }
    return exitCode == 0 ? 1 : exitCode;
  }
  return exitCode;
}

StageScope::StageScope(Session& session, Stage stage)
    : session_(session), stage_(stage), started_(std::chrono::steady_clock::now()) {
  session_.beginStage(stage_);
}

StageScope::~StageScope() {
  if (!finished_) complete(false, {});
}

void StageScope::ok() { complete(true, {}); }

void StageScope::fail(const std::string& message) { complete(false, message); }

void StageScope::complete(bool ok, const std::string& message) {
  if (finished_) return;
  finished_ = true;
  const auto now = std::chrono::steady_clock::now();
  const double elapsed = std::chrono::duration<double, std::milli>(now - started_).count();
  session_.endStage(stage_, ok, elapsed, message);
}

}  // namespace obr::support
