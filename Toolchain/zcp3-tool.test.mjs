/**
 * C1 ZCP3 tooling bridge regression.
 *
 * Exercises the product `zcp3-tool` built with ObrCompiler: registry wiring,
 * all-57 opcode assembly/disassembly round-trip, step/next-PC semantics,
 * source-site debug mapping and located errors (file/line/instruction/PC/field).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { languageTestWork } from "./obr-language-test-work.mjs";
import { resolveObrc } from "./Build/Plan.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const tool = path.join(path.dirname(resolveObrc(repo)), process.platform === "win32" ? "zcp3-tool.exe" : "zcp3-tool");
assert.ok(fs.existsSync(tool), `zcp3-tool is missing at ${tool}; build ObrCompiler first`);
const work = languageTestWork("zcp3-tool");

function run(args) {
  return spawnSync(tool, args, { encoding: "utf8", timeout: 60000, windowsHide: true });
}

function must(args) {
  const result = run(args);
  assert.equal(result.status, 0, `zcp3-tool ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

function sampleLine(info) {
  const reg = (mask, value) => (info.uses & mask) !== 0 ? `r${String(value)}` : "0";
  const D = reg(1, 1);
  const A = reg(2, 2);
  const B = reg(4, Math.max(info.minB, 3));
  const C = reg(8, Math.max(info.minC, 4));
  const W = (info.uses & 16) !== 0 ? "8" : "0";
  let I = "0";
  if ((info.uses & 32) !== 0) {
    if (info.signedI) I = "16";
    else if (info.name === "platform") I = "4294967295";
    else if (info.name === "const") I = "42";
    else {
      const low = Number(info.minI);
      const high = Number(info.maxI) > 8 ? low : Number(info.maxI);
      I = String(Math.max(low, Math.min(high, 1)));
    }
  }
  return `${info.name} ${D},${A},${B},${C},${W},${I}`;
}

try {
  /* 1. Registry JSON matches InstructionRegistry.md rows and names. */
  const registry = JSON.parse(must(["registry", "--json"]));
  assert.equal(registry.length, 57);
  assert.ok(registry.every((item, index) => item.opcode === index));
  const registryMd = fs.readFileSync(
    path.join(repo, "Documents/Protocol/PhysicalHardware/Cpu/InstructionRegistry.md"), "utf8");
  const rows = [];
  for (const line of registryMd.split(/\r?\n/)) {
    if (!line.startsWith("|<a id=\"n")) continue;
    const match = /^\|<a id="n(\d+)"><\/a>(\d+)\|`([^`]+)`\|([^|]*)\|/.exec(line);
    assert.ok(match, `cannot parse registry row: ${line}`);
    rows.push({ code: Number(match[2]), name: match[3], contract: match[4] });
  }
  assert.equal(rows.length, 57);
  for (let index = 0; index < 57; index += 1) {
    assert.equal(registry[index].opcode, rows[index].code);
    assert.equal(registry[index].name, rows[index].name);
    assert.equal(registry[index].contract, rows[index].contract);
  }
  for (const expected of ["move", "repeat", "movev", "compare", "locate", "scanv", "transcode", "spread", "span", "scan", "vector", "sum16", "f32op", "f128op", "platform"]) {
    assert.ok(registry.some((item) => item.name === expected), `registry missing ${expected}`);
  }

  /* 2. All 57 instructions assemble, disassemble and byte-round-trip. */
  const sampleLines = registry.map(sampleLine);
  const asmPath = path.join(work, "all.zcp3");
  const binPath = path.join(work, "all.bin");
  fs.writeFileSync(asmPath, `; all 57 registered opcodes\n${sampleLines.join("\n")}\n`, "utf8");
  const assembleOutput = must(["asm", asmPath, "--base-pc", "0x1000", "-o", binPath]);
  assert.equal(assembleOutput.trim().split(/\r?\n/).length, 57);
  const binary = fs.readFileSync(binPath);
  assert.equal(binary.length, 57 * 16);
  const disassembled = JSON.parse(must(["disasm", binPath, "--base-pc", "0x1000", "--json"]));
  assert.equal(disassembled.length, 57);
  for (let index = 0; index < 57; index += 1) {
    assert.equal(disassembled[index].instruction, index);
    assert.equal(disassembled[index].pc, 0x1000 + index * 16);
    assert.ok(disassembled[index].text.startsWith(registry[index].name), disassembled[index].text);
  }
  const roundtripAsm = path.join(work, "roundtrip.zcp3");
  const roundtripBin = path.join(work, "roundtrip.bin");
  fs.writeFileSync(roundtripAsm, `${disassembled.map((entry) => entry.text).join("\n")}\n`, "utf8");
  must(["asm", roundtripAsm, "--base-pc", "0x1000", "-o", roundtripBin, "--quiet"]);
  assert.deepEqual(fs.readFileSync(roundtripBin), binary, "disasm text re-assembles byte-exactly");

  /* 3. Sites sidecar maps instruction index to source line/file/function. */
  const sitesPath = path.join(work, "all.sites.tsv");
  const siteLines = Array.from({ length: 57 }, (_, index) => `${String(100 + index)}\tall.obr\tfn${String(index)}`);
  fs.writeFileSync(sitesPath, `${siteLines.join("\n")}\n`, "utf8");
  const annotated = JSON.parse(must(["disasm", binPath, "--base-pc", "0x1000", "--sites", sitesPath, "--json"]));
  assert.equal(annotated[34].file, "all.obr");
  assert.equal(annotated[34].function, "fn34");
  assert.equal(annotated[34].line, 134);
  const mappedByPc = JSON.parse(must(["map", "--sites", sitesPath, "--base-pc", "0x1000", "--pc", "0x1220", "--json"]));
  assert.deepEqual(mappedByPc, { pc: 0x1220, instruction: 34, line: 134, file: "all.obr", function: "fn34" });
  const mappedByLine = JSON.parse(must(["map", "--sites", sitesPath, "--base-pc", "0x1000", "--line", "134", "--json"]));
  assert.equal(mappedByLine.pc, 0x1000 + 34 * 16);
  const missingLine = run(["map", "--sites", sitesPath, "--base-pc", "0x1000", "--line", "999"]);
  assert.notEqual(missingLine.status, 0);
  assert.match(missingLine.stderr, /no instruction for source line 999/);

  /* 4. Step every opcode plus explicit branch/link semantics. */
  for (let index = 0; index < 57; index += 1) {
    const stepped = JSON.parse(must([
      "step", binPath, "--base-pc", "0x1000", "--pc", `0x${(0x1000 + index * 16).toString(16)}`,
      "--sites", sitesPath, "--json"
    ]));
    assert.equal(stepped.pc, 0x1000 + index * 16);
    assert.equal(stepped.text, annotated[index].text);
    assert.equal(stepped.line, 100 + index);
    assert.equal(stepped.file, "all.obr");
    assert.equal(stepped.function, `fn${String(index)}`);
  }
  const jzPc = 0x1000 + 23 * 16;
  const jzTaken = JSON.parse(must(["step", binPath, "--base-pc", "0x1000", "--pc", `0x${jzPc.toString(16)}`, "--reg", "r2=0", "--json"]));
  assert.equal(jzTaken.branchTaken, true);
  assert.equal(jzTaken.nextPc, jzPc + 16 + 16);
  const jzNotTaken = JSON.parse(must(["step", binPath, "--base-pc", "0x1000", "--pc", `0x${jzPc.toString(16)}`, "--reg", "r2=1", "--json"]));
  assert.equal(jzNotTaken.branchTaken, false);
  assert.equal(jzNotTaken.nextPc, jzPc + 16);
  const jnzPc = 0x1000 + 24 * 16;
  const jnzTaken = JSON.parse(must(["step", binPath, "--base-pc", "0x1000", "--pc", `0x${jnzPc.toString(16)}`, "--reg", "r2=1", "--json"]));
  assert.equal(jnzTaken.branchTaken, true);
  const jumpPc = 0x1000 + 25 * 16;
  const jump = JSON.parse(must(["step", binPath, "--base-pc", "0x1000", "--pc", `0x${jumpPc.toString(16)}`, "--reg", "r2=0x1ff0", "--json"]));
  assert.equal(jump.branchTaken, true);
  assert.equal(jump.nextPc, 0x2000);
  const callPc = 0x1000 + 26 * 16;
  const call = JSON.parse(must(["step", binPath, "--base-pc", "0x1000", "--pc", `0x${callPc.toString(16)}`, "--reg", "r2=0x1ff0", "--json"]));
  assert.equal(call.branchTaken, true);
  assert.equal(call.writesLink, true);
  assert.equal(call.linkRegister, 1);
  assert.equal(call.linkValue, callPc + 16);
  assert.equal(call.nextPc, 0x2000);

  /* 5. Located errors: asm line/instruction/PC/field and step/disasm reserved byte with site line. */
  const badAsm = path.join(work, "bad.obr.zcp3");
  fs.writeFileSync(badAsm, "nop\nconst r1,0,0,0,0,42\nload r1,r2,0,0,3,0\n", "utf8");
  const badAsmResult = run(["asm", badAsm, "--base-pc", "0x4000"]);
  assert.notEqual(badAsmResult.status, 0);
  assert.match(badAsmResult.stderr, /bad\.obr\.zcp3:3: error: ZCP3 InvalidWidth/);
  assert.match(badAsmResult.stderr, /instruction #2 \(line 3\)/);
  assert.match(badAsmResult.stderr, /pc=0x0000000000004020/);
  assert.match(badAsmResult.stderr, /field=W/);

  for (const [fields, field] of [["r4,0,65537", "C"], ["0,8,65537", "W"], ["0,0,4294967296", "I"]]) {
    fs.writeFileSync(badAsm, `nop\nplatform r1,r2,r3,${fields}\n`, "utf8");
    const invalid = run(["asm", badAsm, "--base-pc", "0x4000"]);
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /instruction #1 \(line 2\).*pc=0x0000000000004010/);
    assert.ok(invalid.stderr.includes(`field=${field}`), invalid.stderr);
  }

  const corrupt = Buffer.from(binary);
  corrupt[34 * 16 + 7] = 1;
  const corruptPath = path.join(work, "corrupt.bin");
  fs.writeFileSync(corruptPath, corrupt);
  const badDisasm = run(["disasm", corruptPath, "--base-pc", "0x1000", "--sites", sitesPath]);
  assert.notEqual(badDisasm.status, 0);
  assert.match(badDisasm.stderr, /ReservedByteNonZero/);
  assert.match(badDisasm.stderr, /instruction #34 \(line 134\)/);
  assert.match(badDisasm.stderr, /field=reserved/);
  const badStep = run(["step", corruptPath, "--base-pc", "0x1000", "--pc", `0x${(0x1000 + 34 * 16).toString(16)}`, "--sites", sitesPath]);
  assert.notEqual(badStep.status, 0);
  assert.match(badStep.stderr, /ReservedByteNonZero/);
  assert.match(badStep.stderr, /instruction #34 \(line 134\)/);
  assert.match(badStep.stderr, /field=reserved/);

  console.log("zcp3-tool: registry 57 rows, all 57 asm/disasm/step round-trips, sites map and located errors ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
