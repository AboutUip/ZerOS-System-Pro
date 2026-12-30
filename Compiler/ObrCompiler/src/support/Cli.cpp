#include "Cli.hpp"

#include "../codegen/Layout.hpp"
#include "../image/Zbin.hpp"
#include "../protocol/ProtocolConstants.generated.hpp"

#include <algorithm>
#include <cctype>
#include <cstring>
#include <sstream>
#include <string>
#include <unordered_map>

namespace obr::cli {
namespace {

enum class OptionKind { Flag, Value };

struct OptionSpec {
  std::string canonical;
  std::vector<std::string> names;
  OptionKind kind = OptionKind::Flag;
  std::string metavar;
  bool repeatable = false;
  std::vector<std::string> choices;
  std::string defaultValue;
  std::string description;
};

const std::vector<OptionSpec>& optionSpecs() {
  static const std::vector<OptionSpec> specs = {
      {"help", {"--help", "-h"}, OptionKind::Flag, "", false, {}, "", "显示分组帮助并退出"},
      {"version", {"--version", "-V"}, OptionKind::Flag, "", false, {}, "", "输出版本、后端与协议能力并退出"},
      {"output", {"--output", "-o"}, OptionKind::Value, "FILE", false, {}, "", "输出文件路径；-o 以 .zap 结尾时写兼容 ZAP 文本/二进制路径"},
      {"include", {"--include", "-I"}, OptionKind::Value, "DIR", true, {}, "", "添加模块头文件搜索目录，可重复"},
      {"language-version", {"--language-version", "-version"}, OptionKind::Value, "1|2", false, {"1", "2"}, "2", "源文件未写 #VERSION 时采用的语言版本"},
      {"backend", {"--backend"}, OptionKind::Value, "auto|zcp3|legacy", false, {"auto", "zcp3", "legacy"}, "auto", "选择后端；auto 默认 ZCP3/ZBIN，legacy 选择旧 ZPB1/ZNB1/ZLO1"},
      {"mode", {"--mode"}, OptionKind::Value, "compile|object|shared|driver|lint", false, {"compile", "object", "shared", "driver", "lint"}, "compile", "选择工作模式；旧 -c/-shared/-driver/--lint 仍兼容"},
      {"shared", {"--shared", "-shared"}, OptionKind::Flag, "", false, {}, "", "编译动态库（ZBIN kind=2 / 旧后端 ZPB1）"},
      {"driver", {"--driver", "-driver"}, OptionKind::Flag, "", false, {}, "", "编译驱动映像（仅 ZBIN/ZCP3）"},
      {"pie", {"--pie", "-pie"}, OptionKind::Flag, "", false, {}, "", "编译可重定位可执行程序（旧后端需 -slot 0）"},
      {"flat", {"--flat", "-flat"}, OptionKind::Flag, "", false, {}, "", "编译任务窗口布局程序（旧后端布局开关）"},
      {"debug", {"--debug", "-debug"}, OptionKind::Flag, "", false, {}, "", "写出调试侧车/对照表"},
      {"zap", {"--zap", "-zap"}, OptionKind::Flag, "", false, {}, "", "旧后端额外写出 ZAP 文本对照（仅 --legacy）"},
      {"zbin", {"--zbin", "-zbin"}, OptionKind::Flag, "", false, {}, "", "显式选择 ZBIN/ZCP3 后端（默认）"},
      {"zcp3", {"--zcp3", "-zcp3"}, OptionKind::Flag, "", false, {}, "", "同 --zbin"},
      {"legacy", {"--legacy", "-legacy"}, OptionKind::Flag, "", false, {}, "", "选择旧后端并启用其 -slot/-pie/-flat/-S/-zap/-const-base 布局选项"},
      {"compile-only", {"--compile-only", "-c"}, OptionKind::Flag, "", false, {}, "", "只编译成一个可链接对象（默认 ZBIN kind=4）"},
      {"source-object", {"--source-object", "-S"}, OptionKind::Flag, "", false, {}, "", "仅配合 -c 写源码/头/符号对象，跳过代码生成（旧 ZLO1）"},
      {"no-block-lower", {"--no-block-lower", "-no-block-lower"}, OptionKind::Flag, "", false, {}, "", "旧后端标量降级开关"},
      {"guest-panic", {"--guest-panic", "-guest-panic"}, OptionKind::Flag, "", false, {}, "", "ZBIN 完整编译启用 guest panic 路径"},
      {"zcp3-opt", {"--zcp3-opt", "-zcp3-opt"}, OptionKind::Flag, "", false, {}, "", "启用 ZCP3 可达性剪枝与指令级优化（默认开启）"},
      {"no-zcp3-opt", {"--no-zcp3-opt", "-no-zcp3-opt", "--no-opt", "-no-opt"}, OptionKind::Flag, "", false, {}, "", "关闭 ZCP3 可达性剪枝与指令级优化（A/B 对拍与排障）"},
      {"heap-bytes", {"--heap-bytes"}, OptionKind::Value, "BYTES", false, {}, "1048576", "ZBIN 堆大小（4096 倍数，1048576..536870912）"},
      {"bit-address-memory", {"--bit-address-memory"}, OptionKind::Flag, "", false, {}, "", "ZBIN 系统映像按机器位地址内存语义编译"},
      {"slot", {"--slot", "-slot"}, OptionKind::Value, "0..15", false, {}, "0", "旧后端核心槽（0..kMaxCompilerSlot）；ZCP3 接受为兼容无操作"},
      {"const-base", {"--const-base", "-const-base"}, OptionKind::Value, "N", false, {}, "0", "旧布局常量区基址"},
      {"static-base", {"--static-base", "-static-base"}, OptionKind::Value, "N", false, {}, "0", "旧对象布局静态区基址（仅 -c）"},
      {"module-name", {"--module-name", "-module-name"}, OptionKind::Value, "NAME", false, {}, "", "动态库模块名元数据侧车"},
      {"module-version", {"--module-version", "-module-version"}, OptionKind::Value, "X.Y.Z", false, {}, "0.0.0", "动态库模块版本元数据侧车"},
      {"module-abi", {"--module-abi", "-module-abi"}, OptionKind::Value, "N", false, {}, "1", "动态库模块 ABI 元数据侧车"},
      {"public-header", {"--public-header", "-public-header"}, OptionKind::Value, "MODULE", true, {}, "", "为 -c 显式加入公开头模块"},
      {"lint", {"--lint", "--check"}, OptionKind::Flag, "", false, {}, "", "只做 parse/resolve/sema + 保守 lint，不产出映像或对象"},
      {"deny-warnings", {"--deny-warnings", "-Werror"}, OptionKind::Flag, "", false, {}, "", "lint 模式下存在 warning 也返回退出码 1"},
      {"diagnostic-format", {"--diagnostic-format"}, OptionKind::Value, "human|json", false, {"human", "json"}, "human", "诊断输出格式；json 在 stderr 输出单个 obr-diagnostics 文档"},
      {"color", {"--color"}, OptionKind::Value, "auto|always|never", false, {"auto", "always", "never"}, "auto", "人类可读诊断/进度颜色策略"},
      {"quiet", {"--quiet", "-q"}, OptionKind::Flag, "", false, {}, "", "抑制进度/日志/提示，仅保留诊断"},
      {"verbose", {"--verbose", "-v"}, OptionKind::Flag, "", false, {}, "", "启用 info 日志与 plain 进度（除非显式覆盖）"},
      {"log-level", {"--log-level"}, OptionKind::Value, "error|warn|info|debug|trace", false, {"error", "warn", "info", "debug", "trace"}, "warn", "日志最低级别"},
      {"progress", {"--progress"}, OptionKind::Value, "auto|always|never|plain|json", false, {"auto", "always", "never", "plain", "json"}, "auto", "阶段进度输出；auto 仅在 stderr 为 TTY 时启用"},
      {"timings", {"--timings"}, OptionKind::Flag, "", false, {}, "", "输出结构化阶段耗时（obr-timings）"},
      {"log-file", {"--log-file"}, OptionKind::Value, "FILE", false, {}, "", "把进度/日志写到文件而不是 stderr"},
      {"print-options", {"--print-options"}, OptionKind::Flag, "", false, {}, "", "向 stdout 输出机器可读选项清单 JSON"},
      {"capabilities", {"--capabilities"}, OptionKind::Flag, "", false, {}, "", "向 stdout 输出机器可读能力清单 JSON"},
      {"explain", {"--explain"}, OptionKind::Value, "CODE", false, {}, "", "查询错误/规则码文档与修复建议"},
      {"list-rules", {"--list-rules"}, OptionKind::Flag, "", false, {}, "", "列出 lint 规则"},
  };
  return specs;
}

const std::unordered_map<std::string, const OptionSpec*>& optionAliasMap() {
  static const std::unordered_map<std::string, const OptionSpec*> map = [] {
    std::unordered_map<std::string, const OptionSpec*> result;
    for (const OptionSpec& spec : optionSpecs()) {
      for (const std::string& name : spec.names) result.emplace(name, &spec);
    }
    return result;
  }();
  return map;
}

std::string joinChoices(const std::vector<std::string>& choices) {
  std::string text;
  for (std::size_t index = 0; index < choices.size(); index += 1) {
    if (index > 0) text += "|";
    text += choices[index];
  }
  return text;
}

bool parseUnsigned(const std::string& text, uint64_t& value) {
  if (text.empty()) return false;
  uint64_t result = 0;
  for (const char item : text) {
    if (item < '0' || item > '9') return false;
    const uint64_t digit = static_cast<uint64_t>(item - '0');
    if (result > (UINT64_MAX - digit) / 10u) return false;
    result = result * 10u + digit;
  }
  value = result;
  return true;
}

std::string jsonString(const std::string& text) { return support::jsonEscape(text); }

}  // namespace

ParseResult parse(int argc, char** argv) {
  ParseResult result;
  Options& options = result.options;
  auto addIssue = [&](std::string code, std::string message, int exitCode, bool legacyRaw = false,
                      std::string help = {}) {
    ParseIssue issue;
    issue.code = std::move(code);
    issue.message = std::move(message);
    issue.exitCode = exitCode;
    issue.legacyRaw = legacyRaw;
    issue.help = std::move(help);
    result.issues.push_back(std::move(issue));
  };
  auto addCliError = [&](std::string_view code, std::string message, std::string help = {}) {
    addIssue(std::string(code), std::move(message), 2, false, std::move(help));
  };
  auto addLegacyIssue = [&](std::string message) {
    addIssue(std::string(support::codes::kCliInvalidValue), std::move(message), 1, true);
  };

  bool endOfOptions = false;
  bool oldLegacy = false;
  bool oldZbin = false;
  bool modeSet = false;
  std::string modeValue;
  bool backendSet = false;
  std::string backendValue;

  auto applyValue = [&](const OptionSpec& spec, const std::string& displayName,
                        const std::string& value) {
    const std::string& id = spec.canonical;
    if (id == "output") {
      options.output = value;
      options.outputSet = true;
    } else if (id == "include") {
      options.includes.push_back(value);
    } else if (id == "language-version") {
      if (value != "1" && value != "2") {
        addLegacyIssue(displayName + " 只接受 1 或 2");
        return;
      }
      options.languageVersion = value == "2" ? 2 : 1;
    } else if (id == "backend") {
      if (value != "auto" && value != "zcp3" && value != "legacy") {
        addCliError(support::codes::kCliInvalidValue,
                    "选项 '" + displayName + "' 的取值 '" + value + "' 非法；可选: auto|zcp3|legacy");
        return;
      }
      backendSet = true;
      backendValue = value;
    } else if (id == "mode") {
      if (value != "compile" && value != "object" && value != "shared" &&
          value != "driver" && value != "lint") {
        addCliError(support::codes::kCliInvalidValue,
                    "选项 '" + displayName + "' 的取值 '" + value +
                        "' 非法；可选: compile|object|shared|driver|lint");
        return;
      }
      modeSet = true;
      modeValue = value;
    } else if (id == "heap-bytes") {
      uint64_t parsed = 0;
      if (!parseUnsigned(value, parsed)) {
        addLegacyIssue(displayName + " 必须是非负十进制整数");
        return;
      }
      options.heapBytes = parsed;
      options.heapBytesSet = true;
    } else if (id == "slot") {
      int slot = 0;
      if (value.empty()) {
        addLegacyIssue(displayName + " 缺少核心号");
        return;
      }
      for (const char item : value) {
        if (item < '0' || item > '9') {
          addLegacyIssue(displayName + " 不是十进制核心号");
          return;
        }
        slot = slot * 10 + (item - '0');
        if (slot > obr::layout::kMaxCompilerSlot) {
          addLegacyIssue(displayName + " 超出编译器核心槽上限 " +
                         std::to_string(obr::layout::kMaxCompilerSlot));
          return;
        }
      }
      options.slot = slot;
    } else if (id == "const-base" || id == "static-base") {
      if (value.empty()) {
        addLegacyIssue(displayName + " 缺少数值");
        return;
      }
      long long parsed = 0;
      for (const char item : value) {
        if (item < '0' || item > '9') {
          addLegacyIssue(displayName + " 只接受非负十进制");
          return;
        }
        parsed = parsed * 10 + (item - '0');
        if (parsed > 1073741824) {
          addLegacyIssue(displayName + " 超出范围");
          return;
        }
      }
      if (id == "const-base") {
        options.constBase = static_cast<int>(parsed);
        options.constBaseSet = true;
      } else {
        options.staticBase = static_cast<int>(parsed);
      }
    } else if (id == "module-name") {
      options.moduleName = value;
    } else if (id == "module-version") {
      if (!obr::parseModuleVersion(value, options.moduleVersion)) {
        addLegacyIssue(displayName + " 不合法 " + value);
        return;
      }
    } else if (id == "module-abi") {
      if (value.empty()) {
        addLegacyIssue(displayName + " 缺少数值");
        return;
      }
      long long parsed = 0;
      for (const char ch : value) {
        if (ch < '0' || ch > '9') {
          addLegacyIssue(displayName + " 不是非负十进制整数");
          return;
        }
        parsed = parsed * 10 + (ch - '0');
        if (parsed > obr::kCurrentModuleAbi) {
          addLegacyIssue(displayName + " 超出当前支持的模块 ABI 0.." +
                         std::to_string(obr::kCurrentModuleAbi));
          return;
        }
      }
      options.moduleAbi = static_cast<int>(parsed);
    } else if (id == "public-header") {
      options.publicHeaders.push_back(value);
    } else if (id == "diagnostic-format") {
      if (value == "human") {
        options.diagnosticFormat = support::DiagnosticFormat::Human;
      } else if (value == "json") {
        options.diagnosticFormat = support::DiagnosticFormat::Json;
      } else {
        addCliError(support::codes::kCliInvalidValue,
                    "选项 '" + displayName + "' 的取值 '" + value +
                        "' 非法；可选: human|json");
      }
    } else if (id == "color") {
      if (value == "auto") options.color = support::ColorMode::Auto;
      else if (value == "always") options.color = support::ColorMode::Always;
      else if (value == "never") options.color = support::ColorMode::Never;
      else {
        addCliError(support::codes::kCliInvalidValue,
                    "选项 '" + displayName + "' 的取值 '" + value +
                        "' 非法；可选: auto|always|never");
      }
    } else if (id == "progress") {
      if (value == "auto") options.progress = support::ProgressMode::Auto;
      else if (value == "always") options.progress = support::ProgressMode::Always;
      else if (value == "never") options.progress = support::ProgressMode::Never;
      else if (value == "plain") options.progress = support::ProgressMode::Plain;
      else if (value == "json") options.progress = support::ProgressMode::Json;
      else {
        addCliError(support::codes::kCliInvalidValue,
                    "选项 '" + displayName + "' 的取值 '" + value +
                        "' 非法；可选: auto|always|never|plain|json");
        return;
      }
      options.progressExplicit = true;
    } else if (id == "log-level") {
      if (value == "error") options.logLevel = support::LogLevel::Error;
      else if (value == "warn") options.logLevel = support::LogLevel::Warn;
      else if (value == "info") options.logLevel = support::LogLevel::Info;
      else if (value == "debug") options.logLevel = support::LogLevel::Debug;
      else if (value == "trace") options.logLevel = support::LogLevel::Trace;
      else {
        addCliError(support::codes::kCliInvalidValue,
                    "选项 '" + displayName + "' 的取值 '" + value +
                        "' 非法；可选: error|warn|info|debug|trace");
        return;
      }
      options.logLevelExplicit = true;
    } else if (id == "log-file") {
      options.logFile = value;
    } else if (id == "explain") {
      options.explain = true;
      options.explainCode = value;
    }
  };

  auto applyFlag = [&](const OptionSpec& spec) {
    const std::string& id = spec.canonical;
    if (id == "help") options.help = true;
    else if (id == "version") options.versionQuery = true;
    else if (id == "shared") options.shared = true;
    else if (id == "driver") options.driver = true;
    else if (id == "pie") options.pie = true;
    else if (id == "flat") options.flat = true;
    else if (id == "debug") options.debug = true;
    else if (id == "zap") options.writeZap = true;
    else if (id == "zbin" || id == "zcp3") {
      oldZbin = true;
      options.zbinRequested = true;
    } else if (id == "legacy") {
      oldLegacy = true;
      options.legacy = true;
    } else if (id == "compile-only") options.compileOnly = true;
    else if (id == "source-object") options.sourceOnly = true;
    else if (id == "no-block-lower") options.blockLower = false;
    else if (id == "guest-panic") options.guestPanic = true;
    else if (id == "zcp3-opt") {
      options.zcp3Opt = true;
      options.zcp3OptExplicit = true;
    } else if (id == "no-zcp3-opt") {
      options.zcp3Opt = false;
      options.zcp3OptExplicit = true;
    }
    else if (id == "bit-address-memory") options.bitMemory = true;
    else if (id == "lint") options.lint = true;
    else if (id == "deny-warnings") options.denyWarnings = true;
    else if (id == "quiet") options.quiet = true;
    else if (id == "verbose") options.verbose = true;
    else if (id == "timings") options.timings = true;
    else if (id == "print-options") options.printOptions = true;
    else if (id == "capabilities") options.capabilities = true;
    else if (id == "list-rules") options.listRules = true;
  };

  auto looksLikeKnownOption = [&](const std::string& token) {
    if (token == "--") return true;
    if (token.size() < 2 || token[0] != '-') return false;
    std::string name = token;
    if (token.rfind("--", 0) == 0) {
      const std::size_t eq = token.find('=');
      if (eq != std::string::npos) name = token.substr(0, eq);
    }
    return optionAliasMap().find(name) != optionAliasMap().end();
  };

  for (int index = 1; index < argc; index += 1) {
    const std::string arg = argv[index] == nullptr ? std::string() : std::string(argv[index]);
    if (!endOfOptions && arg == "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && arg.size() > 1 && arg[0] == '-') {
      std::string name = arg;
      bool hasInline = false;
      std::string inlineValue;
      if (arg.rfind("--", 0) == 0) {
        const std::size_t eq = arg.find('=');
        if (eq != std::string::npos) {
          name = arg.substr(0, eq);
          hasInline = true;
          inlineValue = arg.substr(eq + 1);
        }
      }
      const auto found = optionAliasMap().find(name);
      if (found == optionAliasMap().end()) {
        addCliError(support::codes::kCliUnknownOption, "未知选项 '" + name + "'",
                    "使用 --help 查看用法，或 --print-options 获取完整选项表；文件名以 - 开头时可用 -- 终止选项解析");
        continue;
      }
      const OptionSpec& spec = *found->second;
      if (spec.kind == OptionKind::Flag) {
        if (hasInline) {
          addCliError(support::codes::kCliInvalidValue,
                      "选项 '" + name + "' 不接受取值 '" + inlineValue + "'");
          continue;
        }
        applyFlag(spec);
        continue;
      }
      std::string value;
      if (hasInline) {
        if (inlineValue.empty()) {
          addCliError(support::codes::kCliMissingValue, "选项 '" + name + "' 缺少取值");
          continue;
        }
        value = inlineValue;
      } else {
        if (index + 1 >= argc) {
          addCliError(support::codes::kCliMissingValue, "选项 '" + name + "' 缺少取值");
          continue;
        }
        const std::string next = argv[index + 1] == nullptr ? std::string() : std::string(argv[index + 1]);
        if (next.empty() || looksLikeKnownOption(next)) {
          addCliError(support::codes::kCliMissingValue, "选项 '" + name + "' 缺少取值");
          continue;
        }
        index += 1;
        value = next;
      }
      applyValue(spec, name, value);
      continue;
    }
    options.inputs.push_back(arg);
  }

  if (options.explain && options.explainCode.empty()) {
    addCliError(support::codes::kCliMissingValue, "选项 '--explain' 缺少诊断码");
  }

  if (options.verbose) {
    if (!options.logLevelExplicit) options.logLevel = support::LogLevel::Info;
    if (!options.progressExplicit) options.progress = support::ProgressMode::Plain;
  }

  if (modeSet) {
    const bool wantObject = modeValue == "object";
    const bool wantShared = modeValue == "shared";
    const bool wantDriver = modeValue == "driver";
    const bool wantLint = modeValue == "lint";
    const bool wantCompile = modeValue == "compile";
    bool conflict = false;
    if (wantObject && (options.shared || options.driver || options.lint)) conflict = true;
    if (wantShared && (options.compileOnly || options.driver || options.lint)) conflict = true;
    if (wantDriver && (options.compileOnly || options.shared || options.lint)) conflict = true;
    if (wantLint && (options.compileOnly || options.shared || options.driver)) conflict = true;
    if (wantCompile && (options.compileOnly || options.shared || options.driver || options.lint)) conflict = true;
    if (conflict) {
      addCliError(support::codes::kCliConflict,
                  "选项 '--mode=" + modeValue + "' 与已给出的模式选项冲突；请只保留一种模式");
    } else {
      if (wantObject) options.compileOnly = true;
      else if (wantShared) options.shared = true;
      else if (wantDriver) options.driver = true;
      else if (wantLint) options.lint = true;
    }
  }

  if (backendSet) {
    if (backendValue == "legacy") {
      options.legacy = true;
      options.zbinRequested = oldZbin;
    } else if (backendValue == "zcp3") {
      options.zbinRequested = true;
      options.legacy = oldLegacy;
    } else {
      options.legacy = oldLegacy;
      options.zbinRequested = oldZbin;
    }
  } else {
    options.legacy = oldLegacy;
    options.zbinRequested = oldZbin;
  }

  if (options.lint) {
    std::vector<std::string> conflicts;
    if (options.outputSet) conflicts.push_back("-o/--output");
    if (options.compileOnly) conflicts.push_back("-c/--compile-only");
    if (options.shared) conflicts.push_back("-shared/--shared");
    if (options.driver) conflicts.push_back("-driver/--driver");
    if (options.sourceOnly) conflicts.push_back("-S/--source-object");
    if (options.writeZap) conflicts.push_back("-zap/--zap");
    if (options.pie) conflicts.push_back("-pie/--pie");
    if (options.flat) conflicts.push_back("-flat/--flat");
    if (options.guestPanic) conflicts.push_back("--guest-panic");
    if (options.bitMemory) conflicts.push_back("--bit-address-memory");
    if (options.zcp3OptExplicit) conflicts.push_back("--zcp3-opt/--no-zcp3-opt");
    if (options.heapBytesSet) conflicts.push_back("--heap-bytes");
    if (options.constBaseSet) conflicts.push_back("-const-base");
    if (options.staticBase != 0) conflicts.push_back("-static-base");
    if (options.slot != 0) conflicts.push_back("-slot");
    if (!conflicts.empty()) {
      std::string list;
      for (const std::string& item : conflicts) {
        if (!list.empty()) list += ", ";
        list += item;
      }
      addCliError(support::codes::kCliConflict,
                  "--lint/--check 不产出映像或对象，不能与这些代码生成/输出选项同用: " + list);
    }
  }

  const int queryCount = (options.help ? 1 : 0) + (options.versionQuery ? 1 : 0) +
                         (options.printOptions ? 1 : 0) + (options.capabilities ? 1 : 0) +
                         (options.listRules ? 1 : 0) + (options.explain ? 1 : 0);
  if (queryCount > 1) {
    addCliError(support::codes::kCliConflict,
                "查询类选项（--help/--version/--print-options/--capabilities/--list-rules/--explain）不能同时使用");
  }
  return result;
}

std::string helpText() {
  std::ostringstream out;
  out << "用法: obrc 文件.obr [更多.obr ...] [-I 头文件目录 ...] [-version 1|2] [-slot 核心号] [-shared] [-pie] [-debug] -o 程序\n";
  out << "      默认走 ZBIN/ZCP3（64 寄存器、16 B 指令、字节指针+统一装载期重定位）；--legacy 选择旧 ZPB1/ZNB1/ZLO1 后端。\n";
  out << "      obrc -c 文件.obr [-I ...] [-version 1|2] [-slot 核心号] [-pie|-shared|-flat] [-const-base N] [-static-base N] [-debug] [-o 文件.zlo]：只编译成一个可链接对象。\n";
  out << "      obrc -c -S 文件.obr ...：只写源/头/符号对象，跳过代码生成。\n";
  out << "\n标准模式（兼容旧选项，可混用 --option value / --option=value）:\n";
  out << "  obrc <src.obr...> [-I DIR...] -o <out>                 编译可执行映像（默认 ZCP3/ZBIN）\n";
  out << "  obrc --mode=object <src.obr> [-I DIR...] [-o out.zlo] 编译可链接对象（同 -c）\n";
  out << "  obrc --mode=shared <src.obr> ... -o out.zdll           编译动态库（同 -shared）\n";
  out << "  obrc --mode=driver <src.obr> ... -o out               编译驱动映像（同 -driver）\n";
  out << "  obrc --mode=lint|--lint|--check <src.obr...>           只做 parse/resolve/sema + 保守 lint，不产出文件\n";
  out << "  obrc --explain CODE | --list-rules | --print-options | --capabilities | --version | --help\n";
  out << "\n后端选择:\n";
  out << "  --backend=auto|zcp3|legacy   别名：-zbin/-zcp3 选择 ZCP3；--legacy/-legacy 选择旧后端\n";
  out << "  --legacy 专用布局/兼容选项：-slot N、-pie、-flat、-S/--source-object、-zap、-const-base N、-static-base N\n";
  out << "  ZCP3 选项：--guest-panic、--heap-bytes N、--bit-address-memory、--zcp3-opt/--no-zcp3-opt、--module-name/version/abi\n";
  out << "\n通用选项:\n";
  out << "  -o FILE / --output[=]FILE        输出路径（重复时最后一个生效）\n";
  out << "  -I DIR  / --include[=]DIR        头文件搜索目录（可重复，按给出顺序累积）\n";
  out << "  -version 1|2 / --language-version[=]1|2  语言版本（缺省 2）\n";
  out << "  --mode=compile|object|shared|driver|lint  模式（缺省 compile）\n";
  out << "  -shared/--shared, -driver/--driver, -pie/--pie, -flat/--flat, -debug/--debug\n";
  out << "  -c/--compile-only, -S/--source-object, -no-block-lower/--no-block-lower\n";
  out << "  -module-name NAME, -module-version X.Y.Z, -module-abi N, -public-header MODULE\n";
  out << "  --header 与选项解析：`--` 终止选项解析；之后所有参数按输入文件名处理\n";
  out << "\n诊断、进度与日志（全部走 stderr，或 --log-file 指定文件；绝不写 stdout）:\n";
  out << "  --diagnostic-format=human|json   json 输出单行 obr-diagnostics 文档到 stderr\n";
  out << "  --progress=auto|always|never|plain|json  auto 仅在 stderr 为 TTY 时输出阶段进度\n";
  out << "  --log-level=error|warn|info|debug|trace  --quiet/-q  --verbose/-v\n";
  out << "  --color=auto|always|never  --timings（结构化 obr-timings）  --log-file FILE\n";
  out << "  --lint/--check [--deny-warnings|-Werror]  lint 模式退出码 0=无 error，1=有 error/deny-warnings，2=用法错误\n";
  out << "\n查询（结果写 stdout；与格式选项互不污染）:\n";
  out << "  --help/-h  --version/-V  --print-options  --capabilities  --explain CODE  --list-rules\n";
  out << "\n退出码: 0 成功；1 编译/诊断/旧选项校验错误；2 用法/参数错误。\n";
  out << "文档: Compiler/ObrCompiler/docs/CLI.md, Diagnostics.md, Lint.md\n";
  return out.str();
}

std::string versionText() {
  std::ostringstream out;
  out << "obrc " << support::kCompilerVersion << "\n";
  out << "backend: zcp3 (default), legacy\n";
  out << "protocol: ZBIN v" << obr::kZbinFormatVersion
      << " / ZCP3 (16-byte instructions); legacy ZPB1/ZNB1/ZLO1/ZLA1\n";
  out << "protocol-capabilities: protocols=" << obr::protocol::kProtocolCount
      << " formats=" << obr::protocol::kFormatCount
      << " image-header-bytes=" << obr::protocol::kImageHeaderBytes
      << " zbin-kinds=executable,shared,driver,object,archive\n";
  out << "language-version: 1, 2 (default 2)\n";
  out << "diagnostics: human, json (schema obr-diagnostics v" << support::kDiagnosticSchemaVersion << ")\n";
  return out.str();
}

std::string optionsCatalogJson() {
  std::string out = "{\"schema\":\"obr-options\",\"version\":1";
  out += ",\"compiler\":{\"name\":" + jsonString(std::string(support::kCompilerName));
  out += ",\"version\":" + jsonString(std::string(support::kCompilerVersion)) + "}";
  out += ",\"syntax\":{\"longOptionValueForms\":[\"--option value\",\"--option=value\"]";
  out += ",\"optionTerminator\":\"--\"";
  out += ",\"scalarRepeat\":\"last-wins\"";
  out += ",\"listRepeat\":\"append\"";
  out += ",\"flagRepeat\":\"idempotent\"}";
  out += ",\"options\":[";
  bool first = true;
  for (const OptionSpec& spec : optionSpecs()) {
    if (!first) out += ",";
    first = false;
    out += "{\"name\":" + jsonString(spec.names.front());
    out += ",\"canonical\":" + jsonString(spec.canonical);
    out += ",\"aliases\":[";
    for (std::size_t index = 1; index < spec.names.size(); index += 1) {
      if (index > 1) out += ",";
      out += jsonString(spec.names[index]);
    }
    out += "]";
    out += ",\"kind\":" + jsonString(spec.kind == OptionKind::Value ? "value" : "flag");
    out += ",\"takesValue\":" + std::string(spec.kind == OptionKind::Value ? "true" : "false");
    out += ",\"metavar\":" + (spec.metavar.empty() ? std::string("null") : jsonString(spec.metavar));
    out += ",\"repeatable\":" + std::string(spec.repeatable ? "true" : "false");
    out += ",\"choices\":[";
    for (std::size_t index = 0; index < spec.choices.size(); index += 1) {
      if (index > 0) out += ",";
      out += jsonString(spec.choices[index]);
    }
    out += "]";
    out += ",\"default\":" + (spec.defaultValue.empty() ? std::string("null") : jsonString(spec.defaultValue));
    out += ",\"description\":" + jsonString(spec.description) + "}";
  }
  out += "]";
  out += ",\"exitCodes\":[";
  out += "{\"code\":0,\"meaning\":\"success\"}";
  out += ",{\"code\":1,\"meaning\":\"compilation/diagnostic/legacy-option validation error\"}";
  out += ",{\"code\":2,\"meaning\":\"usage/CLI option error\"}";
  out += "]}";
  return out;
}

std::string capabilitiesJson() {
  std::string out = "{\"schema\":\"obr-capabilities\",\"version\":1";
  out += ",\"compiler\":{\"name\":" + jsonString(std::string(support::kCompilerName));
  out += ",\"version\":" + jsonString(std::string(support::kCompilerVersion)) + "}";
  out += ",\"languageVersions\":[1,2],\"defaultLanguageVersion\":2";
  out += ",\"backends\":[";
  out += "{\"id\":\"zcp3\",\"default\":true,\"protocol\":\"ZBIN/ZCP3\",\"aliases\":[\"--zbin\",\"-zbin\",\"--zcp3\",\"-zcp3\",\"--backend=zcp3\"],\"features\":[\"closure\",\"float32\",\"long-double\",\"tuple-option-result\",\"complex\",\"fixed\",\"vector\",\"inline-array\",\"span-value\",\"multilevel-pointer\",\"namespace-using\"]}";
  out += ",{\"id\":\"legacy\",\"default\":false,\"protocol\":\"ZPB1/ZNB1/ZLO1/ZLA1\",\"aliases\":[\"--legacy\",\"-legacy\",\"--backend=legacy\"],\"features\":[\"legacy-zap\",\"legacy-slot-layout\",\"source-object\"]}";
  out += "]";
  out += ",\"modes\":[";
  out += "{\"id\":\"compile\",\"produces\":\"executable\",\"legacyFlag\":null,\"flag\":\"--mode=compile\"}";
  out += ",{\"id\":\"object\",\"produces\":\"object\",\"legacyFlag\":\"-c\",\"flag\":\"--mode=object\"}";
  out += ",{\"id\":\"shared\",\"produces\":\"shared-library\",\"legacyFlag\":\"-shared\",\"flag\":\"--mode=shared\"}";
  out += ",{\"id\":\"driver\",\"produces\":\"driver-image\",\"legacyFlag\":\"-driver\",\"flag\":\"--mode=driver\"}";
  out += ",{\"id\":\"lint\",\"produces\":null,\"legacyFlag\":\"--lint\",\"flag\":\"--mode=lint\"}";
  out += "]";
  out += ",\"protocols\":{\"zbinFormatVersion\":" + std::to_string(obr::kZbinFormatVersion);
  out += ",\"zcp3InstructionBytes\":16,\"zbinKinds\":[\"executable\",\"shared\",\"driver\",\"object\",\"archive\"]";
  out += ",\"legacyFormats\":[\"ZPB1\",\"ZNB1\",\"ZLO1\",\"ZLA1\"]";
  out += ",\"protocolCount\":" + std::to_string(obr::protocol::kProtocolCount);
  out += ",\"formatCount\":" + std::to_string(obr::protocol::kFormatCount);
  out += ",\"imageHeaderBytes\":" + std::to_string(obr::protocol::kImageHeaderBytes) + "}";
  out += ",\"diagnostics\":{\"schema\":\"obr-diagnostics\",\"version\":";
  out += std::to_string(support::kDiagnosticSchemaVersion);
  out += ",\"recordSchema\":\"obr-diagnostic\",\"formats\":[\"human\",\"json\"]";
  out += ",\"fields\":[\"schema\",\"version\",\"code\",\"severity\",\"stage\",\"message\",\"file\",\"line\",\"column\",\"endLine\",\"endColumn\",\"notes\",\"help\",\"doc\"]";
  out += ",\"codes\":[";
  bool firstCode = true;
  for (const support::ErrorDoc& doc : support::errorCatalog()) {
    if (!firstCode) out += ",";
    firstCode = false;
    out += jsonString(doc.code);
  }
  out += "]}";
  out += ",\"progress\":{\"schema\":\"obr-progress\",\"version\":";
  out += std::to_string(support::kProgressSchemaVersion);
  out += ",\"modes\":[\"auto\",\"always\",\"never\",\"plain\",\"json\"]}";
  out += ",\"logging\":{\"schema\":\"obr-log\",\"version\":1,\"levels\":[\"error\",\"warn\",\"info\",\"debug\",\"trace\"]}";
  out += ",\"timings\":{\"schema\":\"obr-timings\",\"version\":1,\"flag\":\"--timings\"}";
  out += ",\"lint\":{\"schema\":\"obr-lint-rules\",\"version\":1,\"rules\":[";
  bool firstRule = true;
  for (const support::LintRuleInfo& rule : support::lintRuleCatalog()) {
    if (!firstRule) out += ",";
    firstRule = false;
    out += "{\"code\":" + jsonString(rule.code) + ",\"name\":" + jsonString(rule.name) +
           ",\"severity\":" + jsonString(rule.severity) + "}";
  }
  out += "],\"denyWarningsFlag\":\"--deny-warnings\"}";
  out += ",\"queries\":{\"help\":\"--help\",\"version\":\"--version\",\"options\":\"--print-options\",\"capabilities\":\"--capabilities\",\"explain\":\"--explain CODE\",\"listRules\":\"--list-rules\"}";
  out += ",\"docs\":[\"Compiler/ObrCompiler/docs/CLI.md\",\"Compiler/ObrCompiler/docs/Diagnostics.md\",\"Compiler/ObrCompiler/docs/Lint.md\"]";
  out += "}";
  return out;
}

}  // namespace obr::cli
