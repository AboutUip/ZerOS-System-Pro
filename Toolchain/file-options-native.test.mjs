/* Run complete file command entry points in an isolated ZKABI2 process. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { counted, processService, stdlibTest, words } from "./stdlib-test-runtime.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const { work, compile, compileFile, execute, printLibrary, scratchMemory } = await stdlibTest("file-options-native");
const files = new Map([
  ["/", words(1, 2, 0, 0, 493, 0, 0)],
  ["/dir", words(2, 2, 0, 0, 1023, 0, 0)],
  ["/dir/a", words(3, 1, 3, 1704067200000000000n, 420, 0, 0)],
  ["/-f", words(4, 1, 0, 0, 420, 0, 0)],
  ["/a", words(5, 1, 3, 10, 420, 0, 0)],
  ["/b", words(6, 1, 3, 10, 420, 0, 0)],
  ["/out", words(7, 2, 0, 0, 493, 0, 0)],
  ["/out/a", words(8, 1, 3, 20, 384, 17, 23)],
  ["/dir2", words(11, 2, 0, 0, 493, 0, 0)],
  ["/mode", words(14, 2, 0, 0, 420, 0, 0)],
]);
const sourceAccessed = new Map([["/dir", 123n], ["/dir/a", 1704067200123456789n], ["/a", -123n]]);
const copyCases = (command) => {
  const copy = command === "cp";
  const transfer = (from, to) => `${copy ? "copy" : "rename"} ${from} ${to}`;
  return [
    [["/a", "-nv", "/out"], 0, ""],
    [["-u", "/a", "/out"], 0, ""],
    [["-i", "/a", "/out"], 0, ""],
    [["-T", "/a", "/out"], 1, ""],
    [["/a", "/./a"], copy ? 1 : 0, ""],
    [["-vt/out", "/a", "/b"], 0, /\/out\/a.*\n.*\/out\/b/, [], [transfer("/a", "/out/a"), transfer("/b", "/out/b")]],
    [["/a", "--target-directory=/out", "/b", "-n"], 0, "", [], [transfer("/b", "/out/b")]],
    [["-T", "-t/out", "/a"], 1, ""],
    [["/a", "/b", "/missing"], 1, ""],
    [["/a", "/out/a"], 0, "", [], [transfer("/a", "/out/a")]],
    [["/dir", "/dir/sub", ...(copy ? ["-R"] : [])], 1, ""],
    ...(copy ? [
      [["-R", "/dir", "/new"], 0, "", [], ["mkdir /new", transfer("/dir/a", "/new/a")]],
      [["-a", "/dir", "/new"], 0, "", [], ["mkdir /new", transfer("/dir/a", "/new/a"),
        "mode /new/a 420", "times /new/a 1704067200123456789 1704067200000000000", "mode /new 1023", "times /new 123 0"]],
      [["--preserve=timestamps", "/a", "/out/a"], 0, "", [], [transfer("/a", "/out/a"), "times /out/a -123 10"]],
    ] : [
      [["-v", "/dir", "/dir"], 0, /\/dir.*\/dir/],
      [["-t", "/dir", "/dir"], 1, ""],
      [["/a", "/a"], 0, ""],
    ]),
  ];
};
const probes = {
  realpath: [
    [["-q", "missing"], 0, "/dir/missing\n"],
    [["-eq", "missing"], 1, ""],
    [["-q", "missing/../a"], 1, ""],
    [["-mq", "missing/../a"], 0, "/dir/a\n"],
    [["-q", "/dir/a/"], 1, ""],
    [["-m", "--relative-to=/other", "/dir/a"], 0, "../dir/a\n"],
    [["-m", "--relative-base=/dir", "/dir/a", "/dir2/a"], 0, "a\n/dir2/a\n"],
  ],
  stat: [
    [["-c", "%a %A %Y %y", "/dir/a"], 0, "644 -rw-r--r-- 1704067200 2024-01-01 00:00:00.000000000 +0000\n"],
    [["--format=%A %F", "/dir"], 0, "drwxrwxrwt directory\n"],
  ],
  rm: [
    [["-rf", "dir", "--", "-f"], 0, "", ["dir/a", "dir", "-f"]],
    [["dir", "-rfv", "missing", "--", "-f"], 0, /dir\/a[^\n]*\n[^\n]*dir[^\n]*\n[^\n]*-f/, ["dir/a", "dir", "-f"]],
    [["dir", "-rfv", "--invalid", "--", "-f"], 1, "", [], [], /unknown option -- invalid/, 0],
    [["dir", "-rfv", "--interactive=always", "--", "-f"], 0, "", [], [], /\?/, 2],
    [["missing"], 1, ""],
    [["-f", "missing"], 0, ""],
    ...["/", "//", "dir/../", "./."].map((name) => [["-rf", name], 1, ""]),
  ],
  chmod: [
    [["0899", "/dir/a"], 1, ""],
    [["-x", "/dir/a"], 0, "", [], ["mode /dir/a 420"]],
    [["u+x,g+w", "/dir/a"], 0, "", [], ["mode /dir/a 500"]],
    [["a+X", "/dir", "/dir/a"], 0, "", [], ["mode /dir 1023", "mode /dir/a 420"]],
    [["a+X", "/mode", "/dir/a"], 0, "", [], ["mode /mode 493", "mode /dir/a 420"]],
    [["0755", "/dir/a"], 0, "", [], ["mode /dir/a 493"]],
  ],
  touch: [
    [["-d", "2023-02-29", "/dir/a"], 1, ""],
    [["-d", "@-1x", "/dir/a"], 1, ""],
    [["-d", "@123.456789", "/dir/a"], 0, "", [], ["times /dir/a 123456000000 123456000000"]],
    [["-d", "2024-02-29T12:34:56.700Z", "/dir/a"], 0, "", [], ["times /dir/a 1709210096700000000 1709210096700000000"]],
    [["-t", "202401010000.00", "/dir/a"], 0, "", [], ["times /dir/a 1704067200000000000 1704067200000000000"]],
  ],
  ls: [
    [["--human-readable", "-a", "-R", "-S", "/dir"], 0, /\ba\b/],
    [["-laAdRUSh", "/dir"], 0, /^d[^\n]*\s\/dir\n$/],
    [["-l", "--all", "--human-readable", "-RUS", "/out"], 0, /\b2\.0K\s+.*\bb\n[^\n]*\b3\s+.*\ba\n/],
    [["-sk", "/out/a"], 0, /^ *8 +\/out\/a\n$/],
  ],
  cp: copyCases("cp"),
  mv: copyCases("mv"),
};

function peerFor(args, image, libraries) {
  const cwd = args[0] === "rm" ? "/" : "/dir";
  const output = [];
  const errors = [];
  const removed = [];
  const mutations = [];
  const entries = new Map(files);
  if (args[0] === "ls") {
    entries.set("/out/b", words(12, 1, 2048, 20, 420, 0, 0));
    entries.set("/out/.hidden", words(13, 1, 1, 20, 420, 0, 0));
  }
  const accessed = new Map(sourceAccessed);
  const bodies = new Map([
    ["/a", Buffer.from([65, 0, 67])], ["/b", Buffer.from([66, 0, 68])],
    ["/dir/a", Buffer.from([65, 0, 67])], ["/out/a", Buffer.from("old")],
  ]);
  const handles = new Map();
  let nextHandle = 3;
  let nextObject = 9;
  let source;
  const wire = processService(args, ({ op, input }) => {
    const n = (offset = 0) => Number(input.readBigUInt64LE(offset));
    const name = (offset = 0, end = input.length) => {
      assert.equal(n(offset), end - offset - 8);
      return new TextDecoder("utf-8", { fatal: true }).decode(input.subarray(offset + 8, end));
    };
    const absolute = (value) => path.posix.resolve(cwd, value);
    switch (op) {
      case 4: return {};
      case 5: {
        const mode = n();
        const key = absolute(name(8));
        const reading = (mode & 3) === 1;
        if (reading && !bodies.has(key)) return { status: 10 };
        if (!reading && (mode & 8) && entries.has(key)) return { status: 17 };
        const fd = nextHandle++;
        handles.set(fd, { key, reading, offset: 0 });
        if (reading) source = key;
        else {
          bodies.set(key, Buffer.alloc(0));
          if (!entries.has(key)) entries.set(key, words(nextObject++, 1, 0, 0, 420, 0, 0));
          mutations.push(`copy ${source} ${key}`);
        }
        return { data: words(fd) };
      }
      case 6:
        assert.ok(handles.delete(n()));
        return {};
      case 7: {
        if (n() === 0) return { data: counted(Buffer.alloc(0)) };
        const handle = handles.get(n());
        assert.ok(handle?.reading);
        const result = bodies.get(handle.key).subarray(handle.offset, handle.offset + Math.min(n(8), 1));
        handle.offset += result.length;
        return { data: counted(result) };
      }
      case 8: {
        const fd = n();
        const body = input.subarray(16);
        assert.equal(n(8), body.length);
        if (fd === 1 || fd === 2) {
          (fd === 1 ? output : errors).push(body);
          return { data: words(body.length) };
        }
        const handle = handles.get(fd);
        assert.ok(handle && !handle.reading);
        bodies.set(handle.key, Buffer.concat([bodies.get(handle.key), body.subarray(0, 1)]));
        return { data: words(1) };
      }
      case 12:
        assert.deepEqual(input, words(1));
        return {};
      case 15: {
        const data = entries.get(absolute(name()));
        return data ? { data } : { status: 10 };
      }
      case 105: {
        assert.equal(args[0], "ls");
        const key = absolute(name());
        if (!entries.has(key)) return { status: 10 };
        // Occupied 512-byte blocks are independent of the logical length.
        return { data: words(key === "/out/a" ? 16 : 8) };
      }
      case 90: {
        assert.equal(input.readBigInt64LE(), -1n);
        const key = absolute(name(8));
        const data = entries.get(key);
        return data ? { data: Buffer.concat([data, words(accessed.get(key) ?? -1n, -1, 0, 1, 1), counted("")]) } : { status: 10 };
      }
      case 91: {
        assert.equal(input.readBigInt64LE(), -1n);
        const key = absolute(name(56));
        const previous = entries.get(key);
        if (!previous) return { status: 10 };
        const metadata = Buffer.from(previous);
        const mask = n(8);
        assert.ok([1, 24, 25].includes(mask));
        assert.deepEqual(input.subarray(24, 40), words(0, 0));
        if (mask & 1) {
          mutations.push(`mode ${key} ${n(16)}`);
          metadata.writeBigUInt64LE(input.readBigUInt64LE(16), 32);
        } else assert.equal(n(16), 0);
        if (mask & 24) {
          const atime = input.readBigInt64LE(40);
          const mtime = input.readBigInt64LE(48);
          mutations.push(`times ${key} ${atime} ${mtime}`);
          accessed.set(key, atime);
          metadata.writeBigInt64LE(mtime, 24);
        } else assert.deepEqual(input.subarray(40, 56), words(0, 0));
        entries.set(key, metadata);
        return {};
      }
      case 16: {
        const dir = absolute(name(16));
        const children = [...entries].filter(([key]) => key !== dir && path.posix.dirname(key) === dir);
        return { data: Buffer.concat([words(1, children.length, 1),
          ...children.flatMap(([key, metadata]) => [metadata, counted(path.posix.basename(key))])]) };
      }
      case 17:
        assert.deepEqual(input, words(1));
        return {};
      case 18: return scratch.allocate(input);
      case 19: return scratch.release(input);
      case 30: return { data: counted(cwd) };
      case 32: {
        const dir = absolute(name(8));
        if (entries.has(dir)) return { status: 17 };
        entries.set(dir, words(nextObject++, 2, 0, 0, n(), 0, 0));
        mutations.push(`mkdir ${dir}`);
        return {};
      }
      case 33:
        removed.push(name());
        return {};
      case 34: {
        const end = 8 + n();
        const from = absolute(name(0, end));
        const to = absolute(name(end));
        assert.ok(entries.has(from));
        mutations.push(`rename ${from} ${to}`);
        entries.set(to, entries.get(from));
        entries.delete(from);
        bodies.set(to, bodies.get(from));
        bodies.delete(from);
        return {};
      }
      case 41: return { data: words(0, 1704067200000000000n) };
      case 46:
        assert.deepEqual(input, words(1));
        return { status: 1 };
      default: assert.fail(`unexpected ${args[0]} operation ${op}`);
    }
  });
  const load = { ...wire.load, libraries };
  const scratch = scratchMemory(image, wire.options, load, 32 * 1024 * 1024);
  return { ...wire, load, output, errors, removed, mutations, bodies, handles, entries, accessed };
}

try {
  const failures = [];
  const date = compile("date-metadata", fs.readFileSync(path.join(repo, "ZerOS-PRO/Resource/Bin/date.obr"), "utf8"), {
    args: ["-I", path.join(repo, "Driver/Time")],
  });
  const dateLibraries = [printLibrary(), {
    name: "time",
    bytes: compileFile(path.join(repo, "Driver/Time/time.obr"), "time", {
      args: ["-shared", "-I", path.join(repo, "Driver/Time")], kind: 2,
    }),
  }];
  const datePeer = peerFor(["date", "-u", "-r", "/dir/a", "+%Y-%m-%d"], date, dateLibraries);
  execute("date-metadata", date, datePeer.options, datePeer.load);
  assert.deepEqual(datePeer.calls.at(-1)?.input, words(0),
    `date: ${Buffer.concat(datePeer.errors).toString("utf8")}; requests ${datePeer.calls.map(({ op }) => op)}`);
  assert.equal(Buffer.concat(datePeer.output).toString("utf8"), "2024-01-01\n");
  assert.equal(datePeer.calls.filter(({ op }) => op === 90).length, 1);
  assert.equal(datePeer.calls.filter(({ op }) => op === 18).length, 1, "only stdout storage is mapped on the short metadata path");
  console.log("date -u -r /dir/a +%Y-%m-%d: default-stack ZCP3 and nanosecond conversion passed");
  const options = compile("file-options-parser", `#VERSION 2
import obr.env.cli;
deRfun main(array[string] args): int {
  int index = 1;
  int pos = 0;
  obr::cli::Option option = obr::cli::nextOption(args, index, pos, "t");
  if (option.name != "-v" || option.attached || index != 1) return 1;
  option = obr::cli::nextOption(args, index, pos, "t");
  if (option.name != "-r") return 2;
  option = obr::cli::nextOption(args, index, pos, "t");
  if (option.name != "-t" || !option.attached || option.value != "out" || index != 2) return 3;
  option = obr::cli::nextOption(args, index, pos, "t");
  if (option.name != "--target-directory" || option.value != "dest") return 4;
  option = obr::cli::nextOption(args, index, pos, "t");
  if (!obr::cli::takeValue(args, index, option) || option.value != "-literal") return 5;
  option = obr::cli::nextOption(args, index, pos, "t");
  if (!option.attached || option.value != "" || index != 6) return 6;
  return 0;
}
`);
  const optionsPeer = processService(["cp", "-vrtout", "--target-directory=dest", "-t", "-literal", "--target-directory="], ({ op, input }) => {
    assert.equal(op, 4);
    assert.deepEqual(input, words(0));
  });
  assert.equal(execute("file-options-parser", options, optionsPeer.options, optionsPeer.load), 0n);
  assert.equal(optionsPeer.calls.length, 1);
  console.log("file-options-parser: grouped short options, attached values and literal arguments passed");
  let libraries;
  for (const [name, cases] of Object.entries(probes)) {
    let image;
    try {
      const command = fs.readFileSync(path.join(repo, "ZerOS-PRO/Resource/Bin", `${name}.obr`), "utf8");
      image = compile(name, command.replace(/^#DYN\s*$/mu, ""));
      libraries ??= [printLibrary()];
    } catch (error) {
      failures.push(`${name}: ${error.message}`);
      continue;
    }
    for (const [args, status, stdout, removed = [], mutations = [], stderr, reads] of cases) {
      try {
        const peer = peerFor([name, ...args], image, libraries);
        execute(name, image, peer.options, peer.load);
        assert.equal(peer.calls.at(-1)?.op, 4);
        assert.deepEqual(peer.calls.at(-1)?.input, words(status),
          `unexpected Wire exit; requests ${peer.calls.map(({ op }) => op).join(",")}; stderr ${Buffer.concat(peer.errors).toString("utf8")}`);
        const output = Buffer.concat(peer.output);
        if (typeof stdout === "string") assert.deepEqual(output, Buffer.from(stdout));
        else assert.match(output.toString("utf8"), stdout);
        assert.deepEqual(peer.removed, removed);
        assert.deepEqual(peer.mutations, mutations);
        if (stderr) assert.match(Buffer.concat(peer.errors).toString("utf8"), stderr);
        if (reads !== undefined) assert.equal(peer.calls.filter(({ op, input }) => op === 7 && input.readBigInt64LE() === 0n).length, reads);
        if (name === "ls" && args.includes("--all")) {
          assert.match(output.toString("utf8"), /\.hidden\n/);
        }
        assert.equal(peer.handles.size, 0);
        for (const change of mutations) {
          const [action, source, dest] = change.split(" ");
          if (action === "copy" || action === "rename") {
            const first = path.posix.basename(source) === "b" ? 66 : 65;
            assert.deepEqual(peer.bodies.get(dest), Buffer.from([first, 0, first + 2]));
          }
        }
        if (name === "cp" && args[0] === "--preserve=timestamps") {
          assert.equal(peer.accessed.get("/out/a"), -123n);
          const metadata = peer.entries.get("/out/a");
          assert.equal(metadata.readBigInt64LE(24), 10n);
          assert.deepEqual(metadata.subarray(32), words(384, 17, 23));
        }
        console.log(`${name} ${args.join(" ")}: passed`);
      } catch (error) {
        failures.push(`${name} ${args.join(" ")}: ${error.message}`);
      }
    }
  }
  assert.equal(failures.length, 0, failures.join("\n"));
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
