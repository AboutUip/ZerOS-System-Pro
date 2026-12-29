/**
 * Obr type aliases (`using Alias = Type;`) and read-only pointers (`const T*`).
 *
 * Covers:
 * - alias chains, namespace/using interaction, header export+import, versioned
 *   import, .mr signature matching against canonical target types, generic
 *   alias bases and generic const-pointer arguments, aliases in variables,
 *   fields, collections, casts, new, sizeof/alignof/offsetof, fn/closure, const;
 * - recursive/duplicate/unknown/namespace/using/private diagnostics with file:line;
 * - const T* read/write rules, T* -> const T* implicit, reverse implicit reject,
 *   explicit cast escape, const pointer arithmetic preserving const, const
 *   volatile both orders, fields/arrays/lists/maps/generics/fn/closure/out-ref;
 * - both ZCP3/ZBIN and legacy positive execution; ZCP3 closure/pointer-arithmetic
 *   paths; object/archive/link + shared library boundaries; determinism/debug.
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
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "obr-type-alias-constptr-"));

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
    sourcefile: "obr-type-alias-constptr-runtime.ts",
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

function runTool(tool, args, expectedStatus, label) {
  const result = spawnSync(tool, args, {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
  assert.equal(
    result.status,
    expectedStatus,
    `${label}: status ${result.status}\n${result.stdout}\n${result.stderr}`,
  );
  return result;
}

function compile(inputs, extra, name, expectedStatus = 0, outputName = `${name}.out`, extraIncludes = []) {
  const args = [...inputs, ...extra];
  for (const include of [work, libInclude, memoryInclude, boardInclude, ...extraIncludes]) args.push("-I", include);
  const output = path.join(work, outputName);
  args.push("-o", output);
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

function executeZcp3(file) {
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.subarray(0, 4).toString("ascii"), "ZBIN", `${path.basename(file)} is ZBIN`);
  const runtime = new ZbinRuntime();
  const installed = runtime.loadExecutable(bytes, { sourceFile: path.basename(file) });
  let result;
  for (let slice = 0; slice < 128; slice += 1) {
    result = installed.core.runSlice(2_000_000);
    if (result.kind !== "yield") break;
  }
  assert.ok(result, `${path.basename(file)} produced a run result`);
  assert.equal(result.kind, "halt", `${path.basename(file)} did not halt: ${JSON.stringify(result.fault)}`);
  return installed.core.getRegister(0);
}

function executeLegacy(file) {
  const image = fs.readFileSync(file);
  assert.equal(image.subarray(0, 4).toString("ascii"), "ZNB1", `${path.basename(file)} is ZNB1`);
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
  assert.equal(result.kind, "halt", `${path.basename(file)} legacy did not halt`);
  return result.state.reg[0];
}

function compileBothAndRun(name, source) {
  write(`${name}.obr`, source);
  const z = compile([`${name}.obr`], ["-zbin"], `${name}-z`, 0, `${name}.zbin`);
  assert.equal(executeZcp3(z.output), 0n, `${name}: ZCP3 r0 must be 0`);
  const l = compile([`${name}.obr`], ["--legacy"], `${name}-l`, 0, `${name}.bin`);
  assert.equal(executeLegacy(l.output), 0n, `${name}: legacy r0 must be 0`);
  return { z, l };
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileNegative(name, source, pattern, flags = ["-zbin"], extraIncludes = [], extraInputs = []) {
  write(`${name}.obr`, source);
  const compiled = compile([`${name}.obr`, ...extraInputs], flags, name, 1, `${name}.bad`, extraIncludes);
  const text = `${compiled.result.stdout}\n${compiled.result.stderr}`;
  assert.match(text, pattern, `${name}: expected diagnostic ${pattern}`);
  assert.match(
    text,
    new RegExp(`${escapeRegex(name)}\\.obr:(?: line )?\\d+:`),
    `${name}: diagnostic must carry file:line`,
  );
  return text;
}

const commonSource = `#VERSION 2
using Handle = long;
using Handle2 = Handle;
using U32 = uint;
using U64 = ulong;
using Word = ushort;
using LaterAlias = Later;
struct Later { Word x; U32 y; }
using PairAlias = PairT;
struct PairT { U32 a; U64 b; }
using PtrAlias = const long*;
using WordPtr = const Word*;
using FloatPtr = volatile long*;
using CV = const volatile long*;
using Arr = array[uint];
using ListPtr = list[const long*];
using MapPtr = map[const long*, long];
using SpanU64 = span[ulong];
using ReadFn = fn(const long*): long;
using BoxGen = Box;
namespace ns {
  using Local = U32;
  using Deep = Local;
  struct Node { Deep v; U64 big; const long* cp; }
  enum Kind : ushort { One = 1, Two = 2 }
  class CBox { U32 n; deRfun CBox(U32 x): void { n = x; } deRfun get(): U32 { return n; } }
  deRfun next(Deep x): Deep { return x + 1U; }
}
using ns::Deep;
using ns::Node;
using namespace ns;
using ClassAlias = ns::CBox;
struct Holder { const long* p; }
class Box[T] { T v; deRfun Box(T x): void { v = x; } deRfun get(): T { return v; } }
interface Reader { deRfun read(const long* p): long; }
class CPReader implements Reader { deRfun read(const long* p): long { return *p; } }
const U32 CK = 4000000000U;
const U64 CL = 18446744073709551615UL;
const PairAlias CPAIR = PairT { a = 5U, b = 7UL };
deRfun readOnly(const long* p): long { return *p; }
deRfun takeConst(const long* p): long { return *p; }
deRfun retConst(long* p): const long* { return p; }
deRfun overloaded(long* p): long { return *p + 100L; }
deRfun overloaded(const long* p): long { return *p; }
deRfun main(): int {
  Handle h = 7L;
  Handle2 h2 = 9L;
  Later lv;
  lv.x = 65535; lv.y = 4000000000U;
  if ((long)lv.x + (long)lv.y != 4000065535L) return 1;
  PairAlias pa;
  pa.a = 12U; pa.b = 18446744073709551615UL;
  if (pa.a != 12U || pa.b + 1UL != 0UL) return 2;
  if (CPAIR.a != 5U || CPAIR.b != 7UL) return 3;
  if (CK != 4000000000U || CL + 1UL != 0UL) return 4;
  Deep d = ns::next(4U);
  if (d != 5U) return 5;
  Node n;
  n.v = d; n.big = CL;
  if (n.v != 5U || n.big != CL) return 6;
  Kind kd = Kind::Two;
  if ((uint)kd != 2U) return 7;
  ClassAlias cb = new ClassAlias(77U);
  if (cb.get() != 77U) return 8;
  BoxGen[U32] gb = new BoxGen[U32](4000000000U);
  if (gb.get() != 4000000000U) return 9;
  if (sizeof(U32) != 64L || alignof(U32) != 32L || alignof(Word) != 16L) return 10;
  if (offsetof(Node, v) != 0L || offsetof(Node, big) != 64L || offsetof(Node, cp) != 128L) return 11;
  long v = 41L;
  long* vp = &v;
  const long* cp = vp;
  if (*cp != 41L || readOnly(vp) != 41L || takeConst(cp) != 41L) return 12;
  if (overloaded(vp) != 141L || overloaded(cp) != 41L) return 13;
  if (*retConst(vp) != 41L) return 14;
  cp = retConst(vp);
  if (*cp != 41L) return 15;
  PtrAlias ptra = vp;
  if (*ptra != 41L) return 16;
  long negOne = -1L;
  if ((U32)negOne != 4294967295U) return 17;
  const long* nullp = null;
  if (nullp != null) return 18;
  const long* nullp2;
  nullp2 = null;
  if (nullp2 != null) return 19;
  long v2 = 17L;
  long* vp2 = &v2;
  Holder hd;
  hd.p = vp;
  if (*hd.p != 41L) return 20;
  hd.p = vp2;
  if (*hd.p != 17L) return 21;
  Node np;
  np.cp = vp;
  Node* nptr = &np;
  const Node* cnp = nptr;
  if (*cnp.cp != 41L) return 22;
  Arr ar = new array[uint](2);
  ar[0] = 3U; ar[1] = 4294967295U;
  if (ar[0] + ar[1] != 2U) return 23;
  ListPtr lp = new list[const long*]();
  lp.push(vp);
  lp.push(vp2);
  const long* popped = lp.pop();
  if (*popped != 17L) return 24;
  MapPtr mp = new map[const long*, long]();
  mp.put(cp, 9L);
  if (mp.get(vp) != 9L) return 25;
  Box[PtrAlias] hb = new Box[PtrAlias](cp);
  const long* hgot = hb.get();
  if (*hgot != 41L) return 26;
  ReadFn rf = &readOnly;
  if (rf(cp) != 41L) return 27;
  Reader r = new CPReader();
  if (r.read(cp) != 41L) return 29;
  long cvv = 8L;
  volatile long* volp = (volatile long*)&cvv;
  const volatile long* cvp = volp;
  volatile const long* cvp2 = volp;
  if (*cvp != 8L || *cvp2 != 8L) return 30;
  CV cvp3 = volp;
  if (*cvp3 != 8L) return 31;
  const long KK = 6L;
  const long* kp = &v;
  if (KK != 6L || *kp != 41L) return 32;
  const string SG = "hi";
  if (length(SG) != 2) return 33;
  long castV = 5L;
  long* castP = &castV;
  const long* castCP = (PtrAlias)castP;
  if (*castCP != 5L) return 34;
  *(long*)castCP = 55L;
  if (castV != 55L) return 35;
  Word wv = 255;
  const Word* wp = &wv;
  if (*wp != 255) return 36;
  FloatPtr fp = (volatile long*)&castV;
  *fp = 56L;
  if (castV != 56L) return 37;
  SpanU64 su = span[ulong]((long)&castV, 1L);
  su[0] = 18446744073709551615UL;
  if (su[0] != 18446744073709551615UL) return 38;
  return (int)(h - h2 + 2L);
}
`;

const zcp3OnlyValidSource = `#VERSION 2
using CV = const long*;
using RC = closure(const long*): long;
deRfun main(): int {
  long v = 10L;
  long* p = &v;
  const long* cp = p;
  if (cp[0] != 10L) return 1;
  const long* q = cp + 1L;
  if (q != cp + 1L) return 2;
  q = q - 1L;
  if (q != cp) return 3;
  cp++;
  if (cp != q + 1L) return 4;
  cp--;
  if (cp != q) return 5;
  if (*(cp + 0L) != 10L) return 6;
  long v2 = 20L;
  long* p2 = &v2;
  const long* cp2 = p2;
  if ((long)(cp2 - cp) == 0L) return 7;
  *(long*)cp2 = 21L;
  if (v2 != 21L) return 8;
  RC cb = lambda(const long* x): long { return *x; };
  if (cb(cp) != 10L) return 9;
  const long* rp = cp;
  closure():const long* mk = lambda(): const long* { return rp; };
  if (*mk() != 10L) return 10;
  return 0;
}
`;

const hdrSource = `namespace al {
  using Word = uint;
  using Ptr = const Word*;
  struct Pair { Word a; Word b; }
  const Word Base = 10U;
  deRfun sum(Pair p): Word;
  deRfun peek(Ptr p): Word;
}
`;

const hdrImpl = `#VERSION 2
import alhdr;
namespace al {
  deRfun sum(Pair p): Word { return p.a + p.b + Base; }
  deRfun peek(const uint* p): uint { return *p; }
}
`;

const hdrMain = `#VERSION 2
import alhdr @ ">=1.0.0";
using al::Word;
using al::Ptr;
using al::Pair;
using al::sum;
using al::peek;
using namespace al;
deRfun main(): int {
  Pair p;
  p.a = 65535U;
  p.b = 4000000000U;
  if (sum(p) != 4000065545U) return 1;
  uint v = 4000000000U;
  const uint* vp = &v;
  if (peek(vp) != 4000000000U) return 2;
  Word w = Base;
  if (w != 10U) return 3;
  return 0;
}
`;

const objHeader = `using OWord = uint;
using OPtr = const OWord*;
struct ORow { OWord a; ulong b; }
deRfun objMix(OWord a, OWord b): ulong;
deRfun objPeek(OPtr p): OWord;
`;

const objLibSource = `#VERSION 2
import objt;
deRfun objMix(uint a, uint b): ulong { return (ulong)a + (ulong)b; }
deRfun objPeek(const uint* p): uint { return *p; }
`;

const objMainSource = `#VERSION 2
import objt;
deRfun main(): int {
  if (objMix(4000000000U, 4000000000U) != 8000000000UL) return 1;
  uint v = 4294967295U;
  const uint* p = &v;
  if (objPeek(p) != 4294967295U) return 2;
  ORow row;
  row.a = v; row.b = 18446744073709551615UL;
  if (row.a != v || row.b + 1UL != 0UL) return 3;
  return 0;
}
`;

const negatives = [
  {
    name: "const_write_star",
    source: "#VERSION 2\ndeRfun main(): int { long v = 1L; const long* p = &v; *p = 2L; return 0; }\n",
    pattern: /只读指针指向的值不能修改/,
  },
  {
    name: "const_index_write",
    source: "#VERSION 2\ndeRfun main(): int { long v = 1L; const long* p = &v; p[0] = 2L; return 0; }\n",
    pattern: /只读指针指向的值不能修改/,
  },
  {
    name: "const_compound",
    source: "#VERSION 2\ndeRfun main(): int { long v = 1L; const long* p = &v; *p += 2L; return 0; }\n",
    pattern: /只读指针指向的值不能修改/,
  },
  {
    name: "const_update",
    source: "#VERSION 2\ndeRfun main(): int { long v = 1L; const long* p = &v; (*p)++; return 0; }\n",
    pattern: /只读指针指向的值不能修改/,
  },
  {
    name: "const_out_ref",
    source: "#VERSION 2\ndeRfun bump(ref long v): void { v += 1L; }\ndeRfun main(): int { long v = 1L; const long* p = &v; bump(*p); return 0; }\n",
    pattern: /只读指针指向的值不能作为 out\/ref 实参/,
  },
  {
    name: "const_drop_init",
    source: "#VERSION 2\ndeRfun main(): int { long v = 1L; const long* p = &v; long* q = p; return *q == 1L ? 0 : 1; }\n",
    pattern: /只读指针不能隐式转成可写指针/,
  },
  {
    name: "const_drop_assign",
    source: "#VERSION 2\ndeRfun main(): int { long v = 1L; long* q = &v; const long* p = &v; q = p; return 0; }\n",
    pattern: /只读指针不能隐式转成可写指针/,
  },
  {
    name: "const_drop_return",
    source: "#VERSION 2\ndeRfun f(const long* p): long* { return p; }\ndeRfun main(): int { return 0; }\n",
    pattern: /只读指针不能隐式转成可写指针/,
  },
  {
    name: "const_drop_arg",
    source: "#VERSION 2\ndeRfun f(long* p): long { return *p; }\ndeRfun main(): int { long v = 1L; const long* p = &v; return (int)f(p); }\n",
    pattern: /只读指针不能隐式转成可写指针/,
  },
  {
    name: "const_field_write",
    source: "#VERSION 2\nstruct S { long a; }\ndeRfun main(): int { S s; s.a = 1L; const S* p = &s; p.a = 2L; return 0; }\n",
    pattern: /只读指针指向的值不能修改/,
  },
  {
    name: "const_generic_write",
    source: "#VERSION 2\nclass Holder[T] { T v; deRfun Holder(T x): void { v = x; } deRfun get(): T { return v; } }\ndeRfun main(): int { long v = 1L; long* p = &v; Holder[const long*] h = new Holder[const long*](p); *h.get() = 2L; return 0; }\n",
    pattern: /只读指针指向的值不能修改/,
  },
  {
    name: "const_volatile_write",
    source: "#VERSION 2\ndeRfun main(): int { long v = 1L; volatile long* vol = (volatile long*)&v; const volatile long* p = vol; *p = 2L; return 0; }\n",
    pattern: /只读指针指向的值不能修改/,
  },
  {
    name: "const_arith_result_mutable",
    source: "#VERSION 2\ndeRfun main(): int { long v = 1L; const long* p = &v; long* q = p + 1L; return q == p ? 0 : 1; }\n",
    pattern: /只读指针不能隐式转成可写指针|只读指针指向/,
  },
  {
    name: "const_interface_impl_mismatch",
    source: "#VERSION 2\ninterface R { deRfun read(const long* p): long; }\nclass C implements R { deRfun read(long* p): long { return *p; } }\ndeRfun main(): int { return 0; }\n",
    pattern: /没有实现接口方法 R::read/,
  },
  {
    name: "const_volatile_arg_mismatch",
    source: "#VERSION 2\ndeRfun f(const volatile long* p): long { return *p; }\ndeRfun main(): int { long v = 1L; long* p = &v; return (int)f(p); }\n",
    pattern: /volatile 指针和普通指针不能隐式互转/,
  },
  {
    name: "alias_cycle",
    source: "#VERSION 2\nusing A = B;\nusing B = A;\ndeRfun main(): int { A x = 1; return 0; }\n",
    pattern: /类型别名成环 A/,
  },
  {
    name: "alias_unknown",
    source: "#VERSION 2\nusing A = Nope;\ndeRfun main(): int { return 0; }\n",
    pattern: /未知类型 Nope/,
  },
  {
    name: "alias_unknown_pointer",
    source: "#VERSION 2\nusing A = Nope*;\ndeRfun main(): int { return 0; }\n",
    pattern: /未知类型 Nope/,
  },
  {
    name: "alias_duplicate",
    source: "#VERSION 2\nusing A = int;\nusing A = long;\ndeRfun main(): int { return 0; }\n",
    pattern: /类型别名重复定义 A/,
  },
  {
    name: "alias_type_conflict",
    source: "#VERSION 2\nstruct S { long a; }\nusing S = long;\ndeRfun main(): int { return 0; }\n",
    pattern: /类型别名与已有类型同名 S/,
  },
  {
    name: "alias_namespace_conflict",
    source: "#VERSION 2\nnamespace app { deRfun f(): int { return 0; } }\nusing app = long;\ndeRfun main(): int { return 0; }\n",
    pattern: /类型别名与命名空间同名 app/,
  },
  {
    name: "alias_const_conflict",
    source: "#VERSION 2\nconst long X = 1L;\nusing X = long;\ndeRfun main(): int { return 0; }\n",
    pattern: /类型别名与常量同名 X/,
  },
  {
    name: "alias_using_conflict",
    source: "#VERSION 2\nnamespace n { const long X = 1L; }\nusing n::X;\nusing X = long;\ndeRfun main(): int { return 0; }\n",
    pattern: /类型别名 X 与 using 引入同名（using 冲突）/,
  },
  {
    name: "alias_target_namespace",
    source: "#VERSION 2\nnamespace n { deRfun f(): int { return 0; } }\nusing A = n;\ndeRfun main(): int { return 0; }\n",
    pattern: /类型别名目标不是类型（命名空间 n）/,
  },
  {
    name: "alias_target_const",
    source: "#VERSION 2\nconst long X = 1L;\nusing A = X;\ndeRfun main(): int { return 0; }\n",
    pattern: /类型别名目标不是类型 X/,
  },
  {
    name: "using_namespace_alias_target",
    source: "#VERSION 2\nusing A = long;\nusing namespace A;\ndeRfun main(): int { return 0; }\n",
    pattern: /using namespace 的目标不是命名空间 A（是类型别名）/,
  },
  {
    name: "alias_double_pointer",
    source: "#VERSION 2\nusing P = long*;\nusing Q = P*;\ndeRfun main(): int { return 0; }\n",
    pattern: /只接受一层指针/,
  },
  {
    name: "alias_void",
    source: "#VERSION 2\nusing V = void;\ndeRfun main(): int { return 0; }\n",
    pattern: /类型别名不能指向 void/,
  },
  {
    name: "alias_generic_unsupported",
    source: "#VERSION 2\nusing A[T] = T;\ndeRfun main(): int { return 0; }\n",
    pattern: /泛型类型别名暂不支持/,
  },
  {
    name: "alias_builtin_name",
    source: "#VERSION 2\nusing int = long;\ndeRfun main(): int { return 0; }\n",
    pattern: /类型别名不能使用内置类型名 int/,
  },
];

try {
  /* Both backends: aliases in all type positions + const pointer reads/fields/
     collections/generics/fn/interface/volatile combos + explicit cast escape. */
  compileBothAndRun("alias_constptr_common", commonSource);

  /* ZCP3-only: const pointer arithmetic preserves const, closure signatures,
     explicit pointer cast write escape. */
  write("alias_constptr_zcp3.obr", zcp3OnlyValidSource);
  const z = compile(["alias_constptr_zcp3.obr"], ["-zbin"], "alias-constptr-zcp3", 0, "alias-constptr-zcp3.zbin");
  assert.equal(executeZcp3(z.output), 0n, "ZCP3 const pointer arithmetic/closure fixture");
  const zDebug = compile(["alias_constptr_zcp3.obr"], ["-zbin", "-debug"], "alias-constptr-zcp3d", 0, "alias-constptr-zcp3d.zbin");
  assert.deepEqual(fs.readFileSync(z.output), fs.readFileSync(zDebug.output), "alias/constptr ZBIN deterministic");
  assert.match(fs.readFileSync(`${zDebug.output}.debug`, "utf8"), /^obr-zbin-debug 1/);

  /* Versioned .mr header with exported aliases, namespace + using alias import,
     and .obr implementation signatures written with canonical target types. */
  write("v15/alhdr.mr", hdrSource);
  write("v15/alhdr.manifest", "module alhdr\nversion 1.5.0\nabi 1\nimpl alhdr.obr\n");
  write("v15/alhdr.obr", hdrImpl);
  write("alhdr_main.obr", hdrMain);
  const verIncludes = [path.join(work, "v15")];
  const hz = compile(["alhdr_main.obr"], ["-zbin"], "alhdr-z", 0, "alhdr.zbin", verIncludes);
  assert.equal(executeZcp3(hz.output), 0n, "versioned header alias fixture on ZCP3");
  const hl = compile(["alhdr_main.obr"], ["--legacy"], "alhdr-l", 0, "alhdr.bin", verIncludes);
  assert.equal(executeLegacy(hl.output), 0n, "versioned header alias fixture on legacy");

  /* Source-local .obr alias must not leak into another source file. */
  write(
    "local_alias_helper.obr",
    "#VERSION 2\nusing LocalOnly = uint;\ndeRfun localHelper(): uint { LocalOnly x = 1U; return x; }\n",
  );
  const leakSource = "#VERSION 2\ndeRfun main(): int { LocalOnly x = 1U; return (int)x; }\n";
  write("local_alias_leak.obr", leakSource);
  const leak = compile(["local_alias_leak.obr", "local_alias_helper.obr"], ["-zbin"], "alias-leak", 1, "alias-leak.bad");
  assert.match(
    `${leak.result.stdout}\n${leak.result.stderr}`,
    /local_alias_leak\.obr:\d+: main: 没有类型 LocalOnly/,
    ".obr local alias does not leak across source files",
  );

  /* Object/archive/link (ZBIN + legacy) with .mr aliases matched by canonical
     .obr implementation signatures; plus shared library boundary. */
  write("objt.mr", objHeader);
  write("objlib.obr", objLibSource);
  write("objmain.obr", objMainSource);
  compile(["objlib.obr"], ["-zbin", "-c"], "objlib", 0, "objlib.zlo");
  compile(["objmain.obr"], ["-zbin", "-c"], "objmain", 0, "objmain.zlo");
  runTool(archiver, ["r", "objlib.zla", "objlib.zlo", "--zbin", "--sort", "name"], 0, "obrar alias zbin");
  runTool(
    linker,
    ["objmain.zlo", "objlib.zla", "-zbin", "--entry", "main", "--stack", "65536", "-o", "obj-linked.zbin"],
    0,
    "obrld alias zbin",
  );
  assert.equal(executeZcp3(path.join(work, "obj-linked.zbin")), 0n, "ZBIN alias archive/link runs");
  compile(["objlib.obr"], ["--legacy", "-c"], "objlib_l", 0, "objlib_l.zlo");
  compile(["objmain.obr"], ["--legacy", "-c"], "objmain_l", 0, "objmain_l.zlo");
  runTool(archiver, ["r", "objlib_l.zla", "objlib_l.zlo", "--legacy"], 0, "obrar alias legacy");
  runTool(
    linker,
    ["objmain_l.zlo", "objlib_l.zla", "--legacy", "-o", "obj-linked-legacy.bin"],
    0,
    "obrld alias legacy",
  );
  assert.equal(executeLegacy(path.join(work, "obj-linked-legacy.bin")), 0n, "legacy alias archive/link runs");

  write(
    "shared_alias.obr",
    "#VERSION 2\nusing SW = uint;\nusing SRet = ulong;\nexport deRfun sharedMix(SW a, SW b): SRet { return (SRet)a + (SRet)b; }\n",
  );
  const shared = compile(["shared_alias.obr"], ["-zbin", "-shared"], "shared-alias", 0, "shared-alias.zdll");
  const sharedBytes = fs.readFileSync(shared.output);
  assert.equal(sharedBytes.subarray(0, 4).toString("ascii"), "ZBIN", "shared alias library is ZBIN");
  assert.equal(sharedBytes.readUInt16LE(6), 2, "shared alias library kind=2");

  /* Negative diagnostics for const pointers and aliases (located). */
  for (const item of negatives) {
    const flags = item.name === "const_arith_result_mutable" ? ["-zbin"] : ["-zbin"];
    compileNegative(item.name, item.source, item.pattern, flags);
  }
  /* Some const-pointer negatives are frontend-only and must also reject on legacy. */
  for (const item of negatives.filter((entry) =>
    ["const_write_star", "const_out_ref", "const_drop_init", "const_drop_arg"].includes(entry.name))) {
    compileNegative(`${item.name}_legacy`, item.source, item.pattern, ["--legacy"]);
  }

  console.log(
    `obr-type-alias-constptr: both-backend fixture, versioned header aliases, ZCP3 closure/arith fixture, ` +
      `object/archive/link + shared boundary, ${negatives.length + 4} diagnostics ok`,
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
