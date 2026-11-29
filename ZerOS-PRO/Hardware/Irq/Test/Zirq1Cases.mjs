/**
 * Deterministic ZIRQ1 M1 cases. Kept as plain ESM so both the standalone evidence
 * runner and `node --test` execute exactly the same assertions.
 */

import assert from "node:assert/strict";

import {
  createZirq1Controller,
  ZIRQ1_ALL_CPUS,
  ZIRQ1_CAPS,
  ZIRQ1_LINE_COUNT,
  ZIRQ1_MAGIC_U32,
  ZIRQ1_VECTOR_BASE,
} from "../Model/Zirq1.ts";

const bit = (line) => (1 << line) >>> 0;
const has = (mask, line) => ((mask >>> line) & 1) === 1;

function expectOk(result, label) {
  assert.equal(result.ok, true, `${label}: expected OK, got ${result.code}`);
}

function expectError(result, code, label) {
  assert.equal(result.ok, false, `${label}: expected ${code}, got OK`);
  assert.equal(result.code, code, `${label}: wrong error code`);
}

export const cases = [
  {
    name: "01-reset-and-invalid-line",
    run() {
      const irq = createZirq1Controller();
      const initial = irq.snapshot();
      assert.equal(initial.lineCount, ZIRQ1_LINE_COUNT);
      assert.equal(initial.lines.length, ZIRQ1_LINE_COUNT);
      assert.equal(initial.lines.every((line) => line.registered === false), true);
      assert.equal(initial.pending, 0);
      assert.equal(initial.active, 0);
      assert.equal(initial.mask, 0);
      assert.equal(irq.readRegisters().magic, ZIRQ1_MAGIC_U32);

      const auto = createZirq1Controller({ autoRegisterLines: true });
      assert.equal(auto.snapshot().lines.every((line) => line.registered === true), true);
      auto.reset();
      assert.equal(auto.snapshot().lines.every((line) => line.registered === false), true);

      for (const bad of [-1, ZIRQ1_LINE_COUNT, 1.5, Number.NaN]) {
        expectError(irq.raiseLine(bad), "INVALID_LINE", `raise ${String(bad)}`);
        expectError(irq.lowerLine(bad), "INVALID_LINE", `lower ${String(bad)}`);
        expectError(irq.ackLine(bad), "INVALID_LINE", `ack ${String(bad)}`);
        expectError(irq.eoiLine(bad), "INVALID_LINE", `eoi ${String(bad)}`);
      }
      expectError(irq.registerLine(ZIRQ1_LINE_COUNT), "INVALID_LINE", "register 32");
      expectError(irq.registerLine(2, { priority: 16 }), "INVALID_PRIORITY", "register priority 16");
      expectError(irq.registerLine(2, { affinity: -1 }), "INVALID_AFFINITY", "register affinity -1");

      expectOk(irq.registerLine(2, { priority: 5, affinity: 1n, enabled: false }), "register 2");
      expectOk(irq.raiseLine(2), "raise 2");
      expectOk(irq.ackLine(2), "ack 2");
      expectOk(irq.maskLine(2), "mask 2");

      irq.reset();
      const reset = irq.snapshot();
      assert.equal(reset.pending, 0);
      assert.equal(reset.active, 0);
      assert.equal(reset.mask, 0);
      assert.equal(reset.rawStatus, 0);
      assert.equal(reset.spurious, 0);
      assert.equal(reset.missed, 0);
      assert.equal(reset.lines.every((line) => line.registered === false), true);
      assert.equal(reset.lines[2].registered, false);
      assert.equal(reset.lines[2].affinity, 0n);
      assert.equal(irq.readRegisters().priority.every((value) => value === 0), true);
    },
  },
  {
    name: "02-level-mask-unmask",
    run() {
      const irq = createZirq1Controller();
      expectOk(irq.registerLine(3, { trigger: "level" }), "register 3");
      expectOk(irq.raiseLine(3), "raise 3");

      let state = irq.snapshot();
      assert.equal(has(state.rawStatus, 3), true);
      assert.equal(has(state.pending, 3), true);

      const picked = irq.pickPending(0);
      expectOk(picked, "pick before mask");
      assert.equal(picked.line, 3);
      assert.equal(picked.vector, ZIRQ1_VECTOR_BASE + 3);

      expectOk(irq.maskLine(3), "mask 3");
      state = irq.snapshot();
      assert.equal(has(state.mask, 3), true);
      assert.equal(has(state.pending, 3), true);
      const blocked = irq.pickPending(0);
      expectError(blocked, "NO_ELIGIBLE_LINE", "pick while masked");
      assert.equal(blocked.maskedPending, 1);
      assert.equal(blocked.pending, bit(3));
      assert.equal(blocked.pendingCount, 1);

      expectOk(irq.unmaskLine(3), "unmask 3");
      state = irq.snapshot();
      assert.equal(has(state.mask, 3), false);
      const delivered = irq.pickPending(0);
      expectOk(delivered, "pick after unmask");
      assert.equal(delivered.line, 3);
    },
  },
  {
    name: "03-ack-active-double",
    run() {
      const irq = createZirq1Controller();
      expectOk(irq.registerLine(4, { trigger: "edge" }), "register 4");
      expectOk(irq.raiseLine(4), "raise 4");

      const claimed = irq.ackLine(4);
      expectOk(claimed, "ack 4");
      assert.equal(claimed.vector, ZIRQ1_VECTOR_BASE + 4);
      let state = irq.snapshot();
      assert.equal(has(state.pending, 4), false);
      assert.equal(has(state.active, 4), true);
      assert.equal(state.lines[4].ackCount, 1);

      expectError(irq.claimLine(4), "ALREADY_ACTIVE", "double claim");
      assert.equal(irq.snapshot().doubleAck, 1);

      expectOk(irq.eoiLine(4), "eoi 4");
      state = irq.snapshot();
      assert.equal(has(state.active, 4), false);
      expectError(irq.ackLine(4), "NOT_PENDING", "ack after eoi without pending");
      expectError(irq.eoiLine(4), "DOUBLE_EOI", "double eoi");
      assert.equal(irq.snapshot().doubleEoi, 1);
    },
  },
  {
    name: "04-level-eoi-repend",
    run() {
      const irq = createZirq1Controller();
      expectOk(irq.registerLine(6, { trigger: "level" }), "register 6");

      expectOk(irq.raiseLine(6), "raise 6");
      expectOk(irq.ackLine(6), "ack 6");
      const held = irq.eoiLine(6);
      expectOk(held, "eoi while held");
      assert.equal(held.repended, true);
      let state = irq.snapshot();
      assert.equal(has(state.active, 6), false);
      assert.equal(has(state.pending, 6), true);
      assert.equal(state.lines[6].asserted, true);

      expectOk(irq.ackLine(6), "ack repended");
      state = irq.snapshot();
      assert.equal(has(state.active, 6), true);
      expectOk(irq.lowerLine(6), "lower while active");
      state = irq.snapshot();
      assert.equal(has(state.active, 6), true);
      assert.equal(state.lines[6].asserted, false);
      const deasserted = irq.eoiLine(6);
      expectOk(deasserted, "eoi after lower");
      assert.equal(deasserted.repended, false);
      state = irq.snapshot();
      assert.equal(has(state.pending, 6), false);
      assert.equal(has(state.active, 6), false);

      expectOk(irq.raiseLine(6), "re-assert 6");
      expectOk(irq.ackLine(6), "ack re-assert");
      const reasserted = irq.eoiLine(6);
      expectOk(reasserted, "eoi re-assert");
      assert.equal(reasserted.repended, true);
      expectOk(irq.lowerLine(6), "lower after re-assert");
      expectOk(irq.ackLine(6), "ack re-pended");
      const final = irq.eoiLine(6);
      expectOk(final, "final eoi");
      assert.equal(final.repended, false);
    },
  },
  {
    name: "05-edge-single-pending",
    run() {
      const irq = createZirq1Controller();
      expectOk(irq.registerLine(7, { trigger: "edge" }), "register 7");
      expectOk(irq.raiseLine(7), "raise 7");
      assert.equal(has(irq.snapshot().pending, 7), true);

      expectOk(irq.raiseLine(7), "second raise 7");
      let state = irq.snapshot();
      assert.equal(has(state.pending, 7), true);
      assert.equal(state.missed, 1);
      assert.equal(state.lines[7].missed, 1);

      expectOk(irq.lowerLine(7), "lower 7");
      state = irq.snapshot();
      assert.equal(has(state.pending, 7), true);
      assert.equal(state.missed, 1);
      assert.equal(state.lines[7].asserted, false);

      expectOk(irq.ackLine(7), "ack 7");
      const eoi = irq.eoiLine(7);
      expectOk(eoi, "eoi 7");
      assert.equal(eoi.repended, false);
      state = irq.snapshot();
      assert.equal(has(state.pending, 7), false);
      assert.equal(has(state.active, 7), false);
    },
  },
  {
    name: "06-priority-arbitration",
    run() {
      const irq = createZirq1Controller();
      expectOk(irq.registerLine(9, { priority: 7 }), "register 9");
      expectOk(irq.registerLine(5, { priority: 2 }), "register 5");
      expectOk(irq.registerLine(3, { priority: 7 }), "register 3");
      expectOk(irq.raiseLine(9), "raise 9");
      expectOk(irq.raiseLine(5), "raise 5");
      expectOk(irq.raiseLine(3), "raise 3");

      const high = irq.pickPending(0);
      expectOk(high, "pick high priority");
      assert.equal(high.line, 5, "priority 2 is higher than 7");
      expectOk(irq.ackLine(5), "ack 5");

      const tie = irq.pickPending(0);
      expectOk(tie, "pick priority tie");
      assert.equal(tie.line, 3, "same priority must break to lower line");
      expectOk(irq.ackLine(3), "ack 3");

      const low = irq.pickPending(0);
      expectOk(low, "pick remaining");
      assert.equal(low.line, 9);
      expectOk(irq.ackLine(9), "ack 9");

      expectOk(irq.registerLine(10, { priority: 0 }), "register 10");
      expectOk(irq.registerLine(11, { priority: 15 }), "register 11");
      expectOk(irq.raiseLine(10), "raise 10");
      expectOk(irq.raiseLine(11), "raise 11");
      const top = irq.pickPending(0);
      expectOk(top, "pick priority 0");
      assert.equal(top.line, 10, "priority 0 is the contract's highest");
      expectError(irq.setPriority(10, 16), "INVALID_PRIORITY", "set priority 16");
    },
  },
  {
    name: "07-affinity-and-online",
    run() {
      const irq = createZirq1Controller();
      expectOk(irq.registerLine(10, { affinity: 1n << 3n }), "register 10");
      expectOk(irq.registerLine(11, { affinity: 1n << 4n }), "register 11");
      expectOk(irq.raiseLine(10), "raise 10");
      expectOk(irq.raiseLine(11), "raise 11");

      const none = irq.pickPending(0, ZIRQ1_ALL_CPUS);
      expectError(none, "NO_ELIGIBLE_LINE", "cpu 0 is not in affinity");
      assert.equal(none.affinityBlocked, 2);
      assert.equal(none.pending, bit(10) | bit(11));
      assert.equal(none.pendingCount, 2);

      const cpu3 = irq.pickPending(3);
      expectOk(cpu3, "cpu 3 affinity");
      assert.equal(cpu3.line, 10);
      expectOk(irq.ackLine(10), "ack 10");
      expectOk(irq.lowerLine(10), "lower 10");
      expectOk(irq.eoiLine(10), "eoi 10");

      expectOk(irq.setAffinity(11, 0n), "empty affinity");
      const empty = irq.pickPending(4);
      expectError(empty, "NO_ELIGIBLE_LINE", "empty affinity blocks");
      assert.equal(empty.affinityBlocked, 1);
      let state = irq.snapshot();
      assert.equal(state.lines[11].affinity, 0n);
      assert.equal(has(state.pending, 11), true);

      expectOk(irq.setAffinity(11, 1n << 4n), "restore affinity");
      const offline = irq.pickPending(4, 0n);
      expectError(offline, "CPU_OFFLINE", "offline cpu");
      assert.equal(offline.pending, bit(11));
      assert.equal(offline.pendingCount, 1);
      expectError(irq.pickPending(4, 1n << 3n), "CPU_OFFLINE", "cpu 4 not online");

      const cpu4 = irq.pickPending(4, ZIRQ1_ALL_CPUS);
      expectOk(cpu4, "cpu 4 affinity");
      assert.equal(cpu4.line, 11);
      expectOk(irq.ackLine(11), "ack 11");

      expectOk(irq.raiseLine(10), "raise 10 for cpu mask");
      const cpuMasked = irq.pickPending(3, ZIRQ1_ALL_CPUS, (~bit(10)) >>> 0);
      expectError(cpuMasked, "NO_ELIGIBLE_LINE", "cpu mask blocks");
      assert.equal(cpuMasked.cpuMaskBlocked, 1);
      const cpuAllowed = irq.pickPending(3, ZIRQ1_ALL_CPUS, bit(10));
      expectOk(cpuAllowed, "cpu mask allows");
      assert.equal(cpuAllowed.line, 10);
    },
  },
  {
    name: "08-spurious-double-eoi",
    run() {
      const irq = createZirq1Controller();
      expectOk(irq.registerLine(8), "register 8");
      expectError(irq.eoiLine(8), "SPURIOUS_EOI", "eoi never active");
      let state = irq.snapshot();
      assert.equal(state.spurious, 1);
      assert.equal(state.doubleEoi, 0);

      expectError(irq.eoiLine(9), "NOT_REGISTERED", "eoi unregistered");
      state = irq.snapshot();
      assert.equal(state.spurious, 2);

      expectError(irq.eoiLine(99), "INVALID_LINE", "eoi invalid line");
      assert.equal(irq.snapshot().spurious, 2);

      expectOk(irq.raiseLine(8), "raise 8");
      expectOk(irq.ackLine(8), "ack 8");
      expectOk(irq.eoiLine(8), "first eoi 8");
      expectError(irq.eoiLine(8), "DOUBLE_EOI", "second eoi 8");
      state = irq.snapshot();
      assert.equal(state.spurious, 3);
      assert.equal(state.doubleEoi, 1);
      assert.equal(state.lines[8].spuriousEoi, 2);
      assert.equal(state.lines[8].doubleEoi, 1);

      irq.clearSpurious();
      state = irq.snapshot();
      assert.equal(state.spurious, 0);
      assert.equal(state.lines[8].spuriousEoi, 0);
      assert.equal(state.doubleEoi, 1);
    },
  },
  {
    name: "09-storm-and-missed",
    run() {
      const irq = createZirq1Controller({ stormThreshold: 3 });
      expectOk(irq.registerLine(12, { trigger: "edge" }), "register 12");
      for (let count = 0; count < 5; count += 1) {
        expectOk(irq.raiseLine(12), `raise 12 #${String(count + 1)}`);
      }
      let state = irq.snapshot();
      assert.equal(state.missed, 4);
      assert.equal(state.stormEvents, 1);
      assert.equal(state.lines[12].missed, 4);
      assert.equal(state.lines[12].storming, true);
      assert.equal(state.lines[12].raiseStreak, 5);

      expectOk(irq.ackLine(12), "ack 12");
      expectOk(irq.eoiLine(12), "eoi 12");
      state = irq.snapshot();
      assert.equal(state.lines[12].storming, false);
      assert.equal(state.lines[12].raiseStreak, 0);

      expectOk(irq.raiseLine(12), "new raise streak 1");
      expectOk(irq.raiseLine(12), "new raise streak 2");
      expectOk(irq.raiseLine(12), "new raise streak 3");
      state = irq.snapshot();
      assert.equal(state.missed, 6);
      assert.equal(state.stormEvents, 2);
      assert.equal(state.lines[12].storming, true);

      irq.clearMissed();
      state = irq.snapshot();
      assert.equal(state.missed, 0);
      assert.equal(state.lines[12].missed, 0);

      expectOk(irq.registerLine(13, { trigger: "level" }), "register 13");
      expectOk(irq.raiseLine(13), "level raise 1");
      expectOk(irq.raiseLine(13), "level raise 2");
      expectOk(irq.raiseLine(13), "level raise 3");
      state = irq.snapshot();
      assert.equal(state.stormEvents, 3);
      assert.equal(state.missed, 0, "held level raises are not lost edge events");
      assert.equal(state.lines[13].storming, true);

      expectOk(irq.setStormThreshold(0), "disable storm");
      expectOk(irq.registerLine(14, { trigger: "edge" }), "register 14");
      for (let count = 0; count < 10; count += 1) {
        expectOk(irq.raiseLine(14), `raise 14 #${String(count + 1)}`);
      }
      state = irq.snapshot();
      assert.equal(state.stormEvents, 3);
      assert.equal(state.lines[14].storming, false);
      assert.equal(state.lines[14].missed, 9);
      expectError(irq.setStormThreshold(-1), "INVALID_STORM_THRESHOLD", "negative threshold");
    },
  },
  {
    name: "10-snapshot-and-registers",
    run() {
      const irq = createZirq1Controller();
      expectOk(
        irq.registerLine(1, { trigger: "level", priority: 0, affinity: 0b10n, enabled: false }),
        "register 1",
      );
      expectOk(
        irq.registerLine(5, { trigger: "edge", priority: 15, affinity: 0b100000n, enabled: true }),
        "register 5",
      );
      expectOk(irq.raiseLine(1), "raise masked 1");
      expectOk(irq.raiseLine(5), "raise 5");
      const picked = irq.pickPending(5);
      expectOk(picked, "pick 5");
      assert.equal(picked.line, 5);
      expectOk(irq.ackLine(5), "ack 5");

      const state = irq.snapshot();
      assert.equal(state.magic, "ZIRQ");
      assert.equal(state.lineCount, ZIRQ1_LINE_COUNT);
      assert.equal(state.caps, ZIRQ1_CAPS);
      assert.equal(state.rawStatus, bit(1) | bit(5));
      assert.equal(state.pending, bit(1));
      assert.equal(state.active, bit(5));
      assert.equal(state.mask, bit(1));

      const line1 = state.lines[1];
      assert.equal(line1.registered, true);
      assert.equal(line1.enabled, false);
      assert.equal(line1.masked, true);
      assert.equal(line1.trigger, "level");
      assert.equal(line1.priority, 0);
      assert.equal(line1.affinity, 0b10n);
      assert.equal(line1.vector, ZIRQ1_VECTOR_BASE + 1);
      assert.equal(line1.pending, true);
      assert.equal(line1.asserted, true);

      const line5 = state.lines[5];
      assert.equal(line5.registered, true);
      assert.equal(line5.enabled, true);
      assert.equal(line5.masked, false);
      assert.equal(line5.trigger, "edge");
      assert.equal(line5.priority, 15);
      assert.equal(line5.affinity, 0b100000n);
      assert.equal(line5.vector, ZIRQ1_VECTOR_BASE + 5);
      assert.equal(line5.active, true);
      assert.equal(line5.pending, false);

      const registers = irq.readRegisters();
      assert.equal(registers.magic, ZIRQ1_MAGIC_U32);
      assert.equal(registers.lineCount, ZIRQ1_LINE_COUNT);
      assert.equal(registers.caps, ZIRQ1_CAPS);
      assert.equal(registers.rawStatus, state.rawStatus);
      assert.equal(registers.pending, state.pending);
      assert.equal(registers.active, state.active);
      assert.equal(registers.mask, state.mask);
      assert.equal(registers.priority.length, ZIRQ1_LINE_COUNT);
      assert.equal(registers.affinity.length, ZIRQ1_LINE_COUNT);
      assert.equal(registers.priority[1], 0);
      assert.equal(registers.priority[5], 15);
      assert.equal(registers.affinity[1], 0b10n);
      assert.equal(registers.affinity[5], 0b100000n);
      assert.equal(registers.msiAddrLo, 0);
      assert.equal(registers.msiAddrHi, 0);

      assert.deepEqual(irq.readState(), state);
      assert.deepEqual(irq.lineState(5), line5);
      assert.equal(irq.lineState(99), null);
    },
  },
];

export function runZirq1Cases() {
  const results = [];
  for (const testCase of cases) {
    try {
      testCase.run();
      results.push({ name: testCase.name, passed: true });
    } catch (caught) {
      results.push({
        name: testCase.name,
        passed: false,
        error: caught instanceof Error ? caught.message : String(caught),
      });
    }
  }
  return results;
}
