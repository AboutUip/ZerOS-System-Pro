/**
 * Direction B: value-element span slices `span[Struct]`, `span[@Packed Struct]`,
 * `span[union]`, `span[long double]`, `span[float32]` and existing scalar/pointer/
 * enum/function-pointer element shapes.
 *
 * ZCP3/ZBIN is the supported backend: element stride follows the real layout byte
 * width, `s[i]`/`s[i].field` read/write/compound/++/--/out-ref work, sub/for-in
 * copy values, and out-of-range fails with code 1. Legacy keeps scalar span
 * support unchanged and rejects the new aggregate value element shapes with a
 * located diagnostic.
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
const libInclude = path.join(path.dirname(compiler), "lib");
const memoryInclude = path.join(repo, "ZerOS-PRO/Hardware/Memory");
for (const [label, tool] of [["obrc", compiler], ["obrld", linker], ["obrar", archiver]]) {
  assert.ok(fs.existsSync(tool), `${label} is missing at ${tool}; build ObrCompiler first`);
}

fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "obr-span-value-elements-"));

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { ZerOS as Zbin } from "./Native/ZbinRuntime";
      export const ZbinRuntime = Zbin.Hardware.Cpu.ZbinRuntime;
    `,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "obr-span-value-elements-runtime.ts",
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

function executeZcp3(file, label = path.basename(file)) {
  const { result, core } = runZcp3(file);
  assert.equal(result.kind, "halt", `${label} did not halt: ${result.fault?.message ?? result.kind}`);
  return core.getRegister(0);
}

const spanSource = `#VERSION 2
struct P { long x; long y; }
struct Nested { P p; int tag; }
@Packed struct W { byte a; short b; int c; }
union U { long whole; int low; byte first; }
union U56 { W w; }
enum Color { Red = 1, Green = 4, Blue = 9 }
namespace geo { struct Q { long v; } }
using geo::Q;
using SP = span[P];
using PA = array[P, 2];

deRfun readPair(P p): long {
  long s = p.x + p.y;
  p.x = 999L;
  return s;
}
deRfun makePair(): P {
  P p;
  p.x = 31L;
  p.y = 32L;
  return p;
}
deRfun passPair(span[P] s): P { return s[0]; }
deRfun bumpPair(ref P p): void { p.x += 5L; p.y += 6L; }
deRfun readFirstPair(span[P] s): long { return s[0].x; }
deRfun setFirstPair(span[P] s, long v): void { s[0].x = v; }
@Fails deRfun spanAt(span[P] s, long i): long { return s[i].x; }
@Fails deRfun spanAtWrap(span[P] s, long i): long {
  long v = s[i].x;
  return v;
}
deRfun firstIn[T](span[T] s): T { return s[0]; }

class SpanBox[T] {
  deRfun first(span[T] s): T { return s[0]; }
}
interface SpanOps {
  deRfun countOf(span[P] s): long;
  deRfun same(span[P] s): span[P];
}
class SpanOpsImpl implements SpanOps {
  deRfun countOf(span[P] s): long { return s.count; }
  deRfun same(span[P] s): span[P] { return s; }
}

deRfun main(): int {
  /* Layout / sizeof / alignof. */
  if (sizeof(span[P]) != 128L || alignof(span[P]) != 64L) return 1;
  if (sizeof(span[long double]) != 128L || sizeof(span[W]) != 128L) return 2;
  if (sizeof(P) != 128L || sizeof(W) != 56L || sizeof(U) != 64L || sizeof(U56) != 56L) return 3;
  if (sizeof(PA) != 256L || sizeof(array[W, 3]) != 192L) return 4;
  if (sizeof(array[U, 2]) != 128L || sizeof(array[U56, 2]) != 128L) return 5;

  /* Struct span: read/write, field modification writes back, copy does not. */
  PA pa;
  span[P] sp = span[P](&pa[0], 2L);
  if (sp.data != (long)&pa[0] || sp.count != 2L) return 6;
  sp[0].x = 10L; sp[0].y = 20L;
  sp[1].x = 30L; sp[1].y = 40L;
  if (pa[0].x != 10L || pa[1].y != 40L) return 7;
  if (sp[1].x != 30L || sp[1].y != 40L) return 8;
  sp[0].x += 5L;
  sp[0].y++;
  ++sp[1].x;
  sp[1].y--;
  if (sp[0].x != 15L || sp[0].y != 21L || sp[1].x != 31L || sp[1].y != 39L) return 9;
  if (pa[0].x != 15L || pa[0].y != 21L || pa[1].x != 31L || pa[1].y != 39L) return 10;
  P copy = sp[0];
  copy.x = 777L;
  if (pa[0].x != 15L) return 11;
  if (readPair(sp[0]) != 36L) return 12;
  if (pa[0].x != 15L) return 13;
  bumpPair(sp[0]);
  if (pa[0].x != 20L || pa[0].y != 27L) return 14;
  P newp;
  newp.x = 50L; newp.y = 60L;
  sp[1] = newp;
  if (pa[1].x != 50L || pa[1].y != 60L) return 15;
  sp[1].x = 55L;
  if (pa[1].x != 55L) return 16;
  P returned = passPair(sp);
  returned.x = 900L;
  if (sp[0].x != 20L || pa[0].x != 20L) return 17;
  P made = makePair();
  if (made.x != 31L || made.y != 32L) return 18;
  SP sub = sp.sub(1L, 1L);
  if (sub.count != 1L || sub[0].y != 60L) return 19;
  sub[0].x = 56L;
  if (pa[1].x != 56L) return 20;
  span[P] sp2 = sp.sub(0L, 2L);
  if (sp2.count != 2L || sp2[1].x != 56L) return 21;

  Nested nested;
  nested.p.x = 3L; nested.p.y = 4L; nested.tag = 5;
  array[Nested, 2] na;
  span[Nested] sn = span[Nested](&na[0], 2L);
  sn[0] = nested;
  sn[1].p.x = 8L;
  sn[1].tag = 9;
  if (sn[0].p.y != 4L || sn[0].tag != 5 || sn[1].p.x != 8L || sn[1].tag != 9) return 22;
  sn[0].p.x += 2L;
  if (na[0].p.x != 5L) return 23;

  long pairSum = 0L;
  for (P item in sp) {
    pairSum += item.x + item.y;
    item.x = 999L;
  }
  if (pairSum != 20L + 27L + 56L + 60L) return 24;
  if (sp[0].x != 20L || sp[1].x != 56L || pa[0].x != 20L || pa[1].x != 56L) return 25;

  /* Packed struct span: byte stride ceil(56/8)=7; fields write back, copy does not. */
  array[W, 3] wa;
  if ((long)&wa[1] - (long)&wa[0] != 7L) return 26;
  span[W] sw = span[W](&wa[0], 3L);
  sw[0].a = (byte)1; sw[0].b = (short)2; sw[0].c = 3;
  sw[2].a = (byte)7; sw[2].b = (short)8; sw[2].c = 9;
  if ((long)sw[0].a != 1L || (long)sw[0].b != 2L || sw[0].c != 3) return 27;
  if ((long)sw[2].a != 7L || (long)sw[2].b != 8L || sw[2].c != 9) return 28;
  sw[1].c = 10;
  sw[1].c += 5;
  sw[1].c++;
  if (wa[1].c != 16 || sw[1].c != 16) return 29;
  W wcopy = sw[2];
  wcopy.c = 100;
  if (sw[2].c != 9) return 30;
  sw[2] = wcopy;
  if (wa[2].c != 100 || sw[2].c != 100) return 31;
  span[W] wsub = sw.sub(1L, 1L);
  if (wsub.count != 1L || wsub[0].c != 16) return 32;
  wsub[0].a = (byte)42;
  if ((long)wa[1].a != 42L) return 33;
  long wsum = 0L;
  for (W item in sw) {
    wsum += (long)item.a + (long)item.c;
    item.c = 0;
  }
  if (wsum != 4L + 58L + 107L) return 34;
  if (sw[2].c != 100 || (long)sw[1].a != 42L) return 35;

  /* Union span: member writes overlap and write back; union stride is bits/8. */
  array[U, 2] ua;
  if ((long)&ua[1] - (long)&ua[0] != 8L) return 36;
  span[U] su = span[U](&ua[0], 2L);
  su[0].whole = 0x1122334455667788L;
  if (su[0].whole != 0x1122334455667788L) return 37;
  if ((long)su[0].first != 0x88L) return 38;
  su[0].first = (byte)0xAA;
  if (su[0].whole != 0x11223344556677AAL) return 39;
  U uc = su[0];
  su[1] = uc;
  if (ua[1].whole != 0x11223344556677AAL || su[1].whole != uc.whole) return 40;
  for (U item in su) item.whole = 1L;
  if (su[0].whole != 0x11223344556677AAL || su[1].whole != 0x11223344556677AAL) return 41;
  span[U] usub = su.sub(1L, 1L);
  if (usub.count != 1L || usub[0].whole != 0x11223344556677AAL) return 42;
  usub[0].low = 0;
  if (su[1].first != (byte)0 || su[1].low != 0) return 43;

  array[U56, 2] u56a;
  if ((long)&u56a[1] - (long)&u56a[0] != 7L) return 44;
  span[U56] su56 = span[U56](&u56a[0], 2L);
  su56[1].w.a = (byte)5;
  su56[1].w.b = (short)6;
  su56[1].w.c = 7;
  if (u56a[1].w.c != 7 || su56[0].w.c != 0) return 45;
  U56 u56copy = su56[1];
  su56[0] = u56copy;
  if (su56[0].w.c != 7 || (long)su56[0].w.a != 5L) return 46;

  /* long double span: 16-byte stride, compound/++/--, sub/for-in. */
  array[long double, 2] lda;
  if ((long)&lda[1] - (long)&lda[0] != 16L) return 47;
  span[long double] sl = span[long double](&lda[0], 2L);
  sl[0] = 1.5LD;
  sl[1] = 2.5LD;
  sl[0] += 1.0LD;
  ++sl[1];
  --sl[1];
  if (sl[0] != 2.5LD || sl[1] != 2.5LD) return 48;
  long double lcopy = sl[0];
  lcopy += 10.0LD;
  if (sl[0] != 2.5LD) return 49;
  sl[0] = lcopy;
  if (lda[0] != 12.5LD) return 50;
  span[long double] lsub = sl.sub(1L, 1L);
  if (lsub[0] != 2.5LD) return 51;
  long double lsum = 0.0LD;
  for (long double item in sl) {
    lsum += item;
    item = 0.0LD;
  }
  if (lsum != 15.0LD) return 52;
  if (sl[0] != 12.5LD || sl[1] != 2.5LD) return 53;

  /* float32 span: 4-byte stride, compound/++/--, sub/for-in. */
  array[float32, 3] fa;
  if ((long)&fa[1] - (long)&fa[0] != 4L) return 54;
  span[float32] sf = span[float32](&fa[0], 3L);
  sf[0] = 1.5F32; sf[1] = 2.5F32; sf[2] = 3.5F32;
  sf[0] += 0.5F32;
  ++sf[2];
  sf[1]--;
  if (fa[0] != 2.0F32 || fa[1] != 1.5F32 || fa[2] != 4.5F32) return 55;
  float32 fcopy = sf[2];
  fcopy += 1.0F32;
  if (sf[2] != 4.5F32) return 56;
  span[float32] fsub = sf.sub(1L, 2L);
  if (fsub.count != 2L || fsub[0] != 1.5F32 || fsub[1] != 4.5F32) return 57;
  float32 fsum = 0.0F32;
  for (float32 item in sf) {
    fsum += item;
    item = 0.0F32;
  }
  if (fsum != 8.0F32) return 58;
  if (sf[0] != 2.0F32 || sf[1] != 1.5F32 || sf[2] != 4.5F32) return 59;
  try { float32 badf = sf[3L]; } catch (fail e) { if (e.code != 1L) return 60; }

  /* All existing fixed-width scalar / pointer / enum span element shapes. */
  array[byte, 2] ba;
  if ((long)&ba[1] - (long)&ba[0] != 1L) return 61;
  span[byte] sb = span[byte](&ba[0], 2L);
  sb[0] = (byte)7; sb[1] = (byte)200;
  if ((long)sb[0] != 7L || (long)sb[1] != 200L) return 62;

  array[short, 2] sha;
  span[short] shs = span[short](&sha[0], 2L);
  shs[0] = (short)-2; shs[1] = (short)12;
  if (shs[0] != (short)-2 || shs[1] != (short)12) return 63;

  array[ushort, 2] usa;
  span[ushort] uss = span[ushort](&usa[0], 2L);
  uss[0] = (ushort)5; uss[1] = (ushort)65535;
  if (uss[1] != 65535) return 64;

  array[int, 2] ia;
  span[int] is = span[int](&ia[0], 2L);
  is[0] = 11; is[1] = 22;
  is[0] += 4;
  is[1]--;
  if (ia[0] != 15 || ia[1] != 21) return 65;

  array[uint, 2] uia;
  span[uint] uis = span[uint](&uia[0], 2L);
  uis[0] = 7U; uis[1] = 4000000000U;
  if (uis[1] != 4000000000U) return 66;

  array[long, 2] la2;
  span[long] ls = span[long](&la2[0], 2L);
  ls[0] = 1234567890123L; ls[1] = -5L;
  if (ls[0] != 1234567890123L || ls[1] != -5L) return 67;

  array[ulong, 2] ula;
  span[ulong] uls = span[ulong](&ula[0], 2L);
  uls[0] = 1234567890123UL; uls[1] = 1UL;
  if (uls[0] != 1234567890123UL) return 68;

  array[boolean, 2] booa;
  span[boolean] bs = span[boolean](&booa[0], 2L);
  bs[0] = true; bs[1] = false;
  if (!bs[0] || bs[1]) return 69;

  array[char, 2] cha;
  span[char] cs = span[char](&cha[0], 2L);
  cs[0] = 'A'; cs[1] = 'Z';
  if (cs[0] != 'A' || cs[1] != 'Z') return 70;

  array[float, 2] fla;
  span[float] fs = span[float](&fla[0], 2L);
  fs[0] = 1.5; fs[1] = -2.5;
  if (fs[0] != 1.5 || fs[1] != -2.5) return 71;

  array[double, 2] dba;
  span[double] ds = span[double](&dba[0], 2L);
  ds[0] = 2.5D; ds[1] = 3.5D;
  if (ds[0] != 2.5D || ds[1] != 3.5D) return 72;

  array[Color, 2] cea;
  span[Color] ces = span[Color](&cea[0], 2L);
  ces[0] = Color::Red; ces[1] = Color::Blue;
  if (ces[0] != Color::Red || ces[1] != Color::Blue) return 73;

  array[long*, 2] ptra;
  span[long*] pts = span[long*](&ptra[0], 2L);
  long lv = 91L;
  pts[0] = &lv; pts[1] = null;
  if (pts[0] == null || *pts[0] != 91L || pts[1] != null) return 74;

  /* const pointer / pointer arithmetic interoperability. */
  const P* cp = &pa[0];
  if ((long)(cp + 1L) - (long)cp != 16L) return 75;
  if ((cp + 1L).y != pa[1].y) return 76;
  long clv = 77L;
  array[const long*, 2] cptrA;
  cptrA[0] = &clv; cptrA[1] = null;
  span[const long*] cptrS = span[const long*](&cptrA[0], 2L);
  if (cptrS[0] == null || *cptrS[0] != 77L || cptrS[1] != null) return 77;
  span[const long*] cptrSub = cptrS.sub(0L, 1L);
  if (cptrSub[0] == null || *cptrSub[0] != 77L) return 78;

  /* Generics, aliases and namespace types. */
  array[Q, 2] qa;
  span[Q] sq = span[Q](&qa[0], 2L);
  sq[1].v = 42L;
  if (qa[1].v != 42L || sq[0].v != 0L) return 79;
  P fp = firstIn[P](sp);
  if (fp.x != 20L || fp.y != 27L) return 80;
  array[long, 2] gla;
  span[long] gls = span[long](&gla[0], 2L);
  gls[0] = 123L; gls[1] = 456L;
  long fl = firstIn[long](gls);
  if (fl != 123L) return 81;
  SpanBox[P] box = new SpanBox[P]();
  P bp = box.first(sp);
  if (bp.x != 20L || bp.y != 27L) return 82;
  bp.x = 500L;
  if (sp[0].x != 20L) return 83;
  SpanBox[long] boxL = new SpanBox[long]();
  if (boxL.first(gls) != 123L) return 84;

  /* fn / closure / interface aggregate signatures with span[P]. */
  var[fn(span[P]):long] readFn = &readFirstPair;
  if (readFn(sp) != 20L) return 85;
  var[fn(span[P], long):void] setFn = &setFirstPair;
  setFn(sp, 88L);
  if (pa[0].x != 88L || sp[0].x != 88L) return 86;
  var[closure(span[P]):long] closureFn = lambda(span[P] q): long { return q[1].y; };
  if (closureFn(sp) != 60L) return 87;
  SpanOps ops = new SpanOpsImpl();
  if (ops.countOf(sp) != 2L) return 88;
  span[P] sameSpan = ops.same(sp);
  if (sameSpan.count != 2L || sameSpan[0].x != 88L || sameSpan[1].y != 60L) return 89;
  sameSpan[0].x = 89L;
  if (pa[0].x != 89L) return 90;

  /* Out-of-range failure code 1 via try / @Fails; negative and empty-count rules. */
  int caught = 0;
  try { span[P] bads = sp.sub(2L, 1L); } catch (fail e) { if (e.code != 1L) return 91; caught += 1; }
  try { span[P] bads = sp.sub(-1L, 1L); } catch (fail e) { if (e.code != 1L) return 92; caught += 1; }
  try { span[P] bads = sp.sub(1L, 2L); } catch (fail e) { if (e.code != 1L) return 93; caught += 1; }
  try { long badv = sp[2L].x; } catch (fail e) { if (e.code != 1L) return 94; caught += 1; }
  try { long badv = sp[-1L].x; } catch (fail e) { if (e.code != 1L) return 95; caught += 1; }
  try { long badv = spanAt(sp, 9L); } catch (fail e) { if (e.code != 1L) return 96; caught += 1; }
  try { long badv = spanAtWrap(sp, 9L); } catch (fail e) { if (e.code != 1L) return 97; caught += 1; }
  try { byte badb = sb[2L]; } catch (fail e) { if (e.code != 1L) return 98; caught += 1; }
  if (caught != 8) return 99;

  span[P] empty = span[P](0L, 0L);
  if (empty.count != 0L) return 100;
  long emptyIter = 0L;
  for (P item in empty) emptyIter++;
  if (emptyIter != 0L) return 101;
  int emptyCaught = 0;
  try { empty[0L].x = 1L; } catch (fail e) { if (e.code != 1L) return 102; emptyCaught = 1; }
  if (emptyCaught != 1) return 103;
  span[P] negCount = span[P](0L, -2L);
  emptyIter = 0L;
  for (P item in negCount) emptyIter++;
  if (emptyIter != 0L) return 104;
  return 0;
}
`;

const unhandledSource = `#VERSION 2
struct P { long x; long y; }
deRfun main(): int {
  P p;
  span[P] s = span[P]((long)&p, 1L);
  return (int)s[1L].x;
}
`;

const spanPieSource = `#VERSION 2
struct P { long x; long y; }
@Packed struct W { byte a; short b; int c; }
deRfun main(): int {
  array[P, 2] pa;
  span[P] sp = span[P](&pa[0], 2L);
  sp[0].x = 3L; sp[0].y = 4L;
  sp[1] = sp[0];
  if (pa[1].y != 4L) return 1;
  array[W, 2] wa;
  span[W] sw = span[W](&wa[0], 2L);
  sw[1].c = 9;
  if (wa[1].c != 9) return 2;
  return 0;
}
`;

const linkHeader = `struct P { long x; long y; }
deRfun sumPairSpan(span[P] s): long;
`;

const linkLibSource = `#VERSION 2
import span_link;

export deRfun sumPairSpan(span[P] s): long {
  long total = 0L;
  for (P item in s) total += item.x + item.y;
  return total;
}
`;

const linkMainSource = `#VERSION 2
import span_link;

deRfun main(): int {
  array[P, 2] a;
  a[0].x = 1L; a[0].y = 2L;
  a[1].x = 3L; a[1].y = 4L;
  span[P] s = span[P](&a[0], 2L);
  if (sumPairSpan(s) != 10L) return 1;
  s[1].x = 10L;
  if (sumPairSpan(s) != 17L) return 2;
  return 0;
}
`;

const negatives = [
  ["span-string", "#VERSION 2\ndeRfun main(): int { span[string] s = span[string](0L, 1L); return 0; }\n", /span 的元素类型只接受/],
  ["span-heap-array", "#VERSION 2\ndeRfun main(): int { span[array[int]] s = span[array[int]](0L, 1L); return 0; }\n", /span 的元素类型只接受/],
  ["span-list", "#VERSION 2\ndeRfun main(): int { span[list[int]] s = span[list[int]](0L, 1L); return 0; }\n", /span 的元素类型只接受/],
  ["span-set", "#VERSION 2\ndeRfun main(): int { span[set[int]] s = span[set[int]](0L, 1L); return 0; }\n", /span 的元素类型只接受/],
  ["span-map", "#VERSION 2\ndeRfun main(): int { span[map[long, long]] s = span[map[long, long]](0L, 1L); return 0; }\n", /span 的元素类型只接受/],
  ["span-span", "#VERSION 2\ndeRfun main(): int { span[span[int]] s = span[span[int]](0L, 1L); return 0; }\n", /span 的元素类型只接受/],
  ["span-void", "#VERSION 2\ndeRfun main(): int { span[void] s = span[void](0L, 1L); return 0; }\n", /span 的元素类型只接受/],
  ["span-closure", "#VERSION 2\ndeRfun main(): int { span[closure(long):long] s = span[closure(long):long](0L, 1L); return 0; }\n", /span 的元素类型只接受/],
  ["span-fixed-array", "#VERSION 2\ndeRfun main(): int { span[array[int, 2]] s = span[array[int, 2]](0L, 1L); return 0; }\n", /span 的元素类型只接受/],
  ["span-data-readonly", "#VERSION 2\ndeRfun main(): int { long v = 1L; span[long] s = span[long]((long)&v, 1L); s.data = 0L; return 0; }\n", /span 的 \.data 和 \.count 只读/],
  ["span-count-readonly", "#VERSION 2\ndeRfun main(): int { long v = 1L; span[long] s = span[long]((long)&v, 1L); s.count++; return 0; }\n", /span 的 \.data 和 \.count 只读/],
  ["span-index-float", "#VERSION 2\nstruct P { long x; }\ndeRfun main(): int { P p; span[P] s = span[P]((long)&p, 1L); long v = s[1.5D].x; return 0; }\n", /下标/],
  ["span-forin-mismatch", "#VERSION 2\nstruct P { long x; }\ndeRfun main(): int { P p; span[P] s = span[P]((long)&p, 1L); for (long item in s) return 1; return 0; }\n", /for-in 变量类型和集合元素类型不一致/],
  ["span-struct-compare", "#VERSION 2\nstruct P { long x; }\ndeRfun main(): int { P p; span[P] s = span[P]((long)&p, 1L); if (s[0] == s[1]) return 1; return 0; }\n", /结构体不能比较/],
  ["span-struct-compound", "#VERSION 2\nstruct P { long x; }\ndeRfun main(): int { P p; span[P] s = span[P]((long)&p, 1L); s[0] += s[1]; return 0; }\n", /复合赋值的类型不合法/],
  ["legacy-span-struct", "#VERSION 2\nstruct P { long x; }\ndeRfun main(): int { span[P] s = span[P](0L, 1L); return 0; }\n", /span 的 struct\/union 元素只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
  ["legacy-span-union", "#VERSION 2\nunion U { long x; }\ndeRfun main(): int { span[U] s = span[U](0L, 1L); return 0; }\n", /span 的 struct\/union 元素只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
  ["legacy-span-longdouble", "#VERSION 2\ndeRfun main(): int { span[long double] s = span[long double](0L, 1L); return 0; }\n", /long double 只在 ZCP3\/ZBIN 后端支持（-legacy 不支持）/, ["--legacy"]],
  ["legacy-span-float32", "#VERSION 2\ndeRfun main(): int { span[float32] s = span[float32](0L, 1L); return 0; }\n", /float32 只在 ZCP3\/ZBIN 后端支持（-legacy 不支持）/, ["--legacy"]],
  ["legacy-span-signature", "#VERSION 2\nstruct P { long x; }\ndeRfun f(span[P] s): long { return 0L; }\ndeRfun main(): int { return 0; }\n", /span 的 struct\/union 元素只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
];

try {
  /* Positive fixture + determinism + debug sidecar. */
  const first = compile(spanSource, ["-zbin", "-debug"], "span-values-a");
  const second = compile(spanSource, ["-zbin", "-debug"], "span-values-b");
  assert.deepEqual(fs.readFileSync(first.output), fs.readFileSync(second.output), "span value binary deterministic");
  const debugText = fs.readFileSync(`${first.output}.debug`, "utf8");
  assert.ok(debugText.startsWith("obr-zbin-debug 1\n"), "span value debug sidecar header");
  assert.ok(debugText.includes("main"), "span value debug sidecar records main");
  assert.equal(executeZcp3(first.output, "span value fixture"), 0n, "span value fixture returns zero");

  const pie = compile(spanPieSource, ["-zbin", "-pie"], "span-values-pie");
  assert.equal(executeZcp3(pie.output, "span value -pie"), 0n, "span value fixture works with -pie");
  const driver = compile(spanPieSource, ["-zbin", "-driver"], "span-values-driver");
  assert.equal(fs.readFileSync(driver.output).subarray(0, 4).toString("ascii"), "ZBIN");
  assert.equal(fs.readFileSync(driver.output).readUInt16LE(6), 3, "span value driver kind=3");

  const unhandled = compile(unhandledSource, ["-zbin"], "span-values-unhandled");
  const unhandledRun = runZcp3(unhandled.output);
  assert.equal(unhandledRun.result.kind, "halt", "unhandled span out-of-range halts");
  assert.equal(BigInt.asIntN(64, unhandledRun.core.getRegister(0)), -1n, "unhandled span out-of-range r0=-1");

  /* Object -> archive -> link across separate compilation units. */
  fs.writeFileSync(path.join(work, "span_link.mr"), linkHeader, "utf8");
  compile(linkLibSource, ["-zbin", "-c"], "span_link", 0, "span_link.zlo");
  compile(linkMainSource, ["-zbin", "-c"], "span_main", 0, "span_main.zlo");
  const archiveResult = spawnSync(
    archiver,
    ["r", "span_link.zla", "span_link.zlo", "--zbin", "--sort", "name"],
    { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 },
  );
  assert.equal(archiveResult.status, 0, `obrar span value archive: ${archiveResult.stderr}`);
  const archivePath = path.join(work, "span_link.zla");
  assert.equal(fs.readFileSync(archivePath).subarray(0, 4).toString("ascii"), "ZBIN");
  const linkResult = spawnSync(
    linker,
    ["span_main.zlo", path.basename(archivePath), "-zbin", "--entry", "main", "--stack", "65536", "-o", "span-values-linked.zbin"],
    { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 },
  );
  assert.equal(
    linkResult.status,
    0,
    `obrld span value archive failed: ${linkResult.stdout}\n${linkResult.stderr}`,
  );
  assert.equal(executeZcp3(path.join(work, "span-values-linked.zbin"), "linked span values"), 0n);

  for (const [name, source, pattern, extra = ["-zbin"]] of negatives) {
    const compiled = compile(source, extra, `span-neg-${name}`, 1);
    const text = `${compiled.result.stdout}\n${compiled.result.stderr}`;
    assert.match(text, pattern, `${name}: diagnostic ${pattern}`);
    assert.match(text, /\.obr(?::\s*line\s*:?|:)\d+:/, `${name}: located diagnostic`);
  }

  console.log(
    `obr-span-value-elements: struct/@Packed/union/long double/float32 + scalar/pointer/enum spans, ` +
      `field writeback, sub/for-in, generics/alias/namespace, fn/closure/interface, object/archive/link, ` +
      `debug/determinism and ${negatives.length} diagnostics ok`,
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
