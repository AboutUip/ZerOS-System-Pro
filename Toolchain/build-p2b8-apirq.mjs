import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/* P2b-8 per-AP timer/IRQ image. Each core gets a ZNB1 with its own slot-top
   KCPU and per-CPU IRQ stack. The timer vector is registered by the host in
   TVBR entry 0x11; the image only arms the timer and counts ticks.
   M2c adds per-depth frame/nest/meta/EOI slots so an 8-level nested chain can
   be audited after the fact. */
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const compiler = path.join(repo, "Compiler", "ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const root = path.join(repo, "ZEROS-PRO", "Hardware", "Nas", "Root");
const temp = path.join(repo, "dev", "Temp", "p2b8-apirq");
const includes = [
  path.join(repo, "Compiler", "ObrCompiler", "lib"),
  path.join(repo, "ZEROS-PRO", "Hardware", "Memory"),
  path.join(repo, "ZEROS-PRO", "Hardware", "Motherboard"),
];
const slotBits = 268435456;
const bootStackTopOffset = 393216;
const irqStackTopOffset = 524288;
fs.mkdirSync(temp, { recursive: true });

function sourceFor(core) {
  const kcpu = (core + 1) * slotBits;
  return `import memory;
import obr.os;
import obr.atomic;

const long KcpuBaseBits = ${String(kcpu)}L;
const long StackTopBits = ${String(kcpu + bootStackTopOffset)}L;
const long IrqStackTopBits = ${String(kcpu + irqStackTopOffset)}L;
const long TimerAckBits = 2560L;
const long TimerCountBits = 2624L;
const long TvbrReadBits = 2688L;
const long StatusBits = 2752L;
const long WorkLimitBits = 2816L;
const long SharedBaseBits = 1114112L;
const long IpiVectorBits = 2880L;
const long IpiPayloadBits = 2944L;
const long IpiCountBits = 3008L;
const long IpiLastPayloadBits = 3072L;
const long IpiLastVectorBits = 3136L;
const long ZirqCountBits = 3264L;
const long ZirqFrameBits = 3328L;
const long ZirqNestBits = 3392L;
const long ZirqEoiStatusBits = 3456L;
const long ZirqOpsBits = 3520L;
/* M2c per-depth evidence arrays: 8 x 64-bit slots each. */
const long ZirqFrameDepthBits = 3712L;
const long ZirqNestDepthBits = 4224L;
const long ZirqMetaDepthBits = 4736L;
const long ZirqEoiDepthBits = 5248L;
const long AckMagicBits = 2048L;
const long AckValueBits = 2112L;
const long AckCpuBits = 2176L;
const long AckNonceBits = 2240L;
const long NonceBits = 960L;
const long TickTarget = 100L;

deRfun ack(long nonce): void {
  memory::store64(0x32435041L, KcpuBaseBits + AckMagicBits);
  memory::store64(1L, KcpuBaseBits + AckValueBits);
  memory::store64(${String(core)}L, KcpuBaseBits + AckCpuBits);
  memory::store64(nonce, KcpuBaseBits + AckNonceBits);
}

deRfun emitEvent(long base, long index, long op, long id, long cls, long owner): void {
  long at = base + index * 4L * 64L;
  memory::store64(op, at);
  memory::store64(id, at + 64L);
  memory::store64(cls, at + 128L);
  memory::store64(owner, at + 192L);
}

deRfun main(): int {
  long magic = memory::load64(KcpuBaseBits);
  long version = memory::load64(KcpuBaseBits + 64L);
  long cpu = memory::load64(KcpuBaseBits + 128L);
  long nonce = memory::load64(KcpuBaseBits + NonceBits);
  memory::store64(0L, KcpuBaseBits + StatusBits);
  memory::store64(0L, KcpuBaseBits + WorkLimitBits);
  if (magic != 0x5550434BL || version != 1L || cpu != ${String(core)}L) {
    memory::store64(2L, KcpuBaseBits + StatusBits);
    ack(nonce);
    obr::os::yield();
    return 0;
  }
  memory::store64(obr::os::tvbrRead(), KcpuBaseBits + TvbrReadBits);
  long arm = obr::os::trapArm(IrqStackTopBits);
  if (arm != 0L) {
    memory::store64(2L, KcpuBaseBits + StatusBits);
    ack(nonce);
    obr::os::yield();
    return 0;
  }
  long work = 0L;
${core === 3 ? `  long syscallPoked = 0L;
` : ""}  while (work < 20000000L) {
    work = work + 1L;
${core === 3 ? `    /* 定时器已经武装并且至少进入过一次。这里做一次系统调用，让回复写回寄存器之前撞上到期的定时器。不用 dwell 把窗口撑到 10 毫秒。 */
    if (syscallPoked == 0L && memory::load64(KcpuBaseBits + TimerCountBits) >= 1L) {
      syscallPoked = 1L;
      obr::os::svc(1L);
    }
` : ""}    if (memory::load64(KcpuBaseBits + TimerCountBits) >= TickTarget) {
      break;
    }
  }
  if (work >= 20000000L) {
    memory::store64(1L, KcpuBaseBits + WorkLimitBits);
    memory::store64(2L, KcpuBaseBits + StatusBits);
    ack(nonce);
    obr::os::yield();
    return 0;
  }
  obr::os::trapDisarm();
  long irqMaskStatus = obr::os::irqMask(31L);
  long irqUnmaskStatus = obr::os::irqUnmask(31L);
  long irqBadEoi = obr::os::irqEoi(31L);
  memory::store64(irqMaskStatus, KcpuBaseBits + ZirqOpsBits);
  memory::store64(irqUnmaskStatus, KcpuBaseBits + ZirqOpsBits + 64L);
  memory::store64(irqBadEoi, KcpuBaseBits + ZirqOpsBits + 128L);
  memory::store64(1L, KcpuBaseBits + StatusBits);
  ack(nonce);
  obr::os::yield();
  /* ack 后不退出：内核�?schedule 这颗核，IPI 在指令边界按 TVBR 0x12 注入�?*/
  while (1L == 1L) {
    long turn = memory::load64(SharedBaseBits + (317L + ${String(core)}L) * 64L);
    if (turn != 0L) {
    long seq = memory::load64(SharedBaseBits + (482L + ${String(core)}L) * 64L);
    long slot = SharedBaseBits + (354L + ${String(core)}L * 16L) * 64L;
    long owner = ${String(core)}L;
    long id0 = ${String(core)}L * 8L + (seq % 4L);
    long id1 = ${String(core)}L * 8L + ((seq + 1L) % 4L);
    long mode = seq % 3L;
    if (mode == 0L) {
      emitEvent(slot, 0L, 1L, id0, 19L, owner);
      emitEvent(slot, 1L, 1L, id1, 21L, owner);
      emitEvent(slot, 2L, 2L, id1, 21L, owner);
      emitEvent(slot, 3L, 2L, id0, 19L, owner);
    } else {
      if (mode == 1L) {
        emitEvent(slot, 0L, 1L, id0, 21L, owner);
        emitEvent(slot, 1L, 1L, id1, 19L, owner);
        emitEvent(slot, 2L, 2L, id1, 19L, owner);
        emitEvent(slot, 3L, 2L, id0, 21L, owner);
      } else {
        emitEvent(slot, 0L, 1L, id0, 22L, owner);
        emitEvent(slot, 1L, 2L, id0, 22L, owner);
        emitEvent(slot, 2L, 1L, id1, 19L, owner);
        emitEvent(slot, 3L, 2L, id1, 19L, owner);
      }
    }
    if (${String(core)}L == 1L && seq == 0L) {
      if (memory::load64(SharedBaseBits + 304L * 64L) == 1L) {
        memory::store64(2L, SharedBaseBits + 304L * 64L);
        memory::store64(1L, SharedBaseBits + 312L * 64L);
      } else {
        memory::store64(1L, SharedBaseBits + 313L * 64L);
      }
    }
    memory::fence();
    memory::store64(seq + 4L, SharedBaseBits + (482L + ${String(core)}L) * 64L);
    memory::store64(0L, SharedBaseBits + (317L + ${String(core)}L) * 64L);
    } else {
      long spin = 0L;
      while (spin < 256L) {
        memory::store64(spin, KcpuBaseBits + 3200L);
        spin = spin + 1L;
      }
    }
    obr::os::yield();
  }
  return 0;
}

export deRfun ipiTrapEntry(long frame): void {
  long count = memory::load64(KcpuBaseBits + IpiCountBits) + 1L;
  memory::store64(count, KcpuBaseBits + IpiCountBits);
  memory::store64(memory::load64(KcpuBaseBits + IpiPayloadBits), KcpuBaseBits + IpiLastPayloadBits);
  memory::store64(memory::load64(KcpuBaseBits + IpiVectorBits), KcpuBaseBits + IpiLastVectorBits);
  obr::os::trapReturn(0L);
}

export deRfun timerTrapEntry(long frame): void {
  long count = memory::load64(KcpuBaseBits + TimerCountBits) + 1L;
  memory::store64(count, KcpuBaseBits + TimerCountBits);
  memory::store64(count, KcpuBaseBits + TimerAckBits);
  obr::os::trapReturn(0L);
}

/* M2a external vector 0x20 handler. It records the real handler execution and
   returns through the existing trap-return path. Level lines intentionally do
   not EOI here; the host test/driver EOI path does that after lowering source. */
export deRfun zirqTrapEntry(long frame, long meta): void {
  long depth = obr::os::irqNesting();
  long slot = depth - 1L;
  if (slot < 0L) {
    slot = 0L;
  }
  if (slot > 7L) {
    slot = 7L;
  }
  long count = memory::load64(KcpuBaseBits + ZirqCountBits) + 1L;
  memory::store64(count, KcpuBaseBits + ZirqCountBits);
  memory::store64(frame, KcpuBaseBits + ZirqFrameBits);
  memory::store64(depth, KcpuBaseBits + ZirqNestBits);
  memory::store64(frame, KcpuBaseBits + ZirqFrameDepthBits + slot * 64L);
  memory::store64(depth, KcpuBaseBits + ZirqNestDepthBits + slot * 64L);
  memory::store64(meta, KcpuBaseBits + ZirqMetaDepthBits + slot * 64L);
  long eoi = 0L;
  if ((long)(meta & 1L) != 0L) {
    eoi = obr::os::irqEoi((meta >> 2L) & 0x3FL);
  }
  memory::store64(eoi, KcpuBaseBits + ZirqEoiStatusBits);
  memory::store64(eoi, KcpuBaseBits + ZirqEoiDepthBits + slot * 64L);
  /* Nested-test handler: dwell long enough for the host to raise the next line. */
  if ((long)(meta & 2L) != 0L) {
    obr::os::dwell(1000L);
  }
  obr::os::trapReturn(0L);
}
`;
}

for (let core = 1; core <= 7; core += 1) {
  const sourcePath = path.join(temp, `apirq.p2b8.${String(core)}.obr`);
  const stem = path.join(temp, `apirq.p2b8.${String(core)}`);
  fs.writeFileSync(sourcePath, sourceFor(core), "utf8");
  const result = spawnSync(compiler, [
    sourcePath,
    "-slot", String(core),
    ...includes.flatMap((dir) => ["-I", dir]),
    "-o", stem,
  ], { encoding: "utf8" });
  if (result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout || `apirq.p2b8.${String(core)} compile failed\n`);
    process.exit(result.status ?? 1);
  }
  const image = fs.readFileSync(stem);
  if (image.length < 12 || image.subarray(0, 4).toString("latin1") !== "ZNB1") {
    throw new Error(`apirq.p2b8.${String(core)} is not ZNB1`);
  }
  const output = path.join(root, "boot", `apirq.p2b8.${String(core)}`);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, image);
  const digest = crypto.createHash("sha256").update(image).digest("hex");
  process.stdout.write(`p2b8-apirq core=${String(core)} bytes=${String(image.length)} kcpu=${String((core + 1) * slotBits)} sha256=${digest}\n`);
}

