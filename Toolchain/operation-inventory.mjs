import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { buildInventory as buildCommandInventory, code } from "./command-inventory.mjs";
import { digest, files, gate, indexed, json, read, requireKeys, runInventoryCli, sourcePath, validateSnapshot }
  from "./inventory-support.mjs";

const protocolRoot = "Documents/Protocol";
const registryFile = `${protocolRoot}/protocols.json`;
const machineFile = "ZerOS-PRO/Hardware/Machine/MachineSpec.json";
const kabiDocument = `${protocolRoot}/PhysicalHardware/Cpu/ZKABI2.md`;
const unsupportedStatement = "未登记服务 UNSUPPORTED，不得按旧编号猜测或开放未评审的提权入口";
const libraryRoot = "Compiler/ObrCompiler/lib/obr";
const kernel = "ZerOS-PRO/Kernel";
const kabi = (...names) => names.map((name) => `ZKABI2.KABIOperation.${name}`);
const protocolId = /^Z[A-Z]{1,6}[1-9][0-9]*$/u;
const normativeDocument = (file) => file.startsWith("PhysicalHardware/") && file.endsWith(".md") && sourcePath(file);

// Cross-layer capabilities worth locating independently of the schema walk.
// These links describe the relevant contracts, not the implementation status
// of every operation mentioned in a feature.
const capabilities = [
  ["cpu.platform", ["Compiler/ObrCompiler/src/zcp3/Zcp3Platform.cpp", "ZerOS-PRO/Hardware/Cpu/Native/Zcp3Core.ts", "ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts"],
    ["ZCP3.Instruction.platform"], "Toolchain/w47-c1intrinsic.test.mjs"],
  ["filesystem.checked-removal", [`${kernel}/Sys/kabimetapath.obr`, `${libraryRoot}/abi/core.obr`, "ZerOS-PRO/Hardware/Nas/Server/nas-fs.mjs"],
    ["ZKABI2.KABIOperation.removeChecked", "ZNP2.NPOperation.removeChecked"], "Toolchain/kabi-remove-checked.test.mjs"],
  ["hardware.public-info", [`${kernel}/Sys/kabihardware.obr`, `${libraryRoot}/abi/core.obr`, "ZerOS-PRO/Resource/Bin/display.obr", "ZerOS-PRO/Resource/Bin/lscpu.obr"],
    kabi("hardwareInfo", "displayMode"), "Toolchain/kabi-hardware.test.mjs"],
  ["process.resource-stats", [`${kernel}/Proc/proc.obr`, `${kernel}/Sys/kabiinspect.obr`, "ZerOS-PRO/Resource/Procps/procview.obr", "ZerOS-PRO/Resource/Bin/ps.obr", "ZerOS-PRO/Resource/Bin/top.obr"],
    kabi("systemStats", "taskStats", "threadStats"), "Toolchain/kabi-resource.test.mjs"],
  ["memory.digest", [`${kernel}/Sys/kabi.obr`, "ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts"],
    kabi("digest"), "Toolchain/kabi-hardware.test.mjs"],
  ["image.private-cache", [`${kernel}/Sys/kabiprivate.obr`, "ZerOS-PRO/Hardware/Cpu/Native/ZbinRuntime.ts", `${libraryRoot}/sys/nas.obr`, "ZerOS-PRO/Hardware/Nas/Server/nas-private.mjs"],
    [...kabi("privateRecord"), "ZNP2.NPOperation.privateRecord"], "Toolchain/nas-private.test.mjs"],
  ["boot.rom", ["ZerOS-PRO/Boot/Bios.obr", "ZerOS-PRO/Boot/Logo.obr", "ZerOS-PRO/Boot/Load.obr"],
    ["ZVHP2.VHPOperation.start", "ZGP2.Draw.glyphs", "ZDP2.DPOperation.present"], "Toolchain/firmware-boot.test.mjs"],
  ["boot.init", [`${kernel}/Init/start.obr`, `${kernel}/Init/handoff.obr`, `${kernel}/Init/readiness.obr`],
    ["ZVHP2.VHPOperation.start", "ZDP2.DPOperation.feedback"], "Toolchain/firmware-boot.test.mjs"],
  ["boot.ap", ["ZerOS-PRO/Hardware/Machine/BringupSpec.json"],
    ["ZCP3.CPOperation.create", "ZCP3.CPOperation.restore", "ZCP3.CPOperation.resume"], "Toolchain/core-topology.test.mjs"],
  ["image.load-and-bind", [`${kernel}/Exec/loader.obr`, `${kernel}/Exec/dynbind.obr`, `${kernel}/Exec/spawn.obr`],
    kabi("bindlib", "symbol", "spawn", "exec"), "Toolchain/dynamic-module-load.test.mjs"],
  ["fault.trap", [`${kernel}/Arch/trap.obr`, "ZerOS-PRO/Hardware/Cpu/Enum/FaultCode.ts"],
    ["ZCP3.Instruction.trapset", "ZCP3.Instruction.trapret", "ZIRQ2.IRQOperation.claim"], "Toolchain/zcp3-exec.test.mjs"],
  ["fault.crashlog", [`${kernel}/Sys/crashlog.obr`, `${kernel}/Sys/audit.obr`],
    [...kabi("audit"), "ZNP2.NPOperation.write"], "Toolchain/diagnostics.test.mjs"],
  ["kabi.dispatch-and-cancel", [`${kernel}/Sys/kabi.obr`, `${libraryRoot}/abi/core.obr`],
    [...kabi("identity", "read", "write"), "ZXD2.Status.UNSUPPORTED", "ZXD2.Status.CANCELLED"], "Toolchain/kabi-kernel.test.mjs"],
  ["process.session-and-jobs", [`${kernel}/Proc/proc.obr`, `${kernel}/Sys/session.obr`],
    kabi("exit", "wait", "signal", "group", "session"), "Toolchain/d2-jobs-signals.test.mjs"],
  ["filesystem.metadata", [`${kernel}/Sys/fsmeta.obr`, `${kernel}/Fs/vfs.obr`],
    ["ZNP2.NPOperation.statx", "ZNP2.NPOperation.getxattr", "ZNP2.NPOperation.setxattr"], "Toolchain/metadata-foundation.test.mjs"],
  ["terminal.input", ["ZerOS-PRO/Hardware/Keyboard/Host/InputHostBridge.ts"],
    ["ZKP2.KPOperation.read", "ZPP2.PPOperation.read", ...kabi("terminal", "setterminal", "pty")], "Toolchain/input-host-bridge.test.mjs"],
  ["fault.sandbox", ["ZerOS-PRO/Hardware/Sandbox/Bootstrap/SandboxRuntime.ts"],
    ["ZSP2.SPOperation.status", "ZSP2.SPOperation.destroy"], "Toolchain/sandbox-capacity.test.mjs"],
  ["device.lifecycle", ["ZerOS-PRO/Hardware/Expansion/Host/Zxd2Device.ts", "ZerOS-PRO/Hardware/Motherboard/Host/FaultDelivery.ts"],
    ["ZVHP2.VHPOperation.enumerate", "ZVHP2.VHPOperation.revoke", "ZXD2.XDOperation.cancel", "ZXD2.Status.LOST"], "Toolchain/zxd2-transport.test.mjs"],
  ["network.nic", ["Driver/Nic/niclib.obr", "ZerOS-PRO/Hardware/Nic/Test/NicSelfCheck.ts"],
    ["ZNC2.NCOperation.link", "ZNC2.NCOperation.tx", "ZNC2.NCOperation.rx"], "Toolchain/nic-stream.test.mjs"],
];

function declarationNames(file, text) {
  const names = new Set();
  if (/\.[cm]?[jt]sx?$/u.test(file)) {
    const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    function visit(node) {
      if (node.name && ts.isIdentifier(node.name) && ts.isDeclarationName(node.name)) names.add(node.name.text);
      ts.forEachChild(node, visit);
    }
    visit(tree);
  } else {
    for (const [, symbol] of code(text).matchAll(/\b(?:deRfun|fn|struct|class|enum|trait|type|const|static)\s+([\w:]+)/gu)) {
      names.add(symbol);
      names.add(symbol.split("::").at(-1));
    }
  }
  return names;
}

export function buildInventory(root) {
  const registry = json(root, registryFile);
  const registered = indexed(registry.protocols, (entry) => entry.id, "active protocol");
  const schemas = new Set(files(root, `${protocolRoot}/PhysicalHardware`, (file) => file.endsWith(".schema.json")));
  requireKeys(indexed(registry.protocols, (entry) => entry.schema.path, "registered protocol schema"), schemas,
    "protocol registry versus installed schema documents");

  const sourceCache = new Map();
  function source(file) {
    if (!sourcePath(file)) throw new Error(`non-product source: ${file}`);
    if (!sourceCache.has(file)) sourceCache.set(file, read(root, file));
    return sourceCache.get(file);
  }
  const protocols = registry.protocols.map((entry) => {
    if (!protocolId.test(entry.id) || !normativeDocument(entry.document)) throw new Error(`${entry.id}: invalid protocol identity or document path`);
    const rawSchema = read(root, entry.schema.path);
    const schema = JSON.parse(rawSchema);
    const document = `${protocolRoot}/${entry.document}`;
    if (schema.id !== entry.id || schema.version !== entry.schema.version || schema.document !== entry.document
        || digest(rawSchema) !== entry.schema.sha256 || digest(read(root, document)) !== entry.documentSha256
        || schema.documentSha256 !== entry.documentSha256 || digest(JSON.stringify(schema.tables)) !== schema.fieldTableSha256) {
      throw new Error(`${entry.id}: schema and normative document do not match registry identity`);
    }
    const tables = indexed(schema.tables, (table) => table.name, `${entry.id} schema table`);
    if (!tables.has("Config") || tables.size < 2) throw new Error(`${entry.id}: missing configuration or operation table`);
    for (const table of tables.values()) {
      if (!table.rows.length) throw new Error(`${entry.id}.${table.name}: empty schema table`);
      indexed(table.rows, (row) => row.name, `${entry.id}.${table.name} row name`);
      if (table.name !== "Config") indexed(table.rows, (row) => row.code, `${entry.id}.${table.name} operation code`);
    }
    const contacts = entry.consumers ?? [];
    if (!contacts.length) throw new Error(`${entry.id}: no registered consumer`);
    indexed(contacts, (item) => `${item.path}#${item.symbol}`, `${entry.id} consumer`);
    for (const { path: file, symbol } of contacts) {
      if (!sourcePath(file)) throw new Error(`${entry.id}: registered consumer is not a current product source: ${file}#${symbol}`);
      const declared = declarationNames(file, source(file));
      if (!symbol || symbol.split(",").some((name) => !declared.has(name.trim()))) {
        throw new Error(`${entry.id}: registered consumer declaration missing: ${file}#${symbol}`);
      }
    }
    return { id: entry.id, scope: entry.scope, document, schema: entry.schema.path, version: schema.version,
      config: tables.get("Config").rows, tables: schema.tables.filter((table) => table.name !== "Config"), contacts };
  });
  const operations = protocols.flatMap((protocol) => protocol.tables.flatMap((table) => table.rows.map((row) => ({
    id: `${protocol.id}.${table.name}.${row.name}`, protocol: protocol.id, table: table.name,
    code: row.code, contract: row.contract,
  }))));
  const operationIds = indexed(operations, (item) => item.id, "registered operation");

  const cancellations = registry.tombstones.map((tomb) => {
    const successors = [...new Set(tomb.replacedBy?.match(/\bZ[A-Z]+[0-9]+\b/gu) ?? [])];
    if (!protocolId.test(tomb.id) || !normativeDocument(tomb.document) || registered.has(tomb.id) || !successors.length
        || successors.some((id) => !registered.has(id))
        || !tomb.reason?.trim() || !/^\d{4}-\d{2}-\d{2}$/u.test(tomb.withdrawnIn) || !/^[0-9a-f]{64}$/u.test(tomb.schemaSha256)) {
      throw new Error(`${tomb.id}: withdrawn protocol lacks complete signoff or has an invalid successor`);
    }
    if (fs.existsSync(path.join(root, protocolRoot, tomb.document))) {
      throw new Error(`${tomb.id}: withdrawn protocol document still exists: ${tomb.document}`);
    }
    return { id: tomb.id, disposition: "explicit-cancel", successors, productSignoff: {
      record: `${registryFile}#tombstones/${tomb.id}`, owner: "protocol registry", date: tomb.withdrawnIn,
      reason: tomb.reason, withdrawnDocument: tomb.document, withdrawnSchemaSha256: tomb.schemaSha256,
    } };
  });
  indexed(cancellations, (item) => item.id, "withdrawn protocol");
  if (!read(root, kabiDocument).includes(unsupportedStatement) || !operationIds.has("ZXD2.Status.UNSUPPORTED")) {
    throw new Error("ZKABI2: the normative rule for unregistered services is missing");
  }
  const unregisteredService = { disposition: "explicit-cancel", status: "ZXD2.Status.UNSUPPORTED",
    productSignoff: { record: `${kabiDocument} §3`, owner: "normative protocol", statement: unsupportedStatement },
    test: "node Toolchain/kabi-kernel.test.mjs --probe-only", fixture: "Toolchain/fixtures/kabi-kernel.obr" };
  source(unregisteredService.fixture);

  const commands = buildCommandInventory(root);
  const builtBy = new Map();
  for (const { id, sources } of commands.artifacts) {
    for (const file of sources) {
      if (!builtBy.has(file)) builtBy.set(file, []);
      builtBy.get(file).push(id);
    }
  }
  const tokenPattern = (ids) => new RegExp(`(?<![A-Za-z0-9])(?:${ids.join("|")})(?![A-Za-z0-9])`, "gu");
  if (cancellations.length) {
    const withdrawn = tokenPattern(cancellations.map(({ id }) => id));
    for (const [file] of builtBy) {
      const hit = [...source(file).matchAll(withdrawn)][0];
      if (hit) throw new Error(`withdrawn protocol ${hit[0]} referenced by build input ${file}`);
    }
  }

  // Include linked guest/ROM sources, public library sources, and live host/tool
  // code. Driver probes and unlinked examples are not counted as build users.
  const scanRoots = ["ZerOS-PRO/Hardware", libraryRoot, "Compiler/ObrCompiler/src",
    "Compiler/Debugger/Tools", "Compiler/ObrLanguageTools/src", "Compiler/ObrLanguageTools/codecs"];
  const live = (file) => /\.(?:[cm]?[jt]sx?|obr|mr|cpp|hpp|h|rs|json)$/u.test(file)
    && !/\/(?:test|tests|fixtures)\/|(?:\.test|[._]generated)\./iu.test(file);
  const productSources = new Set([...builtBy.keys(), ...scanRoots.flatMap((dir) => files(root, dir, live))]);
  const references = new Map([...registered.keys()].map((id) => [id, []]));
  const active = tokenPattern([...registered.keys()]);
  for (const file of [...productSources].sort()) {
    const ids = new Set([...source(file).matchAll(active)].map(([id]) => id));
    for (const id of ids) references.get(id).push(file);
  }
  const consumers = protocols.map(({ id, contacts }) => ({
    protocol: id,
    registered: contacts.map((contact) => ({ ...contact, targets: builtBy.get(contact.path) ?? [] })),
    literalReferences: references.get(id),
    linkedLiteralReferences: references.get(id).filter((file) => builtBy.has(file)),
  }));

  const features = capabilities.map(([id, sources, operations, test]) => {
    for (const op of operations) {
      if (!operationIds.has(op)) throw new Error(`${id}: unknown capability basis ${op}`);
    }
    source(test);
    const inputs = sources.map((file) => ({ path: file, targets: builtBy.get(file) ?? [], sha256: digest(source(file)) }));
    return { id, sources: inputs, operations, test };
  });

  const deviceSpec = json(root, machineFile);
  const devices = [...indexed(deviceSpec.devices, (item) => item.deviceId, "platform device").values()];
  const publicModules = files(root, libraryRoot, (file) => file.endsWith(".manifest"));
  const linkedModules = commands.artifacts.filter((artifact) => ["shared-library", "driver"].includes(artifact.role))
    .map(({ id, role, image, sources }) => ({ id, role, kindCode: image.kindCode, sources }));
  const commandCapabilities = commands.artifacts.filter((artifact) => artifact.role === "command")
    .map(({ id, sources, options, example }) => ({ id, source: sources[0], options, example }));
  return {
    schema: "zeros.migration.operation-inventory/2",
    inputs: { registry: registryFile, machine: machineFile, commandInventory: "Toolchain/command-inventory.mjs" },
    verification: { gate, schemasAndVectors: "Toolchain/protocol-source.test.mjs", protocolConsumers: "Toolchain/protocol-check.mjs" },
    summary: { protocols: protocols.length, operations: operations.length, cancellations: cancellations.length,
      features: features.length, platformDevices: devices.length, linkedModules: linkedModules.length,
      publicModules: publicModules.length, commands: commandCapabilities.length },
    protocols: protocols.map(({ tables, contacts, ...protocol }) => ({ ...protocol,
      operations: operations.filter((op) => op.protocol === protocol.id).map((op) => op.id) })),
    operations,
    cancellations,
    unregisteredService,
    features,
    devices,
    librariesAndDrivers: { publicModules, linkedModules },
    commands: commandCapabilities,
    consumers,
  };
}

export function validateInventory(inventory, root) {
  validateSnapshot(inventory, buildInventory(root));
}

export function renderMarkdown(inventory) {
  const { summary, protocols, cancellations, features, verification } = inventory;
  return [
    "# 当前协议与能力清单", "",
    "> 机器可读：[OperationInventory.json](./OperationInventory.json)", "",
    `${summary.protocols} 份活动协议、${summary.operations} 条非配置表记录、${summary.features} 个跨层能力接点、${summary.platformDevices} 个平台设备。`,
    "配置、操作码及状态来自登记的 schema；消费者符号是已核对的声明接点，源码中的协议 ID 只是字面引用。两者均不等于运行时验收。", "",
    "| 协议 | 规范范围 | 非配置记录 |", "| --- | --- | ---: |",
    ...protocols.map((item) => `| [${item.id}](../Protocol/${item.document.slice(protocolRoot.length + 1)}) | ${item.scope} | ${item.operations.length} |`), "",
    "## 跨层能力接点", "", ...features.map((item) => `- \`${item.id}\`：\`${item.test}\``), "",
    "## 有规范依据的退役", "",
    ...cancellations.map((item) => `- \`${item.id}\` → ${item.successors.map((id) => `\`${id}\``).join("、")}：${item.productSignoff.reason}`),
    "- ZKABI2 §3：未登记的服务返回 `UNSUPPORTED`；内核接收端有单独的拒绝与取消用例。", "",
    "完整验收：", "", "```sh", verification.gate, "```", "",
  ].join("\n");
}

runInventoryCli(import.meta.url, "OperationInventory", buildInventory, renderMarkdown);
