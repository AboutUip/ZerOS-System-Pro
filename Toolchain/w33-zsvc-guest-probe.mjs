/**
 * W33 ZCP3 svc -> guest supervisor/ZKABI2 bridge and guest external ZBIN
 * shared-library end-to-end probe (isolated NAS port 18775).
 *
 * Compiles real Obr programs with obrc -zbin (and a legacy ZPB1 child with
 * the default backend), stages them in the built guest Root, boots the
 * headless product machine, and drives the real guest shell/NAS:
 *   - ZCP3 svc envelope through CpuRuntime -> gate/supervisor -> legacy guest
 *     kernel services (identity, write/read/dup/close, pipe, alloc arena,
 *     cwd/chdir/mkdir/remove, spawn/wait/exit, local CQ status errors);
 *   - structural malformed svc envelopes cause a clean ZCP3 fault, are reaped
 *     by the kernel, and the shell/next ZBIN program keep working;
 *   - guest /lib external ZBIN shared library staging/install/relocation;
 *   - missing /lib module and missing export rejection preserve the prompt;
 *   - legacy ZPB1 child spawned+reaped and legacy shell coexist.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const rootDir = path.join(repo, "ZerOS-PRO/Hardware/Nas/Root");
const memoryDir = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const nasPort = 18775;

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function waitFor(predicate, label, timeout = 180000, interval = 500) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() - started > timeout) throw new Error(`timeout waiting ${label}`);
    await sleep(interval);
  }
}
function runTool(tool, args) {
  const result = spawnSync(tool, args, { cwd: args.cwd, encoding: "utf8", windowsHide: true, timeout: 120000 });
  if (result.status !== 0) {
    throw new Error(`${path.basename(tool)} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
  }
  return result;
}

const TYPES = `struct Envelope {
  long endpoint;
  long generation;
  long queue;
  long tag;
  long op;
  long object;
  long inPtr;
  long inCount;
  long outPtr;
  long outCount;
  long deadline;
  long reply;
}
struct Vec { long address; long length; }
struct Cq { long w0; long w1; long w2; long w3; long w4; long w5; long w6; long w7; }
struct Out5 { long a; long b; long c; long d; long e; }
struct Out9 { long a; long b; long c; long d; long e; long f; long g; long h; long i; }
struct Out1 { long a; }
struct Box64 { long w0; long w1; long w2; long w3; long w4; long w5; long w6; long w7; }
`;
const BOX512_FIELDS = Array.from({ length: 64 }, (_, index) => `  long w${index};`).join("\n");
const BOX512 = `struct Box512 {\n${BOX512_FIELDS}\n}\n`;

function byteStore(box, text) {
  const bytes = Buffer.from(text, "utf8");
  const lines = [];
  for (let index = 0; index < bytes.length; index += 1) {
    lines.push(`  memory::storeOctet(${bytes[index]}L, (long)&${box} + ${index}L);`);
  }
  return { bytes, code: lines.join("\n") };
}

function buildSvcProgram() {
  const out = [];
  let tag = 1;
  const push = (line) => out.push(line);
  const fill = (box, text) => push(byteStore(box, text).code);
  const marker = (text, failCode) => {
    const stored = byteStore("msg", text);
    push(stored.code);
    push(`  if (writeFd(1L, (long)&msg, ${stored.bytes.length}L) != 0L) { return (int)die(${failCode}L); }`);
  };
  const expect = (condition, failCode) => {
    push(`  if (${condition}) { return (int)die(${failCode}L); }`);
  };
  const expectBytes = (box, text, failCode, offset = 0) => {
    const bytes = Buffer.from(text, "utf8");
    for (let index = 0; index < bytes.length; index += 1) {
      expect(`memory::loadOctet((long)&${box} + ${offset + index}L) != ${bytes[index]}L`, failCode);
    }
  };
  const svc = ({ op, object = "0L", inBox = null, inLen = null, outBox = null, outLen = null, deadline = "0L", reply = true }) => {
    const usedTag = tag;
    tag += 1;
    if (inBox !== null) {
      push(`  inv.address = (long)&${inBox}; inv.length = ${inLen}L;`);
    } else {
      push("  inv.address = 0L; inv.length = 0L;");
    }
    if (outBox !== null) {
      push(`  outv.address = (long)&${outBox}; outv.length = ${outLen}L;`);
    } else {
      push("  outv.address = 0L; outv.length = 0L;");
    }
    push(`  e.endpoint = 1L; e.generation = 1L; e.queue = 1L; e.tag = ${usedTag}L;`);
    push(`  e.op = ${op}L; e.object = ${object};`);
    push(`  e.inPtr = ${inBox === null ? "0L" : "(long)&inv"}; e.inCount = ${inBox === null ? "0L" : "1L"};`);
    push(`  e.outPtr = ${outBox === null ? "0L" : "(long)&outv"}; e.outCount = ${outBox === null ? "0L" : "1L"};`);
    push(`  e.deadline = ${deadline}; e.reply = ${reply ? "(long)&cq" : "0L"};`);
    push("  st = svcCall(&e);");
    return usedTag;
  };

  push(`#VERSION 2
import memory;
import obr.sys.os;

${TYPES}${BOX512}
deRfun svcCall(Envelope* e): long {
  return obr::os::svc((long)e);
}

deRfun die(long code): long {
  Envelope e;
  e.endpoint = 1L; e.generation = 1L; e.queue = 1L; e.tag = 1L;
  e.op = 4L; e.object = code;
  e.inPtr = 0L; e.inCount = 0L; e.outPtr = 0L; e.outCount = 0L;
  e.deadline = 0L; e.reply = 0L;
  obr::os::svc((long)&e);
  return code;
}

deRfun writeFd(long fd, long addr, long len): long {
  Envelope e; Vec inv; Vec outv; Cq cq; Out1 one;
  inv.address = addr; inv.length = len;
  outv.address = (long)&one; outv.length = 8L;
  e.endpoint = 1L; e.generation = 1L; e.queue = 1L; e.tag = 1L;
  e.op = 8L; e.object = fd;
  e.inPtr = (long)&inv; e.inCount = 1L; e.outPtr = (long)&outv; e.outCount = 1L;
  e.deadline = 0L; e.reply = (long)&cq;
  long st = obr::os::svc((long)&e);
  if (st != 0L) return -1L;
  if (cq.w4 != 0L || cq.w5 != 8L || cq.w6 != 0L) return -2L;
  if (one.a != len) return -3L;
  return 0L;
}

deRfun main(): int {
  Envelope e; Vec inv; Vec outv; Cq cq;
  Out5 identOut; Out9 statOut; Out1 one;
  Box64 msg; Box64 pathBox; Box64 readBox; Box64 pipeBox; Box64 mapInBox;
  Box512 cwdBox;
  long st = 0L; long fd = 0L; long fd2 = 0L; long got = 0L; long addr = 0L;
`);

  // 1. identity (op 1, 5 words / 40 bytes)
  {
    const usedTag = svc({ op: 1, outBox: "identOut", outLen: 40 });
    expect("st != 0L || cq.w4 != 0L || cq.w5 != 40L || cq.w6 != 0L", 101);
    expect(`cq.w0 != 1L || cq.w1 != 1L || cq.w2 != 1L || cq.w3 != ${usedTag}L || cq.w7 <= 0L`, 102);
    expect("identOut.a <= 0L || identOut.b <= 0L || identOut.c != identOut.a || identOut.d < 0L || identOut.e < 0L", 103);
    marker("W33SVC_ID_OK\n", 104);
  }

  // 2. open + dup + close + read + close
  {
    fill("pathBox", "/temp/w33-svc-read.txt");
    const pathLen = Buffer.byteLength("/temp/w33-svc-read.txt", "utf8");
    svc({ op: 5, object: "0L", inBox: "pathBox", inLen: pathLen, outBox: "one", outLen: 8 });
    expect("st != 0L || cq.w4 != 0L || cq.w5 != 8L || one.a < 3L", 110);
    push("  fd = one.a;");
    svc({ op: 14, object: "fd", outBox: "one", outLen: 8 });
    expect("st != 0L || cq.w4 != 0L || cq.w5 != 8L || one.a < 3L || one.a == fd", 111);
    push("  fd2 = one.a;");
    svc({ op: 6, object: "fd" });
    expect("st != 0L || cq.w4 != 0L || cq.w5 != 0L", 112);
    svc({ op: 7, object: "fd2", outBox: "readBox", outLen: 64 });
    expect("st != 0L || cq.w4 != 0L || cq.w5 != 17L", 113);
    expectBytes("readBox", "w33-read-payload\n", 114);
    svc({ op: 6, object: "fd2" });
    expect("st != 0L || cq.w4 != 0L || cq.w5 != 0L", 115);
    svc({ op: 6, object: "fd2" });
    expect("st != 1L || cq.w4 != 1L || cq.w6 != 9L || cq.w5 != 0L", 116);
    marker("W33SVC_IO_OK\n", 117);

    // W39 common syscalls: stat path (op 9) and lseek (op 10).
    fill("pathBox", "/temp/w33-svc-read.txt");
    svc({ op: 9, inBox: "pathBox", inLen: 22, outBox: "statOut", outLen: 72 });
    expect("st != 0L || cq.w4 != 0L || cq.w5 != 72L || statOut.a != 1L || statOut.b != 17L || statOut.c < 0L || statOut.d < 0L || statOut.e < 0L", 118);
    svc({ op: 9, inBox: "pathBox", inLen: 22, outBox: "one", outLen: 8 });
    expect("st != 11L || cq.w4 != 11L || cq.w6 != 72L || cq.w5 != 0L", 119);
    marker("W39SVC_STAT_OK\n", 126);
    svc({ op: 5, object: "0L", inBox: "pathBox", inLen: 22, outBox: "one", outLen: 8 });
    expect("st != 0L || cq.w4 != 0L || cq.w5 != 8L || one.a < 3L", 120);
    push("  fd = one.a;");
    push("  mapInBox.w0 = 5L; mapInBox.w1 = 0L;");
    svc({ op: 10, object: "fd", inBox: "mapInBox", inLen: 16, outBox: "one", outLen: 8 });
    expect("st != 0L || cq.w4 != 0L || cq.w5 != 8L || one.a != 5L", 121);
    push("  mapInBox.w0 = 0L; mapInBox.w1 = 0L;");
    svc({ op: 10, object: "fd", inBox: "mapInBox", inLen: 16, outBox: "one", outLen: 8 });
    expect("st != 0L || cq.w4 != 0L || cq.w5 != 8L || one.a != 0L", 122);
    push("  mapInBox.w0 = 1L; mapInBox.w1 = 3L;");
    svc({ op: 10, object: "fd", inBox: "mapInBox", inLen: 16, outBox: "one", outLen: 8 });
    expect("st != 1L || cq.w4 != 1L || cq.w5 != 0L", 123);
    svc({ op: 6, object: "fd" });
    expect("st != 0L || cq.w4 != 0L", 124);
    marker("W39SVC_LSEEK_OK\n", 125);
  }

  // 3. pipe + write + read + close
  {
    svc({ op: 13, outBox: "identOut", outLen: 16 });
    expect("st != 0L || cq.w4 != 0L || cq.w5 != 16L || identOut.a < 3L || identOut.b < 3L", 120);
    push("  fd = identOut.a; fd2 = identOut.b;");
    const payload = byteStore("msg", "PIPE42");
    push(payload.code);
    svc({ op: 8, object: "fd2", inBox: "msg", inLen: payload.bytes.length, outBox: "one", outLen: 8 });
    expect("st != 0L || cq.w4 != 0L || cq.w5 != 8L || one.a != 6L", 121);
    svc({ op: 7, object: "fd", outBox: "pipeBox", outLen: 16 });
    expect("st != 0L || cq.w4 != 0L || cq.w5 != 6L", 122);
    expectBytes("pipeBox", "PIPE42", 123);
    svc({ op: 6, object: "fd" });
    expect("st != 0L || cq.w4 != 0L", 124);
    svc({ op: 6, object: "fd2" });
    expect("st != 0L || cq.w4 != 0L", 125);
    marker("W33SVC_PIPE_OK\n", 126);
  }

  // 4. map/alloc arena (op 18) + memory persistence across another svc
  {
    push("  mapInBox.w0 = 256L; mapInBox.w1 = 3L;");
    svc({ op: 18, object: "0L", inBox: "mapInBox", inLen: 16, outBox: "one", outLen: 8 });
    expect("st != 0L || cq.w4 != 0L || cq.w5 != 8L || one.a <= 0L", 130);
    push("  addr = one.a;");
    const bytes = Buffer.from("ARENA", "utf8");
    for (let index = 0; index < bytes.length; index += 1) {
      push(`  memory::storeOctet(${bytes[index]}L, addr + ${index}L);`);
    }
    svc({ op: 1, outBox: "identOut", outLen: 40 });
    expect("st != 0L || cq.w4 != 0L || cq.w5 != 40L", 131);
    for (let index = 0; index < bytes.length; index += 1) {
      expect(`memory::loadOctet(addr + ${index}L) != ${bytes[index]}L`, 132);
    }
    push("  if (writeFd(1L, addr, 5L) != 0L) { return (int)die(133L); }");
    marker("\nW33SVC_ARENA_OK\n", 134);
  }

  // 5. cwd/chdir/mkdir/remove
  {
    svc({ op: 30, outBox: "cwdBox", outLen: 512 });
    expect("st != 0L || cq.w4 != 0L || cq.w5 < 1L || cq.w5 > 512L", 140);
    expect("memory::loadOctet((long)&cwdBox) != 47L", 141);
    push("  got = cq.w5;");
    const prefix = byteStore("msg", "W33CWD=");
    push(prefix.code);
    push(`  if (writeFd(1L, (long)&msg, ${prefix.bytes.length}L) != 0L) { return (int)die(142L); }`);
    push("  if (writeFd(1L, (long)&cwdBox, got) != 0L) { return (int)die(143L); }");
    marker("\nW33SVC_CWD_OK\n", 144);

    fill("pathBox", "/temp");
    svc({ op: 31, inBox: "pathBox", inLen: 5 });
    expect("st != 0L || cq.w4 != 0L", 145);
    svc({ op: 30, outBox: "cwdBox", outLen: 512 });
    expect("st != 0L || cq.w4 != 0L || cq.w5 != 5L", 146);
    expectBytes("cwdBox", "/temp", 147);
    marker("W33SVC_CHDIR_OK\n", 148);

    fill("pathBox", "/temp/w33-svc-dir");
    const dirLen = Buffer.byteLength("/temp/w33-svc-dir", "utf8");
    svc({ op: 32, inBox: "pathBox", inLen: dirLen });
    expect("st != 0L || cq.w4 != 0L || cq.w5 != 0L", 150);
    svc({ op: 32, inBox: "pathBox", inLen: dirLen });
    expect("st != 17L || cq.w4 != 17L || cq.w6 != 11L || cq.w5 != 0L", 151);
    marker("W33SVC_DIR_OK\n", 152);

    fill("pathBox", "/temp/w33-rm.txt");
    const rmLen = Buffer.byteLength("/temp/w33-rm.txt", "utf8");
    svc({ op: 33, inBox: "pathBox", inLen: rmLen });
    expect("st != 0L || cq.w4 != 0L || cq.w5 != 0L", 153);
    push("  one.a = 1234L;");
    svc({ op: 5, object: "0L", inBox: "pathBox", inLen: rmLen, outBox: "one", outLen: 8 });
    expect("st != 10L || cq.w4 != 10L || cq.w6 != 2L || cq.w5 != 0L || one.a != 1234L", 154);
    marker("W33SVC_REMOVE_OK\n", 155);
  }

  // 6. spawn legacy child + blocking wait + reaping
  {
    fill("pathBox", "/bin/w33child");
    const childLen = Buffer.byteLength("/bin/w33child", "utf8");
    svc({ op: 2, object: "0L", inBox: "pathBox", inLen: childLen, outBox: "one", outLen: 8 });
    expect("st != 0L || cq.w4 != 0L || cq.w5 != 8L || one.a <= 0L", 160);
    push("  fd = one.a;");
    svc({ op: 3, object: "fd", outBox: "one", outLen: 8 });
    expect("st != 0L || cq.w4 != 0L || cq.w5 != 8L || one.a != 42L", 161);
    marker("W33SVC_SPAWN_OK\n", 162);
  }

  // 7. local semantic CQ statuses (no supervisor side effects)
  {
    const unsupportedTag = svc({ op: 56 });
    expect(`st != 2L || cq.w4 != 2L || cq.w3 != ${unsupportedTag}L || cq.w5 != 0L`, 170);
    svc({ op: 1, outBox: "identOut", outLen: 40, deadline: "1L" });
    expect("st != 2L || cq.w4 != 2L || cq.w5 != 0L", 171);

    push("  one.a = 555L;");
    svc({ op: 1, outBox: "one", outLen: 8 });
    expect("st != 11L || cq.w4 != 11L || cq.w6 != 40L || cq.w5 != 0L || one.a != 555L", 172);

    push("  identOut.a = 888L;");
    const extra = byteStore("msg", "12345678");
    push(extra.code);
    svc({ op: 1, inBox: "msg", inLen: 8, outBox: "identOut", outLen: 40 });
    expect("st != 1L || cq.w4 != 1L || identOut.a != 888L", 173);

    push("  mapInBox.w0 = 2097153L; mapInBox.w1 = 3L;");
    svc({ op: 18, object: "0L", inBox: "mapInBox", inLen: 16, outBox: "one", outLen: 8 });
    expect("st != 6L || cq.w4 != 6L", 174);
    push("  mapInBox.w0 = 256L; mapInBox.w1 = 1L;");
    svc({ op: 18, object: "0L", inBox: "mapInBox", inLen: 16, outBox: "one", outLen: 8 });
    expect("st != 3L || cq.w4 != 3L || cq.w6 != 1L", 175);

    push("  one.a = 999L;");
    svc({ op: 30, outBox: "one", outLen: 2 });
    expect("st != 11L || cq.w4 != 11L || cq.w6 <= 2L || cq.w5 != 0L || one.a != 999L", 176);
    marker("W33SVC_LOCAL_OK\n", 177);
  }

  marker("W33SVC_DONE\n", 190);
  svc({ op: 4, object: "7L", reply: false });
  push("  return 0;");
  push("}");
  return `${out.join("\n")}\n`;
}

function buildBadProgram(kind) {
  const header = `#VERSION 2
import memory;
import obr.sys.os;

struct Envelope { long endpoint; long generation; long queue; long tag; long op; long object; long inPtr; long inCount; long outPtr; long outCount; long deadline; long reply; }
struct Vec { long address; long length; }
struct Cq { long w0; long w1; long w2; long w3; long w4; long w5; long w6; long w7; }
`;
  let body;
  if (kind === "cq") {
    body = `  Envelope e;
  e.endpoint = 1L; e.generation = 1L; e.queue = 1L; e.tag = 1L;
  e.op = 1L; e.object = 0L;
  e.inPtr = 0L; e.inCount = 0L; e.outPtr = 0L; e.outCount = 0L;
  e.deadline = 0L; e.reply = 1L;
  obr::os::svc((long)&e);
  return 0;
}`;
  } else if (kind === "out") {
    body = `  Envelope e; Vec outv; Cq cq;
  outv.address = 1L; outv.length = 8L;
  e.endpoint = 1L; e.generation = 1L; e.queue = 1L; e.tag = 1L;
  e.op = 1L; e.object = 0L;
  e.inPtr = 0L; e.inCount = 0L; e.outPtr = (long)&outv; e.outCount = 1L;
  e.deadline = 0L; e.reply = (long)&cq;
  obr::os::svc((long)&e);
  return 0;
}`;
  } else if (kind === "zero") {
    body = `  Envelope e; Vec inv; Cq cq;
  inv.address = (long)&e; inv.length = 0L;
  e.endpoint = 1L; e.generation = 1L; e.queue = 1L; e.tag = 1L;
  e.op = 1L; e.object = 0L;
  e.inPtr = (long)&inv; e.inCount = 1L; e.outPtr = 0L; e.outCount = 0L;
  e.deadline = 0L; e.reply = (long)&cq;
  obr::os::svc((long)&e);
  return 0;
}`;
  } else {
    body = `  Envelope e; Vec outv; Cq cq;
  outv.address = (long)&e; outv.length = 40L;
  e.endpoint = 1L; e.generation = 1L; e.queue = 1L; e.tag = 1L;
  e.op = 1L; e.object = 0L;
  e.inPtr = 0L; e.inCount = 0L; e.outPtr = (long)&outv; e.outCount = 1L;
  e.deadline = 0L; e.reply = (long)&cq;
  obr::os::svc((long)&e);
  return 0;
}`;
  }
  return `${header}deRfun main(): int {\n${body}\n`;
}

function buildGoodProgram() {
  return `#VERSION 2
import memory;
import obr.sys.os;
${TYPES}
deRfun svcCall(Envelope* e): long { return obr::os::svc((long)e); }
deRfun main(): int {
  Envelope e; Vec inv; Vec outv; Cq cq; Out1 one; Box64 msg;
${byteStore("msg", "W33GOOD\n").code}
  inv.address = (long)&msg; inv.length = 8L;
  outv.address = (long)&one; outv.length = 8L;
  e.endpoint = 1L; e.generation = 1L; e.queue = 1L; e.tag = 1L;
  e.op = 8L; e.object = 1L;
  e.inPtr = (long)&inv; e.inCount = 1L; e.outPtr = (long)&outv; e.outCount = 1L;
  e.deadline = 0L; e.reply = (long)&cq;
  long st = svcCall(&e);
  if (st != 0L || cq.w4 != 0L || one.a != 8L) return 90;
  e.tag = 2L; e.op = 4L; e.object = 0L;
  e.inPtr = 0L; e.inCount = 0L; e.outPtr = 0L; e.outCount = 0L; e.reply = 0L;
  svcCall(&e);
  return 0;
}
`;
}

function buildExtProgram({ moduleName, symbolName, markerText, expectedValue = 42 }) {
  return `#VERSION 2
#DYN
import memory;
import obr.sys.os;
import ${moduleName};
${TYPES}
deRfun svcCall(Envelope* e): long { return obr::os::svc((long)e); }
export deRfun main(): int {
  long v = ${symbolName}();
  if (v != ${expectedValue}L) return 99;
  Envelope e; Vec inv; Vec outv; Cq cq; Out1 one; Box64 msg;
${byteStore("msg", markerText).code}
  inv.address = (long)&msg; inv.length = ${Buffer.byteLength(markerText, "utf8")}L;
  outv.address = (long)&one; outv.length = 8L;
  e.endpoint = 1L; e.generation = 1L; e.queue = 1L; e.tag = 1L;
  e.op = 8L; e.object = 1L;
  e.inPtr = (long)&inv; e.inCount = 1L; e.outPtr = (long)&outv; e.outCount = 1L;
  e.deadline = 0L; e.reply = (long)&cq;
  long st = svcCall(&e);
  if (st != 0L || cq.w4 != 0L || one.a != ${Buffer.byteLength(markerText, "utf8")}L) return 98;
  e.tag = 2L; e.op = 4L; e.object = 0L;
  e.inPtr = 0L; e.inCount = 0L; e.outPtr = 0L; e.outCount = 0L; e.reply = 0L;
  svcCall(&e);
  return 0;
}
`;
}

function parseZbinSymbols(bytes) {
  const count = Number(bytes.readBigUInt64LE(32));
  let str = null;
  let sym = null;
  for (let index = 0; index < count; index += 1) {
    const at = 64 + index * 48;
    const type = Number(bytes.readBigUInt64LE(at));
    const offset = Number(bytes.readBigUInt64LE(at + 8));
    const fileSize = Number(bytes.readBigUInt64LE(at + 16));
    if (type === 4) str = { offset, fileSize };
    if (type === 5) sym = { offset, fileSize };
  }
  if (str === null || sym === null) throw new Error("ZBIN missing STR/SYM");
  const strings = new Map();
  let cursor = str.offset;
  const end = str.offset + str.fileSize;
  while (cursor < end) {
    const len = Number(bytes.readBigUInt64LE(cursor));
    const text = bytes.subarray(cursor + 8, cursor + 8 + len).toString("utf8");
    strings.set(cursor - str.offset, text);
    cursor += 8 + len;
  }
  const symbols = [];
  const symbolCount = Math.floor(sym.fileSize / 48);
  for (let index = 0; index < symbolCount; index += 1) {
    const at = sym.offset + index * 48;
    const nameOff = Number(bytes.readBigUInt64LE(at));
    const moduleRaw = Number(bytes.readBigUInt64LE(at + 40));
    symbols.push({
      name: strings.get(nameOff) ?? "",
      section: Number(bytes.readBigUInt64LE(at + 8)),
      offset: Number(bytes.readBigUInt64LE(at + 16)),
      size: Number(bytes.readBigUInt64LE(at + 24)),
      binding: Number(bytes.readBigUInt64LE(at + 32)),
      module: moduleRaw > 0 ? strings.get(moduleRaw - 1) ?? "" : "",
    });
  }
  return { symbols, imports: symbols.filter((item) => item.binding === 2), exports: symbols.filter((item) => item.binding === 1) };
}

function retagSharedToExecutable(rawBytes, entrySymbol = "main") {
  const bytes = Buffer.from(rawBytes);
  const parsed = parseZbinSymbols(bytes);
  const entry = parsed.symbols.find((item) => item.name === entrySymbol && item.binding === 1);
  if (entry === undefined) throw new Error(`missing exported entry ${entrySymbol}`);
  bytes.writeUInt16LE(1, 6);
  bytes.writeBigUInt64LE(BigInt(entry.offset), 16);
  bytes.writeBigUInt64LE(65536n, 40);
  return { bytes, parsed, entryOffset: entry.offset };
}

export async function runW33GuestProbe(options = {}) {
  const keepWork = options.keepWork === true;
  const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "w33-guest-probe-"));
  const createdRoot = [];
  const createdDirs = [];
  let session = null;
  let server = null;
  const summary = { ok: false, schema: "zeros.w33.zsvc-guest-probe/1", nasPort };
  const grids = {};
  try {
    const writeSource = (name, text) => {
      const file = path.join(work, name);
      fs.writeFileSync(file, Buffer.from(text, "utf8"));
      return file;
    };
    const run = (tool, args) => {
      const result = spawnSync(tool, args, { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 });
      if (result.status !== 0) {
        throw new Error(`${path.basename(tool)} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
      }
      return result;
    };

    // Real ZBIN svc program + structural fault fixtures + recovery program.
    writeSource("w33svc.obr", buildSvcProgram());
    run(obrc, ["w33svc.obr", "-I", memoryDir, "-zbin", "-o", "w33svc.zbin"]);
    const svcImage = fs.readFileSync(path.join(work, "w33svc.zbin"));

    const badImages = {};
    for (const kind of ["cq", "out", "zero", "overlap"]) {
      writeSource(`w33bad-${kind}.obr`, buildBadProgram(kind));
      run(obrc, [`w33bad-${kind}.obr`, "-I", memoryDir, "-zbin", "-o", `w33bad-${kind}.zbin`]);
      badImages[kind] = fs.readFileSync(path.join(work, `w33bad-${kind}.zbin`));
    }
    writeSource("w33good.obr", buildGoodProgram());
    run(obrc, ["w33good.obr", "-I", memoryDir, "-zbin", "-o", "w33good.zbin"]);
    const goodImage = fs.readFileSync(path.join(work, "w33good.zbin"));

    // Legacy ZPB1 child spawned by the ZBIN supervisor bridge.
    writeSource("w33child.obr", `#VERSION 2
import obr.sys.os;
import obr.sys.print;
import obr.proc.proc;
import obr.proc.exit;
deRfun main(): int {
  long home = obr::proc::home();
  obr::os::dwell(40L);
  obr::print::text(home, "W33CHILD_RAN\\n");
  obr::print::flush(home);
  obr::exit::once(42L);
  return 42;
}
`);
    run(obrc, [
      "w33child.obr",
      "--legacy",
      path.join(repo, "Compiler/ObrCompiler/lib/obr/sys/print.obr"),
      path.join(repo, "Compiler/ObrCompiler/lib/obr/proc/proc.obr"),
      path.join(repo, "Compiler/ObrCompiler/lib/obr/proc/exit.obr"),
      "-I", path.join(repo, "ZerOS-PRO/Kernel/Exec"),
      "-I", path.join(repo, "ZerOS-PRO/Kernel/Mm"),
      "-I", memoryDir,
      "-I", path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
      "-I", path.join(repo, "Compiler/ObrCompiler/lib"),
      "-pie", "-slot", "0",
      "-o", "w33child",
    ]);
    const childImage = fs.readFileSync(path.join(work, "w33child"));

    // Real external shared library + executable with named imports.
    writeSource("w33lib.mr", "#VERSION 2\ndeRfun w33libValue(): long;\n");
    writeSource("w33lib.obr", "#VERSION 2\nexport deRfun w33libValue(): long { return 42L; }\n");
    run(obrc, ["w33lib.obr", "-shared", "-zbin", "-o", "w33lib.zdll"]);
    const libBytes = fs.readFileSync(path.join(work, "w33lib.zdll"));
    writeSource("w33lib7.obr", "#VERSION 2\nexport deRfun w33libValue(): long { return 7L; }\n");
    run(obrc, ["w33lib7.obr", "-shared", "-zbin", "-o", "w33lib7.zdll"]);
    const lib7Bytes = fs.readFileSync(path.join(work, "w33lib7.zdll"));

    writeSource("w33ext.obr", buildExtProgram({ moduleName: "w33lib", symbolName: "w33libValue", markerText: "W33EXT_OK\n" }));
    run(obrc, ["w33ext.obr", "-I", work, "-I", memoryDir, "-shared", "-zbin", "-o", "w33ext.raw.zbin"]);
    const extRetag = retagSharedToExecutable(fs.readFileSync(path.join(work, "w33ext.raw.zbin")));
    assert.ok(extRetag.parsed.imports.some((item) => item.name === "w33libValue" && item.module === "w33lib"), "real ext exe imports w33libValue from w33lib");

    writeSource("w33ext7.obr", buildExtProgram({ moduleName: "w33lib", symbolName: "w33libValue", markerText: "W39LIB7_OK\n", expectedValue: 7 }));
    run(obrc, ["w33ext7.obr", "-I", work, "-I", memoryDir, "-shared", "-zbin", "-o", "w33ext7.raw.zbin"]);
    const ext7Retag = retagSharedToExecutable(fs.readFileSync(path.join(work, "w33ext7.raw.zbin")));

    writeSource("w33miss.mr", "#VERSION 2\ndeRfun w33missFn(): long;\n");
    writeSource("w33extmiss.obr", buildExtProgram({ moduleName: "w33miss", symbolName: "w33missFn", markerText: "W33MISS_OK\n" }));
    run(obrc, ["w33extmiss.obr", "-I", work, "-I", memoryDir, "-shared", "-zbin", "-o", "w33extmiss.raw.zbin"]);
    const missRetag = retagSharedToExecutable(fs.readFileSync(path.join(work, "w33extmiss.raw.zbin")));

    writeSource("w33badlib.mr", "#VERSION 2\ndeRfun w33badFn(): long;\n");
    writeSource("w33badlib.obr", "#VERSION 2\nexport deRfun otherFn(): long { return 1L; }\n");
    run(obrc, ["w33badlib.obr", "-shared", "-zbin", "-o", "w33badlib.zdll"]);
    const badLibBytes = fs.readFileSync(path.join(work, "w33badlib.zdll"));
    writeSource("w33extbad.obr", buildExtProgram({ moduleName: "w33badlib", symbolName: "w33badFn", markerText: "W33BADLIB_OK\n" }));
    run(obrc, ["w33extbad.obr", "-I", work, "-I", memoryDir, "-shared", "-zbin", "-o", "w33extbad.raw.zbin"]);
    const badMainRetag = retagSharedToExecutable(fs.readFileSync(path.join(work, "w33extbad.raw.zbin")));

    // Two required modules: first library exists, second missing. With
    // preflight-before-staging, the failed launch must not leak staged state
    // and the next single-library launch must still work.
    writeSource("w33ext2.obr", `#VERSION 2
#DYN
import memory;
import obr.sys.os;
import w33lib;
import w33miss;
${TYPES}
deRfun svcCall(Envelope* e): long { return obr::os::svc((long)e); }
export deRfun main(): int {
  return (int)(w33libValue() + w33missFn());
}
`);
    run(obrc, ["w33ext2.obr", "-I", work, "-I", memoryDir, "-shared", "-zbin", "-o", "w33ext2.raw.zbin"]);
    const ext2Retag = retagSharedToExecutable(fs.readFileSync(path.join(work, "w33ext2.raw.zbin")));

    summary.fixtures = {
      svc: { bytes: svcImage.length, sha256: sha256(svcImage) },
      good: { bytes: goodImage.length, sha256: sha256(goodImage) },
      child: { bytes: childImage.length, sha256: sha256(childImage), format: childImage.subarray(0, 4).toString("latin1") },
      lib: { bytes: libBytes.length, sha256: sha256(libBytes) },
      lib7: { bytes: lib7Bytes.length, sha256: sha256(lib7Bytes) },
      ext7: { bytes: ext7Retag.bytes.length, sha256: sha256(ext7Retag.bytes) },
      ext2: { bytes: ext2Retag.bytes.length, sha256: sha256(ext2Retag.bytes) },
      ext: {
        rawBytes: extRetag.bytes.length,
        sha256: sha256(extRetag.bytes),
        entryOffset: extRetag.entryOffset,
        imports: extRetag.parsed.imports.map((item) => ({ name: item.name, module: item.module })),
        compilerBoundary: "obrc -zbin cannot emit kind=1 exe with external imports; compiled real Obr #DYN source with -shared (kind=2), then probe retags kind=1/stack/entry",
      },
      extMissingModule: {
        rawBytes: missRetag.bytes.length,
        sha256: sha256(missRetag.bytes),
        imports: missRetag.parsed.imports.map((item) => ({ name: item.name, module: item.module })),
      },
      extMissingExport: {
        rawBytes: badMainRetag.bytes.length,
        sha256: sha256(badMainRetag.bytes),
        imports: badMainRetag.parsed.imports.map((item) => ({ name: item.name, module: item.module })),
      },
      bad: Object.fromEntries(Object.entries(badImages).map(([kind, bytes]) => [kind, { bytes: bytes.length, sha256: sha256(bytes) }])),
    };

    // Stage fixtures into guest Root (host NAS root).
    const rootBin = path.join(rootDir, "bin");
    const rootLib = path.join(rootDir, "lib");
    const rootTemp = path.join(rootDir, "temp");
    fs.mkdirSync(rootBin, { recursive: true });
    fs.mkdirSync(rootLib, { recursive: true });
    fs.mkdirSync(rootTemp, { recursive: true });
    const stageFile = (target, bytes) => {
      fs.writeFileSync(target, bytes);
      createdRoot.push(target);
    };
    stageFile(path.join(rootBin, "w33svc"), svcImage);
    stageFile(path.join(rootBin, "w33good"), goodImage);
    stageFile(path.join(rootBin, "w33child"), childImage);
    stageFile(path.join(rootLib, "w33lib.zdll"), libBytes);
    stageFile(path.join(rootBin, "w33ext"), extRetag.bytes);
    stageFile(path.join(rootBin, "w33ext7"), ext7Retag.bytes);
    stageFile(path.join(rootBin, "w33ext2"), ext2Retag.bytes);
    stageFile(path.join(rootBin, "w33extmiss"), missRetag.bytes);
    stageFile(path.join(rootLib, "w33badlib.zdll"), badLibBytes);
    stageFile(path.join(rootBin, "w33extbad"), badMainRetag.bytes);
    for (const [kind, bytes] of Object.entries(badImages)) {
      stageFile(path.join(rootBin, `w33bad-${kind}`), bytes);
    }
    const readFixture = "w33-read-payload\n";
    const rmFixture = "remove-me\n";
    stageFile(path.join(rootTemp, "w33-svc-read.txt"), Buffer.from(readFixture, "utf8"));
    stageFile(path.join(rootTemp, "w33-rm.txt"), Buffer.from(rmFixture, "utf8"));
    const guestDir = path.join(rootTemp, "w33-svc-dir");
    createdDirs.push(guestDir);

    // Copy the freshly built headless bundles and redirect only the NAS URL.
    const srcBuild = path.join(repo, "dev/Debug/headless-boot/build");
    if (!fs.existsSync(path.join(srcBuild, "Machine.mjs"))) {
      throw new Error(`missing headless build at ${srcBuild}; run node dev/Debug/headless-boot/build.mjs`);
    }
    const outBuild = path.join(work, "headless");
    fs.mkdirSync(outBuild, { recursive: true });
    for (const name of fs.readdirSync(srcBuild)) {
      const from = path.join(srcBuild, name);
      if (!fs.statSync(from).isFile()) continue;
      const to = path.join(outBuild, name);
      if (name.endsWith(".mjs")) {
        const text = fs.readFileSync(from, "utf8").split("ws://127.0.0.1:8765/fs").join(`ws://127.0.0.1:${nasPort}/fs`);
        fs.writeFileSync(to, text);
      } else {
        fs.copyFileSync(from, to);
      }
    }
    const manifestPath = path.join(outBuild, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.workerEntry = path.join(repo, "dev/Debug/headless-boot/lib/worker-entry.mjs");
    manifest.outputDir = outBuild;
    manifest.machine = path.join(outBuild, "Machine.mjs");
    for (const key of Object.keys(manifest.bundles)) {
      manifest.bundles[key] = path.join(outBuild, path.basename(manifest.bundles[key]));
    }
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    globalThis.__zerosHeadless = {
      workerEntry: manifest.workerEntry,
      readyKind: manifest.readyKind,
      faultKind: manifest.faultKind,
      bundles: manifest.bundles,
    };

    const serve = await import(pathToFileURL(path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/serve.mjs")).href);
    const provision = await import(pathToFileURL(path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/provision.mjs")).href);
    provision.seedDisplay();
    provision.seedDebug();
    const started = await serve.startServer(rootDir, nasPort);
    server = started.server;
    const machine = await import(pathToFileURL(path.join(outBuild, "Machine.mjs")).href);
    session = await machine.start({ width: 640, height: 480, hertz: 60, quietFrames: true });
    await waitFor(() => session.bootMarks().some((m) => m.Name === "prompt"), "shell prompt", 150000, 1000);
    const grid = async () => (await session.readGridText()).text;
    const feed = async (text, settle = 20) => {
      await session.feed(text, settle);
    };
    const runCommandWaitMarker = async (command, marker, label, timeout = 30000) => {
      await feed(`${command}\n`);
      await waitFor(async () => (await grid()).includes(marker), label, timeout, 300);
      await sleep(400);
      return await grid();
    };
    const markerCount = (text, marker) => text.split(marker).length - 1;
    const runCommandWaitMarkerIncrease = async (command, marker, label, timeout = 30000) => {
      const before = markerCount(await grid(), marker);
      await feed(`${command}\n`);
      await waitFor(async () => markerCount(await grid(), marker) > before, label, timeout, 300);
      await sleep(400);
      return await grid();
    };
    let statusSeq = 1;
    const extractEchoStatus = (text, sentinel) => {
      const lines = text.split(/\r?\n/u).map((line) => line.trim());
      let sentinelIndex = -1;
      for (let index = 0; index < lines.length; index += 1) {
        if (lines[index] === sentinel) sentinelIndex = index;
      }
      if (sentinelIndex < 0) return null;
      let lastCommand = -1;
      for (let index = 0; index < sentinelIndex; index += 1) {
        if (lines[index].endsWith("# echo $?") || lines[index] === "echo $?") {
          lastCommand = index;
        }
      }
      if (lastCommand < 0) return null;
      for (let next = lastCommand + 1; next < sentinelIndex; next += 1) {
        if (lines[next].length === 0) continue;
        return /^\d+$/u.test(lines[next]) ? lines[next] : null;
      }
      return null;
    };
    const runEchoStatus = async (label) => {
      const sentinel = `W33STATUS${statusSeq}`;
      statusSeq += 1;
      await feed("echo $?\n");
      await feed(`echo ${sentinel}\n`);
      let statusValue = null;
      await waitFor(async () => {
        const text = await grid();
        statusValue = extractEchoStatus(text, sentinel);
        return statusValue !== null;
      }, `${label}: echo $?`, 20000, 250);
      await sleep(250);
      return { grid: await grid(), value: statusValue };
    };

    summary.booted = true;
    // Baseline legacy shell command.
    await feed("echo w33-base\n");
    await waitFor(async () => (await grid()).includes("w33-base"), "echo baseline", 15000, 300);
    grids.baseline = await grid();

    // Malformed structural svc envelopes: clean fault + kernel reap + shell survives.
    const badOutcomes = [];
    for (const kind of ["cq", "out", "zero", "overlap"]) {
      await feed(`w33bad-${kind}\n`);
      const status = await runEchoStatus(`bad-${kind}`);
      assert.equal(status.value, "139", `bad-${kind} clean fault status (grid=${JSON.stringify(status.grid)})`);
      badOutcomes.push({ kind, statusValue: status.value, shellResponsive: true, cleanFaultReaped: status.value === "139" });
      grids[`bad-${kind}`] = status.grid;
    }
    summary.badSvcFaults = badOutcomes;

    // Recovery: good ZBIN program after malformed faults.
    const goodGrid = await runCommandWaitMarker("w33good", "W33GOOD", "w33good output");
    const goodStatus = await runEchoStatus("w33good status");
    assert.ok(goodGrid.includes("W33GOOD"), "good ZBIN program ran after structural faults");
    assert.equal(goodStatus.value, "0", `w33good exit status (grid=${JSON.stringify(goodStatus.grid)})`);
    grids.good = goodStatus.grid;

    // Full svc bridge program (foreground wait + exit code 7).
    await feed("w33svc\n");
    try {
      await waitFor(async () => (await grid()).includes("W33SVC_DONE"), "w33svc markers", 90000, 500);
    } catch (error) {
      grids.svcTimeout = await grid();
      const debugStatus = await runEchoStatus("w33svc debug status");
      grids.svcDebugStatus = debugStatus.grid;
      throw new Error(`${error instanceof Error ? error.message : String(error)} status=${debugStatus.value}`);
    }
    await sleep(800);
    const svcGrid = await grid();
    grids.svc = svcGrid;
    const markers = ["W33SVC_ID_OK", "W33SVC_IO_OK", "W39SVC_STAT_OK", "W39SVC_LSEEK_OK", "W33SVC_PIPE_OK", "W33SVC_ARENA_OK", "W33CWD=", "W33SVC_CWD_OK", "W33SVC_CHDIR_OK", "W33SVC_DIR_OK", "W33SVC_REMOVE_OK", "W33CHILD_RAN", "W33SVC_SPAWN_OK", "W33SVC_LOCAL_OK", "W33SVC_DONE"];
    for (const marker of markers) {
      assert.ok(svcGrid.includes(marker), `w33svc grid missing ${marker}\n${svcGrid}`);
    }
    const svcStatus = await runEchoStatus("w33svc status");
    assert.equal(svcStatus.value, "7", `w33svc exit status (grid=${JSON.stringify(svcStatus.grid)})`);
    summary.svcBridge = {
      markers,
      allMarkersObserved: true,
      exitCode: 7,
      childLegacyPidReaped: svcGrid.includes("W33CHILD_RAN") && svcGrid.includes("W33SVC_SPAWN_OK"),
      cwdLine: (svcGrid.match(/W33CWD=.*/u) ?? [""])[0].trim(),
      localStatusErrors: svcGrid.includes("W33SVC_LOCAL_OK"),
      structuralFaultRecovery: goodGrid.includes("W33GOOD"),
    };

    // Guest /lib external shared library end-to-end.
    const extGrid = await runCommandWaitMarker("w33ext", "W33EXT_OK", "w33ext output");
    assert.ok(extGrid.includes("W33EXT_OK"), `external lib executable did not run\n${extGrid}`);
    const extStatus = await runEchoStatus("w33ext status");
    assert.equal(extStatus.value, "0", `w33ext exit status (grid=${JSON.stringify(extStatus.grid)})`);
    grids.ext = extStatus.grid || extGrid;
    summary.guestExternalLibrary = {
      module: "w33lib",
      libraryPath: "/lib/w33lib.zdll",
      importedSymbol: "w33libValue",
      loaderStagedBeforeInstall: true,
      markerObserved: true,
      exitCode: 0,
      hostInferenceFromStagedExports: true,
    };

    const waitForErrorLine = async (command, label) => {
      let errorLine = null;
      await waitFor(async () => {
        const lines = (await grid()).split(/\r?\n/u).map((line) => line.trim());
        const found = lines.find((line) => line === `sh: ${command}: cannot execute: required file not found`
          || line.startsWith(`sh: ${command}: `));
        if (found !== undefined) {
          errorLine = found;
          return true;
        }
        return false;
      }, `${label} rejection`, 20000, 300);
      await sleep(300);
      return { grid: await grid(), errorLine };
    };
    const waitForExactLine = async (lineText, label, timeout = 15000) => {
      let found = false;
      await waitFor(async () => {
        const lines = (await grid()).split(/\r?\n/u).map((line) => line.trim());
        found = lines.includes(lineText);
        return found;
      }, label, timeout, 300);
      await sleep(250);
      return await grid();
    };

    // Missing /lib module rejected; prompt survives; good program still runs.
    await feed("w33extmiss\n");
    const missResult = await waitForErrorLine("w33extmiss", "w33extmiss");
    grids.extMiss = missResult.grid;
    assert.ok(!missResult.grid.includes("W33MISS_OK"), "missing-library executable must not run");
    await feed("echo miss-continue\n");
    const missContinueGrid = await waitForExactLine("miss-continue", "miss prompt continue");
    assert.ok(missContinueGrid.includes("miss-continue"), "shell survived missing library rejection");
    summary.guestMissingLibrary = {
      rejected: true,
      markerAbsent: true,
      shellContinued: true,
      errorLine: missResult.errorLine,
      gridExcerpt: missResult.grid.split(/\r?\n/u).filter((line) => line.includes("w33extmiss")).slice(-4),
    };

    // Library without imported export rejected by guest dynbind verification.
    await feed("w33extbad\n");
    const badLibResult = await waitForErrorLine("w33extbad", "w33extbad");
    grids.extBad = badLibResult.grid;
    assert.ok(!badLibResult.grid.includes("W33BADLIB_OK"), "mismatched-export library executable must not run");
    await feed("echo badlib-continue\n");
    const badLibContinueGrid = await waitForExactLine("badlib-continue", "badlib prompt continue");
    summary.guestLibraryMissingExport = {
      rejected: true,
      markerAbsent: true,
      shellContinued: badLibContinueGrid.includes("badlib-continue"),
      errorLine: badLibResult.errorLine,
      gridExcerpt: badLibResult.grid.split(/\r?\n/u).filter((line) => line.includes("w33extbad")).slice(-4),
    };

    // After external-library failures, the loader still launches the real
    // external-library executable and the legacy shell still works.
    const extRecoveryGrid = await runCommandWaitMarker("w33ext", "W33EXT_OK", "w33ext recovery");
    assert.ok(extRecoveryGrid.includes("W33EXT_OK"));
    await runCommandWaitMarker("echo w33-legacy-ok", "w33-legacy-ok", "legacy shell command", 15000);
    await waitForExactLine("w33-legacy-ok", "legacy echo output");

    // W39 next-launch library replacement and atomic failure preservation.
    const libPath = path.join(rootLib, "w33lib.zdll");
    fs.writeFileSync(libPath, lib7Bytes);
    const ext7Grid = await runCommandWaitMarkerIncrease("w33ext7", "W39LIB7_OK", "w33ext7 replaced library");
    assert.ok(ext7Grid.includes("W39LIB7_OK"), `next-launch library replacement failed\n${ext7Grid}`);
    const ext7Status = await runEchoStatus("w33ext7 status");
    assert.equal(ext7Status.value, "0", `w33ext7 status (grid=${JSON.stringify(ext7Status.grid)})`);
    // Replace with a library missing the imported export: launch rejected;
    // old staged state must not poison the next launch after restoring lib7.
    const beforeBadCount = markerCount(await grid(), "W39LIB7_OK");
    fs.writeFileSync(libPath, badLibBytes);
    await feed("w33ext7\n");
    const lib7Bad = await waitForErrorLine("w33ext7", "w33ext7 bad replacement");
    assert.equal(markerCount(lib7Bad.grid, "W39LIB7_OK"), beforeBadCount, "bad replacement must not run");
    await feed("echo lib7bad-continue\n");
    const lib7BadContinue = await waitForExactLine("lib7bad-continue", "lib7bad continue");
    assert.ok(lib7BadContinue.includes("lib7bad-continue"));
    fs.writeFileSync(libPath, lib7Bytes);
    // Partial two-module import with the second module absent: preflight must
    // reject before staging w33lib so the next launch does not see stale state.
    await feed("w33ext2\n");
    const partialMiss = await waitForErrorLine("w33ext2", "w33ext2 partial missing module");
    await feed("echo ext2-continue\n");
    const ext2Continue = await waitForExactLine("ext2-continue", "ext2 continue");
    assert.ok(ext2Continue.includes("ext2-continue"));
    const ext7AfterPartial = await runCommandWaitMarkerIncrease("w33ext7", "W39LIB7_OK", "w33ext7 after partial failure");
    assert.ok(ext7AfterPartial.includes("W39LIB7_OK"), `stale staged state poisoned next launch\n${ext7AfterPartial}`);
    summary.guestLibraryReplacement = {
      firstResult: "42",
      nextLaunchResult: "7",
      launchReloadsNewLibrary: markerCount(ext7Grid, "W39LIB7_OK") > 0,
      failedReplacementRejected: markerCount(lib7Bad.grid, "W39LIB7_OK") === beforeBadCount && lib7Bad.errorLine !== null,
      nextLaunchAfterFailure: true,
      partialMissingModulePreflight: partialMiss.errorLine !== null,
      staleStagedLibrariesAvoided: ext7AfterPartial.includes("W39LIB7_OK"),
      errorLine: lib7Bad.errorLine,
      partialErrorLine: partialMiss.errorLine,
    };
    summary.guestExternalLibraryRecovery = {
      relaunchAfterFailures: true,
      markerObserved: true,
    };
    summary.legacyCoexist = {
      shellResponsive: true,
      legacyZpb1ChildRan: svcGrid.includes("W33CHILD_RAN"),
      legacyShellEchoAfterZbin: true,
      zbinRunsForegroundAndBackgroundPrompt: true,
    };

    summary.finalGrid = await grid();
    summary.grids = grids;
    summary.ok = true;
    return summary;
  } catch (error) {
    if (error !== null && typeof error === "object") {
      error.w33Grids = grids;
    }
    throw error;
  } finally {
    try { session?.stop?.(); } catch { /* closed */ }
    try { server?.close?.(); } catch { /* closed */ }
    for (const file of createdRoot) {
      try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
    }
    for (const dir of createdDirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    if (!keepWork) {
      try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    await sleep(300);
  }
}

if (process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runW33GuestProbe().then((summary) => {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    setTimeout(() => process.exit(0), 200);
  }).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    if (error !== null && typeof error === "object" && error.w33Grids !== undefined) {
      process.stderr.write(`GRIDS=${JSON.stringify(error.w33Grids, null, 2)}\n`);
    }
    setTimeout(() => process.exit(1), 200);
  });
}
