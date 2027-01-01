import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const engine = path.join(repo, "ZerOS-PRO/Resource/App/ime/Engine");
const exe = process.platform === "win32" ? "obrc.exe" : "obrc";
const obrc = path.resolve(process.env.OBRC || path.join(repo, "Compiler/ObrCompiler", exe));
const tempRoot = path.join(os.tmpdir(), "opencode");
const work = fs.mkdtempSync(path.join(fs.existsSync(tempRoot) ? tempRoot : os.tmpdir(), "ime-engine-"));
const out = path.join(work, "probe.zbin");

const { outputFiles: [runtimeBundle] } = await build({
  stdin: {
    contents: `export { ZerOS } from "./Native/ZbinRuntime";`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
  },
  bundle: true, write: false, format: "esm", platform: "node", target: "es2022",
});
const { ZerOS } = await import(`data:text/javascript;base64,${Buffer.from(runtimeBundle.contents).toString("base64")}`);

const queries = ["NI", "ni'", "ni'hao", "xian", "zzzzz", "'ni"];
const perfQueries = ["n", "ni", "nih", "ni'", "ni'hao", "nihaoa", "nihaob", "nihaoc",
  "nihaod", "nihaoe", "nihaof", "nihaag", "n", "ni'hao", "nihaoz", "nihaoaaa"];
queries.push(...perfQueries, "xi'an");

function execute(binary, { sources = {}, mode = 0, image, chunks = [1, 2, 7, 3, 19, 5, 13] } = {}) {
  const report = { names: [], pages: [], selected: [], timings: [], phases: [], opens: [], bytes: [] };
  let current;
  let offset = 0;
  let piece = 0;
  let imageOffset = 0;
  let installed;
  let lastStamp;
  let phaseStart;
  const runtime = new ZerOS.Hardware.Cpu.ZbinRuntime({ platform: { svc(envelope, _addr, core) {
    const view = Buffer.from(envelope);
    const [op, a, b, c, d, e] = Array.from({ length: 6 }, (_, i) => Number(view.readBigInt64LE(i * 8)));
    const read = (addr, len) => Buffer.from(installed.memory.readRange(BigInt(addr), BigInt(len)));
    const write = (addr, bytes) => {
      if (bytes.length !== 0) installed.memory.writeRange(BigInt(addr), BigInt(bytes.length), bytes);
      return BigInt(bytes.length);
    };
    const number = [a, b, c, d, e];
    switch (op) {
      case 0: return BigInt(mode);
      case 1: {
        const name = read(a, b).toString("utf8");
        current = Object.hasOwn(sources, name) ? Buffer.from(sources[name]) : undefined;
        report.opens.push(name);
        offset = 0;
        return current === undefined ? -1n : 0n;
      }
      case 2: {
        const bytes = current.subarray(offset, offset + Math.min(b, chunks[piece++ % chunks.length]));
        offset += bytes.length;
        return write(a, bytes);
      }
      case 3: report.diagnostic = number; break;
      case 4: report.progress = number; break;
      case 5: report.build = number; break;
      case 6: report.bytes.push(read(a, b)); break;
      case 7: return write(a, Buffer.from(queries[b]));
      case 8: report.pages.push({ page: a, count: b, total: c, probes: d, ranges: e, candidates: [] }); break;
      case 9: report.pages.at(-1).candidates.push(read(a, b).toString("utf8")); break;
      case 10: report.selected.push(read(a, b).toString("utf8")); break;
      case 11: {
        const source = image ?? (imageOffset === 0 ? Buffer.concat(report.bytes) : report.image);
        report.image = source;
        const bytes = source.subarray(imageOffset, imageOffset + Math.min(b, 23));
        imageOffset += bytes.length;
        return write(a, bytes);
      }
      case 12: {
        const stamp = { retired: core.state().retired, now: process.hrtime.bigint() };
        if (b === 0) lastStamp = stamp;
        else report.timings.push({ query: perfQueries[a], probes: c, ranges: d, count: e,
          instructions: Number(stamp.retired - lastStamp.retired), ms: Number(stamp.now - lastStamp.now) / 1e6 });
        break;
      }
      case 13: report.names.push(read(a, b).toString("utf8")); break;
      case 14: return write(a, Buffer.from("root"));
      case 15: report.load = number; break;
      case 16: {
        const now = process.hrtime.bigint();
        if (b === 1) report.phases.push({ phase: a === 0 ? "parse" : "build", ms: Number(now - phaseStart) / 1e6 });
        phaseStart = now;
        report.arenaBytes = c;
        break;
      }
      default: throw new Error(`unexpected guest operation ${op}`);
    }
    return 0n;
  } } });
  installed = runtime.loadExecutable(binary, { sourceFile: "ime-engine-probe.zbin" });
  let result;
  for (let slice = 0; slice < 256; slice += 1) {
    result = installed.core.runSlice(1_000_000);
    if (result.kind !== "yield" && result.kind !== "limit") break;
  }
  assert.equal(result.kind, "halt", JSON.stringify(result.fault, (_, value) => typeof value === "bigint" ? `${value}n` : value));
  assert.equal(installed.core.getRegister(0), 0n, `guest probe failed: ${JSON.stringify({ ...report, image: undefined, bytes: undefined })}`);
  return report;
}

const header = (name, options = "") => `---\nname: ${name}\n${options}...\n`;
const sources = {
  root: "\uFEFF# 合成数据\r\n" +
    (header("root", 'version: "1"\ncolumns: [weight, text, "code"] # reordered\nimport_tables:\n  - part\n  - shared\n') +
     "5\t甲\tni\n300\t合成\tni hao\n20\t甲\tjia\n2\t西安\txi an").replaceAll("\n", "\r\n"),
  part: header("part", "import_tables: ['shared']\ncolumns:\n- text\n- code\n") + "丙\tni\n前缀\tni'hu",
  shared: header('"shared"') + "乙\tni\t5\n单音\txian\t42\n",
};

function summary(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { p50: sorted[Math.ceil(sorted.length * 0.5) - 1], p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted.at(-1) };
}

try {
  const compile = spawnSync(obrc, [path.join(here, "fixtures/ime-engine-probe.obr"),
    ...["imeindex", "imedict", "imecompose"].map((name) => path.join(engine, `${name}.obr`)),
    "-I", engine, "-I", path.join(repo, "Compiler/ObrCompiler/lib"), "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"),
    "--heap-bytes", "2097152", "-o", out],
  { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120_000 });
  assert.equal(compile.status, 0, `${compile.stdout}\n${compile.stderr}\n${compile.error ?? ""}`);
  const binary = fs.readFileSync(out);
  assert.equal(binary.subarray(0, 4).toString("ascii"), "ZBIN");

  const report = execute(binary, { sources });
  assert.deepEqual(report.opens, ["root", "part", "shared"], "DFS and shared dependency deduplication");
  assert.deepEqual(report.diagnostic, [0, -1, 0, 0, -1]);
  assert.deepEqual(report.progress, [Object.values(sources).reduce((n, s) => n + Buffer.byteLength(s), 0), 27, 8, 8, 3]);
  assert.equal(report.build[1], report.build[2]);
  assert.equal(report.build[3], 8);
  assert.equal(report.build[4], report.image.length);
  assert.equal(report.image.subarray(0, 4).toString("ascii"), "IME1");
  assert.equal(report.load[0], 1);
  assert.equal(report.load[1], report.load[2]);
  assert.deepEqual(report.pages.slice(0, 8).map((page) => page.candidates), [
    ["甲", "乙"], ["丙", "合成"], ["前缀"], ["丙", "合成"], ["合成", "前缀"], ["合成"], ["单音", "西安"],
    ["西安"],
  ]);
  assert.deepEqual(report.pages.slice(8), report.pages.slice(0, 8), "same pages, ranking, and search costs after attaching reloaded index");
  assert.deepEqual(report.selected, ["合成", "合成"]);

  const independent = execute(binary, { mode: 2, image: report.image });
  assert.deepEqual(independent.opens, []);
  assert.deepEqual(independent.pages, report.pages.slice(0, 8));
  const rebuilt = execute(binary, { sources, chunks: [1024] });
  assert.deepEqual(rebuilt.image, report.image, "wire output independent of feed boundaries");
  const alternate = execute(binary, { sources: { ...sources, root: sources.root.replace("合成\tni hao", "改写\tni hao") } });
  const switched = execute(binary, { sources, image: alternate.image });
  assert.deepEqual(switched.opens, report.opens);
  assert.deepEqual(switched.selected, ["合成", "改写"]);

  const truncated = report.image.subarray(0, -1);
  const corrupt = Buffer.from(report.image);
  corrupt[40] ^= 64;
  const badVersion = Buffer.from(report.image);
  badVersion[4] = 2;
  for (const [image, code] of [[truncated, -3], [corrupt, -4], [badVersion, -3]]) {
    const run = execute(binary, { sources, image });
    assert.equal(run.load[0], code);
    assert.equal(run.load[3], 0);
  }
  const rowOutsidePayload = Buffer.from(report.image);
  rowOutsidePayload.writeUInt32LE(0xffffffff, 32);
  const invalidTree = Buffer.from(report.image);
  invalidTree.writeUInt32LE(0xffffffff, invalidTree.length - 4);
  const wrongWinner = Buffer.from(report.image);
  const flatRoot = wrongWinner.length - 8 * 16 + 4;
  wrongWinner.writeUInt32LE((wrongWinner.readUInt32LE(flatRoot) + 1) % 8, flatRoot);
  for (const image of [rowOutsidePayload, invalidTree, wrongWinner]) {
    const run = execute(binary, { mode: 4, image });
    assert.equal(run.load[0], -5);
    assert.equal(run.load[3], 0);
  }

  const failCases = [
    [{ root: header("root") + "字\t\t10\n" }, [-19, 0, 4, 5, -1]],
    [{ root: header("root") + "字\tni\t-2\n" }, [-18, 0, 4, 8, -1]],
    [{ root: header("root") + "字\tni\t25.%\n" }, [-18, 0, 4, 8, -1]],
    [{ root: header("root") + "字\tni3\n" }, [-17, 0, 4, 5, -1]],
    [{ root: header("root") + "字\tni\t1\t0\n" }, [-14, 0, 4, 10, -1]],
    [{ root: header("root", "columns: [text, code, extra]\n") }, [-14, 0, 3, 23, -1]],
    [{ root: header("root", "columns: [text, weight]\n") }, [-14, 0, 4, 1, -1]],
    [{ root: header("root", "columns: [text, text, code]\n") }, [-14, 0, 3, 17, -1]],
    [{ root: header("root", "use_preset_vocabulary: true\n") }, [-22, 0, 3, 24, -1]],
    [{ root: header("root", "import_tables: [../outside]\n") }, [-16, 0, 3, 17, -1]],
    [{ root: header("root", "import_tables: [part]\n"), part: header("part", "import_tables: [root]\n") }, [-20, 1, 3, 0, 0], ["root"]],
    [{ root: header("root", "import_tables: [missing]\n") }, [-21, 0, 3, 0, 1], ["missing"]],
    [{ root: Buffer.concat([Buffer.from(header("root") + "字\tni\t1\n"), Buffer.from([0xf0, 0x80, 10])]) }, [-13, 0, 5, 1, -1]],
    [{ root: header("root") + "字".repeat(5500) + "\tni\n" }, [-11, 0, 4, 16385, -1]],
  ];
  for (const [input, expected, names = []] of failCases) {
    const run = execute(binary, { sources: input });
    assert.deepEqual(run.diagnostic, expected);
    assert.deepEqual(run.names, names);
    assert.equal(run.build, undefined);
    assert.equal(run.load, undefined);
  }
  const empty = execute(binary, { mode: 3, sources: { root: header("root") } });
  assert.equal(empty.build[3], 0);
  assert.equal(empty.load[0], 1);

  const large = header("root") + Array.from({ length: 8192 }, (_, i) => {
    const s = `${String.fromCharCode(97 + Math.floor(i / 676))}${String.fromCharCode(97 + Math.floor(i / 26) % 26)}${String.fromCharCode(97 + i % 26)}`;
    return `合成${i}\tni hao${s}\t${(i * 109) % 8192}\n`;
  }).join("");
  const perf = execute(binary, { mode: 1, sources: { root: large }, chunks: [1024] });
  assert.equal(perf.build[3], 8192);
  assert.equal(perf.timings.length, perfQueries.length);
  assert.deepEqual(perf.timings.map(({ count }) => count), [2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 0, 2, 2, 0, 1]);
  const instructions = summary(perf.timings.map(({ instructions }) => instructions));
  assert.ok(instructions.max < 20_000, JSON.stringify(perf.timings));
  console.log(JSON.stringify({ rows: 8192, samples: perf.timings.length, indexBytes: perf.build[4],
    arenaBytes: perf.arenaBytes, phases: perf.phases,
    instructions, vmMs: summary(perf.timings.map(({ ms }) => ms)),
    maxBinarySearchProbes: Math.max(...perf.timings.map(({ probes }) => probes)),
    maxRangeQueries: Math.max(...perf.timings.map(({ ranges }) => ranges)) }));
  const shuffled = large.split("\n");
  const reversed = [...shuffled.slice(0, 3), ...shuffled.slice(3, -1).reverse(), ""].join("\n");
  const disorder = execute(binary, { mode: 1, sources: { root: reversed }, chunks: [1024] });
  assert.equal(disorder.build[3], 8192);
  assert.deepEqual(disorder.timings.map(({ count }) => count), perf.timings.map(({ count }) => count));
  console.log(JSON.stringify({ rows: 8192, order: "reverse", phases: disorder.phases }));
  console.log("IME Obr engine: streaming, dependencies, diagnostics, lookup, composition, serialization and load passed");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
