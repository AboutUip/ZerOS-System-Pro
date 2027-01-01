/* Real termio and command entry points executed through terminal/ttyname Wire requests. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { counted, processService, stdlibTest, words } from "./stdlib-test-runtime.mjs";
import { runSupervisorCapacity } from "./fixtures/capacity-runtime.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const { work, compile, execute, printLibrary, scratchMemory } = await stdlibTest("termio-native");
try {
  const image = compile("termio-wire", `#VERSION 2
import obr.term.termio;
import obr.sys.status;
deRfun main(): int {
  try {
    if (!obr::termio::isTerminal(37L) || obr::termio::isTerminal(3L) || obr::termio::isTerminal(4L)
        || obr::termio::isTerminal(5L) || obr::termio::isTerminal(6L) || obr::termio::isTerminal(-1L)) return 1;
    if ((obr::termio::pathOf(0L)?) != "/dev/console" || (obr::termio::pathOf(37L)?) != "/dev/pts/37") return 2;
    try { obr::termio::pathOf(3L); return 3; }
    catch (fail bad) { if (bad.code != (long)obr::status::Status::NotTerminal) return 4; }
    try { obr::termio::pathOf(5L); return 5; }
    catch (fail bad) { if (bad.code != (long)obr::status::Status::BadHandle) return 6; }
    try { obr::termio::pathOf(0L); return 7; }
    catch (fail bad) { if (bad.code != (long)obr::status::Status::NoTerminal) return 8; }
    try { obr::termio::isTerminal(37L); return 9; }
    catch (fail bad) { if (bad.code != (long)obr::status::Status::Guarded) return 10; }
    try { obr::termio::pathOf(37L); return 11; }
    catch (fail bad) { if (bad.code != (long)obr::status::Status::Io) return 12; }
    try { obr::termio::isTerminal(37L); return 14; }
    catch (fail bad) { if (bad.code != (long)obr::status::Status::Io) return 15; }
    if ((obr::termio::path()?) != "/dev/console") return 16;
    try { obr::termio::path(); return 17; }
    catch (fail bad) { if (bad.code != (long)obr::status::Status::NoTerminal) return 18; }
  } catch (fail bad) { return 13; }
  return 0;
}
`);
  const calls = [
    [46, 37, words(80, 24, 7, 9)], [46, 3, null, 21], [46, 4, null, 21],
    [46, 5, null, 24], [46, 6, null, 30], [72, 0, counted("/dev/console")],
    [72, 37, counted("/dev/pts/37")], [72, 3, null, 21], [72, 5, null, 24], [72, 0, null, 30],
    [46, 37, null, 31], [72, 37, null, 14], [46, 37, null, 14],
    [72, -1, counted("/dev/console")], [72, -1, null, 30], [4, 0],
  ];
  let index = 0;
  const wire = processService([], ({ op, input }) => {
    const [operation, fd, data, status] = calls[index++];
    assert.equal(op, operation);
    assert.deepEqual(input, words(fd));
    return { data: data ?? undefined, status };
  });
  assert.equal(execute("termio-wire", image, wire.options, wire.load), 0n);
  assert.equal(index, calls.length);

  const libraries = [printLibrary()];
  const tty = "/dev/console\n";
  const suites = {
    tty: [
      { args: [], status: 0, queries: [46, 72], stdout: tty },
      { args: [], modeError: 21, status: 1, queries: [46], stdout: "not a tty\n" },
      { args: [], pathError: 21, status: 1, queries: [46, 72], stdout: "not a tty\n" },
      { args: ["-s"], pathError: 14, status: 0, queries: [46] },
      { args: ["-s"], modeError: 14, status: 1, queries: [46] },
      { args: ["-s"], modeError: 21, status: 1, queries: [46] },
      { args: ["--quiet"], status: 0, queries: [46] },
      { args: ["--quiet"], modeError: 21, status: 1, queries: [46] },
      { args: ["--silent"], status: 0, queries: [46] },
      { args: ["operand"], status: 2, stderr: "tty: too many operands\n" },
      { args: ["--bad"], status: 1, stderr: "tty: invalid option\n" },
      { args: ["--help"], status: 0, stdout: "usage: tty [-s] [--silent] [--quiet] [-h] [--help] [--]\n" },
      { args: [], status: 1, queries: [46, 72], writeError: true, stdout: tty, stderr: "tty: write error\n" },
    ],
    test: [
      { args: ["-t", "37"], status: 0, queries: [46] },
      { args: ["-t", "3"], modeError: 21, status: 1, queries: [46] },
      { args: ["-t", "37"], modeError: 14, status: 2, queries: [46], stderr: "test: invalid expression\n" },
      { args: ["-t", "text"], status: 2, stderr: "test: invalid expression\n" },
    ],
  };
  for (const [command, scenarios] of Object.entries(suites)) {
    const source = fs.readFileSync(path.join(repo, "ZerOS-PRO/Resource/Bin", `${command}.obr`), "utf8");
    const binary = compile(command, source.replace(/^#DYN\s*$/mu, ""));
    for (const { args, status, queries = [], stdout = "", stderr = "", modeError, pathError, writeError } of scenarios) {
      const output = [];
      const errors = [];
      const requested = [];
      let writes = 0;
      const peer = processService([command, ...args], ({ op, input }) => {
        if (op === 46 || op === 72) {
          requested.push(op);
          assert.deepEqual(input, words(command === "tty" ? 0 : Number(args[1])));
          const status = op === 46 ? modeError : pathError;
          if (status) return { status };
          return { data: op === 46 ? words(80, 24, 7, 9) : counted("/dev/console") };
        }
        if (op === 18) return memory.allocate(input);
        if (op === 19) return memory.release(input);
        if (op === 8) {
          const bytes = input.subarray(16);
          assert.equal(input.readBigUInt64LE(8), BigInt(bytes.length));
          const fd = input.readBigUInt64LE();
          if (fd === 1n) {
            writes++;
            // Fail the command flush; the normal exit flush then retries pending bytes.
            if (writeError && writes === 1) return { status: 14 };
            output.push(bytes);
          } else {
            assert.equal(fd, 2n);
            errors.push(bytes);
          }
          return { data: words(bytes.length) };
        }
        assert.equal(op, 4);
      });
      const load = { ...peer.load, libraries };
      const memory = scratchMemory(binary, peer.options, load, 1024 * 1024);
      const label = `${command} ${args.join(" ")} (mode ${modeError ?? 0}, path ${pathError ?? 0}, write ${Boolean(writeError)})`;
      execute(label, binary, peer.options, load);
      assert.equal(peer.calls.at(-1)?.op, 4);
      assert.deepEqual(peer.calls.at(-1).input, words(status), label);
      assert.deepEqual(requested, queries);
      assert.equal(Buffer.concat(output).toString("utf8"), stdout);
      assert.equal(Buffer.concat(errors).toString("utf8"), stderr);
      assert.equal(writes, writeError ? 2 : stdout ? 1 : 0);
    }
  }
  const kernel = fs.readFileSync(path.join(repo, "ZerOS-PRO/Kernel/Sys/kabi.obr"), "utf8");
  assert.match(kernel, /if \(!device && writing && actual > 0L\) \{ syscallPtySignal\(table, fd\); \}/u);
  const syscall = fs.readFileSync(path.join(repo, "ZerOS-PRO/Kernel/Sys/syscall.obr"), "utf8");
  const route = /^deRfun syscallPtySignal\([\s\S]*?^\}/mu.exec(syscall)?.[0];
  assert.ok(route);
  const signalProbe = fs.readFileSync(path.join(repo, "Toolchain/fixtures/pty-signal-native.obr"), "utf8");
  assert.equal(runSupervisorCapacity(`import memory;\n${route}\n${signalProbe}`, { modules: [] }), 0,
    "the kernel helper delivers only pending master signals to the foreground group");
  console.log("termio-native: SDK and command Wire cases and PTY signal routing passed");
  assert.equal(runSupervisorCapacity(`import cpu;
import proc;
import fd;
import ptty;
import vfs;
import Share;
import kabi;
import memory;
deRfun terminalReply(long pid, long handle, long room, long status, long size, string expected): boolean {
  long sq = 100000L; long cq = 100128L; long iv = 100192L; long ov = 100224L;
  long input = 100256L; long output = 100384L;
  kabiStore(sq, 1L); kabiStore(sq + 8L, 1L); kabiStore(sq + 16L, 1L);
  kabiStore(sq + 24L, kabiLoad(sq + 24L) + 1L); kabiStore(sq + 32L, 72L);
  kabiStore(sq + 48L, iv); kabiStore(sq + 56L, 1L);
  kabiStore(sq + 64L, ov); kabiStore(sq + 72L, 1L); kabiStore(sq + 88L, cq);
  kabiStore(iv, input); kabiStore(iv + 8L, 8L); kabiStore(input, handle);
  kabiStore(ov, output); kabiStore(ov + 8L, room);
  memory::repeat(output, 90L, 64L);
  long used = status == 0L ? size : 0L;
  long detail = status == 11L ? size : 0L;
  return kabiDispatch(procCore(pid), pid, sq) == status && kabiLoad(cq + 32L) == status
      && kabiLoad(cq + 40L) == used && kabiLoad(cq + 48L) == detail
      && memory::loadOctet(output + used) == 90L
      && (used == 0L || (kabiLoad(output) == size - 8L && vfsCountedText(output) == expected));
}
deRfun main(): int {
  if (cpuInit() != 0L || vfsInit() != 0L || fdTableAlloc() != 0L || procAlloc(0L) != 1L) return 1;
  long pid = procAlloc(1L);
  if (pid < 2L || procSetCurrent(pid) != 0L || procBindCore(pid, threadCore(threadPrimary(pid))) != 0L) return 2;
  long table = procFdTable(pid);
  if (procSetCtty(pid, 11L) != 0L) return 3;
  long console = fdHandle(table, fdOpenNode(table, 11L, 0L));
  long file = fdHandle(table, fdOpenNode(table, 6L, 0L));
  long readFd = -1L; long writeFd = -1L;
  if (fdPipe(table, &readFd, &writeFd) != 0L) return 4;
  long pty = pttyOpenMaster(procEuid(pid), pid);
  long slave = fdHandle(table, fdOpenPty(table, 11L, 0L, pty, 2L));
  if (pty < 0L || slave < 0L || file < 0L || console < 0L) return 5;
  if (!terminalReply(pid, -1L, 20L, 0L, 20L, "/dev/console")) return 6;
  if (!terminalReply(pid, console, 19L, 11L, 20L, "")
      || !terminalReply(pid, console, 20L, 0L, 20L, "/dev/console")) return 7;
  string name = "/dev/pts/0";
  if (pty != 0L) return 12;
  if (!terminalReply(pid, slave, 64L, 0L, 8L + (long)length(name), name)) return 8;
  if (!terminalReply(pid, file, 64L, 21L, 0L, "") || !terminalReply(pid, fdHandle(table, readFd), 64L, 21L, 0L, "")) return 9;
  if (!terminalReply(pid, 9999L, 64L, 24L, 0L, "")) return 10;
  if (procSetCtty(pid, -1L) != 0L || !terminalReply(pid, -1L, 64L, 30L, 0L, "")) return 11;
  return 0;
}`), 0, "real terminal-path Wire status, counted output and sentinel checks");
  console.log("termio-native: kernel terminal-path Wire checks passed");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
