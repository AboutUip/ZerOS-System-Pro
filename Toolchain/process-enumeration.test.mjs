// Real guest coverage for obr.proc.process enumeration/liveness and tail --pid.
// The current kernel needs the matching CPU dispatcher (including query field 21).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { assertIsolated, compile, compileProbe, configureConsoles, root, stage, testFlags, withBrowser, work } from "./terminal-browser.mjs";

const flags = testFlags();
if (!flags.includes("--prepared")) {
  stage();
  if (!flags.includes("--installed")) {
    compile(["kernel", "lib/obr.text.line", "lib/obr.sys.print", "os/sh", "bin/sh", "bin/sleep", "bin/false", "bin/tail"]);
  }
}
assertIsolated();
const unique = `${process.pid}-${Date.now()}`;
const guestMain = `/bin/process-enumeration-${unique}`;
const guestTail = "/bin/tail";
const guestWriter = `/bin/process-writer-${unique}`;
const followPath = `/temp/process-follow-${unique}.txt`;
const retryPath = `/temp/process-retry-${unique}.txt`;
const followMarker = `PROCESS_TAIL_F_${unique}`;
const retryMarker = `PROCESS_TAIL_RETRY_${unique}`;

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

const config = path.join(root, "etc/init.conf");
const previous = fs.readFileSync(config);
const dir = fs.mkdtempSync(path.join(work, "process-enumeration-"));
const created = [];
try {
  configureConsoles(false);
  for (const [file, source] of [[guestMain, mainSource], [guestWriter, writerSource]]) {
    const input = path.join(dir, path.basename(file) + ".obr");
    fs.writeFileSync(input, source);
    created.push(compileProbe(input, path.basename(file)));
  }
  const markers = [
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
  ];
  await withBrowser(async ({ text, wait }) => {
    // An interactive job leader cannot call setsid(). Let sh -c start the probe
    // in its inherited process group so the session tests exercise a normal child.
    await text(`sh -c '${path.basename(guestMain)}'\n`);
    const grid = await wait(g => /PROCESS_RESULT=\d+/u.test(g.text) && g.text.endsWith("root@zeros:/#"), 120000);
    const output = grid.text;
    const result = Number(/PROCESS_RESULT=(\d+)/u.exec(output)?.[1] ?? -1);
    assert.equal(result, 0, `guest process probe failed:\n${output}`);
    for (const marker of [...markers, followMarker, retryMarker]) {
      assert.ok(output.includes(marker), `guest output is missing ${marker}:\n${output}`);
    }
    assert.ok(!output.includes("WRITER_OPEN_ERROR") && !output.includes("WRITER_WRITE_ERROR"), output);
  }, { isolatedPorts: true, software: true });
  console.log(JSON.stringify({ ok: true, schema: "zeros.process-enumeration/1", result: 0, markers, followMarker, retryMarker }));
} finally {
  fs.writeFileSync(config, previous);
  for (const file of created) fs.rmSync(file, { force: true });
  for (const file of [followPath, retryPath]) fs.rmSync(path.join(root, file.slice(1)), { force: true });
  fs.rmSync(dir, { recursive: true, force: true });
}
