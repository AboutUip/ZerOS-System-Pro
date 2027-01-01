/**
 * Default ZCP3/ZBIN language and toolchain smoke matrix.
 * See Compiler/ObrCompiler/tests/backend-matrix.md for coverage.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { languageTestWork } from "./obr-language-test-work.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const obrar = process.env.OBRAR ?? path.join(path.dirname(obrc), `obrar${suffix}`);
const libInclude = path.join(repo, "Compiler/ObrCompiler/lib");
const memoryInclude = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const boardInclude = path.join(repo, "ZerOS-PRO/Hardware/Motherboard");
for (const [label, tool] of [["obrc", obrc], ["obrar", obrar]]) {
  assert.ok(fs.existsSync(tool), `${label} is missing at ${tool}; build ObrCompiler first`);
}
const require = createRequire(import.meta.url);
const zbinView = require(path.join(repo, "Compiler/ObrLanguageTools/codecs/zbinView.js"));

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { ZerOS as Zbin } from "./Native/ZbinRuntime";
      export const ZbinRuntime = Zbin.Hardware.Cpu.ZbinRuntime;
    `,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "obr-backend-matrix-runtime.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const { ZbinRuntime } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"),
);

const work = languageTestWork("obr-backend-matrix");

const includeArgs = ["-I", libInclude, "-I", memoryInclude, "-I", boardInclude];
const simpleSource = "#VERSION 2\ndeRfun main(): int { return 0; }\n";

const sources = {
  scalarArithmetic: `#VERSION 2
deRfun add(long a, long b): long { return a + b; }
deRfun main(): int {
  long x = add(19L, 23L);
  if (x != 42L) return 1;
  if ((x * 2L - 4L) / 5L != 16L) return 2;
  if ((x + 8L) % 9L != 5L) return 3;
  return 0;
}
`,
  controlFlow: `#VERSION 2
deRfun main(): int {
  long sum = 0L;
  for (long i = 0L; i < 5L; i++) {
    if (i == 2L) continue;
    sum += i;
  }
  if (sum != 8L) return 1;
  long n = 3L;
  switch (n) {
    case 1L: return 2;
    case 3L: sum += 10L; break;
    default: return 3;
  }
  if (sum != 18L) return 4;
  goto done;
  sum = 0L;
done:
  if (sum != 18L) return 5;
  return 0;
}
`,
  recursion: `#VERSION 2
deRfun fact(long n): long { if (n <= 1L) return 1L; return n * fact(n - 1L); }
deRfun main(): int { if (fact(6L) != 720L) return 1; return 0; }
`,
  enumAndConst: `#VERSION 2
enum Color { Red, Green = 4, Blue }
const long BASE = 10L;
deRfun main(): int {
  Color c = Color::Blue;
  if (c != 5) return 1;
  if (BASE + (long)c != 15L) return 2;
  switch (c) {
    case Color::Green: return 3;
    case Color::Blue: return 0;
    default: return 4;
  }
}
`,
  constAggregate: `#VERSION 2
struct Pair { long a; long b; }
const string GREETING = "hello";
const Pair ORIGIN = Pair { a = 10L, b = 20L };
deRfun main(): int {
  if (length(GREETING) != 5) return 1;
  if (GREETING[0] != 'h') return 2;
  if (ORIGIN.a != 10L || ORIGIN.b != 20L) return 3;
  return 0;
}
`,
  structValuePointer: `#VERSION 2
struct Inner { int number; }
struct Outer { Inner inner; long other; }
deRfun mk(long a, long b): Outer { Outer o; o.inner.number = (int)a; o.other = b; return o; }
deRfun sum(Outer o): long { o.inner.number += 10; return (long)o.inner.number + o.other; }
deRfun main(): int {
  Outer o = mk(5L, 7L);
  if (o.inner.number != 5 || o.other != 7L) return 1;
  if (sum(o) != 22L) return 2;
  if (o.inner.number != 5) return 3;
  long v = 7L;
  long* p = &v;
  *p = 9L;
  if (v != 9L) return 4;
  Outer* op = &o;
  op.other = 11L;
  if (o.other != 11L) return 5;
  return 0;
}
`,
  packedUnion: `#VERSION 2
@Packed struct Wire { byte tag; short code; int word; long wide; byte tail; }
union Bits { long whole; short half; byte first; }
deRfun main(): int {
  Wire w;
  w.tag = (byte)0x5A;
  w.code = (short)1000;
  w.word = 123456;
  w.wide = 42L;
  w.tail = (byte)0xA5;
  if ((long)w.tag != 0x5AL || (long)w.code != 1000L) return 1;
  if ((long)w.word != 123456L || w.wide != 42L) return 2;
  if ((long)w.tail != 0xA5L) return 3;
  Bits b;
  b.whole = 0x1122334455667788L;
  if ((long)b.half != 0x7788L) return 4;
  b.first = (byte)0xAA;
  if (b.whole != 0x11223344556677AAL) return 5;
  return 0;
}
`,
  stringAndChar: `#VERSION 2
deRfun main(): int {
  string a = "he";
  string b = "llo";
  string s = a + b;
  if (length(s) != 5) return 1;
  if (s[1] != 'e') return 2;
  if (s != "hello") return 3;
  string t = s.sub(1, 3);
  if (t != "ell") return 4;
  string z = 'x' + "y";
  if (z != "xy") return 5;
  return 0;
}
`,
  arrayAndList: `#VERSION 2
deRfun main(): int {
  array[long] a = new array[long](3);
  a[0] = 4L; a[1] = 5L; a[2] = 6L;
  long sum = 0L;
  for (long i = 0L; i < 3L; i++) sum += a[i];
  if (sum != 15L || length(a) != 3) return 1;
  list[long] l = new list[long]();
  l.push(2L); l.push(3L);
  long x = l.pop();
  if (x != 3L || l[0] != 2L || length(l) != 1) return 2;
  return 0;
}
`,
  setAndMap: `#VERSION 2
deRfun main(): int {
  set[long] s = new set[long]();
  s.add(3L); s.add(5L); s.add(3L);
  if (!s.has(5L) || s.has(4L) || length(s) != 2) return 1;
  s.remove(3L);
  if (s.has(3L) || length(s) != 1) return 2;
  map[long, long] m = new map[long, long]();
  m.put(7L, 11L);
  if (m.get(7L) != 11L || !m.has(7L)) return 3;
  m[7L] = 13L;
  if (m[7L] != 13L || length(m) != 1) return 4;
  m.remove(7L);
  if (m.has(7L) || length(m) != 0) return 5;
  return 0;
}
`,
  classInterfaceVirtual: `#VERSION 2
interface Shape { deRfun area(): long; }
class Rect implements Shape {
  long w; long h;
  deRfun Rect(long w, long h): void { this.w = w; this.h = h; }
  deRfun area(): long { return w * h; }
}
class Base { long v; deRfun Base(long v): void { this.v = v; } deRfun get(): long { return v; } }
class Derived : Base {
  deRfun Derived(long v): void { Base(v); }
  @Overwrite deRfun get(): long { return v + 1L; }
}
deRfun main(): int {
  Shape s = new Rect(3L, 4L);
  if (s.area() != 12L) return 1;
  Base b = new Derived(7L);
  if (b.get() != 8L) return 2;
  Rect r = new Rect(2L, 5L);
  if (r.area() != 10L) return 3;
  return 0;
}
`,
  failsTryThrow: `#VERSION 2
@Fails deRfun pick(long n): long {
  if (n < 0L) throw fail.of(3L, "neg");
  return n * 2L;
}
deRfun main(): int {
  try {
    if (pick(4L) != 8L) return 1;
    long bad = pick(-1L);
    if (bad != 0L) return 2;
  } catch (fail e) {
    if (e.code != 3L) return 3;
    return 0;
  }
  return 4;
}
`,
  deferLifo: `#VERSION 2
deRfun mark(long* p, long v): void { *p = *p * 10L + v; }
deRfun main(): int {
  long t = 0L;
  {
    defer mark(&t, 1L);
    defer mark(&t, 2L);
    mark(&t, 3L);
  }
  if (t != 321L) return 1;
  return 0;
}
`,
  spanSlice: `#VERSION 2
@Packed struct Buf { byte b0; byte b1; byte b2; byte b3; }
deRfun main(): int {
  Buf b;
  b.b0 = (byte)10; b.b1 = (byte)20; b.b2 = (byte)30; b.b3 = (byte)40;
  span[byte] s = span[byte]((long)&b, 4L);
  if (s.count != 4L) return 1;
  if ((long)s[0] != 10L || (long)s[1] != 20L) return 2;
  s[2] = (byte)31;
  if ((long)b.b2 != 31L) return 3;
  span[byte] sub = s.sub(1L, 2L);
  if ((long)sub[0] != 20L || (long)sub[1] != 31L) return 4;
  return 0;
}
`,
  fnPointerScalar: `#VERSION 2
deRfun add(long a, long b): long { return a + b; }
deRfun mul(long a, long b): long { return a * b; }
deRfun main(): int {
  var[fn(long,long):long] f = &add;
  if (f(2L, 3L) != 5L) return 1;
  f = &mul;
  if (f(4L, 5L) != 20L) return 2;
  return 0;
}
`,
  outRefParams: `#VERSION 2
deRfun bump(ref long total, out long twice, long by): void {
  total += by;
  twice = total * 2L;
}
deRfun main(): int {
  long x = 5L;
  long y = 0L;
  bump(x, y, 3L);
  if (x != 8L || y != 16L) return 1;
  return 0;
}
`,
  staticLocal: `#VERSION 2
deRfun next(): long { static long v = 4L; return v++; }
deRfun main(): int {
  if (next() != 4L || next() != 5L || next() != 6L) return 1;
  return 0;
}
`,
  forInStringArray: `#VERSION 2
deRfun main(): int {
  string s = "abc";
  long sum = 0L;
  for (char c in s) sum += (long)c;
  if (sum != 294L) return 1;
  array[long] a = new array[long](3);
  a[0] = 1L; a[1] = 2L; a[2] = 3L;
  long total = 0L;
  for (long v in a) total += v;
  if (total != 6L) return 2;
  return 0;
}
`,
  volatileAtomic: `#VERSION 2
import obr.sys.atomic;
deRfun main(): int {
  long cell = 7L;
  volatile long* p = (volatile long*)(long)&cell;
  if (obr::atomic::load(p, obr::atomic::MemoryOrder::SeqCst) != 7L) return 1;
  obr::atomic::store(p, 9L, obr::atomic::MemoryOrder::SeqCst);
  if (cell != 9L) return 2;
  if (*p != 9L) return 3;
  *p = 12L;
  if (cell != 12L) return 4;
  return 0;
}
`,
  memoryBuiltins: `#VERSION 2
import memory;
struct Buf { long w0; long w1; byte tail; }
deRfun main(): int {
  Buf a;
  a.w0 = 0L; a.w1 = 0L; a.tail = (byte)0;
  memory::repeat((long)&a, 65L, 9L);
  if (memory::loadOctet((long)&a) != 65L) return 1;
  if (memory::compare((long)&a, (long)&a, 9L) != 0L) return 2;
  if (memory::span((long)&a, 9L, 65L, 65L) != 9L) return 3;
  return 0;
}
`,
  sharedNegative: `#VERSION 2
deRfun main(): int {
  int x = 1;
  x = "bad";
  return 0;
}
`,
  zcp3FloatRel: `#VERSION 2
deRfun main(): int {
  double a = 1.5D;
  double b = 2.5D;
  if (a < b && a <= b && b > a && b >= a) return 0;
  return 1;
}
`,
  zcp3FnAggregate: `#VERSION 2
struct Pair { long a; long b; }
deRfun sum(Pair p): long { return p.a + p.b; }
deRfun main(): int {
  var[fn(Pair):long] f = &sum;
  Pair p;
  p.a = 2L; p.b = 3L;
  if (sum(p) != 5L || f(p) != 5L) return 1;
  return 0;
}
`,
  zcp3InterfaceAggregate: `#VERSION 2
struct Pair { long a; long b; }
interface Maker { deRfun get(): Pair; }
class PairMaker implements Maker {
  deRfun get(): Pair { Pair p; p.a = 1L; p.b = 2L; return p; }
}
deRfun main(): int {
  Maker m = new PairMaker();
  Pair p = m.get();
  if (p.a != 1L || p.b != 2L) return 1;
  return 0;
}
`,
  zcp3UnionArray: `#VERSION 2
union U { long whole; int low; }
deRfun main(): int {
  array[U] a = new array[U](2);
  a[0].whole = 7L;
  a[1].whole = 9L;
  if (a[0].whole != 7L || a[1].low != 9) return 1;
  list[U] l = new list[U]();
  U u;
  u.whole = 11L;
  l.push(u);
  if (l[0].whole != 11L) return 2;
  return 0;
}
`,
  zcp3Intrinsic: `#VERSION 2
import obr.zcp3;
@Packed struct Bytes { byte a; byte b; byte c; byte d; }
deRfun main(): int {
  obr::zcp3::nop();
  Bytes b;
  b.a = (byte)1; b.b = (byte)9; b.c = (byte)9; b.d = (byte)9;
  if (obr::zcp3::locate((long)&b, 4L, 9L, 1L) != 1L) return 1;
  if (obr::zcp3::locate((long)&b, 4L, 9L, 2L) != 2L) return 2;
  return 0;
}
`,
  canonicalZapLine: `#VERSION 2
deRfun main(): int {
  __zap__ {
    const r1,0,0,0,0,42
  }
  return 0;
}
`,
  byteAddressProbe: `#VERSION 2
import memory;
@Packed struct Pair { byte a; byte b; }
deRfun main(): int {
  Pair p;
  p.a = (byte)11;
  p.b = (byte)22;
  if (memory::loadOctet((long)&p + 1L) != 22L) return 1;
  return 0;
}
`,
  bitAddressProbe: `#VERSION 2
import memory;
@Packed struct Pair { byte a; byte b; }
deRfun main(): int {
  Pair p;
  p.a = (byte)11;
  p.b = (byte)22;
  if (memory::loadOctet((long)&p + 8L) != 22L) return 1;
  return 0;
}
`,
  pointerArithmetic: `#VERSION 2
@Packed struct Two { long a; long b; byte c; }
union Bits { long whole; byte first; }
deRfun main(): int {
  Two t;
  t.c = (byte)0;
  long* lp = (long*)&t;
  lp[0] = 5L;
  lp[1] = 9L;
  if (t.a != 5L) return 1;
  if ((long)((lp + 1L) - lp) != 1L) return 2;
  lp[1] += 4L;
  if (t.b != 13L) return 3;
  byte* bp = (byte*)&t;
  if (bp[16] != (byte)0) return 4;
  *(bp + 16L) = (byte)7;
  if (t.c != (byte)7) return 5;
  Two* tp = &t;
  if ((long)(tp + 1L) - (long)tp != 17L) return 6;
  if ((long)((tp + 1L) - tp) != 1L) return 7;
  Bits u;
  Bits* up = (Bits*)&u;
  up[0].whole = 0x1122L;
  byte* ub = (byte*)up;
  ub[0] = (byte)0xAA;
  if (up[0].whole != 0x11AAL) return 8;
  if ((long)(up + 1L) - (long)up != 8L) return 9;
  long v = 10L;
  long* vp = &v;
  vp += 1L;
  vp -= 1L;
  ++vp;
  --vp;
  if (*vp != 10L) return 10;
  return 0;
}
`,
  memoryAllocFree: `#VERSION 2
import memory;
deRfun main(): int {
  byte* p = memory::alloc(32L);
  if (p == null) return 1;
  p[0] = (byte)7;
  span[byte] s = span[byte]((long)p, 32L);
  s[1] = (byte)9;
  if ((long)p[0] != 7L || (long)s[1] != 9L) return 2;
  if (memory::free(p) != 0L) return 3;
  byte* q = memory::alloc(32L);
  if (q != p) return 4;
  if (q[0] != (byte)0) return 5;
  if (memory::free(null) != 0L) return 6;
  if (memory::alloc(0L) != null) return 7;
  if (memory::free(q) != 0L) return 8;
  if (memory::free(q) != -22L) return 9;
  return 0;
}
`,
  namespaceUsing: `#VERSION 2
namespace app {
  const long Base = 10L;
  namespace math {
    const long K = 7L;
    deRfun add(long a, long b): long { return a + b; }
  }
  deRfun helper(): long { return 1L; }
  class Box {
    long n;
    deRfun Box(long v): void { this.n = v; }
    deRfun get(): long { return n; }
  }
}
namespace app {
  deRfun reopened(): long { return helper() + app::math::add(2L, 3L); }
}
using app::math::add;
using app::math::K;
using app::Box;
using namespace app;
deRfun main(): int {
  Box b = new Box(5L);
  if (b.get() != 5L) return 1;
  if (add(2L, 3L) != 5L) return 2;
  if (K != 7L) return 3;
  if (reopened() != 6L) return 4;
  if (app::math::K + Base != 17L) return 5;
  return 0;
}
`,
  unsignedIntegers: `#VERSION 2
using U16 = ushort;
using U32 = uint;
using U64 = ulong;
const uint Wrap = 4294967295U + 2U;
const ulong MaxUL = 18446744073709551615UL;
enum Small : ushort { A = 1, B = 65535 }
@Packed struct Pk { ushort a; uint b; ulong c; }
deRfun add(uint a, uint b): uint { return a + b; }
deRfun main(): int {
  U16 s = 65535;
  U32 a = 4294967295U;
  U64 u = MaxUL;
  if (add(a, 2U) != 1U || Wrap != 1U) return 1;
  if (u + 1UL != 0UL || u < 1UL || !(u > 1UL)) return 2;
  if ((u << 63UL) != 9223372036854775808UL || (~0UL) != u) return 3;
  if ((a / 3U) != 1431655765U || (a % 7U) != 3U || (a >> 1U) != 2147483647U) return 4;
  if (s + 1 != 0 || (uint)Small::B != 65535U) return 5;
  if (sizeof(Pk) != 112L || alignof(Pk) != 8L || offsetof(Pk, c) != 48L) return 6;
  Pk pk;
  pk.a = 65535; pk.b = 4000000000U; pk.c = u;
  if (pk.a != 65535 || pk.b != 4000000000U || pk.c != u) return 7;
  if ((ulong)(-1L) != u || (uint)-1L != 4294967295U || (int)a != -1) return 8;
  return 0;
}
`,
  typeAliases: `#VERSION 2
using Handle = long;
using Handle2 = Handle;
namespace ns {
  using Word = uint;
  using Deep = Word;
  struct Pair { Deep a; Deep b; }
  deRfun next(Deep x): Deep { return x + 1U; }
}
using ns::Pair;
using PairAlias = ns::Pair;
using BoxBase = Box;
class Box[T] { T v; deRfun Box(T x): void { v = x; } deRfun get(): T { return v; } }
const PairAlias CP = PairAlias { a = 5U, b = 7U };
deRfun main(): int {
  Handle h = 3L;
  Handle2 h2 = 4L;
  ns::Word w = 9U;
  if (ns::next(w) != 10U) return 1;
  Pair p;
  p.a = 4000000000U; p.b = 65535U;
  if (p.a + p.b != 4000065535U) return 2;
  if (CP.a != 5U || CP.b != 7UL) return 3;
  BoxBase[uint] b = new BoxBase[uint](4000000000U);
  if (b.get() != 4000000000U) return 4;
  if (sizeof(ns::Word) != 64L || alignof(ns::Word) != 32L || offsetof(Pair, b) != 64L) return 5;
  return (int)(h + h2 - 7L);
}
`,
  constPointerReadonly: `#VERSION 2
using Ptr = const long*;
struct Holder { const long* p; }
deRfun readOnly(const long* p): long { return *p; }
deRfun overloaded(long* p): long { return *p + 100L; }
deRfun overloaded(const long* p): long { return *p; }
deRfun main(): int {
  long v = 41L;
  long* p = &v;
  const long* cp = p;
  if (*cp != 41L || readOnly(p) != 41L) return 1;
  if (overloaded(p) != 141L || overloaded(cp) != 41L) return 2;
  Ptr q = cp;
  if (*q != 41L) return 3;
  Holder h;
  h.p = p;
  if (*h.p != 41L) return 4;
  long v2 = 7L;
  h.p = &v2;
  if (*h.p != 7L) return 5;
  const long* np = null;
  if (np != null) return 6;
  long cv = 8L;
  volatile long* vol = (volatile long*)&cv;
  const volatile long* cvp = vol;
  if (*cvp != 8L) return 7;
  long target = 5L;
  long* tp = &target;
  const long* ctp = (const long*)tp;
  *(long*)ctp = 9L;
  if (target != 9L) return 8;
  return 0;
}
`,
  zcp3UlongHighOps: `#VERSION 2
deRfun main(): int {
  ulong u = 18446744073709551615UL;
  if ((u / 7UL) != 2635249153387078802UL) return 1;
  if ((u % 7UL) != 1UL) return 2;
  if ((u >> 63UL) != 1UL || (u >> 1UL) != 9223372036854775807UL) return 3;
  if (!(u > 9223372036854775808UL)) return 4;
  switch (u) { case 18446744073709551615UL: break; default: return 5; }
  return 0;
}
`,
  zcp3ConstPtrArith: `#VERSION 2
deRfun main(): int {
  long v = 10L;
  long* p = &v;
  const long* cp = p;
  const long* q = cp + 1L;
  if (q != cp + 1L) return 1;
  if (cp[0] != 10L) return 2;
  cp++;
  cp--;
  if (*cp != 10L) return 3;
  return 0;
}
`,
  zcp3FloatTypes: `#VERSION 2
using F = float32;
using LD = long double;
const F CF = 0.1F32;
const LD CL = 0.1LD;
struct S { F f; LD d; }
@Packed struct P { F f; LD d; F g; }
union U { F f; LD d; }
interface HasLD { deRfun get(): LD; }
class BoxLD implements HasLD {
  F tag;
  deRfun BoxLD(F t): void { tag = t; }
  deRfun get(): LD { return 2.5LD; }
}
deRfun twice(F x): F { return x + x; }
deRfun half(LD x): LD { return x / 2.0LD; }
deRfun main(): int {
  if (sizeof(F) != 32L || alignof(F) != 32L) return 1;
  if (sizeof(LD) != 128L || alignof(LD) != 64L) return 2;
  if (sizeof(S) != 192L || offsetof(S, d) != 64L) return 3;
  if (sizeof(P) != 192L || alignof(P) != 8L) return 4;
  if (offsetof(P, d) != 32L || offsetof(P, g) != 160L) return 5;
  if (sizeof(U) != 128L) return 6;
  if (CF != 0.1F32 || CL != 0.1LD) return 7;
  if (0.1LD + 0.2LD == 0.3LD) return 8;
  F f = 1.5F32;
  LD d = 1.5LD;
  f = f + 2.0F32;
  if (f != 3.5F32) return 9;
  d += 1.0LD;
  if (d != 2.5LD) return 10;
  if (twice(f) != 7.0F32 || half(d) != 1.25LD) return 11;
  S s;
  s.f = f;
  s.d = d;
  if (s.f != 3.5F32 || s.d != 2.5LD) return 12;
  P p;
  p.f = 1.0F32;
  p.d = 2.0LD;
  p.g = 3.0F32;
  if (p.f != 1.0F32 || p.d != 2.0LD || p.g != 3.0F32) return 13;
  U u;
  u.f = 1.5F32;
  if (u.f != 1.5F32) return 14;
  u.d = 4.5LD;
  if (u.d != 4.5LD) return 15;
  array[F] af = new array[F](2);
  af[0] = 1.5F32;
  af[1] = 2.5F32;
  if (af[0] + af[1] != 4.0F32) return 16;
  list[LD] ll = new list[LD]();
  ll.push(1.5LD);
  ll.push(2.5LD);
  if (ll.pop() != 2.5LD) return 17;
  long backing = 0L;
  span[F] sf = span[F]((long)&backing, 2L);
  sf[0] = 1.5F32;
  sf[1] = 2.5F32;
  if (sf[0] + sf[1] != 4.0F32) return 18;
  F* pf = &f;
  LD* pd = &d;
  if ((long)(pf + 1) - (long)pf != 4L) return 19;
  if ((long)(pd + 1) - (long)pd != 16L) return 20;
  f = (float32)(1.0D / 3.0D);
  if (f != 0.33333334F32) return 21;
  if ((long)(-3.9F32) != -3L || (ulong)3.9LD != 3UL) return 22;
  HasLD box = new BoxLD(1.0F32);
  if (box.get() != 2.5LD) return 23;
  var[fn(LD):LD] fp = &half;
  if (fp(5.0LD) != 2.5LD) return 24;
  F addend = 1.5F32;
  closure(F):F cap = lambda(F x): F { return x + addend; };
  if (cap(1.5F32) != 3.0F32) return 25;
  set[F] values = new set[F]();
  values.add(1.5F32);
  if (!values.has(1.5F32)) return 26;
  map[F, LD] table = new map[F, LD]();
  table[1.5F32] = 2.5LD;
  if (table[1.5F32] != 2.5LD) return 27;
  return 0;
}
`,
  zcp3InlineArray: `#VERSION 2
struct P { long x; long y; }
deRfun main(): int {
  if (sizeof(array[int, 4]) != 128L || sizeof(P) != 128L) return 1;
  array[int, 4] a;
  a[0] = 3; a[3] = 7;
  array[int, 4] b = a;
  b[0] = 9;
  if (a[0] != 3 || b[0] != 9 || length(a) != 4) return 2;
  long sum = 0L;
  for (int v in a) sum += (long)v;
  if (sum != 10L) return 3;
  array[P, 2] ps;
  ps[1].x = 5L;
  span[P] sp = span[P](&ps[0], 2L);
  if (sp[1].x != 5L) return 4;
  return 0;
}
`,
  zcp3SpanValues: `#VERSION 2
struct P { long x; long y; }
@Packed struct W { byte a; short b; int c; }
union U { long whole; byte first; }
deRfun main(): int {
  P p;
  span[P] sp = span[P](&p, 1L);
  sp[0].x = 3L;
  sp[0].y = 9L;
  if (p.x != 3L || p.y != 9L) return 1;
  W w;
  span[W] sw = span[W](&w, 1L);
  sw[0].c = 7;
  if (w.c != 7) return 2;
  U u;
  span[U] su = span[U](&u, 1L);
  su[0].whole = 0x1122334455667788L;
  if ((long)su[0].first != 0x88L) return 3;
  long double ld = 0.0LD;
  span[long double] sl = span[long double](&ld, 1L);
  sl[0] = 2.5LD;
  if (ld != 2.5LD) return 4;
  float32 f32 = 0.0F32;
  span[float32] sf = span[float32](&f32, 1L);
  sf[0] = 1.5F32;
  if (f32 != 1.5F32) return 5;
  return 0;
}
`,
  tupleValues: `#VERSION 2
using T = tuple[int, long];
struct Pair { long a; long b; }
struct Wrap { T v; }
deRfun bump(ref int v): void { v += 2; }
deRfun makeT(long a, long b): tuple[long, long] { return (a, b); }
deRfun sumT(tuple[long, long] t): long { return t[0] + t[1]; }
deRfun main(): int {
  if (sizeof(T) != 128L || alignof(T) != 64L) return 1;
  T t = (3, 4L);
  T c = t;
  c[0] = 9;
  if (t[0] != 3 || c[0] != 9) return 2;
  bump(t[0]);
  if (t[0] != 5 || t[1] != 4L || length(t) != 2) return 3;
  tuple[long, long] p = makeT(10L, 20L);
  if (sumT(p) != 30L) return 4;
  Wrap w;
  w.v = t;
  w.v[1] = 7L;
  if (t[1] != 4L || w.v[1] != 7L) return 5;
  array[T] arr = new array[T](1);
  arr[0] = c;
  if (arr[0][0] != 9) return 6;
  return 0;
}
`,
  optionResultValues: `#VERSION 2
using Maybe = Option[long];
using Res = Result[long, string];
struct Pair { long a; long b; }
deRfun main(): int {
  Maybe a = Maybe::Some(42L);
  Maybe b = Maybe::None;
  if (!a.isSome() || a.isNone() || b.isSome() || !b.isNone()) return 1;
  if (a.unwrap() != 42L || a.unwrapOr(1L) != 42L || b.unwrapOr(7L) != 7L) return 2;
  Res okv = Result[long, string]::Ok(5L);
  Res errv = Result[long, string]::Err("e");
  if (!okv.isOk() || okv.isErr() || errv.isOk() || !errv.isErr()) return 3;
  if (okv.unwrap() != 5L || errv.unwrapOr(9L) != 9L || errv.unwrapErr() != "e") return 4;
  long code = 0L;
  try { b.unwrap(); } catch (fail e) { code = e.code; }
  if (code != 5L) return 5;
  code = 0L;
  try { errv.unwrap(); } catch (fail e) { code = e.code; }
  if (code != 6L) return 6;
  code = 0L;
  try { okv.unwrapErr(); } catch (fail e) { code = e.code; }
  if (code != 7L) return 7;
  Pair p;
  p.a = 3L;
  p.b = 4L;
  Option[Pair] op = Option[Pair]::Some(p);
  if (op.unwrap().a != 3L || op.unwrap().b != 4L) return 8;
  Option[tuple[long, int]] ot = Option[tuple[long, int]]::Some((8L, 9));
  if (!ot.isSome() || ot.unwrap()[1] != 9) return 9;
  array[Maybe] arr = new array[Maybe](2);
  arr[0] = a;
  arr[1] = b;
  if (!arr[0].isSome() || arr[1].isSome()) return 10;
  return 0;
}
`,
  zcp3TupleFloat: `#VERSION 2
deRfun main(): int {
  if (sizeof(tuple[long double, float32]) != 192L) return 1;
  if (alignof(tuple[long double, float32]) != 64L) return 2;
  tuple[long double, float32] t = (1.5LD, 2.5F32);
  if (t[0] != 1.5LD || t[1] != 2.5F32) return 3;
  return 0;
}
`,
  multilevelPointer: `#VERSION 2
struct Node { long v; int** pp; }
deRfun bumpI(ref int x): void { x += 2; }
deRfun setPP(ref int** dst, int** src): void { dst = src; }
deRfun peek(int** p): int { return **p; }
deRfun overloaded(long* p): long { return *p; }
deRfun overloaded(long** p): long { return **p; }
deRfun main(): int {
  int x = 1;
  int y = 2;
  int* p = &x;
  int* q = &y;
  int** pp = &p;
  int*** ppp = &pp;
  if (**pp != 1) return 1;
  **pp = 5;
  bumpI(**pp);
  if (x != 7) return 2;
  *pp = q;
  if (peek(pp) != 2 || **pp != 2) return 3;
  long lx = 11L;
  long* lp = &lx;
  long** lpp = &lp;
  long*** l3 = &lpp;
  if (overloaded(lp) != 11L || overloaded(lpp) != 11L) return 4;
  if (***ppp != 2 || **lpp != 11L || ***l3 != 11L) return 5;
  const int* cp = &x;
  const int** cpp = &cp;
  if (**cpp != 7) return 6;
  *cpp = &y;
  if (**cpp != 2) return 7;
  volatile int* vp = (volatile int*)&x;
  volatile int** vpp = &vp;
  **vpp = 9;
  if (x != 9) return 8;
  int** saved = (int**)0;
  setPP(saved, pp);
  if (saved != pp) return 9;
  Node n;
  n.v = 3L;
  n.pp = pp;
  if (**n.pp != 2) return 10;
  return 0;
}
`,
  zcp3MultilevelArith: `#VERSION 2
deRfun main(): int {
  int x = 2;
  int* p = &x;
  int** pp = &p;
  if (pp[0][0] != 2) return 1;
  if ((long)(pp + 1) - (long)pp != 8L) return 2;
  if ((pp + 1) - pp != 1L) return 3;
  int** orig = pp;
  pp++;
  if (pp - orig != 1L) return 4;
  pp--;
  return 0;
}
`,
  complexValues: `#VERSION 2
using CD = complex[double];
deRfun add(CD a, CD b): CD { return a + b; }
deRfun main(): int {
  CD a = complex[double](1.0D, 2.0D);
  CD b = complex[double](3.0D, -4.0D);
  CD c = add(a, b);
  if (c.re != 4.0D || c.im != -2.0D) return 1;
  if (a * b != complex[double](11.0D, 2.0D)) return 2;
  CD d = a / b;
  if (d.re < -0.21D || d.re > -0.19D || d.im < 0.39D || d.im > 0.41D) return 3;
  if (a.conj().im != -2.0D) return 4;
  return 0;
}
`,
  fixedValues: `#VERSION 2
using Money = fixed[16];
deRfun main(): int {
  Money a = fixed[16](1.5D);
  Money b = fixed[16](2.5D);
  if (a + b != fixed[16](4.0D)) return 1;
  if (a * b != fixed[16](3.75D)) return 2;
  if (fixed[16](7) / fixed[16](2) != fixed[16](3.5D)) return 3;
  if (fixed[4](0.09375D).raw() != 2L) return 4;
  return 0;
}
`,
  vectorValues: `#VERSION 2
using VI = vector[int, 4];
deRfun addv(VI a, VI b): VI { return a + b; }
deRfun main(): int {
  VI a = vector[int, 4](1, 2, 3, 4);
  VI b = vector[int, 4](10, 20, 30, 40);
  VI c = addv(a, b);
  if (c[0] != 11 || c[3] != 44) return 1;
  if ((a ^ b)[1] != 22) return 2;
  if (!(a == vector[int, 4](1, 2, 3, 4))) return 3;
  if (length(a) != 4) return 4;
  return 0;
}
`,
};

function writeUtf8(name, text) {
  const file = path.join(work, name);
  fs.writeFileSync(file, text, "utf8");
  return file;
}
function readBytes(file) {
  return fs.readFileSync(file);
}
function magic(file) {
  return readBytes(file).subarray(0, 4).toString("latin1");
}
function assertMagic(file, expected, label = path.basename(file)) {
  assert.equal(magic(file), expected, `${label}: magic must be ${expected}`);
}
function spawnTool(tool, args, expectedStatus) {
  const result = spawnSync(tool, args, {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
  if (expectedStatus !== null) {
    assert.equal(
      result.status,
      expectedStatus,
      `${path.basename(tool)} ${args.join(" ")} failed (status ${result.status}):\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result;
}
function compile(sourcePath, name, extra = [], expectedStatus = 0) {
  const extension = extra.includes("-c") ? ".zlo" : ".zbin";
  const output = path.join(work, `${name}${extension}`);
  const result = spawnTool(obrc, [sourcePath, ...extra, ...includeArgs, "-o", output], expectedStatus);
  if (expectedStatus !== 0) {
    assert.equal(fs.existsSync(output), false, `${name}: failed compile must write no output`);
  }
  return { result, output };
}
function executeZcp3(output) {
  assertMagic(output, "ZBIN", path.basename(output));
  const runtime = new ZbinRuntime();
  const installed = runtime.loadExecutable(readBytes(output), { sourceFile: path.basename(output) });
  let result;
  for (let slice = 0; slice < 128; slice += 1) {
    result = installed.core.runSlice(2_000_000);
    if (result.kind !== "yield") break;
  }
  assert.ok(result, `${path.basename(output)} produced a run result`);
  return { result, core: installed.core };
}
function assertZcp3HaltZero(output, label) {
  const { result, core } = executeZcp3(output);
  assert.equal(result.kind, "halt", `${label}: ZCP3 did not halt (${result.fault?.message ?? result.kind})`);
  assert.equal(core.getRegister(0), 0n, `${label}: ZCP3 r0 must be 0`);
}

const executionCases = {
  scalar_arithmetic: sources.scalarArithmetic,
  control_flow_switch_goto: sources.controlFlow,
  recursion: sources.recursion,
  enum_and_const: sources.enumAndConst,
  const_string_and_struct: sources.constAggregate,
  struct_value_and_pointer: sources.structValuePointer,
  packed_and_union: sources.packedUnion,
  string_and_char: sources.stringAndChar,
  array_and_list: sources.arrayAndList,
  set_and_map: sources.setAndMap,
  class_interface_virtual: sources.classInterfaceVirtual,
  fails_try_throw: sources.failsTryThrow,
  defer_lifo: sources.deferLifo,
  span_slice: sources.spanSlice,
  function_pointer_scalar: sources.fnPointerScalar,
  out_ref_parameters: sources.outRefParams,
  static_local: sources.staticLocal,
  for_in_string_array: sources.forInStringArray,
  volatile_and_atomic_load_store: sources.volatileAtomic,
  memory_builtins: sources.memoryBuiltins,
  namespace_using_lookup: sources.namespaceUsing,
  unsigned_integers: sources.unsignedIntegers,
  type_aliases: sources.typeAliases,
  const_pointer_readonly: sources.constPointerReadonly,
  multilevel_pointer: sources.multilevelPointer,
  tuple_values: sources.tupleValues,
  option_result_values: sources.optionResultValues,
  float_relational: sources.zcp3FloatRel,
  fn_aggregate_signature: sources.zcp3FnAggregate,
  interface_aggregate_return: sources.zcp3InterfaceAggregate,
  union_array_list_elements: sources.zcp3UnionArray,
  zcp3_low_level_intrinsics: sources.zcp3Intrinsic,
  canonical_zcp3_zap_line: sources.canonicalZapLine,
  pointer_arithmetic_subscript: sources.pointerArithmetic,
  memory_alloc_free: sources.memoryAllocFree,
  ulong_high_division_shift: sources.zcp3UlongHighOps,
  const_pointer_arithmetic: sources.zcp3ConstPtrArith,
  float32_long_double: sources.zcp3FloatTypes,
  inline_fixed_array: sources.zcp3InlineArray,
  span_value_elements: sources.zcp3SpanValues,
  multilevel_pointer_arithmetic: sources.zcp3MultilevelArith,
  tuple_float_long_double: sources.zcp3TupleFloat,
  complex_values: sources.complexValues,
  fixed_values: sources.fixedValues,
  vector_values: sources.vectorValues,
};

try {
  for (const [name, source] of Object.entries(executionCases)) {
    const compiled = compile(writeUtf8(`${name}.obr`, source), name);
    assertZcp3HaltZero(compiled.output, name);
  }

  const byteSource = writeUtf8("byte_address.obr", sources.byteAddressProbe);
  assertZcp3HaltZero(compile(byteSource, "byte_address").output, "byte offset +1");
  const bitSource = writeUtf8("bit_address.obr", sources.bitAddressProbe);
  const bitRun = executeZcp3(compile(bitSource, "bit_address").output);
  assert.equal(bitRun.result.kind, "halt", "byte offset +8 probe halts");
  assert.equal(bitRun.core.getRegister(0), 1n, "offset +8 does not address the second byte");

  const badType = writeUtf8("bad_type.obr", sources.sharedNegative);
  const { result: rejected } = compile(badType, "bad_type", [], 1);
  assert.match(rejected.stderr, /bad_type\.obr:\d+: main: 赋值类型不一致/);

  const simple = writeUtf8("simple.obr", simpleSource);
  const heap = compile(simple, "heap", ["--heap-bytes", "2097152"]);
  assertZcp3HaltZero(heap.output, "--heap-bytes executable");

  const object = compile(simple, "object", ["-c"]);
  assertMagic(object.output, "ZBIN");
  assert.equal(zbinView.parseZbin(readBytes(object.output)).kindName, "object");
  spawnTool(obrar, ["r", "archive.zla", path.basename(object.output), "--sort", "name"], 0);
  const archive = path.join(work, "archive.zla");
  assertMagic(archive, "ZBIN");
  assert.equal(zbinView.parseZbin(readBytes(archive)).kindName, "archive");

  const debug = compile(simple, "debug", ["-debug"]);
  assertMagic(debug.output, "ZBIN");
  const debugBytes = readBytes(`${debug.output}.debug`);
  assert.ok(debugBytes.toString("utf8").startsWith("obr-zbin-debug 1\n"));
  assert.equal(zbinView.validateZbinDebug(debugBytes, zbinView.parseZbin(readBytes(debug.output))).kind, 1);

  console.log(`obr-backend-matrix: ${Object.keys(executionCases).length} execution probes plus address units, type errors, flags, object/archive and debug checks passed`);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
