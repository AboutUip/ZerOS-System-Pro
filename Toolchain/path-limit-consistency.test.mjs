import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { takeNasWirePath, NasStatusBadName, NasStatusTooLong } from "../ZerOS-PRO/Hardware/Nas/Server/nas-frame.mjs";
import { compileCapacity, countedFields, runGuest, runSupervisorCapacity, Wire, words } from "./fixtures/capacity-runtime.mjs";
import { repo } from "./zcp3-migration-fixture.mjs";

// All components fit NAME_MAX, so a total-length rejection cannot be a NAME_MAX rejection.
const component = "é".repeat(255) + "a";
const boundary = ("/" + component).repeat(16);

test("NAS counted path accepts 8192 octets and rejects 8193, without a root or server", () => {
  const framePath = (text) => Buffer.concat([words(Buffer.byteLength(text)), Buffer.from(text)]);
  const result = takeNasWirePath(framePath(boundary), 0);
  assert.deepEqual(result, { status: 0, path: boundary, next: 8200 });
  assert.equal(takeNasWirePath(framePath(boundary.slice(0, -1)), 0).next, 8199);
  assert.equal(takeNasWirePath(framePath(boundary + "b"), 0).status, NasStatusTooLong);
  const invalid = framePath(boundary);
  invalid[9] = 0;
  assert.equal(takeNasWirePath(invalid, 0).status, NasStatusBadName);
  invalid[9] = 0xff;
  assert.equal(takeNasWirePath(invalid, 0).status, NasStatusBadName);
});

test("path.norm and the ZKABI2 client preserve the full byte-counted boundary", () => {
  const bytes = compileCapacity([path.join(repo, "Compiler/ObrCompiler/lib/obr/fs/path.obr")], [], `import obr.fs.path;
import obr.abi.core;
import obr.text.text;
import memory;
deRfun main(array[string] args): int {
  array[long, 1025] input;
  array[long, 1025] out;
  array[long, 1025] scratch;
  long n = obr::text::encode((long)&input[0], 8200L, args[1]);
  out[1024] = 90L;
  scratch[1024] = 91L;
  long used = -1L;
  long status = obr::path::norm(0L, 0L, (long)&input[0], n, (long)&out[0], (long)&scratch[0], &used);
  if (n == 8192L && (status != 0L || used != n || memory::compare((long)&input[0], (long)&out[0], n) != 0L)) return 1;
  if (n == 8193L && (status != 7L || used != -1L)) return 2;
  if (out[1024] != 90L || scratch[1024] != 91L) return 5;
  long fd = obr::abi::open(args[1], 1L);
  if (n == 8192L && fd < 0L) return 3;
  if (n == 8193L && fd != -36L) return 4;
  if (fd >= 0L) obr::abi::close(fd);
  long changed = obr::abi::chdir(args[1]);
  if (n == 8193L) return changed == -36L ? 0 : 6;
  if (changed != 0L) return 7;
  string reply = "";
  if (obr::abi::cwd(&reply) != 0L || reply != args[1]) return 8;
  if (obr::abi::termPath(&reply) != 0L || reply != args[1]) return 9;
  return 0;
}`);
  for (const name of [boundary, boundary + "b"]) {
    const expected = Buffer.from(boundary);
    const calls = [];
    const result = runGuest(bytes, ["path-limits", name], { files: { [name]: "ok" }, service({ op, input }) {
      if (![30, 31, 72].includes(op)) return undefined;
      calls.push(op);
      if (op === 31) {
        assert.deepEqual(countedFields(Buffer.concat(input), 0, 1), [expected]);
        return {};
      }
      assert.deepEqual(Buffer.concat(input), op === 30 ? Buffer.alloc(0) : words(-1));
      return { reply: [Buffer.concat([words(expected.length), expected])] };
    } });
    assert.equal(result.exit, 0);
    const full = Buffer.byteLength(name) === 8192;
    assert.deepEqual(result.trace.filter(({ op }) => op === 5).map(({ name }) => name), full ? [name] : []);
    assert.deepEqual(calls, full ? [31, 30, 72] : []);
  }
});

test("SDK emits exact metadata frames 90–92 and 94–98 and preserves Wire errors", () => {
  const bytes = compileCapacity([], [], `import obr.abi.core;
import memory;
deRfun main(array[string] args): int {
  string path = args[1];
  obr::abi::ExtendedMeta meta;
  if (obr::abi::statExtended(-1L, path, &meta) != 0L || meta.basic.object != 77L || meta.accessed != -1L || meta.context != "label") return 1;
  if (obr::abi::statExtended(77L, "", &meta) != -9L) return 15;
  if (obr::abi::statExtended(77L, path, &meta) != -22L) return 16;
  if (obr::abi::statExtended(-1L, path.sub(0, length(path) - 1) + (char)0L, &meta) != -22L) return 17;
  if (obr::abi::updateMetadata(-1L, 16L, 0L, 0L, 0L, 0L, 123L, path) != -13L) return 2;
  if (obr::abi::descriptorFlags(77L, 1L) != -9L) return 3;
  long got = -1L;
  long buffer = 0L;
  if (obr::abi::getXattr(path, "user.x", (long)&buffer, 8L, &got) != -61L) return 6;
  buffer = 90L;
  if (obr::abi::getXattr(path, "user.small", (long)&buffer, 8L, &got) != -34L || got != 0L || buffer != 90L) return 13;
  string label = "";
  if (obr::abi::getContext(path, &label) != 0L || label != "label") return 7;
  if (obr::abi::watchPoll(17L, path) != -116L) return 8;
  if (obr::abi::makeDirectoryContext(path, 493L, 1L, "label", 2L) != -17L) return 9;
  if (obr::abi::renameChecked(path, path, 1L, 0L, 0L) != -17L) return 10;
  string odd = path.sub(0, length(path) - 1);
  if (obr::abi::renameChecked(odd, path, 1L, 0L, 0L) != -13L) return 14;
  string over = path + "x";
  if (obr::abi::statExtended(-1L, over, &meta) != -36L) return 11;
  if (obr::abi::renameChecked(path, over, 1L, 0L, 0L) != -36L) return 12;
  if (obr::abi::renameChecked(over, path, 1L, 0L, 0L) != -36L) return 18;
  return 0;
}`);
  const requests = [];
  const pathBytes = Buffer.from(boundary);
  const same = (actual, expected = pathBytes) => assert.ok(actual.equals(expected), `unexpected UTF-8 field (${actual.length} B)`);
  const result = runGuest(bytes, ["metadata-path", boundary], { service({ op, arg, input }) {
    if (op < 90 || op > 98) return undefined;
    requests.push(op);
    if (op === 92) {
      assert.deepEqual(Buffer.concat(input), words(77, 1));
      return { status: Wire.badHandle };
    }
    const frame = Buffer.concat(input);
    const prefixWords = { 90: 1, 91: 7, 94: 2, 95: 1, 96: 2, 97: 1, 98: 3 }[op];
    const count = { 94: 3, 95: 2, 97: 2, 98: 2 }[op] ?? 1;
    const [path, second, value] = countedFields(frame, prefixWords * 8, count);
    if (op === 90 && arg(0) === 77) {
      assert.equal(path.length, 0);
      return { status: Wire.badHandle };
    }
    same(path, op === 98 && path.length === 8191 ? pathBytes.subarray(0, 8191) : pathBytes);
    if (op === 90) {
      assert.equal(arg(0), -1);
      return { reply: [Buffer.concat([words(77, 1, 4, 3, 420, 7, 8, -1, -1, 1, 1, 5, 5), Buffer.from("label")])] };
    }
    if (op === 91) {
      assert.deepEqual(frame.subarray(0, 56), words(-1, 16, 0, 0, 0, 0, 123));
      return { status: Wire.access };
    }
    if (op === 94) {
      assert.deepEqual(frame.subarray(0, 16), words(1, 0));
      assert.equal(value.length, 0);
      if (second.toString() === "user.small") return { status: Wire.small, detail: 17 };
      same(second, Buffer.from("user.x"));
      return { status: Wire.noData };
    }
    if (op === 95) {
      assert.equal(arg(0), 1);
      assert.equal(second.length, 0);
      return { reply: [Buffer.concat([words(5), Buffer.from("label")])] };
    }
    if (op === 96) {
      assert.deepEqual(frame.subarray(0, 16), words(2, 17));
      return { status: Wire.stale };
    }
    if (op === 97) {
      assert.equal(arg(0), 493);
      same(second, Buffer.from("label"));
      return { status: Wire.exists };
    }
    assert.deepEqual(frame.subarray(0, 24), words(1, 0, 0));
    same(second);
    return { status: path.length === 8191 ? Wire.access : Wire.exists };
  } });
  assert.equal(result.exit, 0, `SDK metadata probe check ${result.exit}; ops=${requests}`);
  assert.deepEqual(requests, [90, 90, 91, 92, 94, 94, 95, 96, 97, 98, 98]);
});

const atProbe = compileCapacity([], [], `import obr.abi.core;
deRfun main(array[string] args): int {
  long fd = obr::abi::openAt(33L, args[1], 1L);
  return (int)fd;
}`);

test("openAt (93) preserves relative dirfd, ignores it for absolute paths, and carries precise status", () => {
  for (const [name, dir, expected, status] of [["/aé", -1, 77, Wire.ok], ["aé", 33, -20, Wire.notDirectory],
    ["bad", 33, -9, Wire.badHandle], ["stale", 33, -116, Wire.stale]]) {
    let seen = 0;
    const result = runGuest(atProbe, ["open-at", name], { service({ op, input }) {
      if (op !== 93) return undefined;
      seen++;
      assert.deepEqual(input, [words(dir, 1, Buffer.byteLength(name)), Buffer.from(name)]);
      return status === Wire.ok ? { reply: [words(77)] } : { status };
    } });
    assert.equal(result.exit, expected);
    assert.equal(seen, 1);
  }
});

test("openAt admits 8192 UTF-8 bytes and rejects 8193 before dispatch", () => {
  const rejected = runGuest(atProbe, ["open-at", boundary + "x"]);
  assert.equal(rejected.exit, -36);
  assert.ok(rejected.trace.every(({ op }) => op !== 93));
  let seen = 0;
  const accepted = runGuest(atProbe, ["open-at", boundary], { service({ op, input }) {
    if (op !== 93) return undefined;
    seen++;
    assert.deepEqual(input, [words(-1, 1, 8192), Buffer.from(boundary)]);
    return { reply: [words(77)] };
  } });
  assert.equal(accepted.exit, 77, "the SDK must not reject 8192 UTF-8 bytes");
  assert.equal(seen, 1);
});

test("spawn and exec count the executable path separately from argv", () => {
  const probe = compileCapacity([], [], `import obr.abi.core;
deRfun main(array[string] args): int {
  array[string] argv = new array[string](1);
  argv[0] = "app";
  array[string] env = new array[string](0);
  array[long] handles = new array[long](0);
  long spawned = obr::abi::spawnWithHandles(args[1], argv, env, handles);
  long exec = obr::abi::exec(args[1], argv, env);
  if (args[2] == "over") return spawned == -36L && exec == -36L ? 0 : 1;
  return spawned == 42L && exec == -2L ? 0 : 2;
}`);
  for (const [name, kind, expected] of [[boundary, "full", [2, 39]], [boundary + "b", "over", []]]) {
    const calls = [];
    const result = runGuest(probe, ["launch-path", name, kind], { service({ op, input }) {
      if (op !== 2 && op !== 39) return undefined;
      calls.push(op);
      const [executable, argv, env, inherited] = countedFields(Buffer.concat(input), 0, op === 2 ? 4 : 3);
      assert.deepEqual(executable, Buffer.from(boundary));
      assert.deepEqual(countedFields(argv, 0, 1), [Buffer.from("app")]);
      assert.equal(env.length, 0);
      if (op === 2) assert.equal(inherited.length, 0);
      return op === 2 ? { reply: [words(42)] } : { status: Wire.notFound };
    } });
    assert.equal(result.exit, 0);
    assert.deepEqual(calls, expected);
  }
});

const pathSource = fs.readFileSync(path.join(repo, "ZerOS-PRO/Kernel/Fs/vfs/Path.obr"), "utf8");
const normalize = /^deRfun vfsNormalizeUser\([\s\S]*?^}/m.exec(pathSource)?.[0];
assert.ok(normalize, "kernel normalizer source is present");

function kernelPathCheck(check) {
  return runSupervisorCapacity(`import vfs;
import memory;
import obr.text.text;
// These probes use absolute paths; the relative-path branch has no cwd node.
deRfun vfsCapacity(): long { return 0L; }
deRfun vfsKind(long node): long { return 0L; }
deRfun vfsPathOf(long node): string { return ""; }
${normalize}
deRfun main(): int {
  long address = 100000L;
  long dest = 180000L;
  for (long i = 0L; i < 8192L; i++) {
    memory::storeOctet(i % 512L == 0L ? 47L : 97L, address + i);
  }
  ${check}
  return 0;
}`, { modules: [path.join(repo, "Compiler/ObrCompiler/lib/obr/text/text.obr")] });
}

test("kernel accepts 8191 bytes and enforces the NAME_MAX boundary", () => {
  const result = kernelPathCheck(`memory::storeOctet(0L, address + 8191L);
  memory::storeOctet(90L, dest + 8L + 8192L);
  if (vfsNormalizeUser(0L, address, dest) != 8191L) return 1;
  if (memory::load64(dest) != 8191L || memory::loadOctet(dest + 8L + 8191L) != 0L
      || memory::loadOctet(dest + 8L + 8192L) != 90L) return 2;
  memory::storeOctet(97L, address + 512L);
  memory::storeOctet(0L, address + 513L);
  if (vfsNormalizeUser(0L, address, dest) != 513L) return 3;
  memory::storeOctet(97L, address + 513L);
  memory::storeOctet(0L, address + 514L);
  if (vfsNormalizeUser(0L, address, dest) != -36L) return 4;`);
  assert.equal(result, 0, `kernel normalization boundary check ${result}`);
});

test("kernel accepts 8192 bytes, rejects 8193, and preserves NUL and sideband storage", () => {
  const result = kernelPathCheck(`memory::storeOctet(98L, address + 8192L);
  memory::storeOctet(0L, address + 8193L);
  memory::store64(92L, dest - 8L);
  memory::store64(91L, dest);
  memory::storeOctet(90L, dest + 8L);
  memory::storeOctet(93L, dest + 8L + 8193L);
  if (vfsNormalizeUser(0L, address, dest) != -36L) return 1;
  if (memory::load64(dest - 8L) != 92L || memory::load64(dest) != 91L
      || memory::loadOctet(dest + 8L) != 90L) return 2;
  memory::storeOctet(0L, address + 8192L);
  if (vfsNormalizeUser(0L, address, dest) != 8192L) return 3;
  if (memory::load64(dest - 8L) != 0L || memory::load64(dest) != 8192L
      || memory::loadOctet(dest + 8L + 8192L) != 0L || memory::loadOctet(dest + 8L + 8193L) != 93L) return 4;`);
  assert.equal(result, 0, `kernel 8192-byte boundary check ${result}`);
});

test("real KABI gathers a full UTF-8 path without crossing either work slot", () => {
  const result = runSupervisorCapacity(`import kabi;
import vfs;
import user;
import memory;
import obr.text.text;
deRfun main(): int {
  string path = "${boundary}";
  long sq = 100000L; long vectors = 101000L; long input = 102000L;
  long work = 140000L; long other = work + VfsPathWorkBytes;
  kabiStore(sq + 48L, vectors); kabiStore(sq + 56L, 2L);
  kabiStore(vectors, input); kabiStore(vectors + 8L, 8191L);
  kabiStore(vectors + 16L, input + 8191L); kabiStore(vectors + 24L, 2L);
  if (obr::text::encode(input, 8192L, path) != 8192L) return 1;
  memory::storeOctet(165L, input + 8192L);
  kabiStore(work - 8L, 91L); kabiStore(other, 92L);
  kabiStore(other + VfsPathWorkBytes, 93L);
  long raw = work + VfsPathRawOffset;
  if (kabiPath(0L, sq, 0L, 8192L, work) != work + 16L) return 2;
  if (kabiLoad(work - 8L) != 91L || kabiLoad(other) != 92L || kabiLoad(work) != 0L
      || kabiLoad(work + 8L) != 8192L || vfsCountedText((work + 8L)) != path) return 3;
  if (memory::loadOctet(raw + 8192L) != 0L || memory::loadOctet(work + 16L + 8192L) != 0L
      || (long)(memory::loadOctet(input + 8192L) & 255L) != 165L) return 4;
  if (kabiPath(0L, sq, 0L, 8193L, other) != -36L || kabiLoad(other) != 92L) return 5;
  if (kabiPath(0L, sq, 0L, 8192L, other) != other + 16L || kabiLoad(other + VfsPathWorkBytes) != 93L) return 6;
  if (kabiLoad(other + 8L) != 8192L || vfsCountedText(other + 8L) != path) return 7;
  memory::storeOctet(195L, input + 8191L);
  if (kabiPath(0L, sq, 0L, 8192L, work) != -22L) return 8;
  memory::storeOctet(0L, input + 8191L);
  if (kabiPath(0L, sq, 0L, 8192L, work) != -22L) return 9;
  memory::storeOctet(47L, input + 8191L);
  if (kabiPath(0L, sq, 0L, 8192L, work) != work + 16L || kabiLoad(work) != 1L || kabiLoad(work + 8L) != 8191L) return 10;
  if (spawnProgramToken(other + 8L, 8192L) <= 0L || spawnProgramToken(other + 8L, 8193L) != -36L) return 11;
  return 0;
}`);
  assert.equal(result, 0, `kernel path scratch check ${result}`);
});

test("kernel Wire opens and stats a full UTF-8 VFS path and parses odd rename fields", () => {
  let fullNasRequests = 0;
  const result = runSupervisorCapacity(`import kabi;
import vfs;
import proc;
import cpu;
import fd;
import user;
import memory;
import obr.text.text;

deRfun pathReply(long pid, long op, long bytes, long room, long status, long used, long detail): boolean {
  long sq = 100000L; long iv = 101000L; long ov = 101064L;
  long cq = 101128L; long input = 102000L; long output = 130000L;
  kabiStore(sq, 1L); kabiStore(sq + 8L, 1L); kabiStore(sq + 16L, 1L);
  kabiStore(sq + 24L, kabiLoad(sq + 24L) + 1L); kabiStore(sq + 32L, op);
  kabiStore(sq + 48L, bytes > 0L ? iv : 0L); kabiStore(sq + 56L, bytes > 0L ? 1L : 0L);
  kabiStore(sq + 64L, room > 0L ? ov : 0L); kabiStore(sq + 72L, room > 0L ? 1L : 0L);
  kabiStore(sq + 88L, cq);
  kabiStore(iv, input); kabiStore(iv + 8L, bytes);
  kabiStore(ov, output); kabiStore(ov + 8L, room);
  memory::repeat(output, 90L, room + 1L);
  if (kabiDispatch(procCore(pid), pid, sq) != status) return false;
  return kabiLoad(cq + 32L) == status && kabiLoad(cq + 40L) == used && kabiLoad(cq + 48L) == detail
      && memory::loadOctet(output + used) == 90L;
}

deRfun main(): int {
  if (cpuInit() != 0L || vfsInit() != 0L || fdTableAlloc() != 0L || procAlloc(0L) != 1L) return 1;
  long pid = procAlloc(1L);
  if (pid < 2L || procSetCurrent(pid) != 0L || procBindCore(pid, threadCore(threadPrimary(pid))) != 0L) return 2;
  long input = 102000L; long output = 130000L;
  string name = "${boundary}";
  if (obr::text::encode(input + 24L, 8192L, name) != 8192L) return 3;
  long parent = -1L;
  for (long n = 512L; n < 8192L; n += 512L) {
    memory::storeOctet(0L, input + 24L + n);
    parent = vfsMkdirUser(0L, input + 24L, 493L, 0L, 0L, 0L);
    if (parent < 0L) return 4;
    memory::storeOctet(47L, input + 24L + n);
  }
  memory::storeOctet(0L, input + 24L + 8192L);
  long file = vfsCreateUser(0L, input + 24L, 420L, 0L, 0L, 0L);
  if (file < 0L || vfsLookupUser(input + 24L) != file) return 5;
  kabiStore(input, 9999L); kabiStore(input + 8L, 1L); kabiStore(input + 16L, 8192L);
  if (!pathReply(pid, 93L, 8216L, 8L, 0L, 8L, 0L)) return 6;
  long handle = kabiLoad(output); long table = procFdTable(pid);
  if (fdNode(table, fdResolveHandle(table, handle)) != file) return 7;
  long dir = fdHandle(table, fdOpenNode(table, parent, 0L));
  kabiStore(input, dir); kabiStore(input + 16L, 511L);
  memory::move(input + 24L, input + 24L + 7681L, 511L);
  memory::storeOctet(0L, input + 535L);
  if (!pathReply(pid, 93L, 535L, 8L, 0L, 8L, 0L)) return 8;
  if (fdNode(table, fdResolveHandle(table, kabiLoad(output))) != file || vfsResolveUser(parent, input + 24L) != file) return 9;
  kabiStore(input + 16L, 512L); memory::storeOctet(97L, input + 535L);
  if (!pathReply(pid, 93L, 536L, 8L, 22L, 0L, 0L)) return 10;
  kabiStore(input, -1L); kabiStore(input + 8L, 8192L);
  obr::text::encode(input + 16L, 8192L, name);
  long statBytes = 104L + obr::text::span(vfsContext(file));
  if (!pathReply(pid, 90L, 8208L, 0L, 11L, 0L, statBytes)) return 11;
  if (!pathReply(pid, 90L, 8208L, statBytes, 0L, statBytes, 0L) || kabiLoad(output) != vfsObject(file)) return 12;
  kabiStore(input, handle); kabiStore(input + 8L, 0L);
  if (!pathReply(pid, 90L, 16L, statBytes, 0L, statBytes, 0L) || kabiLoad(output) != vfsObject(file)) return 13;
  kabiStore(input, 0L); kabiStore(input + 8L, 0L); kabiStore(input + 16L, 0L);
  kabiStore(input + 24L, 8192L);
  obr::text::encode(input + 32L, 8192L, name);
  kabiStore(input + 8224L, 8191L);
  memory::move(input + 8232L, input + 32L, 8191L);
  if (!pathReply(pid, 98L, 16423L, 0L, 0L, 0L, 0L)) return 14;
  kabiStore(input + 24L, 8191L);
  kabiStore(input + 8223L, 8192L);
  obr::text::encode(input + 8231L, 8192L, name);
  if (!pathReply(pid, 98L, 16422L, 0L, 1L, 0L, 0L)) return 15;
  if (!pathReply(pid, 98L, 16423L, 0L, 0L, 0L, 0L)) return 16;
  long launch = 160008L;
  if (spawnAuthorizePath(pid, input + 8231L, 8192L, launch, &file) != -13L
      || memory::load64(launch) != 8192L) return 17;
  if (spawnAuthorizePath(pid, input + 8231L, 8193L, launch, &file) != -36L) return 18;
  obr::text::encode(input + 8L, 8192L, name);
  memory::storeOctet(98L, input + 8199L);
  memory::storeOctet(0L, input + 8200L);
  if (vfsMkdirUser(0L, input + 8L, 493L, 0L, 0L, 0L) < 0L) return 19;
  kabiStore(input, 8192L);
  if (!pathReply(pid, 31L, 8200L, 0L, 0L, 0L, 0L)) return 20;
  if (!pathReply(pid, 30L, 0L, 8199L, 11L, 0L, 8200L)) return 21;
  if (!pathReply(pid, 30L, 0L, 8200L, 0L, 8200L, 0L) || kabiLoad(output) != 8192L
      || vfsCountedText(output) != name.sub(0, length(name) - 1) + "b") return 22;
  return 0;
}`, { steps: 500_000_000, service(group, op, args, core) {
    assert.deepEqual([group, op], [4n, 5n]);
    const [channel, address, count] = args;
    assert.equal(channel, 2n);
    const request = Buffer.from(core.memory.readRange(address, count));
    assert.ok([15, 17].includes(request[0]), `NAS metadata verb ${request[0]}`);
    assert.equal(request.readUInt16LE(8), request.length - 10);
    if (request.length === 8202 && request.subarray(10).equals(Buffer.from(boundary))) fullNasRequests++;
    return -2n; // Empty NAS overlay; opens and metadata resolve the real VFS objects.
  } });
  assert.equal(result, 0, `kernel boundary Wire check ${result}`);
  assert.ok(fullNasRequests > 0, "the real kernel sends the complete 8192-byte path to NAS");
});
