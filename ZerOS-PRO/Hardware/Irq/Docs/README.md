# ZIRQ1 Host Model（M1/M1.5/M2a/M2b/M2c/M2d + M2e blocked experiment）

Status: **M1 host model + M1.5 structural split + M2a host/TVBR slice + M2b
guest IRQ operations/nesting slice + M2c U-mode/depth-8/core3 native re-seat
slice + M2d normal-boot ZAP external-vector slice (7/1 and 4/1 pass; 1/1 edge
pass, level flaky) + M2e wait/wake experiment (blocked, ABI removed). IRQ gate
NOT PASSED.**
The M1.5 work is a pure structural split; behavior and the public facade are unchanged.
M2a/M2b/M2c/M2d add real handler execution on eight-core only; they are not the full
IRQ gate.

The files in `Model/` are the pure host-side ZIRQ1 32-line controller model.
They remain independent of the browser, NAS, `SharedArrayBuffer`, and CPU
runtime; M1/M1.5 prove controller semantics only. The M2a bridge lives in
`Hardware/Cpu/Bootstrap/CpuIrq.ts` and consumes this model to drive the
debug-gated CPU/TVBR slice on eight-core. It is still host-side and test-gated, not a
kernel/device ABI.

## Structure

| File | Responsibility |
|---|---|
| `Model/Zirq1.ts` | Stable public facade; only re-exports |
| `Model/Zirq1Types.ts` | Constants, register offsets, public result/config/snapshot types |
| `Model/Zirq1Line.ts` | `LineState`, line-number/mask/priority validation, per-line snapshot |
| `Model/Zirq1Arbitration.ts` | PENDING bitmap, priority/affinity/CPU-mask arbitration |
| `Model/Zirq1Registers.ts` | `snapshot()` / `readRegisters()` read-only views |
| `Model/Zirq1Controller.ts` | Controller state machine, public API, counters, ack/EOI |

Dependency direction is one-way: `Types` → `Line` → `Arbitration`/`Registers` →
`Controller` → facade. There are no circular imports.

## Contract sources

- `Hardware-Contract.md` §2
- `ADR-013-Device-Bus-BAR.md` §2.3
- `ADR-002-ZCP2-ISA.md` D4
- `Documents/Protocol/PhysicalHardware/Bus/ZIRQ1.md`

## Design decisions

1. **32 lines, fixed vectors.** Line `n` always maps to external vector
   `0x20 + n` (`0x20..0x3F`). Lines are registered explicitly; `reset()` leaves
   all 32 lines unregistered and zeroed.
2. **Priority is 4-bit with 0 highest.** Hardware-Contract §2.1 and ADR-013
   define `PRIO[n]` as 4-bit with `0` highest. Arbitration picks the lowest
   numeric priority; equal priority breaks to the lower line number. The task
   brief's "higher numeric priority wins" is not the contract and is not
   implemented. M1 uses static priority with no aging (no starvation guarantee);
   this is intentional and deterministic.
3. **TRIGGER is host wiring, not an MMIO register.** The ZIRQ1 register table
   has no `TRIGGER` register. `registerLine`/`setTrigger` configure the model;
   `snapshot()` reports the mode. v1 lines default to `level`.
4. **MSI is out of M1 scope.** `CAPS` reports `level | priority | affinity`
   (`0xD`); `CAPS.bit1` (MSI) is `0` because this model does not fold MSI
   doorbells yet. M2/P4 must add MSI explicitly with the same line/active/EOI
   path.
5. **CPU owns CPU-private state.** The model owns line registration, trigger,
   priority, affinity, pending, active, mask, and diagnostics. The caller owns
   the CPU IMR, active bits, and nesting (`IRQ_NEST`). `pickPending` takes the
   online-CPU mask and the CPU allowed-line mask explicitly; it never stores
   CPU-private state.
6. **One EOI path.** `eoiLine()` is the only authoritative clear. There is no
   second register-write path.
7. **Level/edge semantics.**
   - level `raise`: assert and latch pending unless the line is already active.
     `lower` never clears `active` and never clears a pending latch.
   - level `eoi`: clears `active`; if the line is still asserted, it re-pends.
     If the source was deasserted first, it does not re-pend.
   - edge `raise`: one pending event. A second raise while pending is a lost
     edge event and increments `MISSED`/the per-line lost count.
   - edge `lower`: no pending change. Edge `eoi` never re-pends from the raw
     level.
8. **Diagnostics are real counters.**
   - `SPURIOUS`/`MISSED` are 32-bit W1C-style counters, saturated at
     `0xFFFF_FFFF` instead of wrapping. Use `clearSpurious()`/`clearMissed()`.
     The host-only `doubleEoi`, `doubleAck`, and storm diagnostics are separate
     and are not cleared by those W1C helpers.
   - A successful EOI followed by another EOI on the same line without a new
     assert/ack is `DOUBLE_EOI`; it also increments `SPURIOUS`.
   - EOI on a registered but non-active line is `SPURIOUS_EOI`; EOI on an
     unregistered line is `NOT_REGISTERED`.
   - A double ack (`ALREADY_ACTIVE`) increments the separate `doubleAck`
     diagnostic.
   - Storm is a host diagnostic, not a ZIRQ1 MMIO register. The default
     threshold is 32 consecutive raises before ack/eoi; `0` disables it. A
     streak raises `stormEvents` once, then stays flagged until ack/eoi.
9. **Errors are result values, not exceptions.** Invalid line numbers and all
   line operations return explicit `{ ok, code, ... }` results. Invalid
   constructor options are programmer configuration and throw `RangeError`.

## API

```ts
import {
  createZirq1Controller,
  ZIRQ1_VECTOR_BASE,
  ZIRQ1_ALL_CPUS,
} from "./Model/Zirq1.ts";

const irq = createZirq1Controller({ stormThreshold: 32 });
irq.registerLine(3, {
  trigger: "level",
  priority: 0,            // 0 highest
  affinity: 1n << 3n,     // CPU 3 only
  enabled: true,
});
```

Core methods:

| Method | Meaning |
|---|---|
| `registerLine(line, config?)` | Register a line with trigger/priority/affinity/enabled. |
| `raiseLine(line)` / `lowerLine(line)` | Device-side assert/deassert or edge event. |
| `pickPending(cpu, onlineCpuMask?, cpuAllowedMask?)` | Deterministic arbitration. `cpuAllowedMask` bit `n = 1` means the CPU IMR currently allows line `n`. |
| `ackLine(line)` / `claimLine(line)` | Move `pending -> active` exactly once. |
| `eoiLine(line)` | Clear `active`; level-held re-pends. |
| `maskLine(line)` / `unmaskLine(line)` | ZIRQ1 MASK (`1 = masked`). Masked pending lines are not delivered. |
| `setPriority` / `setAffinity` / `setTrigger` | Update line configuration. |
| `snapshot()` / `readState()` / `readRegisters()` | Read-only state for tests and future MMIO. |
| `clearSpurious()` / `clearMissed()` | W1C-style counter clear. |
| `reset()` | Clear all line state and diagnostics; lines become unregistered. |

`pickPending` failure results are observable: `CPU_OFFLINE` carries the pending
bitmap/count; `NO_ELIGIBLE_LINE` carries `maskedPending`, `affinityBlocked`,
`cpuMaskBlocked`, and `activePending` counts. An empty affinity (`0n`) is valid
to configure but can never deliver.

`readRegisters()` exposes the Hardware-Contract §2.1 read view (`MAGIC`, `ABI`,
`LINE_COUNT`, `CAPS`, `RAW_STATUS`, `PENDING`, `ACTIVE`, `MASK`, `SPURIOUS`,
`MISSED`, `PRIO[32]`, `AFFINITY[32]`) plus reserved MSI fields as zero. `EOI` is
write-only and is intentionally absent from the read view. `TRIGGER` is in
`snapshot()`/`lineState()`, not in the register view.

## M2 handoff surface

The CPU/TVBR work should call exactly these methods:

- `pickPending(cpu, onlineCpuMask, cpuAllowedMask)` to get `{ line, vector }`.
- `ackLine(line)` (or `claimLine`) to move the line to active.
- CPU-side top half then sets its own active bit/mask/nest and wakes the handler.
- Level IRQ: no EOI in top half. Driver clears the device source, writes
  `irq_ack`, then calls `eoiLine(line)` and unmasks.
- Edge IRQ: top half does `ackLine` then `eoiLine`, then unmasks.
- Internal timer/IPI/spurious vectors must not call `eoiLine`.
- `maskLine`/`unmaskLine` remain kernel-side ZIRQ1 mask operations; user drivers
  never write controller registers.
- CPU offline/affinity changes are expressed by passing the current online mask
  and line affinity; the model never invents an online CPU.

## M2a host/TVBR integration

M2a adds a real, debug-gated host vertical slice; it is not full IRQ gate.

- `Hardware/Cpu/Bootstrap/CpuIrq.ts` owns the singleton ZIRQ1 controller plus
  per-CPU `IRQ_ACTIVE`/`IRQ_NEST`/`IRQ_MASK`, and exposes `peekCpuIrq` /
  `pickCpuIrq` / `completeCpuIrq` / `eoiCpuIrq`.
- `NativeCore` checks external pending at instruction boundaries, validates the
  TVBR entry for the actual vector `0x20..0x3F` (PC == exported `zirqTrapEntry`,
  K-only flag, stack mode 1, reserved bits zero), validates the KCPU IRQ stack
  top, saves the interrupted GPR/PC/SP/flags, writes a 256 B frame at
  `stackTop - 2048`, and enters the handler.
- `trapReturn` restores the interrupted context. Edge external IRQs auto-EOI and
  unmask in the trap-return epilogue; level IRQs stay active and masked with no
  top-half EOI until the driver/test calls `eoiLine`.
- AP images export `zirqTrapEntry`; the host publishes it into TVBR entries
  `0x20..0x3F`. The tested eight-core kernel image is unchanged (`the trial kernel`,
  `0E821DBC…`, 2,087,670 B); only the eight-core AP images and host runtime changed.
- The host test entry is `ZerOSDebug.irqTest(...)`, backed by the host-only
  `IrqTest`/`IrqTestResult` mailbox messages. It is not a guest opcode and does
  not enter the kernel ABI. It supports `register`, `raise`, `lower`,
  `cpuMask`/`cpuUnmask`, `eoi`, `schedule`, `burst`, `snapshot`, `setTvbr`/
  `restoreTvbr`, `reset`, and diagnostics.
- Host `completed` (trap-return) counts are authoritative. The AP handler
  counter is auxiliary: native write-back can lag behind the host count, so
  pass/fail uses `completed`/`eoi` and the published frame/nest/eoi-status words,
  not the cumulative handler count.

Known M2a boundaries: core 3 is the BSP/interpreter shell and has no native TVBR
external handler in this slice; nested external IRQs are not delivered (single
pending trap slot, `maxNest` observed 1); host-only paths are test bridges, not
final user-driver/MMIO paths.

## M2b guest IRQ operations and nesting

M2b closes the guest-visible EOI gap and the single-frame gap:

- `irq.mask`, `irq.unmask`, `irq.eoi`, `irq.nesting` are K-only NativeEscapes
  (`0F 3F 0x30..0x33`) registered in `NativeEscape`, the compiler intrinsic
  table/`NativeImage`, `obr.os.mr`, and the NativeCore escape consumer. U/compat
  execution faults. There is still only one EOI path: `irq.eoi` and the host test
  API both call the ZIRQ1 model `eoiLine`.
- The AP `zirqTrapEntry` receives `meta = (line << 2) | edge | nestedTest`, calls
  `irqNesting`, calls guest `irq.eoi` for edge lines, and returns without EOI for
  level lines. `meta` is passed in the native second-argument register (`rsi`),
  not the ZIRQ1 line directly.
- `NativeCore` keeps up to 8 external trap frames per core. Each nested IRQ uses
  the next 256 B frame down the KCPU IRQ stack (`top - 2048*(depth+1)`); trap
  return restores the interrupted handler context LIFO. Timer/IPI frames still
  use the single timer slot and are refused while an external frame is active.
- M2b acceptance (8/8): 10,000 incremental edge IRQs on core 1, nested level/edge
  with `maxNest=2`, outer frame `0x2007F800` / inner `0x2007F000`, storm/lost
  counters, guest IRQ-op statuses, and one validated external IRQ on AP cores
  1/2/4/5/6/7.
- Remaining: M2b observed 6/7 AP user cores; core 3 was still BSP/interpreter in
  the normal boot path. M2c below adds a native-AP re-seat for the core3 path.
  No ZIRQ1 MMIO/MSI path; full Gate stress/lockdep/matrices are not done.
  `IRQ gate` remains NOT PASSED.

## M2c U-mode, depth-8 nesting, and core3 native re-seat

M2c closes the three narrow gaps left by M2b without claiming the full Gate:

- **U/compat #PRIV is execution-tested.** A real compat-mode native frame is
  placed in the 16 MiB tail at `0xF8008000`; each of `irq.mask`, `irq.unmask`,
  `irq.eoi`, `irq.nesting` is executed alone. All four fault at `0xF80080A0`
  before changing the `rdx` sentinel, CPU-local IRQ state, or the ZIRQ1
  controller snapshot. This is the `state.compat` branch in the real NativeCore
  executor, not a host-side flag check.
- **Eight external frames are stress-tested.** The AP handler records the frame,
  depth, and `meta` for every depth in KCPU arrays. The chain uses one level line
  and seven edge lines with a 1 s nested-test dwell; frames descend by 256 B
  (`0x2007F800` through `0x2007C000`), `IRQ_NEST` is 1..8, and a ninth line
  raised at depth 8 stays pending until one frame returns. It is then delivered
  without losing the outer level line; after all top halves return, only the
  outer level line remains active/masked. Timer/IPI frames are still refused
  while an external frame is active; nested timer/IPI is not implemented.
- **Core3 native re-seat is a test topology, not the normal shell.** The eight-core
  boot still replaces core3 with `/os/sh` after the AP ack. A host-only
  debug op unloads that ZAP shell, installs the real `the trial handler` ZNB1 through
  the normal native install path, and boots it with `nativeApBootDirect`
  (status 1, 100 timer ticks, TVBR `0x8018000`). All seven user cores then receive
  one validated external IRQ with guest EOI; core3's frame is `0x4007F800`,
  nest 1. The normal shell remains a non-native path.
- **Still missing:** no ZIRQ1 MMIO/MSI. `ZIRQ1.md` defines kernel-only MMIO, but
  eight-core has no MMIO aperture/address map, `Zirq1Types` is a read-only host view,
  and CPU load/store has no device decode. No 10k IRQ sleeper/wake test either:
  `Zirq1` has no wait queue and scheduler sleep/wake is timer/IPI-driven. Both
  would need new registered integration points, not a synthetic counter.
- M2c acceptance: **8/8**; M2a 12/12 and M2b 8/8 after the rebuilt AP images.
  `IRQ gate` remains **NOT PASSED**.

## M2d normal-boot ZAP external-vector path

M2d keeps core3's normal ZAP shell and gives it a real external-vector trap path:

- `zapTrapLoad` now accepts vectors `0x20..0x3F`. Boot reads one
  `the trial trap body` straight-line body and registers it for all external
  vectors. `runSequence` validates the pending ZIRQ1 vector, writes a 256 B frame
  at vIRQ page+2048 bits (line, vector, meta, nest), sets `r6` to the page and
  `r7` to the frame, and runs the handler. This also works while the shell is
  parked in a syscall; the reply stays pending and the core re-parks after the
  trap.
- The handler records count, line, vector, meta, nest, and frame pointer in the
  vIRQ page. For an edge line the bridge performs the sole ZIRQ1 EOI after the
  handler returns; a level line stays active/masked until the driver lowers and
  EOIs it. No second EOI path is used.
- Normal-boot matrix: 7/1 cores 1..7 and 4/1 cores 1..4 each received one edge
  IRQ with `delivered=completed=eoi=1`; core3's ZAP frame is `0x400F8800`. The
  level top-half test leaves the line active until driver EOI, then clears it.
  The early 4/1 instability was traced to the host-only `burst` auto-guestCount
  read racing `publishDirty`; after removing that implicit read, 4/1 passed
  twice consecutively. 1/1 core1 edge also passes (`0x200F8800` frame), but its
  level top-half test is flaky when the core1 ZAP shell does not return to a
  schedulable state; one clean 1/1 pass exists, so it is recorded as flaky, not
  stable. The 4/1 IRQ variant is `the four-core trial kernel` (`F6B1D805…` / 2,084,364 B);
  it boots `the trial handlers` and `/os/sh`. The separate
  `the four-core trial shell kernel` remains the pre-M2d 4/1 smpbench/task kernel and keeps its
  verified performance artifact `17309EA5…` / 2,085,486 B. The old 4/1 smpbench
  result is still valid function and performance evidence, but it is not M2d IRQ evidence.
- **10k sleeper/wake remains blocked.** ZIRQ1 has no wait queue or wake API;
  `CpuIrq` has no blocked-task wake; the kernel `schedSleep`/`waitq*` tables are
  not connected to external trap completion. The parked shell's syscall wait is
  not a scheduler sleeper, so it is not counted as wake evidence.
- Nested timer/IPI while an external frame is active remains a deliberate
  refusal: native IPI stays pending, a due timer is counted in `timerLost`;
  ZAP timer/IPI waits until `trapActive` clears. No silent drop.
- No ZIRQ1 MMIO/MSI; full Gate stress/lockdep/1M sleep-wake still absent.
  `IRQ gate` remains **NOT PASSED**.

## M2e IRQ wait/wake experiment (blocked)

M2e tried a CPU-runtime `(cpu,line,token)` waiter plus a guest K-only
`irq.wait`. It did not produce valid 10k wake evidence:

- In the same-core configuration the waiter registered and the external line
  was delivered, but the native trap-return never popped the external frame
  that had been pushed (`pushed=1`, `popped=0`); the guest resumed with `-115`.
- In the waiter-core/handler-core configuration the completion race could set
  `woken=1` before the test observed the registration (`WAIT_NOT_ARMED`).
- The waiter was never connected to the kernel `schedSleep`/`waitq*` tables,
  and no 10000/10000 guest wait sequence was observed. No wake count was
  synthesized.
- The unverified `irq.wait` ABI, the apwait images, the irqwait kernel target,
  and the host `waitBurst` test entry were removed.

ZIRQ1 still has no wait queue. The 10k IRQ wake and 1M sleep/wake requirements
remain open, and `IRQ gate` remains **NOT PASSED**.

## Tests

From the repo root:

```powershell
node ZerOS-PRO/Hardware/Irq/Test/Zirq1Check.mjs
node --test ZerOS-PRO/Hardware/Irq/Test/Zirq1.test.mjs
```

`Zirq1Check.mjs` executes the same 10 cases and writes:

- `$ZIRQ1_EVIDENCE_DIR/m1.json` — case results, notes, and a deterministic model
  snapshot/register view.
- `$ZIRQ1_EVIDENCE_DIR/m1.log` — short transcript.

`ZIRQ1_EVIDENCE_DIR` defaults to `<os.tmpdir()>/zeros-zirq1` when unset, so tracked
code and docs do not point at any local temporary directory. `ZIRQ1_EVIDENCE_NAME`
defaults to `m1`; `ZIRQ1_EVIDENCE_SLICE` and `ZIRQ1_EVIDENCE_STATUS` label the
evidence without changing the test cases.

Current model result: **10/10 passed**. M1.5 is a pure structural split; the same
10/10 cases and the pre/post model snapshot/register view are unchanged. M2a adds
a separate debug-gated host/TVBR slice: **12/12** integration cases, including
100 edge deliveries on one AP core, level top-half without EOI, driver EOI/unmask,
masked/wrong-TVBR/empty-affinity/double-EOI/spurious negatives, and one delivery
on AP cores 1/2/4/5/6/7. M2b adds guest `irq.*` escapes, guest edge EOI, 10k
incremental edge IRQs, nested level/edge (`maxNest=2`), 256 B descending IRQ
frames, storm/lost counters, and the same 6 AP-core fanout; **8/8**. M2c adds a
real compat-mode #PRIV execution test, an 8-deep nested chain with a ninth
pending line, and a host-only core3 native-AP re-seat with 7/7 fanout; **8/8**.
M2d adds a normal-boot ZAP external-vector path and a 7/1, 4/1, 1/1 matrix with
one real external IRQ + EOI per user core; **3/3 topologies**. The 10k
sleeper/wake test is blocked on scheduler wait/wake integration. This is still
not the IRQ gate gate (`IRQ gate NOT PASSED`).

## M2 MMIO/MSI implementation (2026-11-24)

The kernel-only ZIRQ1 MMIO aperture is now implemented in `CpuIrq.ts` and reached through the CPU's real load/store decode.

- Register page: bit address `0xFFFF0000` (byte `0x1FFFE000`), 4 KiB.
- MSI doorbell page: bit address `0xFFFF8000` (byte `0x1FFFF000`), 4 KiB.
- Access width: 32-bit little-endian, 4-byte aligned. Invalid width/alignment is a bus fault; user-mode access is rejected with `PRIVILEGED`.
- Registers: `MAGIC` 0x000, `ABI` 0x004, `LINE_COUNT` 0x008, `CAPS` 0x00C, `RAW_STATUS` 0x010, `PENDING` 0x014, `ACTIVE` 0x018, `MASK` 0x01C, `EOI` 0x020, `SPURIOUS` 0x024, `MISSED` 0x028, `RAISE` 0x030, `LOWER` 0x034, `UNMASK` 0x038, `PRIO[n]` 0x100+4n, `MSI_ADDR_LO/HI` 0x280/0x284, `MSI_DATA[n]` 0x288+4n, `MSI_DOORBELL` 0x2C0, `MSI_COUNT` 0x2C4.
- `EOI` write value is `line | (cpu << 8)`; it is the only EOI path and still calls `eoiCpuIrq`.
- MSI: program `MSI_DATA[line]` with the vector (0x20+line) and write the same value to doorbell offset `4*line`; the write raises the configured line through the controller. A doorbell line that is not configured or whose data does not match is a soft error (counted, no bus fault).
- Test evidence: 10,000 bulk IRQs (5,000 MMIO + 5,000 MSI), 10,003 wakes, errors 0, maxSpins 227, wall 26,558 ms, AP1 delivered=completed=eoi=10,004, nest=0. User-mode store fault verified. Image 1,985,777 B / 64816B9B...; evidence `dev/Debug/zirq1/irqwait-mmio-10k.json`.
- 200k wait/wake regression PASS: 782 rounds / 200,192 wakes / errors 0 / wall 134,416 ms. IRQ gate and lock gate remain NOT PASSED.

Correction (2026-11-24): the test-only register doorbell is at 0x380 and MSI_COUNT at 0x384. 0x2C0..0x307 remains MSI_DATA[14..31]; the tested MSI path uses the 4 KiB doorbell page, not this register.

1M wait/wake regression after the MMIO changes: PASS, 3,907 rounds / 1,000,192 wakes / errors 0 / max tries 3 / wall 671,281 ms / latency 4/10/169 ms. Evidence `irqwait-1m-mmio-regression-r2.json`. IRQ gate and lock gate remain NOT PASSED.

## IRQ gate Gate PASS (2026-11-24)

**IRQ gate is PASS** for the minimal normal-boot IRQ gate scope: product bootloader and `the trial handlers` handlers, 7/1 / 4/1 / 1/1 AP startup, real kernel MMIO/MSI raises and EOI. Product shell/userspace is not linked.

- Product `the trial kernel` is 2,090,750 B (6,402 B headroom); the 9,479 B gate payload would project to 2,100,229 B, over 2 MiB by 3,077 B. Per the allowed fallback, minimal 1,995,256 B gate images were used; no limit increase and no DCE claim.
- 7/1: 7/7 matrix (4 MMIO + 3 MSI), 10,000 bulk (5,000 MMIO + 5,000 MSI), 10,011 wakes, errors 0, maxSpins 182, wall 26,347 ms; line30/31 5000/5000/5000; core1 10,005 delivered=completed=eoi; host wait 10,011.
- 4/1: 4/4 matrix, 8 wakes, errors 0, wall 259 ms. 1/1: 1/1 matrix, 5 wakes, errors 0, wall 258 ms.
- Level-held, edge no-repend, masked storm (missed 63, stormEvents 1), double EOI (1), spurious EOI (controller 2, kernel delta 1), and user-mode PRIVILEGED all pass.
- 1M regression: 3,907 rounds / 1,000,192 wakes / errors 0 / wall 671,281 ms. 200k regression: 782 rounds / 200,192 wakes / errors 0 / wall 134,416 ms.
- Evidence: `irq-gate-7.json`, `irq-gate-4.json`, `irq-gate-1.json`, `irq-gate-summary.json`, `irqwait-mmio-10k.json`.
- **lock gate remains NOT PASSED** (10-minute shared-page model is not full product lock.obr/waitq). function and performance not claimed.
