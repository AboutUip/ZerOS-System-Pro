import assert from "node:assert/strict";

function words(...values) {
  const out = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => out.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), index * 8));
  return out;
}

function counted(bytes) {
  bytes = Buffer.from(bytes);
  return Buffer.concat([words(bytes.length), bytes]);
}

const start = 0x71000000n;

// A local Wire peer, not a Vim implementation. All editing and VT generation
// are performed by the unmodified application entry running through ZCP3.
export function bootVim(Runtime, executable, libraries, args, settings = {}) {
  const initial = Buffer.alloc(4096);
  const env = settings.env ?? [];
  words(args.length, start + 64n, env.length, env.length ? start + BigInt(64 + args.length * 16) : 0, start + 40n, 17, 18, 19).copy(initial);
  let tail = 64 + (args.length + env.length) * 16;
  [...args, ...env].forEach((arg, index) => {
    const bytes = Buffer.from(arg);
    words(start + BigInt(tail), bytes.length).copy(initial, 64 + index * 16);
    bytes.copy(initial, tail);
    tail += bytes.length;
  });
  assert.ok(tail <= initial.length);
  const files = new Map();
  let identity = 80;
  let clock = 1_000_000n;
  const create = (bytes, kind = 1, mode = 420) => ({ data: Buffer.from(bytes), kind, mode, id: ++identity, modified: clock++, uid: 1, gid: 1, dev: 19, nlink: 1 });
  files.set("/", create("", 2, 493));
  for (const name of settings.directories ?? []) files.set(name, create("", 2, 493));
  for (const [name, data] of Object.entries(settings.files ?? {})) {
    const file = create(data);
    const previous = settings.fileMeta?.[name];
    if (previous) {
      const { data: _, backing, ...metadata } = previous;
      Object.assign(file, metadata);
      identity = Math.max(identity, file.id);
    }
    files.set(name, file);
  }
  const handles = new Map();
  const input = (settings.input ?? []).map((x) => typeof x === "number" ? x : Buffer.from(x));
  const stdout = [];
  const stderr = [];
  const trace = [];
  const clipWrites = [];
  let clipInput = Buffer.alloc(0);
  let clipOutput = Buffer.alloc(0);
  let clip;
  let mode = 7;
  let rows = settings.rows ?? 12;
  let columns = settings.columns ?? 48;
  let fd = 30;
  let statusCode;
  let lastTag = 0n;
  const clipArena = 0x72000000n;
  const clipMemory = Buffer.alloc((settings.onJob ? 8 : 2) * 1024 * 1024);
  let shellBytes = 0;
  let mappedBytes = 0;
  let changed = false;
  let foreground = settings.background ? 1 : 51;
  let stop;
  let stops = 0;
  let crash = false;
  let readBytes = 0;
  let writtenBytes = 0;
  let peakStack = 0;
  let injected = false;
  let staging = false;
  let nonce = 0;
  let umask = settings.umask ?? 0o022;
  const runtime = new Runtime({
    extraMappings: [
      { kind: "ram", start, memory: initial, readable: true, writable: false, executable: false },
      { kind: "ram", start: clipArena, memory: clipMemory, readable: true, writable: true, executable: false },
    ],
    platform: {
      svc(bytes, sq, core) {
        if (settings.resources) peakStack = Math.max(peakStack, Number(installed.stackTop - core.getRegister(63)));
        const frame = Buffer.from(bytes);
        const [endpoint, generation, queue, tag, op, object, ip, ic, xp, xc, deadline, cq] = Array.from({ length: 12 }, (_, i) => frame.readBigUInt64LE(i * 8));
        assert.deepEqual([endpoint, generation, queue, tag, object], [17n, 18n, 19n, stop ? lastTag : ++lastTag, 0n]);
        assert.equal(sq % 8n, 0n);
        const { zcp3ParseVectors, zcp3CheckSvcOverlap } = settings.wire;
        const incoming = zcp3ParseVectors(core.memory, ip, ic, false, sq);
        const outgoing = zcp3ParseVectors(core.memory, xp, xc, true, sq);
        zcp3CheckSvcOverlap(sq, cq, ip, ic, xp, xc, incoming, outgoing);
        const packet = Buffer.concat(incoming.map(({ address, length }) => Buffer.from(core.memory.readRange(address, length))));
        const word = i => Number(packet.readBigUInt64LE(i * 8));
        function text(at) {
          const n = word(at / 8);
          assert.ok(n <= packet.length - at - 8);
          return packet.toString("utf8", at + 8, at + 8 + n);
        }
        let reply = Buffer.alloc(0);
        let status = 0;
        const meta = (f, viaPath = false) => words(f.id, f.kind, f.data.length,
          viaPath ? f.modified / 1_000_000n * 1_000_000n : f.modified, f.mode, f.uid, f.gid);
        const result = data => Buffer.concat([words(data.length), data]);
        const opn = Number(op);
        const entry = { op: opn, deadline };
        if (settings.resources) entry.at = performance.now();
        trace.push(entry);
        switch (opn) {
          case 1: reply = words(51, 1, 51, 1, 1); break;
          case 2: {
            assert.ok(settings.filter, "fixture does not run real commands");
            assert.equal(text(0), "/os/sh");
            const argv = 8 + word(0);
            const arg0 = argv + 8;
            const arg1 = arg0 + 8 + word(arg0 / 8);
            const arg2 = arg1 + 8 + word(arg1 / 8);
            assert.deepEqual([text(arg0), text(arg1), text(arg2)], ["/os/sh", "-c", "fixture"]);
            const env = arg0 + word(argv / 8);
            const fds = env + 8 + word(env / 8);
            assert.equal(word(fds / 8), 48);
            const pairs = Array.from({ length: 6 }, (_, i) => word(fds / 8 + 1 + i));
            assert.deepEqual(pairs.filter((_, i) => i % 2 === 1), [0, 1, 2]);
            assert.equal(handles.get(pairs[0]).data.toString(), settings.filter.input);
            handles.get(pairs[2]).data = Buffer.from(settings.filter.output);
            reply = words(52);
            break;
          }
          case 3:
            assert.equal(word(0), 52);
            reply = words(settings.filter?.status ?? 0);
            break;
          case 4: statusCode = word(0); break;
          case 5: {
            entry.path = text(8);
            if (entry.path.includes("/.vim-write-")) staging = true;
            entry.mode = word(0);
            if (entry.path === settings.stageOpen?.path) {
              assert.equal(entry.mode, 14);
              status = settings.stageOpen.status;
              if (settings.stageOpen.data !== undefined) files.set(entry.path, create(settings.stageOpen.data));
              break;
            }
            let file = files.get(entry.path);
            if (file && (entry.mode & 8)) { status = 17; break; }
            if (!file && !(entry.mode & 4)) { status = 10; break; }
            if (!file) { file = create("", 1, 0o666 & ~umask); files.set(entry.path, file); }
            entry.permissions = file.mode;
            handles.set(++fd, file);
            reply = words(fd);
            break;
          }
          case 6:
            entry.fd = word(0);
            if (entry.fd === clip) { clip = undefined; break; }
            assert.ok(handles.delete(entry.fd));
            break;
          case 7: {
            entry.fd = word(0); entry.count = word(1); entry.stdout = stdout.length;
            let data;
            if (entry.fd === clip) {
              data = clipOutput.subarray(0, Math.min(entry.count, 11));
              clipOutput = clipOutput.subarray(data.length);
            } else {
              assert.equal(entry.fd, 0); assert.ok((deadline > clock || (settings.onJob && deadline === 0n)) && mode === 0 && foreground === 51);
              const next = input.length ? input.shift() : settings.onRead?.({ stdout, stderr, files, readBytes, writtenBytes, core, rows, columns, count: entry.count });
              if (next === null) { crash = true; return null; }
              if (typeof next === "number") {
                assert.ok(deadline > clock, "cannot expire a blocking read without a deadline");
                clock = deadline;
                if (next === 2) { rows += 1; columns += 2; }
                status = 13;
                break;
              }
              data = Buffer.from(next ?? "");
            }
            assert.ok(data.length <= entry.count);
            reply = result(data);
            break;
          }
          case 8: {
            entry.fd = word(0);
            const data = packet.subarray(16, 16 + word(1));
            assert.equal(data.length, packet.length - 16);
            if (entry.fd === clip) {
              clipInput = Buffer.concat([clipInput, data]);
              if (clipInput.length >= 48) {
                const requested = Number(clipInput.readBigUInt64LE(16));
                const n = Number(clipInput.readBigUInt64LE(40));
                assert.equal(clipInput.readBigUInt64LE(24), BigInt(clip));
                if (requested === 1 || clipInput.length === 48 + n) {
                  const body = requested === 1 ? Buffer.from(settings.clipText ?? "") : Buffer.alloc(0);
                  if (requested === 2) clipWrites.push(clipInput.subarray(48));
                  clipOutput = Buffer.concat([words(0x3142435a, 1, 3, clip, 0, body.length), body]);
                }
              }
              reply = words(data.length);
            } else {
              assert.ok(entry.fd === 1 || entry.fd === 2);
              assert.equal(foreground, 51, "background Vim must not write to the foreground PTY");
              if (settings.rejectControl && data.equals(Buffer.from(settings.rejectControl))) { status = 3; break; }
              const n = Math.min(data.length, 71); // simulate partial VT writes
              (entry.fd === 1 ? stdout : stderr).push(data.subarray(0, n));
              reply = words(n);
            }
            break;
          }
          case 9: case 10: {
            entry.fd = word(0); entry.offset = word(1); entry.count = word(2);
            const file = handles.get(entry.fd);
            assert.ok(file);
            const { offset, count } = entry;
            if (!injected && staging && settings.failStage?.op === opn && count >= 65536) {
              injected = true;
              status = settings.failStage.status;
              break;
            }
            if (opn === 9) {
              const data = file.data.subarray(offset, offset + Math.min(count, settings.readLimit ?? 65537));
              readBytes += data.length; reply = result(data);
            } else {
              if (settings.crashBeforeWrite && writtenBytes === 0) { crash = true; return null; }
              if (settings.failFirstWrite && writtenBytes === 0) { status = 23; break; }
              if (settings.failWrite && trace.filter(x => x.op === 10).length > 1) { status = 14; break; }
              const n = Math.min(count, settings.writeLimit ?? 65539);
              if (offset + n > file.data.length) {
                if (!file.backing || offset + n > file.backing.length) {
                  const grown = Buffer.alloc(Math.max(offset + n, file.data.length * 2));
                  file.data.copy(grown); file.backing = grown;
                }
                file.data = file.backing.subarray(0, offset + n);
              }
              packet.copy(file.data, offset, 24, 24 + n);
              file.modified = clock++;
              writtenBytes += n;
              reply = words(n);
            }
            break;
          }
          case 12: assert.ok(handles.has(word(0))); break;
          case 15: {
            entry.path = text(0);
            const file = files.get(entry.path);
            if (!file) status = 10;
            else reply = meta(file, true);
            break;
          }
          case 16: {
            assert.deepEqual([word(0), word(1)], [0, 0]);
            const dir = text(16);
            if (files.get(dir)?.kind !== 2) { status = 10; break; }
            const prefix = dir.endsWith("/") ? dir : dir + "/";
            const children = [...files].filter(([name]) => name.startsWith(prefix) && name.length > prefix.length
              && !name.slice(prefix.length).includes("/"));
            reply = Buffer.concat([words(1, children.length, 1), ...children.map(([name, file]) =>
              Buffer.concat([meta(file), counted(name.slice(prefix.length))]))]);
            break;
          }
          case 17: assert.equal(word(0), 1); break;
          case 18:
            assert.deepEqual([word(0), word(1), word(3), word(4)], [0, 0, 3, 1]);
            if (settings.onJob) {
              reply = words(clipArena + BigInt(shellBytes));
              shellBytes += Math.ceil(word(2) / 4096) * 4096;
              assert.ok(shellBytes <= clipMemory.length);
              break;
            }
            assert.ok(mappedBytes === 0 && word(2) > 0 && word(2) <= clipMemory.length);
            mappedBytes = word(2);
            reply = words(clipArena);
            break;
          case 19:
            if (settings.onJob) break;
            assert.deepEqual([packet.readBigUInt64LE(0), word(1)], [clipArena, mappedBytes]);
            assert.ok(core.memory.readRange(clipArena, BigInt(mappedBytes)).every(value => value === 0));
            mappedBytes = 0;
            break;
          case 22:
            assert.deepEqual([word(0), word(1)], [5, 3]);
            if (settings.noClipboard) { status = 3; break; }
            assert.equal(clip, undefined);
            clip = ++fd; clipInput = Buffer.alloc(0); clipOutput = Buffer.alloc(0);
            reply = words(clip);
            break;
          case 28:
            assert.equal(word(0), clip);
            assert.ok(word(1) === 5 || word(1) === 6);
            reply = words(word(1) === 5 ? 1 : 2);
            break;
          case 29:
            assert.deepEqual([word(0), word(1)], [51, 2]);
            assert.equal(mode, 7, "restore tty before submitting STOP");
            if (settings.denyStop) { status = 3; break; }
            if (!stop) { stop = { sq, frame, entry, continued: false }; return null; }
            assert.ok(stop.continued);
            assert.equal(stop.sq, sq);
            assert.deepEqual(stop.frame, frame);
            entry.resume = foreground === 51 ? "fg" : "bg";
            stop = undefined;
            break;
          case 30: reply = counted("/"); break;
          case 32:
            entry.path = text(8);
            if (files.has(entry.path)) status = 17;
            else files.set(entry.path, create("", 2, word(0)));
            break;
          case 33: {
            entry.path = text(0);
            const item = files.get(entry.path);
            if (!item) status = 10;
            else if (item.kind === 2 && [...files.keys()].some(name => name.startsWith(entry.path + "/"))) status = 20;
            else files.delete(entry.path);
            break;
          }
          case 37:
            entry.path = text(0);
            assert.equal(files.get(entry.path)?.kind, 2);
            if (settings.failDirectorySync === entry.path) status = 14;
            break;
          case 40:
            assert.equal(word(0), 16);
            if (settings.failRandom) status = settings.failRandom;
            else reply = result(Buffer.alloc(16, ++nonce));
            break;
          case 41:
            clock += 1_000_000n;
            reply = words(clock, clock);
            break;
          case 46:
            assert.ok(word(0) === 0 || (settings.onJob && word(0) === 2));
            if (settings.noTerminal) status = 3;
            else reply = words(columns, rows, mode, foreground);
            break;
          case 47:
            assert.deepEqual([word(0), word(1), word(2), word(4)], [0, columns, rows, 51]);
            assert.equal(foreground, 51);
            mode = word(3); entry.mode = mode; entry.rows = rows; entry.columns = columns;
            break;
          case 55: reply = meta(handles.get(word(0))); break;
          case 56: reply = words(umask); umask = word(0); break;
          case 52:
            assert.equal(word(0), 0);
            reply = Buffer.concat([words(0, 1, 51, 1, 1, 51, 1, 1), counted("vim")]);
            break;
          case 71: assert.equal(word(0), settings.onJob ? 1 : 2); assert.ok(files.has(text(8))); break;
          case 90: {
            const selector = packet.readBigInt64LE(0);
            entry.path = text(8);
            assert.equal(selector === -1n, entry.path !== "");
            const file = selector === -1n ? files.get(entry.path) : handles.get(Number(selector));
            const fault = selector === -1n ? settings.statFault?.(entry.path) : undefined;
            if (fault !== undefined) status = fault;
            else if (!file) status = 10;
            else if (file.kind === 3) status = 31; // NAS rejects symlinks in the path chain.
            else reply = Buffer.concat([meta(file), words(-1, file.changed ?? -1, file.dev, file.nlink, file.generation ?? 1), counted(file.context ?? "")]);
            break;
          }
          case 91: {
            assert.equal(text(56), "");
            const file = handles.get(word(0));
            const mask = word(1);
            assert.ok(file && mask > 0 && mask < 8);
            for (const [i, field] of ["mode", "uid", "gid"].entries()) {
              if (mask & (1 << i)) file[field] = word(i + 2);
              else assert.equal(word(i + 2), 0);
            }
            break;
          }
          case 95: {
            assert.equal(word(0), 2);
            const file = files.get(text(8));
            assert.ok(file);
            file.context = text(16 + word(1));
            reply = words(0);
            break;
          }
          case 98: {
            const from = text(24);
            const to = text(32 + word(3));
            const file = files.get(from);
            assert.equal(file?.kind, 1);
            assert.ok(![...handles.values()].includes(file));
            entry.path = to;
            entry.stage = from;
            entry.flags = word(0);
            assert.ok(entry.flags === 5 || entry.flags === 6);
            if (!changed && to === settings.changeDuringSave) {
              const old = files.get(to);
              if (old) {
                old.data = Buffer.from("external edit\n");
                old.modified += 1n; // changed within the same millisecond
              } else files.set(to, create("external edit\n"));
              changed = true;
            }
            const target = files.get(to);
            if (entry.flags === 5) {
              assert.deepEqual([word(1), word(2)], [0, 0]);
              if (target) { status = 17; break; }
            } else if (!target || target.id !== word(1) || target.modified !== packet.readBigInt64LE(16)) {
              status = 9; break;
            }
            if (to === settings.lostCommit) { status = 15; break; }
            files.set(to, file); files.delete(from);
            settings.afterRename?.(to, files);
            if (to === settings.crashAfterRename) { crash = true; return null; }
            if (to === settings.lostReply) status = 15;
            break;
          }
          case 110: {
            entry.path = text(24);
            entry.flags = word(0);
            entry.expectedObject = packet.readBigUInt64LE(8);
            entry.expectedModified = packet.readBigInt64LE(16);
            // Vim always supplies both comparisons; the simulated race runs
            // after the guest's last stat and before the server's check.
            assert.ok(entry.flags === 13 || entry.flags === 14);
            const fault = settings.beforeRemove?.(entry.path, files);
            if (fault !== undefined) { status = fault; break; }
            const item = files.get(entry.path);
            const kind = entry.flags & 3;
            if (!item) status = 10;
            else if (item.kind === 3) status = 31;
            else if (item.kind !== kind) status = kind === 1 ? 19 : 18;
            else if (BigInt(item.id) !== entry.expectedObject || item.modified !== entry.expectedModified) status = 9;
            else if (kind === 2 && [...files.keys()].some(name => name.startsWith(entry.path + "/"))) status = 20;
            else {
              files.delete(entry.path);
              if (entry.path === settings.lostRemoveReply) status = 15;
            }
            break;
          }
          case 70: assert.ok(settings.onJob); reply = words(1, 1, 1, 1); break;
          case 100:
            assert.ok(settings.onJob);
            settings.onJob(packet);
            crash = true;
            return null;
          default: assert.fail(`Unexpected op ${op} (no host fallback)`);
        }
        let sent = 0;
        for (const { address, length } of outgoing) {
          const part = reply.subarray(sent, sent + Number(length));
          if (part.length) core.memory.writeRange(address, BigInt(part.length), part);
          sent += part.length;
        }
        assert.equal(sent, reply.length);
        entry.status = status;
        core.memory.writeRange(cq, 64n, words(endpoint, generation, queue, tag, status, sent, 0, clock));
        return status;
      },
    },
  });
  const installed = runtime.loadExecutable(executable, { registers: [0n, start], libraries,
    ...(settings.high ? { addressSpace: { start: 0x100000000n, end: 0x200000000n } } : {}) });
  if (settings.checkLimits) {
    // Use mapped fixture RAM before execution; no guest file or terminal traffic.
    for (const [header, output] of [[8, true], [24, false]]) {
      const parse = size => {
        words(clipArena + 64n, header, clipArena + 128n, size).copy(clipMemory);
        return settings.wire.zcp3ParseVectors(installed.memory, clipArena, 2n, output, start);
      };
      assert.equal(parse(1048576 - header).length, 2);
      assert.throws(() => parse(1048576), /svc vector bytes exceed the bridge limit/);
      clipMemory.fill(0, 0, 32);
    }
  }
  let run;
  for (let i = 0; i < (settings.slices ?? 160); i++) {
    run = installed.core.runSlice(1_000_000);
    if (crash) { assert.equal(run.kind, "service-wait"); break; }
    if (stop && !stop.continued) {
      assert.equal(run.kind, "service-wait");
      assert.equal(installed.core.pc, run.state.pc);
      const action = settings.continueAs?.[stops++] ?? "fg";
      foreground = action === "bg" ? 1 : 51;
      if (foreground === 51) { rows++; columns += 2; }
      stop.continued = true;
      continue;
    }
    if (run.kind !== "limit" && run.kind !== "yield") break;
  }
  if (!crash) {
    assert.equal(run.kind, "halt", JSON.stringify(run, (_, v) => typeof v === "bigint" ? String(v) : v));
    assert.equal(installed.core.getRegister(0), BigInt(statusCode));
  }
  assert.equal(mappedBytes, 0, "clipboard released its scratch mapping");
  const resources = {};
  if (settings.resources) {
    const symbol = name => settings.image.symbols.find(s => s.name === name);
    const address = s => installed.plan.main.mappings.find(m => m.sectionIndex === s.section).address + s.offset;
    const heap = symbol(".heap");
    const cursor = symbol(".heap.ptr");
    const stack = installed.plan.stack;
    const stackBytes = Number(stack.mappedBytes);
    const first = installed.readMemory(stack.address, stackBytes).findIndex(byte => byte !== 0);
    Object.assign(resources, { stackBytes, peakStackAtSvc: peakStack, stackNonzeroSpan: first < 0 ? 0 : stackBytes - first,
      reservedBytes: Number(installed.plan.totalReservedBytes),
      mappedBytes: Number(installed.totalMappedBytes), entry: installed.entry.toString(16),
      heapBytes: Number(heap.size), heapUsed: Number(installed.wordAt(address(cursor)) - address(heap)) });
  }
  return { files, statusCode, trace, stdout, output: Buffer.concat(stdout).toString(), errors: Buffer.concat(stderr).toString(), clipWrites, mode, steps: run.state.retired, stops, crash, readBytes, writtenBytes, resources };
}
