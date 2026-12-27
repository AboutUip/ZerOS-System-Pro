/**
 * 核对协议页眉、目录索引、本机路径，以及 obrc 的输出位置。
 * 只使用 Node 自带模块。Cursor 技能链接是独立的可选工具（skills-sync.mjs），不在这里检查。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const toolchainDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(toolchainDir, "..");
const failures = [];

const protocolRegistry = JSON.parse(readFileSync(path.join(repoRoot, "Documents/Protocol/protocols.json"), "utf8"));
const protocolById = new Map(protocolRegistry.protocols.map((protocol) => [protocol.id, protocol]));

function fail(message) {
  failures.push(message);
}

function readText(rel) {
  return readFileSync(path.join(repoRoot, rel), "utf8");
}

function relPosix(full) {
  return path.relative(repoRoot, full).split(path.sep).join("/");
}

function mentions(text, id) {
  return new RegExp(`(?:^|[^A-Z0-9])${id}(?:[^A-Z0-9]|$)`).test(text);
}

/** 服务表第一格里出现过的编号。正文里的数字不算。 */
function documentedServices(text) {
  const found = new Set();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) {
      continue;
    }
    const cell = trimmed.split("|")[1] ?? "";
    for (const match of cell.matchAll(/\d+/g)) {
      found.add(Number(match[0]));
    }
  }
  return found;
}

/** 分发单元里实际派发的服务号。范围写成 service >= a && service <= b。 */
function implementedServices(text) {
  const found = new Set();
  for (const match of text.matchAll(/service == (\d+)L/g)) {
    found.add(Number(match[1]));
  }
  for (const match of text.matchAll(/service >= (\d+)L && service <= (\d+)L/g)) {
    const low = Number(match[1]);
    const high = Number(match[2]);
    for (let number = low; number <= high; number += 1) {
      found.add(number);
    }
  }
  return found;
}

function checkKernelServices() {
  const docs = readText("ZerOS-PRO/Kernel/Docs/README.md");
  const start = ["Init/start.obr", "Sys/dispatch.obr", "Exec/guestsvc.obr", "Fs/conline.obr", "Drv/nicguest.obr"]
    .map(file => readText(`ZerOS-PRO/Kernel/${file}`)).join("\n");
  const documented = documentedServices(docs);
  const services = implementedServices(start);
  for (const match of start.matchAll(/const long ConlineNo = (\d+)L/g)) services.add(Number(match[1]));
  if (!services.has(16) || !services.has(7) || !services.has(8)) fail("内核用户门或标准流分发缺失");
  const missing = [...services].filter((number) => !documented.has(number)).sort((left, right) => left - right);
  if (missing.length > 0) {
    fail(`内核服务表缺 ${missing.join(", ")}`);
  }
  const undocumented = [...documented].filter((number) => !services.has(number)).sort((left, right) => left - right);
  if (undocumented.length > 0) {
    fail(`内核服务表多出未实现服务号 ${undocumented.join(", ")}`);
  }
}

function protocolBodies() {
  const root = path.join(repoRoot, "Documents/Protocol");
  const out = [];
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const full = path.join(current, name);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else if (/^Z[A-Z0-9]+\.md$/.test(name)) {
        out.push(full);
      }
    }
  };
  walk(root);
  out.sort();
  return out;
}

function checkProtocols() {
  const rootReadme = readText("README.md");
  const protocolReadmePath = "Documents/Protocol/README.md";
  const hardwareReadmePath = "Documents/Protocol/PhysicalHardware/README.md";
  if (!existsSync(path.join(repoRoot, protocolReadmePath))) {
    fail(`缺少 ${protocolReadmePath}`);
  }
  if (!existsSync(path.join(repoRoot, hardwareReadmePath))) {
    fail(`缺少 ${hardwareReadmePath}`);
  }
  const protocolReadme = existsSync(path.join(repoRoot, protocolReadmePath)) ? readText(protocolReadmePath) : "";
  const hardwareReadme = existsSync(path.join(repoRoot, hardwareReadmePath)) ? readText(hardwareReadmePath) : "";
  if (!protocolReadme.includes("Kernel/README.md")) {
    fail("Documents/Protocol/README.md 没有链到内核文本索引");
  }
  const bodies = protocolBodies();
  if (bodies.length === 0) {
    fail("Documents/Protocol 下没有协议正文");
  }
  for (const full of bodies) {
    const rel = relPosix(full);
    const id = path.basename(full, ".md");
    const lines = readFileSync(full, "utf8").split(/\r?\n/).slice(0, 24).map((line) => line.trimEnd());
    const protocol = protocolById.get(id);
    const statusHeader = {
      normative: "> 规范状态：**规范性（Normative）**",
      legacy: "> 规范状态：**旧版（Legacy）**",
      deprecated: "> 规范状态：**已弃用（Deprecated）**",
      withdrawn: "> 规范状态：**已撤销（Withdrawn）**",
      reserved: "> 规范状态：**保留（Reserved）**",
    }[protocol?.status ?? "normative"];
    const required = [
      `> 文档路径：\`${rel}\``,
      ...(statusHeader === undefined ? [] : [statusHeader]),
    ];
    if (protocol !== undefined) {
      required.push(
        `> 协议全名：${protocol.fullName}`,
        `> 协议短名：\`${protocol.shortName}\``,
        `> 协议标识：\`${id}\``,
      );
    } else {
      required.push(`> 协议标识：\`${id}\``);
    }
    for (const line of required) {
      if (!lines.includes(line)) {
        fail(`${rel} 页眉缺少：${line}`);
      }
    }
    if (!mentions(rootReadme, id)) {
      fail(`根 README 没有列出 ${id}`);
    }
    if (!mentions(protocolReadme, id)) {
      fail(`Documents/Protocol/README.md 没有列出 ${id}`);
    }
    if (rel.startsWith("Documents/Protocol/PhysicalHardware/") && !mentions(hardwareReadme, id)) {
      fail(`Documents/Protocol/PhysicalHardware/README.md 没有列出 ${id}`);
    }
  }
}

function checkCompilerOutput() {
  const cmake = readText("Compiler/ObrCompiler/CMakeLists.txt");
  const vite = readText("Toolchain/vite.config.ts");
  if (!vite.includes('path.resolve(repoRoot, "Compiler/ObrCompiler", fileName)')) {
    fail("vite.config.ts 不再从 Compiler/ObrCompiler 读取 obrc");
  }
  const configs = ["", "_DEBUG", "_RELEASE", "_RELWITHDEBINFO", "_MINSIZEREL"];
  if (!cmake.includes('set(OBRC_OUTPUT_DIR "${CMAKE_CURRENT_SOURCE_DIR}" CACHE PATH')) {
    fail("OBRC_OUTPUT_DIR 的默认值必须仍然是编译器源码目录");
  }
  for (const config of configs) {
    const line = `RUNTIME_OUTPUT_DIRECTORY${config} "\${OBRC_OUTPUT_DIR}"`;
    if (!cmake.includes(line)) {
      fail(`CMakeLists.txt 缺少 ${line}`);
    }
  }
}

function checkExamples() {
  const dir = path.join(repoRoot, "Compiler/ObrCompiler/examples");
  if (existsSync(path.join(dir, "ui-meter-bad.obr"))) {
    fail("ui-meter-bad.obr 仍在。运行时失败的例子不能使用 bad- 前缀");
  }
  const runtime = path.join(dir, "ui-meter-runtime.obr");
  if (!existsSync(runtime)) {
    fail("缺少 examples/ui-meter-runtime.obr");
  } else {
    const text = readFileSync(runtime, "utf8");
    if (!text.includes("运行时")) {
      fail("ui-meter-runtime.obr 没有写明这是运行时失败");
    }
    if (text.includes("编译应当失败")) {
      fail("ui-meter-runtime.obr 被写成了编译期失败");
    }
  }
  for (const name of readdirSync(dir)) {
    if (!name.startsWith("bad-") || !name.endsWith(".obr")) {
      continue;
    }
    const text = readFileSync(path.join(dir, name), "utf8");
    if (!text.includes("编译应当失败")) {
      fail(`${name} 使用了 bad- 前缀，但没有写明编译应当失败`);
    }
  }
}

function checkDrivePaths() {
  const roots = ["ZerOS-PRO", "Compiler", "Toolchain", "Documents", "Driver", ".github"];
  const extensions = new Set([".ts", ".tsx", ".mjs", ".js", ".cjs", ".cpp", ".hpp", ".h", ".obr", ".mr", ".md", ".yml", ".yaml"]);
  const driveRe = /(?:^|[^A-Za-z])([A-Za-z]:[\\/][^\s"'`)\]}]*)/g;
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const full = path.join(current, name);
      const rel = relPosix(full);
      if (statSync(full).isDirectory()) {
        if (name === "node_modules" || name === "Dist" || name === "build" || name === ".git") {
          continue;
        }
        if (name === "CMakeFiles" && existsSync(path.join(current, "CMakeCache.txt"))) {
          continue; // CMake 自己探测出的本机工具路径，不是源码。
        }
        if (rel === "ZerOS-PRO/Hardware/Nas/Root" || rel.startsWith("ZerOS-PRO/Hardware/Nas/Root/")) {
          continue;
        }
        walk(full);
        continue;
      }
      if (name === "package-lock.json") {
        continue;
      }
      const ext = path.extname(name);
      if (!extensions.has(ext) && name !== "CMakeLists.txt") {
        continue;
      }
      const text = readFileSync(full, "utf8");
      driveRe.lastIndex = 0;
      let match = driveRe.exec(text);
      while (match !== null) {
        const found = match[1] ?? "";
        // NAS 自检把 C:/windows 当作必须拒绝的客路径，不是本机文件。其它盘符路径都算写死。
        const negativeManifest = ext === ".md" && found.endsWith(".zdll")
          && /拒绝例：\s*```text\s+[^`]*\nzdll$/u.test(text.slice(0, match.index));
        if (found !== "C:/windows" && !negativeManifest) {
          fail(`${rel} 写死了本机路径 ${found}`);
        }
        match = driveRe.exec(text);
      }
    }
  };
  for (const root of roots) {
    const full = path.join(repoRoot, root);
    if (existsSync(full)) {
      walk(full);
    }
  }
}

const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  checkProtocols();
  checkCompilerOutput();
  checkExamples();
  checkDrivePaths();
  checkKernelServices();

  if (failures.length > 0) {
    for (const message of failures) {
      process.stderr.write(`${message}\n`);
    }
    process.exit(1);
  }
  process.stdout.write("consistency ok\n");
}
