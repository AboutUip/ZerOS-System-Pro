/**
 * Standalone ZIRQ1 M1 runner. Executes the shared case table and writes real
 * evidence under ZIRQ1_EVIDENCE_DIR (default: OS temp directory):
 *   <name>.json  case names + pass/fail + model snapshot
 *   <name>.log   short human-readable transcript
 *
 * Optional env: ZIRQ1_EVIDENCE_NAME (default "m1"), ZIRQ1_EVIDENCE_SLICE,
 * ZIRQ1_EVIDENCE_STATUS. The runner never writes a repo-local evidence path by
 * default; callers that want local evidence set ZIRQ1_EVIDENCE_DIR explicitly.
 *
 * Run from the repo root:
 *   node ZerOS-PRO/Hardware/Irq/Test/Zirq1Check.mjs
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createZirq1Controller } from "../Model/Zirq1.ts";
import { runZirq1Cases } from "./Zirq1Cases.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../..");
const evidenceDir = process.env.ZIRQ1_EVIDENCE_DIR === undefined
  ? path.join(os.tmpdir(), "zeros-zirq1")
  : path.resolve(process.env.ZIRQ1_EVIDENCE_DIR);
const evidenceName = process.env.ZIRQ1_EVIDENCE_NAME === undefined
  ? "m1"
  : process.env.ZIRQ1_EVIDENCE_NAME;
const evidenceSlice = process.env.ZIRQ1_EVIDENCE_SLICE === undefined
  ? "P2b-IRQ / M1"
  : process.env.ZIRQ1_EVIDENCE_SLICE;
const evidenceStatus = process.env.ZIRQ1_EVIDENCE_STATUS === undefined
  ? "M1 PASS"
  : process.env.ZIRQ1_EVIDENCE_STATUS;
const evidenceJson = path.join(evidenceDir, `${evidenceName}.json`);
const evidenceLog = path.join(evidenceDir, `${evidenceName}.log`);

function hex32(value) {
  return `0x${value.toString(16).padStart(8, "0")}`;
}

function jsonReplacer(_key, value) {
  return typeof value === "bigint" ? `0x${value.toString(16)}` : value;
}

function buildModelEvidence() {
  const irq = createZirq1Controller();
  irq.registerLine(1, { trigger: "level", priority: 0, affinity: 0b10n, enabled: false });
  irq.registerLine(5, { trigger: "edge", priority: 15, affinity: 0b100000n, enabled: true });
  irq.raiseLine(1);
  irq.raiseLine(5);
  const pick = irq.pickPending(5);
  const claim = irq.ackLine(5);
  return {
    setup: {
      line1: { trigger: "level", priority: 0, affinity: "0x2", enabled: false },
      line5: { trigger: "edge", priority: 15, affinity: "0x20", enabled: true },
      actions: ["raise 1", "raise 5", "pick cpu 5", "ack 5"],
    },
    pick,
    claim,
    snapshot: irq.snapshot(),
    registers: irq.readRegisters(),
  };
}

const results = runZirq1Cases();
const passed = results.filter((result) => result.passed).length;
const failed = results.length - passed;
const model = buildModelEvidence();

for (const [index, result] of results.entries()) {
  const label = `${String(index + 1).padStart(2, "0")} ${result.passed ? "PASS" : "FAIL"} ${result.name}`;
  console.log(label);
  if (!result.passed) {
    console.error(`     ${result.error}`);
  }
}

const summary = {
  total: results.length,
  passed,
  failed,
};
const payload = {
  slice: evidenceSlice,
  status: failed === 0 ? evidenceStatus : "M1 FAIL",
  gate: "P2b-IRQ NOT PASSED",
  scope: "host model only; no CPU/kernel integration; P2b-IRQ NOT PASSED",
  contract: [
    "Hardware-Contract.md §2",
    "ADR-013-Device-Bus-BAR.md §2.3",
    "ADR-002-ZCP2-ISA.md D4",
  ],
  notes: [
    "PRIO is 4-bit with 0 as the highest priority per Hardware-Contract §2.1.",
    "TRIGGER is host wiring/config; ZIRQ1 has no TRIGGER MMIO register.",
    "M1 does not implement MSI; CAPS.bit1 is 0.",
    "SPURIOUS/MISSED are saturating u32 W1C counters; storm is a host diagnostic.",
  ],
  command: "node ZerOS-PRO/Hardware/Irq/Test/Zirq1Check.mjs",
  summary,
  cases: results,
  model,
};

fs.mkdirSync(evidenceDir, { recursive: true });
fs.writeFileSync(evidenceJson, `${JSON.stringify(payload, jsonReplacer, 2)}\n`);

const snapshot = model.snapshot;
const registers = model.registers;
const logLines = [
  "ZIRQ1 host model check",
  `slice: ${evidenceSlice}`,
  `status: ${payload.status}`,
  "scope: host model only; no CPU/kernel integration; P2b-IRQ NOT PASSED",
  `command: ${payload.command}`,
  ...results.map((result, index) => (
    `${String(index + 1).padStart(2, "0")} ${result.passed ? "PASS" : "FAIL"} ${result.name}`
  )),
  `summary: ${String(passed)}/${String(results.length)} passed, ${String(failed)} failed`,
  `registers: magic=${hex32(registers.magic)} abi=${hex32(registers.abi)} lineCount=${String(registers.lineCount)} caps=${hex32(registers.caps)} pending=${hex32(registers.pending)} active=${hex32(registers.active)} mask=${hex32(registers.mask)} spurious=${String(registers.spurious)} missed=${String(registers.missed)}`,
  `snapshot: raw=${hex32(snapshot.rawStatus)} pending=${hex32(snapshot.pending)} active=${hex32(snapshot.active)} mask=${hex32(snapshot.mask)} storm=${String(snapshot.stormEvents)} doubleEoi=${String(snapshot.doubleEoi)}`,
  `evidence: ${path.relative(repoRoot, evidenceJson).replaceAll("\\", "/")}`,
];
fs.writeFileSync(evidenceLog, `${logLines.join("\n")}\n`);

console.log(`summary: ${String(passed)}/${String(results.length)} passed, ${String(failed)} failed`);
console.log(`evidence: ${path.relative(repoRoot, evidenceJson).replaceAll("\\", "/")}`);
if (failed !== 0) {
  process.exitCode = 1;
}
