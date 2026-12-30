/**
 * Reproducible Obr ZCP3 optimization A/B benchmark.
 *
 * Compiles real repository examples/fixtures twice with `-zbin` (default
 * optimizer on, then `--no-zcp3-opt`) and reports per-fixture instruction /
 * code-byte counts, reductions, aggregate totals and mean reduction.
 *
 * Usage: node Toolchain/obr-zcp3-efficiency-bench.mjs [--json]
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const zbinTool = process.env.ZBIN_TOOL ?? path.join(repo, "Compiler/ObrCompiler", `zbin-tool${suffix}`);
const lib = path.join(repo, "Compiler/ObrCompiler/lib");
const memory = path.join(repo, "ZerOS-PRO/Hardware/Memory");

const corpus = [
  ["Compiler/ObrCompiler/examples/arith.obr", []],
  ["Compiler/ObrCompiler/examples/loop.obr", []],
  ["Compiler/ObrCompiler/examples/fib.obr", []],
  ["Compiler/ObrCompiler/examples/ptr.obr", []],
  ["Compiler/ObrCompiler/examples/struct-value.obr", []],
  ["Compiler/ObrCompiler/examples/interface.obr", []],
  ["Compiler/ObrCompiler/examples/iterable.obr", []],
  ["Compiler/ObrCompiler/examples/map-index.obr", []],
  ["Compiler/ObrCompiler/examples/volatile-poll.obr", []],
  ["Compiler/ObrCompiler/examples/class-dtor.obr", []],
  ["Compiler/ObrCompiler/examples/switch.obr", []],
  ["Compiler/ObrCompiler/examples/logic.obr", []],
  ["Compiler/ObrCompiler/tests/zcp3-subset.obr", []],
  ["Compiler/ObrCompiler/tests/zcp3-w30.obr", ["-I", memory]],
  ["Compiler/ObrCompiler/tests/zcp3-w44-fmod.obr", []],
  ["Compiler/ObrCompiler/tests/zcp3-w43-lang.obr", []],
  ["Compiler/ObrCompiler/tests/zcp3-w40.obr", ["-I", lib, "-I", memory]],
  ["Compiler/ObrCompiler/tests/zcp3-w35.obr", ["-I", lib, "-I", memory]],
  ["Compiler/ObrCompiler/tests/zcp3-full.obr", ["-I", lib, "-I", memory]],
  ["Compiler/ObrCompiler/tests/closures.obr", ["-I", lib]],
];

if (!fs.existsSync(obrc) || !fs.existsSync(zbinTool)) {
  console.error("obrc/zbin-tool not found; build Compiler/ObrCompiler first");
  process.exit(1);
}

fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "obr-zcp3-bench-"));

function measure(source, extra, optimize, tag) {
  const out = path.join(work, `${tag}.zbin`);
  const args = [source, "-zbin", ...extra, ...(optimize ? [] : ["--no-zcp3-opt"]), "-o", out];
  const compiled = spawnSync(obrc, args, { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 });
  if (compiled.status !== 0) {
    throw new Error(`compile failed for ${source} (${optimize ? "opt" : "noopt"}): ${compiled.stderr || compiled.stdout}`);
  }
  const disasm = spawnSync(zbinTool, ["debug", out, "--text"], {
    cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000,
  });
  if (disasm.status !== 0) throw new Error(`disassemble failed for ${source}: ${disasm.stderr}`);
  const match = /codeBytes=(\d+) entries=(\d+)/.exec(disasm.stdout);
  if (!match) throw new Error(`cannot parse disassembly summary for ${source}`);
  return { codeBytes: Number(match[1]), instructions: Number(match[2]) };
}

try {
  const rows = [];
  let totalInstructionsOff = 0;
  let totalInstructionsOn = 0;
  let totalBytesOff = 0;
  let totalBytesOn = 0;
  let reductionSum = 0;
  let counted = 0;
  for (let index = 0; index < corpus.length; index += 1) {
    const [relative, extra] = corpus[index];
    const source = path.join(repo, relative);
    const base = path.basename(relative);
    const off = measure(source, extra, false, `noopt-${index}-${base}`);
    const on = measure(source, extra, true, `opt-${index}-${base}`);
    const instrReduction = off.instructions === 0 ? 0 : 100 * (off.instructions - on.instructions) / off.instructions;
    const byteReduction = off.codeBytes === 0 ? 0 : 100 * (off.codeBytes - on.codeBytes) / off.codeBytes;
    rows.push({
      fixture: relative.replace(/\\/g, "/"),
      instructionsOff: off.instructions,
      instructionsOn: on.instructions,
      instructionReductionPercent: Number(instrReduction.toFixed(2)),
      codeBytesOff: off.codeBytes,
      codeBytesOn: on.codeBytes,
      codeByteReductionPercent: Number(byteReduction.toFixed(2)),
    });
    totalInstructionsOff += off.instructions;
    totalInstructionsOn += on.instructions;
    totalBytesOff += off.codeBytes;
    totalBytesOn += on.codeBytes;
    reductionSum += byteReduction;
    counted += 1;
  }
  const summary = {
    fixtures: rows.length,
    instructionsOff: totalInstructionsOff,
    instructionsOn: totalInstructionsOn,
    instructionReductionPercent: Number((100 * (totalInstructionsOff - totalInstructionsOn) / totalInstructionsOff).toFixed(2)),
    codeBytesOff: totalBytesOff,
    codeBytesOn: totalBytesOn,
    codeByteReductionPercent: Number((100 * (totalBytesOff - totalBytesOn) / totalBytesOff).toFixed(2)),
    meanFixtureByteReductionPercent: Number((reductionSum / counted).toFixed(2)),
  };
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ summary, rows }, null, 2));
  } else {
    for (const row of rows) {
      console.log(
        `${row.fixture}: ${row.instructionsOff}->${row.instructionsOn} instr ` +
        `(${row.instructionReductionPercent.toFixed(1)}%), ${row.codeBytesOff}->${row.codeBytesOn} B ` +
        `(${row.codeByteReductionPercent.toFixed(1)}%)`,
      );
    }
    console.log(
      `TOTAL (${summary.fixtures} fixtures): ${summary.instructionsOff}->${summary.instructionsOn} instr ` +
      `(${summary.instructionReductionPercent.toFixed(1)}%), ${summary.codeBytesOff}->${summary.codeBytesOn} B ` +
      `(${summary.codeByteReductionPercent.toFixed(1)}%), mean fixture byte reduction ${summary.meanFixtureByteReductionPercent.toFixed(1)}%`,
    );
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
