import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, URL } from "node:url";
import { Buffer } from "node:buffer";
import process from "node:process";
import console from "node:console";
import { build } from "esbuild";

const repo = fileURLToPath(new URL("../", import.meta.url));
const esc = String.fromCharCode(27);
const bel = String.fromCharCode(7);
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

function runShell(ZbinRuntime, shell, libraries, scenario, activityImage, imeStartup = 'ready') {
  const here = scenario.startsWith("heredoc");
  const oom = scenario === "heredoc-oom";
  const writeFailure = scenario === "heredoc-write-failure";
  const jobs = scenario === "jobs";
  const multiline = scenario === "multiline-completion";
  const completing = scenario === "completion" || multiline;
  const signals = scenario === "signals";
  const incompletePaste = scenario === "incomplete-paste";
  const live = scenario === "prompt-ready";
  const activity = scenario === "activity-foreground";
  const keypad = scenario === "keypad";
  const vi = scenario === "vi-input";
  const typing = scenario === "typing-svc";
  const pager = scenario.startsWith("pager-");
  const pagerKitty = scenario === "pager-kitty";
  const pagerCount = pagerKitty ? 226 : 217;
  const cursor = scenario === "cursor" || scenario === "cursor-redirected";
  const interactive = scenario === "pty" || here || jobs || completing || signals || incompletePaste || live || cursor || keypad || vi || activity || typing || pager;
  const loginStart = live || scenario === "pty";
  const selfCheck = scenario.endsWith("-check.obr");
  const redirected = scenario === "redirection";
  const startup = 0x31000000n;
  const heap = startup + 4096n;
  const binding = [81n, 13n, 29n];
  const command = "/bin/probe '文' ''";
  const script = redirected ? `echo local >/fixture/out; ZEROS_SESSION_START=1 ${command} >>/fixture/out 2>&1` : command;
  const args = selfCheck ? [scenario] : interactive ? ["sh", "-i"] : ["sh", "-c", script, "sh-test"];
  const env = ["PATH=/bin", "CHECK=值", "HISTFILE=/dev/null", "HOME=/fixture"];
  if (multiline) env.push("PS1=heading\\nP> ");
  const startupEnv = loginStart || scenario === "redirection" ? [...env, "ZEROS_SESSION_START=1"]
    : scenario === "cursor-redirected" ? [...env, "ZEROS_SESSION_START=0"] : env;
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

  // The first paste is discarded. The second inserts the command without submitting;
  // Kitty associated text commits the Unicode argument once, despite its Key event.
  const enter = "\u001b[13u";
  const beforeEnter = Buffer.from("\u001b[?0u\u001b[200~bad\u0003\u001b[201~"
    + "\u001b[200~\n/bin/probe\u001b[201~ '\u001b[97;1;25991u' ''");
  const pasteLine = line => `\u001b[200~${line}\u001b[201~\r`;
  const delimiter = "D".repeat(196);
  const body = "文".repeat(2000);
  // Just over 512 KiB forces the body to request a 1 MiB block while the
  // process is already using part of its 1 MiB heap.
  const hereLines = oom ? 88 : 3;
  const hereBody = Buffer.from((body + "\n").repeat(hereLines));
  const hereInput = `\u001b[?0u/bin/probe '文' '' <<A <<B <<C <<D <<E <<'${delimiter}'\r`
    + "ignored\rA\rignored\rB\rC\rD\rE\r"
    + pasteLine(body).repeat(hereLines) + `${delimiter}\rexit 0\r`;
  let input = live ? Buffer.alloc(0) : here ? Buffer.from(hereInput) : jobs ? Buffer.from(command + "\rfg\rbg\rkill -TERM 71\rwait 71\rexit 0\r")
    : activity ? Buffer.from("activityprobe\r")
    : pager ? Buffer.from((pagerKitty ? "\x1b[?0u" : "") + "echo /bin/\t\t")
    : multiline ? Buffer.from("/bin/pr\t\t\x1b[D\x0c\x1b[Cbe '文' ''\r\u0004")
    : completing ? Buffer.from("/bin/pr\t '文' ''\r\u0004")
    : signals ? Buffer.from(`trap 'echo caught' TERM\r${command}\r\u0004`)
    : keypad ? Buffer.from("\x1b[?0uecho '" + [..."0123456789./*-+"].map((c, i) => `\x1b[${57399 + i};129;${c.charCodeAt(0)}u`).join("") + "\x1b[57415;129;61u\x1b[57416;129;44u"
      + "()'\x1b[57414;129uecho 13\x1b[57360u\x1b[57417u\x1b[57417;1:3u"
      + "\x1b[57360;129u\x1b[57401;129u\x1b[0;1;50u"
      + "\x1b[57360u\x1b[57418u\x1b[57418;1:3u\x1b[57360;129u\x1b[57403;129u\x1b[0;1;52u\x1b[57414;129u"
      + "\x1b[57419u\x1b[57420uecho 12\x1b[57423u\x1b[57426ue\x1b[57424u\x1b[57416;129;44u3\x1bOM"
      // Shell requests no event phases. The terminal repeats a normal press.
      + "echo \x1b[57407;129;56u\x1b[57407;129;56u\x1b[57352;1:3u\x1bOM\x04")
    : vi ? Buffer.from("set -o vi\recho xyz\x1bhxiA\x1b\r\x1b[?0u"
      + "echo xyz\x1b[27u\x1b[0;1;104:120:105:65u\x1b[27u\x1b[13u"
       + "set -o emacs\recho ab\x1bbX\x1b[104;3u\x1bhY\r"
       + "echo 'terminal-o\x1b[0;1;117:116:32:50u> terminal-err'\x1b[13u\x04")
    : cursor ? Buffer.from(["off", "250", "5000", "99", "no", "on", "false", "100", "5001", "0"]
      .map(value => `TERM_CURSOR_BLINK=${value}\r`).join("") + "\u0004")
    : incompletePaste ? Buffer.from(`\u001b[?0u\u001b[200~${command}\n`)
    : Buffer.concat([beforeEnter, Buffer.from(enter + "\u0004")]);
  let position = 0;
  const delayedCommit = vi ? input.indexOf(Buffer.from("117:116:32:50u")) : -1;
  let mapped = heap;
  let clock = 1n;
  let mode = 7n;
  let foreground = 50n;
  let child = false;
  let childWaiting = false;
  let reaped = false;
  let columns = pager ? 110n : multiline ? 16n : 80n;
  let pagerRows = 0;
  const pagerStops = [];
  let confirmed = false;
  let confirmationEnd = 0;
  const appendKeys = keys => { input = Buffer.concat([input, Buffer.from(keys)]); };
  let activityCore, activityExit, markers = "", deliver = false;
  let exitCode;
  const output = [];
  const builtinOutput = [];
  const typingKeys = ["echo abc", "\x1b[0;1;100:101:102u", "\x1b[127u", "\x1b[127;1:3u", "\x1b[103u\x1b[0;1;103u", "\x1b[13u", "\x04"];
  const typingCalls = [];
  const transitions = [];
  const openHandles = new Set([0n, 1n, 2n]);
  let nextHandle = 6n;
  const closed = [];
  const redirectedWrites = [];
  let foregroundWaits = 0;
  let continued = 0;
  let terminated = 0;
  let hereWrites = 0;
  let imeStarts = 0;
  let imePolls = 0;
  let launcherDone = false, launcherSignal = false, launcherWaits = 0, startupClock = 0n, lastClock = 0n;
  const firstJob = scenario === 'pty' && imeStartup !== 'ready';
  let pairs = 0, statusRequest = Buffer.alloc(0), statusDeadline = 0n;
  const readyReply = () => words(0x314d495a, 144, 0, 0, 0, 0, 2, 0);
  let statusReply = readyReply();
  if (imeStartup === 'absent') { statusReply.writeBigInt64LE(-2n, 40); statusReply.writeBigInt64LE(0n, 48); }
  let signalAction = false;
  let signalInterrupted = false;
  let signalConsumed = false;
  let ready = false;
  let readCount = 0;
  let prompts = 0;
  let timeouts = 0;
  let probes = 0;
  let shortRead = false;
  let bulkRead = false;
  const promptInput = ["\u001b[?0uecho one\n", command + "\r", "echo two\n\u0004"];

  // Schedule the real probe before returning the launch completion. It shares
  // the slave with the parent, but owns its address space and ZCP3 binding.
  function startActivity() {
    const info = Buffer.alloc(4096);
    words(0, 0, 0, 0, startup + 40n, 82, 14, 30).copy(info);
    const guest = new ZbinRuntime({
      extraMappings: [{ kind: "ram", start: startup, memory: info, readable: true, writable: false, executable: false }],
      platform: { svc(frame, _, { memory }) {
        const [endpoint, generation, queue, tag, op, object, ip, ic, xp, xc, deadline, cq] = decode(frame);
        assert.deepEqual([endpoint, generation, queue, object], [82n, 14n, 30n, 0n]);
        assert.equal(foreground, 71n);
        const request = Buffer.concat(vectors(memory, ip, ic).map(([a, n]) => Buffer.from(memory.readRange(a, n))));
        let status = 0;
        let reply = Buffer.alloc(0);
        switch (Number(op)) {
          case 1: reply = words(71, 50, 71, 1000, 1000); break;
          case 4: activityExit = decode(request)[0]; break;
          case 7: {
            assert.deepEqual(decode(request), [0n, 1n]);
            assert.equal(mode, 0n, "foreground read must not echo or require Enter");
            if (!deliver) return null;
            const phase = markers.at(-1);
            if (phase === "W") {
              assert.ok(deadline > clock); columns = 72n; clock = deadline; status = 13;
            } else {
              const key = { A: "a", R: "s", S: "i", I: "\x03", C: "w", D: "q" }[phase];
              assert.ok(key, markers);
              reply = counted(key);
            }
            break;
          }
          case 8: {
            const data = request.subarray(16);
            const mark = new RegExp(`${esc}\\[3;1H([A-Z])${esc}\\[3;4H`).exec(data.toString());
            if (mark) markers += mark[1];
            reply = words(data.length); break;
          }
          case 41: reply = words(clock++, 0); break;
          case 46: reply = words(columns, 24, mode, foreground); break;
          case 47: {
            const [fd, width, height, flags, owner] = decode(request);
            assert.deepEqual([fd, width, height, owner], [0n, columns, 24n, 71n]);
            mode = flags; break;
          }
          case 52: reply = Buffer.concat([words(0, 1, 71, 50, 1000, 71, 50, 1), counted("activityprobe")]); break;
          default: assert.fail(`unexpected Activity operation ${op}`);
        }
        let used = 0;
        for (const [address, capacity] of vectors(memory, xp, xc)) {
          const chunk = reply.subarray(used, used + Number(capacity));
          if (chunk.length) memory.writeRange(address, BigInt(chunk.length), chunk);
          used += chunk.length;
        }
        assert.equal(used, reply.length);
        memory.writeRange(cq, 64n, words(endpoint, generation, queue, tag, status, used, 0, clock++));
        return status;
      } },
    });
    return guest.loadExecutable(activityImage, { registers: [0n, startup] }).core;
  }

  function runActivity(expected) {
    const result = activityCore.runSlice(20_000_000);
    assert.equal(result.kind, expected, result.fault?.detail ?? `Activity at ${markers}`);
  }

  // An isolated ZKABI2 peer. These requests never reach the host FS or a guest root.
  const runtime = new ZbinRuntime({
    extraMappings: [
      { kind: "ram", start: startup, memory: initial, readable: true, writable: false, executable: false },
      { kind: "ram", start: heap, memory: Buffer.alloc(4 * 1024 * 1024), readable: true, writable: true, executable: false },
    ],
    platform: {
      svc(frame, _sq, { memory }) {
        const [endpoint, generation, queue, tag, op, object, ip, ic, xp, xc, deadline, cq] = decode(frame);
        assert.deepEqual([endpoint, generation, queue], binding);
        assert.equal(object, 0n);
        const request = Buffer.concat(vectors(memory, ip, ic).map(([addr, len]) => Buffer.from(memory.readRange(addr, len))));
        const fd = request.length >= 8 ? request.readBigUInt64LE() : 0n;
        let status = 0;
        let response = Buffer.alloc(0);
        switch (Number(op)) {
          case 1: response = words(50, 1, 50, 1000, 1000); break;
          case 100:
          case 2: {
            if (op === 2n && request.subarray(0, 16).equals(counted("/bin/ime"))) {
              assert.equal(loginStart, true, "only the login launch request may start IME");
              assert.deepEqual(request, Buffer.concat([
                counted("/bin/ime"), counted(Buffer.concat(["ime", "start", "--quiet"].map(counted))),
                counted(Buffer.concat(env.map(counted).concat([counted("PWD=/")]))), counted(words(0, 0, 1, 1, 2, 2)),
              ]));
              if (imeStarts > 0) {
                assert.ok(imeStartup === 'absent' && imeStarts === 1 && launcherDone && statusReply.length === 0);
                assert.equal(openHandles.size, 3);
                launcherDone = false; pairs = 0; statusRequest = Buffer.alloc(0); statusReply = readyReply();
              }
              imeStarts++;
              assert.equal(foreground, 50n);
              if (imeStarts === 1) assert.ok(ready && mode === 0n, "IME helper starts after input is armed");
              if (live && imeStartup === 'denied') status = 3;
              else if (live || firstJob) { response = words(72); if (imeStarts === 1) startupClock = lastClock; }
              else status = 10;
              break;
            }
            if (scenario === "pty") {
              assert.ok(position >= beforeEnter.length + Buffer.byteLength(enter));
              assert.equal(mode, 7n, "restore slave mode before spawning");
              if (firstJob) assert.ok(launcherDone, 'op100 overtook startup handoff or cleanup');
            }
            assert.equal(child, false);
            const stage = Buffer.concat([
              counted(activity ? "/bin/activityprobe" : "/bin/probe"),
              counted(activity ? counted("activityprobe") : Buffer.concat([counted("/bin/probe"), counted("文"), counted("")])),
              counted(Buffer.concat(env.map(counted).concat([counted("PWD=/")]))),
              counted(redirected ? words(0, 0, 9, 1, 10, 2) : here ? words(8, 0, 1, 1, 2, 2) : words(0, 0, 1, 1, 2, 2)),
            ]);
            assert.equal(op, interactive ? 100n : 2n);
            assert.deepEqual(request, interactive ? Buffer.concat([words(2, 0, 7, 1), counted(stage)]) : stage);
            child = true;
            childWaiting = true;
            if (interactive) {
              assert.equal(foreground, 50n);
              assert.equal(ready, false);
              foreground = 71n; mode = 7n;
              response = words(71, 801, 71, 901);
              if (activity) {
                activityCore = startActivity();
                runActivity("service-wait");
                assert.equal(markers, "A");
                assert.equal(mode, 0n);
              }
            } else response = words(71);
            break;
          }
          case 83: {
            const [pid, flags] = decode(request);
            if ((live || firstJob) && pid === 72n) {
              assert.ok(!launcherDone, 'launcher was already reaped');
              if (flags === 0n) {
                assert.equal(foreground, 50n);
                assert.ok(deadline > 0n, 'wait must be bounded');
                assert.ok(launcherSignal || firstJob && position >= beforeEnter.length + Buffer.byteLength(enter)
                  || live && prompts >= 2 && position > 0, 'startup blocked editing');
                launcherWaits++;
                if (!launcherSignal) {
                  assert.equal(deadline, startupClock + 5000000000n);
                  if (imeStartup === 'hung' || imeStartup === 'not-ready') { clock = deadline; status = 13; break; }
                } else assert.equal(deadline, lastClock + 1000000000n);
                launcherDone = true;
                response = words(72, 1, launcherSignal ? 143 : 0);
                break;
              }
              assert.equal(flags, 1n, 'prompt/render may only poll');
              imePolls++;
              launcherDone = imeStartup === 'early-exit' || imeStartup === 'ready' && imePolls > 1;
              response = launcherDone ? words(72, 1, imeStartup === 'early-exit' ? 3 : 0) : words(0, 0, 0);
              break;
            }
            if (firstJob && ['handoff', 'absent'].includes(imeStartup) || live && imeStartup === 'ready') {
              assert.equal(statusReply.length, 0, 'foreground changed before the terminal replied');
              assert.equal(openHandles.size, 3);
            }
            assert.equal(pid, interactive ? 0n : 71n);
            if (jobs && flags === 3n) { response = words(0, 0, 0); break; }
            assert.equal(flags, 2n);
            assert.ok(child && !reaped);
            assert.equal(openHandles.size, 3);
            if (interactive) assert.equal(foreground, jobs && terminated ? 50n : 71n);
            if (activity) {
              assert.equal(mode, 0n, "Shell overwrote Activity raw mode before its first key");
              deliver = true;
              runActivity("halt");
              assert.equal(activityExit, 0n);
              assert.equal(mode, 7n);
            }
            childWaiting = false;
            if (jobs && !terminated) {
              assert.equal(mode, foregroundWaits++ === 0 ? 7n : 4n);
              mode = 4n;
              response = words(71, 2, 20);
            } else {
              if (jobs) assert.equal(terminated, 1);
              reaped = true;
              response = words(71, 1, 0);
            }
            break;
          }
          case 84: {
            assert.ok(signals);
            const [action, sig, value] = decode(request);
            if (action === 1n) {
              assert.deepEqual([sig, value], [15n, 2n]);
              signalAction = true;
              response = words(0);
            } else if (action === 2n) {
              assert.deepEqual([sig, value], [0n, 0n]);
              assert.ok(signalInterrupted);
              response = words(32768);
            } else {
              assert.deepEqual([action, sig, value], [3n, 15n, 0n]);
              signalConsumed = true;
              response = words(1);
            }
            break;
          }
          case 4: exitCode = Number(fd); break;
          case 5:
            if (redirected && request.subarray(16).equals(Buffer.from("/fixture/out"))) {
              assert.equal(fd, nextHandle === 6n ? 22n : 38n);
              openHandles.add(nextHandle);
              response = words(nextHandle++);
            } else status = 10; // no startup files
            break;
          case 6:
            assert.ok(fd > 2n && openHandles.delete(fd));
            closed.push(fd);
            break;
          case 7: {
            if (fd === 92n) {
              assert.equal(deadline, statusDeadline);
              assert.deepEqual(statusRequest, words(0x314d495a, 16, 0, 0, 0, 0, 0, 0));
              if (imeStartup === 'status-timeout') { clock = deadline; status = 13; break; }
              const piece = statusReply.subarray(0, 7);
              statusReply = statusReply.subarray(piece.length);
              response = counted(piece);
              break;
            }
            assert.equal(fd, 0n);
            assert.equal(foreground, 50n);
            assert.equal(mode, 0n);
            const requested = Number(request.readBigUInt64LE(8));
            assert.ok(requested > 1, "PTY read must accept a multi-byte delivery");
            if (typing) {
              const bytes = Buffer.from(readCount++ === 0 ? "\x1b[?0u" : typingKeys[readCount - 2] ?? "");
              typingCalls.push({ calls: 1, writes: 0, clocks: 0 });
              shortRead ||= bytes.length === 1;
              bulkRead ||= bytes.length > 1;
              response = counted(bytes);
              break;
            }
            if (pager && !pagerKitty && confirmed && timeouts === 0) {
              assert.ok(deadline > clock);
              clock = deadline;
              timeouts++;
              status = 13;
              break;
            }
            if (live && timeouts === 0 && position === 0) {
              assert.ok(deadline > clock, "the probe has a real deadline");
              clock = deadline;
              timeouts++;
              status = 13;
              break;
            }
            if (live && position === 2) {
              assert.equal(deadline, 0n, "CSI does not arm the legacy Esc timer");
              clock += 250000000n;
            }
            if (signalAction && !signalInterrupted) {
              signalInterrupted = true;
              status = 12;
              break;
            }
            const limits = [1, 2, 17, 64];
            let count = Math.min(requested, limits[readCount++ % limits.length]);
            if (vi && position < delayedCommit) count = Math.min(count, delayedCommit - position);
            if (vi && position === delayedCommit) {
              clock += 250000000n;
              if (deadline !== 0n) { status = 13; break; }
            }
            if (live && position === 0) count = 2; // ESC [ first, then a delayed ?0u tail.
            if (signals && !signalAction) count = Math.min(count, input.indexOf(13, position) + 1 - position);
            const bytes = input.subarray(position, position + count);
            position += bytes.length;
            shortRead ||= bytes.length === 1;
            bulkRead ||= bytes.length > 1;
            response = Buffer.concat([words(bytes.length), bytes]);
            break;
          }
          case 8:
            assert.ok(openHandles.has(fd));
            if (fd === 91n) {
              assert.equal(deadline, statusDeadline);
              const piece = request.subarray(16, 25);
              statusRequest = Buffer.concat([statusRequest, piece]);
              response = words(piece.length);
              break;
            }
            if (interactive && fd === 2n) {
              const bytes = request.subarray(16).toString();
              if (bytes.includes("TextInput=text")) {
                assert.equal(mode, 0n, "publish input only on the ready slave");
                assert.equal(foreground, 50n);
                ready = true;
              }
              if (bytes.includes("TextInput=off")) ready = false;
               if (bytes === "\u001b[?u") probes++;
              if (pager && bytes.endsWith("possibilities? (y or n) ")) {
                assert.equal(confirmed, false);
                confirmed = true;
                appendKeys(pagerKitty ? "\x1b[121;1:3u\x1b[121u\x1b[0;1;121u" : "\x1b[?0uy");
                confirmationEnd = input.length;
                if (pagerKitty) appendKeys("\x1b[121;1:3u");
              }
              if (pager && /^[ab]\d{9}/.test(bytes)) {
                assert.ok(position >= confirmationEnd, "physical y drew candidates before text confirmed");
                assert.ok(bytes.endsWith("\r\n") && bytes.length - 2 <= Number(columns));
                pagerRows++;
              }
              if (pager && bytes === "--More--") {
                pagerStops.push(pagerRows);
                if (pagerStops.length === 1) appendKeys(pagerKitty ? "\x1b[57414;1:3u\x1b[57414u\x1b[57414;1:3u" : "\r");
                else if (pagerStops.length === 2 && pagerKitty) appendKeys("\x1b[113;1;113:120u\x1b[113;1:3;113upager-first\r\x04");
                else assert.fail("unexpected extra page");
              }
              if (pager && !pagerKitty && pagerRows === 25 && pagerStops.length === 1 && /^\rroot@zeros:.*echo \/bin\//.test(bytes)) {
                appendKeys("pager-first\r\x04");
              }
              if (live && bytes === "root@zeros:/$ ") {
                assert.ok(ready && mode === 0n && foreground === 50n, "prompt appeared before input was accepted");
                const keys = promptInput[prompts++];
                if (keys) input = Buffer.concat([input, Buffer.from(keys)]);
              }
            }
            if (here && fd === 7n) {
              hereWrites++;
              assert.deepEqual(request.subarray(16), hereBody);
              if (writeFailure) { status = 6; break; }
              response = words(request.length - 16);
              break;
            }
            (fd > 2n ? redirectedWrites : output).push(request.subarray(16));
            if ((keypad || vi || typing || pager) && fd === 1n) builtinOutput.push(request.subarray(16));
            response = words(request.length - 16);
            break;
          case 14:
            assert.ok(openHandles.has(fd));
            openHandles.add(nextHandle);
            response = words(nextHandle++);
            break;
          case 86:
            assert.equal(foreground, 50n);
            assert.deepEqual(decode(request), [0n, 2n, 93n, 90n]);
            assert.equal(deadline, lastClock + 500000000n);
            statusDeadline = deadline;
            break;
          case 13:
            if (firstJob || live) {
              assert.ok(launcherDone && !launcherSignal);
              assert.ok(pairs < 2);
              const read = 90n + 2n * BigInt(pairs++);
              openHandles.add(read); openHandles.add(read + 1n);
              response = words(read, read + 1n);
              break;
            }
            assert.ok(here && !oom);
            openHandles.add(6n); openHandles.add(7n); nextHandle = 8n;
            response = words(6, 7);
            break;
          case 15:
            if (request.equals(counted(activity ? "/bin/activityprobe" : "/bin/probe"))) response = words(20, 1, 512, 0, 493, 1000, 1000);
            else status = 10;
            break;
          case 16:
            assert.ok(completing || pager);
            if (pager) {
              const [snapshot, cursor] = decode(request.subarray(0, 16));
              assert.deepEqual(request.subarray(16), counted("/bin"));
              assert.ok(cursor === 0n && snapshot === 0n || cursor === 200n && snapshot === 99n);
              const start = Number(cursor);
              const end = Math.min(start + 200, pagerCount);
              response = Buffer.concat([words(99, end, Number(end === pagerCount)), ...Array.from({ length: end - start }, (_, offset) => {
                const i = start + offset;
                return Buffer.concat([words(20 + i, 1, 512, 0, 493, 1000, 1000), counted(`${i % 2 ? "a" : "b"}${String(i).padStart(9, "0")}`)]);
              })]);
              break;
            }
            assert.deepEqual(request, Buffer.concat([words(0, 0), counted("/bin")]));
            response = Buffer.concat([words(99, multiline ? 2 : 1, 1), words(20, 1, 512, 0, 493, 1000, 1000), counted("probe"),
              ...(multiline ? [words(21, 1, 512, 0, 493, 1000, 1000), counted("program")] : [])]);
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
            if (fd === 72n) {
              assert.ok(!launcherDone && !launcherSignal);
              assert.ok(imeStartup === 'hung' || imeStartup === 'not-ready');
              assert.equal(foreground, 50n);
              assert.deepEqual(decode(request), [72n, 4n]);
              launcherSignal = true;
              break;
            }
            assert.equal(jobs, true);
            const [, signal] = decode(request);
            assert.equal(fd, 71n);
            if (signal === 3n) {
              assert.equal(foreground, continued++ === 0 ? 71n : 50n);
            } else { assert.equal(signal, 4n); assert.equal(foreground, 50n); terminated++; }
            break;
          }
          case 30: response = counted("/"); break;
          case 41: lastClock = clock; response = words(clock++, 0); break;
          case 46:
            assert.ok(fd === 0n || fd === 2n);
            if (fd === 2n && scenario === "cursor-redirected") status = 1;
            else response = words(columns, pager ? 27 : 24, mode, foreground);
            break;
          case 47:
            assert.equal(fd, 0n);
            assert.ok(!childWaiting, "no parent mode change between launch and child event");
            [, , , mode, foreground] = decode(request);
            if (foreground !== 50n) {
              assert.ok(jobs && foregroundWaits === 1 && continued === 0, "only fg may transfer an existing job");
              assert.deepEqual([mode, foreground], [4n, 71n]);
              childWaiting = true;
            }
            transitions.push([mode, foreground]);
            break;
          case 49: throw new Error("op100 already established the process group");
          case 52: response = Buffer.concat([words(0, 1, 50, 1, 1000, 50, 50, 1), counted("sh")]); break;
          case 70: response = words(1000, 1000, 1000, 1000); break;
          default: assert.fail(`unexpected ZKABI2 operation ${op}`);
        }
        if (typing && typingCalls.length && op !== 7n) {
          const sample = typingCalls.at(-1);
          sample.calls++;
          if (op === 41n) sample.clocks++;
          if (op === 8n && fd === 2n) sample.writes++;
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
      },
    },
  });
  const { core } = runtime.loadExecutable(shell, { registers: [0n, startup], libraries });
  let result;
  for (let slice = 0; slice < (oom ? 5000 : here ? 256 : 128); slice++) {
    result = core.runSlice(1_000_000);
    if (result.kind !== "limit" && result.kind !== "yield") break;
  }
  const text = Buffer.concat(output).toString("utf8");
  const diagnostic = `${scenario} (${position}/${input.length} input bytes): ${text.slice(-1500)}`;
  assert.equal(result.kind, "halt", result.kind === "fault" ? `${diagnostic}\n${result.fault.detail}` : diagnostic);
  assert.equal(exitCode, 0, diagnostic);
  assert.equal(child, !selfCheck && !oom && !writeFailure && !incompletePaste && !cursor && !keypad && !vi && !typing && !pager, diagnostic);
  if (pager) {
    assert.equal(confirmed, true);
    assert.deepEqual(pagerStops, pagerKitty ? [24, 25] : [24], diagnostic);
    assert.equal(pagerRows, 25, diagnostic);
    assert.equal(Buffer.concat(builtinOutput).toString(), "/bin/pager-first\n", diagnostic);
    assert.equal(timeouts, pagerKitty ? 0 : 1);
  }
  if (typing) {
    assert.equal(Buffer.concat(builtinOutput).toString(), "abcdeg\n");
    assert.deepEqual(typingCalls.slice(1, 6), [
      { calls: 2, writes: 1, clocks: 0 }, // eight legacy text bytes
      { calls: 3, writes: 1, clocks: 1 }, // three Kitty text scalars
      { calls: 3, writes: 1, clocks: 1 }, // backspace press
      { calls: 2, writes: 0, clocks: 1 }, // backspace release
      { calls: 3, writes: 1, clocks: 1 }, // physical key + committed text
    ]);
    assert.ok(output.some(frame => frame.toString().endsWith("echo abcdeg\r\n")), "Enter redraw and CRLF share one write");
  }
  assert.equal(reaped, child, diagnostic);
  if (activity) assert.equal(markers, "ARSICWD");
  if (multiline) {
    assert.match(text, /heading\r\nP> /);
    assert.match(text, /\/bin\/pro\r\nprobe\r\nprogram\r\n\rheading\r\nP> \/bin\/pro/);
    assert.ok(text.includes(`${esc}[H${esc}[2J\rheading\r\nP> /bin/pro\b`));
  }
  if (keypad) {
    assert.equal(Buffer.concat(builtinOutput).toString(), "0123456789./*-+=,()\n1234\n12,3\n88\n", diagnostic);
  }
  if (vi) assert.equal(Buffer.concat(builtinOutput).toString(), "xAz\nxAz\nXhYab\nterminal-out 2> terminal-err\n", diagnostic);
  if (redirected) {
    assert.equal(Buffer.concat(redirectedWrites).toString(), "local\n");
    assert.deepEqual(closed, [6n, 7n, 8n, 9n, 10n]);
  }
  if (here) {
    assert.equal(position, input.length, "Shell recovered through the closing delimiter and next command");
    assert.equal(hereWrites, oom ? 0 : 1);
    if (oom) assert.match(text, /here-document too large/);
    if (writeFailure) assert.match(text, /here-document write failed/);
    assert.deepEqual([...openHandles], [0n, 1n, 2n]);
  }
  if (jobs) {
    assert.equal(foregroundWaits, 2);
    assert.equal(continued, 2);
    assert.equal(terminated, 1);
  }
  if (signals) {
    assert.equal(signalConsumed, true, `${diagnostic}; installed=${signalAction}, interrupted=${signalInterrupted}`);
    assert.match(text, /\bcaught\n/);
  }
  if (interactive) {
    assert.equal(imeStarts, imeStartup === 'absent' ? 2 : loginStart ? 1 : 0);
    assert.equal(probes, 1);
    assert.ok(shortRead && bulkRead, "exercised both short and multi-byte returns");
    assert.match(text, /TextInput=text/);
    assert.match(text, /TextInput=off/);
    if (scenario === "pty") assert.match(text, /paste discarded/);
    assert.ok(transitions.some(([flags, group]) => flags === 0n && group === 50n));
    assert.deepEqual(transitions.at(-1), [7n, 50n]);
  }
  const blink = [...text.matchAll(new RegExp(`${esc}\\]1337;CursorBlink=(\\d+)${bel}`, 'g'))].map(match => Number(match[1]));
  if (scenario === "cursor") assert.deepEqual(blink, [500, 0, 250, 5000, 500, 0, 500, 0, 100, 500, 0]);
  else if (!interactive || scenario === "cursor-redirected") assert.deepEqual(blink, []);
  else assert.deepEqual(blink, [500]);
  if (firstJob) {
    assert.ok(launcherDone);
    assert.equal(launcherWaits, ['hung', 'absent'].includes(imeStartup) ? 2 : 1);
    assert.equal(launcherSignal, imeStartup === 'hung');
  }
  if (live) {
    assert.equal(prompts, 4);
    if (imeStartup === 'not-ready') assert.ok(imePolls > 1 && launcherSignal && launcherDone);
    else assert.equal(imePolls, ({ ready: 2, 'early-exit': 1, denied: 0 })[imeStartup]);
    assert.equal(timeouts, 1);
    assert.match(text, /\bone\n/);
    assert.match(text, /\btwo\n/);
    assert.doesNotMatch(text, new RegExp(`\\?0u|${esc}\\[>(?:29|31)u`));
  }
}

export async function runShellChecks(scenarios, inspect) {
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
    if (inspect) await inspect(ZerOS.Hardware.Cpu.ZbinRuntime, image, libraries);
    for (const scenario of scenarios) {
      const entrySources = [scenario, ...sources.filter(file => file !== entry)].map(file => path.join(app, file));
      const executable = scenario.endsWith("-check.obr") ? compile(work, entrySources, path.basename(scenario) + ".zbin")
        : scenario === "heredoc-oom" ? compile(work, shellSources, "sh-small-heap.zbin", ["--heap-bytes", "1048576"]) : image;
      const activityImage = scenario === "activity-foreground"
        ? compile(work, [path.join(repo, "Toolchain/fixtures/activity.obr")], "activityprobe.zbin") : null;
      runShell(ZerOS.Hardware.Cpu.ZbinRuntime, executable, libraries, scenario, activityImage);
      if (scenario === 'pty') {
        for (const startup of ['handoff', 'hung', 'absent', 'status-timeout']) {
          runShell(ZerOS.Hardware.Cpu.ZbinRuntime, executable, libraries, scenario, activityImage, startup);
        }
      }
      if (scenario === 'prompt-ready') {
        for (const startup of ['not-ready', 'early-exit', 'denied']) {
          runShell(ZerOS.Hardware.Cpu.ZbinRuntime, executable, libraries, scenario, activityImage, startup);
        }
      }
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  await runShellChecks(["batch", "pty", "prompt-ready", "incomplete-paste", "redirection", "jobs", "signals", "completion", "multiline-completion", "cursor", "cursor-redirected", "keypad",
    "vi-input", "typing-svc", "pager-kitty", "pager-legacy", "activity-foreground", "edit-check.obr", path.join("Builtin", "builtin-check.obr")]);
  console.log("sh-zbin-pty: batch, PTY, redirection, job control, signals, completion and editor/builtin self-checks");
}
