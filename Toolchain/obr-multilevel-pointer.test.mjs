/**
 * Obr multi-level pointers (`T**`, `T***`, arbitrary depth).
 *
 * Covers:
 * - declarations int** / long***, dereference read/write/compound/++/--,
 *   &p / &field / &*p / &subscript, out/ref arguments, null/comparisons/casts;
 * - const T** / const T* / volatile T** layering, middle pointer slot writes,
 *   T* -> const T* implicit, T** -> const T** implicit rejection, explicit casts;
 * - struct/@Packed/union/class fields, collections, span/array elements, aliases,
 *   namespaces, generics (T*, T** text and sizeof), fn/closure/interface;
 * - pointer arithmetic/subscript steps at the outer pointer (pp[i], pp[i][j],
 *   pp+1, p-q) on ZCP3; legacy rejects pointer arithmetic/index with file:line;
 * - object/archive/link, shared boundary, driver, debug sidecar + determinism;
 * - located negatives: illegal targets (void/string/class/interface/collection/
 *   span/fixed array) and const/volatile/depth mismatches.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const compiler = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const linker = path.join(path.dirname(compiler), `obrld${suffix}`);
const archiver = path.join(path.dirname(compiler), `obrar${suffix}`);
const libInclude = process.env.OBRC
  ? path.join(path.dirname(compiler), "lib")
  : path.join(repo, "Compiler/ObrCompiler/lib");
const memoryInclude = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const boardInclude = path.join(repo, "ZerOS-PRO/Hardware/Motherboard");
for (const [label, tool] of [["obrc", compiler], ["obrld", linker], ["obrar", archiver]]) {
  assert.ok(fs.existsSync(tool), `${label} is missing at ${tool}; build ObrCompiler first`);
}

fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "obr-multilevel-pointer-"));

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      import { ZerOS as Zbin } from "./Native/ZbinRuntime";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const freshNativeState = State.Hardware.Cpu.freshNativeState;
      export const ZbinRuntime = Zbin.Hardware.Cpu.ZbinRuntime;
    `,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "obr-multilevel-pointer-runtime.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const { runNative, freshNativeState, ZbinRuntime } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

function write(relative, text) {
  const file = path.join(work, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
  return file;
}

function compile(inputs, extra, name, expectedStatus = 0, outputName = `${name}.out`) {
  const output = path.join(work, outputName);
  const args = [...inputs, ...extra, "-I", work, "-I", libInclude, "-I", memoryInclude, "-I", boardInclude, "-o", output];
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
  if (expectedStatus !== 0) assert.equal(fs.existsSync(output), false, `${name}: failed compile writes no output`);
  return { output, result };
}

function runZcp3(file, label) {
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.subarray(0, 4).toString("ascii"), "ZBIN", `${label}: ZBIN magic`);
  const runtime = new ZbinRuntime();
  const installed = runtime.loadExecutable(bytes, { sourceFile: path.basename(file) });
  let result;
  for (let slice = 0; slice < 128; slice += 1) {
    result = installed.core.runSlice(2_000_000);
    if (result.kind !== "yield") break;
  }
  assert.equal(result.kind, "halt", `${label}: did not halt: ${JSON.stringify(result.fault)}`);
  return installed.core.getRegister(0);
}

function runLegacy(file, label) {
  const image = fs.readFileSync(file);
  assert.equal(image.subarray(0, 4).toString("ascii"), "ZNB1", `${label}: ZNB1 magic`);
  const memory = new Uint8Array(32 * 1024 * 1024);
  memory.set(image);
  const result = runNative(
    freshNativeState(96n),
    {
      limitBit: BigInt(memory.length) * 8n,
      load: (bit) => memory[Number(bit / 8n)],
      store: (bit, value) => {
        memory[Number(bit / 8n)] = value & 0xff;
      },
    },
    20_000_000,
  );
  assert.equal(result.kind, "halt", `${label}: legacy did not halt`);
  return result.state.reg[0];
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileNegative(name, source, pattern, flags = ["-zbin"]) {
  const sourcePath = write(`${name}.obr`, source);
  const compiled = compile([sourcePath], flags, name, 1, `${name}.bad`);
  const text = `${compiled.result.stdout}\n${compiled.result.stderr}`;
  assert.match(text, pattern, `${name}: expected diagnostic ${pattern}\n${text}`);
  assert.match(
    text,
    new RegExp(`${escapeRegex(name)}\\.obr(?::\\s*line\\s*|:)\\d+:`),
    `${name}: diagnostic must carry file:line\n${text}`,
  );
  return text;
}

const bothSource = `#VERSION 2
using IP = int*;
using IPP = int**;
using Soft = const int*;
using SoftPP = const int**;
using LP3 = long***;
struct Node { long v; int** pp; int* p; }
@Packed struct Wire { byte tag; int** pp; long tail; }
union Bits { long whole; int** pp; }
class Cell {
  int** pp;
  deRfun Cell(int** x): void { pp = x; }
  deRfun read(): int { return **pp; }
}
interface Reader { deRfun read(int** p): int; }
class Impl implements Reader { deRfun read(int** p): int { return **p; } }
class Box[T] { T v; deRfun Box(T x): void { v = x; } deRfun get(): T { return v; } }
class Wrap[T] { T* p; deRfun Wrap(T* x): void { p = x; } deRfun get(): T { return *p; } }
namespace ns {
  using NP = long***;
  deRfun peek3(NP p): long { return ***p; }
}
using ns::peek3;
deRfun id[T](T x): T { return x; }
deRfun deref1[T](T* p): T { return *p; }
deRfun deref2[T](T** p): T { return **p; }
deRfun layout[T](): long { return sizeof(T*) + sizeof(T**); }
deRfun mkpp(int** p): int** { return p; }
deRfun peekInt(int** p): int { return **p; }
deRfun peek3(long*** p): long { return ***p; }
deRfun takeFn(fn(int**): int f, int** p): int { return f(p); }
deRfun setPP(out int** dst, int** src): void { dst = src; }
deRfun swapPP(ref int** a, ref int** b): void { int** t = a; a = b; b = t; }
deRfun bumpI(ref int v): void { v += 5; }
deRfun readSoft(SoftPP p): int { return **p; }
deRfun overloaded(long* p): long { return *p + 100L; }
deRfun overloaded(long** p): long { return **p; }
deRfun main(): int {
  int x = 1;
  int y = 2;
  int* p = &x;
  int* q = &y;
  int** pp = &p;
  int*** ppp = &pp;
  if (**pp != 1) return 1;
  **pp = 10;
  if (x != 10) return 2;
  *pp = q;
  if (**pp != 2) return 3;
  *pp = &x;
  (**pp) += 3;
  if (x != 13) return 4;
  (**pp)++;
  if (x != 14) return 5;
  ++**pp;
  if (x != 15) return 6;
  bumpI(**pp);
  if (x != 20) return 7;
  if (***ppp != 20) return 8;
  ***ppp = 21;
  if (x != 21) return 9;
  if (mkpp(pp) != pp) return 10;
  if (id[int**](pp) != pp) return 11;
  if (deref1[int*](pp) != p) return 12;
  if (deref2[int](pp) != 21) return 13;
  if (layout[long*]() != 128L || sizeof(long**) != 64L || alignof(long***) != 64L) return 14;
  if (takeFn(&peekInt, pp) != 21) return 15;
  long lx = 123L;
  long* lp = &lx;
  long** lpp = &lp;
  long*** l3 = &lpp;
  if (peek3(l3) != 123L) return 16;
  if (overloaded(lp) != 223L || overloaded(lpp) != 123L) return 17;
  int** qpp = (int**)0;
  if (qpp != null) return 18;
  setPP(qpp, pp);
  if (qpp != pp) return 19;
  int** a = pp;
  int** b = &q;
  swapPP(a, b);
  if (a != &q || b != pp || **b != 21) return 20;
  Reader reader = new Impl();
  if (reader.read(pp) != 21) return 21;
  Cell cell = new Cell(pp);
  if (cell.read() != 21) return 22;
  Box[long**] box = new Box[long**](lpp);
  if (box.get() != lpp || **box.get() != 123L) return 23;
  Wrap[long*] wrap = new Wrap[long*](lpp);
  if (wrap.get() != lp || *wrap.get() != 123L) return 24;
  Soft s = &x;
  SoftPP spp = &s;
  if (**spp != 21 || readSoft(spp) != 21) return 25;
  *spp = &y;
  if (**spp != 2) return 26;
  const int** cppExplicit = (const int**)&q;
  if (**cppExplicit != 2) return 27;
  int* castBack = (int*)*cppExplicit;
  if (*castBack != 2) return 28;
  volatile int* vp = (volatile int*)&x;
  volatile int** vpp = &vp;
  **vpp = 7;
  if (x != 7 || **vpp != 7) return 29;
  const volatile int* cvp = vp;
  const volatile int** cvpp = &cvp;
  if (**cvpp != 7) return 30;
  Node n;
  n.v = 9L;
  n.pp = pp;
  n.p = p;
  if (**n.pp != 7 || *n.p != 7) return 31;
  int** npp = &n.p;
  if (**npp != 7) return 32;
  if (*(&pp) != pp) return 33;
  if (&(*pp) != &p) return 34;
  int** localpp = &p;
  int** samepp = &p;
  if (*(&localpp) != localpp || samepp != localpp) return 35;
  Wire w;
  w.tag = (byte)1;
  w.pp = pp;
  w.tail = 12L;
  if (**w.pp != 7 || w.tail != 12L) return 36;
  Bits u;
  u.whole = 0L;
  u.pp = pp;
  if (**u.pp != 7) return 37;
  array[int**] arr = new array[int**](2);
  arr[0] = pp;
  arr[1] = &q;
  if (arr[0] != pp || **arr[1] != 2) return 38;
  list[int**] lst = new list[int**]();
  lst.push(pp);
  lst.push(&q);
  if (lst[0] != pp || **lst[1] != 2) return 39;
  map[int**, long] mp = new map[int**, long]();
  mp.put(pp, 44L);
  if (mp.get(pp) != 44L) return 40;
  if (sizeof(Wire) != 136L || offsetof(Node, pp) != 64L) return 41;
  return 0;
}
`;

const zcp3Source = `#VERSION 2
struct S { long a; long b; }
deRfun peekInt(int** p): int { return **p; }
deRfun main(): int {
  array[int, 4] arr;
  arr[0] = 10; arr[1] = 20; arr[2] = 30; arr[3] = 40;
  int* base = &arr[0];
  int* p1 = &arr[1];
  int* p2 = &arr[2];
  int** pp = &base;
  if (pp[0] != base) return 1;
  if (pp[0][1] != 20) return 2;
  pp[0] = p1;
  if ((*pp)[1] != 30) return 3;
  *pp = &arr[0];
  if ((long)(pp + 1) - (long)pp != 8L) return 4;
  if ((long)(pp + 2) - (long)pp != 16L) return 5;
  if ((pp + 1) - pp != 1L) return 6;
  if ((long)(base + 1) - (long)base != 4L) return 7;
  if (p2 - base != 2L) return 8;
  if ((base + 1)[1] != 30) return 9;
  if ((long)(&pp[0]) - (long)&base != 0L) return 10;
  int* q = pp[0] + 1L;
  if (*q != 20) return 11;
  int** orig = pp;
  pp++;
  if (pp - orig != 1L) return 12;
  pp--;
  if (pp != orig) return 13;
  pp += 0L;
  pp -= 0L;
  array[int*, 2] pa;
  pa[0] = &arr[0];
  pa[1] = &arr[1];
  int** e0 = &pa[0];
  if ((*e0)[0] != 10 || (*e0)[1] != 20) return 14;
  if (*(&pa[1]) != &arr[1]) return 15;
  array[int**, 2] fa;
  fa[0] = pp;
  fa[1] = &p1;
  if (fa[1][0][1] != 30) return 16;
  span[int**] fsp = span[int**](&fa[0], 2L);
  if (fsp[1] != &p1 || *fsp[1] != p1) return 17;
  fsp[0] = &p1;
  if (fa[0][0][1] != 30) return 18;
  span[int**] sp2 = span[int**](&fa[1], 1L);
  if (sp2[0] != &p1 || **sp2[0] != 20) return 19;
  list[int**] lst = new list[int**]();
  lst.push(pp);
  lst.push(&p1);
  if (*lst[1] != p1) return 20;
  map[int**, long] mp = new map[int**, long]();
  mp.put(pp, 9L);
  if (mp.get(pp) != 9L) return 21;
  S s;
  s.a = 1L; s.b = 2L;
  S* sp1 = &s;
  S** spp = &sp1;
  (**spp).a = 5L;
  if ((**spp).a != 5L || (**spp).b != 2L) return 22;
  closure(int**): int peel = lambda(int** x): int { return **x; };
  if (peel(pp) != 10) return 23;
  int** captured = pp;
  closure(): int cap = lambda(): int { return **captured; };
  if (cap() != 10) return 24;
  int** argp = &base;
  if (takePtr(&peekInt, argp) != 10) return 25;
  return 0;
}
deRfun takePtr(fn(int**): int f, int** p): int { return f(p); }
`;

const linkHeader = `using LP3 = long***;
deRfun peek3Link(LP3 p): long;
deRfun store3(long*** p, long v): long;
`;
const linkLibSource = `#VERSION 2
import ml_link;
export deRfun peek3Link(LP3 p): long { return ***p; }
export deRfun store3(long*** p, long v): long { ***p = v; return v; }
`;
const linkMainSource = `#VERSION 2
import ml_link;
deRfun main(): int {
  long x = 5L;
  long* p = &x;
  long** pp = &p;
  long*** ppp = &pp;
  if (peek3Link(ppp) != 5L) return 1;
  if (store3(ppp, 27L) != 27L || x != 27L) return 2;
  return 0;
}
`;
const pieSource = `#VERSION 2
deRfun main(): int {
  array[int, 2] a;
  a[0] = 1;
  a[1] = 2;
  int* p = &a[0];
  int** pp = &p;
  if (pp[0][1] != 2) return 1;
  if ((long)(pp + 1) - (long)pp != 8L) return 2;
  return 0;
}
`;
const driverSource = `#VERSION 2
deRfun main(): int {
  int x = 1;
  int* p = &x;
  int** pp = &p;
  **pp = 2;
  return x == 2 ? 0 : 1;
}
`;
const sharedSource = `#VERSION 2
export deRfun peek2Shared(long** p): long { return **p; }
`;

const negatives = [
  {
    name: "neg_const_write",
    source: "#VERSION 2\ndeRfun main(): int { int x=1; const int* cp=&x; const int** cpp=&cp; **cpp = 2; return 0; }\n",
    pattern: /只读指针指向的值不能修改/,
  },
  {
    name: "neg_const_compound",
    source: "#VERSION 2\ndeRfun main(): int { int x=1; const int* cp=&x; const int** cpp=&cp; **cpp += 2; return 0; }\n",
    pattern: /只读指针指向的值不能修改/,
  },
  {
    name: "neg_const_update",
    source: "#VERSION 2\ndeRfun main(): int { int x=1; const int* cp=&x; const int** cpp=&cp; (**cpp)++; return 0; }\n",
    pattern: /只读指针指向的值不能修改/,
  },
  {
    name: "neg_const_out_ref",
    source: "#VERSION 2\ndeRfun bump(ref int v): void { v += 1; }\ndeRfun main(): int { int x=1; const int* cp=&x; const int** cpp=&cp; bump(**cpp); return 0; }\n",
    pattern: /只读指针指向的值不能作为 out\/ref 实参/,
  },
  {
    name: "neg_const_widen_init",
    source: "#VERSION 2\ndeRfun main(): int { int x=1; int* p=&x; int** pp=&p; const int** cpp = pp; return 0; }\n",
    pattern: /可写多层指针不能隐式转成只读多层指针/,
  },
  {
    name: "neg_const_widen_assign",
    source: "#VERSION 2\ndeRfun main(): int { int x=1; int* p=&x; int** pp=&p; const int* tmp=&x; const int** cpp=&tmp; cpp = pp; return 0; }\n",
    pattern: /可写多层指针不能隐式转成只读多层指针/,
  },
  {
    name: "neg_const_widen_arg",
    source: "#VERSION 2\ndeRfun take(const int** p): int { return 0; }\ndeRfun main(): int { int x=1; int* p=&x; int** pp=&p; return take(pp); }\n",
    pattern: /可写多层指针不能隐式转成只读多层指针/,
  },
  {
    name: "neg_const_drop_init",
    source: "#VERSION 2\ndeRfun main(): int { int x=1; const int* cp=&x; const int** cpp=&cp; int** pp = cpp; return 0; }\n",
    pattern: /只读指针不能隐式转成可写指针/,
  },
  {
    name: "neg_const_drop_assign",
    source: "#VERSION 2\ndeRfun main(): int { int x=1; const int* cp=&x; const int** cpp=&cp; int** pp = (int**)0; pp = cpp; return 0; }\n",
    pattern: /只读指针不能隐式转成可写指针/,
  },
  {
    name: "neg_volatile_init",
    source: "#VERSION 2\ndeRfun main(): int { int x=1; volatile int* vp=(volatile int*)&x; volatile int** vpp=&vp; int** pp = vpp; return 0; }\n",
    pattern: /volatile 指针和普通指针不能隐式互转/,
  },
  {
    name: "neg_volatile_drop",
    source: "#VERSION 2\ndeRfun main(): int { int x=1; int* p=&x; int** pp=&p; volatile int** vpp = pp; return 0; }\n",
    pattern: /volatile 指针和普通指针不能隐式互转/,
  },
  {
    name: "neg_volatile_long_double",
    source: "#VERSION 2\ndeRfun main(): int { volatile long double** pp = null; return 0; }\n",
    pattern: /volatile long double\* 不支持/,
  },
  {
    name: "neg_target_void",
    source: "#VERSION 2\ndeRfun main(): int { void** pp = null; return 0; }\n",
    pattern: /不能指向 void/,
  },
  {
    name: "neg_target_string",
    source: "#VERSION 2\ndeRfun main(): int { string** pp = null; return 0; }\n",
    pattern: /多级指针不能指向 string/,
  },
  {
    name: "neg_target_class",
    source: "#VERSION 2\nclass C { long n; }\ndeRfun main(): int { C** pp = null; return 0; }\n",
    pattern: /类名本身就是指针 C/,
  },
  {
    name: "neg_target_class_star",
    source: "#VERSION 2\nclass C { long n; }\ndeRfun main(): int { C* p = null; return 0; }\n",
    pattern: /类名本身就是指针 C/,
  },
  {
    name: "neg_target_interface",
    source: "#VERSION 2\ninterface I { deRfun f(): long; }\ndeRfun main(): int { I** pp = null; return 0; }\n",
    pattern: /接口本身就是引用，不能再写 \*/,
  },
  {
    name: "neg_target_collection",
    source: "#VERSION 2\ndeRfun main(): int { list[long]** pp = null; return 0; }\n",
    pattern: /集合已经是引用/,
  },
  {
    name: "neg_target_span",
    source: "#VERSION 2\ndeRfun main(): int { span[long]** pp = null; return 0; }\n",
    pattern: /span 已经是引用/,
  },
  {
    name: "neg_target_fixed",
    source: "#VERSION 2\ndeRfun main(): int { array[int, 2]** pp = null; return 0; }\n",
    pattern: /定长数组是内联值类型，不能写 \*/,
  },
  {
    name: "neg_target_fn_alias",
    source: "#VERSION 2\nusing F = fn(): long;\nusing PF = F*;\ndeRfun main(): int { return 0; }\n",
    pattern: /集合\/函数已经是引用，不能再写 \*/,
  },
  {
    name: "neg_target_closure_alias",
    source: "#VERSION 2\nusing C = closure(): long;\nusing PC = C*;\ndeRfun main(): int { return 0; }\n",
    pattern: /集合\/函数已经是引用，不能再写 \*/,
  },
  {
    name: "neg_depth_init",
    source: "#VERSION 2\ndeRfun main(): int { int x=1; int* p=&x; int** pp = p; return 0; }\n",
    pattern: /不能把 int\* 赋给 int\*\*/,
  },
  {
    name: "neg_depth_assign",
    source: "#VERSION 2\ndeRfun main(): int { int x=1; int* p=&x; int** pp = (int**)0; pp = p; return 0; }\n",
    pattern: /赋值类型不一致/,
  },
  {
    name: "neg_depth_return",
    source: "#VERSION 2\ndeRfun f(): int** { int x=1; int* p=&x; return p; }\ndeRfun main(): int { return 0; }\n",
    pattern: /返回类型/,
  },
  {
    name: "neg_multilevel_member",
    source: "#VERSION 2\nstruct S { long v; }\ndeRfun main(): int { S s; S* p=&s; S** pp=&p; return (int)pp.v; }\n",
    pattern: /多层指针不能直接访问成员/,
  },
  {
    name: "neg_legacy_arith",
    source: "#VERSION 2\ndeRfun main(): int { int x=1; int* p=&x; int** pp=&p; return (int)(pp + 1 == pp); }\n",
    pattern: /指针算术\/下标只在 ZCP3\/ZBIN 后端支持/,
    flags: ["--legacy"],
  },
  {
    name: "neg_legacy_index",
    source: "#VERSION 2\ndeRfun main(): int { int x=1; int* p=&x; int** pp=&p; return (int)(pp[0] == p); }\n",
    pattern: /指针算术\/下标只在 ZCP3\/ZBIN 后端支持/,
    flags: ["--legacy"],
  },
  {
    name: "neg_legacy_inc",
    source: "#VERSION 2\ndeRfun main(): int { int x=1; int* p=&x; int** pp=&p; int** q = pp; q++; return 0; }\n",
    pattern: /指针算术\/下标只在 ZCP3\/ZBIN 后端支持/,
    flags: ["--legacy"],
  },
  {
    name: "neg_alias_string2",
    source: "#VERSION 2\nusing P = string**;\ndeRfun main(): int { return 0; }\n",
    pattern: /多级指针不能指向 string/,
  },
];

try {
  /* Both backends: full multi-level pointer language fixture + determinism/debug. */
  write("both.obr", bothSource);
  const za = compile(["both.obr"], ["-zbin", "-debug"], "both-z-a", 0, "both-z-a.zbin");
  const zb = compile(["both.obr"], ["-zbin", "-debug"], "both-z-b", 0, "both-z-b.zbin");
  assert.deepEqual(fs.readFileSync(za.output), fs.readFileSync(zb.output), "multilevel ZBIN deterministic");
  assert.ok(fs.readFileSync(`${za.output}.debug`, "utf8").startsWith("obr-zbin-debug 1\n"), "ZCP3 debug header");
  assert.ok(fs.readFileSync(`${za.output}.debug`, "utf8").includes("main"), "ZCP3 debug records main");
  assert.equal(runZcp3(za.output, "both ZCP3"), 0n, "both-backend fixture returns 0 on ZCP3");

  const la = compile(["both.obr"], ["--legacy", "-debug"], "both-l-a", 0, "both-l-a.bin");
  const lb = compile(["both.obr"], ["--legacy", "-debug"], "both-l-b", 0, "both-l-b.bin");
  assert.deepEqual(fs.readFileSync(la.output), fs.readFileSync(lb.output), "multilevel ZNB1 deterministic");
  assert.ok(fs.readFileSync(`${la.output}.debug`, "utf8").startsWith("obr-debug 2\n"), "legacy debug header");
  assert.equal(runLegacy(la.output, "both legacy"), 0n, "both-backend fixture returns 0 on legacy");

  /* ZCP3 pointer arithmetic/subscript at the outer pointer + span/closure/fn. */
  write("arith.obr", zcp3Source);
  const za2 = compile(["arith.obr"], ["-zbin", "-debug"], "arith", 0, "arith.zbin");
  assert.equal(runZcp3(za2.output, "arith ZCP3"), 0n, "pointer arithmetic/span/closure fixture returns 0");
  write("pie.obr", pieSource);
  const pie = compile(["pie.obr"], ["-zbin", "-pie"], "arith-pie", 0, "arith-pie.zbin");
  assert.equal(runZcp3(pie.output, "arith -pie"), 0n, "pointer arithmetic works with -pie");
  write("driver.obr", driverSource);
  const driver = compile(["driver.obr"], ["-zbin", "-driver"], "both-driver", 0, "both-driver.zbin");
  assert.equal(fs.readFileSync(driver.output).subarray(0, 4).toString("ascii"), "ZBIN", "driver magic");
  assert.equal(fs.readFileSync(driver.output).readUInt16LE(6), 3, "driver kind=3");

  /* Object -> archive -> link with .mr multi-level alias/canonical signatures. */
  write("ml_link.mr", linkHeader);
  write("ml_lib.obr", linkLibSource);
  write("ml_main.obr", linkMainSource);
  compile(["ml_lib.obr"], ["-zbin", "-c"], "ml_lib", 0, "ml_lib.zlo");
  compile(["ml_main.obr"], ["-zbin", "-c"], "ml_main", 0, "ml_main.zlo");
  let tool = spawnSync(archiver, ["r", "ml_link.zla", "ml_lib.zlo", "--zbin", "--sort", "name"],
    { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 });
  assert.equal(tool.status, 0, `obrar multilevel zbin: ${tool.stderr}`);
  tool = spawnSync(linker, ["ml_main.zlo", "ml_link.zla", "-zbin", "--entry", "main", "--stack", "65536", "-o", "ml-linked.zbin"],
    { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 });
  assert.equal(tool.status, 0, `obrld multilevel zbin: ${tool.stdout}\n${tool.stderr}`);
  assert.equal(runZcp3(path.join(work, "ml-linked.zbin"), "linked multilevel zbin"), 0n);

  compile(["ml_lib.obr"], ["--legacy", "-c"], "ml_lib_l", 0, "ml_lib_l.zlo");
  compile(["ml_main.obr"], ["--legacy", "-c"], "ml_main_l", 0, "ml_main_l.zlo");
  tool = spawnSync(archiver, ["r", "ml_link_l.zla", "ml_lib_l.zlo", "--legacy"],
    { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 });
  assert.equal(tool.status, 0, `obrar multilevel legacy: ${tool.stderr}`);
  tool = spawnSync(linker, ["ml_main_l.zlo", "ml_link_l.zla", "--legacy", "-o", "ml-linked-legacy.bin"],
    { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 });
  assert.equal(tool.status, 0, `obrld multilevel legacy: ${tool.stdout}\n${tool.stderr}`);
  assert.equal(runLegacy(path.join(work, "ml-linked-legacy.bin"), "linked multilevel legacy"), 0n);

  write("ml_shared.obr", sharedSource);
  const shared = compile(["ml_shared.obr"], ["-zbin", "-shared"], "ml-shared", 0, "ml-shared.zdll");
  const sharedBytes = fs.readFileSync(shared.output);
  assert.equal(sharedBytes.subarray(0, 4).toString("ascii"), "ZBIN", "shared multilevel is ZBIN");
  assert.equal(sharedBytes.readUInt16LE(6), 2, "shared multilevel kind=2");

  for (const item of negatives) {
    compileNegative(item.name, item.source, item.pattern, item.flags ?? ["-zbin"]);
  }

  console.log(
    `obr-multilevel-pointer: int**/long*** deref/out-ref/const/volatile/fields/collections/span, ` +
      `generics/fn/closure/interface/alias/namespace, object/archive/link/shared/driver/debug/determinism, ` +
      `${negatives.length} diagnostics ok`,
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
