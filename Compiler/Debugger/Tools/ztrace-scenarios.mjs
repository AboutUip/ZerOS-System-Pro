/**
 * 按测试面跑 ztrace 场景语料。
 *
 * 用法：
 *   node Compiler/Debugger/Tools/ztrace-scenarios.mjs --out ztrace-out/ztrace-scenarios
 *
 * 每个场景独立启动一次 ztrace，收集 capture.json，再验证退出码、文件副作用和页面求值。
 * 只负责清单、进程超时和汇总；抓取仍由 ztrace.mjs 完成。
 */
import { commandCompleted, currentCapture } from "./ztrace-completion.mjs";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "../../..");
const SCHEMA_PATH = path.join(SCRIPT_DIR, "ztrace-scenarios.json");
const ZTRACE_PATH = path.join(SCRIPT_DIR, "ztrace.mjs");
const CORPUS_SCHEMA = "zeros.ztrace.scenarios/1";

class CliError extends Error {}

function usage() {
  return [
    "ZerOS 测试面场景语料",
    "",
    "用法：",
    "  node Compiler/Debugger/Tools/ztrace-scenarios.mjs [选项]",
    "",
    "选项：",
    "  --out <dir>      输出根目录，默认 ./ztrace-scenarios",
    "  --only <name>    只跑一个场景",
    "  --timeout <ms>   每条命令的硬超时，默认 60000",
    "  --key-delay <ms> 每个字符的按键间隔，默认 300",
    "  --help           显示本说明",
  ].join("\n");
}

function parseArgs(argv) {
  const options = {
    out: path.resolve(process.cwd(), "ztrace-scenarios"),
    only: "",
    timeoutMs: 60000,
    keyDelay: 300,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index] ?? "";
    const equal = raw.indexOf("=");
    const flag = equal >= 0 ? raw.slice(0, equal) : raw;
    const value = equal >= 0 ? raw.slice(equal + 1) : argv[index + 1];
    if (flag === "--help") {
      options.help = true;
      continue;
    }
    if (flag !== "--out" && flag !== "--only" && flag !== "--timeout" && flag !== "--key-delay") {
      throw new CliError(`未知参数 ${JSON.stringify(raw)}`);
    }
    if (value === undefined || value.length < 1) {
      throw new CliError(`${flag} 缺少值`);
    }
    if (equal < 0) index += 1;
    if (flag === "--out") {
      options.out = path.resolve(process.cwd(), value);
    } else if (flag === "--only") {
      options.only = value;
    } else if (flag === "--timeout") {
      options.timeoutMs = Number(value);
    } else {
      options.keyDelay = Number(value);
    }
  }
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) {
    throw new CliError("--timeout 需要正整数");
  }
  if (!Number.isSafeInteger(options.keyDelay) || options.keyDelay < 0) {
    throw new CliError("--key-delay 需要非负整数");
  }
  return options;
}

function readCorpus() {
  let corpus;
  try {
    corpus = JSON.parse(fs.readFileSync(SCHEMA_PATH, "utf8"));
  } catch (error) {
    throw new CliError(`读取场景失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (corpus?.schema !== CORPUS_SCHEMA || !Array.isArray(corpus.scenarios)) {
    throw new CliError(`场景 schema 不是 ${CORPUS_SCHEMA}`);
  }
  for (const [index, item] of corpus.scenarios.entries()) {
    if (typeof item?.name !== "string" || !Array.isArray(item.commands) || item.commands.length < 1) {
      throw new CliError(`scenarios[${String(index)}] 缺少 name/commands`);
    }
    if (item.exit !== undefined && (!Array.isArray(item.exit) || item.exit.length !== item.commands.length)) {
      throw new CliError(`${item.name}.exit 必须与 commands 等长`);
    }
  }
  return corpus;
}

function runScenario(options, scenario) {
  const out = path.join(options.out, scenario.name);
  const args = [
    ZTRACE_PATH,
    "--out", out,
    "--timeout", String(options.timeoutMs),
    "--key-delay", String(options.keyDelay),
    "--key-mode", "browser",
    "--keep-going",
  ];
  if (scenario.pointerAutoplay === true) args.push("--pointer-autoplay");
  if (scenario.pointerPulse === true) args.push("--pointer-pulse");
  if (scenario.maxMs !== undefined) args.push("--max-ms", String(scenario.maxMs));
  for (const file of scenario.checkFile ?? []) args.push("--check-file", file);
  for (const expression of scenario.eval ?? []) args.push("--eval", expression);
  for (const command of scenario.commands) args.push("--command", command);
  const run = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    windowsHide: true,
    encoding: "utf8",
    timeout: options.timeoutMs * (scenario.commands.length + 4),
  });
  const capturePath = path.join(out, "capture.json");
  let capture = null;
  try {
    capture = JSON.parse(fs.readFileSync(capturePath, "utf8"));
  } catch {
    capture = null;
  }
  return { out, args, run, capture };
}

function checkScenario(scenario, capture) {
  const failures = [];
  if (capture === null) {
    return ["capture.json 缺失"];
  }
  const records = Array.isArray(capture.commands) ? capture.commands : [];
  if (!currentCapture(capture)) failures.push("Expected current ZBIN/ZCP3/ZKABI2 debug capture");
  if (records.length !== scenario.commands.length) {
    failures.push(`命令数 ${String(records.length)} != ${String(scenario.commands.length)}`);
  }
  for (const [index, record] of records.entries()) {
    if (record?.error !== undefined) {
      failures.push(`命令 ${String(index + 1)} 失败：${String(record.error)}`);
    }
    const expected = scenario.exit?.[index];
    if (record?.command !== scenario.commands[index]) failures.push(`command ${index + 1}: identity mismatch`);
    if (!commandCompleted(record)) failures.push(`command ${index + 1}: missing terminal completion witness`);
    if (typeof expected === "number" && record?.exitCode !== expected) {
      failures.push(`命令 ${String(index + 1)} 退出码 ${String(record?.exitCode)} != ${String(expected)}`);
    }
  }
  for (const check of capture.checks ?? []) {
    if (check.exists !== true) {
      failures.push(`文件缺失：${String(check.path)}`);
    } else if (scenario.requireNonEmpty === true && check.size < 1) {
      failures.push(`文件为空：${String(check.path)}`);
    }
  }
  for (const probe of capture.evals ?? []) {
    if (typeof probe.error === "string") {
      failures.push(`求值失败：${probe.expression} :: ${probe.error}`);
    }
  }
  const values = (capture.evals ?? []).map((probe) => probe.value);
  for (const expected of scenario.expectEval ?? []) {
    if (!values.includes(expected)) {
      failures.push(`求值结果不含 ${JSON.stringify(expected)}：${JSON.stringify(values)}`);
    }
  }
  if (scenario.evalCheck === "canvas") {
    const canvas = values.find((value) => Array.isArray(value) && value.length >= 2);
    if (!Array.isArray(canvas) || !(canvas[0] > 0) || !(canvas[1] > 0)) {
      failures.push(`画布尺寸无效：${JSON.stringify(values)}`);
    }
  }
  return failures;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`ztrace-scenarios: ${errorMessage(error)}\n\n${usage()}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  let corpus;
  try {
    corpus = readCorpus();
  } catch (error) {
    process.stderr.write(`ztrace-scenarios: ${errorMessage(error)}\n`);
    return 2;
  }
  let selected = corpus.scenarios;
  if (options.only.length > 0) {
    selected = selected.filter((item) => item.name === options.only);
    if (selected.length < 1) {
      process.stderr.write(`ztrace-scenarios: 未知场景 ${options.only}\n`);
      return 2;
    }
  }
  fs.mkdirSync(options.out, { recursive: true });
  const summary = [];
  let failed = 0;
  for (const scenario of selected) {
    process.stdout.write(`== ${scenario.name}\n`);
    const { run, capture } = runScenario(options, scenario);
    if (run.error !== undefined) {
      summary.push({ name: scenario.name, passed: false, failures: [String(run.error)] });
      failed += 1;
      continue;
    }
    const failures = checkScenario(scenario, capture);
    if (run.status !== 0) failures.push(`capture process exit=${run.status}`);
    const passed = failures.length === 0;
    const optional = scenario.optional === true;
    if (!passed && !optional) failed += 1;
    summary.push({ name: scenario.name, passed, optional, knownIssue: scenario.knownIssue ?? "", failures, exitCode: run.status });
    process.stdout.write(`${passed ? "PASS" : (optional ? "KNOWN" : "FAIL")} ${scenario.name}\n`);
    for (const failure of failures) process.stdout.write(`  - ${failure}\n`);
  }
  fs.writeFileSync(path.join(options.out, "scenario-summary.json"), `${JSON.stringify({
    schema: "zeros.ztrace.scenario-result/1",
    passed: summary.filter((item) => item.passed).length,
    failed,
    optionalKnown: summary.filter((item) => item.optional === true && !item.passed).length,
    scenarios: summary,
  }, null, 2)}\n`);
  const required = summary.filter((item) => item.optional !== true).length;
  const requiredPassed = summary.filter((item) => item.optional !== true && item.passed).length;
  const known = summary.filter((item) => item.optional === true && !item.passed).length;
  process.stdout.write(`\n${String(requiredPassed)}/${String(required)} required scenarios passed; ${String(known)} known issue(s)\n`);
  return failed === 0 ? 0 : 1;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

process.exitCode = main();
