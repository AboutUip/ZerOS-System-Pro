// Read-only views of the terminal's published grid and physical keyboard transport.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// A production bundle has no source-module URLs. Pair the debug surface of
// the disposable guest with the machine layout used to build the page.
export function bundleGridExpression() {
  const machine = fs.readFileSync(new URL('../ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts', import.meta.url), 'utf8');
  const layout = Object.fromEntries([
    'BitsPerByte', 'SupervisorOriginBits', 'ConsoleArenaOriginBits', 'ConsoleArenaEndBits',
    'ConsoleHeaderBits', 'ConsoleRowHeaderBits', 'ConsoleCellBits', 'ConsoleAttrBits',
  ].map(name => {
    const match = new RegExp(`export const ${name} = (\\d+);`, 'u').exec(machine);
    assert.ok(match, `missing MachineLayout field ${name}`);
    return [name, Number(match[1])];
  }));
  return `(${inspectGrid})(0, null, ${JSON.stringify({ layout })})`;
}

export async function inspectGrid(slot, cell = null, { profile = false, reimport = false, layout = null } = {}) {
  const started = profile ? performance.now() : 0;
  const reads = [];
  let modulesMs = null;
  const result = value => profile ? { value, modulesMs, reads, pageMs: performance.now() - started } : value;
  if (!globalThis.__zerosBoot?.some(mark => mark.Name === 'boot')) return null;
  if (!Number.isSafeInteger(slot) || slot < 0) return result(null);
  // Cache only the module handles in this document, never a guest address,
  // layout derived from guest RAM, row, or cell. CDP serializes this function
  // afresh for each call; a cache on the function object would not survive.
  let readKernel;
  if (layout !== null) {
    // Dist has no source-module URLs. The caller supplies the matching layout;
    // only the existing, opt-in debug surface can provide the bytes.
    const debug = globalThis.ZerOSDebug;
    if (typeof debug?.kernelRead !== 'function') return result(null);
    readKernel = debug.kernelRead.bind(debug);
  } else {
    const moduleKey = Symbol.for('zeros.terminal-observer.module-handles');
    let modules = reimport ? undefined : globalThis[moduleKey];
    if (!modules) {
      const url = performance.getEntriesByType('resource').find(entry => entry.name.includes('/Motherboard/Bootstrap/Motherboard.ts'))?.name;
      if (!url) return result(null);
      modules = (async () => {
        const page = (await import(url)).ZerOS.Hardware.Motherboard.Motherboard;
        const layout = (await import(new URL('../../Machine/MachineLayout.generated.ts', url))).ZerOS.Hardware.Machine;
        return { page, layout };
      })();
      if (!reimport) globalThis[moduleKey] = modules;
    }
    const handles = await modules.catch(error => {
      if (globalThis[moduleKey] === modules) delete globalThis[moduleKey];
      throw error;
    });
    layout = handles.layout;
    readKernel = handles.page.ReadKernel.bind(handles.page);
  }
  if (profile) modulesMs = performance.now() - started;
  const perByte = layout.BitsPerByte;
  const arenaStart = layout.ConsoleArenaOriginBits / perByte;
  const arenaEnd = layout.ConsoleArenaEndBits / perByte;
  const wordBytes = 8;
  const headerBytes = layout.ConsoleHeaderBits / perByte;
  const rowHeaderBytes = layout.ConsoleRowHeaderBits / perByte;
  const cellBytes = layout.ConsoleCellBits / perByte;
  const attrBytes = layout.ConsoleAttrBits / perByte;
  const inArena = (address, length) => Number.isSafeInteger(address) && address % wordBytes === 0
    && Number.isSafeInteger(length) && length > 0 && address >= arenaStart && length <= arenaEnd - address;
  // Published pointers and pitches are bytes. ReadKernel still takes a physical bit address.
  const readBytes = (byteAddress, length) => readKernel(byteAddress * perByte, length);
  const read = async (at, length, stage) => {
    const before = profile ? performance.now() : 0;
    const bytes = await readBytes(at, length);
    if (profile) reads.push({ stage, bytes: length, ms: performance.now() - before });
    if (bytes.byteLength !== length) return null;
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  };
  const word = (view, i) => Number(view.getBigUint64(i * wordBytes, true));
  const directory = await read(layout.SupervisorOriginBits / perByte + 1680, 16, 'directory');
  if (!directory) return result(null);
  const table = word(directory, 0), slots = word(directory, 1);
  if (slot >= slots || !inArena(table, slots * wordBytes)) return result(null);
  const entry = await read(table + slot * wordBytes, wordBytes, 'slot');
  if (!entry) return result(null);
  const base = word(entry, 0);
  if (!inArena(base, headerBytes)) return result(null);
  const header = await read(base, 48, 'header');
  if (!header || word(header, 0) !== 0x434f4e31) return result(null);
  const cols = word(header, 1), cap = word(header, 2), rows = word(header, 3);
  const first = word(header, 4), stride = word(header, 5);
  const start = base + headerBytes;
  const expectedStride = Math.ceil((rowHeaderBytes + cols * (cellBytes + attrBytes)) / wordBytes) * wordBytes;
  if (!cols || !cap || !rows || rows > cap || first >= cap || stride !== expectedStride
      || !inArena(start, cap * stride) || (base < table + slots * wordBytes && table < start + cap * stride)) return result(null);
  if (cell !== null) {
    const [row, col] = cell;
    if (!Number.isSafeInteger(row) || !Number.isSafeInteger(col) || row < 0 || row >= rows || col < 0 || col >= cols) return result(null);
    const rowAt = start + ((first + row) % cap) * stride;
    const data = await read(rowAt, rowHeaderBytes + cellBytes * (col + 1), 'row');
    if (!data) return result(null);
    const used = data.getUint32(0, true);
    if (used > cols) return result(null);
    return result(col >= used ? 32 : data.getUint32(rowHeaderBytes + cellBytes * col, true));
  }
  // Read only the rows the display exposes, never the history or owner fields.
  const bytes = new Uint8Array(rows * stride);
  const firstRunBytes = Math.min(cap - first, rows) * stride;
  for (const [from, offset, count] of [[first * stride, 0, firstRunBytes], [0, firstRunBytes, bytes.length - firstRunBytes]]) {
    for (let i = 0; i < count; i += 49152) {
      const length = Math.min(49152, count - i);
      const part = await readBytes(start + from + i, length);
      if (part.byteLength !== length) return null;
      bytes.set(part, offset + i);
    }
  }
  const after = await read(base, 48);
  if (!after || Array.from({ length: 6 }, (_, i) => word(header, i) !== word(after, i)).some(Boolean)) return null;
  const view = new DataView(bytes.buffer);
  const lines = [];
  for (let y = 0; y < rows; y++) {
    const at = y * stride;
    const len = Math.min(cols, view.getUint32(at, true));
    let line = '';
    for (let x = 0; x < len; x++) {
      const code = view.getUint32(at + rowHeaderBytes + cellBytes * x, true);
      if (code > 0 && code <= 0x10ffff) line += String.fromCodePoint(code);
    }
    lines.push(line.trimEnd());
  }
  return { cols, rows, lines, text: lines.join('\n').trimEnd() };
}

export async function inspectKeyboard() {
  const resources = performance.getEntriesByType('resource');
  const url = resources.find(entry => entry.name.includes('/Motherboard/Bootstrap/Motherboard.ts'))?.name;
  // Vite serves Display as its root. The publisher can therefore be at
  // /Host/PublishKeyboard.ts or at the absolute /@fs/.../Display/Host URL.
  const publisher = resources.find(entry => new URL(entry.name).pathname.endsWith('/Host/PublishKeyboard.ts'))?.name;
  if (!url || !publisher) throw new Error('keyboard observation requires the source host');
  const page = (await import(url)).ZerOS.Hardware.Motherboard.Motherboard;
  const bus = (await import(new URL('../../DeviceBus/Config/DeviceBusLayout.ts', url))).ZerOS.Hardware.DeviceBus;
  const stats = (await import(publisher)).ZerOS.Hardware.Display.keyboardProtocolStats();
  const table = bus.DeviceBusSlotByte;
  const bytes = await page.ReadKernel(bus.DeviceBusBaseBit, table.TableBase + table.Stride * bus.DeviceBusMaxSlots);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const field = (at, offset) => decoder.decode(bytes.subarray(at + offset, at + offset + table.StringBytes)).split('\0', 1)[0];
  const word = (data, offset) => Number(data.getBigUint64(offset, true));
  if (view.getBigUint64(0, true) !== bus.DeviceBusMagic) throw new Error('DeviceBus unavailable');
  for (let slot = 0; slot < bus.DeviceBusMaxSlots; slot++) {
    const at = table.TableBase + slot * table.Stride;
    if (word(view, at + table.State) !== bus.DeviceBusState.Present || !(word(view, at + table.ResourceMask) & 1)
        || field(at, table.ClassName) !== 'input.keyboard' || field(at, table.Protocol) !== 'ZKP2') continue;
    const ring = bus.DeviceBusMailboxBit;
    const readback = await page.ReadKernel(bus.DeviceBusBaseBit + ring.Base + slot * ring.SlotStride, 32);
    const counters = new DataView(readback.buffer, readback.byteOffset, readback.byteLength);
    const generation = view.getBigUint64(at + table.Generation, true);
    if (generation !== counters.getBigUint64(ring.Generation / 8, true)) throw new Error('keyboard mailbox changed generation');
    return {
      slot, generation: String(generation), producer: word(counters, ring.Producer / 8), consumer: word(counters, ring.Consumer / 8),
      overflow: word(counters, ring.Overflow / 8), hostOverflow: stats.overflow,
      invalid: stats.rejected - stats.overflow,
    };
  }
  throw new Error('live ZKP2 DeviceBus keyboard not found');
}

function installClipboard() {
  let text = '';
  let reads = 0;
  let writes = 0;
  let denyRead = false;
  let denyWrite = false;
  let held = null;
  let pending = null;
  let unexpectedNative = 0;
  let guarded = false;
  let permission = 'granted';
  function pause(op) {
    if (held !== op) return;
    held = null;
    return new Promise(resolve => { pending = { op, resolve }; });
  }
  const api = Object.freeze({
    async readText() {
      reads++;
      if (denyRead) throw new DOMException('isolated clipboard denied', 'NotAllowedError');
      const snapshot = text;
      await pause('read');
      return snapshot;
    },
    async writeText(value) {
      writes++;
      if (denyWrite) throw new DOMException('isolated clipboard denied', 'NotAllowedError');
      await pause('write');
      text = String(value);
    },
  });
  Object.defineProperty(navigator, 'clipboard', { value:api });
  // This isolated provider serves only fixture data. No system permission changes.
  const query = navigator.permissions.query.bind(navigator.permissions);
  Object.defineProperty(navigator.permissions, 'query', { value: async descriptor => {
    if (descriptor.name === 'clipboard-read') return { state:permission };
    return query(descriptor);
  } });
  Object.defineProperty(globalThis, '__terminalClipboardFixture', { value:Object.freeze({
    ready: () => navigator.clipboard === api,
    set(value) { text = value; },
    denyRead(value) { denyRead = value; },
    denyWrite(value) { denyWrite = value; },
    permission(value) { permission = value; },
    value: () => text,
    hold(op) {
      if (held !== null || pending !== null || !['read', 'write'].includes(op)) throw new Error('invalid clipboard hold');
      held = op;
    },
    pending: () => pending?.op ?? null,
    release() {
      if (pending === null) throw new Error('no pending synthetic clipboard call');
      const call = pending;
      pending = null;
      call.resolve();
    },
    guardNative() {
      if (guarded) return;
      guarded = true;
      // Prevent Chrome's native clipboard actions during synthetic-key tests.
      // ZKP2 still sees the key, and ZCB1 can read the in-memory provider.
      window.addEventListener('keydown', event => {
        if (!(event.ctrlKey || event.metaKey) || !['KeyC', 'KeyV', 'KeyX'].includes(event.code)) return;
        event.preventDefault();
      }, true);
      for (const type of ['copy', 'cut', 'paste']) window.addEventListener(type, event => {
        unexpectedNative++;
        event.preventDefault();
        event.stopImmediatePropagation();
      }, true);
    },
    unexpectedNative: () => unexpectedNative,
    stats: () => ({reads, writes}),
  }) });
}

export async function prepareClipboard(send, evaluate) {
  // Applies on every document, including reboots. No fallback to the platform API.
  await send('Page.addScriptToEvaluateOnNewDocument', { source:`(${installClipboard})()` });
  return {
    ready: () => evaluate('globalThis.__terminalClipboardFixture?.ready() === true'),
    set: value => evaluate(`globalThis.__terminalClipboardFixture.set(${JSON.stringify(value)})`),
    denyRead: value => evaluate(`globalThis.__terminalClipboardFixture.denyRead(${JSON.stringify(value)})`),
    denyWrite: value => evaluate(`globalThis.__terminalClipboardFixture.denyWrite(${JSON.stringify(value)})`),
    permission: value => evaluate(`globalThis.__terminalClipboardFixture.permission(${JSON.stringify(value)})`),
    value: () => evaluate('globalThis.__terminalClipboardFixture.value()'),
    hold: op => evaluate(`globalThis.__terminalClipboardFixture.hold(${JSON.stringify(op)})`),
    pending: () => evaluate('globalThis.__terminalClipboardFixture.pending()'),
    async waitPending(op, timeout = 10000) {
      const until = performance.now() + timeout;
      do {
        if (await evaluate('globalThis.__terminalClipboardFixture.pending()') === op) return;
        await delay(15);
      } while (performance.now() < until);
      assert.fail(`no pending clipboard ${op}`);
    },
    release: () => evaluate('globalThis.__terminalClipboardFixture.release()'),
    guardNative: () => evaluate('globalThis.__terminalClipboardFixture.guardNative()'),
    unexpectedNative: () => evaluate('globalThis.__terminalClipboardFixture.unexpectedNative()'),
    stats: () => evaluate('globalThis.__terminalClipboardFixture.stats()'),
    canvasOnly: () => evaluate(`(() => {
      const c = document.body.firstChild;
      return document.body.childNodes.length === 1 && c instanceof HTMLCanvasElement &&
        c.childNodes.length === 0 && !document.body.shadowRoot && !c.shadowRoot;
    })()`),
  };
}

export async function displayedDifference(a, b, ignoreCaret = false) {
  async function pixels(encoded) {
    const data = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([data], {type:'image/png'}));
    const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
    try {
      ctx.drawImage(bitmap, 0, 0);
      const height = bitmap.height - (ignoreCaret ? 2 : 0);
      return { width: bitmap.width, height, data: new Uint32Array(ctx.getImageData(0, 0, bitmap.width, height).data.buffer) };
    } finally {
      bitmap.close();
    }
  }
  const [before, after] = await Promise.all([pixels(a), pixels(b)]);
  if (before.width !== after.width || before.height !== after.height) throw new Error('display dimensions changed during presentation check');
  let changed = 0;
  for (let i = 0; i < before.data.length; i++) if (before.data[i] !== after.data[i]) changed++;
  return changed;
}

export function browserFrames(send, evaluate) {
  const frame = async () => {
    await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve(1)))))');
    return (await send('Page.captureScreenshot', {format:'png'})).data;
  };
  async function waitFrameChange(previous, ms = 12000) {
    const until = Date.now() + ms;
    do {
      const current = await frame();
      if (previous !== current) {
        const changed = await evaluate(`(${displayedDifference})(${JSON.stringify(previous)},${JSON.stringify(current)})`);
        if (changed > 400) return current; // Cursor blink alone cannot meet this threshold.
      }
      await delay(30);
    } while (Date.now() < until);
    throw new Error('expected a new composited terminal frame, beyond cursor blink');
  }
  return { frame, waitFrameChange };
}

export async function waitForBundleShell(root, { key, text }) {
  // The service spawn record is earlier than the first prompt. Use an
  // idempotent command to prove that the shell is taking terminal input.
  const marker = path.join(root, 'tmp/bundle-shell-ready');
  fs.rmSync(marker, {force:true});
  const limit = Date.now() + 30000;
  do {
    await key('c', 'KeyC', 2);
    await text('echo console-ready > /tmp/bundle-shell-ready\n');
    const attempt = Date.now() + 2000;
    do {
      if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === 'console-ready\n') return;
      await delay(50);
    } while (Date.now() < attempt);
  } while (Date.now() < limit);
  throw new Error('bundled console service did not execute the readiness command');
}
