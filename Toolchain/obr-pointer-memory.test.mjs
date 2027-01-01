/**
 * Obr pointer arithmetic / pointer subscript + explicit memory::alloc/free MVP.
 *
 * ZCP3/ZBIN is the supported backend: byte-address pointer steps follow the real
 * element layout (scalar value width, slot structs, packed structs, unions),
 * p[i] is assignable (including compound assignment / ++ / -- / out-ref arguments),
 * and memory::alloc/free provide a deterministic 16-byte-aligned explicit heap
 * that coexists with the compiler bump allocations (strings/collections/closures/fail).
 * A shared image cannot use the executable's explicit heap.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { languageTestWork } from "./obr-language-test-work.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const compiler = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const linker = path.join(path.dirname(compiler), `obrld${suffix}`);
const archiver = path.join(path.dirname(compiler), `obrar${suffix}`);
const libInclude = path.join(path.dirname(compiler), "lib");
const memoryInclude = path.join(repo, "ZerOS-PRO/Hardware/Memory");
for (const [label, tool] of [["obrc", compiler], ["obrld", linker], ["obrar", archiver]]) {
  assert.ok(fs.existsSync(tool), `${label} is missing at ${tool}; build ObrCompiler first`);
}

const work = languageTestWork("obr-pointer-memory");

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { ZerOS as Zbin } from "./Native/ZbinRuntime";
      export const ZbinRuntime = Zbin.Hardware.Cpu.ZbinRuntime;
    `,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "obr-pointer-memory-runtime.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const { ZbinRuntime } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

function compile(source, extra, name, expectedStatus = 0, outputName = `${name}.zbin`) {
  const sourcePath = path.join(work, `${name}.obr`);
  fs.writeFileSync(sourcePath, source, "utf8");
  const output = path.join(work, outputName);
  const args = [
    sourcePath,
    ...extra,
    "-I",
    libInclude,
    "-I",
    memoryInclude,
    "-o",
    output,
  ];
  const result = spawnSync(compiler, args, {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
  assert.equal(
    result.status,
    expectedStatus,
    `${name}: status ${result.status}\n${result.stdout}\n${result.stderr}`,
  );
  if (expectedStatus !== 0) {
    assert.equal(fs.existsSync(output), false, `${name}: failed compile writes no output`);
  }
  return { result, output, sourcePath, args };
}

function runZcp3(file) {
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.subarray(0, 4).toString("ascii"), "ZBIN", `${path.basename(file)} magic`);
  const runtime = new ZbinRuntime();
  const installed = runtime.loadExecutable(bytes, { sourceFile: path.basename(file) });
  let result;
  for (let slice = 0; slice < 128; slice += 1) {
    result = installed.core.runSlice(2_000_000);
    if (result.kind !== "yield") break;
  }
  assert.ok(result, `${path.basename(file)} produced a run result`);
  return { result, core: installed.core };
}

function executeZcp3(file) {
  const { result, core } = runZcp3(file);
  assert.equal(
    result.kind,
    "halt",
    `${path.basename(file)} did not halt: ${result.fault?.message ?? result.kind}`,
  );
  return core.getRegister(0);
}

const pointerArithmeticSource = `#VERSION 2
import memory;

struct Pair { long a; long b; }
@Packed struct Tiny { byte a; short b; byte c; }
union Bits { long whole; byte first; }

deRfun bump(ref long v): void {
  v += 7L;
}

deRfun main(): int {
  byte* base = memory::alloc(256L);
  if (base == null) return 1;
  if (((long)base % 16L) != 0L) return 2;

  byte* bp = base;
  *(bp + 3L) = (byte)0x21;
  if (bp[3] != (byte)0x21) return 3;
  if (3L + bp != bp + 3L) return 4;
  bp += 2L;
  if (bp[1] != (byte)0x21) return 5;
  --bp;
  --bp;
  if (bp != base) return 6;
  bp++;
  if ((long)(bp - base) != 1L) return 7;
  bp--;
  if ((long)(bp - base) != 0L) return 8;

  long* lp = (long*)base;
  lp[0] = 0x1122334455667788L;
  lp[1] = 0x0102030405060708L;
  if (*(lp + 1L) != lp[1]) return 9;
  if ((long)((lp + 2L) - lp) != 2L) return 10;
  if ((long)(2L + lp - lp) != 2L) return 11;
  long* lp2 = lp + 1L;
  if (*(lp2 - 1L) != lp[0]) return 12;
  lp2 -= 1L;
  if (lp2 != lp) return 13;
  lp[1] += 9L;
  if (lp[1] != 0x0102030405060711L) return 14;
  long* mid = lp + 1L;
  bump(mid[0]);
  if (lp[1] != 0x0102030405060718L) return 15;
  long oldValue = lp[1]++;
  if (oldValue != 0x0102030405060718L || lp[1] != 0x0102030405060719L) return 16;

  short* sp = (short*)base;
  if ((long)(sp + 1L) - (long)sp != 2L) return 17;
  int* ip = (int*)base;
  if ((long)(ip + 1L) - (long)ip != 4L) return 18;
  if ((long)(lp + 1L) - (long)lp != 8L) return 19;
  double* dp = (double*)base;
  if ((long)(dp + 1L) - (long)dp != 8L) return 20;
  char* cp = (char*)base;
  if ((long)(cp + 1L) - (long)cp != 4L) return 21;
  boolean* boolp = (boolean*)base;
  if ((long)(boolp + 1L) - (long)boolp != 1L) return 22;

  Pair* pairp = (Pair*)base;
  pairp[0].a = 11L;
  pairp[0].b = 22L;
  pairp[1].a = 33L;
  pairp[1].b = 44L;
  if ((long)((pairp + 2L) - pairp) != 2L) return 23;
  if ((long)(pairp + 1L) - (long)pairp != 16L) return 24;
  if (pairp[1].a != 33L || (pairp + 1L).b != 44L) return 25;

  Tiny* tiny = (Tiny*)base;
  tiny[0].a = (byte)1;
  tiny[0].b = (short)2;
  tiny[0].c = (byte)3;
  tiny[1].a = (byte)4;
  tiny[1].b = (short)5;
  tiny[1].c = (byte)6;
  if ((long)(tiny + 1L) - (long)tiny != 4L) return 26;
  if (tiny[1].b != (short)5 || tiny[0].c != (byte)3) return 27;

  Bits* bits = (Bits*)base;
  bits[0].whole = 0x1234L;
  bits[1].whole = 0x5678L;
  if ((long)(bits + 1L) - (long)bits != 8L) return 28;
  if (bits[0].first != (byte)0x34 || bits[1].whole != 0x5678L) return 29;

  long* np = null;
  if ((long)(np + 2L) != 16L) return 30;
  if (memory::free(base) != 0L) return 31;
  return 0;
}
`;

const memoryAllocFreeSource = `#VERSION 2
import memory;

deRfun main(): int {
  byte* p = memory::alloc(64L);
  if (p == null) return 1;
  if (((long)p % 16L) != 0L) return 2;
  for (long i = 0L; i < 64L; i++) {
    if (p[i] != (byte)0) return 3;
  }
  p[0] = (byte)0x11;
  *(p + 5L) = (byte)0x22;
  span[byte] s = span[byte]((long)p, 64L);
  s[7] = (byte)0x33;
  if ((long)p[0] != 0x11L || (long)*(p + 5L) != 0x22L || (long)s[7] != 0x33L) return 4;

  if (memory::alloc(0L) != null) return 5;
  if (memory::alloc(-8L) != null) return 6;
  if (memory::alloc(2000000L) != null) return 7;
  if (memory::free(null) != 0L) return 8;
  if (memory::free((byte*)((long)p + 1L)) != -22L) return 9;
  if (memory::free((byte*)((long)p + 16L)) != -22L) return 10;
  long local = 1L;
  if (memory::free((byte*)&local) != -22L) return 11;

  if (memory::free(p) != 0L) return 13;
  if (memory::free(p) != -22L) return 14;
  byte* q = memory::alloc(64L);
  if (q != p) return 15;
  if (q[0] != (byte)0 || q[5] != (byte)0) return 16;
  q[0] = (byte)0x44;

  string st = "hello";
  string joined = st + " " + "world";
  if (length(joined) != 11) return 17;
  array[long] arr = new array[long](4);
  arr[0] = 9L;
  arr[1] = 10L;
  list[long] li = new list[long]();
  li.push(41L);
  li.push(43L);
  set[long] setv = new set[long]();
  setv.add(5L);
  setv.add(7L);
  map[long, long] mp = new map[long, long]();
  mp.put(1L, 2L);
  long captured = 31L;
  closure():long add = lambda(): long { return captured + 11L; };
  if (add() != 42L) return 18;
  if (arr[1] != 10L || li[1] != 43L || !setv.has(7L) || mp.get(1L) != 2L) return 19;
  if (q[0] != (byte)0x44) return 20;
  if (memory::free(q) != 0L) return 21;
  byte* r = memory::alloc(64L);
  if (r != q) return 22;
  if (r[0] != (byte)0) return 23;

  long seen = 0L;
  try {
    throw fail.of(17L, "boom");
  } catch (fail e) {
    seen = e.code;
  }
  if (seen != 17L) return 24;
  if (memory::free((byte*)&arr) != -22L) return 25;

  byte* guard = memory::alloc(16L);
  if (guard == null) return 26;
  guard[16] = (byte)1;
  if (memory::free(guard) != -22L) return 27;

  byte* split = memory::alloc(256L);
  if (split == null) return 33;
  if (memory::free(split) != 0L) return 34;
  byte* small = memory::alloc(32L);
  if (small != split) return 35;
  byte* remainder = memory::alloc(128L);
  if (remainder == null || remainder == split) return 36;
  if ((long)remainder != (long)split + 80L) return 37;
  if (memory::free(remainder) != 0L || memory::free(small) != 0L) return 38;

  long count = 0L;
  byte* first = null;
  for (;;) {
    byte* big = memory::alloc(65536L);
    if (big == null) break;
    if (first == null) first = big;
    count++;
    if (count > 64L) return 28;
  }
  if (count < 1L || first == null) return 29;
  if (memory::free(first) != 0L) return 30;
  byte* again = memory::alloc(65536L);
  if (again != first) return 31;
  if (memory::free(again) != 0L) return 32;
  return 0;
}
`;

const checkpointSource = `#VERSION 2
import memory;
import obr.text.json;
deRfun main(): int {
  byte* kept = memory::alloc(16L);
  byte* outer = memory::alloc(1024L);
  if (kept == null || outer == null || memory::free(outer) != 0L) return 1;
  kept[0] = (byte)52;
  long room = memory::heapAvailable();
  if (room <= 0L || memory::heapRewind(0L) != -22L) return 2;
  long previous = 0L;
  for (int round = 0; round < 40; round++) {
    long mark = memory::heapMark();
    if (mark <= previous || memory::heapRewind(previous) != -22L || memory::free(kept) != -22L) return 3;
    byte* temp = memory::alloc(128L);
    if (temp == null || temp == outer || temp[0] != (byte)0) return 4;
    temp[0] = (byte)41;
    long nested = memory::heapMark();
    if (nested <= mark || memory::heapRewind(mark) != -22L || memory::free(temp) != -22L) return 5;
    array[long] data = new array[long](8192);
    if (data[8191] != 0L) return 6;
    data[8191] = 922L;
    if (obr::json::parse("[42]") != 1L || obr::json::number(obr::json::child(obr::json::root(), 0L)) != 42L) return 7;
    obr::json::reset();
    if (memory::heapRewind(nested) != 0L || memory::heapRewind(nested) != -22L) return 8;
    if (temp[0] != (byte)41 || memory::free(temp) != 0L || memory::heapRewind(mark) != 0L) return 9;
    if (memory::heapAvailable() != room || kept[0] != (byte)52) return 10;
    previous = mark;
  }
  if (memory::alloc(1024L) != outer || memory::free(kept) != 0L) return 11;
  return 0;
}
`;

const linkHeader = `deRfun helper(long n): long;
`;

const linkLibSource = `#VERSION 2
import memory;
import pm_link;

export deRfun helper(long n): long {
  byte* p = memory::alloc(n);
  if (p == null) return -1L;
  long* lp = (long*)p;
  lp[0] = 7L;
  long ok = lp[0] == 7L ? 0L : -3L;
  if (memory::free(p) != 0L) return -2L;
  return ok;
}
`;

const linkMainSource = `#VERSION 2
import memory;
import pm_link;

deRfun main(): int {
  if (helper(64L) != 0L) return 1;
  byte* p = memory::alloc(16L);
  if (p == null) return 2;
  byte* q = p + 1L;
  if ((long)(q - p) != 1L) return 3;
  if (memory::free(p) != 0L) return 4;
  return 0;
}
`;

const executableSource = `#VERSION 2
import memory;

deRfun main(): int {
  byte* p = memory::alloc(32L);
  if (p == null) return 1;
  long* lp = (long*)p;
  lp[0] = 5L;
  if ((long)(lp + 1L) - (long)lp != 8L) return 2;
  if (memory::free(p) != 0L) return 3;
  return 0;
}
`;

const sharedHeapSource = `#VERSION 2
import memory;
export deRfun libAlloc(): byte* {
  return memory::alloc(32L);
}
`;

const negatives = [
  {
    name: "pointer-float-offset",
    source: "#VERSION 2\ndeRfun main(): int { long v = 1L; long* p = &v; long* q = p + 1.5D; return q == p ? 0 : 1; }\n",
    diagnostic: /指针只能加减整数\/char/,
  },
  {
    name: "pointer-plus-pointer",
    source: "#VERSION 2\ndeRfun main(): int { long v = 1L; long* p = &v; long* q = p + p; return q == p ? 0 : 1; }\n",
    diagnostic: /指针不能相加/,
  },
  {
    name: "pointer-subtract-mismatch",
    source: "#VERSION 2\ndeRfun main(): int { long v = 1L; int i = 2; long* p = &v; int* q = &i; long d = p - q; return d == 0L ? 0 : 1; }\n",
    diagnostic: /指针相减要求两个指针指向相同的类型/,
  },
  {
    name: "pointer-class-ref",
    source: "#VERSION 2\nclass C { long n; deRfun C(): void { n = 0L; } }\ndeRfun main(): int { C c = new C(); C d = c + 1L; return d == c ? 0 : 1; }\n",
    diagnostic: /只有一层 T\*/,
  },
  {
    name: "pointer-interface-ref",
    source: "#VERSION 2\ninterface I { deRfun f(): long; }\nclass C implements I { deRfun f(): long { return 1L; } }\ndeRfun main(): int { I x = new C(); I y = x + 1L; return y == x ? 0 : 1; }\n",
    diagnostic: /接口引用不支持指针算术/,
  },
  {
    name: "pointer-fn-ref",
    source: "#VERSION 2\ndeRfun f(): long { return 1L; }\ndeRfun main(): int { var[fn():long] fp = &f; var[fn():long] g = fp + 1L; return g == fp ? 0 : 1; }\n",
    diagnostic: /函数指针不支持指针算术/,
  },
  {
    name: "pointer-string-pointee",
    source: "#VERSION 2\ndeRfun main(): int { string s = \"x\"; string* sp = &s; string* t = sp + 1L; return t == sp ? 0 : 1; }\n",
    diagnostic: /只有一层 T\*/,
  },
  {
    name: "pointer-class-subscript",
    source: "#VERSION 2\nclass C { long n; deRfun C(): void { n = 0L; } }\ndeRfun main(): int { C c = new C(); C d = c[0]; return d == c ? 0 : 1; }\n",
    diagnostic: /不支持下标/,
  },
  {
    name: "pointer-float-subscript",
    source: "#VERSION 2\ndeRfun main(): int { long v = 1L; long* p = &v; long x = p[1.5D]; return x == 0L ? 0 : 1; }\n",
    diagnostic: /指针下标的索引必须是整数\/char/,
  },
  {
    name: "pointer-compound-float",
    source: "#VERSION 2\ndeRfun main(): int { long v = 1L; long* p = &v; p += 1.5D; return 0; }\n",
    diagnostic: /指针只能加减整数\/char/,
  },
  {
    name: "pointer-compound-mul",
    source: "#VERSION 2\ndeRfun main(): int { long v = 1L; long* p = &v; p *= 2L; return 0; }\n",
    diagnostic: /指针只支持 \+= 和 -= 整数/,
  },
  {
    name: "memory-shared",
    source: sharedHeapSource,
    diagnostic: /memory::alloc\/free 不跨映像/,
    flags: ["-shared"],
  },
  {
    name: "checkpoint-shared",
    source: "#VERSION 2\nimport memory;\nexport deRfun bad(): long { return memory::heapMark(); }\n",
    diagnostic: /-shared/,
    flags: ["-shared"],
  },
];

try {
  /* Pointer arithmetic / subscript positive fixture + determinism. */
  const first = compile(pointerArithmeticSource, ["-debug"], "pointer-arith-a");
  const second = compile(pointerArithmeticSource, ["-debug"], "pointer-arith-b");
  assert.deepEqual(fs.readFileSync(first.output), fs.readFileSync(second.output), "pointer binary deterministic");
  assert.equal(executeZcp3(first.output), 0n, "pointer arithmetic/subscript fixture returns zero");

  /* Explicit memory alloc/free positive fixture + determinism. */
  const memFirst = compile(memoryAllocFreeSource, [], "memory-alloc-a");
  const memSecond = compile(memoryAllocFreeSource, [], "memory-alloc-b");
  assert.deepEqual(fs.readFileSync(memFirst.output), fs.readFileSync(memSecond.output), "memory binary deterministic");
  assert.equal(executeZcp3(memFirst.output), 0n, "memory alloc/free fixture returns zero");
  const checkpoint = compile(checkpointSource, [], "memory-checkpoint");
  assert.equal(executeZcp3(checkpoint.output), 0n, "nested heap scopes reject stale tokens and restore zeroed storage and free lists");

  /* Exercise pointer arithmetic on explicitly allocated heap memory. */
  const executable = compile(executableSource, [], "pointer-memory-executable");
  assert.equal(executeZcp3(executable.output), 0n, "heap allocation and pointer stepping work in the default executable");

  /* Driver image (kind=3) is supported in-image like an executable. */
  const driver = compile(executableSource, ["-driver"], "pointer-memory-driver");
  assert.equal(fs.readFileSync(driver.output).subarray(0, 4).toString("ascii"), "ZBIN");
  assert.equal(fs.readFileSync(driver.output).readUInt16LE(6), 3, "driver image kind=3");

  /* Object -> archive -> link path keeps pointer helpers and explicit heap data. */
  fs.writeFileSync(path.join(work, "pm_link.mr"), linkHeader, "utf8");
  compile(linkLibSource, ["-c"], "pm_link", 0, "pm_link.zlo");
  compile(linkMainSource, ["-c"], "pm_main", 0, "pm_main.zlo");
  const archiveResult = spawnSync(
    archiver,
    ["r", "pm_link.zla", "pm_link.zlo", "--sort", "name"],
    { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 },
  );
  assert.equal(archiveResult.status, 0, `obrar pointer/memory archive: ${archiveResult.stderr}`);
  const archivePath = path.join(work, "pm_link.zla");
  assert.equal(fs.readFileSync(archivePath).subarray(0, 4).toString("ascii"), "ZBIN");
  const linkResult = spawnSync(
    linker,
    ["pm_main.zlo", path.basename(archivePath), "--entry", "main", "--stack", "65536", "-o", "pointer-memory-linked.zbin"],
    { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 },
  );
  assert.equal(
    linkResult.status,
    0,
    `obrld pointer/memory archive failed: ${linkResult.stdout}\n${linkResult.stderr}`,
  );
  assert.equal(executeZcp3(path.join(work, "pointer-memory-linked.zbin")), 0n, "linked archive fixture returns zero");

  /* Null pointer dereference through pointer subscript follows the existing *p contract
     (raw pointer subscript adds no hidden null/bounds check or new failure object). */
  const starNull = compile(
    "#VERSION 2\ndeRfun main(): int { long* p = null; long v = *p; return v == 0L ? 0 : 1; }\n",
    [],
    "pointer-null-star",
  );
  const indexNull = compile(
    "#VERSION 2\ndeRfun main(): int { long* p = null; long v = p[0]; return v == 0L ? 0 : 1; }\n",
    [],
    "pointer-null-index",
  );
  const starNullRun = runZcp3(starNull.output);
  const indexNullRun = runZcp3(indexNull.output);
  assert.equal(indexNullRun.result.kind, starNullRun.result.kind, "p[0] matches *p null-deref outcome");
  assert.equal(indexNullRun.core.getRegister(0), starNullRun.core.getRegister(0), "p[0] matches *p null-deref value");

  for (const item of negatives) {
    const compiled = compile(item.source, item.flags ?? [], item.name, 1);
    assert.match(
      `${compiled.result.stdout}\n${compiled.result.stderr}`,
      item.diagnostic,
      `${item.name}: diagnostic`,
    );
  }

  console.log(
    `obr-pointer-memory: 7 positive checks (incl. nested checkpoints/determinism/object-archive-link/pie/driver) and ` +
      `${negatives.length} negative compiles ok`,
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
