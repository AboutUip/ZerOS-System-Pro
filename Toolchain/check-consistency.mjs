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

export function operationErrors(schema, registry, index, handlers) {
  const errors = [];
  const rows = schema.tables.find(t => t.name === 'KABIOperation')?.rows ?? [];
  const codes = new Map();
  const names = new Set();
  for (const { code, name, contract } of rows) {
    if (!Number.isSafeInteger(code) || code < 1 || codes.has(code) || names.has(name)) errors.push(`duplicate or invalid operation ${code}/${name}`);
    names.add(name);
    codes.set(code, name);
    if (!registry.split(/\r?\n/).includes(`|<a id="n${code}"></a>${code}|\`${name}\`|${contract}|`)) errors.push(`registry mismatch ${code}/${name}`);
    if (!index.split(/\r?\n/).includes(`- [${name} \u00b7 ${code}](./KABIOperationRegistry.md#n${code})`)) errors.push(`index mismatch ${code}/${name}`);
  }
  if (rows.length !== (registry.match(/<a id="n\d+">/g) ?? []).length || rows.length !== (index.match(/Registry\.md#n\d+\)/g) ?? []).length) errors.push('operation table length mismatch');
  const covered = new Set();
  const code = handlers.replace(/\/\*[^]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  for (const [, n] of code.matchAll(/\bop\s*==\s*(\d+)L/g)) covered.add(Number(n));
  for (const [, a, b] of code.matchAll(/\bop\s*>=\s*(\d+)L\s*&&\s*op\s*<=\s*(\d+)L/g)) {
    if (+b < +a || +b - +a > rows.length) { errors.push(`invalid operation range ${a}..${b}`); continue; }
    for (let n = +a; n <= +b; n++) covered.add(n);
  }
  for (const n of [1, 4, 5, 6, 7, 8]) if (!codes.has(n)) errors.push(`missing required operation ${n}`);
  for (const [n, name] of codes) if (!covered.has(n)) errors.push(`missing kernel operation ${n}/${name}`);
  for (const n of covered) if (!codes.has(n)) errors.push(`unregistered kernel operation ${n}`);
  return errors;
}

function checkKernelOperations() {
  const cpu = 'Documents/Protocol/PhysicalHardware/Cpu/';
  const dispatch = readText('ZerOS-PRO/Kernel/Sys/dispatch.obr');
  if (!dispatch.includes('obr::os::request(core)') || !dispatch.includes('kabiDispatch(core, pid, sq)')) fail('missing ZKABI2 request dispatch');
  operationErrors(JSON.parse(readText(cpu + 'ZKABI2.schema.json')), readText(cpu + 'KABIOperationRegistry.md'),
    readText(cpu + 'KABIOperationIndex.md'), readText('ZerOS-PRO/Kernel/Sys/kabi.obr')).forEach(fail);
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
  const plan = readText("Toolchain/Build/Plan.mjs");
  if (!vite.includes('resolveObrc(repoRoot)') || !plan.includes('path.join("Compiler", "ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc")')) {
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

// A drive specification starts at a token boundary. A prompt escape such
// as backslash-h followed by ':' is part of the preceding token.
export function drivePathPattern() {
  return /(?:^|[^A-Za-z/\\])([A-Za-z]:[\\/][^\s"'`)\]}]*)/g;
}

function checkDrivePaths() {
  const roots = ["ZerOS-PRO", "Compiler", "Toolchain", "Documents", "Driver", ".github"];
  const extensions = new Set([".ts", ".tsx", ".mjs", ".js", ".cjs", ".cpp", ".hpp", ".h", ".obr", ".mr", ".md", ".yml", ".yaml"]);
  const driveRe = drivePathPattern();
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
  checkKernelOperations();

  if (failures.length > 0) {
    for (const message of failures) {
      process.stderr.write(`${message}\n`);
    }
    process.exit(1);
  }
  process.stdout.write("consistency ok\n");
}
