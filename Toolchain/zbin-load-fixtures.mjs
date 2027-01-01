/**
 * W31 L60 real ZBIN/ZCP3 load-matrix and failure-corpus fixture generator.
 *
 * Real payloads are emitted by the ObrCompiler `zbin-tool` (ZbinEmitter.cpp) from
 * canonical ZCP3 `.zasm` sources, with relative `obr-zbin-debug 1` sidecars.
 * Matrix payloads cover kernel/user/driver/AP executables and shared libraries at
 * exact effective imageBytes 2/16/32/64 MiB. Large effective sizes use the ZBIN
 * DATA zero-fill extension (memorySize > fileSize) plus compact file-backed RO
 * text and DATA prefixes, so fixture files stay small while ZbinImage/ImageContract
 * and ZbinRuntime see and map the full effective image. Programs touch the DATA
 * tail word to prove the full mapping is present, zero-initialised and writable.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const MIB = 1024n * 1024n;
export const MATRIX_SIZES_MIB = [2, 16, 32, 64];
export const MATRIX_TARGETS = MATRIX_SIZES_MIB.map((mib) => BigInt(mib) * MIB);
export const IMAGE_BUDGET_OCTETS = 67108864n;
export const TEXT_WORD = 0x000a4b4f2d36304cn; // little-endian bytes "L60-OK\n\0"

export const ROLE_CONFIGS = {
  kernel: {
    id: "kernel",
    kind: "executable",
    inspectRole: "exec",
    runtimeRole: "exec",
    supervisor: true,
    stackBytes: 65536,
    entrySymbol: "kernel_entry",
    debugFile: "kernel.obr",
    debugFunction: "kernelEntry",
    label: "KERNEL!!",
  },
  user: {
    id: "user",
    kind: "executable",
    inspectRole: "exec",
    runtimeRole: "exec",
    supervisor: false,
    stackBytes: 65536,
    entrySymbol: "main",
    debugFile: "user.obr",
    debugFunction: "main",
    label: "USERPRG!",
  },
  driver: {
    id: "driver",
    kind: "driver",
    inspectRole: "driver",
    runtimeRole: "driver",
    supervisor: false,
    stackBytes: 65536,
    entrySymbol: "driver_entry",
    debugFile: "driver.obr",
    debugFunction: "driverEntry",
    label: "DRIVER!!",
  },
  ap: {
    id: "ap",
    kind: "executable",
    inspectRole: "exec",
    runtimeRole: "exec",
    supervisor: true,
    stackBytes: 65536,
    entrySymbol: "ap_entry",
    debugFile: "ap.obr",
    debugFunction: "apEntry",
    label: "APCORE!!",
  },
};

export const LIBRARY_CONFIG = {
  id: "library",
  moduleName: "matlib",
  kind: "shared",
  inspectRole: "library",
  debugFile: "matlib.obr",
  debugFunction: "libFn",
  label: "LIBMAT!!",
  dataValue: 21n,
};

export const MAIN_LIBRARY_CONFIG = {
  debugFile: "mainlib.obr",
  debugFunction: "main",
  label: "MAINLIB!",
};

export function labelWord(label) {
  assert.equal(label.length, 8, "phase label must be 8 ASCII bytes");
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(label.charCodeAt(index) & 0xff);
  }
  return value;
}

export function zbinToolPath(repo) {
  const tool = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "zbin-tool.exe" : "zbin-tool");
  assert.ok(fs.existsSync(tool), `zbin-tool is missing at ${tool}; build ObrCompiler first`);
  return tool;
}

export function createFixtureContext(repo, workDir) {
  fs.mkdirSync(workDir, { recursive: true });
  return {
    repo,
    workDir,
    tool: zbinToolPath(repo),
    counter: 0,
  };
}

function nextStem(ctx, name) {
  ctx.counter += 1;
  return `${String(ctx.counter).padStart(2, "0")}-${name}`;
}

function runTool(ctx, args) {
  const result = spawnSync(ctx.tool, args, {
    cwd: ctx.workDir,
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000,
  });
  assert.equal(
    result.status,
    0,
    `zbin-tool ${args.join(" ")} failed (status ${String(result.status)}):\n${result.stdout}\n${result.stderr}`,
  );
  return result;
}

function sitesText(count, startLine, file, fn) {
  const lines = [];
  for (let index = 0; index < count; index += 1) {
    lines.push(`${startLine + index}\t${file}\t${fn}`);
  }
  return `${lines.join("\n")}\n`;
}

function paddedText(parts, totalLength) {
  const bytes = Buffer.alloc(totalLength, 0);
  let cursor = 0;
  for (const part of parts) {
    const encoded = Buffer.from(part.text, "ascii");
    const at = part.offset ?? cursor;
    assert.ok(at + encoded.length <= totalLength, "fixture text fits section");
    encoded.copy(bytes, at);
    cursor = at + encoded.length;
  }
  return bytes;
}

function u64Bytes(value) {
  const bytes = Buffer.alloc(8, 0);
  bytes.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), 0);
  return bytes;
}

/** Emit one ZBIN payload through zbin-tool (ZbinEmitter) with debug sidecar. */
export function buildZasmFixture(ctx, { name, kind, source, sites, basePc = "0x1000" }) {
  const stem = nextStem(ctx, name);
  const zasmPath = path.join(ctx.workDir, `${stem}.zasm`);
  const sitesPath = path.join(ctx.workDir, `${stem}.sites.tsv`);
  const zbinPath = path.join(ctx.workDir, `${stem}.zbin`);
  const debugPath = path.join(ctx.workDir, `${stem}.zbin.debug`);
  fs.writeFileSync(zasmPath, source, "utf8");
  fs.writeFileSync(sitesPath, sites, "utf8");
  runTool(ctx, [
    "build",
    path.basename(zasmPath),
    "--kind",
    kind,
    "-o",
    path.basename(zbinPath),
    "--sites",
    path.basename(sitesPath),
    "--debug",
    path.basename(debugPath),
    "--base-pc",
    basePc,
    "--quiet",
  ]);
  return {
    bytes: new Uint8Array(fs.readFileSync(zbinPath)),
    debugBytes: new Uint8Array(fs.readFileSync(debugPath)),
    paths: { zasmPath, sitesPath, zbinPath, debugPath },
  };
}

function roleExecutableSource(config, { dataMemorySize, dataTailOffset }) {
  const ro = paddedText(
    [
      { text: config.label, offset: 0 },
      { text: "W31-L60-MATRIX", offset: 8 },
    ],
    64,
  );
  const data = Buffer.alloc(32, 0);
  return [
    `.kind ${config.kind}`,
    ".entry 0",
    `.stack ${config.stackBytes}`,
    `.ro ${ro.toString("hex")}`,
    `.data ${data.toString("hex")}`,
    `.datamem ${dataMemorySize}`,
    ".export ro_label ro 0 64",
    ".export data_out data 0 8",
    `.export data_tail data ${dataTailOffset} 8`,
    `.export ${config.entrySymbol} code 0 256`,
    ".reloc code 8 0 address 0",
    ".reloc code 40 1 address 0",
    ".reloc code 104 2 address 0",
    "const r1,0,0,0,0,0",
    "load r2,r1,0,0,8,0",
    "const r3,0,0,0,0,0",
    "store 0,r3,r2,0,8,0",
    "add r4,r2,r2,0,0,0",
    "store 0,r3,r4,0,8,8",
    "const r5,0,0,0,0,0",
    "store 0,r5,r4,0,8,0",
    "load r6,r5,0,0,8,0",
    "store 0,r3,r6,0,8,16",
    `const r7,0,0,0,0,${TEXT_WORD.toString(10)}`,
    "store 0,r3,r7,0,8,24",
    "const r8,0,0,0,0,8",
    "sub r9,r63,r8,0,0,0",
    "store 0,r9,r4,0,8,0",
    "halt",
    "",
  ].join("\n");
}

function librarySource({
  dataMemorySize,
  dataTailOffset,
  omitDataExport = false,
  dataValue = LIBRARY_CONFIG.dataValue,
  label = LIBRARY_CONFIG.label,
}) {
  const ro = paddedText(
    [
      { text: label, offset: 0 },
      { text: "W31-L60-LIBRARY", offset: 8 },
    ],
    64,
  );
  const data = Buffer.alloc(32, 0);
  u64Bytes(dataValue).copy(data, 0);
  Buffer.from("LIBDATA!", "ascii").copy(data, 8);
  const symbols = [
    ".export lib_fn code 0 96",
    ".export lib_ro ro 0 64",
    ...(omitDataExport ? [] : [".export lib_data data 0 8"]),
    `.export lib_tail data ${dataTailOffset} 8`,
  ];
  // symbols: 0 lib_fn, 1 lib_ro, 2 lib_data (unless omitted), 3/2 lib_tail
  const tailSymbolIndex = omitDataExport ? 2 : 3;
  return [
    ".kind shared",
    ".entry 0",
    ".stack 0",
    `.ro ${ro.toString("hex")}`,
    `.data ${data.toString("hex")}`,
    `.datamem ${dataMemorySize}`,
    ...symbols,
    `.reloc code 8 1 address 0`,
    `.reloc code 40 ${tailSymbolIndex} address 0`,
    "const r1,0,0,0,0,0",
    "load r0,r1,0,0,8,0",
    "const r2,0,0,0,0,0",
    "store 0,r2,r0,0,8,0",
    "load r3,r2,0,0,8,0",
    "jump 0,r61,0,0,0,0",
    "",
  ].join("\n");
}

/** Build a kernel/user/driver/AP executable at exact effective imageBytes target. */
export function buildRoleExecutable(ctx, inspect, roleId, target, { verify = true } = {}) {
  const config = ROLE_CONFIGS[roleId];
  assert.ok(config !== undefined, `unknown role ${roleId}`);
  const targetBytes = BigInt(target);
  const fileDataBytes = 32n;
  const sites = sitesText(16, 100, config.debugFile, config.debugFunction);
  const base = buildZasmFixture(ctx, {
    name: `${roleId}-base`,
    kind: config.kind,
    source: roleExecutableSource(config, { dataMemorySize: fileDataBytes, dataTailOffset: fileDataBytes - 8n }),
    sites,
  });
  const baseInspection = inspect(base.bytes, { role: config.inspectRole });
  const delta = targetBytes - baseInspection.effectiveImageBytes;
  assert.ok(delta > 0n, `${roleId} base effective image already exceeds ${targetBytes.toString()}`);
  const dataMemorySize = fileDataBytes + delta;
  const dataTailOffset = dataMemorySize - 8n;
  const final = buildZasmFixture(ctx, {
    name: `${roleId}-${targetBytes.toString()}`,
    kind: config.kind,
    source: roleExecutableSource(config, { dataMemorySize, dataTailOffset }),
    sites,
  });
  if (verify) {
    const inspection = inspect(final.bytes, { role: config.inspectRole });
    assert.equal(inspection.effectiveImageBytes, targetBytes, `${roleId} effective imageBytes exact`);
  }
  const word = labelWord(config.label);
  return {
    id: roleId,
    config,
    target: targetBytes,
    dataMemorySize,
    dataTailOffset,
    labelWord: word,
    doubleWord: BigInt.asUintN(64, word + word),
    expectedSteps: 16,
    expectedRetired: 16,
    sitesText: sites,
    ...final,
  };
}

/** Build the shared library payload at exact effective imageBytes target. */
export function buildLibraryPayload(ctx, inspect, target, { verify = true } = {}) {
  const targetBytes = BigInt(target);
  const fileDataBytes = 32n;
  const sites = sitesText(6, 300, LIBRARY_CONFIG.debugFile, LIBRARY_CONFIG.debugFunction);
  const base = buildZasmFixture(ctx, {
    name: "matlib-base",
    kind: "shared",
    source: librarySource({ dataMemorySize: fileDataBytes, dataTailOffset: fileDataBytes - 8n }),
    sites,
  });
  const baseInspection = inspect(base.bytes, { role: "library", moduleName: LIBRARY_CONFIG.moduleName });
  const delta = targetBytes - baseInspection.effectiveImageBytes;
  assert.ok(delta > 0n, `library base effective image already exceeds ${targetBytes.toString()}`);
  const dataMemorySize = fileDataBytes + delta;
  const dataTailOffset = dataMemorySize - 8n;
  const final = buildZasmFixture(ctx, {
    name: `matlib-${targetBytes.toString()}`,
    kind: "shared",
    source: librarySource({ dataMemorySize, dataTailOffset }),
    sites,
  });
  if (verify) {
    const inspection = inspect(final.bytes, { role: "library", moduleName: LIBRARY_CONFIG.moduleName });
    assert.equal(inspection.effectiveImageBytes, targetBytes, "library effective imageBytes exact");
  }
  return {
    target: targetBytes,
    dataMemorySize,
    dataTailOffset,
    labelWord: labelWord(LIBRARY_CONFIG.label),
    dataValue: LIBRARY_CONFIG.dataValue,
    sitesText: sites,
    ...final,
  };
}

/** Small library variant with one export removed, used for replacement failures. */
export function buildLibraryMissingExport(ctx, inspect) {
  const sites = sitesText(6, 300, LIBRARY_CONFIG.debugFile, LIBRARY_CONFIG.debugFunction);
  const fixture = buildZasmFixture(ctx, {
    name: "matlib-missing-lib-data",
    kind: "shared",
    source: librarySource({ dataMemorySize: 32n, dataTailOffset: 24n, omitDataExport: true }),
    sites,
  });
  const inspection = inspect(fixture.bytes, { role: "library", moduleName: LIBRARY_CONFIG.moduleName });
  assert.equal(inspection.zbin.exports.some((item) => item.name === "lib_data"), false);
  return fixture;
}

/** Small library variant exporting the same symbols with a new DATA value. */
export function buildLibraryReplacement(ctx, inspect, dataValue = 99n) {
  const sites = sitesText(6, 300, LIBRARY_CONFIG.debugFile, LIBRARY_CONFIG.debugFunction);
  const fixture = buildZasmFixture(ctx, {
    name: `matlib-value-${dataValue.toString()}`,
    kind: "shared",
    source: librarySource({ dataMemorySize: 65536n, dataTailOffset: 65528n, dataValue }),
    sites,
  });
  const inspection = inspect(fixture.bytes, { role: "library", moduleName: LIBRARY_CONFIG.moduleName });
  assert.equal(inspection.effectiveImageBytes > 65536n, true);
  return { ...fixture, dataValue, labelWord: labelWord(LIBRARY_CONFIG.label) };
}

function mainLibrarySource() {
  const ro = paddedText(
    [
      { text: MAIN_LIBRARY_CONFIG.label, offset: 0 },
      { text: "W31-L60-MAIN", offset: 8 },
    ],
    64,
  );
  const data = Buffer.alloc(32, 0);
  return [
    ".kind executable",
    ".entry 0",
    ".stack 65536",
    `.ro ${ro.toString("hex")}`,
    `.data ${data.toString("hex")}`,
    ".datamem 65536",
    ".import lib_fn matlib",
    ".import lib_data matlib",
    ".export data_out data 0 8",
    ".export data_tail data 65528 8",
    ".export ro_label ro 0 64",
    ".export main code 0 240",
    ".reloc code 8 0 address 0",
    ".reloc code 40 1 address 0",
    ".reloc code 88 2 address 0",
    ".reloc code 136 3 address 0",
    "const r1,0,0,0,0,0",
    "call r61,r1,0,0,0,0",
    "const r2,0,0,0,0,0",
    "load r3,r2,0,0,8,0",
    "add r4,r0,r3,0,0,0",
    "const r5,0,0,0,0,0",
    "store 0,r5,r4,0,8,0",
    "store 0,r5,r0,0,8,8",
    "const r6,0,0,0,0,0",
    "store 0,r6,r4,0,8,0",
    "load r7,r6,0,0,8,0",
    "store 0,r5,r7,0,8,16",
    `const r8,0,0,0,0,${TEXT_WORD.toString(10)}`,
    "store 0,r5,r8,0,8,24",
    "halt",
    "",
  ].join("\n");
}

/** Small executable importing lib_fn/lib_data from matlib. */
export function buildLibraryMainStub(ctx, inspect) {
  const sites = sitesText(15, 400, MAIN_LIBRARY_CONFIG.debugFile, MAIN_LIBRARY_CONFIG.debugFunction);
  const fixture = buildZasmFixture(ctx, {
    name: "mainlib",
    kind: "executable",
    source: mainLibrarySource(),
    sites,
  });
  const inspection = inspect(fixture.bytes, { role: "any" });
  assert.equal(inspection.zbin.symbols.some((item) => item.name === "lib_data"), true);
  return {
    ...fixture,
    sitesText: sites,
    effectiveImageBytes: inspection.effectiveImageBytes,
    labelWord: labelWord(LIBRARY_CONFIG.label),
  };
}

/** Cross-section relocation fixture: CODE->RO/DATA/CODE(relative), RO->DATA, DATA->RO. */
export function buildCrossSectionFixture(ctx, inspect) {
  const ro = Buffer.alloc(32, 0);
  u64Bytes(21n).copy(ro, 0);
  const data = Buffer.alloc(32, 0);
  const sites = sitesText(17, 60, "cross.obr", "crossEntry");
  const source = [
    ".kind executable",
    ".entry 0",
    ".stack 16384",
    `.ro ${ro.toString("hex")}`,
    `.data ${data.toString("hex")}`,
    ".datamem 65536",
    ".local cross_target code 32 16",
    ".local ro_ptr ro 8 8",
    ".local ro_val ro 0 8",
    ".local data_ptr data 8 8",
    ".export data_out data 0 8",
    ".export cross_entry code 0 272",
    ".reloc code 8 0 relative 0",
    ".reloc code 40 1 address 0",
    ".reloc code 72 2 address 0",
    ".reloc code 136 3 address 0",
    ".reloc ro 8 4 address 0",
    ".reloc data 8 2 address 0",
    "jz 0,r0,0,0,0,0",
    "halt",
    "const r1,0,0,0,0,0",
    "load r2,r1,0,0,8,0",
    "const r3,0,0,0,0,0",
    "load r4,r3,0,0,8,0",
    "add r5,r4,r4,0,0,0",
    "store 0,r2,r5,0,8,0",
    "const r6,0,0,0,0,0",
    "load r7,r6,0,0,8,0",
    "load r8,r7,0,0,8,0",
    "add r9,r8,r5,0,0,0",
    "store 0,r2,r9,0,8,8",
    "const r10,0,0,0,0,8",
    "sub r11,r63,r10,0,0,0",
    "store 0,r11,r9,0,8,0",
    "halt",
    "",
  ].join("\n");
  const fixture = buildZasmFixture(ctx, {
    name: "cross-section",
    kind: "executable",
    source,
    sites,
    basePc: "0x0",
  });
  const inspection = inspect(fixture.bytes, { role: "exec" });
  assert.equal(inspection.effectiveImageBytes > 65536n, true);
  return { ...fixture, sitesText: sites };
}

/** Executable whose entry call target is a DATA-symbol address (non-executable). */
export function buildExecuteFromDataFixture(ctx, inspect) {
  const data = Buffer.alloc(32, 0);
  const sites = sitesText(3, 40, "execdata.obr", "execFromData");
  const source = [
    ".kind executable",
    ".entry 0",
    ".stack 4096",
    `.data ${data.toString("hex")}`,
    ".datamem 32",
    ".export data_target data 0 8",
    ".export exec_entry code 0 48",
    ".reloc code 8 0 address 0",
    "const r1,0,0,0,0,0",
    "call r61,r1,0,0,0,0",
    "halt",
    "",
  ].join("\n");
  const fixture = buildZasmFixture(ctx, {
    name: "exec-from-data",
    kind: "executable",
    source,
    sites,
    basePc: "0x1000",
  });
  const inspection = inspect(fixture.bytes, { role: "exec" });
  assert.equal(inspection.effectiveImageBytes > 0n, true);
  return { ...fixture, sitesText: sites };
}

/**
 * Dependency fixtures:
 * - mainDep -> liba -> libb (transitive chain; liba relocation reads libb export)
 * - mainTwo -> liba2 + libb2 (independent libraries used on ZbinRuntime)
 * - cycleA <-> cycleB (dependency cycle)
 */
export function buildDependencyFixtures(ctx, inspect) {
  const libbSites = sitesText(1, 500, "libb.obr", "libbFn");
  const libb = buildZasmFixture(ctx, {
    name: "dep-libb",
    kind: "shared",
    sites: libbSites,
    source: [
      ".kind shared",
      ".entry 0",
      ".stack 0",
      `.data ${u64Bytes(11n).toString("hex")}`,
      ".datamem 8",
      ".export b_val data 0 8",
      ".export b_fn code 0 16",
      "halt",
      "",
    ].join("\n"),
  });
  inspect(libb.bytes, { role: "library", moduleName: "libb" });

  const libaSites = sitesText(3, 510, "liba.obr", "libaFn");
  const liba = buildZasmFixture(ctx, {
    name: "dep-liba",
    kind: "shared",
    sites: libaSites,
    source: [
      ".kind shared",
      ".entry 0",
      ".stack 0",
      `.data ${u64Bytes(7n).toString("hex")}`,
      ".datamem 8",
      ".import b_val libb",
      ".export a_fn code 0 48",
      ".export a_val data 0 8",
      ".reloc code 8 0 address 0",
      "const r1,0,0,0,0,0",
      "load r0,r1,0,0,8,0",
      "jump 0,r61,0,0,0,0",
      "",
    ].join("\n"),
  });
  // liba alone cannot plan: its libb dependency is absent.
  assert.throws(
    () => inspect(liba.bytes, { role: "library", moduleName: "liba" }),
    (error) => error.code === "ZBIN_MISSING_DEPENDENCY",
  );

  const mainDepSites = sitesText(5, 520, "depmain.obr", "depMain");
  const mainDep = buildZasmFixture(ctx, {
    name: "dep-main",
    kind: "executable",
    sites: mainDepSites,
    source: [
      ".kind executable",
      ".entry 0",
      ".stack 65536",
      `.data ${Buffer.alloc(8, 0).toString("hex")}`,
      ".datamem 8",
      ".import a_fn liba",
      ".export data_out data 0 8",
      ".export main code 0 80",
      ".reloc code 8 0 address 0",
      ".reloc code 40 1 address 0",
      "const r1,0,0,0,0,0",
      "call r61,r1,0,0,0,0",
      "const r2,0,0,0,0,0",
      "store 0,r2,r0,0,8,0",
      "halt",
      "",
    ].join("\n"),
  });
  inspect(mainDep.bytes, { role: "exec", libraries: [{ name: "liba", image: liba.bytes }, { name: "libb", image: libb.bytes }] });

  const liba2Sites = sitesText(1, 530, "liba2.obr", "liba2Fn");
  const liba2 = buildZasmFixture(ctx, {
    name: "dep-liba2",
    kind: "shared",
    sites: liba2Sites,
    source: [
      ".kind shared",
      ".entry 0",
      ".stack 0",
      `.data ${u64Bytes(13n).toString("hex")}`,
      ".datamem 8",
      ".export va data 0 8",
      ".export fn_a code 0 16",
      "halt",
      "",
    ].join("\n"),
  });
  inspect(liba2.bytes, { role: "library", moduleName: "liba2" });

  const libb2Sites = sitesText(1, 540, "libb2.obr", "libb2Fn");
  const libb2 = buildZasmFixture(ctx, {
    name: "dep-libb2",
    kind: "shared",
    sites: libb2Sites,
    source: [
      ".kind shared",
      ".entry 0",
      ".stack 0",
      `.data ${u64Bytes(29n).toString("hex")}`,
      ".datamem 8",
      ".export vb data 0 8",
      ".export fn_b code 0 16",
      "halt",
      "",
    ].join("\n"),
  });
  inspect(libb2.bytes, { role: "library", moduleName: "libb2" });

  const mainTwoSites = sitesText(8, 550, "maintwo.obr", "mainTwo");
  const mainTwo = buildZasmFixture(ctx, {
    name: "dep-main-two",
    kind: "executable",
    sites: mainTwoSites,
    source: [
      ".kind executable",
      ".entry 0",
      ".stack 65536",
      `.data ${Buffer.alloc(8, 0).toString("hex")}`,
      ".datamem 8",
      ".import va liba2",
      ".import vb libb2",
      ".export data_out data 0 8",
      ".export main code 0 128",
      ".reloc code 8 0 address 0",
      ".reloc code 40 1 address 0",
      ".reloc code 88 2 address 0",
      "const r1,0,0,0,0,0",
      "load r2,r1,0,0,8,0",
      "const r3,0,0,0,0,0",
      "load r4,r3,0,0,8,0",
      "add r5,r2,r4,0,0,0",
      "const r6,0,0,0,0,0",
      "store 0,r6,r5,0,8,0",
      "halt",
      "",
    ].join("\n"),
  });
  inspect(mainTwo.bytes, {
    role: "exec",
    libraries: [{ name: "libb2", image: libb2.bytes }, { name: "liba2", image: liba2.bytes }],
  });

  const cycleASites = sitesText(1, 560, "cyclea.obr", "cycleA");
  const cycleA = buildZasmFixture(ctx, {
    name: "cycle-a",
    kind: "shared",
    sites: cycleASites,
    source: [
      ".kind shared",
      ".entry 0",
      ".stack 0",
      ".import b_fn libcb",
      ".export a_fn code 0 16",
      "halt",
      "",
    ].join("\n"),
  });
  const cycleBSites = sitesText(1, 570, "cycleb.obr", "cycleB");
  const cycleB = buildZasmFixture(ctx, {
    name: "cycle-b",
    kind: "shared",
    sites: cycleBSites,
    source: [
      ".kind shared",
      ".entry 0",
      ".stack 0",
      ".import a_fn libca",
      ".export b_fn code 0 16",
      "halt",
      "",
    ].join("\n"),
  });
  assert.throws(
    () => inspect(cycleA.bytes, { role: "library", moduleName: "libca", libraries: [{ name: "libcb", image: cycleB.bytes }] }),
    (error) => error.code === "ZBIN_DEPENDENCY_CYCLE",
  );
  assert.throws(
    () => inspect(cycleB.bytes, { role: "library", moduleName: "libcb", libraries: [{ name: "libca", image: cycleA.bytes }] }),
    (error) => error.code === "ZBIN_DEPENDENCY_CYCLE",
  );

  return {
    liba,
    libb,
    mainDep,
    liba2,
    libb2,
    mainTwo,
    cycleA,
    cycleB,
    sites: {
      liba: libaSites,
      libb: libbSites,
      mainDep: mainDepSites,
      liba2: liba2Sites,
      libb2: libb2Sites,
      mainTwo: mainTwoSites,
    },
  };
}
