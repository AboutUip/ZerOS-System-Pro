/**
 * W31 L60 real ZBIN/ZCP3 load matrix and failure corpus regression.
 *
 * Evidence boundary:
 * - Real ZBIN payloads are emitted by the in-tree ObrCompiler `zbin-tool`
 *   (ZbinEmitter.cpp) from ZCP3 `.zasm` sources with `obr-zbin-debug 1` sidecars.
 * - Effective imageBytes 2/16/32/64 MiB across kernel, user program, shared
 *   library, driver and AP/core payloads use ZBIN DATA zero-fill extension; the
 *   tool-run files stay compact while ImageContract/ZbinImage see the exact
 *   effective size and ZbinRuntime maps the full range on Zcp3Memory/Zcp3Core.
 *   Programs read/write the DATA tail word to prove the mapping is real,
 *   zero-initialised and writable.
 * - Execution uses the standalone host ZbinRuntime/Zcp3Core/ZbinImage path
 *   (mapping plan, readonly sections, relocations, stack and entry slice). The
 *   guest OBR loader/CPU cutover is W29's separate integration boundary.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { compilerTool } from "./Build/CheckRuntime.mjs";
import {
  IMAGE_BUDGET_OCTETS,
  MATRIX_SIZES_MIB,
  MIB,
  ROLE_CONFIGS,
  TEXT_WORD,
  buildCrossSectionFixture,
  buildDependencyFixtures,
  buildExecuteFromDataFixture,
  buildLibraryMainStub,
  buildLibraryMissingExport,
  buildLibraryPayload,
  buildLibraryReplacement,
  buildRoleExecutable,
} from "./zbin-load-fixtures.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const require = createRequire(import.meta.url);
const zbinView = require(path.resolve(repo, "Compiler/ObrLanguageTools/codecs/zbinView.js"));

async function loadRuntimeBundle() {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { ZerOS as ContractRoot } from "./Native/ImageContract";
        import { ZerOS as ZbinRoot } from "./Native/ZbinImage";
        import { ZerOS as CoreRoot } from "./Native/Zcp3Core";
        import { ZerOS as RuntimeRoot } from "./Native/ZbinRuntime";
        import { ZerOS as SandboxRoot } from "../Sandbox/Bootstrap/SandboxRuntime";
        export const Contract = ContractRoot.Hardware.Cpu;
        export const Zbin = ZbinRoot.Hardware.Cpu;
        export const Core = CoreRoot.Hardware.Cpu;
        export const Runtime = RuntimeRoot.Hardware.Cpu;
        export const Sandbox = SandboxRoot.Hardware.Sandbox;
      `,
      resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
      sourcefile: "w31-l60-matrix-entry.ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "es2022",
  });
  const url = "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64");
  return await import(url);
}

const bundle = await loadRuntimeBundle();
const { Contract, Zbin, Core, Runtime, Sandbox } = bundle;
const { inspectImage, applyZbinLoadPlan, ImageContractError } = Contract;
const { parseZbin, planZbinLoad } = Zbin;
const { Zcp3Status, Zcp3MemoryAccessError, Zcp3Fault } = Core;
const { ZbinRuntime } = Runtime;
const { createSandboxRuntime } = Sandbox;

assert.equal(Contract.ImageBudgetOctets, 67108864);
assert.equal(BigInt(Contract.ImageBudgetOctets), IMAGE_BUDGET_OCTETS);

function concatBytes(...parts) {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function readU64At(bytes, at) {
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(bytes[at + index] ?? 0);
  }
  return value;
}

function writeU64At(bytes, at, value) {
  let current = BigInt.asUintN(64, BigInt(value));
  for (let index = 0; index < 8; index += 1) {
    bytes[at + index] = Number(current & 0xffn);
    current >>= 8n;
  }
}

const bigintReplacer = (_key, value) => (typeof value === "bigint" ? `${value.toString()}n` : value);
function spaceSnapshot(space) {
  return JSON.stringify(space ?? {}, bigintReplacer);
}

function deepFreeze(value) {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function mappingBySection(plan, moduleName, sectionType) {
  const prefix = moduleName === null ? "main" : moduleName;
  const mapping = plan.mappings.find((item) => (
    (item.moduleName ?? "main") === prefix && item.sectionType === sectionType
  ));
  assert.ok(mapping !== undefined, `${prefix} mapping type ${String(sectionType)} present`);
  return mapping;
}

function assertModuleMappings(installed, modulePrefix, { hasStack }) {
  const descriptions = installed.memory.describeMappings();
  const byLabel = new Map(descriptions.map((item) => [item.label, item]));
  const expected = [
    ["CODE", 5n, true, false, true, "r-x"],
    ["RO", 1n, true, false, false, "r--"],
    ["DATA", 3n, true, true, false, "rw-"],
    ["STR", 1n, true, false, false, "r--"],
    ["SYM", 1n, true, false, false, "r--"],
    ["REL", 1n, true, false, false, "r--"],
  ];
  for (const [name, rights, readable, writable, executable, protection] of expected) {
    const label = `${modulePrefix}:${name}`;
    const desc = byLabel.get(label);
    assert.ok(desc !== undefined, `${label} mapped`);
    assert.equal(desc.readable, readable, `${label} readable`);
    assert.equal(desc.writable, writable, `${label} writable`);
    assert.equal(desc.executable, executable, `${label} executable`);
    const planMapping = installed.plan.mappings.find((item) => `${item.moduleName ?? "main"}:${item.name}` === label);
    assert.ok(planMapping !== undefined, `${label} planned`);
    assert.equal(planMapping.rights, rights, `${label} rights`);
    assert.equal(planMapping.protection, protection, `${label} protection`);
  }
  assert.equal(byLabel.has(`${modulePrefix}:stack`), hasStack, `${modulePrefix}:stack presence`);
  for (const desc of descriptions) {
    assert.equal(desc.writable && desc.executable, false, `no W+X mapping ${desc.label}`);
  }
  return byLabel;
}

function assertStack(installed, modulePrefix) {
  assert.ok(installed.plan.stack !== null, "executable plan carries stack");
  assert.equal(installed.stackTop, installed.plan.stack.topAddress);
  assert.equal(installed.core.getRegister(63), installed.stackTop);
  assert.equal(installed.plan.stack.protection, "rw-");
  assert.equal(installed.plan.stack.rights, 3n);
  const guard = installed.plan.stack.guard;
  const descriptions = installed.memory.describeMappings();
  const guardMapped = descriptions.some((item) => item.start < guard.address + guard.bytes && guard.address < item.start + item.length);
  assert.equal(guardMapped, false, "stack guard page is not mapped");
  assert.throws(
    () => installed.readMemory(guard.address, 1),
    (error) => error instanceof Zcp3MemoryAccessError && error.status === Zcp3Status.Fault,
  );
  assert.equal(installed.plan.mappings.every((item) => !(item.writable && item.executable)), true);
  void modulePrefix;
}

function validateSidecar(debugBytes, zbinBytes, expectedKind, expectedCount, expectedFile, expectedFunction, expectedStartLine) {
  const image = zbinView.parseZbin(zbinBytes);
  const validated = zbinView.validateZbinDebug(debugBytes, image);
  assert.equal(validated.kind, expectedKind);
  assert.equal(validated.instructionCount, expectedCount);
  assert.equal(validated.codeBytes, expectedCount * 16);
  assert.equal(validated.entries.length, expectedCount);
  assert.equal(validated.entries[0].line, expectedStartLine);
  assert.equal(validated.entries[0].file, expectedFile);
  assert.equal(validated.entries[0].function, expectedFunction);
  assert.equal(validated.entries[expectedCount - 1].line, expectedStartLine + expectedCount - 1);
  return validated.entries.map((entry) => ({ line: entry.line, file: entry.file, function: entry.function }));
}

const workDir = fs.mkdtempSync(path.join(process.env.ZEROS_BUILD_TEST_TMP || os.tmpdir(), "l60-real-load-matrix-"));
const ctx = { repo, workDir, tool: compilerTool("zbin-tool"), counter: 0 };

const matrixEvidence = [];
const failureEvidence = [];
let failureCaseCount = 0;

try {
  /* ---------------------------------------------------------------------- */
  /* 1. Real matrix: kernel/user/driver/AP × 2/16/32/64 MiB load + execute   */
  /* ---------------------------------------------------------------------- */

  const userFixtures = new Map();
  const driverFixtures = new Map();
  const libraryFixtures = new Map();
  const mainStub = buildLibraryMainStub(ctx, inspectImage);
  const mainStubSites = validateSidecar(
    mainStub.debugBytes,
    mainStub.bytes,
    1,
    15,
    "mainlib.obr",
    "main",
    400,
  );

  for (const roleId of ["kernel", "user", "driver", "ap"]) {
    const config = ROLE_CONFIGS[roleId];
    for (const mib of MATRIX_SIZES_MIB) {
      const target = BigInt(mib) * MIB;
      const fixture = buildRoleExecutable(ctx, inspectImage, roleId, target);
      assert.equal(fixture.bytes.length < 65536, true, "compact file footprint with sparse effective size");
      if (roleId === "user") userFixtures.set(mib, fixture);
      if (roleId === "driver") driverFixtures.set(mib, fixture);
      const sourceSites = validateSidecar(
        fixture.debugBytes,
        fixture.bytes,
        config.kind === "driver" ? 3 : 1,
        16,
        config.debugFile,
        config.debugFunction,
        100,
      );

      const inspection = inspectImage(fixture.bytes, { role: config.inspectRole });
      assert.equal(inspection.format, "ZBIN");
      assert.equal(inspection.kindName, config.kind);
      assert.equal(inspection.effectiveImageBytes, target, `${roleId} ${mib} MiB effective imageBytes`);
      assert.equal(inspection.fileBytes, BigInt(fixture.bytes.length));
      assert.equal(inspection.readOnlyImage, true);
      assert.equal(inspection.plan.readonlyImage, true);
      assert.equal(inspection.plan.imageBytes, target);
      assert.equal(inspection.plan.totalImageBytes, target);
      assert.throws(
        () => inspectImage(fixture.bytes, { role: config.inspectRole, maxEffectiveImageBytes: target - 1n }),
        (error) => error instanceof ImageContractError && error.code === "IMAGE_SIZE_LIMIT" && error.value === target,
        `${roleId} ${mib} MiB rejects target-1 budget`,
      );
      assert.throws(
        () => inspectImage(fixture.bytes, { role: config.inspectRole, allowExecute: false }),
        (error) => error instanceof ImageContractError && error.code === "ZBIN_PERMISSION" && error.value === 5n,
      );

      const runtime = new ZbinRuntime({ cacheEntries: 16, cacheBytes: 4 * 1024 * 1024 });
      const firstInspection = runtime.inspect(fixture.bytes, { role: config.inspectRole });
      const secondInspection = runtime.inspect(Uint8Array.from(fixture.bytes), { role: config.inspectRole });
      assert.equal(firstInspection.effectiveImageBytes, target);
      assert.equal(secondInspection.effectiveImageBytes, target);
      let cache = runtime.cacheStats();
      assert.equal(cache.misses, 1);
      assert.equal(cache.hits, 1);
      assert.equal(cache.entries, 1);

      const loadOptions = {
        role: config.runtimeRole,
        supervisor: config.supervisor,
        sourceFile: config.debugFile,
        sourceSites,
      };
      const installed = runtime.loadExecutable(fixture.bytes, loadOptions);
      assert.equal(runtime.current(), installed);
      if (roleId === "driver") {
        assert.equal(installed.core.state().mode, 0);
        assert.throws(() => runtime.loadExecutable(fixture.bytes, { ...loadOptions, supervisor: true }), /a driver cannot be a supervisor image/);
        assert.equal(runtime.current(), installed, "rejected elevation must not replace the running driver");
      }
      assert.equal(installed.plan.imageBytes, target);
      assert.equal(installed.plan.totalImageBytes, target);
      assert.equal(installed.entry, installed.plan.entry.address);
      assert.equal(installed.entry, installed.exportAddress(null, config.entrySymbol));
      assert.equal(installed.relocationPatches, 3);
      assert.equal(installed.readonlyImage, true);
      assert.equal(installed.core.state().mode, config.supervisor ? 1 : 0);
      assert.equal(installed.core.getRegister(63), installed.stackTop);
      assert.equal(installed.plan.main.mappings.every((item) => item.address >= 0n), true);

      const byLabel = assertModuleMappings(installed, "main", { hasStack: true });
      assertStack(installed, "main");
      assert.equal(byLabel.get("main:CODE").start, installed.plan.entry.address);
      const codeAddress = mappingBySection(installed.plan, null, 1).address;
      const roLabel = installed.exportAddress(null, "ro_label");
      const dataOut = installed.exportAddress(null, "data_out");
      const dataTail = installed.exportAddress(null, "data_tail");
      assert.notEqual(roLabel, null);
      assert.notEqual(dataOut, null);
      assert.notEqual(dataTail, null);
      assert.equal(installed.wordAt(codeAddress + 8n), roLabel, "CODE->RO relocation applied");
      assert.equal(installed.wordAt(codeAddress + 40n), dataOut, "CODE->DATA relocation applied");
      assert.equal(installed.wordAt(codeAddress + 104n), dataTail, "CODE->DATA tail relocation applied");
      assert.equal(installed.wordAt(dataTail), 0n, "large zero-fill DATA tail starts zeroed");
      assert.deepEqual([...installed.readMemory(dataTail, 8)], [0, 0, 0, 0, 0, 0, 0, 0]);
      assert.equal(readU64At(installed.readMemory(roLabel, 8), 0), fixture.labelWord, "RO label text loaded");

      const summary1 = executeRoleInstallation(installed, fixture);
      cache = runtime.cacheStats();
      assert.equal(cache.misses, 1);
      assert.ok(cache.hits >= 2);
      assert.equal(cache.entries, 1);
      const oldOutputHex = Buffer.from(installed.readMemory(dataOut, 32)).toString("hex");

      const installed2 = runtime.loadExecutable(fixture.bytes, loadOptions);
      assert.notEqual(installed2, installed);
      assert.equal(runtime.current(), installed2);
      assert.equal(installed2.wordAt(installed2.exportAddress(null, "data_tail")), 0n);
      const summary2 = executeRoleInstallation(installed2, fixture);
      assert.deepEqual(summary2, summary1, `${roleId} ${mib} MiB deterministic execution output`);
      assert.equal(installed.core.state().retired, fixture.expectedRetired, "old installation stays intact after reload");
      assert.equal(installed.core.state().halted, true);
      assert.equal(Buffer.from(installed.readMemory(dataOut, 32)).toString("hex"), oldOutputHex);

      matrixEvidence.push({
        role: roleId,
        mib,
        target: target.toString(),
        fileBytes: fixture.bytes.length,
        effectiveImageBytes: inspection.effectiveImageBytes.toString(),
        outputHex: summary1.outputHex,
        steps: summary1.steps,
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* 2. Real shared-library matrix (2/16/32/64 MiB) + cross-module call      */
  /* ---------------------------------------------------------------------- */

  for (const mib of MATRIX_SIZES_MIB) {
    const target = BigInt(mib) * MIB;
    const lib = buildLibraryPayload(ctx, inspectImage, target);
    libraryFixtures.set(mib, lib);
    assert.equal(lib.bytes.length < 65536, true, "library compact file footprint");
    const libSites = validateSidecar(lib.debugBytes, lib.bytes, 2, 6, "matlib.obr", "libFn", 300);
    const libInspection = inspectImage(lib.bytes, { role: "library", moduleName: "matlib" });
    assert.equal(libInspection.format, "ZBIN");
    assert.equal(libInspection.kindName, "shared");
    assert.equal(libInspection.effectiveImageBytes, target);
    assert.equal(libInspection.plan.totalImageBytes, target);
    assert.equal(libInspection.plan.readonlyImage, true);
    assert.throws(
      () => inspectImage(lib.bytes, { role: "library", moduleName: "matlib", maxEffectiveImageBytes: target - 1n }),
      (error) => error instanceof ImageContractError && error.code === "IMAGE_SIZE_LIMIT" && error.value === target,
    );
    assert.throws(
      () => inspectImage(lib.bytes, { role: "exec" }),
      (error) => error instanceof ImageContractError && error.code === "ZBIN_ROLE",
    );

    const runtime = new ZbinRuntime({ cacheEntries: 16, cacheBytes: 4 * 1024 * 1024 });
    const libFirst = runtime.inspect(lib.bytes, { role: "library", moduleName: "matlib" });
    const libSecond = runtime.inspect(Uint8Array.from(lib.bytes), { role: "library", moduleName: "matlib" });
    assert.equal(libFirst.plan.libraries.length, 0);
    assert.equal(libSecond.effectiveImageBytes, target);
    assert.throws(
      () => runtime.inspect(Uint8Array.from(lib.bytes), { role: "exec" }),
      (error) => error instanceof ImageContractError && error.code === "ZBIN_ROLE",
      "cached content parse still enforces role validation",
    );
    let cache = runtime.cacheStats();
    assert.equal(cache.misses, 1);
    assert.equal(cache.hits, 2);
    assert.equal(cache.entries, 1);

    const loadOptions = {
      libraries: [{ name: "matlib", bytes: lib.bytes }],
      sourceFile: "mainlib.obr",
      sourceSites: mainStubSites,
    };
    const installed = runtime.loadExecutable(mainStub.bytes, loadOptions);
    assert.equal(installed.moduleOrder.length, 1);
    assert.equal(installed.moduleOrder[0], "matlib");
    assert.equal(installed.modules.length, 2);
    assert.equal(installed.modules[0].moduleName, null);
    assert.equal(installed.modules[1].moduleName, "matlib");
    assert.equal(installed.plan.imageBytes, mainStub.effectiveImageBytes);
    assert.equal(installed.plan.main.image.effectiveImageBytes, mainStub.effectiveImageBytes);
    assert.equal(installed.plan.libraries[0].image.effectiveImageBytes, target);
    assert.equal(installed.plan.totalImageBytes, mainStub.effectiveImageBytes + target);
    assert.equal(installed.relocationPatches, 6, "4 main relocations + 2 library relocations");
    assert.equal(installed.plan.libraries[0].stack, null, "shared library carries no stack");
    assert.equal(installed.plan.libraries[0].entry, null, "shared library carries no entry");

    assertModuleMappings(installed, "main", { hasStack: true });
    assertModuleMappings(installed, "matlib", { hasStack: false });
    assertStack(installed, "main");
    const mainCode = mappingBySection(installed.plan, null, 1).address;
    const libCode = mappingBySection(installed.plan, "matlib", 1).address;
    const libFn = installed.exportAddress("matlib", "lib_fn");
    const libData = installed.exportAddress("matlib", "lib_data");
    const libRo = installed.exportAddress("matlib", "lib_ro");
    const libTail = installed.exportAddress("matlib", "lib_tail");
    const mainOut = installed.exportAddress(null, "data_out");
    const mainTail = installed.exportAddress(null, "data_tail");
    assert.equal(libFn, libCode);
    assert.equal(libRo, mappingBySection(installed.plan, "matlib", 2).address);
    assert.equal(libData, mappingBySection(installed.plan, "matlib", 3).address);
    assert.equal(installed.wordAt(mainCode + 8n), libFn, "main CODE->library CODE relocation");
    assert.equal(installed.wordAt(mainCode + 40n), libData, "main CODE->library DATA relocation");
    assert.equal(installed.wordAt(mainCode + 88n), mainOut, "main CODE->main DATA relocation");
    assert.equal(installed.wordAt(mainCode + 136n), mainTail, "main CODE->main DATA tail relocation");
    assert.equal(installed.wordAt(libCode + 8n), libRo, "library CODE->RO relocation");
    assert.equal(installed.wordAt(libCode + 40n), libTail, "library CODE->DATA tail relocation");
    assert.equal(installed.wordAt(libData), lib.dataValue, "library data export value loaded");
    assert.equal(installed.wordAt(libTail), 0n, "library large DATA tail starts zeroed");
    assert.equal(installed.wordAt(mainTail), 0n, "main DATA tail starts zeroed");

    const summary1 = executeLibraryInstallation(installed, mainStub, lib);
    cache = runtime.cacheStats();
    assert.equal(cache.misses, 2);
    assert.equal(cache.hits, 3);
    assert.equal(cache.entries, 2);
    const oldOutputHex = Buffer.from(installed.readMemory(mainOut, 32)).toString("hex");
    const oldLibTailWord = installed.wordAt(libTail);

    const installed2 = runtime.loadExecutable(mainStub.bytes, loadOptions);
    assert.notEqual(installed2, installed);
    assert.equal(runtime.current(), installed2);
    assert.equal(installed2.wordAt(installed2.exportAddress("matlib", "lib_tail")), 0n);
    const summary2 = executeLibraryInstallation(installed2, mainStub, lib);
    assert.deepEqual(summary2, summary1, `library ${mib} MiB deterministic execution output`);
    cache = runtime.cacheStats();
    assert.equal(cache.misses, 2);
    assert.equal(cache.hits, 5);
    assert.equal(cache.entries, 2);
    assert.equal(installed.wordAt(libTail), oldLibTailWord, "old library installation stays intact");
    assert.equal(Buffer.from(installed.readMemory(mainOut, 32)).toString("hex"), oldOutputHex);

    matrixEvidence.push({
      role: "library",
      mib,
      target: target.toString(),
      fileBytes: lib.bytes.length,
      effectiveImageBytes: libInspection.effectiveImageBytes.toString(),
      outputHex: summary1.outputHex,
      steps: summary1.steps,
    });
  }
  assert.equal(matrixEvidence.length, 20, "5 roles x 4 effective imageBytes sizes exercised");

  /* ---------------------------------------------------------------------- */
  /* 3. Cross-section relocation application (CODE/RO/DATA + relative)       */
  /* ---------------------------------------------------------------------- */

  const cross = buildCrossSectionFixture(ctx, inspectImage);
  const crossSites = validateSidecar(cross.debugBytes, cross.bytes, 1, 17, "cross.obr", "crossEntry", 60);
  {
    const runtime = new ZbinRuntime();
    const installed = runtime.loadExecutable(cross.bytes, {
      sourceFile: "cross.obr",
      sourceSites: crossSites,
    });
    assert.equal(installed.relocationPatches, 6);
    assert.deepEqual(
      installed.plan.relocations.map((relocation) => `${String(relocation.sectionType)}:${String(relocation.kind)}`),
      ["1:2", "1:1", "1:1", "1:1", "2:1", "3:1"],
      "relocations cover CODE relative + address, RO->DATA and DATA->RO",
    );
    assertModuleMappings(installed, "main", { hasStack: true });
    assertStack(installed, "main");
    const codeAddress = mappingBySection(installed.plan, null, 1).address;
    const roAddress = mappingBySection(installed.plan, null, 2).address;
    const dataAddress = mappingBySection(installed.plan, null, 3).address;
    assert.equal(codeAddress, 0n);
    assert.equal(installed.wordAt(codeAddress + 8n), 16n, "kind-2 relative CODE relocation to cross_target");
    assert.equal(installed.wordAt(codeAddress + 40n), roAddress + 8n, "CODE const patched to RO slot");
    assert.equal(installed.wordAt(codeAddress + 72n), roAddress, "CODE const patched to RO value");
    assert.equal(installed.wordAt(codeAddress + 136n), dataAddress + 8n, "CODE const patched to DATA slot");
    assert.equal(installed.wordAt(roAddress), 21n);
    assert.equal(installed.wordAt(roAddress + 8n), dataAddress, "RO relocation patched to DATA export");
    assert.equal(installed.wordAt(dataAddress), 0n);
    assert.equal(installed.wordAt(dataAddress + 8n), roAddress, "DATA relocation patched to RO symbol");
    const crossDebug = cross.debugBytes;
    assert.equal(
      zbinView.debugErrorLocationAtPc(crossDebug, codeAddress + 32n),
      "pc=0x0000000000000020 instruction #2 (line 62) file=cross.obr function=crossEntry",
    );
    const outcome = installed.core.runSlice(1000);
    assert.equal(outcome.kind, "halt");
    assert.equal(outcome.fault, null);
    assert.equal(outcome.steps, 16, "relative branch skips halt; 16 instructions retired");
    assert.equal(installed.core.state().retired, 16);
    assert.equal(installed.core.getRegister(5), 42n);
    assert.equal(installed.core.getRegister(7), roAddress);
    assert.equal(installed.core.getRegister(9), 63n);
    assert.equal(installed.core.getRegister(11), installed.stackTop - 8n);
    assert.equal(installed.wordAt(dataAddress), 42n);
    assert.equal(installed.wordAt(dataAddress + 8n), 63n, "DATA slot overwritten by executed store");
    assert.equal(installed.wordAt(roAddress + 8n), dataAddress, "RO slot remained read-only data");
    assert.equal(installed.wordAt(installed.stackTop - 8n), 63n);
    matrixEvidence.push({
      role: "cross-section-reloc",
      mib: 0,
      target: installed.plan.totalImageBytes.toString(),
      fileBytes: cross.bytes.length,
      effectiveImageBytes: installed.plan.main.image.effectiveImageBytes.toString(),
      outputHex: Buffer.from(installed.readMemory(dataAddress, 16)).toString("hex"),
      steps: outcome.steps,
    });
  }

  /* ---------------------------------------------------------------------- */
  /* 4. ZSP2 image admission across the matrix                               */
  /* ---------------------------------------------------------------------- */

  const overBudget = buildRoleExecutable(ctx, inspectImage, "user", IMAGE_BUDGET_OCTETS + 1n, { verify: false });
  assert.throws(
    () => inspectImage(overBudget.bytes, { role: "exec" }),
    (error) => error instanceof ImageContractError && error.code === "IMAGE_SIZE_LIMIT"
      && error.offset === 0n && error.value === IMAGE_BUDGET_OCTETS + 1n,
    "shared ImageContract default 64 MiB budget rejects 64 MiB + 1 effective imageBytes",
  );
  {
    const sandboxDefault = createSandboxRuntime();
    assert.equal(sandboxDefault.imageBytesMax, 67108864);
    for (const mib of MATRIX_SIZES_MIB) {
      const target = BigInt(mib) * MIB;
      const fixture = userFixtures.get(mib);
      const exact = createSandboxRuntime({ imageBytesMax: Number(target) });
      const admitted = exact.validateImage(fixture.bytes);
      assert.equal(admitted.format, "ZBIN");
      assert.equal(admitted.effectiveImageBytes, target, `sandbox accepts exact ${mib} MiB`);
      assert.equal(admitted.readOnlyImage, true);
      assert.equal(admitted.plan.readonlyImage, true);

      const below = createSandboxRuntime({ imageBytesMax: Number(target) - 1 });
      assert.throws(
        () => below.validateImage(fixture.bytes),
        (error) => error instanceof ImageContractError && error.code === "IMAGE_SIZE_LIMIT" && error.value === target,
        `sandbox rejects ${mib} MiB under target-1 budget`,
      );

      const header = new Uint8Array(16);
      writeU64At(header, 0, admitted.plan.totalMappedBytes);
      writeU64At(header, 8, BigInt(fixture.bytes.length));
      const request = concatBytes(header, fixture.bytes);
      const job = await exact.submit(1, request, 8, 0n);
      assert.equal(job.status, Zcp3Status.Ok, `ZSP2 creates a job at the exact ${mib} MiB image limit`);
      assert.equal(job.result.length, 8);
      assert.ok(readU64At(job.result, 0) > 0n);
      assert.notEqual((await below.submit(1, request, 8, 0n)).status, Zcp3Status.Ok, `ZSP2 rejects ${mib} MiB above its image limit`);
      const info = await exact.submit(3, job.result, 24, 0n);
      assert.equal(info.status, Zcp3Status.Ok);
      assert.equal(readU64At(info.result, 16), admitted.plan.totalMappedBytes);
      assert.equal((await exact.submit(4, job.result, 0, 0n)).status, Zcp3Status.Ok);
    }
    const cap16 = createSandboxRuntime({ imageBytesMax: 16 * 1024 * 1024 });
    assert.equal(cap16.validateImage(userFixtures.get(2).bytes).effectiveImageBytes, 2n * MIB);
    assert.equal(cap16.validateImage(userFixtures.get(16).bytes).effectiveImageBytes, 16n * MIB);
    for (const mib of [32, 64]) {
      const target = BigInt(mib) * MIB;
      assert.throws(
        () => cap16.validateImage(userFixtures.get(mib).bytes),
        (error) => error instanceof ImageContractError && error.code === "IMAGE_SIZE_LIMIT" && error.value === target,
        `sandbox 16 MiB budget rejects ${mib} MiB`,
      );
    }
    assert.throws(
      () => sandboxDefault.validateImage(overBudget.bytes),
      (error) => error instanceof ImageContractError && error.code === "IMAGE_SIZE_LIMIT"
        && error.value === IMAGE_BUDGET_OCTETS + 1n,
      "sandbox default 64 MiB budget rejects 64 MiB + 1 effective imageBytes",
    );
    assert.throws(
      () => sandboxDefault.validateImage(libraryFixtures.get(2).bytes),
      (error) => error instanceof ImageContractError && error.code === "ZBIN_ROLE",
    );
    assert.throws(
      () => sandboxDefault.validateImage(driverFixtures.get(2).bytes),
      (error) => error instanceof ImageContractError && error.code === "ZBIN_ROLE",
    );
  }

  /* ---------------------------------------------------------------------- */
  /* 5. Failure corpus: real validation/load paths + atomic preservation     */
  /* ---------------------------------------------------------------------- */

  const user2 = userFixtures.get(2);
  const user2Sites = validateSidecar(user2.debugBytes, user2.bytes, 1, 16, "user.obr", "main", 100);
  const parsedUser2 = parseZbin(user2.bytes);
  const baselineRuntime = new ZbinRuntime({ cacheEntries: 32, cacheBytes: 8 * 1024 * 1024 });
  const baselineInstalled = baselineRuntime.loadExecutable(user2.bytes, {
    sourceFile: "user.obr",
    sourceSites: user2Sites,
  });
  executeRoleInstallation(baselineInstalled, user2);
  const baselineOut = baselineInstalled.exportAddress(null, "data_out");
  const baselineSnapshot = {
    space: spaceSnapshot(baselineInstalled.space),
    libraries: [...baselineRuntime.libraryNames()],
    retired: baselineInstalled.core.state().retired,
    halted: baselineInstalled.core.state().halted,
    faulted: baselineInstalled.core.state().faulted,
    outputHex: Buffer.from(baselineInstalled.readMemory(baselineOut, 32)).toString("hex"),
  };

  function assertBaselinePreserved(label) {
    assert.equal(baselineRuntime.current(), baselineInstalled, `${label}: old installation preserved`);
    assert.equal(spaceSnapshot(baselineInstalled.space), baselineSnapshot.space, `${label}: old space unchanged`);
    assert.deepEqual([...baselineRuntime.libraryNames()], baselineSnapshot.libraries, `${label}: library table unchanged`);
    const state = baselineInstalled.core.state();
    assert.equal(state.retired, baselineSnapshot.retired, `${label}: old core retired unchanged`);
    assert.equal(state.halted, baselineSnapshot.halted, `${label}: old core halted unchanged`);
    assert.equal(state.faulted, baselineSnapshot.faulted, `${label}: old core faulted unchanged`);
    assert.equal(
      Buffer.from(baselineInstalled.readMemory(baselineOut, 32)).toString("hex"),
      baselineSnapshot.outputHex,
      `${label}: old memory contents unchanged`,
    );
  }

  function captureFailure(label, fn) {
    let caught = null;
    try {
      fn();
    } catch (error) {
      caught = error;
    }
    assert.ok(caught !== null, `${label}: expected failure`);
    assert.ok(typeof caught.code === "string" && caught.code.length > 0, `${label}: structured error code`);
    return caught;
  }

  function expectFailure(label, fn, expected, preserve = true) {
    const error = captureFailure(label, fn);
    failureCaseCount += 1;
    assert.equal(error.code, expected.code, `${label}: code (${error.message})`);
    if (expected.offset !== undefined) {
      assert.equal(error.offset, expected.offset, `${label}: error offset`);
    }
    if (expected.value !== undefined) {
      assert.equal(error.value, expected.value, `${label}: error value`);
    }
    if (expected.message !== undefined) {
      if (expected.message instanceof RegExp) assert.match(error.message, expected.message, `${label}: message`);
      else assert.ok(error.message.includes(expected.message), `${label}: message missing ${expected.message}: ${error.message}`);
    }
    if (preserve) assertBaselinePreserved(label);
    failureEvidence.push({
      case: label,
      code: error.code,
      offset: error.offset === undefined ? null : error.offset.toString(),
      value: error.value === undefined || error.value === null ? null : error.value.toString(),
      preserved: preserve,
    });
    return error;
  }

  const fullLength = BigInt(user2.bytes.length);

  /* Truncated payload (tail + header). */
  expectFailure(
    "truncated payload tail",
    () => baselineRuntime.loadExecutable(user2.bytes.slice(0, user2.bytes.length - 1)),
    { code: "ZBIN_TRUNCATED", offset: 8n, value: fullLength },
  );
  expectFailure(
    "truncated payload header",
    () => baselineRuntime.loadExecutable(user2.bytes.slice(0, 63)),
    { code: "ZBIN_TRUNCATED_HEADER", offset: 63n, value: 63n },
  );

  /* Trailing garbage. */
  expectFailure(
    "trailing garbage byte",
    () => baselineRuntime.loadExecutable(concatBytes(user2.bytes, Uint8Array.of(0))),
    { code: "ZBIN_TRAILING_BYTES", offset: 8n, value: fullLength },
  );

  /* Over-budget 64 MiB + 1 effective imageBytes payload through runtime load. */
  expectFailure(
    "over-budget 64 MiB + 1 payload",
    () => baselineRuntime.loadExecutable(overBudget.bytes),
    {
      code: "IMAGE_SIZE_LIMIT",
      offset: 0n,
      value: IMAGE_BUDGET_OCTETS + 1n,
      message: "exceeds budget 67108864",
    },
  );

  /* Symbol conflicts: duplicate exports + ambiguous library module. */
  {
    const exports = parsedUser2.exports;
    assert.ok(exports.length >= 2);
    const duplicateBytes = Uint8Array.from(user2.bytes);
    writeU64At(duplicateBytes, Number(exports[1].fileOffset), exports[0].nameOffset);
    expectFailure(
      "duplicate export symbol",
      () => baselineRuntime.loadExecutable(duplicateBytes),
      {
        code: "ZBIN_SYM_DUPLICATE_EXPORT",
        offset: exports[1].fileOffset,
        value: exports[0].nameOffset,
        message: "duplicate export",
      },
    );
  }
  expectFailure(
    "duplicate library module name",
    () => baselineRuntime.inspect(user2.bytes, {
      role: "exec",
      libraries: [
        { name: "matlib", image: libraryFixtures.get(2).bytes },
        { name: "matlib", image: libraryFixtures.get(2).bytes },
      ],
    }),
    { code: "ZBIN_AMBIGUOUS_MODULE", offset: 0n, value: null, message: "duplicate library module" },
  );

  /* Reverse dependency order + missing transitive dependency via real plan path. */
  const deps = buildDependencyFixtures(ctx, inspectImage);
  {
    const planForward = planZbinLoad(deps.mainDep.bytes, {
      role: "exec",
      libraries: [{ name: "liba", image: deps.liba.bytes }, { name: "libb", image: deps.libb.bytes }],
    });
    const planReverse = planZbinLoad(deps.mainDep.bytes, {
      role: "exec",
      libraries: [{ name: "libb", image: deps.libb.bytes }, { name: "liba", image: deps.liba.bytes }],
    });
    assert.deepEqual(planForward.moduleOrder, ["libb", "liba"], "dependency-first module order despite reverse input");
    assert.deepEqual(planReverse.moduleOrder, ["libb", "liba"]);
    assert.equal(planForward.totalImageBytes, planReverse.totalImageBytes);
    assert.equal(planForward.totalMappedBytes, planReverse.totalMappedBytes);
    assert.deepEqual(
      planForward.mappings.map((item) => `${item.moduleName ?? "main"}:${item.name}@${item.address.toString()}`),
      planReverse.mappings.map((item) => `${item.moduleName ?? "main"}:${item.name}@${item.address.toString()}`),
      "library input order does not change planned addresses",
    );
    const space = applyZbinLoadPlan(undefined, planForward);
    assert.ok((space.mappings ?? []).length >= 6);
    assert.ok((space.mappings ?? []).some((range) => range.label === "libb:DATA"));
    assert.ok((space.mappings ?? []).some((range) => range.label === "liba:CODE"));
  }
  const mainTwo = deps.mainTwo;
  {
    const runOrder = (libraries) => {
      const runtime = new ZbinRuntime();
      const installed = runtime.loadExecutable(mainTwo.bytes, { libraries });
      const outcome = installed.core.runSlice(100);
      assert.equal(outcome.kind, "halt");
      assert.equal(outcome.steps, 8);
      assert.equal(installed.core.state().retired, 8);
      const outAddress = installed.exportAddress(null, "data_out");
      const output = installed.wordAt(outAddress);
      assert.equal(output, 42n);
      return {
        moduleOrder: [...installed.moduleOrder],
        output: output.toString(),
        labels: installed.plan.mappings.map((item) => `${item.moduleName ?? "main"}:${item.name}@${item.address.toString()}`),
      };
    };
    const forwardOrder = runOrder([
      { name: "liba2", bytes: deps.liba2.bytes },
      { name: "libb2", bytes: deps.libb2.bytes },
    ]);
    const reverseOrder = runOrder([
      { name: "libb2", bytes: deps.libb2.bytes },
      { name: "liba2", bytes: deps.liba2.bytes },
    ]);
    assert.deepEqual(forwardOrder.moduleOrder, ["liba2", "libb2"]);
    assert.deepEqual(reverseOrder, forwardOrder, "ZbinRuntime resolves reverse library input order deterministically");
  }
  const mainTwoImports = parseZbin(mainTwo.bytes).imports;
  const missingVbImport = mainTwoImports.find((item) => item.name === "vb");
  assert.ok(missingVbImport !== undefined);
  expectFailure(
    "missing direct dependency module",
    () => baselineRuntime.loadExecutable(mainTwo.bytes, {
      libraries: [{ name: "liba2", bytes: deps.liba2.bytes }],
    }),
    {
      code: "ZBIN_MISSING_DEPENDENCY",
      offset: missingVbImport.fileOffset,
      value: null,
      message: 'missing dependency module "libb2"',
    },
  );
  const libaImports = parseZbin(deps.liba.bytes).imports;
  const missingBImport = libaImports.find((item) => item.moduleName === "libb");
  assert.ok(missingBImport !== undefined);
  expectFailure(
    "missing transitive dependency module",
    () => inspectImage(deps.mainDep.bytes, {
      role: "exec",
      libraries: [{ name: "liba", image: deps.liba.bytes }],
    }),
    {
      code: "ZBIN_MISSING_DEPENDENCY",
      offset: missingBImport.fileOffset,
      value: null,
      message: 'liba: missing dependency module "libb"',
    },
  );
  expectFailure(
    "dependency cycle",
    () => inspectImage(deps.cycleA.bytes, {
      role: "library",
      moduleName: "libca",
      libraries: [{ name: "libcb", image: deps.cycleB.bytes }],
    }),
    {
      code: "ZBIN_DEPENDENCY_CYCLE",
      offset: 0n,
      value: null,
      message: "dependency cycle: libca -> libcb -> libca",
    },
  );

  /* Cross-section relocation failures (range + symbol table). */
  {
    const parsedCross = parseZbin(cross.bytes);
    const codeFileSize = parsedCross.sections.find((section) => section.type === 1).fileSize;
    const rel0 = parsedCross.relocations[0];
    const badRange = Uint8Array.from(cross.bytes);
    writeU64At(badRange, Number(rel0.fileOffset + 8n), codeFileSize + 8n);
    expectFailure(
      "cross-section relocation range",
      () => baselineRuntime.loadExecutable(badRange),
      {
        code: "ZBIN_REL_RANGE",
        offset: rel0.fileOffset + 8n,
        value: codeFileSize + 8n,
        message: "exceeds CODE extent",
      },
    );
    const rel1 = parsedCross.relocations[1];
    const badSymbol = Uint8Array.from(cross.bytes);
    writeU64At(badSymbol, Number(rel1.fileOffset + 16n), 999n);
    expectFailure(
      "cross-section relocation symbol index",
      () => baselineRuntime.loadExecutable(badSymbol),
      {
        code: "ZBIN_REL_SYMBOL",
        offset: rel1.fileOffset + 16n,
        value: 999n,
        message: /relocation symbol index 999 is out of range/,
      },
    );
  }

  /* No-execute permission: allowExecute=false + W+X section rights. */
  expectFailure(
    "no-execute permission validation",
    () => inspectImage(user2.bytes, { role: "exec", allowExecute: false }),
    {
      code: "ZBIN_PERMISSION",
      offset: 0n,
      value: 5n,
      message: "executable mappings are not permitted",
    },
  );
  {
    const badRights = Uint8Array.from(user2.bytes);
    const codeSection = parsedUser2.sections.find((section) => section.type === 1);
    assert.equal(codeSection.index, 0);
    writeU64At(badRights, 64 + 40, 7n);
    expectFailure(
      "W+X CODE section rights",
      () => baselineRuntime.loadExecutable(badRights),
      {
        code: "ZBIN_SECTION_RIGHTS",
        offset: 104n,
        value: 7n,
        message: "CODE rights must be 5",
      },
    );
  }

  /* Space conflict and atomic applyZbinLoadPlan failure. */
  {
    const conflictSpace = {
      mappings: [],
      leases: [{ start: 0n, length: 4096n, label: "w31-busy-lease" }],
    };
    const conflictSnapshot = spaceSnapshot(conflictSpace);
    const conflictRuntime = new ZbinRuntime({ space: conflictSpace });
    const error = captureFailure(
      "base space lease conflict",
      () => conflictRuntime.loadExecutable(user2.bytes),
    );
    failureCaseCount += 1;
    assert.equal(error.code, "ZBIN_TARGET_CONFLICT");
    assert.equal(error.offset, 0n);
    assert.equal(error.value, 0n);
    assert.ok(error.message.includes("overlaps existing lease w31-busy-lease"));
    assert.equal(conflictRuntime.current(), null);
    assert.deepEqual([...conflictRuntime.libraryNames()], []);
    assert.equal(spaceSnapshot(conflictSpace), conflictSnapshot, "conflict space untouched");
    failureEvidence.push({
      case: "base space lease conflict",
      code: error.code,
      offset: error.offset.toString(),
      value: error.value.toString(),
      preserved: true,
    });
    const goodPlan = inspectImage(user2.bytes, { role: "exec" }).plan;
    assert.ok(goodPlan !== null);
    const applyConflict = {
      mappings: [],
      leases: [{
        start: goodPlan.mappings[0].address,
        length: goodPlan.mappings[0].mappedBytes,
        label: "w31-apply-lease",
      }],
    };
    deepFreeze(applyConflict);
    const applySnapshot = spaceSnapshot(applyConflict);
    const applyError = captureFailure(
      "applyZbinLoadPlan conflict",
      () => applyZbinLoadPlan(applyConflict, goodPlan),
    );
    failureCaseCount += 1;
    assert.equal(applyError.code, "ZBIN_TARGET_CONFLICT");
    assert.equal(spaceSnapshot(applyConflict), applySnapshot, "failed applyZbinLoadPlan preserves old space");
    failureEvidence.push({
      case: "applyZbinLoadPlan conflict",
      code: applyError.code,
      offset: applyError.offset === undefined ? null : applyError.offset.toString(),
      value: applyError.value === undefined || applyError.value === null ? null : applyError.value.toString(),
      preserved: true,
    });
  }

  /* Library baseline failures: old installation/library/space preserved. */
  const lib2 = libraryFixtures.get(2);
  const lib2Sites = validateSidecar(lib2.debugBytes, lib2.bytes, 2, 6, "matlib.obr", "libFn", 300);
  const libBaselineRuntime = new ZbinRuntime({ cacheEntries: 32, cacheBytes: 8 * 1024 * 1024 });
  const libBaselineInstalled = libBaselineRuntime.loadExecutable(mainStub.bytes, {
    libraries: [{ name: "matlib", bytes: lib2.bytes }],
    sourceFile: "mainlib.obr",
    sourceSites: mainStubSites,
  });
  void lib2Sites;
  const libBaselineSummary = executeLibraryInstallation(libBaselineInstalled, mainStub, lib2);
  const libBaselineOut = libBaselineInstalled.exportAddress(null, "data_out");
  const libBaselineData = libBaselineInstalled.exportAddress("matlib", "lib_data");
  const libBaselineTail = libBaselineInstalled.exportAddress("matlib", "lib_tail");
  const libBaselineSnapshot = {
    space: spaceSnapshot(libBaselineInstalled.space),
    libraries: [...libBaselineRuntime.libraryNames()],
    retired: libBaselineInstalled.core.state().retired,
    halted: libBaselineInstalled.core.state().halted,
    outputHex: Buffer.from(libBaselineInstalled.readMemory(libBaselineOut, 32)).toString("hex"),
    dataValue: libBaselineInstalled.wordAt(libBaselineData).toString(),
    tailValue: libBaselineInstalled.wordAt(libBaselineTail).toString(),
  };
  function assertLibBaselinePreserved(label) {
    assert.equal(libBaselineRuntime.current(), libBaselineInstalled, `${label}: old library installation preserved`);
    assert.equal(spaceSnapshot(libBaselineInstalled.space), libBaselineSnapshot.space, `${label}: old space unchanged`);
    assert.deepEqual([...libBaselineRuntime.libraryNames()], libBaselineSnapshot.libraries, `${label}: library names unchanged`);
    const state = libBaselineInstalled.core.state();
    assert.equal(state.retired, libBaselineSnapshot.retired, `${label}: old core retired unchanged`);
    assert.equal(state.halted, libBaselineSnapshot.halted);
    assert.equal(
      Buffer.from(libBaselineInstalled.readMemory(libBaselineOut, 32)).toString("hex"),
      libBaselineSnapshot.outputHex,
      `${label}: old output unchanged`,
    );
    assert.equal(libBaselineInstalled.wordAt(libBaselineData).toString(), libBaselineSnapshot.dataValue);
    assert.equal(libBaselineInstalled.wordAt(libBaselineTail).toString(), libBaselineSnapshot.tailValue);
  }
  function expectLibFailure(label, fn, expected) {
    const error = captureFailure(label, fn);
    failureCaseCount += 1;
    assert.equal(error.code, expected.code, `${label}: code (${error.message})`);
    if (expected.offset !== undefined) assert.equal(error.offset, expected.offset, `${label}: offset`);
    if (expected.value !== undefined) assert.equal(error.value, expected.value, `${label}: value`);
    if (expected.message !== undefined) {
      if (expected.message instanceof RegExp) assert.match(error.message, expected.message);
      else assert.ok(error.message.includes(expected.message), `${label}: ${error.message}`);
    }
    assertLibBaselinePreserved(label);
    failureEvidence.push({
      case: label,
      code: error.code,
      offset: error.offset === undefined ? null : error.offset.toString(),
      value: error.value === undefined || error.value === null ? null : error.value.toString(),
      preserved: true,
    });
    return error;
  }

  const libFullLength = BigInt(lib2.bytes.length);
  expectLibFailure(
    "replaceLibrary truncated library",
    () => libBaselineRuntime.replaceLibrary("matlib", lib2.bytes.slice(0, lib2.bytes.length - 1)),
    { code: "ZBIN_TRUNCATED", offset: 8n, value: libFullLength },
  );
  expectLibFailure(
    "replaceLibrary trailing garbage library",
    () => libBaselineRuntime.replaceLibrary("matlib", concatBytes(lib2.bytes, Uint8Array.of(0))),
    { code: "ZBIN_TRAILING_BYTES", offset: 8n, value: libFullLength },
  );
  const mainStubImports = parseZbin(mainStub.bytes).imports;
  const missingLibDataImport = mainStubImports.find((item) => item.name === "lib_data");
  assert.ok(missingLibDataImport !== undefined);
  const libMissingExport = buildLibraryMissingExport(ctx, inspectImage);
  expectLibFailure(
    "replaceLibrary missing exported symbol",
    () => libBaselineRuntime.replaceLibrary("matlib", libMissingExport.bytes),
    {
      code: "ZBIN_UNRESOLVED_SYMBOL",
      offset: missingLibDataImport.fileOffset,
      value: null,
      message: 'module "matlib" does not export "lib_data"',
    },
  );
  expectLibFailure(
    "inline load missing library export",
    () => libBaselineRuntime.loadExecutable(mainStub.bytes, {
      libraries: [{ name: "matlib", bytes: libMissingExport.bytes }],
    }),
    {
      code: "ZBIN_UNRESOLVED_SYMBOL",
      offset: missingLibDataImport.fileOffset,
      value: null,
      message: 'module "matlib" does not export "lib_data"',
    },
  );
  expectLibFailure(
    "inline load truncated library",
    () => libBaselineRuntime.loadExecutable(mainStub.bytes, {
      libraries: [{ name: "matlib", bytes: lib2.bytes.slice(0, lib2.bytes.length - 1) }],
    }),
    { code: "ZBIN_TRUNCATED", offset: 8n, value: libFullLength },
  );
  expectLibFailure(
    "replaceLibrary wrong role image",
    () => libBaselineRuntime.replaceLibrary("matlib", user2.bytes),
    { code: "ZBIN_ROLE", offset: 0n, value: 1n, message: "library role requires shared kind 2" },
  );

  /* Atomic successful library swap preserves the old installation. */
  {
    const replacement = buildLibraryReplacement(ctx, inspectImage, 99n);
    const previous = libBaselineRuntime.current();
    const oldOutput = Buffer.from(previous.readMemory(libBaselineOut, 32)).toString("hex");
    const oldSpace = spaceSnapshot(previous.space);
    const next = libBaselineRuntime.replaceLibrary("matlib", replacement.bytes);
    assert.ok(next !== null && next !== previous);
    assert.equal(libBaselineRuntime.current(), next);
    assert.deepEqual([...libBaselineRuntime.libraryNames()], ["matlib"]);
    const newData = next.exportAddress("matlib", "lib_data");
    assert.notEqual(newData, null);
    assert.equal(next.wordAt(newData), 99n);
    const newSummary = executeLibraryInstallation(next, mainStub, replacement);
    assert.notEqual(newSummary.outputHex, oldOutput);
    assert.equal(Buffer.from(previous.readMemory(libBaselineOut, 32)).toString("hex"), oldOutput,
      "old installation retains old library output after swap");
    assert.equal(spaceSnapshot(previous.space), oldSpace, "old installation space unchanged after swap");
    assert.equal(next.core.state().retired, 21);
    // A failed swap after a successful swap must preserve the new installation too.
    const beforeError = {
      space: spaceSnapshot(next.space),
      retired: next.core.state().retired,
      outputHex: Buffer.from(next.readMemory(next.exportAddress(null, "data_out"), 32)).toString("hex"),
    };
    const err = captureFailure(
      "replaceLibrary failure after successful swap",
      () => libBaselineRuntime.replaceLibrary("matlib", libMissingExport.bytes),
    );
    failureCaseCount += 1;
    assert.equal(err.code, "ZBIN_UNRESOLVED_SYMBOL");
    assert.equal(libBaselineRuntime.current(), next);
    assert.equal(spaceSnapshot(next.space), beforeError.space);
    assert.equal(next.core.state().retired, beforeError.retired);
    assert.equal(
      Buffer.from(next.readMemory(next.exportAddress(null, "data_out"), 32)).toString("hex"),
      beforeError.outputHex,
    );
    failureEvidence.push({
      case: "replaceLibrary failure after successful swap",
      code: err.code,
      offset: err.offset === undefined ? null : err.offset.toString(),
      value: err.value === undefined || err.value === null ? null : err.value.toString(),
      preserved: true,
    });
  }

  /* Execute-from-DATA fault + debug location/error mapping. */
  {
    const execData = buildExecuteFromDataFixture(ctx, inspectImage);
    const execDebug = execData.debugBytes;
    const execImage = zbinView.parseZbin(execData.bytes);
    const validated = zbinView.validateZbinDebug(execData.debugBytes, execImage);
    assert.equal(validated.kind, 1);
    assert.equal(validated.instructionCount, 3);
    assert.deepEqual(validated.entries.map((entry) => entry.line), [40, 41, 42]);
    assert.equal(validated.entries[1].file, "execdata.obr");
    assert.equal(validated.entries[1].function, "execFromData");
    const expectedLocation = "pc=0x0000000000001010 instruction #1 (line 41) file=execdata.obr function=execFromData";
    assert.equal(zbinView.debugErrorLocationAtPc(execDebug, 0x1010), expectedLocation);
    assert.throws(
      () => zbinView.debugErrorLocationAtPc(execDebug, 0x1004),
      /DebugLocation.*pc=0x0000000000001004/,
    );
    const sourceSites = validated.entries.map((entry) => ({
      line: entry.line,
      file: entry.file,
      function: entry.function,
    }));
    const faultRuntime = new ZbinRuntime();
    const faultInstalled = faultRuntime.loadExecutable(execData.bytes, {
      addressSpace: { start: 0x1000n, end: 0x100000n },
      sourceFile: "execdata.obr",
      sourceSites,
    });
    assert.equal(faultInstalled.entry, 0x1000n);
    const dataTarget = faultInstalled.exportAddress(null, "data_target");
    assert.equal(dataTarget, 0x2000n);
    assert.equal(faultInstalled.wordAt(0x1008n), dataTarget, "call target relocation applied to DATA address");
    const dataMapping = faultInstalled.plan.main.mappings.find((mapping) => mapping.sectionType === 3);
    assert.equal(dataMapping.executable, false, "DATA mapping is not executable");
    const outcome = faultInstalled.core.runSlice(100);
    assert.equal(outcome.kind, "fault");
    assert.equal(outcome.fault instanceof Zcp3Fault, true);
    const fault = outcome.fault;
    assert.equal(fault.status, Zcp3Status.Denied);
    assert.equal(fault.statusName, "DENIED");
    assert.equal(fault.code, "DENIED");
    assert.equal(fault.mnemonic, "call");
    assert.equal(fault.pc, 0x1010n);
    assert.equal(fault.instructionIndex, 1);
    assert.equal(fault.source.file, "execdata.obr");
    assert.equal(fault.source.line, 41);
    assert.equal(fault.source.functionName, "execFromData");
    assert.equal(zbinView.debugErrorLocationAtPc(execDebug, fault.pc), expectedLocation);
    assert.equal(faultInstalled.core.state().faulted, true);
    failureCaseCount += 1;
    failureEvidence.push({
      case: "execute-from-DATA runtime fault",
      code: fault.code,
      offset: fault.pc.toString(),
      value: dataTarget.toString(),
      preserved: false,
      location: expectedLocation,
    });

    const toolDebug = spawnSync(
      ctx.tool,
      [
        "debug",
        path.basename(execData.paths.zbinPath),
        "--sites",
        path.basename(execData.paths.sitesPath),
        "--base-pc",
        "0x1000",
        "--pc",
        "0x1010",
        "--json",
      ],
      { cwd: ctx.workDir, encoding: "utf8", windowsHide: true, timeout: 60000 },
    );
    assert.equal(toolDebug.status, 0, `zbin-tool debug --pc failed: ${toolDebug.stderr}`);
    const mapped = JSON.parse(toolDebug.stdout.trim());
    assert.equal(mapped.instruction, 1);
    assert.equal(mapped.pc, 0x1010);
    assert.equal(mapped.line, 41);
    assert.equal(mapped.file, "execdata.obr");
    assert.equal(mapped.function, "execFromData");
    const toolErrorAt = spawnSync(
      ctx.tool,
      [
        "debug",
        path.basename(execData.paths.zbinPath),
        "--sites",
        path.basename(execData.paths.sitesPath),
        "--base-pc",
        "0x1000",
        "--error-at",
        "0x1010",
      ],
      { cwd: ctx.workDir, encoding: "utf8", windowsHide: true, timeout: 60000 },
    );
    assert.equal(toolErrorAt.status, 0, `zbin-tool debug --error-at failed: ${toolErrorAt.stderr}`);
    assert.ok(toolErrorAt.stdout.includes(expectedLocation), `tool error location mismatch: ${toolErrorAt.stdout}`);
    const toolSidecar = spawnSync(
      ctx.tool,
      [
        "debug",
        path.basename(execData.paths.zbinPath),
        "--sites",
        path.basename(execData.paths.sitesPath),
        "--base-pc",
        "0x1000",
        "--error-map",
      ],
      { cwd: ctx.workDir, encoding: "utf8", windowsHide: true, timeout: 60000 },
    );
    assert.equal(toolSidecar.status, 0);
    assert.ok(toolSidecar.stdout.includes("instruction #1 (line 41) file=execdata.obr function=execFromData"));
  }

  const matrixDigest = crypto.createHash("sha256").update(JSON.stringify(matrixEvidence)).digest("hex");
  console.log(
    `l60-real-load-matrix: 20 real ZBIN/ZCP3 loads executed across kernel/user/library/driver/AP x 2/16/32/64 MiB ` +
      `(effectiveImageBytes verified, RO/X mapping rights, relocations, stack, entry, deterministic output digest=${matrixDigest}); ` +
      `cross-section relocations, ZSP2 image admission limits, ${failureCaseCount} failure cases with atomic old-installation/space preservation and debug location mapping ok`,
  );
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}

function executeRoleInstallation(installed, fixture) {
  const dataOut = installed.exportAddress(null, "data_out");
  const dataTail = installed.exportAddress(null, "data_tail");
  assert.notEqual(dataOut, null);
  assert.notEqual(dataTail, null);
  const outcome = installed.core.runSlice(1000);
  assert.equal(outcome.kind, "halt");
  assert.equal(outcome.fault, null);
  assert.equal(outcome.steps, fixture.expectedSteps);
  assert.equal(installed.core.state().retired, fixture.expectedRetired);
  assert.equal(installed.core.getRegister(2), fixture.labelWord);
  assert.equal(installed.core.getRegister(4), fixture.doubleWord);
  assert.equal(installed.core.getRegister(6), fixture.doubleWord);
  const output = installed.readMemory(dataOut, 32);
  assert.equal(readU64At(output, 0), fixture.labelWord);
  assert.equal(readU64At(output, 8), fixture.doubleWord);
  assert.equal(readU64At(output, 16), fixture.doubleWord);
  assert.equal(readU64At(output, 24), TEXT_WORD);
  assert.equal(installed.wordAt(dataTail), fixture.doubleWord);
  assert.equal(installed.wordAt(installed.stackTop - 8n), fixture.doubleWord);
  return {
    outputHex: Buffer.from(output).toString("hex"),
    r2: installed.core.getRegister(2).toString(16),
    r4: installed.core.getRegister(4).toString(16),
    r6: installed.core.getRegister(6).toString(16),
    tail: installed.wordAt(dataTail).toString(16),
    stack: installed.wordAt(installed.stackTop - 8n).toString(16),
    steps: outcome.steps,
    retired: installed.core.state().retired,
  };
}

function executeLibraryInstallation(installed, mainFixture, libFixture) {
  const combined = BigInt.asUintN(64, libFixture.labelWord + libFixture.dataValue);
  const dataOut = installed.exportAddress(null, "data_out");
  const dataTail = installed.exportAddress(null, "data_tail");
  const libData = installed.exportAddress("matlib", "lib_data");
  const libTail = installed.exportAddress("matlib", "lib_tail");
  assert.notEqual(dataOut, null);
  assert.notEqual(dataTail, null);
  assert.notEqual(libData, null);
  assert.notEqual(libTail, null);
  const outcome = installed.core.runSlice(1000);
  assert.equal(outcome.kind, "halt");
  assert.equal(outcome.fault, null);
  assert.equal(outcome.steps, 21);
  assert.equal(installed.core.state().retired, 21);
  assert.equal(installed.core.getRegister(0), libFixture.labelWord);
  assert.equal(installed.core.getRegister(3), libFixture.dataValue);
  assert.equal(installed.core.getRegister(4), combined);
  const output = installed.readMemory(dataOut, 32);
  assert.equal(readU64At(output, 0), combined);
  assert.equal(readU64At(output, 8), libFixture.labelWord);
  assert.equal(readU64At(output, 16), combined);
  assert.equal(readU64At(output, 24), TEXT_WORD);
  assert.equal(installed.wordAt(dataTail), combined);
  assert.equal(installed.wordAt(libData), libFixture.dataValue);
  assert.equal(installed.wordAt(libTail), libFixture.labelWord);
  void mainFixture;
  return {
    outputHex: Buffer.from(output).toString("hex"),
    r0: installed.core.getRegister(0).toString(16),
    r3: installed.core.getRegister(3).toString(16),
    r4: installed.core.getRegister(4).toString(16),
    tail: installed.wordAt(dataTail).toString(16),
    libTail: installed.wordAt(libTail).toString(16),
    steps: outcome.steps,
    retired: installed.core.state().retired,
  };
}
