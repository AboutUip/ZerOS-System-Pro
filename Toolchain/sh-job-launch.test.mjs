import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const repo = fileURLToPath(new URL("../", import.meta.url));
const app = path.join(repo, "ZerOS-PRO/Resource/App/sh");
const lib = path.join(repo, "Compiler/ObrCompiler/lib");
const hardware = path.join(repo, "ZerOS-PRO/Hardware");
const compiler = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const temp = path.join(os.tmpdir(), "opencode");

function words(...values) {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, i) => bytes.writeBigUInt64LE(BigInt(value), i * 8));
  return bytes;
}

function decode(bytes) {
  const data = Buffer.from(bytes);
  return Array.from({ length: data.length / 8 }, (_, i) => data.readBigUInt64LE(i * 8));
}

function counted(value) {
  const bytes = Buffer.from(value);
  return Buffer.concat([words(bytes.length), bytes]);
}

function compile(work, sources, filename, args = []) {
  const include = [lib, path.join(hardware, "Memory"), app,
    ...fs.readdirSync(app, { withFileTypes: true }).filter(entry => entry.isDirectory())
      .map(entry => path.join(app, entry.name))];
  const output = path.join(work, filename);
  const result = spawnSync(path.resolve(compiler), [
    ...sources, ...include.flatMap(dir => ["-I", dir]), ...args, "-o", output,
  ], { cwd: work, encoding: "utf8", windowsHide: true, timeout: 600_000 });
  assert.equal(result.status, 0, `${filename}\n${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
  const bytes = fs.readFileSync(output);
  assert.equal(bytes.toString("ascii", 0, 4), "ZBIN");
  return bytes;
}

function vectors(memory, table, count) {
  if (count === 0n) return [];
  const descriptors = decode(memory.readRange(table, count * 16n));
  return Array.from({ length: Number(count) }, (_, i) => descriptors.slice(i * 2, i * 2 + 2));
}

function fields(data) {
  const items = [];
  for (let at = 0; at < data.length;) {
    const size = Number(data.readBigUInt64LE(at));
    at += 8;
    assert.ok(size <= data.length - at);
    items.push(data.subarray(at, at + size));
    at += size;
  }
  return items;
}
function stage(data) {
  const parts = fields(data);
  assert.equal(parts.length, 4);
  const [path, args, env, map] = parts;
  return { path: path.toString(), args: fields(args).map(String), env: fields(env).map(String), map: decode(map).map(Number) };
}

function runShell(ZbinRuntime, shell, libraries, { lines = [], batch, child, stdin = '', launch, signal, failPipe, failOpen, handoff, login, completion, source }) {
  const startup = 0x31000000n;
  const heap = startup + 4096n;
  const binding = [81n, 13n, 29n];
  const args = child?.args ?? (batch ? ['sh', '-c', batch] : ['sh', '-i']);
  const startupEnv = child?.env ?? ['PATH=/bin', 'HOME=/fixture', 'HISTFILE=/dev/null'];
  if (login) startupEnv.push('ZEROS_SESSION_START=1');
  if (completion) startupEnv.push('PS1=heading\\nP> ');
  const initial = Buffer.alloc(4096);
  const argv = startup + 64n;
  const envp = argv + BigInt(args.length * 16);
  const abi = envp + BigInt(startupEnv.length * 16);
  words(args.length, argv, startupEnv.length, envp, abi).copy(initial);
  words(...binding).copy(initial, Number(abi - startup));
  let at = Number(abi - startup) + 24;
  [...args, ...startupEnv].forEach((value, i) => {
    const encoded = Buffer.from(value);
    words(startup + BigInt(at), encoded.length).copy(initial, 64 + i * 16);
    encoded.copy(initial, at);
    at += encoded.length;
  });

  let clock = 1n, mode = 7n, foreground = 50n, mapped = heap;
  let lastClock = 0n, helperStarted = 0n, helperWaits = 0;
  let next = 6, exitCode, reads = 0, problem, pipeCount = 0, ime = 0;
  const handles = new Set([0, 1, 2]);
  let sourceFd = -1, sourceOffset = 0;
  const allocate = () => { handles.add(next); return next++; };
  const events = [], jobs = [], transitions = [], signals = [], output = [], stdout = [];
  const trace = [], pipeData = [];
  const context = { events, jobs, transitions, signals, handles, trace,
    get foreground() { return Number(foreground); }, get mode() { return Number(mode); },
    set mode(value) { mode = BigInt(value); } };
  let input = Buffer.from(stdin);
  // An isolated ZKABI2 peer. These requests never reach the host FS or a guest root.
  const runtime = new ZbinRuntime({
    extraMappings: [
      { kind: "ram", start: startup, memory: initial, readable: true, writable: false, executable: false },
      { kind: "ram", start: heap, memory: Buffer.alloc(4 * 1024 * 1024), readable: true, writable: true, executable: false },
    ],
    platform: {
      svc(frame, _sq, { memory }) {
        try {
        const [endpoint, generation, queue, tag, op, object, ip, ic, xp, xc, deadline, cq] = decode(frame);
        assert.deepEqual([endpoint, generation, queue], binding);
        assert.equal(object, 0n);
        const request = Buffer.concat(vectors(memory, ip, ic).map(([addr, len]) => Buffer.from(memory.readRange(addr, len))));
        const fd = request.length >= 8 ? request.readBigUInt64LE() : 0n;
        let status = 0;
        let response = Buffer.alloc(0);
        switch (Number(op)) {
          case 1: response = words(50, 1, 50, 1000, 1000); break;
          case 2:
            if (login) {
              const helper = stage(request);
              assert.equal(helper.path, '/bin/ime'); assert.deepEqual(helper.args, ['ime', 'start', '--quiet']);
              assert.equal(ime++, 0); assert.equal(mode, 0n);
              helperStarted = lastClock;
              assert.ok(!helper.env.some(v => v.startsWith('ZEROS_SESSION_START=')));
              response = words(60); break;
            }
            assert.ok(batch, 'interactive job was split into op 2');
            jobs.push([stage(request)]); response = words(71); events.push([71, 1, 9]); break;
          case 100: {
            const [placement, tty, flags, count] = decode(request.subarray(0, 32)).map(Number);
            assert.equal(tty, 0); assert.equal(flags, placement === 2 ? 7 : 0);
            assert.equal(foreground, 50n);
            const stages = fields(request.subarray(32)).map(stage);
            assert.equal(stages.length, count);
            for (const item of stages) {
              assert.deepEqual([item.map[1], item.map[3], item.map[5]], [0, 1, 2]);
              for (const i of [0, 2, 4]) assert.ok(handles.has(item.map[i]));
            }
            const leader = 71 + jobs.length * 20;
            jobs.push(stages); trace.push(['launch', placement, count]);
            const members = stages.flatMap((_, i) => [leader + i, 900 + i]);
            // Queue events before returning to the parent, including leader exit.
            status = launch(context, stages, placement, leader) ?? 0;
            if (!status) {
              if (placement === 2) { foreground = BigInt(leader); mode = BigInt(flags); }
              response = words(placement === 0 ? 50 : leader, 800, ...members);
            }
            break;
          }
          case 83: {
            const [pid, flags] = decode(request).map(Number);
            if (login && pid === 60) {
              assert.equal(jobs.length, 0, 're-polled the helper after reaping it during a foreground wait');
              if (flags === 0) {
                // Keep this helper outstanding past both bounded waits. Its exit
                // must still be consumed by the subsequent foreground wait.
                assert.ok(reads >= 1 && helperWaits < 2);
                assert.equal(foreground, 50n);
                assert.equal(deadline, helperWaits === 0 ? helperStarted + 5000000000n : lastClock + 1000000000n);
                assert.equal(signals.length, helperWaits++);
                clock = deadline; status = 13; break;
              }
              assert.equal(flags, 1); response = words(0, 0, 0); break;
            }
            assert.equal(pid, batch && !launch ? 71 : 0);
            assert.ok(flags === 2 || flags === 3);
            assert.equal(handles.size, 3, 'parent retained temporary handles across wait');
            const event = events.shift();
            if (!event) assert.equal(flags, 3, 'blocked after final event');
            const item = typeof event === 'function' ? event(context) : event;
            trace.push(['wait', ...Array.isArray(item) ? item : []]);
            if (typeof item === 'number') status = item;
            else response = words(...item ?? [0, 0, 0]);
            break;
          }
          case 4: exitCode = Number(fd); break;
          case 5:
            if (request.subarray(16).toString() === '/fixture/source.sh' && source) {
              sourceFd = allocate(); sourceOffset = 0; response = words(sourceFd);
            } else if (request.subarray(16).toString() === '/fixture/out' && !failOpen) response = words(allocate());
            else status = 10;
            break;
          case 6: assert.ok(fd > 2n && handles.delete(Number(fd))); break;
          case 7: {
            if (sourceFd >= 0 && fd === BigInt(sourceFd)) {
              const data = Buffer.from(source).subarray(sourceOffset, sourceOffset + Number(request.readBigUInt64LE(8)));
              sourceOffset += data.length; response = counted(data); break;
            }
            assert.equal(fd, 0n); assert.equal(foreground, 50n); assert.equal(mode, child ? 7n : 0n);
            if (!input.length && reads < lines.length) input = Buffer.from(lines[reads++] + '\r');
            const bytes = input.subarray(0, Number(request.readBigUInt64LE(8)));
            input = input.subarray(bytes.length);
            response = Buffer.concat([words(bytes.length), bytes]); break;
          }
          case 8:
            assert.ok(handles.has(Number(fd)));
            if (fd > 2n) pipeData.push(request.subarray(16));
            output.push(request.subarray(16));
            if (fd === 1n) stdout.push(request.subarray(16));
            response = words(request.length - 16); break;
          case 13:
            if (++pipeCount === failPipe) status = 10;
            else response = words(allocate(), allocate());
            break;
          case 14: assert.ok(handles.has(Number(fd))); response = words(allocate()); break;
          case 15:
            if (['/bin/probe', '/bin/cat', '/bin/wget', '/bin/sh', '/bin/vim', '/os/sh', ...(source ? ['/fixture/source.sh'] : [])].some(name => request.equals(counted(name))))
              response = words(20, 1, 512, 0, 493, 1000, 1000);
            else status = 10;
            break;
          case 16:
            assert.ok(completion);
            assert.deepEqual(request, Buffer.concat([words(0, 0), counted('/bin')]));
            response = Buffer.concat([words(99, 2, 1), words(20, 1, 512, 0, 493, 1000, 1000), counted('probe'),
              words(21, 1, 512, 0, 493, 1000, 1000), counted('program')]);
            break;
          case 17: assert.equal(fd, 99n); break;
          case 18: {
            const size = request.readBigUInt64LE(16);
            response = words(mapped);
            mapped += (size + 4095n) / 4096n * 4096n;
            assert.ok(mapped <= heap + 4n * 1024n * 1024n);
            break;
          }
          case 19: break;
          case 28:
            assert.deepEqual(decode(request), [0n, 5n]);
            response = words(1);
            break;
          case 29: {
            const [pid, sig] = decode(request).map(Number);
            signals.push([pid, sig, Number(foreground), Number(mode)]);
            signal?.(context, pid, sig); break;
          }
          case 30: response = counted("/"); break;
          case 41: lastClock = clock++; response = words(lastClock, 0); break;
          case 46: response = words(completion ? 16 : 80, 24, mode, foreground); break;
          case 47: {
            const [, , , flags, owner] = decode(request);
            if (owner !== 50n && handoff) {
              status = handoff(context, Number(owner)) ?? 0;
              if (status) break;
            }
            transitions.push([Number(owner), Number(flags)]);
            trace.push(['tty', Number(owner), Number(flags)]);
            mode = flags; foreground = owner; break;
          }
          case 52: response = Buffer.concat([words(0, 1, 50, 1, 1000, 50, 50, 1), counted("sh")]); break;
          case 70: response = words(1000, 1000, 1000, 1000); break;
          default: assert.fail(`unexpected ZKABI2 operation ${op}`);
        }
        let offset = 0;
        for (const [addr, capacity] of vectors(memory, xp, xc)) {
          const chunk = response.subarray(offset, offset + Number(capacity));
          if (chunk.length) memory.writeRange(addr, BigInt(chunk.length), chunk);
          offset += chunk.length;
        }
        assert.equal(offset, response.length);
        memory.writeRange(cq, 64n, words(endpoint, generation, queue, tag, status, response.length, 0, clock++));
        return status;
        } catch (err) { problem = err; throw err; }
      },
    },
  });
  const { core } = runtime.loadExecutable(shell, { registers: [0n, startup], libraries });
  let result;
  for (let slice = 0; slice < 256; slice++) {
    result = core.runSlice(1_000_000);
    if (result.kind !== "limit" && result.kind !== "yield") break;
  }
  if (problem) throw problem;
  const text = Buffer.concat(output).toString();
  assert.equal(result.kind, 'halt', `${JSON.stringify(result, (_, v) => typeof v === 'bigint' ? String(v) : v)} ${text.slice(-400)}`);
  assert.equal(handles.size, 3); assert.equal(reads, lines.length);
  if (login) assert.equal(helperWaits, 2, 'both launcher and cleanup waits must use deadlines');
  assert.equal(foreground, 50n); assert.equal(mode, 7n);
  assert.deepEqual(events, []);
  return { ...context, exitCode, text, ime, pipeData: Buffer.concat(pipeData).toString(), stdout: Buffer.concat(stdout).toString() };
}

async function check() {
  const work = fs.mkdtempSync(path.join(fs.existsSync(temp) ? temp : os.tmpdir(), "sh-zbin-"));
  try {
    const sources = fs.readdirSync(app, { recursive: true }).filter(file => file.endsWith(".obr") && !file.endsWith("-check.obr"));
    const entry = "sh.obr";
    const shellSources = [entry, ...sources.filter(file => file !== entry)].map(file => path.join(app, file));
    const image = compile(work, shellSources, "sh.zbin");
    const libraries = ["obr/text/line", "obr/term/key", "obr/keymap", "obr/sys/oct", "obr/fs/path"].map(module => {
      const name = module.replaceAll("/", ".");
      return { name, bytes: compile(work, [path.join(lib, `${module}.obr`)], `${name}.zdll`, ["-shared"]) };
    });
    const { outputFiles } = await build({
      stdin: { contents: 'export { ZerOS } from "./Native/ZbinRuntime";', resolveDir: path.join(hardware, "Cpu") },
      bundle: true, write: false, platform: "node", format: "esm",
    });
    const { ZerOS } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
    const run = opts => runShell(ZerOS.Hardware.Cpu.ZbinRuntime, image, libraries, opts);
    const arg = 'x'.repeat(96);
    const language = run({ source: 'A=from_source\nreturn 23\necho skipped\n', lines: [
      '. /fixture/source.sh', 'echo "$A:$?"', 'probe', 'welcome() { echo "Hi $1"; }', 'welcome guest', 'unset -f welcome',
      'welcome(){ if true; then echo "Hi $1"; fi; return 7; echo skipped; }; welcome compact', 'echo "$?"',
      "alias logarg='echo prefix'", `logarg "a b" "isn't"`, 'unalias logarg',
      `set -- -f ${arg} ${Array.from({ length: 23 }, (_, i) => i + 1).join(' ')}`,
      'getopts f: opt', 'echo "$opt:$OPTARG"', 'shift 2', 'welcome again', 'echo "args=$#:$1:${23}"',
    ], launch({ events }, stages, placement, leader) {
      assert.equal(placement, 2);
      assert.deepEqual(stages.map(s => s.path), ['/bin/probe']);
      events.push([leader, 1, 0]);
    } });
    assert.equal(language.jobs.length, 1);
    assert.equal(language.stdout, `from_source:23\nHi guest\nHi compact\n7\nprefix a b isn't\nf:${arg}\nHi again\nargs=23:1:23\n`, language.text.slice(-2500));
    assert.equal(run({ batch: 'wget --version' }).exitCode, 9);
    const single = run({ lines: ['wget --version', 'wget --version'], launch({ events }, stages, placement, leader) {
      assert.equal(placement, 2); assert.equal(stages.length, 1);
      assert.deepEqual(stages[0].args, ['wget', '--version']);
      events.push([leader, 1, 0]);
    } });
    assert.equal(single.jobs.length, 2); assert.equal(single.exitCode, 0);
    assert.ok(single.transitions.every(([owner]) => owner === 50));
    const completed = run({ completion: true, lines: ["/bin/pr\t\t\x1b[D\x0c\x1b[Cbe '文' ''"],
      launch({ events }, stages, placement, leader) {
        assert.equal(placement, 2); assert.deepEqual(stages[0].args, ['/bin/probe', '文', '']);
        events.push([leader, 1, 0]);
      } });
    assert.equal(completed.jobs.length, 1);
    assert.match(completed.text, /probe\r\nprogram\r\n\rheading\r\nP> \/bin\/pro/);
    assert.match(completed.text, /\x1b\[H\x1b\[2J\rheading\r\nP> \/bin\/pro\x08/);
    const mixed = run({ lines: ["A=one echo 'x y' '' \"a'b\" '$HOME' | A=two cat >/fixture/out 2>&1"],
      launch({ events }, stages, placement, leader) {
        assert.equal(placement, 2);
        assert.deepEqual(stages.map(s => s.path), ['/os/sh', '/bin/cat']);
        assert.deepEqual(stages[0].map, [0, 0, 7, 1, 2, 2]);
        assert.deepEqual(stages[1].map, [6, 0, 9, 1, 10, 2]);
        assert.ok(stages[0].env.includes('A=one') && stages[1].env.includes('A=two'));
        events.push([leader + 1, 1, 42], [leader, 1, 0]);
      } });
    assert.equal(mixed.exitCode, 42, mixed.text);
    // Run the exact child argv/env against the production shell, not a host shell.
    assert.equal(run({ child: mixed.jobs[0][0] }).stdout, "x y  a'b $HOME\n");
    const builtins = run({ lines: ['echo payload | read destination'], launch({ events }, stages, placement, leader) {
      assert.equal(placement, 2); assert.deepEqual(stages.map(s => s.path), ['/os/sh', '/os/sh']);
      assert.deepEqual(stages.map(s => s.map), [[0, 0, 7, 1, 2, 2], [6, 0, 1, 1, 2, 2]]);
      events.push([leader, 1, 0], [leader + 1, 1, 0]);
    } });
    const payload = run({ child: builtins.jobs[0][0] }).stdout;
    assert.equal(payload, 'payload\n');
    assert.equal(run({ child: builtins.jobs[0][1], stdin: payload }).exitCode, 0);
    assert.equal(run({ child: builtins.jobs[0][1] }).exitCode, 1);
    for (const count of [2, 16]) {
      const pipeline = run({ lines: [Array(count).fill('cat').join(' | ')], launch({ events }, stages, placement, leader) {
        assert.equal(placement, 2); assert.equal(stages.length, count);
        stages.forEach(({ map }, i) => {
          assert.deepEqual(map, [i ? 4 + 2 * i : 0, 0, i + 1 === count ? 1 : 7 + 2 * i, 1, 2, 2]);
          events.push([leader + i, 1, i]);
        });
      } });
      assert.equal(pipeline.exitCode, count - 1, pipeline.text);
    }
    const nested = run({ batch: 'wget --version | cat', launch({ events }, stages, placement, leader) {
      assert.equal(placement, 0); assert.equal(stages.length, 2);
      events.push([leader, 1, 1], [leader + 1, 1, 0]);
    } });
    assert.equal(nested.exitCode, 0); assert.deepEqual(nested.transitions, []);
    const stop = run({ lines: ['probe | cat | cat', 'echo "stopped:$?"', 'jobs', 'bg', 'jobs', 'fg', 'echo "resumed:$?"', 'exit 130'],
      launch({ events }, stages, placement, leader) {
        assert.equal(placement, 2); assert.equal(stages.length, 3);
        events.push([leader, 1, 0], c => { c.mode = 4; return [73, 2, 20]; },
          c => { assert.equal(c.foreground, 71); return [72, 2, 20]; });
      }, signal({ events, foreground }, pid, sig) {
        assert.equal(sig, 3);
        events.push([pid, foreground === 50 ? 2 : 1, foreground === 50 ? 21 : 130]);
      } });
    assert.equal(stop.exitCode, 130, stop.text);
    assert.match(stop.stdout, /^stopped:148$/m);
    assert.match(stop.stdout, /^resumed:130$/m);
    assert.deepEqual(stop.signals, [[72, 3, 50, 7], [73, 3, 50, 7], [72, 3, 71, 4], [73, 3, 71, 4]]);
    assert.match(stop.stdout, /stopped 71/);
    assert.deepEqual(stop.transitions.filter(([owner]) => owner !== 50), [[71, 4]]);
    const sleeper = "sh -c 'echo job-running; exec sleep 12'";
    const redirectedJob = 'cat   > /fixture/out';
    const utf8 = `probe '${'a'.repeat(88)}文🙂 &   '  |  cat 2>&1`;
    for (const [label, command, background] of [
      [sleeper, sleeper, false],
      [redirectedJob, `${redirectedJob}  &`, true],
      [utf8, `true; ${utf8}  & true`, true],
      ['probe "$LABEL"', 'probe "$LABEL"', false],
      ['p "two words"', 'p "two words"', false],
      ['probe word\\ ', 'probe word\\ ', false],
      ["vim 'notes file'", "vim 'notes file'", false],
    ]) {
      const displayed = run({ lines: ['LABEL=value', "alias p=probe", command, 'jobs', 'fg', 'echo "$?"'],
        launch({ events }, stages, placement, leader) {
          assert.equal(placement, background ? 1 : 2);
          if (label === redirectedJob) assert.notEqual(stages[0].map[2], 1);
          if (label === 'probe "$LABEL"') assert.deepEqual(stages[0].args, ['probe', 'value']);
          stages.forEach((_, i) => events.push(c => {
            if (!background) c.mode = 4;
            return [leader + i, 2, background ? 21 : 20];
          }));
        }, signal({ events }, pid, sig) {
          assert.equal(sig, 3); events.push([pid, 1, 130]);
        } });
      assert.equal(displayed.stdout, `[1] 71 ${label}\n[1]+ stopped 71 ${label}\n${label}\n130\n`);
      assert.deepEqual(displayed.transitions.filter(([owner]) => owner !== 50), [[71, background ? 7 : 4]]);
    }
    const bg = run({ lines: ['cat &', 'echo next', 'jobs', 'fg'], launch({ events }, stages, placement, leader) {
      assert.equal(placement, 1); assert.equal(stages[0].map[0], 0);
      events.push([leader, 2, 21]);
    }, signal({ events }, pid) { events.push([pid, 1, 0]); } });
    assert.match(bg.stdout, /next\n.*stopped 71/); assert.deepEqual(bg.signals, [[71, 3, 71, 7]]);
    const overlap = run({ lines: ['echo bg &', 'probe', 'wait %1'], launch({ events }, stages, placement, leader) {
      if (placement === 1) { assert.equal(stages[0].path, '/os/sh'); return; }
      events.push([71, 1, 23], [leader, 1, 0]);
    } });
    assert.equal(overlap.exitCode, 23, overlap.text);
    assert.equal(run({ child: overlap.jobs[0][0] }).stdout, 'bg\n');
    const script = run({ login: true, lines: ['command wget --version', 'echo "first', 'second"', 'probe <<END | cat', 'body', 'END'],
      launch({ events }, stages, placement, leader) {
        assert.equal(placement, 2);
        for (const s of stages) assert.ok(!s.env.some(v => v.startsWith('ZEROS_SESSION_START=')));
        if (leader === 71) { events.push([60, 1, 0], 29, [leader, 1, 0]); }
        else { assert.deepEqual(stages[0].map, [8, 0, 7, 1, 2, 2]); events.push([leader, 1, 0], [leader + 1, 1, 0]); }
      } });
    assert.equal(script.ime, 1); assert.equal(script.jobs.length, 2, script.text);
    assert.deepEqual(script.signals.map(([pid, sig]) => [pid, sig]), [[60, 4]]);
    assert.equal(script.trace.filter(([kind, pid]) => kind === 'wait' && pid === 60).length, 1);
    assert.equal(script.pipeData, 'body\n'); assert.equal(script.stdout, 'first\nsecond\n');
    assert.match(script.text, /\r\n> /);
    const killed = run({ lines: ['probe | cat &', 'kill -TERM %1', 'wait $!'], launch() {},
      signal({ events }, pid, sig) { assert.equal(sig, 4); events.push([pid, 1, 143]); } });
    assert.equal(killed.exitCode, 143, killed.text);
    assert.deepEqual(killed.signals.map(([pid]) => pid), [71, 72]);
    const race = run({ lines: ['probe &', 'fg'], launch() {}, handoff({ events }, owner) {
      events.push([owner, 1, 37]); return 10;
    } });
    assert.equal(race.exitCode, 37); assert.doesNotMatch(race.text, /could not give/);
    let attempts = 0;
    const retry = run({ lines: ['probe &', 'fg', 'fg'], launch() {}, handoff({ events }, owner) {
      if (++attempts === 1) return 10;
      events.push([owner, 1, 0]);
    } });
    assert.equal(attempts, 2); assert.equal(retry.exitCode, 0); assert.match(retry.text, /could not give/);
    const shutdown = run({ lines: ['cat &', 'jobs'], launch({ events }) { events.push([71, 2, 21]); },
      signal({ events }, pid, sig) { if (sig === 4) events.push([pid, 1, 143]); } });
    assert.deepEqual(shutdown.signals.map(([pid, sig]) => [pid, sig]), [[71, 4], [71, 3]]);
    for (const opts of [{ failPipe: 2 }, { failOpen: true }, { missing: true }, { denied: true }]) {
      const failed = run({ ...opts, lines: [`probe | cat | ${opts.missing ? 'missing' : 'cat'} >/fixture/out`],
        launch() { assert.ok(opts.denied); return 32; } });
      assert.equal(failed.jobs.length, opts.denied ? 1 : 0);
      assert.equal(failed.exitCode, opts.denied ? 126 : opts.missing ? 127 : 1, failed.text);
      if (opts.denied) assert.match(failed.text, /Exec format error/);
      assert.ok(failed.transitions.every(([owner]) => owner === 50));
    }
    console.log('sh-job-launch: op 100 atomic launch and job control OK');
  } finally { fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 }); }
}
await check();
