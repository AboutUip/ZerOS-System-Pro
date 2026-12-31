/**
 * E2-command-inventory archive.
 *
 * Builds the union of the real guest build target list (Toolchain/Build/Plan.mjs),
 * the complete Resource/Bin source tree (210 .obr + 9 .mr = 219 source files,
 * 2 non-source files) and the 176 historical help samples snapshot. For every
 * build artifact it records caller, link mode, options, output, status,
 * boundaries, business positive and business negative entries, plus the L02
 * block-size sweep evidence and full source hashes.
 *
 * Usage:
 *   node Toolchain/command-inventory.mjs --write
 *   node Toolchain/command-inventory.mjs --check [--root=<repo>]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { guestTargets } from "./Build/Plan.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(here, "..");
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

function resolveArg(argv) {
  const rootArg = argv.find((arg) => arg.startsWith("--root="));
  return {
    root: rootArg === undefined ? defaultRoot : path.resolve(rootArg.slice("--root=".length)),
    write: argv.includes("--write"),
    check: argv.includes("--check"),
  };
}
const readText = (root, rel) => fs.readFileSync(path.join(root, rel), "utf8");
const readJson = (root, rel) => JSON.parse(readText(root, rel));
const relPosix = (root, full) => path.relative(root, full).split(path.sep).join("/");
const exists = (root, rel) => fs.existsSync(path.join(root, rel));

function walkRel(root, relDir) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(relPosix(root, full));
    }
  };
  walk(path.join(root, relDir));
  return out.sort();
}

function extractOptions(text) {
  const options = new Set();
  for (const match of text.matchAll(/"(--?[A-Za-z0-9][A-Za-z0-9_-]*)"/g)) options.add(match[1]);
  for (const match of text.matchAll(/'((?:--?)[A-Za-z0-9][A-Za-z0-9_-]*)'/g)) options.add(match[1]);
  return [...options].sort();
}

function targetKind(id) {
  if (id === "kernel") return "kernel";
  if (id.startsWith("bin/")) return "command";
  if (id === "os/sh") return "shell";
  if (id.startsWith("app/")) return "app";
  if (id.startsWith("lib/")) return "shared-library";
  if (id.startsWith("drivers/")) return "driver";
  if (id.includes("/check/")) return "temporary-check-fixture";
  if (["kernel/init", "os/session", "os/display", "kernel/idle", "kernel/drv/pulse"].includes(id)) return "system-image";
  return "artifact";
}

function callerFor(kind, name) {
  switch (kind) {
    case "command": return `os/sh -> exec /bin/${name}`;
    case "shell": return "kernel service manager (/etc/init.conf console-login) -> /bin/login -> /os/sh";
    case "app": return name === 'app/vim' ? 'os/sh -> /bin/vim (installed from /app/vim)' : `os/sh or app launcher -> /${name}`;
    case "kernel": return "ZerOS-PRO/Boot/Load.obr -> kernel/start";
    case "system-image": return "kernel/start -> init/session/display/idle/drv-pulse";
    case "shared-library": return "dynamic loader bindlib / static link helper";
    case "driver": return "kernel drvman /drivers/drivers.index metadata match -> ZBIN kind=3 loader (legacy flat spawn service 46 fallback)";
    case "temporary-check-fixture": return "Toolchain check fixture (not installed)";
    default: return "build pipeline";
  }
}

function linkModeFor(target, kind) {
  if (kind === "temporary-check-fixture") return "compile-only check fixture (no link/install)";
  const flags = target.linkFlags ?? [];
  if (kind === "driver" || target.driver === true) {
    const zbin = "-zbin -driver -pie -slot 0 -flat (ZBIN kind=3 driver; legacy --legacy path keeps flat fallback)";
    return target.driverMeta !== undefined && target.driverMeta !== null
      ? `${zbin}; emits <output>.drvmeta + /drivers/drivers.index`
      : zbin;
  }
  if (flags.includes("-shared")) return "shared library: -shared -slot 0";
  if (flags.includes("-flat")) return "flat driver: -pie -slot 0 -flat";
  if (target.id === "kernel") return "kernel image: -slot 2";
  if (flags.includes("-pie")) return "relocatable program/driver: -pie -slot 0";
  return "default aggregate image";
}

const DIRECT_4096_IO = /\bobr::proc::(?:read|write|readInto|writeFrom)\([^\n;]*\b4096L\b/;
const FD_READ_4096 = /\bobr::fd::read\([^\n;]*\b4096L\b/;

function buildInventory(root) {
  const corpus = readJson(root, "Compiler/Debugger/Tools/ztrace-corpus.json");
  const corpusByCommand = new Map(corpus.commands.map((item) => [item.name, item]));
  const helpSamples = readJson(root, "Documents/Migration/HistoricalHelpSamples.json");
  if (helpSamples.schema !== "zeros.migration.help-samples/1" || helpSamples.commandCount !== 176 || helpSamples.commands.length !== 176) {
    throw new Error("historical help sample snapshot must contain 176 commands");
  }
  const helpByCommand = new Map(helpSamples.commands.map((item) => [item.cmd, item]));

  const sourceFiles = walkRel(root, "ZerOS-PRO/Resource/Bin").map((rel) => {
    const bytes = fs.readFileSync(path.join(root, rel));
    const ext = path.extname(rel);
    const isSource = ext === ".obr" || ext === ".mr";
    const isTopCommand = /^ZerOS-PRO\/Resource\/Bin\/[^/]+\.obr$/.test(rel);
    return {
      path: rel,
      ext,
      source: isSource,
      kind: isTopCommand ? "command-source" : ext === ".mr" ? "library-header" : ext === ".obr" ? "library-object" : "non-source",
      bytes: bytes.length,
      sha256: sha256(bytes),
    };
  });
  const sourceSourceFiles = sourceFiles.filter((file) => file.source);
  const sourceFileSet = new Set(sourceSourceFiles.map((file) => file.path));

  const rawTargets = guestTargets(root);
  const targetSourceSet = new Set();
  let binSourceUsers = new Set();
  const artifacts = rawTargets.map((target) => {
    const kind = targetKind(target.id);
    const name = target.id.startsWith("bin/") ? target.id.slice("bin/".length) : target.id;
    const sources = target.sources.map((source) => relPosix(root, source));
    for (const source of sources) {
      targetSourceSet.add(source);
      if (source.startsWith("ZerOS-PRO/Resource/Bin/")) binSourceUsers.add(source);
    }
    const mainRel = sources[0] ?? "";
    const mainText = mainRel.length > 0 && exists(root, mainRel) ? readText(root, mainRel) : "";
    const options = kind === "command" || kind === "shell" || kind === "app" ? extractOptions(mainText) : [];
    const sourceBytes = sources.reduce((sum, rel) => sum + fs.statSync(path.join(root, rel)).size, 0);
    const sourceText = sources.map((rel) => readText(root, rel)).join("\n");
    const boundaryText = kind === "command" ? mainText : sourceText;
    const usesIoOctets = boundaryText.includes("ioOctets()");
    const direct4096Io = DIRECT_4096_IO.test(boundaryText) || FD_READ_4096.test(boundaryText);
    const literal4096Count = boundaryText.split("4096L").length - 1;
    const corpusEntry = kind === "command" ? corpusByCommand.get(name) : null;
    if (kind === "command" && corpusEntry === undefined) throw new Error(`command ${name} missing from ztrace corpus`);
    const output = target.output === undefined || target.output === ""
      ? `temporary:${target.outputName ?? target.id}`
      : relPosix(root, target.output);
    const historicalHelp = helpByCommand.get(name);
    const positive = kind === "command"
      ? {
          kind: "ztrace-corpus",
          file: "Compiler/Debugger/Tools/ztrace-corpus.json",
          command: corpusEntry.command,
          expectedExit: corpusEntry.exit,
          historicalHelp: historicalHelp === undefined ? null : { status: historicalHelp.status, bytes: historicalHelp.bytes, sha256: historicalHelp.sha256, prefix: historicalHelp.prefix },
        }
      : {
          kind: "build-gate",
          expect: "target builds and loads; source/header/format contract verified",
          commands: [
          "node Toolchain/gate.mjs --only 1,2,3,5",
          "node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs --incremental --verify",
          "node dev/Debug/headless-boot/probe.mjs --timeout=120",
          ],
        };
    const negative = kind === "command"
      ? {
          kind: "option-contract-negative",
          probe: `${name} --definitely-invalid-option`,
          expect: "nonzero usage/error before side effects (Documents/Protocol/Software/CommandInterface.md §1/§3)",
          declaredOptionCount: options.length,
          historicalHelpAvailable: historicalHelp !== undefined,
        }
      : {
          kind: "build/load-reject-gate",
          expect: "invalid/truncated/unauthorized fixtures rejected before replacing live image/space",
          references: [
            "Compiler/ObrCompiler CTest (9/9)",
            "Toolchain/l60-boot-install.test.mjs",
            "Toolchain/dynamic-module-load.test.mjs",
            "Toolchain/image-install-limit.test.mjs",
            "Toolchain/release-install.test.mjs",
          ],
        };
    return {
      id: target.id,
      kind,
      name,
      caller: callerFor(kind, name),
      linkMode: linkModeFor(target, kind),
      linkFlags: target.linkFlags ?? [],
      includeCount: target.includes?.length ?? 0,
      sources,
      mainSource: mainRel,
      options,
      output,
      temporary: target.temporary === true,
      status: kind === "command"
        ? {
            contract: "Documents/Protocol/Software/CommandInterface.md §3 (0 success, 1 general failure, 2 usage, 130 interrupt)",
            corpusFile: "Compiler/Debugger/Tools/ztrace-corpus.json",
            corpusCommand: corpusEntry.command,
            expectedExit: corpusEntry.exit,
            historicalHelpStatus: historicalHelp?.status ?? null,
          }
        : {
            contract: "build/load must succeed; failures leave previous image/space intact",
            buildGate: "Toolchain/gate.mjs --only 1,2,3,5; build-guest --incremental --verify",
          },
      boundaries: {
        sourceBytes,
        usesIoOctets,
        directIo4096: direct4096Io,
        semantic4096Literals: literal4096Count,
        optionCount: options.length,
        sourceCount: sources.length,
      },
      positive,
      negative,
    };
  });

  /* L02 block sweep over all Bin sources. */
  const direct4096Hits = [];
  const ioOctetsSources = [];
  const semantic4096Sites = [];
  for (const file of sourceSourceFiles) {
    const text = readText(root, file.path);
    if (DIRECT_4096_IO.test(text) || FD_READ_4096.test(text)) direct4096Hits.push(file.path);
    if (text.includes("ioOctets()")) ioOctetsSources.push(file.path);
    const literalCount = text.split("4096L").length - 1;
    if (literalCount > 0) semantic4096Sites.push({ path: file.path, count: literalCount });
  }
  if (direct4096Hits.length > 0) throw new Error(`direct 4096L I/O requests remain: ${direct4096Hits.join(", ")}`);

  const commandNames = [...new Set(artifacts.filter((item) => item.kind === "command").map((item) => item.name))].sort();
  const helpNames = new Set(helpSamples.commands.map((item) => item.cmd));
  const historicalMatched = commandNames.filter((name) => helpNames.has(name));
  const historicalRemoved = helpSamples.commands.map((item) => item.cmd).filter((name) => !commandNames.includes(name));
  const newSinceHistorical = commandNames.filter((name) => !helpNames.has(name));
  const sourceOnlyFiles = sourceSourceFiles.map((file) => file.path).filter((rel) => !targetSourceSet.has(rel)).sort();
  const buildOnlySourceFiles = [...targetSourceSet].filter((rel) => !sourceFileSet.has(rel)).sort();
  const nonSourceFiles = sourceFiles.filter((file) => !file.source).map((file) => file.path);

  const inventory = {
    schema: "zeros.migration.command-inventory/1",
    description: `E2 command/bin inventory: union of real guestTargets build list (${artifacts.length} artifacts), Resource/Bin source tree (${sourceSourceFiles.length} sources + ${sourceFiles.length - sourceSourceFiles.length} non-source files) and 176 historical help samples; every artifact lists caller, link mode, options, output, status, boundaries, business positive and negative cases.`,
    policy: {
      sourceUnion: `实际构建清单（Toolchain/Build/Plan.mjs guestTargets）与 Resource/Bin 源树取并集；源文件数 ${sourceSourceFiles.length}，命令数 ${commandNames.length}。`,
      oldHelpSamples: `Documents/Migration/HistoricalHelpSamples.json 固定旧 176 项帮助样本；新增 ${newSinceHistorical.length} 条命令单列。`,
      blockSize: "L02：41 个命令文件集合统一 obr::proc::ioOctets()=262144，直接 I/O 4096L 命中必须为 0；语义 4096 事实（uudecode/uuencode/lex/tee）单列，dd 的记录块长保留为命令选项边界。",
      positiveNegative: "命令业务正例来自 ztrace-corpus.json；负例为选项契约探针（未知选项必须非零且无副作用）；非命令制品业务正/负例引用现有构建、装载与 CTest 门禁。",
    },
    summary: {
      sourceFilesTotal: sourceFiles.length,
      sourceFiles: sourceSourceFiles.length,
      sourceFilesObr: sourceSourceFiles.filter((file) => file.ext === ".obr").length,
      sourceFilesMr: sourceSourceFiles.filter((file) => file.ext === ".mr").length,
      nonSourceFiles: nonSourceFiles.length,
      buildTargets: artifacts.length,
      commandsBuilt: commandNames.length,
      targetKinds: Object.fromEntries([...new Set(artifacts.map((item) => item.kind))].sort().map((kind) => [kind, artifacts.filter((item) => item.kind === kind).length])),
      historicalHelpSamples: helpSamples.commands.length,
      historicalHelpMatched: historicalMatched.length,
      historicalHelpRemoved: historicalRemoved,
      newSinceHistorical,
      sourceOnlyFiles: sourceOnlyFiles.length,
      buildOnlySourceFiles: buildOnlySourceFiles.length,
      binSourceFilesInBuild: sourceSourceFiles.filter((file) => targetSourceSet.has(file.path)).length,
      binSourceFilesNotInBuild: sourceOnlyFiles.length,
      blockSize: {
        scannedSources: sourceSourceFiles.length,
        ioOctetsSources: ioOctetsSources.length,
        directIo4096Hits: direct4096Hits.length,
        semantic4096Sites: semantic4096Sites.length,
        ioOctets: 262144,
      },
      commandsWithOptions: artifacts.filter((item) => item.kind === "command" && item.options.length > 0).length,
      commandOptions: artifacts.filter((item) => item.kind === "command").reduce((sum, item) => sum + item.options.length, 0),
      commandsWithCorpus: artifacts.filter((item) => item.kind === "command" && item.positive.kind === "ztrace-corpus").length,
    },
    sourceTree: sourceFiles,
    historicalHelpSamples: {
      file: "Documents/Migration/HistoricalHelpSamples.json",
      capturedAt: helpSamples.capturedAt,
      count: helpSamples.commands.length,
      matchedCurrent: historicalMatched,
      removed: historicalRemoved,
      newSinceHistorical,
    },
    buildUnion: {
      targetSourceCount: targetSourceSet.size,
      sourceTreeSourceCount: sourceSourceFiles.length,
      sourceOnlyFiles,
      buildOnlySourceCount: buildOnlySourceFiles.length,
      buildOnlySourceFiles,
    },
    blockSizeAudit: {
      ioOctets: 262144,
      contract: "Toolchain/command-stream-block.test.mjs",
      scannedSources: sourceSourceFiles.length,
      ioOctetsSources,
      directIo4096Hits: direct4096Hits,
      semantic4096Sites,
      ddRecordBoundary: "dd record size is a command option/record contract, not a fixed 4 KiB file-I/O request",
    },
    artifacts,
  };
  validateCommandInventory(inventory, root);
  return inventory;
}

function validateCommandInventory(inventory, root) {
  const errors = [];
  if (inventory.schema !== "zeros.migration.command-inventory/1") errors.push("schema mismatch");
  const s = inventory.summary;
  if (s.sourceFilesTotal !== 221) errors.push("source files total must be 221");
  if (s.sourceFiles !== 219 || s.sourceFilesObr !== 210 || s.sourceFilesMr !== 9) errors.push("source tree must be 219 (210 obr + 9 mr)");
  if (s.nonSourceFiles !== 2) errors.push("non-source files must be 2");
  if (s.buildTargets !== 230) errors.push("build targets must be 230");
  if (s.commandsBuilt !== 201) errors.push("commands must be 201");
  if (s.commandsWithCorpus !== s.commandsBuilt) errors.push("every command must have ztrace corpus");
  if (s.historicalHelpSamples !== 176 || s.historicalHelpMatched !== 176 || s.historicalHelpRemoved.length !== 0 || s.newSinceHistorical.length !== s.commandsBuilt - s.historicalHelpMatched) errors.push("historical 176 help sample coverage mismatch");
  if (s.sourceOnlyFiles !== inventory.buildUnion.sourceOnlyFiles.length) errors.push("sourceOnlyFiles count mismatch");
  if (s.binSourceFilesInBuild + s.binSourceFilesNotInBuild !== s.sourceFiles) errors.push("bin source union accounting mismatch");
  if (s.blockSize.scannedSources !== s.sourceFiles || s.blockSize.directIo4096Hits !== 0) errors.push("block size sweep must cover all sources with 0 direct 4096 hits");

  const sourceNames = new Set(inventory.sourceTree.map((file) => file.path));
  if (sourceNames.size !== inventory.sourceTree.length) errors.push("duplicate source tree path");
  const actualSources = walkRel(root, "ZerOS-PRO/Resource/Bin");
  if (actualSources.length !== inventory.sourceTree.length || actualSources.some((rel) => !sourceNames.has(rel))) errors.push("source tree does not match Resource/Bin");
  const actualSourceSet = new Set(inventory.sourceTree.filter((file) => file.source).map((file) => file.path));

  const targetIds = new Set(inventory.artifacts.map((item) => item.id));
  if (targetIds.size !== inventory.artifacts.length) errors.push("duplicate artifact id");
  if (targetIds.size !== s.buildTargets) errors.push("artifact count mismatch");
  const actualTargets = new Set(guestTargets(root).map((target) => target.id));
  if (actualTargets.size !== targetIds.size || [...actualTargets].some((id) => !targetIds.has(id))) errors.push("artifact set does not match guestTargets");
  const commandNames = new Set();
  for (const artifact of inventory.artifacts) {
    for (const field of ["caller", "linkMode", "linkFlags", "sources", "output", "status", "boundaries", "positive", "negative"]) {
      if (!(field in artifact)) errors.push(`${artifact.id} missing ${field}`);
    }
    if (typeof artifact.caller !== "string" || artifact.caller.length === 0) errors.push(`${artifact.id} caller empty`);
    if (typeof artifact.linkMode !== "string" || artifact.linkMode.length === 0) errors.push(`${artifact.id} linkMode empty`);
    if (!Array.isArray(artifact.options)) errors.push(`${artifact.id} options must be array`);
    if (!Array.isArray(artifact.sources) || artifact.sources.length === 0) errors.push(`${artifact.id} sources empty`);
    for (const source of artifact.sources) if (!exists(root, source)) errors.push(`${artifact.id} source missing ${source}`);
    if (!artifact.boundaries || typeof artifact.boundaries.sourceBytes !== "number" || artifact.boundaries.sourceBytes <= 0) errors.push(`${artifact.id} boundaries invalid`);
    if (!artifact.positive || !artifact.negative) errors.push(`${artifact.id} positive/negative missing`);
    if (artifact.kind === "command") {
      commandNames.add(artifact.name);
      if (artifact.positive.kind !== "ztrace-corpus" || artifact.positive.expectedExit === undefined) errors.push(`${artifact.id} command positive missing corpus`);
      if (artifact.negative.kind !== "option-contract-negative" || !artifact.negative.probe.startsWith(`${artifact.name} `)) errors.push(`${artifact.id} command negative probe invalid`);
      if (artifact.status.expectedExit !== artifact.positive.expectedExit) errors.push(`${artifact.id} status exit mismatch`);
    }
  }
  const actualCommands = fs.readdirSync(path.join(root, "ZerOS-PRO/Resource/Bin"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".obr") && readText(root, `ZerOS-PRO/Resource/Bin/${entry.name}`).includes("deRfun main"))
    .map((entry) => entry.name.slice(0, -4)).sort();
  if (actualCommands.length !== s.commandsBuilt || actualCommands.some((name) => !commandNames.has(name))) errors.push("command set does not match Resource/Bin top-level main commands");
  if (inventory.historicalHelpSamples.count !== 176 || inventory.historicalHelpSamples.matchedCurrent.length !== 176) errors.push("historical help sample section mismatch");
  if (inventory.buildUnion.sourceOnlyFiles.some((rel) => !actualSourceSet.has(rel))) errors.push("sourceOnlyFiles contains non-source path");
  if (inventory.blockSizeAudit.directIo4096Hits.length !== 0 || inventory.blockSizeAudit.scannedSources !== s.sourceFiles) errors.push("blockSizeAudit invalid");
  if (errors.length > 0) throw new Error(`command inventory invalid: ${errors.slice(0, 20).join("; ")}`);
}

function renderMarkdown(inventory) {
  const s = inventory.summary;
  const lines = [];
  lines.push("# E2 命令与构建制品清点归档");
  lines.push("");
  lines.push("> 机器源：[CommandInventory.json](./CommandInventory.json)（schema `zeros.migration.command-inventory/1`）。");
  lines.push("");
  lines.push(`本归档取实际构建清单（\`Toolchain/Build/Plan.mjs\` 的 \`guestTargets\`）与 \`ZerOS-PRO/Resource/Bin\` 源树的并集，并纳入旧 176 项帮助样本快照 \`HistoricalHelpSamples.json\`。${s.sourceFiles} 份 Bin 源（${s.sourceFilesObr} \`.obr\` + ${s.sourceFilesMr} \`.mr\`，另有 ${s.nonSourceFiles} 份非源文件）对应 ${s.commandsBuilt} 条命令与 ${s.buildTargets} 个构建 target。`);
  lines.push("");
  lines.push("## 摘要");
  lines.push("");
  lines.push("| 项 | 数量 |");
  lines.push("| --- | ---: |");
  for (const [key, value] of [
    ["Bin source files", s.sourceFiles],
    ["  .obr", s.sourceFilesObr],
    ["  .mr", s.sourceFilesMr],
    ["non-source files", s.nonSourceFiles],
    ["build targets", s.buildTargets],
    ["commands", s.commandsBuilt],
    ["commands with corpus", s.commandsWithCorpus],
    ["commands with options", s.commandsWithOptions],
    ["command option literals", s.commandOptions],
    ["historical help samples", s.historicalHelpSamples],
    ["  matched current commands", s.historicalHelpMatched],
    ["  removed", s.historicalHelpRemoved.length],
    ["  new since historical", s.newSinceHistorical.length],
    ["source-only Bin files (headers etc)", s.sourceOnlyFiles],
    ["build-only source files outside Bin", s.buildOnlySourceFiles],
    ["L02 scanned Bin sources", s.blockSize.scannedSources],
    ["L02 direct 4096L I/O hits", s.blockSize.directIo4096Hits],
  ]) lines.push(`| ${key} | ${String(value)} |`);
  lines.push("");
  lines.push("target 类型：" + Object.entries(s.targetKinds).map(([kind, count]) => `${kind}=${String(count)}`).join("，") + "。");
  lines.push("");
  lines.push("## 构建制品（每个 target 的调用者/链接方式/选项/输出/状态/边界/正负例均在 JSON）");
  lines.push("");
  lines.push("| ID | 类型 | 链接方式 | 选项数 | 输出 | 状态 | 正例 | 负例 |");
  lines.push("| --- | --- | --- | ---: | --- | --- | --- | --- |");
  for (const item of inventory.artifacts) {
    const status = item.kind === "command" ? `exit ${String(item.status.expectedExit)}` : "build/load";
    const pos = item.kind === "command" ? `corpus: \`${item.positive.command}\`` : "build-gate + probe";
    const neg = item.kind === "command" ? `\`${item.negative.probe}\` -> nonzero` : "load/build reject gate";
    lines.push(`| \`${item.id}\` | ${item.kind} | ${item.linkMode} | ${String(item.options.length)} | \`${item.output}\` | ${status} | ${pos} | ${neg} |`);
  }
  lines.push("");
  lines.push("## 历史帮助样本与 L02 块长");
  lines.push("");
  lines.push(`- 旧 176 项帮助样本全部仍为当前命令；新增 ${s.newSinceHistorical.length} 条：${s.newSinceHistorical.map((name) => `\`${name}\``).join(", ")}。`);
  lines.push(`- L02 扫描全部 ${String(s.blockSize.scannedSources)} 份 Bin 源：使用 \`obr::proc::ioOctets()\` 的源 ${String(s.blockSize.ioOctetsSources)} 个，直接 I/O 固定 \`4096L\` 命中 ${String(s.blockSize.directIo4096Hits)}；语义 4096 出现 ${String(s.blockSize.semantic4096Sites)} 个文件（uudecode/uuencode/lex/tee 事实），dd 记录块长保留为命令选项边界。`);
  lines.push(`- 源树并集：仅存在于源树未直接进入 target sources 的 Bin 文件 ${String(s.sourceOnlyFiles)} 个（.mr 头等）；仅存在于构建目标、不在 Bin 源树的源文件 ${String(s.buildOnlySourceFiles)} 个（kernel/app/system/lib/driver）。`);
  lines.push("");
  lines.push("## 复现");
  lines.push("");
  lines.push("```sh");
  lines.push("node Toolchain/command-inventory.mjs --write");
  lines.push("node Toolchain/command-inventory.mjs --check");
  lines.push("node Toolchain/command-inventory.test.mjs");
  lines.push("```");
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function main(argv = process.argv.slice(2)) {
  const args = resolveArg(argv);
  if (!args.write && !args.check) {
    process.stderr.write("用法: command-inventory.mjs --write | --check [--root=<repo>]\n");
    process.exit(2);
  }
  const inventory = buildInventory(args.root);
  const json = `${JSON.stringify(inventory, null, 2)}\n`;
  const markdown = renderMarkdown(inventory);
  const outputs = [
    ["Documents/Migration/CommandInventory.json", json],
    ["Documents/Migration/CommandInventory.md", markdown],
  ];
  if (args.write) {
    for (const [rel, text] of outputs) {
      const target = path.join(args.root, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text, "utf8");
      process.stdout.write(`wrote: ${rel}\n`);
    }
    process.stdout.write(`[command-inventory] sources=${String(inventory.summary.sourceFiles)} targets=${String(inventory.summary.buildTargets)} commands=${String(inventory.summary.commandsBuilt)} oldHelp=${String(inventory.summary.historicalHelpSamples)} options=${String(inventory.summary.commandOptions)} direct4096=${String(inventory.summary.blockSize.directIo4096Hits)}\n`);
    return;
  }
  let stale = 0;
  for (const [rel, text] of outputs) {
    const target = path.join(args.root, rel);
    if (!fs.existsSync(target) || fs.readFileSync(target, "utf8") !== text) {
      stale += 1;
      process.stderr.write(`stale: ${rel}\n`);
    }
  }
  if (stale > 0) process.exit(1);
  process.stdout.write(`[command-inventory] archive ok; ${JSON.stringify(inventory.summary)}\n`);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
export { buildInventory, renderMarkdown, validateCommandInventory };
