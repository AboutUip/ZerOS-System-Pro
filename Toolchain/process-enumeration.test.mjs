/**
 * Real guest coverage for obr.proc.process enumeration/liveness and tail --pid.
 *
 * The standard headless build is not present in this worktree.  This probe uses
 * the preserved headless product bundles, supplies their worker bootstrap in a
 * temporary directory, and rebuilds the current firmware/kernel into that
 * temporary guest Root.  It compiles fresh guest programs and stages them under
 * unique /bin and /temp names.  Cleanup in finally is best-effort because the
 * preserved headless runtime does not expose worker termination.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import WebSocket from "ws";
import { firmwareTargets, kernelTarget, kernelZbinArgs } from "./Build/Plan.mjs";

class LargeFrameWebSocket extends WebSocket {
  constructor(url) {
    super(url, { maxPayload: 536870912 + 1024, perMessageDeflate: false });
  }
}

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const lib = path.join(repo, "Compiler/ObrCompiler/lib");
const memory = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const motherboard = path.join(repo, "ZerOS-PRO/Hardware/Motherboard");
const preservedWork = path.join(
  repo,
  "dev/Debug/ZAP-Rewrite/20261226-w60-final-closeout/scaling/nonblocking/work",
);
const srcBuild = path.join(preservedWork, "headless");
const preservedRoot = path.join(preservedWork, "Root");
const nasPort = 18837;
const unique = `${process.pid}-${Date.now()}`;
const guestMain = `/bin/process-enumeration-${unique}`;
const guestTail = `/bin/process-tail-${unique}`;
const guestWriter = `/bin/process-writer-${unique}`;
const followPath = `/temp/process-follow-${unique}.txt`;
const retryPath = `/temp/process-retry-${unique}.txt`;
const followMarker = `PROCESS_TAIL_F_${unique}`;
const retryMarker = `PROCESS_TAIL_RETRY_${unique}`;

fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "process-enumeration-"));
const rootDir = path.join(work, "Root");
const rootBin = path.join(rootDir, "bin");
const rootTemp = path.join(rootDir, "temp");
const rootTmp = path.join(rootDir, "tmp");
const createdRootFiles = [];
const debugArtifacts = [];
const evidence = { ok: false, schema: "zeros.process-enumeration/1", nasPort, guestMain };
let session = null;
let closeServer = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function waitFor(predicate, label, timeout = 180000, interval = 500) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`timeout waiting ${label}`);
    await sleep(interval);
  }
}
function runTool(tool, args) {
  const result = spawnSync(tool, args, {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 300000,
  });
  assert.equal(
    result.status,
    0,
    `${path.basename(tool)} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`,
  );
  return result;
}
function compile(source, name, guestPath, extraIncludes = []) {
  const sourcePath = path.join(work, `${name}.obr`);
  fs.writeFileSync(sourcePath, source, "utf8");
  const outputPath = path.join(rootDir, guestPath.slice(1));
  assert.equal(fs.existsSync(outputPath), false, `refusing to overwrite ${outputPath}`);
  const includes = [lib, memory, motherboard, ...extraIncludes].flatMap((dir) => ["-I", dir]);
  runTool(obrc, [
    sourcePath,
    path.join(lib, "obr/proc/exit.obr"),
    "--legacy",
    "-pie",
    "-slot",
    "0",
    "-debug",
    "-zap",
    ...includes,
    "-o",
    outputPath,
  ]);
  createdRootFiles.push(outputPath);
  debugArtifacts.push(sourcePath, `${outputPath}.debug`, `${outputPath}.zap`);
}
function buildCurrentBootAssets(outBuild) {
  const kernel = kernelTarget(repo);
  const kernelOutput = path.join(rootDir, "kernel", "start");
  runTool(obrc, [
    ...kernel.sources,
    ...kernel.includes.flatMap((dir) => ["-I", dir]),
    ...kernelZbinArgs,
    ...kernel.linkFlags,
    "-o",
    kernelOutput,
  ]);

  const firmwareDir = path.join(work, "firmware");
  fs.mkdirSync(firmwareDir, { recursive: true });
  const programs = new Map();
  for (const target of firmwareTargets(repo)) {
    const output = path.join(firmwareDir, target.id);
    runTool(obrc, [
      ...target.sources,
      "--legacy",
      ...target.flags.filter((flag) => flag !== "-debug"),
      "-o",
      output,
    ]);
    programs.set(target.exportName, output);
  }
  const machinePath = path.join(outBuild, "Machine.mjs");
  const machineText = fs.readFileSync(machinePath, "utf8");
  const start = machineText.indexOf("    logoProgram = [");
  const endMarker = "    loadProgramSites = [];";
  const end = machineText.indexOf(endMarker, start);
  assert.ok(start >= 0 && end >= 0, "cannot locate inlined firmware in preserved Machine.mjs");
  const assignments = ["logoProgram", "biosProgram", "loadProgram"].map((name) => {
    const bytes = JSON.stringify(Array.from(fs.readFileSync(programs.get(name))));
    return `    ${name} = ${bytes};\n    ${name}Sites = [];`;
  }).join("\n");
  fs.writeFileSync(machinePath, machineText.slice(0, start) + assignments + machineText.slice(end + endMarker.length));
  evidence.currentBootAssets = true;
}

const writerSource = `#VERSION 2
import obr.fs.stream;
import obr.time.stamp;
import obr.sys.stdout;
import obr.proc.exit;

deRfun finish(long code): int {
  obr::stdout::flush();
  obr::exit::once(code);
  return (int)code;
}

deRfun main(array[string] args): int {
  if (length(args) != 4) { return finish(2L); }
  try {
    obr::stamp::sleepMilliseconds(150L)?;
  } catch (fail bad) {
    obr::stdout::text("WRITER_SLEEP_ERROR\n");
    return finish(3L);
  }
  long flags = obr::stream::OpenAppend;
  if (args[3] == "create") { flags = obr::stream::OpenWrite; }
  long fd = obr::stream::open(args[1], flags);
  if (fd < 0L) {
    obr::stdout::text("WRITER_OPEN_ERROR\n");
    return finish(4L);
  }
  long wrote = obr::stream::writeText(fd, args[2] + "\n");
  long closed = obr::stream::close(fd);
  if (wrote < 0L || closed != 0L) {
    obr::stdout::text("WRITER_WRITE_ERROR\n");
    return finish(5L);
  }
  return finish(0L);
}
`;

const mainTemplate = `#VERSION 2
import obr.proc.process;
import obr.proc.exit;
import obr.term.termio;
import obr.term.pty;
import obr.fs.stream;
import obr.fs.fd;
import obr.fs.ops;
import obr.mem.heap;
import obr.sys.status;
import obr.sys.stdout;
import obr.text.num;
import obr.text.text;
import obr.time.stamp;
import memory;

const long MainPath = 0L;

@Fails deRfun spawnPath(string path, array[string] argv): long {
  array[string] env = new array[string](0);
  return obr::process::spawn(path, argv, env, obr::stream::StandardIn, obr::stream::StandardOut, obr::process::AnyCore)?;
}

@Fails deRfun createEmpty(string path): void {
  long fd = obr::stream::open(path, obr::stream::OpenWrite);
  if (fd < 0L) { throw fail.of((obr::status::Status)fd); }
  long closed = obr::stream::close(fd);
  if (closed != 0L) { throw fail.of((obr::status::Status)closed); }
}

@Fails deRfun removeIfPresent(string path): void {
  try {
    obr::ops::remove(path)?;
  } catch (fail ignored) {
    long code = ignored.code;
    if (code != (long)obr::status::Status::Missing) {
      throw fail.of((obr::status::Status)code);
    }
  }
}

@Fails deRfun tailCase(string option, string path, string marker, long create): long {
  if (create == 1L) {
    createEmpty(path)?;
  } else {
    removeIfPresent(path)?;
  }
  array[string] sleepArgs = new array[string](2);
  sleepArgs[0] = "/bin/sleep";
  sleepArgs[1] = "0.8";
  long target = spawnPath("/bin/sleep", sleepArgs)?;
  array[string] tailArgs = new array[string](6);
  tailArgs[0] = "@TAIL@";
  tailArgs[1] = option;
  tailArgs[2] = "--pid=" + obr::num::text(target);
  tailArgs[3] = "-s";
  tailArgs[4] = "0.02";
  tailArgs[5] = path;
  long tail = spawnPath("@TAIL@", tailArgs)?;
  array[string] writerArgs = new array[string](4);
  writerArgs[0] = "@WRITER@";
  writerArgs[1] = path;
  writerArgs[2] = marker;
  writerArgs[3] = (create == 1L) ? "append" : "create";
  long writer = spawnPath("@WRITER@", writerArgs)?;
  obr::process::WaitResult targetResult = obr::process::wait(target)?;
  obr::process::WaitResult tailResult = obr::process::wait(tail)?;
  obr::process::WaitResult writerResult = obr::process::wait(writer)?;
  if (targetResult.code != 0L) { return 70L; }
  if (tailResult.code != 0L) {
    obr::stdout::text("TAIL_CHILD_CODE=" + obr::num::text(tailResult.code) + "\n");
    return 71L;
  }
  if (writerResult.code != 0L) { return 72L; }
  if (obr::process::isAlive(target)?) { return 73L; }
  return 0L;
}

@Fails deRfun terminalChecks(): long {
  if (!obr::termio::isTerminal(obr::stream::StandardOut)?) { return 80L; }
  string standardPath = obr::termio::pathOf(obr::stream::StandardOut)?;
  if (standardPath != "/dev/console") { return 81L; }
  string controlPath = obr::termio::path()?;
  if (controlPath != "/dev/console") { return 82L; }
  long console = obr::stream::open("/dev/console", obr::stream::OpenReadWrite);
  if (console < 3L) { return 83L; }
  if (!obr::termio::isTerminal(console)?) { return 84L; }
  string openedPath = obr::termio::pathOf(console)?;
  if (openedPath != "/dev/console") { return 85L; }
  if (obr::stream::close(console) != 0L) { return 86L; }
  if (obr::termio::isTerminal(console)?) { return 87L; }

  createEmpty("@FOLLOW@")?;
  long file = obr::stream::open("@FOLLOW@", obr::stream::OpenReadWrite);
  if (file < 3L) { return 88L; }
  if (obr::termio::isTerminal(file)?) { return 89L; }
  long caught = 0L;
  try {
    string unused = obr::termio::pathOf(file)?;
    if (unused == "/dev/console") { return 90L; }
  } catch (fail bad) {
    if (bad.code == (long)obr::status::Status::NotTerminal) { caught = 1L; }
  }
  if (caught != 1L) { return 91L; }
  if (obr::stream::close(file) != 0L) { return 92L; }
  return 0L;
}

@Fails deRfun ptyChecks(): long {
  long master = obr::stream::open("/dev/ptmx", obr::stream::OpenReadWrite);
  if (master < 3L) { return 110L; }
  long number = obr::pty::number(master)?;
  if (number < 0L) { return 111L; }
  string slavePath = "/dev/pts/" + obr::num::text(number);
  long locked = obr::stream::open(slavePath, obr::stream::OpenReadWrite);
  if (locked != -5L) { return 112L; }
  obr::pty::latch(master, 0L)?;
  long slave = obr::stream::open(slavePath, obr::stream::OpenReadWrite);
  if (slave < 3L || slave == master) { return 113L; }
  if (!obr::termio::isTerminal(slave)?) { return 114L; }
  string openedPath = obr::termio::pathOf(slave)?;
  if (openedPath != slavePath) { return 115L; }
  string controlPath = obr::termio::path()?;
  if (controlPath != "/dev/console") { return 116L; }
  long mode = obr::termio::mode(slave)?;
  if (mode != 7L) { return 126L; }
  long wrongNumber = 0L;
  try {
    long unused = obr::pty::number(slave)?;
    if (unused == number) { return 127L; }
  } catch (fail bad) {
    if (bad.code == (long)obr::pty::Status::NotTerminal) { wrongNumber = 1L; }
  }
  if (wrongNumber != 1L) { return 127L; }

  long wrote = obr::fd::write(master, "abc\\n")?;
  if (wrote != 4L) { return 117L; }
  string echo = obr::fd::read(master, 16L)?;
  if (echo != "abc\\n") { return 118L; }
  string input = obr::fd::read(slave, 16L)?;
  if (input != "abc\\n") { return 119L; }
  wrote = obr::fd::write(slave, "xyz\\n")?;
  if (wrote != 4L) { return 120L; }
  string output = obr::fd::read(master, 16L)?;
  if (output != "xyz\\r\\n") { return 121L; }

  if (obr::stream::close(slave) != 0L) { return 122L; }
  if (obr::termio::isTerminal(slave)?) { return 123L; }
  if (obr::stream::close(master) != 0L) { return 124L; }
  long closedNumber = 0L;
  try {
    long unused = obr::pty::number(master)?;
    if (unused == number) { return 125L; }
  } catch (fail bad) {
    if (bad.code == (long)obr::pty::Status::Missing) { closedNumber = 1L; }
  }
  if (closedNumber != 1L) { return 125L; }
  controlPath = obr::termio::path()?;
  if (controlPath != "/dev/console") { return 128L; }
  obr::stdout::text("PROCESS_PTY_OK pts=" + obr::num::text(number) + "\\n");
  return 0L;
}

@Fails deRfun signalChecks(long master, long slave): long {
  obr::process::Identity self = obr::process::identify();
  obr::process::setAction(2L, obr::process::ActionHandle)?;
  obr::process::setAction(20L, obr::process::ActionHandle)?;
  obr::process::clear(2L)?;
  obr::process::clear(20L)?;
  array[long] scalars = new array[long](1);
  scalars[0] = 3L;
  string control = obr::text::from(scalars, 1L);
  long wrote = obr::fd::write(master, control)?;
  if (wrote != 1L) { return 150L; }
  string echo = obr::fd::read(master, 16L)?;
  if (echo != "^C\\n") { return 151L; }
  long pending = obr::process::pending();
  if ((pending / 4L) % 2L != 1L) { return 152L; }
  obr::process::clear(2L)?;
  pending = obr::process::pending();
  if ((pending / 4L) % 2L != 0L) { return 153L; }

  scalars[0] = 26L;
  control = obr::text::from(scalars, 1L);
  wrote = obr::fd::write(master, control)?;
  if (wrote != 1L) { return 154L; }
  echo = obr::fd::read(master, 16L)?;
  if (echo != "^Z\\n") { return 155L; }
  pending = obr::process::pending();
  if ((pending / 1048576L) % 2L != 1L) { return 156L; }
  obr::process::clear(20L)?;
  pending = obr::process::pending();
  if ((pending / 1048576L) % 2L != 0L) { return 157L; }

  long oldMode = obr::termio::setMode(slave, 0L)?;
  if (oldMode != 7L) { return 165L; }
  wrote = obr::fd::write(master, "raw")?;
  if (wrote != 3L) { return 166L; }
  string raw = obr::fd::read(slave, 16L)?;
  if (raw != "raw") { return 166L; }
  obr::process::clear(2L)?;
  scalars[0] = 3L;
  control = obr::text::from(scalars, 1L);
  wrote = obr::fd::write(master, control)?;
  if (wrote != 1L) { return 167L; }
  raw = obr::fd::read(slave, 16L)?;
  if (raw != control) { return 167L; }
  pending = obr::process::pending();
  if ((pending / 4L) % 2L != 0L) { return 168L; }
  oldMode = obr::termio::setMode(slave, 7L)?;
  if (oldMode != 0L) { return 169L; }
  obr::stdout::text("PROCESS_RAW_OK\\n");

  array[long] octets = new array[long](1);
  octets[0] = 97L;
  obr::stream::writeBytes(master, 0L, octets)?;
  obr::stdout::text("PROCESS_WRITE_BYTES_OK\\n");
  echo = obr::fd::read(master, 16L)?;
  if (echo != "a") { return 170L; }

  long scratch = obr::mem::alloc(8L);
  if (scratch == 0L) { return 170L; }
  memory::storeOctet(3L, scratch);
  obr::process::clear(2L)?;
  long asyncWrote = obr::stream::writeFrom(master, 0L, scratch, 1L);
  long released = obr::mem::free(scratch, 8L);
  if (asyncWrote != 1L || released != 0L) { return 170L; }
  obr::stdout::text("PROCESS_ASYNC_WRITE_DONE\\n");
  echo = obr::fd::read(master, 16L)?;
  obr::stdout::text("PROCESS_ASYNC_ECHO_DONE\\n");
  if (echo != "^C\\n") { return 170L; }
  pending = obr::process::pending();
  if ((pending / 4L) % 2L != 1L) { return 171L; }
  obr::process::clear(2L)?;
  obr::stdout::text("PROCESS_ASYNC_SIGNAL_OK\\n");

  array[string] sleepArgs = new array[string](2);
  sleepArgs[0] = "/bin/sleep";
  sleepArgs[1] = "5";
  long child = spawnPath("/bin/sleep", sleepArgs)?;
  obr::process::setProcessGroup(child, child)?;
  long childGroup = obr::process::processGroup(child)?;
  if (childGroup != child) { return 158L; }
  long childSession = obr::process::session(child)?;
  if (childSession != self.pid) { return 159L; }
  obr::termio::setForeground(slave, child)?;
  obr::process::clear(2L)?;
  scalars[0] = 3L;
  control = obr::text::from(scalars, 1L);
  wrote = obr::fd::write(master, control)?;
  if (wrote != 1L) { return 160L; }
  echo = obr::fd::read(master, 16L)?;
  if (echo != "^C\\n") { return 161L; }
  obr::process::WaitResult interrupted = obr::process::wait(child)?;
  if (interrupted.pid != child || interrupted.code != 130L) {
    obr::stdout::text("SIGNAL_CHILD_CODE=" + obr::num::text(interrupted.code) + "\\n");
    return 162L;
  }
  pending = obr::process::pending();
  if ((pending / 4L) % 2L != 0L) { return 163L; }
  obr::termio::setForeground(slave, self.pid)?;
  long foreground = obr::termio::foreground(slave)?;
  if (foreground != self.pid) { return 164L; }
  obr::stdout::text("PROCESS_SIGNAL_OK child=" + obr::num::text(child) + " code=" + obr::num::text(interrupted.code) + "\\n");
  return 0L;
}

@Fails deRfun sessionChecks(): long {
  long master = obr::stream::open("/dev/ptmx", obr::stream::OpenReadWrite);
  if (master < 3L) { return 130L; }
  long number = obr::pty::number(master)?;
  string slavePath = "/dev/pts/" + obr::num::text(number);
  obr::pty::latch(master, 0L)?;
  long slave = obr::stream::open(slavePath, obr::stream::OpenReadWrite);
  if (slave < 3L) { return 131L; }

  obr::termio::release(obr::stream::StandardOut)?;
  long missing = 0L;
  try {
    string unused = obr::termio::path()?;
    if (unused == "/dev/console") { return 132L; }
  } catch (fail bad) {
    if (bad.code == (long)obr::status::Status::NoTerminal) { missing = 1L; }
  }
  if (missing != 1L) { return 132L; }
  obr::process::Identity self = obr::process::identify();
  long sid = obr::process::createSession()?;
  if (sid != self.pid) { return 133L; }
  long group = obr::process::processGroup(0L)?;
  if (group != self.pid) { return 134L; }
  long session = obr::process::session(0L)?;
  if (session != self.pid) { return 135L; }

  obr::termio::claim(slave)?;
  string controlPath = obr::termio::path()?;
  if (controlPath != slavePath) { return 136L; }
  long tty = obr::stream::open("/dev/tty", obr::stream::OpenReadWrite);
  if (tty < 3L) { return 137L; }
  if (!obr::termio::isTerminal(tty)?) { return 138L; }
  string ttyPath = obr::termio::pathOf(tty)?;
  if (ttyPath != slavePath) { return 139L; }
  obr::termio::setForeground(slave, self.pid)?;
  long foreground = obr::termio::foreground(slave)?;
  if (foreground != self.pid) { return 140L; }
  foreground = obr::termio::foreground(tty)?;
  if (foreground != self.pid) { return 141L; }

  long wrote = obr::fd::write(tty, "tty\\n")?;
  if (wrote != 4L) { return 142L; }
  string output = obr::fd::read(master, 16L)?;
  if (output != "tty\\r\\n") { return 143L; }
  long signals = signalChecks(master, slave)?;
  if (signals != 0L) { return signals; }
  obr::termio::release(tty)?;
  missing = 0L;
  try {
    string unused = obr::termio::path()?;
    if (unused == slavePath) { return 144L; }
  } catch (fail bad) {
    if (bad.code == (long)obr::status::Status::NoTerminal) { missing = 1L; }
  }
  if (missing != 1L) { return 144L; }
  long notControlling = 0L;
  try {
    long unused = obr::termio::foreground(slave)?;
    if (unused == self.pid) { return 145L; }
  } catch (fail bad) {
    if (bad.code == (long)obr::status::Status::NotTerminal) { notControlling = 1L; }
  }
  if (notControlling != 1L) { return 145L; }

  obr::termio::claim(obr::stream::StandardOut)?;
  controlPath = obr::termio::path()?;
  if (controlPath != "/dev/console") { return 146L; }
  if (obr::stream::close(tty) != 0L) { return 147L; }
  if (obr::stream::close(slave) != 0L) { return 148L; }
  if (obr::stream::close(master) != 0L) { return 149L; }
  obr::stdout::text("PROCESS_SESSION_OK sid=" + obr::num::text(sid) + "\\n");
  return 0L;
}

@Fails deRfun checks(): long {
  obr::process::Identity self = obr::process::identify();
  if (self.pid < 1L) { return 1L; }
  if (!obr::process::isAlive(self.pid)?) { return 2L; }
  if (obr::process::isAlive(9223372036854775807L)?) { return 3L; }
  long caught = 0L;
  try {
    boolean unused = obr::process::isAlive(0L)?;
    if (unused) { return 4L; }
  } catch (fail bad) {
    if (bad.code == (long)obr::status::Status::Invalid) { caught = 1L; }
  }
  if (caught != 1L) { return 5L; }
  caught = 0L;
  try {
    boolean unused = obr::process::isAlive(-1L)?;
    if (unused) { return 6L; }
  } catch (fail bad) {
    if (bad.code == (long)obr::status::Status::Invalid) { caught = 1L; }
  }
  if (caught != 1L) { return 7L; }
  caught = 0L;
  try {
    obr::process::ProcessInfo unused = obr::process::find(0L)?;
    if (unused.pid == self.pid) { return 24L; }
  } catch (fail bad) {
    if (bad.code == (long)obr::status::Status::Invalid) { caught = 1L; }
  }
  if (caught != 1L) { return 25L; }
  caught = 0L;
  try {
    obr::process::ProcessInfo unused = obr::process::find(9223372036854775807L)?;
    if (unused.pid == self.pid) { return 26L; }
  } catch (fail bad) {
    if (bad.code == (long)obr::status::Status::Missing) { caught = 1L; }
  }
  if (caught != 1L) { return 27L; }
  caught = 0L;
  try {
    obr::process::ProcessInfo unused = obr::process::at(-1L)?;
    if (unused.pid == self.pid) { return 8L; }
  } catch (fail bad) {
    if (bad.code == (long)obr::status::Status::Missing) { caught = 1L; }
  }
  if (caught != 1L) { return 9L; }
  caught = 0L;
  try {
    obr::process::ProcessInfo unused = obr::process::at(9223372036854775807L)?;
    if (unused.pid == self.pid) { return 10L; }
  } catch (fail bad) {
    if (bad.code == (long)obr::status::Status::Missing) { caught = 1L; }
  }
  if (caught != 1L) { return 11L; }

  long total = obr::process::count()?;
  if (total < 1L) { return 12L; }
  long found = 0L;
  int index = 0;
  obr::process::ProcessInfo selfInfo;
  while ((long)index < total) {
    obr::process::ProcessInfo info = obr::process::at((long)index)?;
    if (info.pid == self.pid) {
      selfInfo = info;
      found = 1L;
    }
    index = index + 1;
  }
  if (found != 1L) { return 13L; }
  if (selfInfo.ppid != self.ppid || selfInfo.uid != self.uid) { return 14L; }
  obr::process::ProcessInfo exact = obr::process::find(self.pid)?;
  if (exact.pid != selfInfo.pid || exact.ppid != selfInfo.ppid || exact.uid != selfInfo.uid) { return 28L; }
  obr::stdout::text("PROCESS_BASIC_OK pid=" + obr::num::text(self.pid) + " count=" + obr::num::text(total) + "\n");

  array[string] falseArgs = new array[string](1);
  falseArgs[0] = "/bin/false";
  obr::process::WaitResult falseResult = obr::process::run("/bin/false", falseArgs, new array[string](0), obr::stream::StandardIn, obr::stream::StandardOut, obr::process::AnyCore)?;
  if (falseResult.pid < 1L || falseResult.code != 1L) { return 15L; }
  if (obr::process::isAlive(falseResult.pid)?) { return 16L; }

  long before = obr::process::count()?;
  array[string] sleepArgs = new array[string](2);
  sleepArgs[0] = "/bin/sleep";
  sleepArgs[1] = "0.3";
  long child = spawnPath("/bin/sleep", sleepArgs)?;
  long during = obr::process::count()?;
  if (during <= before) { return 17L; }
  if (!obr::process::isAlive(child)?) { return 18L; }
  long childFound = 0L;
  index = 0;
  while ((long)index < during) {
    obr::process::ProcessInfo info = obr::process::at((long)index)?;
    if (info.pid == child) {
      childFound = 1L;
      if (info.ppid != self.pid) { return 19L; }
    }
    index = index + 1;
  }
  if (childFound != 1L) { return 20L; }
  obr::process::WaitResult childResult = obr::process::wait(child)?;
  if (childResult.pid != child || childResult.code != 0L) { return 21L; }
  if (obr::process::isAlive(child)?) { return 22L; }
  long after = obr::process::count()?;
  if (after >= during) { return 23L; }
  obr::stdout::text("PROCESS_LIFECYCLE_OK before=" + obr::num::text(before) + " during=" + obr::num::text(during) + " after=" + obr::num::text(after) + "\n");

  long terminal = terminalChecks()?;
  if (terminal != 0L) { return terminal; }
  obr::stdout::text("PROCESS_TERMIO_OK\n");
  long pty = ptyChecks()?;
  if (pty != 0L) { return pty; }
  long follow = tailCase("-f", "@FOLLOW@", "@MARK1@", 1L)?;
  if (follow != 0L) { return 30L + follow; }
  obr::stdout::text("TAIL_F_OK @MARK1@\n");
  long retry = tailCase("-F", "@RETRY@", "@MARK2@", 0L)?;
  if (retry != 0L) { return 40L + retry; }
  obr::stdout::text("TAIL_F_RETRY_OK @MARK2@\n");
  long session = sessionChecks()?;
  if (session != 0L) { return session; }
  return 0L;
}

deRfun finish(long code): int {
  obr::stdout::text("PROCESS_RESULT=" + obr::num::text(code) + "\n");
  if (code == 0L) { obr::stdout::text("PROCESS_ENUMERATION_OK\n"); }
  obr::stdout::flush();
  obr::exit::once(code);
  return (int)code;
}

deRfun main(): int {
  long code = 0L;
  try {
    code = checks()?;
  } catch (fail bad) {
    obr::stdout::text("PROCESS_ABI_ERROR=" + obr::num::text(bad.code) + "\n");
    code = 200L;
  }
  return finish(code);
}
`;
const mainSource = mainTemplate
  .replaceAll("@TAIL@", guestTail)
  .replaceAll("@WRITER@", guestWriter)
  .replaceAll("@FOLLOW@", followPath)
  .replaceAll("@RETRY@", retryPath)
  .replaceAll("@MARK1@", followMarker)
  .replaceAll("@MARK2@", retryMarker);

const tailSource = fs.readFileSync(path.join(repo, "ZerOS-PRO/Resource/Bin/tail.obr"), "utf8");

try {
  assert.ok(fs.existsSync(obrc), `missing compiler ${obrc}`);
  assert.ok(fs.existsSync(path.join(srcBuild, "Machine.mjs")), `missing preserved headless build ${srcBuild}`);
  assert.ok(fs.existsSync(path.join(preservedRoot, "kernel/start")), `missing preserved guest Root ${preservedRoot}`);
  fs.cpSync(preservedRoot, rootDir, { recursive: true });
  fs.mkdirSync(rootBin, { recursive: true });
  fs.mkdirSync(rootTemp, { recursive: true });
  fs.mkdirSync(rootTmp, { recursive: true });
  /* 保留 Root 的 boot.log 是历史产物；只验收本次启动，不能把旧成功当成当前证据。 */
  fs.rmSync(path.join(rootTmp, "boot.log"), { force: true });
  /* 无界面探针不经过登录门禁；服务管理器仍以独立控制台进程启动旧 Root 的 shell。 */
  fs.writeFileSync(path.join(rootDir, "etc", "init.conf"), [
    "# process-enumeration headless probe",
    "[console-shell]",
    "exec=/os/sh",
    "user=0",
    "group=0",
    "console=1",
    "restart=never",
    "enabled=yes",
    "",
  ].join("\n"), "utf8");
  evidence.headlessShell = true;
  /* tail 直接 import obr.sys.print，运行时装载 Root/lib 下的共享库；不能只重建
     动态调用方，否则对 print.obr 的修复不会进入本次真实客机。 */
  const sharedPrint = path.join(rootDir, "lib", "obr.sys.print.zdll");
  runTool(obrc, [
    path.join(lib, "obr/sys/print.obr"),
    path.join(lib, "obr/proc/proc.obr"),
    "--legacy",
    ...[memory, motherboard, lib].flatMap((dir) => ["-I", dir]),
    "-shared",
    "-slot",
    "0",
    "-o",
    sharedPrint,
  ]);
  assert.ok(fs.existsSync(sharedPrint), `missing rebuilt shared print ${sharedPrint}`);
  evidence.currentSharedPrint = true;
  compile(mainSource, "process-enumeration-probe", guestMain);
  compile(tailSource, "tail", guestTail, [
    path.join(repo, "ZerOS-PRO/Resource/User"),
    path.join(repo, "ZerOS-PRO/Resource/Bin"),
    path.join(repo, "ZerOS-PRO/Resource/Bin/lib"),
  ]);
  compile(writerSource, "process-writer", guestWriter);

  const outBuild = path.join(work, "headless");
  fs.mkdirSync(outBuild, { recursive: true });
  for (const name of fs.readdirSync(srcBuild)) {
    const from = path.join(srcBuild, name);
    if (!fs.statSync(from).isFile()) continue;
    const to = path.join(outBuild, name);
    if (name.endsWith(".mjs")) {
      let text = fs.readFileSync(from, "utf8")
        .split("ws://127.0.0.1:8765/fs")
        .join(`ws://127.0.0.1:${nasPort}/fs`);
      if (name === "CoreDispatch.mjs") {
        const finishSite = `        const job = accessJob;\n        if (job !== null) {\n          emitAccessTrace();\n        }`;
        assert.ok(text.includes(finishSite), "cannot locate preserved worker access completion");
        text = text.replace(finishSite, `        const job = accessJob;\n        if (!ok && job !== null) {\n          console.error("PROCESS_WORKER_ACCESS_FAULT", JSON.stringify({\n            cursor: job.cursor, origin: job.origin, end: job.end,\n            step: program?.[job.cursor], activeProgramKey, boundOrigin, boundLength,\n            registers: registers.slice(),\n          }, (key, value) => typeof value === "bigint" ? value.toString() : value));\n        }\n        if (job !== null) {\n          emitAccessTrace();\n        }`);
        debugArtifacts.push(to);
        evidence.workerFaultDiagnostics = true;
      }
      if (name === "CpuDispatch.mjs") {
        const faultSite = `                if (!outcome.ok) {\n                  requireOrdinal(ordinal).faultIndex = cursor;\n                  raiseAccessFault(outcome.hostFault, outcome.message);\n                }`;
        assert.ok(text.includes(faultSite), "cannot locate preserved access fault site");
        text = text.replace(faultSite, `                if (!outcome.ok) {\n                  requireOrdinal(ordinal).faultIndex = cursor;\n                  const faultCore = requireOrdinal(ordinal);\n                  const trapStarts = zap?.range?.starts instanceof Map ? [...zap.range.starts.entries()] : [];\n                  console.error("PROCESS_CPU_ACCESS_FAULT", JSON.stringify({\n                    ordinal, cursor, message: outcome.message, hostFault: outcome.hostFault,\n                    boundOrigin: faultCore.boundOrigin, boundLength: faultCore.boundLength,\n                    installedKey: faultCore.installedKey, heldProgramKey: faultCore.heldProgramKey,\n                    installedMatches: faultCore.installed === steps, heldMatches: faultCore.heldProgram === steps,\n                    activeMatches: activeProgram.get(ordinal) === steps, programLength: steps.length,\n                    trapActive: zap?.trapActive, trapReturnCursor: zap?.trapReturnCursor, trapEnd: zap?.trapEnd,\n                    trapStarts, nearby: steps.slice(Math.max(0, cursor - 4), cursor + 2),\n                  }, (key, value) => typeof value === "bigint" ? value.toString() : value));\n                  raiseAccessFault(outcome.hostFault, outcome.message);\n                }`);
        debugArtifacts.push(to);
        evidence.cpuFaultDiagnostics = true;
      }
      if (name === "BoardDispatch.mjs") {
        const queueCatch = `        } catch {\n          return { status: 7, detail: 0, used: 0, result: new Uint8Array(0) };\n        }\n      }\n      Nas2.queueCall = queueCall;`;
        assert.ok(text.includes(queueCatch), "cannot locate preserved queueCall catch");
        text = text.replace(queueCatch, `        } catch (error) {\n          console.error("ZXD2_QUEUE_ERROR", { queue, op, totalBytes, error: error?.stack ?? String(error) });\n          return { status: 7, detail: 0, used: 0, result: new Uint8Array(0) };\n        }\n      }\n      Nas2.queueCall = queueCall;`);
        const deviceCatch = `          } catch {\n            setError(14);\n            putCq(queueIndex, tag, 7, 0, empty());`;
        assert.ok(text.includes(deviceCatch), "cannot locate preserved ZXD2 device catch");
        text = text.replace(deviceCatch, `          } catch (error) {\n            console.error("ZXD2_DEVICE_ERROR", { queue: queueIndex, tag: String(tag), error: error?.stack ?? String(error) });\n            setError(14);\n            putCq(queueIndex, tag, 7, 0, empty());`);
        evidence.hostDiagnostics = true;
      }
      fs.writeFileSync(to, text);
    } else {
      fs.copyFileSync(from, to);
    }
  }
  buildCurrentBootAssets(outBuild);
  const workerEntry = path.join(outBuild, "worker-entry.mjs");
  fs.writeFileSync(workerEntry, `
import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import WebSocket from ${JSON.stringify(import.meta.resolve("ws"))};
class LargeFrameWebSocket extends WebSocket {
  constructor(url) {
    super(url, { maxPayload: 536870912 + 1024, perMessageDeflate: false });
  }
}
globalThis.WebSocket = LargeFrameWebSocket;
globalThis.self = globalThis;
globalThis.crossOriginIsolated = true;
globalThis.__zerosHeadless = workerData.host;
if (typeof globalThis.ImageBitmap !== "function") globalThis.ImageBitmap = class ImageBitmap {};
globalThis.postMessage = (message) => parentPort.postMessage(message);
const pending = [];
let accept = null;
parentPort.on("message", (data) => {
  if (accept === null) pending.push(data);
  else accept(data);
});
const mod = await import(pathToFileURL(workerData.bundle).href);
let value = mod;
for (const part of workerData.acceptPath.split(".")) value = value?.[part];
if (typeof value !== "function") throw new Error("missing accept " + workerData.acceptPath);
accept = value;
for (const data of pending.splice(0)) accept(data);
parentPort.postMessage({ kind: "ready" });
`, "utf8");
  const manifestPath = path.join(outBuild, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.workerEntry = workerEntry;
  manifest.outputDir = outBuild;
  manifest.machine = path.join(outBuild, "Machine.mjs");
  for (const key of Object.keys(manifest.bundles)) {
    manifest.bundles[key] = path.join(outBuild, path.basename(manifest.bundles[key]));
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  globalThis.__zerosHeadless = {
    workerEntry: manifest.workerEntry,
    readyKind: manifest.readyKind,
    faultKind: manifest.faultKind,
    bundles: manifest.bundles,
  };

  const serve = await import(pathToFileURL(path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/serve.mjs")).href);
  const provision = await import(pathToFileURL(path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/provision.mjs")).href);
  provision.seedDisplay();
  provision.seedDebug();
  const started = await serve.startServer(rootDir, nasPort);
  closeServer = started.close;
  globalThis.WebSocket = LargeFrameWebSocket;
  const machine = await import(pathToFileURL(path.join(outBuild, "Machine.mjs")).href);
  session = await machine.start({ width: 640, height: 480, hertz: 60, quietFrames: true });
  await waitFor(() => session.bootMarks().some((mark) => mark.Name === "prompt"), "shell prompt", 75000, 1000);
  evidence.booted = true;
  await session.feed(`${guestMain.slice(5)}\n`, 20);
  const grid = async () => (await session.readGridText()).text;
  await waitFor(async () => /PROCESS_RESULT=\d+/u.test(await grid()), "process probe result", 120000, 400);
  await sleep(500);
  const output = await grid();
  const result = Number(/PROCESS_RESULT=(\d+)/u.exec(output)?.[1] ?? -1);
  evidence.result = result;
  evidence.markers = [
    "PROCESS_BASIC_OK",
    "PROCESS_LIFECYCLE_OK",
    "PROCESS_TERMIO_OK",
    "PROCESS_PTY_OK",
    "TAIL_F_OK",
    "TAIL_F_RETRY_OK",
    "PROCESS_SESSION_OK",
    "PROCESS_RAW_OK",
    "PROCESS_WRITE_BYTES_OK",
    "PROCESS_ASYNC_SIGNAL_OK",
    "PROCESS_SIGNAL_OK",
    "PROCESS_ENUMERATION_OK",
  ].filter((marker) => output.includes(marker));
  evidence.output = output;
  assert.equal(result, 0, `guest process probe failed:\n${output}`);
  for (const marker of ["PROCESS_BASIC_OK", "PROCESS_LIFECYCLE_OK", "PROCESS_TERMIO_OK", "PROCESS_PTY_OK", "TAIL_F_OK", "TAIL_F_RETRY_OK", "PROCESS_SESSION_OK", "PROCESS_RAW_OK", "PROCESS_WRITE_BYTES_OK", "PROCESS_ASYNC_SIGNAL_OK", "PROCESS_SIGNAL_OK", "PROCESS_ENUMERATION_OK", followMarker, retryMarker]) {
    assert.ok(output.includes(marker), `guest output is missing ${marker}:\n${output}`);
  }
  assert.ok(!output.includes("WRITER_OPEN_ERROR") && !output.includes("WRITER_WRITE_ERROR"), output);
  evidence.faults = session.faults();
  assert.deepEqual(evidence.faults, [], `guest reported hidden faults:\n${JSON.stringify(evidence.faults, null, 2)}`);
  evidence.ok = true;
  process.stdout.write(`${JSON.stringify({
    ok: evidence.ok,
    schema: evidence.schema,
    nasPort,
    result,
    markers: evidence.markers,
    followMarker,
    retryMarker,
  }, null, 2)}\n`);
} catch (error) {
  evidence.error = error instanceof Error ? `${error.stack ?? error.message}` : String(error);
  const debugDir = path.join(repo, "dev", "tmp", `process-enumeration-diagnostics-${unique}`);
  fs.mkdirSync(debugDir, { recursive: true });
  for (const artifact of debugArtifacts) {
    if (fs.existsSync(artifact)) {
      fs.copyFileSync(artifact, path.join(debugDir, path.basename(artifact)));
    }
  }
  evidence.debugDir = debugDir;
  try { evidence.grid = (await session?.readGridText?.())?.text ?? null; } catch { /* closed */ }
  try { evidence.bootMarks = session?.bootMarks?.() ?? null; } catch { /* closed */ }
  try { evidence.faults = session?.faults?.() ?? null; } catch { /* closed */ }
  try { evidence.lastFault = session?.lastFault?.() ?? null; } catch { /* closed */ }
  try { evidence.nasDiagnostics = session?.nasDiagnostics?.() ?? null; } catch { /* closed */ }
  try { evidence.bootLog = await session?.readNasFile?.("/tmp/boot.log") ?? null; } catch { /* closed */ }
  try { evidence.traceStatus = session?.traceStatus?.() ?? null; } catch { /* closed */ }
  try { evidence.traceReport = session?.traceReport?.() ?? null; } catch { /* closed */ }
  process.stderr.write(`${evidence.error}\n`);
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
  process.exitCode = 1;
} finally {
  try { session?.stop?.(); } catch { /* closed */ }
  /* 保留宿主包不能终止全部 worker/upgrade 连接；失败报告不能被旧关闭路径无限拖住。 */
  try { await Promise.race([closeServer?.(), sleep(5000)]); } catch { /* closed */ }
  for (const file of createdRootFiles) {
    try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
  }
  try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }
  await sleep(300);
  process.exit(process.exitCode ?? 0);
}
