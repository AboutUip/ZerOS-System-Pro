/**
 * L48 regression: dynamic console slots and per-slot screen regions; the old
 * fixed 8 consoles / 3,000,000-bit stride / 8 KiB output ring / 160×48 geometry
 * / 128-row scrollback limits leave the main path.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const consoleSource = read("ZerOS-PRO/Kernel/Fs/console.obr");
const consoleHeader = read("ZerOS-PRO/Kernel/Fs/console.mr");
const scrollSource = read("ZerOS-PRO/Kernel/Fs/conscroll.obr");
const scrollHeader = read("ZerOS-PRO/Kernel/Fs/conscroll.mr");
const bench = read("ZerOS-PRO/Kernel/Test/bench.obr");
const machine = read("ZerOS-PRO/Kernel/Mm/machine.mr");
const spec = JSON.parse(read("ZerOS-PRO/Hardware/Machine/MachineSpec.json"));
const generator = read("Toolchain/gen-machine-layout.mjs");

/* Old fixed caps and geometry must not return. */
assert.ok(!consoleHeader.includes("ConsoleCapacity"), "console.mr has no fixed ConsoleCapacity");
assert.ok(!consoleHeader.includes("ConStride"), "console.mr has no fixed ConStride");
assert.ok(!consoleSource.includes("ConsoleCapacity"), "console.obr has no fixed 8-slot table");
assert.ok(!consoleSource.includes("ConStride"), "console.obr has no fixed per-slot stride");
assert.ok(!consoleSource.includes("ConsoleOutCap"), "console.obr has no fixed 8192 output ring");
assert.ok(!consoleSource.includes("ConsoleRowScratchWords"), "console.obr has no fixed 8192-word scratch");
assert.ok(!consoleSource.includes("MachineConsoleCols"), "console.obr has no fixed 160 columns");
assert.ok(!consoleSource.includes("MachineConsoleRows"), "console.obr has no fixed 48 rows");
assert.ok(!scrollSource.includes("conScrollBind("), "legacy fixed 160x128 scroll binding retired");
assert.ok(!scrollSource.includes("const long ConScrollCap = 128L"), "scrollback has no fixed 128 rows");
assert.ok(!bench.includes("new array[long](8)"), "bench has no fixed 8 console probe array");

/* Dynamic slot registry + arena allocator + host-visible slot table mailbox. */
assert.ok(consoleSource.includes("class ConsoleArenaState"));
assert.ok(consoleSource.includes("new array[ConsoleSlot](ConsoleInitialSlots)"));
assert.match(consoleSource, /deRfun consoleArenaAlloc\(long needBytes\): long/);
assert.match(consoleSource, /deRfun consoleArenaFree\(long base, long bytesIn\): void/);
assert.match(consoleSource, /deRfun consoleTableEnsure\(long need\): long/);
assert.match(consoleSource, /deRfun consoleTablePut\(long slot, long base\): void/);
assert.match(consoleSource, /deRfun consoleCapacity\(\): long/);
assert.match(consoleSource, /deRfun consoleReserve\(long need\): long/);
assert.ok(consoleSource.includes("consoleMailbox(1680L)"));
assert.ok(consoleSource.includes("consoleMailbox(1688L)"));
assert.ok(consoleSource.includes("consoleTablePut(consoleRoute(-1L), newBase)"));
assert.ok(consoleHeader.includes("deRfun consoleCapacity(): long;"));
assert.ok(consoleHeader.includes("deRfun consoleReserve(long need): long;"));

/* Dynamic log ring, per-slot screen and bounded-by-arena log history. */
assert.ok(consoleSource.includes("new array[long](ConsoleInitialOut)"));
assert.ok(consoleSource.includes("deRfun consoleGrowOut(ConsoleSlot view, long need): long"));
assert.ok(consoleSource.includes("consoleGrowOut(ring[slot], ring[slot].count + 1L)"));
assert.ok(consoleSource.includes("consoleGrowOut(view, view.count + count)"));
assert.ok(consoleSource.includes("deRfun consoleGrowScroll(ConsoleSlot view): long"));
assert.ok(consoleSource.includes("consoleGrowScroll(view)"));
assert.ok(consoleSource.includes("conScrollResizeBase("));
assert.ok(consoleSource.includes("consoleRegionNeed("));
assert.ok(consoleSource.includes("consoleRowBytes("));
assert.ok(scrollSource.includes("conScrollResizeBase"));
assert.ok(scrollSource.includes("ConScrollBaseAt"));
assert.ok(!scrollHeader.includes("128L"));
assert.ok(!consoleHeader.includes("ConsoleOutCap"));

/* ConsoleFit / AdaptSize clamp to actual arena memory, not 160x48. */
assert.ok(consoleSource.includes("consoleArenaAvailable("));
assert.ok(consoleSource.includes("deRfun consoleAdaptSize(long oldCols, long oldRows, long newCols, long newRows): void"));
assert.ok(consoleSource.includes("consoleCopyRowWidth("));
assert.ok(consoleSource.includes("consoleScratch(1L + len * 2L)"));
/* G3-R regression: returning to an earlier column width must not resurrect a
   stale scrollback header whose row stride no longer matches the layout that
   overwrote that memory. Every resize re-bind in consoleAdaptSize clears the
   scrollback view/count before rows are restored. */
const adaptStart = consoleSource.indexOf("deRfun consoleAdaptSize(");
const adaptEnd = consoleSource.indexOf("deRfun consoleClearGrid(");
assert.ok(adaptStart >= 0 && adaptEnd > adaptStart, "consoleAdaptSize body is present");
const adaptBody = consoleSource.slice(adaptStart, adaptEnd);
const bindMatches = [...adaptBody.matchAll(/conScrollBindLayout\(/g)];
assert.equal(bindMatches.length, 3, "consoleAdaptSize has initial, row-growth and column-change scroll binds");
for (const bind of bindMatches) {
  const after = adaptBody.slice(bind.index, bind.index + 900);
  assert.ok(after.includes("conScrollClear();"), "each console resize scroll bind clears stale scrollback state");
}

/* Capacity probe exercises >8 slots, >8192 ring, 400x120 geometry, >128 scroll. */
assert.ok(consoleSource.includes("deRfun consoleCapacityCheck(): long"));
assert.ok(consoleSource.includes("while (candidate < 16L && picked < 11L)"));
assert.ok(consoleSource.includes("long total = 12000L;"));
assert.ok(consoleSource.includes("consoleAdaptSize(wide.gridCols, wide.visibleRows, 400L, 120L)"));
assert.ok(consoleSource.includes("long steps = 400L;"));
assert.ok(consoleSource.includes("consoleOutCapacity() <= 8192L"));
assert.ok(consoleSource.includes("conScrollCapacity() <= 128L"));
assert.ok(bench.includes("if (mode == 9L) { return consoleCapacityCheck(); }"));
assert.ok(bench.includes("import console;"));

/* Dependent kernel tables follow consoleCapacity()/dynamic arrays instead of fixed 8. */
for (const file of [
  "ZerOS-PRO/Kernel/Sys/session.obr",
  "ZerOS-PRO/Kernel/Proc/terminals.obr",
  "ZerOS-PRO/Kernel/Fs/fd.obr",
  "ZerOS-PRO/Kernel/Fs/termtheme.obr",
  "ZerOS-PRO/Kernel/Fs/conline.obr",
  "ZerOS-PRO/Kernel/Fs/vfs/Node.obr",
  "ZerOS-PRO/Kernel/Fs/vfs/Init.obr",
  "ZerOS-PRO/Kernel/Sys/auth.obr",
]) {
  assert.ok(!read(file).includes("ConsoleCapacity"), `${file} has no fixed ConsoleCapacity`);
}
assert.ok(read("ZerOS-PRO/Kernel/Sys/session.obr").includes("sessionSlots(long need)"));
const auth = read('ZerOS-PRO/Kernel/Sys/auth.obr');
assert.match(auth, /pttyController\(.+?\) != procSid\(pid\)/);
assert.match(auth, /pttyGetFg\(.+?\) != procPgid\(pid\)/);
assert.ok(read("ZerOS-PRO/Kernel/Fs/fd.obr").includes("index >= consoleCapacity()"));
assert.ok(read("ZerOS-PRO/Kernel/Fs/vfs/Node.obr").includes("consoleCapacity() * 56L"));
assert.ok(read("ZerOS-PRO/Kernel/Fs/vfs/Init.obr").includes("consoleCapacity() * 56L"));
const theme = read("ZerOS-PRO/Kernel/Fs/termtheme.obr");
assert.match(theme, /consoleFit\(cols, rows, fitCols, fitRows\)/);
assert.doesNotMatch(theme, /TermBar|BarHotkey|barText\(/, 'the full console area is usable');
const routes = read('ZerOS-PRO/Kernel/Proc/terminals.obr');
assert.match(routes, /terminalRoutes\(long need\)/);
const owns = routes.slice(routes.indexOf('deRfun terminalOwns('), routes.indexOf('deRfun terminalShow('));
assert.match(owns, /consoleOwnerAt\(slot\) != pid/);
assert.match(owns, /route\.generation == procGeneration\(pid\)/);
for (const [field, getter] of [['uid','Uid'], ['uid','Euid'], ['gid','Gid'], ['gid','Egid']]) {
  assert.ok(owns.includes(`route.${field} == proc${getter}(pid)`), `registered ${field} checked against ${getter}`);
}
assert.match(owns, /procSid\(pid\) == pid/);
assert.match(read('ZerOS-PRO/Kernel/Drv/devicebus.obr'), /!terminalOwns\(owner\)/);
assert.match(routes, /slot >= consoleCapacity\(\)/);
const keyboard = read('ZerOS-PRO/Kernel/Fs/keyboard.obr');
const hub = read('ZerOS-PRO/Kernel/Drv/inputhub.obr');
assert.match(keyboard, /deviceChannelPump\(\)/);
assert.doesNotMatch(keyboard + consoleSource + consoleHeader,
  /keyFeedHid|composeRemove|composePreview|consoleInput\(|consoleControl\(|consoleWheel|consoleTakePointer|consoleScreenInput|consolePreviewEnabled|consoleTermios|consoleAlternate|consoleBroke|shellCap|procSignalJob|conScrollWheel/i);
assert.doesNotMatch(hub, /Input(Kbd|Pointer)Base(Bits|Bytes)|inputwire|hubAlignLegacy|inputHubFrameGet/);
for (const file of ['Fs/congrid', 'Fs/conline', 'Drv/inputhub', 'Drv/devicebus']) {
  const mod = read(`ZerOS-PRO/Kernel/${file}.obr`) + read(`ZerOS-PRO/Kernel/${file}.mr`);
  assert.doesNotMatch(mod, /conGridService|conlineService|deviceBusService|inputHubService/);
}
assert.match(consoleSource, /deviceChannelFocusChanged\(focus.visible, true\);\s*focus.visible = index;\s*deviceChannelFocusChanged\(index, true\);/);
assert.match(consoleSource, /deviceChannelOwnerChanged\(consoleRoute\(-1L\)\)/);
assert.match(consoleSource, /consoleGridLease\(long slot, long pid, boolean acquire\)/);
assert.match(consoleSource, /consoleCheckReader\(\): long \{ return -13L;/);
assert.ok(read("ZerOS-PRO/Kernel/Test/conscroll-check.obr").includes("conScrollBindLayout(Ring, 8L, 128L)"));

/* MachineSpec/layout generator retire fixed geometry/layout fields and expose the dynamic arena. */
assert.ok(!("cols" in spec.console) && !("rows" in spec.console));
for (const name of ["gridEnd", "commBase", "commStride", "attrBase", "attrEnd", "state", "head", "lineTable", "inputQueue"]) {
  for (const unit of ['Bits', 'Bytes']) assert.ok(!(`${name}${unit}` in spec.console), `MachineSpec.console.${name}${unit} retired`);
}
assert.ok(!("memSlots" in spec.kernel) && !("memCapBytes" in spec.kernel));
assert.ok(machine.includes("MachineConsoleArenaOriginBytes"));
assert.ok(machine.includes("MachineConsoleArenaBytes"));
assert.ok(machine.includes("MachineConsoleArenaEndBytes"));
for (const key of ["ConsoleCols", "ConsoleRows", "ConsoleGridEndBytes", "ConsoleCommBaseBytes", "ConsoleAttrBaseBytes", "GridBaseBytes", "GridEndBytes", "MemSlotTableOriginBytes", "MemBodiesEndBytes"]) {
  assert.ok(!machine.includes(`Machine${key}`), `machine.mr retires ${key}`);
}
assert.ok(generator.includes("consoleArenaOriginBits"));
assert.ok(generator.includes("consoleArenaBits"));
assert.ok(!generator.includes("consoleCols"));
assert.doesNotMatch(generator, /(?:consoleGridEnd|memSlotTableOrigin|memBodiesEnd)(?:Bits|Bytes)/);
const windowCheck = read("ZerOS-PRO/Hardware/Cpu/Test/KernelWindowCheck.ts");
assert.ok(windowCheck.includes("Machine.ConsoleArenaBits"));
assert.ok(windowCheck.includes("Machine.ConsoleArenaEndBits"));
assert.doesNotMatch(windowCheck, /Machine\.(?:GridEnd|MemBodiesEnd)(?:Bits|Bytes)/);

/* Verify the published table and layout contract in the product tree. */
assert.match(consoleSource, /memory::store64\(base, st.tableBase \+ slot \* 8L\)/);
assert.ok(windowCheck.includes('Machine.ConsoleArenaOriginBits'));
assert.ok(windowCheck.includes('consoleArenaEnd !== consoleArenaOrigin + consoleArenaBits'));
assert.ok(windowCheck.includes('windowLimit !== widen(Machine.ConsoleArenaEndBits)'));
assert.ok(windowCheck.includes('BigInt(windowLimit) > trap.TrapCtlBaseBits'));
assert.ok(windowCheck.includes('core3Origin < windowLimit'));
const arenaField = name => BigInt(machine.match(new RegExp(`const long MachineConsoleArena${name} = (\\d+)L;`))[1]);
const { derive, deriveTrapCtl } = await import('./gen-machine-layout.mjs');
const bus = derive(spec);
const bringup = JSON.parse(read('ZerOS-PRO/Hardware/Machine/BringupSpec.json'));
const trap = deriveTrapCtl(bringup, bus);
assert.equal(bus.consoleArenaEndBits, bus.windowLimitBits);
assert.ok(bus.consoleArenaOriginBits >= bus.vfsEndBits);
assert.ok(bus.windowLimitBits <= trap.absoluteBaseBytes * bus.bitsPerByte);
assert.ok((trap.absoluteBaseBytes + trap.totalBytes) * bus.bitsPerByte <= bus.supervisorSlotEndBits);
assert.throws(() => deriveTrapCtl(bringup, { ...bus, consoleArenaEndBits: trap.absoluteBaseBytes * bus.bitsPerByte + 64 }), /重叠/);
for (const part of ['Origin', '', 'End']) {
  const bits = bus[`consoleArena${part}Bits`];
  assert.equal(bits % bus.bitsPerByte, 0);
  assert.equal(arenaField(`${part}Bytes`), BigInt(bits / bus.bitsPerByte));
}
assert.equal(arenaField('OriginBytes') + arenaField('Bytes'), arenaField('EndBytes'));
assert.equal(arenaField('OriginBytes') % 8n, 0n);
assert.equal(arenaField('EndBytes') % 8n, 0n);

console.log("console-capacity: dynamic slots/arena/output ring/geometry/scrollback; old 8/160x48/128/8192 retired; benchGate(9) probe");
