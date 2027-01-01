#include "support/Path.hpp"
#include "Diagnostic.hpp"
#include "module/Resolve.hpp"
#include "Parser.hpp"
#include "Sema.hpp"
#include "zcp3/Zcp3Backend.hpp"
#include "protocol/ProtocolConstants.generated.hpp"
#include "Utf8.hpp"
#include "lint/Linter.hpp"
#include "support/Cli.hpp"
#include "support/Lowering.hpp"
#include "support/Support.hpp"

#include <cctype>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <iterator>
#include <optional>
#include <sstream>
#include <string>
#include <vector>

static_assert(obr::protocol::kProtocolCount == std::size(obr::protocol::kProtocolIds));
static_assert(obr::protocol::kFormatCount == std::size(obr::protocol::kFormats));
static_assert(obr::protocol::kWireSqBytes == 96);
static_assert(obr::protocol::kImageHeaderBytes == 64);

namespace {

std::string readFile(const std::string& path) {
  std::ifstream input(obr::host::nativePath(path), std::ios::binary);
  if (!input) obr::fail("打不开 " + path);
  std::ostringstream buffer;
  buffer << input.rdbuf();
  return buffer.str();
}

std::string directoryOf(const std::string& path) {
  const std::size_t slash = path.find_last_of("/\\");
  if (slash == std::string::npos) return ".";
  return path.substr(0, slash);
}

std::string fileName(const std::string& path) {
  const std::size_t slash = path.find_last_of("/\\");
  return slash == std::string::npos ? path : path.substr(slash + 1);
}

std::vector<std::string> builtinLibraries(const char* argv0) {
  std::vector<std::string> directories;
  std::error_code error;
  const std::filesystem::path executable = std::filesystem::absolute(obr::host::nativePath(argv0), error);
  if (error) return directories;
  const std::filesystem::path parent = executable.parent_path();
  directories.push_back(obr::host::utf8Path(parent / "lib"));
  directories.push_back(obr::host::utf8Path(parent.parent_path() / "lib"));
  return directories;
}

obr::SourceFile loadSource(const std::string& input, int languageVersion, bool separate) {
  if (fileName(input).size() < 5 || input.substr(input.size() - 4) != ".obr") {
    obr::fail("只接受 .obr 源文件 " + input);
  }
  const std::string sourceText = readFile(input);
  obr::SourceFile source;
  try {
    source = obr::parseSource(sourceText, false);
  } catch (const obr::Error& error) {
    obr::fail(input + ": " + error.what());
  }
  source.path = input;
  source.text = sourceText;
  source.separate = separate;
  if (!source.versionSet) {
    source.version = languageVersion;
  } else if (source.version > languageVersion) {
    obr::fail(input + " 的 #VERSION " + std::to_string(source.version) + " 高于 -version " + std::to_string(languageVersion));
  }
  return source;
}

std::string defaultModuleName(const std::string& output) {
  std::string name = output;
  const std::size_t slash = name.find_last_of("/\\");
  if (slash != std::string::npos) name = name.substr(slash + 1);
  const std::size_t dot = name.find_last_of('.');
  if (dot != std::string::npos && dot > 0) name.resize(dot);
  std::string clean;
  for (const char ch : name) {
    const unsigned char byte = static_cast<unsigned char>(ch);
    if ((byte >= '0' && byte <= '9') || (byte >= 'A' && byte <= 'Z') ||
        (byte >= 'a' && byte <= 'z') || byte == '_' || byte == '.') {
      clean.push_back(ch);
    } else {
      clean.push_back('_');
    }
  }
  while (!clean.empty() && (clean.front() == '.' || (clean.front() >= '0' && clean.front() <= '9'))) {
    clean.insert(clean.begin(), '_');
  }
  if (clean.empty()) clean = "module";
  return clean;
}

obr::support::SessionConfig sessionConfigFor(const obr::cli::Options& options) {
  obr::support::SessionConfig config;
  config.diagnosticFormat = options.diagnosticFormat;
  config.color = options.color;
  config.progress = options.progress;
  config.logLevel = options.logLevel;
  config.quiet = options.quiet;
  config.verbose = options.verbose;
  config.timings = options.timings;
  if (options.lint) config.mode = "lint";
  else if (options.driver) config.mode = "driver";
  else if (options.shared) config.mode = "shared";
  else if (options.compileOnly) config.mode = "object";
  else config.mode = "compile";
  return config;
}

void reportSelfCheckFailure(obr::support::Session& session, const std::string& message) {
  obr::support::DiagnosticRecord record;
  record.code = std::string(obr::support::codes::kInternal);
  record.severity = obr::support::Severity::Error;
  record.stage = obr::support::Stage::Validate;
  record.message = message;
  record.rawHuman = true;
  session.add(std::move(record));
}

std::string normalizeCode(std::string text) {
  std::size_t begin = 0;
  while (begin < text.size() && std::isspace(static_cast<unsigned char>(text[begin]))) begin += 1;
  std::size_t end = text.size();
  while (end > begin && std::isspace(static_cast<unsigned char>(text[end - 1]))) end -= 1;
  text = text.substr(begin, end - begin);
  for (char& ch : text) ch = static_cast<char>(std::toupper(static_cast<unsigned char>(ch)));
  return text;
}

}  // namespace

int toolMain(int argc, char** argv) {
  obr::support::OutputRouter router;
  obr::support::Session session(router);

  const obr::cli::ParseResult parsed = obr::cli::parse(argc, argv);
  const obr::cli::Options& options = parsed.options;
  const obr::support::SessionConfig config = sessionConfigFor(options);
  if (!options.logFile.empty()) router.setLogFile(options.logFile);
  session.configure(config);

  if (!parsed.issues.empty()) {
    for (const obr::cli::ParseIssue& issue : parsed.issues) {
      obr::support::DiagnosticRecord record;
      record.code = issue.code;
      record.severity = obr::support::Severity::Error;
      record.stage = obr::support::Stage::Cli;
      record.message = issue.message;
      record.rawHuman = issue.rawHuman;
      record.suppressHuman = issue.suppressHuman;
      if (!issue.help.empty()) record.help = issue.help;
      session.add(std::move(record));
    }
    const int exitCode = parsed.issueExitCode();
    session.finalize(exitCode);
    return session.finish(exitCode);
  }

  /* Query actions write data to stdout and exit without a diagnostics document. */
  if (options.help) {
    router.writeStdout(obr::cli::helpText());
    return session.finishQuery(0);
  }
  if (options.versionQuery) {
    router.writeStdout(obr::cli::versionText());
    return session.finishQuery(0);
  }
  if (options.printOptions) {
    router.writeStdout(obr::cli::optionsCatalogJson() + "\n");
    return session.finishQuery(0);
  }
  if (options.capabilities) {
    router.writeStdout(obr::cli::capabilitiesJson() + "\n");
    return session.finishQuery(0);
  }
  if (options.listRules) {
    if (options.diagnosticFormat == obr::support::DiagnosticFormat::Json) {
      router.writeStdout(obr::support::formatLintRulesJson() + "\n");
    } else {
      for (const obr::support::LintRuleInfo& rule : obr::support::lintRuleCatalog()) {
        router.writeStdout(obr::support::formatLintRuleLine(rule));
      }
    }
    return session.finishQuery(0);
  }
  if (options.explain) {
    const std::string code = normalizeCode(options.explainCode);
    const obr::support::ErrorDoc* doc = obr::support::findErrorDoc(code);
    if (doc == nullptr) {
      session.addError(std::string(obr::support::codes::kCliUnknownCode),
                       obr::support::Stage::Cli, "未知诊断码 '" + options.explainCode + "'", std::nullopt,
                       std::nullopt, "使用 --list-rules 或查阅 docs/Diagnostics.md 的码表");
      session.finalize(2);
      return session.finish(2);
    }
    if (options.diagnosticFormat == obr::support::DiagnosticFormat::Json) {
      router.writeStdout(obr::support::formatErrorDocJson(*doc) + "\n");
    } else {
      router.writeStdout(obr::support::formatErrorDocHuman(*doc));
    }
    return session.finishQuery(0);
  }

  if (!obr::utf8LiteralSelfCheck()) {
    reportSelfCheckFailure(session, "UTF-8 字面量自检没有通过");
    session.finalize(1);
    return session.finish(1);
  }

  try {
    const std::vector<std::string>& inputs = options.inputs;
    std::string output = options.output;
    const std::vector<std::string>& includes = options.includes;
    const std::vector<std::string>& publicHeaders = options.publicHeaders;
    const int languageVersion = options.languageVersion;
    const bool shared = options.shared;
    const bool driver = options.driver;
    const bool blockLower = options.blockLower;
    obr::setBlockLowerEnabled(blockLower);
    const bool debug = options.debug;
    const bool compileOnly = options.compileOnly;
    const bool lint = options.lint;
    if (inputs.empty() || (output.empty() && !compileOnly && !lint)) {
      if (obr::support::DiagnosticFormat::Human == options.diagnosticFormat) {
        session.writeStderrLine(obr::cli::helpText());
      }
      obr::support::DiagnosticRecord record;
      record.code = std::string(obr::support::codes::kCliUsage);
      record.severity = obr::support::Severity::Error;
      record.stage = obr::support::Stage::Cli;
      record.message = inputs.empty() ? "缺少输入 .obr 文件" : "缺少输出路径 -o/--output";
      record.help = "使用 --help 查看用法，或 --print-options 获取完整选项表";
      record.suppressHuman = true;
      session.add(std::move(record));
      session.finalize(2);
      return session.finish(2);
    }
    if (options.freestanding && (shared || driver))
      obr::fail("--freestanding requires ZBIN executable or object");
    if (driver && (compileOnly || shared)) obr::fail("-zbin -driver cannot be combined with -c or -shared");
    if (compileOnly && shared) obr::fail("-zbin -c 只生成 kind=4 对象，不能同时写 -shared");
    if (lint) {
      session.log(obr::support::LogLevel::Info,
                  std::string("lint backend=zcp3") +
                      " inputs=" + std::to_string(inputs.size()));
      std::vector<obr::SourceFile> lintSources;
      std::vector<obr::HeaderFile> lintHeaders;
      {
        obr::support::StageScope parseStage(session, obr::support::Stage::Parse);
        for (const std::string& input : inputs) {
          lintSources.push_back(loadSource(input, languageVersion, false));
          session.log(obr::support::LogLevel::Debug, "parsed " + input);
        }
        parseStage.ok();
      }
      obr::Unit unit;
      {
        obr::support::StageScope resolveStage(session, obr::support::Stage::Resolve);
        obr::expandManifestSources(lintSources, lintHeaders, includes, argv[0], [&](const std::string& path) {
          return loadSource(path, languageVersion, false);
        });
        obr::assignModuleNames(lintSources, lintHeaders);
        unit = obr::combine(std::move(lintSources), lintHeaders);
        unit.compileOnly = false;
        unit.shared = false;
        session.log(obr::support::LogLevel::Info,
                    "resolved " + std::to_string(lintHeaders.size()) + " header(s), " +
                        std::to_string(unit.functions.size()) + " function(s)");
        resolveStage.ok();
      }
      obr::support::LintResult lintResult;
      {
        obr::support::StageScope lintStage(session, obr::support::Stage::Lint);
        lintResult = obr::lint::run(unit);
        for (const obr::support::DiagnosticRecord& record : lintResult.diagnostics) {
          session.add(record);
        }
        session.log(obr::support::LogLevel::Debug,
                    "lint produced " + std::to_string(lintResult.warnings) + " warning(s) and " +
                        std::to_string(lintResult.errors) + " error(s)");
        lintStage.ok();
      }
      {
        obr::support::StageScope semaStage(session, obr::support::Stage::Sema);
        obr::check(unit);
        session.log(obr::support::LogLevel::Debug, "semantic analysis passed");
        semaStage.ok();
      }
      int exitCode = 0;
      if (session.hasErrors() || lintResult.errors > 0) exitCode = 1;
      else if (options.denyWarnings && (session.hasWarnings() || lintResult.warnings > 0)) exitCode = 1;
      session.finalize(exitCode);
      return session.finish(exitCode);
    }

    session.log(obr::support::LogLevel::Info,
                std::string("compile backend=zcp3 mode=") + config.mode +
                    " inputs=" + std::to_string(inputs.size()));
    std::vector<obr::SourceFile> sources;
    std::vector<obr::HeaderFile> headers;
    {
      obr::support::StageScope parseStage(session, obr::support::Stage::Parse);
      for (const std::string& input : inputs) {
        sources.push_back(loadSource(input, languageVersion, compileOnly));
        session.log(obr::support::LogLevel::Debug, "parsed " + input);
      }
      /* 分离编译时，`mm.obr` 的公开面通常就在同目录 `mm.mr`；源文件不一定自己
         `import mm`。自动把同名头加入 import 集合，否则对象不知道哪些定义要导出。 */
      if (compileOnly) {
        for (obr::SourceFile& source : sources) {
          std::string base = fileName(source.path);
          if (base.size() >= 4 && base.compare(base.size() - 4, 4, ".obr") == 0) base.resize(base.size() - 4);
          if (base.empty()) continue;
          bool already = false;
          for (const std::string& imported : source.imports) {
            if (imported == base) already = true;
          }
          if (already) continue;
          std::vector<std::string> directories;
          directories.push_back(directoryOf(source.path));
          for (const std::string& include : includes) directories.push_back(include);
          for (const std::string& builtin : builtinLibraries(argv[0])) directories.push_back(builtin);
          const std::string bare = directoryOf(source.path) + "/" + base + ".mr";
          bool covered = false;
          for (const std::string& imported : source.imports) {
            if (imported.find('.') == std::string::npos) continue;
            try {
              const std::string header = obr::resolveModuleHeader(imported, directories);
              std::error_code error;
              if (std::filesystem::equivalent(obr::host::nativePath(header), obr::host::nativePath(bare), error) && !error) covered = true;
            } catch (const std::filesystem::filesystem_error&) {
              /* 可选的同名头探测失败；显式导入仍由模块解析器检查。 */
            } catch (const obr::Error&) {
              /* 多版本候选交给 loadHeaderFiles 按约束求解；这里只是自动补头启发式。 */
            }
          }
          if (covered) continue;
          bool found = false;
          const std::string wantedHeader = base + ".mr";
          for (const std::string& directory : directories) {
            /* 同名头要求文件名精确匹配。 */
            try {
              std::error_code listError;
              for (const std::filesystem::directory_entry& entry : std::filesystem::directory_iterator(obr::host::nativePath(directory), listError)) {
                if (listError) break;
                if (entry.path().filename() == obr::host::nativePath(wantedHeader)) {
                  found = true;
                  break;
                }
              }
            } catch (const std::filesystem::filesystem_error&) {
              /* 继续检查其他候选目录。 */
            }
            if (found) break;
          }
          if (found) {
            source.imports.push_back(base);
            source.importConstraints.push_back(std::string());
          }
        }
        for (const std::string& name : publicHeaders) {
          bool already = false;
          for (const std::string& imported : sources[0].imports) {
            if (imported == name) already = true;
          }
          if (!already) {
            sources[0].imports.push_back(name);
            sources[0].importConstraints.push_back(std::string());
          }
        }
      }
      parseStage.ok();
    }

    obr::Unit unit;
    {
      obr::support::StageScope resolveStage(session, obr::support::Stage::Resolve);
      if (compileOnly) {
        /* -c 仍是一个主 .obr。清单里的实现留给不带 -c 的完整链接。 */
        headers = obr::loadHeaderFiles(obr::moduleSearchDirectories(inputs, includes, argv[0]), sources);
      } else {
        obr::expandManifestSources(sources, headers, includes, argv[0], [&](const std::string& path) {
          return loadSource(path, languageVersion, false);
        });
      }
      obr::assignModuleNames(sources, headers);
      if (compileOnly) {
        if (inputs.size() != 1) obr::fail("-c 一次只接受一个主 .obr");
        if (output.empty()) {
          output = inputs[0].size() >= 4 ? inputs[0].substr(0, inputs[0].size() - 4) + ".zlo" : inputs[0] + ".zlo";
        }
      }
      unit = obr::combine(std::move(sources), headers);
      unit.shared = shared;
      unit.compileOnly = compileOnly;
      session.log(obr::support::LogLevel::Info,
                  "resolved " + std::to_string(headers.size()) + " header(s), " +
                      std::to_string(unit.functions.size()) + " function(s)");
      resolveStage.ok();
    }

    {
      obr::support::StageScope semaStage(session, obr::support::Stage::Sema);
      obr::check(unit);
      session.log(obr::support::LogLevel::Debug, "semantic analysis passed");
      semaStage.ok();
    }

    const obr::ZbinKind kind = compileOnly ? obr::ZbinKind::Object
        : (shared ? obr::ZbinKind::Shared : (driver ? obr::ZbinKind::Driver : obr::ZbinKind::Executable));
    const uint64_t stackBytes = (kind == obr::ZbinKind::Executable || kind == obr::ZbinKind::Driver) ? 65536u : 0u;
    obr::Zcp3UnitResult result;
    {
      obr::support::StageScope lowerStage(session, obr::support::Stage::Lower);
      result = obr::compileZcp3Unit(unit, kind, stackBytes, options.freestanding, options.heapBytes,
                                    options.zcp3Opt);
      session.log(obr::support::LogLevel::Debug,
                  "lowered ZCP3 code: " + std::to_string(result.bytes.size()) + " byte(s)");
      lowerStage.ok();
    }
    {
      obr::support::StageScope emitStage(session, obr::support::Stage::Emit);
      obr::writeZcp3UnitArtifacts(result, output, debug);
      if (shared) {
        const std::string moduleName = options.moduleName.empty() ? defaultModuleName(output) : options.moduleName;
        obr::writeModuleMetadataSidecar(output, moduleName, options.moduleVersion, options.moduleAbi);
      }
      session.log(obr::support::LogLevel::Info, "wrote " + output);
      emitStage.ok();
    }
    {
      obr::support::StageScope validateStage(session, obr::support::Stage::Validate);
      const obr::ZbinImage image = obr::parseZbinBytes(result.bytes, output);
      if (image.header.kind != static_cast<uint16_t>(kind)) {
        obr::fail("ZCP3 backend: emitted image kind mismatch");
      }
      session.log(obr::support::LogLevel::Info, "validated " + output);
      validateStage.ok();
    }
    session.finalize(0);
    return session.finish(0);
  } catch (const obr::Error& error) {
    session.reportThrownError(error);
    session.finalize(1);
    return session.finish(1);
  } catch (const std::exception& error) {
    session.reportException(error);
    session.finalize(1);
    return session.finish(1);
  }
}
