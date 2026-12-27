/**
 * ZDP2 显示 / ZKP2 键盘 / ZPP2 指针参考核心测试。
 *
 * 用 esbuild 把两个纯 TypeScript 核心分别打成 ESM 后直接导入，
 * 不依赖 DOM、浏览器或真实设备，覆盖损伤校验、代首帧、合并并集、
 * 旧票据替代、热切换、队列容量/溢出、64 KiB 文本、重复按键盘与指针合并边界。
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));

async function loadModule(relativePath) {
  const { outputFiles } = await build({
    entryPoints: [path.resolve(here, relativePath)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "es2022",
  });
  return import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}

const displayRoot = (await loadModule("../ZerOS-PRO/Hardware/Display/Structure/DisplayProtocol.ts")).ZerOS.Hardware.Display;
const inputRoot = await loadModule("../ZerOS-PRO/Hardware/Keyboard/Structure/InputProtocol.ts");
const keyboardRoot = inputRoot.ZerOS.Hardware.Keyboard;
const pointerRoot = inputRoot.ZerOS.Hardware.Pointer;

const {
  DisplayProtocolCore,
  createDisplayProtocolCore,
  Zdp2Protocol,
  Zdp2Status,
  unionDamageRects,
  encodeDamageRects,
  decodeDamageRects,
} = displayRoot;
const {
  KeyboardEventQueue,
  Zkp2Protocol,
  Zkp2Status,
  Zkp2Action,
  Zkp2Modifier,
  serializeKeyboardEvent,
  parseKeyboardEvent,
} = keyboardRoot;
const {
  PointerEventQueue,
  Zpp2Protocol,
  Zpp2Status,
  serializePointerEvent,
  parsePointerEvent,
} = pointerRoot;

function rect(x, y, w, h) {
  return { x, y, w, h };
}

const encoder = new TextEncoder();

/* ========================================================================== */
/* ZDP2 显示协议                                                               */
/* ========================================================================== */

/* 协议标识、多输出独立模式、configure 校验与 period。 */
{
  assert.equal(Zdp2Protocol, "ZDP2");
  const display = createDisplayProtocolCore();
  assert.equal(display.config.outputs >= 2, true);
  assert.deepEqual(display.mode(1), { status: Zdp2Status.Ok, epoch: 0, width: 0, height: 0, period: 0 });
  assert.equal(display.mode(0).status, Zdp2Status.Invalid);
  assert.equal(display.mode(3).status, Zdp2Status.Invalid);

  assert.deepEqual(display.configure(1, 1920, 1080), { status: Zdp2Status.Ok, epoch: 1 });
  assert.deepEqual(display.configure(2, 1280, 720), { status: Zdp2Status.Ok, epoch: 1 });
  assert.deepEqual(display.mode(1), { status: Zdp2Status.Ok, epoch: 1, width: 1920, height: 1080, period: 0 });
  assert.deepEqual(display.mode(2), { status: Zdp2Status.Ok, epoch: 1, width: 1280, height: 720, period: 0 });

  for (const [width, height] of [[0, 10], [10, 0], [-1, 10], [10, 1.5], [40000, 1], [1, 40000]]) {
    assert.deepEqual(display.configure(1, width, height), { status: Zdp2Status.Invalid, epoch: 0 });
  }
  const tiny = new DisplayProtocolCore({ outputs: 2, edge: 1000, pixels: 100 });
  assert.equal(tiny.configure(1, 11, 10).status, Zdp2Status.Invalid);
  assert.equal(tiny.configure(1, 10, 10).status, Zdp2Status.Ok);

  assert.equal(display.setPeriod(1, 16666666).status, Zdp2Status.Ok);
  assert.equal(display.mode(1).period, 16666666);
  assert.deepEqual(display.configure(1, 800, 600), { status: Zdp2Status.Ok, epoch: 2 });
  assert.deepEqual(display.mode(1), { status: Zdp2Status.Ok, epoch: 2, width: 800, height: 600, period: 0 });

  const three = createDisplayProtocolCore({ outputs: 3 });
  assert.equal(three.configure(3, 64, 64).status, Zdp2Status.Ok);
  assert.equal(three.mode(3).epoch, 1);
}

/* 损伤半开区间校验、空损伤=全屏、首帧全屏规则与周期实测。 */
{
  const display = new DisplayProtocolCore();
  const epoch = display.configure(1, 100, 80).epoch;
  const surface = { id: 1, width: 100, height: 80, format: "RGBA8" };

  for (const damage of [
    [rect(0, 0, 0, 10)],
    [rect(0, 0, 10, 0)],
    [rect(-1, 0, 10, 10)],
    [rect(0, -1, 10, 10)],
    [rect(90, 0, 11, 1)],
    [rect(0, 79, 1, 2)],
    [rect(0.5, 0, 10, 10)],
  ]) {
    assert.deepEqual(display.present(1, epoch, surface, 1, damage), { status: Zdp2Status.Invalid, ticket: 0 });
  }

  assert.equal(display.present(1, epoch + 1, surface, 1, []).status, Zdp2Status.Stale);
  assert.equal(display.present(1, epoch, surface, 1, [rect(0, 0, 10, 10)]).status, Zdp2Status.Invalid);
  assert.equal(display.present(1, epoch, { id: 2, width: 99, height: 80 }, 1, []).status, Zdp2Status.Invalid);
  assert.equal(display.present(1, epoch, { id: 2, width: 100, height: 80, format: "BGRA8" }, 1, []).status, Zdp2Status.Invalid);

  const first = display.present(1, epoch, surface, 1, []);
  assert.equal(first.status, Zdp2Status.Ok);
  assert.ok(first.ticket > 0);
  assert.deepEqual(display.pending(1).damage, [rect(0, 0, 100, 80)]);
  assert.equal(display.pending(1).fenceComplete, false);
  assert.equal(display.signalFence(1).status, Zdp2Status.Ok);
  assert.equal(display.pending(1).fenceComplete, true);
  assert.deepEqual(display.latch(1, 1000), { status: Zdp2Status.Ok, ticket: first.ticket });
  assert.deepEqual(display.feedback(first.ticket), { status: Zdp2Status.Ok, visible: 1, timestamp: 1000 });

  const partial = display.present(1, epoch, surface, 2, [rect(10, 10, 20, 10)]);
  assert.equal(partial.status, Zdp2Status.Ok);
  assert.equal(display.present(1, epoch, surface, 3, [rect(95, 70, 10, 10)]).status, Zdp2Status.Invalid);
  assert.equal(display.pending(1).ticket, partial.ticket);
  assert.equal(display.signalFence(2).status, Zdp2Status.Ok);
  assert.deepEqual(display.latch(1, 2000), { status: Zdp2Status.Ok, ticket: partial.ticket });
  assert.equal(display.mode(1).period, 1000);
}

/* 新代首帧：显式拼满全屏允许，部分损伤拒绝；新代使旧代失效。 */
{
  const display = new DisplayProtocolCore();
  const epoch1 = display.configure(1, 32, 24).epoch;
  assert.equal(display.present(1, epoch1, 7, 1, [rect(0, 0, 10, 10)]).status, Zdp2Status.Invalid);
  const ticket = display.present(1, epoch1, 7, 1, [rect(0, 0, 16, 24), rect(16, 0, 16, 24)]);
  assert.equal(ticket.status, Zdp2Status.Ok);
  display.signalFence(1);
  assert.equal(display.latch(1, 10).status, Zdp2Status.Ok);

  const epoch2 = display.configure(1, 40, 20).epoch;
  assert.equal(epoch2, 2);
  assert.equal(display.present(1, epoch1, 8, 2, []).status, Zdp2Status.Stale);
  assert.equal(display.present(1, epoch2, 8, 1, [rect(0, 0, 10, 10)]).status, Zdp2Status.Invalid);
  assert.equal(display.present(1, epoch2, 8, 1, []).status, Zdp2Status.Ok);
}

/* 待呈现帧合并：旧票据 visible=0，损伤跨帧取并集；时间不冒充提交时间。 */
{
  let now = 100;
  const display = new DisplayProtocolCore({ outputs: 2, nowNs: () => now });
  const epoch = display.configure(1, 100, 100).epoch;
  const first = display.present(1, epoch, 1, 1, []);
  assert.equal(first.status, Zdp2Status.Ok);
  display.signalFence(1);
  assert.equal(display.latch(1, 50).status, Zdp2Status.Ok);

  now = 200;
  const ticketA = display.present(1, epoch, 2, 2, [rect(0, 0, 10, 10)]);
  assert.equal(ticketA.status, Zdp2Status.Ok);
  assert.deepEqual(display.feedback(ticketA.ticket), { status: Zdp2Status.Again, visible: 0, timestamp: 0 });

  now = 300;
  const ticketB = display.present(1, epoch, 3, 3, [rect(20, 20, 5, 5)]);
  assert.equal(ticketB.status, Zdp2Status.Ok);
  assert.deepEqual(display.feedback(ticketA.ticket), { status: Zdp2Status.Ok, visible: 0, timestamp: 300 });
  assert.deepEqual(display.pending(1).damage, [rect(0, 0, 10, 10), rect(20, 20, 5, 5)]);
  assert.equal(display.pending(1).ticket, ticketB.ticket);

  assert.equal(display.signalFence(2).status, Zdp2Status.Ok);
  assert.equal(display.pending(1).fenceComplete, false);
  assert.deepEqual(display.latch(1, 500), { status: Zdp2Status.Again, ticket: 0 });

  now = 400;
  const ticketC = display.present(1, epoch, 4, 4, [rect(10, 0, 10, 10)]);
  assert.equal(ticketC.status, Zdp2Status.Ok);
  assert.deepEqual(display.feedback(ticketB.ticket), { status: Zdp2Status.Ok, visible: 0, timestamp: 400 });
  assert.deepEqual(display.pending(1).damage, [rect(0, 0, 20, 10), rect(20, 20, 5, 5)]);

  assert.equal(display.signalFence(4).status, Zdp2Status.Ok);
  assert.deepEqual(display.latch(1, 700), { status: Zdp2Status.Ok, ticket: ticketC.ticket });
  assert.deepEqual(display.feedback(ticketC.ticket), { status: Zdp2Status.Ok, visible: 1, timestamp: 700 });

  now = 600;
  const ticketD = display.present(1, epoch, 5, 5, [rect(0, 0, 1, 1)]);
  const ticketE = display.present(1, epoch, 6, 6, [rect(1, 1, 1, 1)]);
  assert.equal(ticketD.status, Zdp2Status.Ok);
  assert.equal(ticketE.status, Zdp2Status.Ok);
  assert.equal(display.feedback(ticketD.ticket).timestamp, 700);

  const epoch2 = display.configure(2, 50, 50).epoch;
  assert.equal(display.present(2, epoch2, 6, 1, []).status, Zdp2Status.Busy);
}

/* fence 顺序：提交栅栏不得倒退，未完成前 latch 不显示，显示时间来自确认时刻。 */
{
  const display = new DisplayProtocolCore();
  const epoch = display.configure(1, 64, 64).epoch;
  const ticket = display.present(1, epoch, 1, 5, []);
  assert.equal(ticket.status, Zdp2Status.Ok);
  assert.deepEqual(display.present(1, epoch, 2, 4, []), { status: Zdp2Status.Invalid, ticket: 0 });
  assert.equal(display.pending(1).ticket, ticket.ticket);
  assert.equal(display.feedback(ticket.ticket).status, Zdp2Status.Again);

  assert.equal(display.signalFence(4).status, Zdp2Status.Ok);
  assert.deepEqual(display.latch(1, 100), { status: Zdp2Status.Again, ticket: 0 });
  assert.equal(display.signalFence(3).status, Zdp2Status.Invalid);
  assert.equal(display.signalFence(5).status, Zdp2Status.Ok);
  assert.deepEqual(display.latch(1, 100), { status: Zdp2Status.Ok, ticket: ticket.ticket });
  assert.deepEqual(display.feedback(ticket.ticket), { status: Zdp2Status.Ok, visible: 1, timestamp: 100 });
  assert.equal(display.signalFence(4).status, Zdp2Status.Invalid);
}

/* 热切换：旧票据按 visible=0 完成，模式归零，代不回绕；无反馈来源明确 UNSUPPORTED。 */
{
  const display = new DisplayProtocolCore({ outputs: 2 });
  const epoch1 = display.configure(1, 80, 60).epoch;
  const epoch2 = display.configure(2, 40, 30).epoch;
  const ticket1 = display.present(1, epoch1, 1, 1, []);
  const ticket2 = display.present(2, epoch2, 2, 1, []);
  assert.equal(ticket1.status, Zdp2Status.Ok);
  assert.equal(ticket2.status, Zdp2Status.Ok);

  assert.deepEqual(display.hotSwitch(1), { status: Zdp2Status.Ok, superseded: 1 });
  const oldFeedback = display.feedback(ticket1.ticket);
  assert.equal(oldFeedback.status, Zdp2Status.Ok);
  assert.equal(oldFeedback.visible, 0);
  assert.deepEqual(display.mode(1), { status: Zdp2Status.Ok, epoch: 0, width: 0, height: 0, period: 0 });
  assert.equal(display.mode(2).epoch, epoch2);
  assert.equal(display.pending(2).ticket, ticket2.ticket);
  assert.equal(display.present(1, epoch1, 3, 1, []).status, Zdp2Status.Stale);

  const newEpoch = display.configure(1, 80, 60).epoch;
  assert.equal(newEpoch, 2);
  assert.equal(display.present(1, epoch1, 3, 1, []).status, Zdp2Status.Stale);
  const ticket3 = display.present(1, newEpoch, 3, 1, []);
  assert.equal(ticket3.status, Zdp2Status.Ok);

  assert.deepEqual(display.hotSwitch(), { status: Zdp2Status.Ok, superseded: 2 });
  assert.equal(display.feedback(ticket3.ticket).visible, 0);
  assert.equal(display.feedback(ticket2.ticket).visible, 0);
}
{
  const display = new DisplayProtocolCore({ feedbackSource: false });
  const epoch = display.configure(1, 10, 10).epoch;
  const ticket = display.present(1, epoch, 1, 1, []);
  assert.equal(ticket.status, Zdp2Status.Ok);
  assert.deepEqual(display.feedback(ticket.ticket), { status: Zdp2Status.Unsupported, visible: 0, timestamp: 0 });
  assert.deepEqual(display.feedback(999), { status: Zdp2Status.Unsupported, visible: 0, timestamp: 0 });
}

/* 帧额度与损伤字编解码。 */
{
  const display = new DisplayProtocolCore({ outputs: 2, frames: 1 });
  const epoch1 = display.configure(1, 10, 10).epoch;
  const epoch2 = display.configure(2, 10, 10).epoch;
  assert.equal(display.present(1, epoch1, 1, 1, []).status, Zdp2Status.Ok);
  assert.equal(display.present(2, epoch2, 2, 1, []).status, Zdp2Status.Again);

  const rects = [rect(5, 6, 7, 8), rect(0, 0, 1, 1)];
  const bytes = encodeDamageRects(rects);
  assert.equal(bytes.length, 64);
  assert.deepEqual(decodeDamageRects(bytes), { status: Zdp2Status.Ok, rects });
  assert.deepEqual(decodeDamageRects(new Uint8Array(31)), { status: Zdp2Status.Invalid, rects: [] });
  const huge = new Uint8Array(32);
  new DataView(huge.buffer).setBigUint64(0, 0xffffffffffffffffn, true);
  assert.deepEqual(decodeDamageRects(huge), { status: Zdp2Status.Overflow, rects: [] });
  assert.deepEqual(
    unionDamageRects([rect(0, 0, 10, 10), rect(10, 0, 10, 10), rect(0, 5, 5, 5)]),
    [rect(0, 0, 20, 10)],
  );
}

/* 三面轮换与独立输出：三个 surface 依次提交、栅栏完成后锁存反馈，两面输出互不抢占。 */
{
  const display = new DisplayProtocolCore({ outputs: 2, frames: 4 });
  const epochA = display.configure(1, 100, 80).epoch;
  const epochB = display.configure(2, 64, 48).epoch;
  const surfacesA = [1, 2, 3];
  const surfacesB = [11, 12, 13];
  let fence = 0;
  let timestamp = 1000;
  for (let frame = 0; frame < 9; frame += 1) {
    const outA = surfacesA[frame % 3];
    const outB = surfacesB[frame % 3];
    fence += 1;
    const presentedA = display.present(1, epochA, outA, fence, frame === 0 ? [] : [rect(frame % 10, frame % 8, 8, 6)]);
    const presentedB = display.present(2, epochB, outB, fence + 1000, []);
    assert.equal(presentedA.status, Zdp2Status.Ok);
    assert.equal(presentedB.status, Zdp2Status.Ok);
    assert.equal(display.signalFence(fence).status, Zdp2Status.Ok);
    assert.deepEqual(display.latch(1, timestamp), { status: Zdp2Status.Ok, ticket: presentedA.ticket });
    assert.equal(display.feedback(presentedA.ticket).visible, 1);
    /* 每面显示后锁已释放，下一轮同一 surface 可以再次提交。 */
    fence += 1;
    const nextA = display.present(1, epochA, outA, fence, [rect(0, 0, 4, 4)]);
    assert.equal(nextA.status, Zdp2Status.Ok);
    assert.equal(display.feedback(presentedA.ticket).visible, 1);
    assert.equal(display.pending(1).ticket, nextA.ticket);
    assert.equal(display.signalFence(fence).status, Zdp2Status.Ok);
    timestamp += 1000;
    assert.equal(display.latch(1, timestamp).status, Zdp2Status.Ok);
    assert.equal(display.feedback(presentedA.ticket).visible, 1);
    assert.equal(display.feedback(nextA.ticket).visible, 1);
    assert.equal(display.pending(2).ticket, presentedB.ticket);
    timestamp += 1000;
  }
}

/* ========================================================================== */
/* ZKP2 键盘协议                                                               */
/* ========================================================================== */

/* 动作齐全、UTF-8 文本、按下键重复计数与升序快照。 */
{
  assert.equal(Zkp2Protocol, "ZKP2");
  const queue = new KeyboardEventQueue();
  assert.equal(queue.config.events, 4096);
  assert.equal(queue.config.textBytes, 65536);

  const batch1 = [
    { sequence: 1, time: 10, seat: 2, key: 4, action: Zkp2Action.KeyDown, modifiers: Zkp2Modifier.Shift },
    { sequence: 2, time: 20, seat: 1, key: 5, action: Zkp2Action.KeyDown, modifiers: 0 },
    { sequence: 3, time: 30, seat: 2, key: 4, action: Zkp2Action.KeyDown, modifiers: 0 },
    { sequence: 4, time: 40, seat: 2, key: 4, action: Zkp2Action.KeyRepeat, modifiers: 0 },
  ];
  assert.deepEqual(queue.pushBatch(batch1), { status: Zkp2Status.Ok, accepted: 4 });
  const snapMid = queue.snapshot();
  assert.equal(snapMid.status, Zkp2Status.Ok);
  assert.equal(snapMid.sequence, 4);
  assert.deepEqual(snapMid.pressed, [
    { seat: 1, key: 5 },
    { seat: 2, key: 4 },
    { seat: 2, key: 4 },
  ]);

  const batch2 = [
    { sequence: 5, time: 50, seat: 1, key: 0, action: Zkp2Action.ComposePreview, modifiers: 0, text: "e\u0301" },
    { sequence: 6, time: 60, seat: 1, key: 0, action: Zkp2Action.TextCommit, modifiers: 0, text: "中😀" },
    { sequence: 7, time: 70, seat: 1, key: 0, action: Zkp2Action.ComposeClear, modifiers: 0 },
    { sequence: 8, time: 80, seat: 2, key: 4, action: Zkp2Action.KeyUp, modifiers: 0 },
    { sequence: 9, time: 90, seat: 1, key: 5, action: Zkp2Action.KeyUp, modifiers: 0 },
    { sequence: 10, time: 100, seat: 1, key: 0, action: Zkp2Action.TextCommit, modifiers: 0, text: "done" },
  ];
  assert.deepEqual(queue.pushBatch(batch2), { status: Zkp2Status.Ok, accepted: 6 });
  const snapEnd = queue.snapshot();
  assert.equal(snapEnd.sequence, 10);
  assert.deepEqual(snapEnd.pressed, [{ seat: 2, key: 4 }]);
  assert.equal(queue.queuedCount, 10);

  const firstRead = queue.read(4);
  assert.equal(firstRead.status, Zkp2Status.Ok);
  assert.equal(firstRead.events.length, 4);
  assert.equal(firstRead.events[0].sequence, 1);
  assert.equal(firstRead.events[0].seat, 2);
  assert.equal(firstRead.events[0].key, 4);
  assert.equal(firstRead.events[0].modifiers, Zkp2Modifier.Shift);
  assert.equal(firstRead.events[0].text.length, 0);
  assert.equal(firstRead.events[3].action, Zkp2Action.KeyRepeat);

  const rest = queue.read(100);
  assert.equal(rest.status, Zkp2Status.Ok);
  assert.equal(rest.events.length, 6);
  assert.deepEqual([...rest.events[0].text], [0x65, 0xcc, 0x81]);
  assert.deepEqual([...rest.events[1].text], [...encoder.encode("中😀")]);
  assert.equal(rest.events[2].text.length, 0);
  assert.equal(rest.events[4].action, Zkp2Action.KeyUp);
  assert.deepEqual([...rest.events[5].text], [...encoder.encode("done")]);
  assert.deepEqual(queue.read(1), { status: Zkp2Status.Again, events: [] });
  assert.equal(queue.read(0).status, Zkp2Status.Invalid);
}

/* 非法键盘事件整批拒绝且不推进状态。 */
{
  const queue = new KeyboardEventQueue();
  assert.deepEqual(
    queue.pushBatch([{ sequence: 1, time: 10, seat: 1, key: 4, action: Zkp2Action.KeyDown, modifiers: 0 }]),
    { status: Zkp2Status.Ok, accepted: 1 },
  );
  const invalid = [
    { sequence: 1, time: 20, seat: 1, key: 4, action: Zkp2Action.KeyDown, modifiers: 0 },
    { sequence: 2, time: 9, seat: 1, key: 4, action: Zkp2Action.KeyDown, modifiers: 0 },
    { sequence: 2, time: 20, seat: 0, key: 4, action: Zkp2Action.KeyDown, modifiers: 0 },
    { sequence: 2, time: 20, seat: 1, key: 0, action: Zkp2Action.KeyDown, modifiers: 0 },
    { sequence: 2, time: 20, seat: 1, key: 65536, action: Zkp2Action.KeyDown, modifiers: 0 },
    { sequence: 2, time: 20, seat: 1, key: 4, action: 0, modifiers: 0 },
    { sequence: 2, time: 20, seat: 1, key: 4, action: 7, modifiers: 0 },
    { sequence: 2, time: 20, seat: 1, key: 4, action: Zkp2Action.KeyDown, modifiers: 16 },
    { sequence: 2, time: 20, seat: 1, key: 4, action: Zkp2Action.KeyDown, modifiers: 0, text: "x" },
    { sequence: 2, time: 20, seat: 1, key: 0, action: Zkp2Action.TextCommit, modifiers: 0 },
    { sequence: 2, time: 20, seat: 1, key: 0, action: Zkp2Action.ComposePreview, modifiers: 0, text: "\ud800" },
    { sequence: 2, time: 20, seat: 1, key: 0, action: Zkp2Action.TextCommit, modifiers: 0, text: new Uint8Array([0xc0, 0x80]) },
    { sequence: 2, time: 20, seat: 1, key: 0, action: Zkp2Action.TextCommit, modifiers: 0, text: new Uint8Array([0xed, 0xa0, 0x80]) },
    { sequence: 2, time: 20, seat: 1, key: 0, action: Zkp2Action.TextCommit, modifiers: 0, text: new Uint8Array([0xf4, 0x90, 0x80, 0x80]) },
  ];
  for (const input of invalid) {
    assert.deepEqual(queue.pushBatch([input]), { status: Zkp2Status.Invalid, accepted: 0 });
  }
  assert.equal(queue.snapshot().sequence, 1);
  assert.deepEqual(queue.snapshot().pressed, [{ seat: 1, key: 4 }]);
  assert.deepEqual(
    queue.pushBatch([{ sequence: 2, time: 30, seat: 1, key: 5, action: Zkp2Action.KeyDown, modifiers: 0 }]),
    { status: Zkp2Status.Ok, accepted: 1 },
  );
  assert.equal(queue.read(10).events.length, 2);
}

/* UTF-8 文本：64 KiB 提交、按字节而非 UTF-16 计数、可配置超过 64 KiB。 */
{
  const queue = new KeyboardEventQueue();
  const emoji64k = "😀".repeat(16384);
  assert.equal(encoder.encode(emoji64k).length, 65536);
  assert.equal(emoji64k.length, 32768);
  const accepted = queue.pushBatch([
    { sequence: 1, time: 0, seat: 1, key: 0, action: Zkp2Action.TextCommit, modifiers: 0, text: emoji64k },
  ]);
  assert.deepEqual(accepted, { status: Zkp2Status.Ok, accepted: 1 });
  const read = queue.read(1);
  assert.equal(read.events[0].text.length, 65536);
  assert.deepEqual([...read.events[0].text.slice(0, 4)], [0xf0, 0x9f, 0x98, 0x80]);

  const over = new KeyboardEventQueue();
  assert.deepEqual(
    over.pushBatch([
      { sequence: 1, time: 0, seat: 1, key: 0, action: Zkp2Action.ComposePreview, modifiers: 0, text: "😀".repeat(16385) },
    ]),
    { status: Zkp2Status.Invalid, accepted: 0 },
  );

  const larger = new KeyboardEventQueue({ textBytes: 80000 });
  const text = "a".repeat(70000);
  assert.deepEqual(
    larger.pushBatch([
      { sequence: 1, time: 0, seat: 1, key: 0, action: Zkp2Action.TextCommit, modifiers: 0, text },
    ]),
    { status: Zkp2Status.Ok, accepted: 1 },
  );
  assert.equal(larger.read(1).events[0].text.length, 70000);
  assert.equal(
    larger.pushBatch([
      { sequence: 2, time: 1, seat: 1, key: 0, action: Zkp2Action.TextCommit, modifiers: 0, text: "a".repeat(80001) },
    ]).status,
    Zkp2Status.Invalid,
  );
}

/* 大于 4096 的可配置队列、队满背压与重试。 */
{
  const big = new KeyboardEventQueue({ events: 6000 });
  const batch = [];
  for (let index = 0; index < 6000; index += 1) {
    batch.push({
      sequence: index + 1,
      time: index,
      seat: 1,
      key: 4,
      action: Zkp2Action.KeyRepeat,
      modifiers: 0,
    });
  }
  assert.deepEqual(big.pushBatch(batch), { status: Zkp2Status.Ok, accepted: 6000 });
  assert.equal(big.queuedCount, 6000);
  const first = big.read(4096);
  assert.equal(first.status, Zkp2Status.Ok);
  assert.equal(first.events.length, 4096);
  assert.equal(first.events[0].sequence, 1);
  assert.equal(first.events[4095].sequence, 4096);
  const second = big.read(5000);
  assert.equal(second.events.length, 1904);
  assert.equal(second.events[0].sequence, 4097);
  assert.equal(second.events[1903].sequence, 6000);
  assert.deepEqual(big.read(1), { status: Zkp2Status.Again, events: [] });

  const small = new KeyboardEventQueue({ events: 2 });
  const three = [
    { sequence: 1, time: 10, seat: 1, key: 4, action: Zkp2Action.KeyDown, modifiers: 0 },
    { sequence: 2, time: 20, seat: 1, key: 5, action: Zkp2Action.KeyDown, modifiers: 0 },
    { sequence: 3, time: 30, seat: 1, key: 6, action: Zkp2Action.KeyDown, modifiers: 0 },
  ];
  assert.deepEqual(small.pushBatch(three), { status: Zkp2Status.Again, accepted: 2 });
  assert.deepEqual(small.read(2).events.map((event) => event.sequence), [1, 2]);
  assert.deepEqual(small.pushBatch([three[2]]), { status: Zkp2Status.Ok, accepted: 1 });
  assert.deepEqual(small.read(1).events.map((event) => event.sequence), [3]);
}

/* 溢出显式状态：停止普通交付直到 snapshot 清除失步；跳号也触发 OVERFLOW。 */
{
  const queue = new KeyboardEventQueue();
  assert.equal(
    queue.pushBatch([{ sequence: 1, time: 10, seat: 1, key: 4, action: Zkp2Action.KeyDown, modifiers: 0 }]).status,
    Zkp2Status.Ok,
  );
  assert.equal(
    queue.pushBatch([{ sequence: 2, time: 20, seat: 1, key: 5, action: Zkp2Action.KeyDown, modifiers: 0 }]).status,
    Zkp2Status.Ok,
  );
  assert.deepEqual(queue.reportOverflow(), { status: Zkp2Status.Overflow });
  assert.deepEqual(queue.read(10), { status: Zkp2Status.Overflow, events: [] });
  assert.equal(
    queue.pushBatch([{ sequence: 3, time: 30, seat: 1, key: 6, action: Zkp2Action.KeyUp, modifiers: 0 }]).status,
    Zkp2Status.Overflow,
  );
  const snap = queue.snapshot();
  assert.equal(snap.status, Zkp2Status.Ok);
  assert.equal(snap.sequence, 2);
  assert.deepEqual(queue.read(10), { status: Zkp2Status.Again, events: [] });
  assert.equal(
    queue.pushBatch([{ sequence: 3, time: 30, seat: 1, key: 6, action: Zkp2Action.KeyUp, modifiers: 0 }]).status,
    Zkp2Status.Ok,
  );
  assert.equal(queue.read(10).events[0].sequence, 3);

  const gap = new KeyboardEventQueue();
  assert.equal(
    gap.pushBatch([{ sequence: 1, time: 10, seat: 1, key: 4, action: Zkp2Action.KeyDown, modifiers: 0 }]).status,
    Zkp2Status.Ok,
  );
  assert.deepEqual(
    gap.pushBatch([{ sequence: 3, time: 20, seat: 1, key: 4, action: Zkp2Action.KeyUp, modifiers: 0 }]),
    { status: Zkp2Status.Overflow, accepted: 0 },
  );
  assert.deepEqual(gap.read(10), { status: Zkp2Status.Overflow, events: [] });
  assert.equal(gap.snapshot().sequence, 1);
  assert.equal(
    gap.pushBatch([{ sequence: 3, time: 30, seat: 1, key: 4, action: Zkp2Action.KeyUp, modifiers: 0 }]).status,
    Zkp2Status.Ok,
  );
  assert.equal(gap.read(10).events[0].sequence, 3);
}

/* 键盘线格式编解码与严格 UTF-8。 */
{
  const event = {
    sequence: 6,
    time: 60,
    seat: 1,
    key: 0,
    action: Zkp2Action.TextCommit,
    modifiers: 0,
    text: encoder.encode("中😀"),
  };
  const bytes = serializeKeyboardEvent(event);
  assert.equal(bytes.length, 56 + event.text.length);
  const view = new DataView(bytes.buffer);
  assert.equal(view.getBigUint64(0, true), 6n);
  assert.equal(view.getBigUint64(24, true), 0n);
  assert.equal(view.getBigUint64(48, true), BigInt(event.text.length));
  assert.deepEqual(parseKeyboardEvent(bytes), { status: Zkp2Status.Ok, event });
  assert.equal(parseKeyboardEvent(bytes.slice(0, bytes.length - 1)).status, Zkp2Status.Invalid);
  const extra = new Uint8Array(bytes.length + 1);
  extra.set(bytes);
  assert.equal(parseKeyboardEvent(extra).status, Zkp2Status.Invalid);
  const corrupt = bytes.slice();
  corrupt[56] = 0xff;
  assert.equal(parseKeyboardEvent(corrupt).status, Zkp2Status.Invalid);
  const badLength = bytes.slice();
  new DataView(badLength.buffer).setBigUint64(48, BigInt(event.text.length + 1), true);
  assert.equal(parseKeyboardEvent(badLength).status, Zkp2Status.Invalid);
  assert.throws(
    () => serializeKeyboardEvent({ ...event, action: Zkp2Action.TextCommit, text: new Uint8Array(0) }),
    RangeError,
  );
}

/* ========================================================================== */
/* ZPP2 指针协议                                                               */
/* ========================================================================== */

function pointer(overrides = {}) {
  return {
    sequence: 1,
    time: 10,
    pointer: 1,
    output: 1,
    epoch: 1,
    x: 100n,
    y: 200n,
    dx: 1n,
    dy: 2n,
    wheelX: 0n,
    wheelY: 0n,
    buttons: 0,
    ...overrides,
  };
}

/* 连续移动合并：保留末坐标/时间、增量精确求和、序号在合并后连续分配。 */
{
  assert.equal(Zpp2Protocol, "ZPP2");
  const queue = new PointerEventQueue();
  assert.equal(queue.config.events, 4096);
  assert.equal(queue.config.pointers, 32);

  const mergedPush = queue.pushBatch([
    pointer({ sequence: 1, time: 10, x: 10n, y: 200n, dx: 1n, dy: 2n }),
    pointer({ sequence: 2, time: 20, x: 20n, y: 220n, dx: 3n, dy: 4n }),
    pointer({ sequence: 3, time: 30, x: 30n, y: 230n, dx: -1n, dy: 1n }),
  ]);
  assert.deepEqual(mergedPush, { status: Zpp2Status.Ok, accepted: 3 });
  assert.equal(queue.queuedCount, 1);
  const firstRead = queue.read(10);
  assert.equal(firstRead.status, Zpp2Status.Ok);
  assert.equal(firstRead.events.length, 1);
  const merged = firstRead.events[0];
  assert.equal(merged.sequence, 1);
  assert.equal(merged.time, 30);
  assert.equal(merged.x, 30n);
  assert.equal(merged.y, 230n);
  assert.equal(merged.dx, 3n);
  assert.equal(merged.dy, 7n);
  assert.equal(merged.wheelX, 0n);
  assert.equal(merged.wheelY, 0n);
  assert.equal(merged.buttons, 0);
  const snap = queue.snapshot();
  assert.equal(snap.status, Zpp2Status.Ok);
  assert.equal(snap.sequence, 1);
  assert.equal(snap.active.length, 1);
  assert.deepEqual(snap.active[0], merged);

  const boundaryPush = queue.pushBatch([
    pointer({ sequence: 4, time: 40, x: 40n, y: 240n, dx: 5n, dy: 0n, buttons: 0 }),
    pointer({ sequence: 5, time: 50, x: 50n, y: 240n, dx: 1n, dy: 0n, buttons: 1 }),
    pointer({ sequence: 6, time: 60, x: 60n, y: 240n, dx: 2n, dy: 1n, buttons: 1 }),
    pointer({ sequence: 7, time: 70, x: 70n, y: 241n, dx: 3n, dy: 1n, buttons: 1 }),
  ]);
  assert.deepEqual(boundaryPush, { status: Zpp2Status.Ok, accepted: 4 });
  const boundaryRead = queue.read(10);
  assert.equal(boundaryRead.events.length, 3);
  assert.deepEqual(boundaryRead.events.map((event) => event.sequence), [2, 3, 4]);
  assert.equal(boundaryRead.events[0].time, 40);
  assert.equal(boundaryRead.events[1].buttons, 1);
  assert.equal(boundaryRead.events[1].x, 50n);
  assert.equal(boundaryRead.events[1].dx, 1n);
  assert.equal(boundaryRead.events[2].time, 70);
  assert.equal(boundaryRead.events[2].x, 70n);
  assert.equal(boundaryRead.events[2].y, 241n);
  assert.equal(boundaryRead.events[2].dx, 5n);
  assert.equal(boundaryRead.events[2].dy, 2n);
  assert.equal(queue.snapshot().sequence, 4);
}

/* 不合并边界：按键变化、屏代变化、输出变化、指针变化、滚轮与重定位。 */
{
  const queue = new PointerEventQueue({ pointers: 4 });
  const pushed = queue.pushBatch([
    pointer({ sequence: 1, time: 10, pointer: 1, epoch: 1, x: 10n, dx: 1n, dy: 0n }),
    pointer({ sequence: 2, time: 20, pointer: 1, epoch: 1, x: 20n, dx: 2n, dy: 0n }),
    pointer({ sequence: 3, time: 30, pointer: 1, epoch: 2, x: 5n, dx: 0n, dy: 0n }),
    pointer({ sequence: 4, time: 40, pointer: 1, epoch: 2, x: 15n, dx: 5n, dy: 0n }),
    pointer({ sequence: 5, time: 50, pointer: 1, epoch: 2, x: 25n, dx: 6n, dy: 0n }),
    pointer({ sequence: 6, time: 60, pointer: 1, output: 2, epoch: 2, x: 1n, dx: 0n, dy: 0n }),
    pointer({ sequence: 7, time: 70, pointer: 1, output: 2, epoch: 2, x: 2n, dx: 1n, dy: 0n }),
    pointer({ sequence: 8, time: 80, pointer: 2, output: 2, epoch: 2, x: 3n, dx: 1n, dy: 0n }),
    pointer({ sequence: 9, time: 90, pointer: 2, output: 2, epoch: 2, x: 4n, dx: 2n, dy: 0n }),
    pointer({ sequence: 10, time: 100, pointer: 2, output: 2, epoch: 2, x: 4n, dx: 0n, dy: 0n, wheelX: -3n, wheelY: 2n }),
    pointer({ sequence: 11, time: 110, pointer: 2, output: 2, epoch: 2, x: 4n, dx: 0n, dy: 0n }),
    pointer({ sequence: 12, time: 120, pointer: 2, output: 2, epoch: 2, x: 4n, dx: 0n, dy: 1n }),
  ]);
  assert.deepEqual(pushed, { status: Zpp2Status.Ok, accepted: 12 });
  const events = queue.read(20).events;
  assert.equal(events.length, 8);
  assert.deepEqual(events.map((event) => event.sequence), [1, 2, 3, 4, 5, 6, 7, 8]);

  assert.equal(events[0].time, 20);
  assert.equal(events[0].x, 20n);
  assert.equal(events[0].dx, 3n);
  assert.equal(events[1].epoch, 2);
  assert.equal(events[1].time, 30);
  assert.equal(events[1].x, 5n);
  assert.equal(events[2].time, 50);
  assert.equal(events[2].x, 25n);
  assert.equal(events[2].dx, 11n);
  assert.equal(events[3].output, 2);
  assert.equal(events[3].time, 60);
  assert.equal(events[3].x, 1n);
  assert.equal(events[4].time, 70);
  assert.equal(events[4].dx, 1n);
  assert.equal(events[5].pointer, 2);
  assert.equal(events[5].time, 90);
  assert.equal(events[5].x, 4n);
  assert.equal(events[5].dx, 3n);
  assert.equal(events[6].wheelX, -3n);
  assert.equal(events[6].wheelY, 2n);
  assert.equal(events[7].time, 120);
  assert.equal(events[7].dy, 1n);

  const snap = queue.snapshot();
  assert.equal(snap.sequence, 8);
  assert.deepEqual(snap.active.map((event) => event.pointer), [1, 2]);
  assert.equal(snap.active[0].output, 2);
  assert.equal(snap.active[1].time, 120);
  assert.equal(snap.active[1].wheelX, 0n);
}

/* 增量溢出显式 OVERFLOW，且不破坏既有待交付事件或推进源序号。 */
{
  const queue = new PointerEventQueue();
  const max = (1n << 63n) - 1n;
  assert.deepEqual(queue.pushBatch([pointer({ sequence: 1, time: 10, dx: max, dy: 1n })]), { status: Zpp2Status.Ok, accepted: 1 });
  const overflow = queue.pushBatch([pointer({ sequence: 2, time: 20, x: 2n, dx: 1n, dy: 0n })]);
  assert.deepEqual(overflow, { status: Zpp2Status.Overflow, accepted: 0 });
  const kept = queue.read(1);
  assert.equal(kept.events.length, 1);
  assert.equal(kept.events[0].dx, max);
  assert.equal(kept.events[0].time, 10);
  assert.deepEqual(queue.pushBatch([pointer({ sequence: 2, time: 20, x: 2n, dx: 1n, dy: 0n })]), { status: Zpp2Status.Ok, accepted: 1 });
  assert.equal(queue.read(1).events[0].sequence, 2);
}

/* 指针配置、字段范围与活动指针数量。 */
{
  const queue = new PointerEventQueue({ pointers: 40 });
  assert.deepEqual(queue.pushBatch([pointer({ sequence: 1, time: 0, pointer: 40 })]), { status: Zpp2Status.Ok, accepted: 1 });
  queue.read(1);
  for (const input of [
    pointer({ sequence: 2, time: 1, pointer: 0 }),
    pointer({ sequence: 2, time: 1, pointer: 41 }),
    pointer({ sequence: 2, time: 1, output: 0 }),
    pointer({ sequence: 2, time: 1, epoch: 0 }),
    pointer({ sequence: 2, time: 1, x: 1n << 63n }),
    pointer({ sequence: 2, time: 1, wheelY: -(1n << 63n) - 1n }),
    pointer({ sequence: 2, time: 1, buttons: -1 }),
    pointer({ sequence: 2, time: 1, dx: 1.5 }),
    pointer({ sequence: 2, time: -1 }),
    pointer({ sequence: 1, time: 5 }),
  ]) {
    assert.equal(queue.pushBatch([input]).status, Zpp2Status.Invalid);
  }
  const q32 = new PointerEventQueue();
  assert.equal(q32.pushBatch([pointer({ sequence: 1, time: 0, pointer: 33 })]).status, Zpp2Status.Invalid);
  assert.throws(() => new PointerEventQueue({ events: 0 }), RangeError);
  assert.throws(() => new PointerEventQueue({ pointers: 0 }), RangeError);

  const timeQueue = new PointerEventQueue();
  assert.equal(timeQueue.pushBatch([pointer({ sequence: 1, time: 20 })]).status, Zpp2Status.Ok);
  assert.equal(timeQueue.pushBatch([pointer({ sequence: 2, time: 10 })]).status, Zpp2Status.Invalid);
}

/* 大于 4096 事件队列、容量可配置、队满背压与溢出恢复。 */
{
  const big = new PointerEventQueue({ events: 6000 });
  const batch = [];
  for (let index = 0; index < 6000; index += 1) {
    batch.push(pointer({
      sequence: index + 1,
      time: index,
      x: BigInt(index),
      y: BigInt(index),
      dx: 0n,
      dy: 0n,
      wheelX: 1n,
      wheelY: 0n,
    }));
  }
  assert.deepEqual(big.pushBatch(batch), { status: Zpp2Status.Ok, accepted: 6000 });
  assert.equal(big.queuedCount, 6000);
  const first = big.read(4096);
  assert.equal(first.status, Zpp2Status.Ok);
  assert.equal(first.events.length, 4096);
  assert.equal(first.events[0].sequence, 1);
  assert.equal(first.events[4095].sequence, 4096);
  const second = big.read(5000);
  assert.equal(second.events.length, 1904);
  assert.equal(second.events[0].sequence, 4097);
  assert.equal(second.events[1903].sequence, 6000);
  assert.deepEqual(big.read(10), { status: Zpp2Status.Again, events: [] });

  const small = new PointerEventQueue({ events: 2 });
  const mixed = [
    pointer({ sequence: 1, time: 10, buttons: 0 }),
    pointer({ sequence: 2, time: 20, buttons: 1 }),
    pointer({ sequence: 3, time: 30, buttons: 2 }),
  ];
  assert.deepEqual(small.pushBatch(mixed), { status: Zpp2Status.Again, accepted: 2 });
  assert.equal(small.queuedCount, 2);
  assert.deepEqual(small.read(2).events.map((event) => event.sequence), [1, 2]);
  assert.deepEqual(small.pushBatch([mixed[2]]), { status: Zpp2Status.Ok, accepted: 1 });

  const explicit = new PointerEventQueue();
  explicit.pushBatch([pointer({ sequence: 1, time: 10 })]);
  explicit.pushBatch([pointer({ sequence: 2, time: 20, x: 2n })]);
  assert.equal(explicit.queuedCount, 1);
  assert.deepEqual(explicit.reportOverflow(), { status: Zpp2Status.Overflow });
  assert.deepEqual(explicit.read(10), { status: Zpp2Status.Overflow, events: [] });
  assert.equal(explicit.pushBatch([pointer({ sequence: 3, time: 30 })]).status, Zpp2Status.Overflow);
  const snap = explicit.snapshot();
  assert.equal(snap.status, Zpp2Status.Ok);
  assert.equal(snap.sequence, 1);
  assert.equal(snap.active.length, 1);
  assert.equal(snap.active[0].x, 2n);
  assert.deepEqual(explicit.read(10), { status: Zpp2Status.Again, events: [] });
  assert.deepEqual(explicit.pushBatch([pointer({ sequence: 4, time: 40, x: 9n })]), { status: Zpp2Status.Ok, accepted: 1 });
  assert.equal(explicit.read(10).events[0].sequence, 2);

  const gap = new PointerEventQueue();
  assert.equal(gap.pushBatch([pointer({ sequence: 1, time: 1 })]).status, Zpp2Status.Ok);
  assert.deepEqual(gap.pushBatch([pointer({ sequence: 3, time: 2, x: 5n })]), { status: Zpp2Status.Overflow, accepted: 0 });
  assert.deepEqual(gap.read(1), { status: Zpp2Status.Overflow, events: [] });
  assert.equal(gap.snapshot().sequence, 1);
  assert.equal(gap.pushBatch([pointer({ sequence: 4, time: 4 })]).status, Zpp2Status.Ok);
  assert.equal(gap.read(1).events[0].sequence, 2);
}

/* 指针线格式 12 字编解码与边界值。 */
{
  const event = {
    sequence: 7,
    time: 1234567890123,
    pointer: 3,
    output: 2,
    epoch: 5,
    x: -123456789012345n,
    y: (1n << 63n) - 1n,
    dx: -(1n << 63n),
    dy: 42n,
    wheelX: -7n,
    wheelY: 8n,
    buttons: 5,
  };
  const bytes = serializePointerEvent(event);
  assert.equal(bytes.length, 96);
  const view = new DataView(bytes.buffer);
  assert.equal(view.getBigInt64(40, true), event.x);
  assert.equal(view.getBigUint64(88, true), 5n);
  assert.deepEqual(parsePointerEvent(bytes), { status: Zpp2Status.Ok, event });
  assert.equal(parsePointerEvent(bytes.slice(0, 95)).status, Zpp2Status.Invalid);
  const extra = new Uint8Array(97);
  extra.set(bytes);
  assert.equal(parsePointerEvent(extra).status, Zpp2Status.Invalid);
  const badPointer = bytes.slice();
  new DataView(badPointer.buffer).setBigUint64(16, 0n, true);
  assert.equal(parsePointerEvent(badPointer).status, Zpp2Status.Invalid);
  const huge = bytes.slice();
  new DataView(huge.buffer).setBigUint64(8, 0xffffffffffffffffn, true);
  assert.equal(parsePointerEvent(huge).status, Zpp2Status.Overflow);
  assert.throws(() => serializePointerEvent({ ...event, x: 1n << 63n }), RangeError);
}

console.log("display-input-protocol: ZDP2/ZKP2/ZPP2 reference cores ok");
