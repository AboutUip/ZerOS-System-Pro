/**
 * 软件格式登记表校验。
 *
 * 只读 Documents/Protocol/Software，不依赖编译器或浏览器。
 * ADR-018 的可选对照从 ZEROS_DEV_ROOT（未设置时为仓库根已忽略的默认本地目录）读取，缺失时跳过。
 * 校验：schema、唯一 ID/magic、版本、扩展名、MIME、标签、规范文件、
 * fixture 头部分类和 FileIdentification 的输出标签。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const here = path.dirname(fileURLToPath(import.meta.url));
const rootArg = process.argv.find((arg) => arg.startsWith("--root="));
const repoRoot = rootArg === undefined ? path.resolve(here, "..") : path.resolve(rootArg.slice("--root=".length));
const devRoot = process.env.ZEROS_DEV_ROOT
  ? path.resolve(process.env.ZEROS_DEV_ROOT)
  : path.join(repoRoot, "dev");
const protocolRoot = path.join(repoRoot, "Documents/Protocol");
const dir = path.join(protocolRoot, "Software");
const registryPath = path.join(dir, "formats.json");
const protocolRegistryPath = path.join(protocolRoot, "protocols.json");
const phaseArg = process.argv.find((arg) => arg.startsWith("--phase="));
const phase = phaseArg === undefined ? "all" : phaseArg.slice("--phase=".length);
if (!["registry", "consumers", "all"].includes(phase)) {
  process.stderr.write(`protocol-check: 未知 --phase=${phase}（允许 registry/consumers/all）\n`);
  process.exit(2);
}
const checkRegistry = phase === "registry" || phase === "all";
const checkConsumers = phase === "consumers" || phase === "all";
const failures = [];

function fail(message) {
  failures.push(message);
}

/* 消费者符号必须由声明表证明，不能用子串 grep。TS 用编译器 AST；
   OBR/Rust 用声明 token 表；未知扩展名直接失败，逼消费者补解析器。 */
function tsDeclaredSymbols(file) {
  const text = fs.readFileSync(file, "utf8");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const names = new Set();
  const visit = (node, inheritedExport) => {
    const modifiers = typeof ts.getModifiers === "function"
      ? (ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined)
      : node.modifiers;
    const hasExport = Array.isArray(modifiers)
      && modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
    const exported = inheritedExport || hasExport;
    if (exported) {
      if (
        (ts.isFunctionDeclaration(node)
          || ts.isClassDeclaration(node)
          || ts.isInterfaceDeclaration(node)
          || ts.isTypeAliasDeclaration(node)
          || ts.isEnumDeclaration(node)
          || ts.isModuleDeclaration(node))
        && node.name !== undefined
        && ts.isIdentifier(node.name)
      ) {
        names.add(node.name.text);
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
        names.add(node.name.text);
      }
    }
    ts.forEachChild(node, (child) => visit(child, exported));
  };
  visit(source, false);
  return names;
}

function obrDeclaredSymbols(file) {
  const text = fs.readFileSync(file, "utf8");
  const names = new Set();
  for (const match of text.matchAll(/\b(?:deRfun|struct|class|enum|union|const)\s+([A-Za-z_][A-Za-z0-9_]*)/g)) {
    names.add(match[1]);
  }
  return names;
}

function rustDeclaredSymbols(file) {
  const text = fs.readFileSync(file, "utf8");
  const names = new Set();
  for (const match of text.matchAll(/\b(?:fn|struct|enum|trait|const|static)\s+([A-Za-z_][A-Za-z0-9_]*)/g)) {
    names.add(match[1]);
  }
  return names;
}

function consumerDeclaresSymbol(file, symbol) {
  const extension = path.extname(file).toLowerCase();
  if (extension === ".ts" || extension === ".tsx") return tsDeclaredSymbols(file).has(symbol);
  if (extension === ".mr" || extension === ".obr") return obrDeclaredSymbols(file).has(symbol);
  if (extension === ".rs") return rustDeclaredSymbols(file).has(symbol);
  return null;
}

function read(rel) {
  return fs.readFileSync(path.join(dir, rel), "utf8");
}

function u16(bytes, at) {
  if (at + 2 > bytes.length) return null;
  return bytes[at] | (bytes[at + 1] << 8);
}

function ascii(bytes) {
  return String.fromCharCode(...bytes);
}

const formats = JSON.parse(fs.readFileSync(registryPath, "utf8"));
if (formats.schema !== "zeros.protocol.formats/1") {
  fail(`formats.json schema 不是 zeros.protocol.formats/1`);
}
if (!Number.isInteger(formats.registryVersion) || formats.registryVersion < 1) {
  fail("registryVersion 必须是正整数");
}
if (!Array.isArray(formats.formats) || formats.formats.length === 0) {
  fail("formats 必须是非空数组");
  process.exit(1);
}

const allowedStatus = new Set(["current"]);
const ids = new Set();
const magicKinds = new Set();
const labels = new Map();

// 分类夹具只含头；不将识别成功当成装入验证。长度不得先转 Number。
const kinds = ["executable", "shared", "driver", "object", "archive"];
function classify(format, bytes) {
  if (bytes.length < 64 || ascii(bytes.subarray(0, 4)) !== "ZBIN" || u16(bytes, 4) !== 1) return null;
  const code = u16(bytes, 6);
  const kind = kinds[code - 1];
  if (!kind || code !== format.kindCode || kind !== format.kind || format.magic !== "ZBIN"
      || format.versions.length !== 1 || format.versions[0] !== 1) return null;
  const size = bytes.readBigUInt64LE(8);
  const entry = bytes.readBigUInt64LE(16);
  const count = bytes.readBigUInt64LE(32);
  const stack = bytes.readBigUInt64LE(40);
  if (bytes.readBigUInt64LE(24) !== 64n || !count || 64n + count * 48n >= size
      || bytes.readBigUInt64LE(48) || bytes.readBigUInt64LE(56)) return null;
  if (kind === "executable" || kind === "driver") {
    if (!stack || stack % 16n || entry % 16n || entry + 16n > size - 64n - count * 48n) return null;
  } else if (entry || stack) return null;
  return `ZerOS ZAP Binary (ZBIN), version 1, ${kind}`;
}
for (const kind of kinds) {
  if (!formats.formats.some((format) => format.kind === kind)) fail(`ZBIN 缺少 ${kind}`);
}

for (const format of formats.formats) {
  if (typeof format.id !== "string" || !/^[a-z0-9-]+$/.test(format.id)) {
    fail(`非法 id: ${String(format.id)}`);
    continue;
  }
  if (ids.has(format.id)) fail(`重复 id: ${format.id}`);
  ids.add(format.id);

  if (typeof format.magic !== "string" || !/^[A-Z0-9]{4}$/.test(format.magic)) {
    fail(`${format.id}: magic 必须是 4 个大写 ASCII 字符`);
    continue;
  }
  const key = `${format.magic}/${format.kind}`;
  if (magicKinds.has(key)) fail(`重复 magic/kind: ${key}`);
  magicKinds.add(key);

  if (format.magicOffset !== 0) fail(`${format.id}: 当前只支持 magicOffset=0`);
  if (!Array.isArray(format.versions) || format.versions.length === 0) {
    fail(`${format.id}: versions 必须非空`);
  } else if (format.versions.some((item) => !Number.isInteger(item) || item < 1)) {
    fail(`${format.id}: versions 必须是正整数`);
  }
  if (!allowedStatus.has(format.status)) fail(`${format.id}: 未知 status ${String(format.status)}`);
  if (!Array.isArray(format.extensions) || format.extensions.some((item) => typeof item !== "string" || (item !== "" && !item.startsWith(".")))) {
    fail(`${format.id}: extensions 非法`);
  }
  if (typeof format.mime !== "string" || !/^application\/x-zeros-[a-z0-9-]+$/.test(format.mime)) {
    fail(`${format.id}: mime 非法`);
  }
  if (typeof format.fileLabel !== "string" || !format.fileLabel.includes(format.magic)) {
    fail(`${format.id}: fileLabel 必须包含 magic`);
  }
  if (labels.has(format.fileLabel)) fail(`重复 fileLabel: ${format.fileLabel}`);
  labels.set(format.fileLabel, format.id);

  if (typeof format.spec !== "string" || !fs.existsSync(path.join(dir, format.spec))) {
    fail(`${format.id}: 规范文件不存在: ${String(format.spec)}`);
  } else {
    const spec = read(format.spec);
    if (!spec.includes(format.magic)) fail(`${format.id}: ${format.spec} 没有提到 ${format.magic}`);
  }

  const fixture = format.fixtureHex;
  if (typeof fixture !== "string" || fixture.length === 0 || fixture.length % 2 !== 0 || !/^[0-9A-Fa-f]+$/.test(fixture)) {
    fail(`${format.id}: fixtureHex 非法`);
    continue;
  }
  const bytes = Buffer.from(fixture, "hex");
  const actual = classify(format, bytes);
  const expected = format.fixtureLabel;
  if (actual === null) {
    fail(`${format.id}: fixture 不能按规范分类`);
  } else if (actual !== expected) {
    fail(`${format.id}: fixture 分类 ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
  }
  if (typeof expected !== "string" || !expected.includes(format.magic)) {
    fail(`${format.id}: fixtureLabel 必须包含 magic`);
  }
  const rendered = format.fileLabel.replaceAll("{version}", String(format.versions[format.versions.length - 1]));
  if (expected !== undefined && actual !== null && actual !== expected) {
    fail(`${format.id}: fixtureLabel 与分类不一致`);
  }
  if (format.fileLabel.includes("{version}") && actual !== null && expected !== undefined && expected !== rendered) {
    fail(`${format.id}: fileLabel 模板渲染 ${JSON.stringify(rendered)} != fixtureLabel ${JSON.stringify(expected)}`);
  }
}

const fileDoc = read("FileIdentification.md");
for (const format of formats.formats) {
  if (typeof format.fixtureLabel === "string" && !fileDoc.includes(format.fixtureLabel)) {
    fail(`FileIdentification.md 缺少标签: ${format.fixtureLabel}`);
  }
  if (!fileDoc.includes(format.mime)) {
    fail(`FileIdentification.md 缺少 MIME: ${format.mime}`);
  }
}

const registryDoc = read("FormatRegistry.md");
for (const format of formats.formats) {
  if (!registryDoc.includes(format.id)) fail(`FormatRegistry.md 缺少 ID: ${format.id}`);
  if (!registryDoc.includes(`\`${format.magic}\``)) fail(`FormatRegistry.md 缺少 magic: ${format.magic}`);
}

const readme = read("README.md");
for (const name of ["FormatRegistry.md", "ExecutableImage.md", "DynamicLibrary.md", "DriverImage.md", "LinkableObject.md", "Archive.md", "FileIdentification.md", "CommandInterface.md"]) {
  if (!readme.includes(name)) fail(`README.md 没有链接 ${name}`);
}

for (const format of formats.formats) {
  if (typeof format.fullName !== "string" || !format.fullName.startsWith("ZerOS ")) {
    fail(`${format.id}: fullName 必须是 ZerOS 开头的英文全名`);
  }
}
const magicNames = new Map();
for (const format of formats.formats) {
  const previous = magicNames.get(format.magic);
  if (previous !== undefined && previous !== format.fullName) {
    fail(`${format.magic}: 同一 magic 的 fullName 不一致: ${previous} / ${format.fullName}`);
  }
  magicNames.set(format.magic, format.fullName);
  if (!registryDoc.includes(format.fullName)) {
    fail(`FormatRegistry.md 缺少全名: ${format.fullName}`);
  }
}
if (formats.naming?.magicIsVersionBearing !== false) {
  fail("formats.json 必须声明 naming.magicIsVersionBearing=false");
}
if (formats.naming?.versionField !== "formatVersion") {
  fail("formats.json 必须声明 naming.versionField=formatVersion");
}

/* ---------- 硬件协议命名登记表 ---------- */

function protocolBodies() {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /^Z[A-Z0-9]+\.md$/.test(entry.name)) {
        out.push(full);
      }
    }
  };
  walk(protocolRoot);
  out.sort();
  return out;
}

function protocolRel(full) {
  return path.relative(protocolRoot, full).split(path.sep).join("/");
}

const protocolRegistry = JSON.parse(fs.readFileSync(protocolRegistryPath, "utf8"));
if (protocolRegistry.schema !== "zeros.protocol.registry/2") {
  fail("protocols.json schema 必须是 zeros.protocol.registry/2（P1 起不再接受 /1）");
}
if (!Number.isInteger(protocolRegistry.registryVersion) || protocolRegistry.registryVersion < 1) {
  fail("protocols.json registryVersion 必须是正整数");
}
if (protocolRegistry.naming?.idPattern !== "^Z[A-Z]{1,6}[1-9][0-9]*$") {
  fail("protocols.json naming.idPattern 与校验器不一致");
}
const protocolList = Array.isArray(protocolRegistry.protocols) ? protocolRegistry.protocols : [];
if (protocolList.length === 0) {
  fail("protocols.json protocols 必须是非空数组");
}
if (!Array.isArray(protocolRegistry.tombstones)) {
  fail("protocols.json tombstones 必须是数组");
}
const allowedConsumerPhases = ["P1", "P2", "P3", "P4"];
const phaseRank = { P1: 1, P2: 2, P3: 3, P4: 4 };
if (!allowedConsumerPhases.includes(protocolRegistry.phase)) {
  fail(`protocols.json phase 必须是 ${allowedConsumerPhases.join("/")}，实际 ${String(protocolRegistry.phase)}`);
}
for (const protocol of protocolList) {
  if (
    protocol.schema === null ||
    typeof protocol.schema !== "object" ||
    typeof protocol.schema.path !== "string" ||
    !Number.isInteger(protocol.schema.version) ||
    typeof protocol.schema.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(protocol.schema.sha256)
  ) {
    fail(`${protocol.id}: schema{path,version,sha256} 缺失或非法`);
  } else {
    const expectedSchemaPath = `Documents/Protocol/${protocol.document.replace(/\.md$/, ".schema.json")}`;
    if (protocol.schema.path !== expectedSchemaPath) {
      fail(`${protocol.id}: schema.path 必须是 ${expectedSchemaPath}`);
    }
    const schemaFile = path.join(repoRoot, protocol.schema.path);
    if (!fs.existsSync(schemaFile)) {
      fail(`${protocol.id}: schema 文件不存在: ${protocol.schema.path}`);
    } else {
      const schemaBytes = fs.readFileSync(schemaFile);
      const hash = crypto.createHash("sha256").update(schemaBytes).digest("hex");
      if (hash !== protocol.schema.sha256) fail(`${protocol.id}: schema sha256 不匹配`);
      let schemaJson = null;
      try {
        schemaJson = JSON.parse(schemaBytes.toString("utf8"));
      } catch {
        fail(`${protocol.id}: schema 不是合法 JSON`);
      }
      if (schemaJson !== null) {
        if (schemaJson.schema !== "zeros.protocol.schema/1") fail(`${protocol.id}: schema JSON 的 schema 字段非法`);
        if (schemaJson.id !== protocol.id) fail(`${protocol.id}: schema JSON 的 id 不一致`);
        if (schemaJson.version !== protocol.schema.version) fail(`${protocol.id}: schema JSON 的 version 不一致`);
        if (schemaJson.fullName !== protocol.fullName) fail(`${protocol.id}: schema JSON 的 fullName 不一致`);
        if (schemaJson.document !== protocol.document) fail(`${protocol.id}: schema JSON 的 document 不一致`);
        if (typeof schemaJson.documentSha256 !== "string" || !/^[0-9a-f]{64}$/.test(schemaJson.documentSha256)) {
          fail(`${protocol.id}: schema JSON 缺 documentSha256`);
        } else if (protocol.documentSha256 !== undefined && schemaJson.documentSha256 !== protocol.documentSha256) {
          fail(`${protocol.id}: schema JSON 与 registry 的 documentSha256 不一致`);
        }
        const body = path.join(protocolRoot, protocol.document);
        if (fs.existsSync(body) && crypto.createHash("sha256").update(fs.readFileSync(body)).digest("hex") !== protocol.documentSha256) {
          fail(`${protocol.id}: 正文 sha256 不匹配`);
        }
        if (typeof schemaJson.fieldTableSha256 !== "string" || !/^[0-9a-f]{64}$/.test(schemaJson.fieldTableSha256)) {
          fail(`${protocol.id}: schema JSON 缺 fieldTableSha256`);
        }
        const tables = schemaJson.tables;
        if (!Array.isArray(tables) || tables.length < 2 || tables[0]?.name !== "Config") {
          fail(`${protocol.id}: schema 缺少配置或操作表`);
        } else {
          if (crypto.createHash("sha256").update(JSON.stringify(tables)).digest("hex") !== schemaJson.fieldTableSha256) {
            fail(`${protocol.id}: fieldTableSha256 不匹配`);
          }
          for (const table of tables) {
            const rows = table.rows;
            if (!Array.isArray(rows) || !rows.length || new Set(rows.map((row) => row.name)).size !== rows.length) {
              fail(`${protocol.id}: ${table.name} 缺行或重名`);
              continue;
            }
            if (table.name === "Config") {
              if (fs.existsSync(body)) {
                const expected = rows.map((r) => `|\`${r.name}\`|${r.type}|${r.min}|${r.max}|${r.unit}|`).join("\n");
                if (!fs.readFileSync(body, "utf8").includes(expected)) fail(`${protocol.id}: 配置字段与正文不同步`);
              }
              continue;
            }
            if (new Set(rows.map((row) => row.code)).size !== rows.length) fail(`${protocol.id}: ${table.name} 重号`);
            const base = path.join(path.dirname(schemaFile), table.name);
            for (const suffix of ["Registry", "Index"]) {
              const file = `${base}${suffix}.md`;
              const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
              const entries = suffix === "Registry" ? text.match(/^\|<a id=/gm) : text.match(/^- \[/gm);
              if (entries?.length !== rows.length) fail(`${protocol.id}: ${table.name}${suffix} 行数不符`);
              for (const row of rows) {
                const expected = suffix === "Registry"
                  ? `|<a id="n${row.code}"></a>${row.code}|\`${row.name}\`|${row.contract}|`
                  : `[${row.name} · ${row.code}](./${table.name}Registry.md#n${row.code})`;
                if (!text.includes(expected)) fail(`${protocol.id}: ${table.name}${suffix} 未同步 ${row.name}`);
              }
            }
          }
        }
      }
    }
  }
  if (!Array.isArray(protocol.consumers)) {
    fail(`${protocol.id}: consumers 必须是数组`);
  } else {
    for (const consumer of protocol.consumers) {
      if (
        consumer === null ||
        typeof consumer !== "object" ||
        typeof consumer.path !== "string" ||
        consumer.path.length === 0 ||
        path.isAbsolute(consumer.path) ||
        consumer.path.split(/[\\/]/).includes("..") ||
        typeof consumer.symbol !== "string" ||
        consumer.symbol.length === 0
      ) {
        fail(`${protocol.id}: consumer 必须是 {path,symbol} 且路径为仓库相对路径`);
        continue;
      }
      const consumerFile = path.join(repoRoot, consumer.path);
      const mustResolve = checkConsumers || protocol.consumerPhase === "P1";
      if (mustResolve) {
        if (!fs.existsSync(consumerFile)) {
          fail(`${protocol.id}: 消费者不存在: ${consumer.path}`);
        } else {
          const declared = consumerDeclaresSymbol(consumerFile, consumer.symbol);
          if (declared === null) {
            fail(`${protocol.id}: 消费者 ${consumer.path} 的扩展名没有符号解析器`);
          } else if (!declared) {
            fail(`${protocol.id}: 消费者 ${consumer.path} 未声明符号 ${consumer.symbol}`);
          }
        }
      }
    }
    if (protocol.status === "withdrawn" && protocol.consumers.length > 0) {
      fail(`${protocol.id}: withdrawn 协议不得有消费者`);
    }
    if (protocol.consumers.length === 0) {
      const current = phaseRank[protocolRegistry.phase] ?? 0;
      const required = phaseRank[protocol.consumerPhase] ?? 0;
      if (current >= required) {
        fail(`${protocol.id}: phase=${protocolRegistry.phase} 已达到 consumerPhase=${protocol.consumerPhase}，consumers 不得为空`);
      }
    }
  }
  if (typeof protocol.consumerPhase !== "string" || protocol.consumerPhase.length === 0) {
    fail(`${protocol.id}: consumerPhase 缺失`);
  } else if (!allowedConsumerPhases.includes(protocol.consumerPhase)) {
    fail(`${protocol.id}: 未知 consumerPhase ${protocol.consumerPhase}`);
  }
  if (protocol.status === "legacy" || protocol.status === "deprecated") {
    if (typeof protocol.owner !== "string" || protocol.owner.length === 0) {
      fail(`${protocol.id}: ${protocol.status} 必须有 owner`);
    }
    if (typeof protocol.removal !== "string" || !allowedConsumerPhases.includes(protocol.removal)) {
      fail(`${protocol.id}: ${protocol.status} 必须有 removal phase`);
    }
  }
}

const allowedCategories = new Set(["physical-hardware", "kernel", "software"]);
const allowedProtocolStatus = new Set(["normative", "legacy", "deprecated", "withdrawn", "reserved"]);
const protocolIds = new Set();
const protocolShortNames = new Map();
const protocolFullNames = new Map();
const documentedProtocols = new Set();
const protocolIndexTexts = new Map([
  ["根 README", fs.readFileSync(path.join(repoRoot, "README.md"), "utf8")],
  ["Documents/Protocol/README.md", fs.readFileSync(path.join(protocolRoot, "README.md"), "utf8")],
  ["PhysicalHardware/README.md", fs.readFileSync(path.join(protocolRoot, "PhysicalHardware/README.md"), "utf8")],
]);
const protocolRegistryDoc = process.argv.includes("--write-registry")
  ? renderRegistryDoc()
  : fs.readFileSync(path.join(protocolRoot, "Registry.md"), "utf8");
const protocolReadmeText = protocolIndexTexts.get("Documents/Protocol/README.md");
for (const name of ["protocols.json", "Registry.md", "Software/formats.json"]) {
  if (!protocolReadmeText.includes(name)) fail(`Documents/Protocol/README.md 没有链接 ${name}`);
}

for (const protocol of protocolList) {
  const id = protocol.id;
  const match = typeof id === "string" ? /^Z([A-Z]{1,6})([1-9][0-9]*)$/.exec(id) : null;
  if (match === null) {
    fail(`协议 id 非法: ${String(id)}`);
    continue;
  }
  const shortName = `Z${match[1]}`;
  if (protocol.shortName !== shortName) {
    fail(`${id}: shortName 应为 ${shortName}，实际 ${String(protocol.shortName)}`);
  }
  if (id !== `${shortName}${match[2]}`) {
    fail(`${id}: id 必须等于 shortName + 主版本号`);
  }
  if (protocolIds.has(id)) fail(`重复协议 id: ${id}`);
  protocolIds.add(id);
  const versionKey = `${protocol.shortName}${match[2]}`;
  const knownFullName = protocolShortNames.get(versionKey);
  if (knownFullName !== undefined && knownFullName !== protocol.fullName) {
    fail(`${versionKey}: 同一短名+主版本号的 fullName 不一致: ${knownFullName} / ${String(protocol.fullName)}`);
  }
  protocolShortNames.set(versionKey, protocol.fullName);

  if (typeof protocol.fullName !== "string" || !protocol.fullName.startsWith("ZerOS ")) {
    fail(`${id}: fullName 必须是 ZerOS 开头的英文全名`);
  } else {
    const knownShortName = protocolFullNames.get(protocol.fullName);
    if (knownShortName !== undefined && knownShortName !== protocol.shortName) {
      fail(`${protocol.fullName}: 同一全名的 shortName 不一致: ${knownShortName} / ${String(protocol.shortName)}`);
    }
    protocolFullNames.set(protocol.fullName, protocol.shortName);
    if (/(?:^|\s)(?:v|V)\d+\b|第\s*\d+\s*版/.test(protocol.fullName)) {
      fail(`${id}: fullName 不得再带版本`);
    }
  }
  if (typeof protocol.displayName !== "string" || protocol.displayName.length === 0) {
    fail(`${id}: displayName 必须非空`);
  }
  if (!allowedCategories.has(protocol.category)) {
    fail(`${id}: 未知 category ${String(protocol.category)}`);
  }
  if (!allowedProtocolStatus.has(protocol.status)) {
    fail(`${id}: 未知 status ${String(protocol.status)}`);
  }
  if (typeof protocol.scope !== "string" || protocol.scope.length === 0) {
    fail(`${id}: scope 必须非空`);
  }

  if (path.basename(protocol.document) !== `${id}.md`) {
    fail(`${id}: 正文文件名必须为 ${id}.md`);
  }
  const documentPath = `Documents/Protocol/${protocol.document}`;
  const documentFile = path.join(protocolRoot, protocol.document);
  if (!fs.existsSync(documentFile)) {
    fail(`${id}: 正文不存在: ${String(protocol.document)}`);
    continue;
  }
  documentedProtocols.add(protocol.document);
  const text = fs.readFileSync(documentFile, "utf8");
  const lines = text.split(/\r?\n/);
  const title = (lines[0] ?? "").trimEnd();
  const expectedTitle = `# ${protocol.fullName}（${id}）`;
  if (title !== expectedTitle) {
    fail(`${protocol.document}: 标题应为 ${JSON.stringify(expectedTitle)}，实际 ${JSON.stringify(title)}`);
  }
  const header = lines.slice(0, 24).map((line) => line.trimEnd());
  const statusHeader = {
    normative: "> 规范状态：**规范性（Normative）**",
    legacy: "> 规范状态：**旧版（Legacy）**",
    deprecated: "> 规范状态：**已弃用（Deprecated）**",
    withdrawn: "> 规范状态：**已撤销（Withdrawn）**",
    reserved: "> 规范状态：**保留（Reserved）**",
  }[protocol.status];
  if (statusHeader === undefined) {
    fail(`${protocol.document}: 无法从 status=${String(protocol.status)} 推导页眉状态`);
  }
  const requiredHeader = [
    `> 文档路径：\`${documentPath}\``,
    ...(statusHeader === undefined ? [] : [statusHeader]),
    `> 协议全名：${protocol.fullName}`,
    `> 协议短名：\`${protocol.shortName}\``,
    `> 协议标识：\`${id}\``,
  ];
  for (const line of requiredHeader) {
    if (!header.includes(line)) fail(`${protocol.document}: 页眉缺少 ${line}`);
  }
  if (new RegExp(`\\b${id}\\s*(?:v|V|第\\s*)\\d+`).test(text)) {
    fail(`${protocol.document}: 标识后不得再写 vN 或第 N 版`);
  }
  if (/第\s*\d+\s*版/.test(text)) {
    fail(`${protocol.document}: 正文仍写第 N 版`);
  }

  const indexFile = path.join(protocolRoot, protocol.index);
  if (!fs.existsSync(indexFile)) {
    fail(`${id}: 索引不存在: ${String(protocol.index)}`);
  } else {
    const indexText = fs.readFileSync(indexFile, "utf8");
    if (!indexText.includes(id)) fail(`${protocol.index}: 没有列出 ${id}`);
    if (!indexText.includes(protocol.fullName)) fail(`${protocol.index}: 没有写出 ${protocol.fullName}`);
  }

  for (const [label, text] of protocolIndexTexts) {
    if (!text.includes(id)) fail(`${label}: 没有列出 ${id}`);
    if (!text.includes(protocol.fullName)) fail(`${label}: 没有写出 ${protocol.fullName}`);
  }
  if (!protocolRegistryDoc.includes(id)) fail(`Registry.md: 没有列出 ${id}`);
  if (!protocolRegistryDoc.includes(protocol.fullName)) fail(`Registry.md: 没有写出 ${protocol.fullName}`);
}

/* ADR-018 §2.1 的协议身份表必须与 protocols.json 一致；本地 ADR 缺失时跳过。 */
const adr018Path = path.join(devRoot, "Plan/ADR/ADR-018-MachineSpec-Protocol-Determinism.md");
if (fs.existsSync(adr018Path)) {
  const adr018Text = fs.readFileSync(adr018Path, "utf8");
  for (const line of adr018Text.split(/\r?\n/)) {
    const cells = line.split("|").map((cell) => cell.trim());
    if (cells.length < 6) continue;
    const idMatch = /^`(Z[A-Z0-9]+)`$/.exec(cells[1] ?? "");
    if (idMatch === null) continue;
    const protocol = protocolList.find((entry) => entry.id === idMatch[1]);
    if (protocol === undefined) continue;
    if (cells[2] !== protocol.fullName) {
      fail(`ADR-018 §2.1 ${protocol.id}: fullName ${cells[2]} != ${protocol.fullName}`);
    }
    const pathMatch = /`((?:PhysicalHardware|Kernel)\/[^`]+\.md)`/.exec(line);
    if (pathMatch !== null && pathMatch[1] !== protocol.document) {
      fail(`ADR-018 §2.1 ${protocol.id}: document ${pathMatch[1]} != ${protocol.document}`);
    }
  }
  const section11Start = adr018Text.indexOf("## 11");
  if (section11Start !== -1) {
    const section12Start = adr018Text.indexOf("\n## 12", section11Start);
    const section11 = adr018Text.slice(section11Start, section12Start === -1 ? undefined : section12Start);
    for (const protocol of protocolList) {
      const pattern = new RegExp(`Documents/Protocol/[^\\s|、\`]*${protocol.id}\\.md`, "g");
      for (const match of section11.matchAll(pattern)) {
        const expected = `Documents/Protocol/${protocol.document}`;
        if (match[0] !== expected) {
          fail(`ADR-018 §11 ${protocol.id}: ${match[0]} != ${expected}`);
        }
      }
    }
  }
}

for (const full of protocolBodies()) {
  const rel = protocolRel(full);
  if (!documentedProtocols.has(rel)) fail(`协议正文没有登记: ${rel}`);
}

/* ---------- tombstone 与生成 Registry.md ---------- */

const tombstoneIds = new Set();
for (const tombstone of protocolRegistry.tombstones) {
  if (tombstone === null || typeof tombstone !== "object") {
    fail("tombstone 必须是对象");
    continue;
  }
  if (typeof tombstone.id !== "string" || !/^Z[A-Z]{1,6}[1-9][0-9]*$/.test(tombstone.id)) {
    fail(`tombstone id 非法: ${String(tombstone.id)}`);
    continue;
  }
  if (tombstoneIds.has(tombstone.id)) fail(`重复 tombstone id: ${tombstone.id}`);
  tombstoneIds.add(tombstone.id);
  if (protocolIds.has(tombstone.id)) fail(`${tombstone.id}: 不能同时是活协议和 tombstone`);
  for (const key of ["shortName", "fullName", "withdrawnIn", "reason", "replacedBy", "document"]) {
    if (typeof tombstone[key] !== "string" || tombstone[key].length === 0) {
      fail(`${tombstone.id}: tombstone 缺 ${key}`);
    }
  }
  if (typeof tombstone.schemaSha256 !== "string" || !/^[0-9a-f]{64}$/.test(tombstone.schemaSha256)) {
    fail(`${tombstone.id}: tombstone schemaSha256 必须是 64 位十六进制`);
  }
}
for (const protocol of protocolList) {
  if (protocol.status === "withdrawn" && !tombstoneIds.has(protocol.id)) {
    fail(`${protocol.id}: withdrawn 协议必须进入 tombstones`);
  }
}

function renderRegistryDoc() {
  const template = fs.readFileSync(path.join(protocolRoot, "Registry.template.md"), "utf8");
  const header =
    "| 标识 | 全名 | 短名 | 中文名 | 状态 | 管什么 | schema SHA-256 | 消费者阶段 | 正文 |\n" +
    "|---|---|---|---|---|---|---|---|---|";
  const rows = protocolList.map(
    (protocol) =>
      `| \`${protocol.id}\` | ${protocol.fullName} | \`${protocol.shortName}\` | ${protocol.displayName} | ${protocol.status} | ${protocol.scope} | \`${protocol.schema.sha256}\` | ${protocol.consumerPhase} | [${protocol.id}.md](./${protocol.document}) |`,
  );
  return template
    .replaceAll("{{REGISTRY_VERSION}}", String(protocolRegistry.registryVersion))
    .replaceAll("{{PROTOCOL_TABLE}}", [header, ...rows].join("\n"));
}

const renderedRegistry = renderRegistryDoc();
const registryFile = path.join(protocolRoot, "Registry.md");
if (process.argv.includes("--write-registry")) {
  fs.writeFileSync(registryFile, renderedRegistry);
  process.stdout.write("protocol-check: 已写入 Registry.md\n");
} else if (renderedRegistry !== protocolRegistryDoc) {
  const a = renderedRegistry.split(/\r?\n/);
  const b = protocolRegistryDoc.split(/\r?\n/);
  let diffAt = 0;
  while (diffAt < a.length && diffAt < b.length && a[diffAt] === b[diffAt]) diffAt += 1;
  fail(`Registry.md 与 protocols.json 生成结果不一致（首个差异第 ${diffAt + 1} 行）；运行 node ./protocol-check.mjs --write-registry`);
}

function markdownUnder(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      markdownUnder(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      out.push(full);
    }
  }
  return out;
}

for (const full of markdownUnder(path.join(protocolRoot, "PhysicalHardware"))) {
  const rel = protocolRel(full);
  const text = fs.readFileSync(full, "utf8");
  if (/第\s*\d+\s*版/.test(text)) {
    fail(`${rel}: 仍写第 N 版`);
  }
  for (const protocol of protocolList) {
    if (new RegExp(`\\b${protocol.id}\\s*(?:v|V)\\d+`).test(text)) {
      fail(`${rel}: ${protocol.id} 后不得再写 vN`);
    }
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("> 所属协议：")) continue;
    const mentioned = protocolList.filter((protocol) => trimmed.includes(protocol.id));
    for (const protocol of mentioned) {
      if (!trimmed.includes(protocol.fullName)) {
        fail(`${rel}: 所属协议行缺少全名 ${protocol.fullName}`);
      }
    }
  }
}

if (failures.length > 0) {
  for (const message of failures) process.stderr.write(`${message}\n`);
  process.stderr.write(`protocol-check failed: ${failures.length} 处\n`);
  process.exit(1);
}

process.stdout.write(`protocol-check ok: ${protocolList.length} 个协议，${formats.formats.length} 个格式，${ids.size} 个唯一格式 ID\n`);
