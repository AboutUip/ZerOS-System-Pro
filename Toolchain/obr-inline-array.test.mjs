/**
 * Direction A: inline fixed-size arrays `array[T, N]`.
 *
 * ZCP3/ZBIN is the supported backend: arrays are inline value types (no heap
 * object, no GC, no header), elements are contiguous at their real layout byte
 * stride, the whole value is padded to 64-bit words, and indexing/for-in/copy/
 * arguments/returns/struct fields/collection elements follow value semantics.
 * Legacy rejects `array[T, N]` with a located diagnostic. Existing heap
 * collections `array[T]` are untouched.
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
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "obr-inline-array-"));

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { ZerOS as Zbin } from "./Native/ZbinRuntime";
      export const ZbinRuntime = Zbin.Hardware.Cpu.ZbinRuntime;
    `,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "obr-inline-array-runtime.ts",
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

const arraySource = `#VERSION 2
using Vec = array[int, 4];
using Mat = array[Vec, 3];
using PairAlias = array[long, 2];
struct Pair { long a; long b; }
@Packed struct Tiny { byte a; short b; int c; }
union Bits { long whole; int low; byte first; }
enum Color { Red = 1, Green = 4, Blue = 9 }
namespace geo { struct Point { int x; int y; } }
using geo::Point;
struct Boxed { Vec v; Pair p; array[Tiny, 2] tiny; byte tail; }
struct NestedWrap { Mat m; long tail; }

deRfun bumpInt(ref int v): void { v += 7; }
deRfun bumpByte(ref byte v): void { v += (byte)3; }
deRfun bumpF32(ref float32 v): void { v += 0.5F32; }
deRfun bumpLD(ref long double v): void { v += 1.5LD; }

deRfun mutateVec(Vec v): long {
  v[0] = 99;
  v[3] = 77;
  return (long)v[0] + (long)v[3];
}
deRfun makeVec(): Vec {
  Vec v;
  v[0] = 5; v[1] = 6; v[2] = 7; v[3] = 8;
  return v;
}
deRfun echoVec(Vec v): Vec { return v; }
deRfun sumBox(Boxed b): long {
  b.v[0] = 1000;
  b.p.a = 2000L;
  return (long)b.v[1] + b.p.b + (long)b.tiny[1].c;
}
deRfun makeBox(): Boxed {
  Boxed b;
  b.v = makeVec();
  b.p.a = 1L;
  b.p.b = 2L;
  b.tiny[1].c = 3;
  b.tail = (byte)4;
  return b;
}
deRfun firstIn[T](array[T, 2] v): T { return v[0]; }
deRfun echo[T](T x): T { return x; }
@Fails deRfun arrayAt(array[int, 4] a, long i): long { return (long)a[i]; }
@Fails deRfun arrayAtWrap(array[int, 4] a, long i): long {
  long v = (long)a[i];
  return v;
}

deRfun main(): int {
  /* Layout: sizeof in bits (64-bit word padded), alignof natural width, offsetof bits. */
  if (sizeof(array[int, 4]) != 128L) return 1;
  if (alignof(array[int, 4]) != 32L) return 2;
  if (sizeof(array[byte, 3]) != 64L) return 3;
  if (alignof(array[byte, 3]) != 8L) return 4;
  if (sizeof(array[array[int, 4], 3]) != 384L) return 5;
  if (alignof(array[array[int, 4], 3]) != 32L) return 6;
  if (sizeof(array[array[byte, 3], 2]) != 128L) return 7;
  if (alignof(array[array[byte, 3], 2]) != 8L) return 8;
  if (sizeof(Vec) != 128L || sizeof(Mat) != 384L) return 9;
  if (sizeof(Pair) != 128L || sizeof(array[Pair, 2]) != 256L) return 10;
  if (alignof(array[Pair, 2]) != 64L) return 11;
  if (sizeof(Tiny) != 56L || sizeof(array[Tiny, 2]) != 128L) return 12;
  if (alignof(array[Tiny, 2]) != 8L) return 13;
  if (offsetof(Tiny, c) != 24L) return 14;
  if (sizeof(Bits) != 64L || sizeof(array[Bits, 2]) != 128L) return 15;
  if (offsetof(Bits, low) != 0L) return 16;
  if (sizeof(long double) != 128L || sizeof(array[long double, 2]) != 256L) return 17;
  if (alignof(array[long double, 2]) != 64L) return 18;
  if (sizeof(array[float32, 2]) != 64L || alignof(array[float32, 2]) != 32L) return 19;
  if (sizeof(array[ushort, 2]) != 64L || alignof(array[ushort, 2]) != 16L) return 20;
  if (sizeof(array[uint, 2]) != 64L || alignof(array[uint, 2]) != 32L) return 21;
  if (sizeof(array[ulong, 2]) != 128L || alignof(array[ulong, 2]) != 64L) return 22;
  if (sizeof(array[short, 2]) != 64L || alignof(array[short, 2]) != 16L) return 23;
  if (sizeof(array[boolean, 3]) != 64L || alignof(array[boolean, 3]) != 8L) return 24;
  if (sizeof(array[char, 2]) != 64L || alignof(array[char, 2]) != 32L) return 25;
  if (sizeof(array[Color, 2]) != 64L || alignof(array[Color, 2]) != 32L) return 26;
  if (sizeof(array[long*, 2]) != 128L || alignof(array[long*, 2]) != 64L) return 27;
  if (sizeof(Boxed) != 448L || alignof(Boxed) != 64L) return 28;
  if (offsetof(Boxed, v) != 0L || offsetof(Boxed, p) != 128L) return 29;
  if (offsetof(Boxed, tiny) != 256L || offsetof(Boxed, tail) != 384L) return 30;
  if (sizeof(NestedWrap) != 448L || offsetof(NestedWrap, tail) != 384L) return 31;

  /* Zero initialization and deterministic defaults. */
  Vec z;
  if (z[0] != 0 || z[3] != 0 || length(z) != 4) return 32;
  array[Vec, 2] zm;
  if (zm[0][1] != 0 || zm[1][3] != 0) return 33;
  Boxed zb;
  if (zb.v[1] != 0 || zb.p.b != 0L || zb.tiny[0].c != 0 || zb.tail != (byte)0) return 34;

  /* Read/write, constant and variable indexes, compound assignment, ++/--, out/ref args. */
  Vec a;
  a[0] = 10; a[1] = 20; a[2] = 30; a[3] = 40;
  int idx = 2;
  a[idx] = 33;
  if (a[idx] != 33) return 35;
  a[1] += 5;
  a[2] *= 2;
  a[3] -= 4;
  a[0] /= 2;
  if (a[0] != 5 || a[1] != 25 || a[2] != 66 || a[3] != 36) return 36;
  int old = a[0]++;
  if (old != 5 || a[0] != 6) return 37;
  int now = ++a[1];
  if (now != 26 || a[1] != 26) return 38;
  int dec = a[2]--;
  if (dec != 66 || a[2] != 65) return 39;
  if (--a[3] != 35 || a[3] != 35) return 40;
  bumpInt(a[0]);
  if (a[0] != 13) return 41;
  array[byte, 2] ba;
  ba[0] = (byte)1;
  bumpByte(ba[0]);
  if ((long)ba[0] != 4L) return 42;
  ++ba[1];
  if ((long)ba[1] != 1L) return 43;
  array[float32, 2] fa;
  fa[0] = 1.5F32;
  bumpF32(fa[0]);
  if (fa[0] != 2.0F32) return 44;
  array[long double, 2] la;
  la[0] = 1.0LD;
  bumpLD(la[0]);
  if (la[0] != 2.5LD) return 45;

  /* Contiguous element strides follow real layout bytes; &a[0] pointer/span interop. */
  if ((long)&ba[1] - (long)&ba[0] != 1L) return 46;
  array[short, 2] sa;
  if ((long)&sa[1] - (long)&sa[0] != 2L) return 47;
  array[int, 2] ia;
  if ((long)&ia[1] - (long)&ia[0] != 4L) return 48;
  array[long, 2] lng;
  if ((long)&lng[1] - (long)&lng[0] != 8L) return 49;
  array[ushort, 2] usa;
  if ((long)&usa[1] - (long)&usa[0] != 2L) return 50;
  array[uint, 2] uia;
  if ((long)&uia[1] - (long)&uia[0] != 4L) return 51;
  array[ulong, 2] ula;
  if ((long)&ula[1] - (long)&ula[0] != 8L) return 52;
  array[boolean, 2] booa;
  if ((long)&booa[1] - (long)&booa[0] != 1L) return 53;
  array[char, 2] cha;
  if ((long)&cha[1] - (long)&cha[0] != 4L) return 54;
  array[float, 2] fla;
  if ((long)&fla[1] - (long)&fla[0] != 8L) return 55;
  array[double, 2] dba;
  if ((long)&dba[1] - (long)&dba[0] != 8L) return 56;
  array[float32, 2] f32a;
  if ((long)&f32a[1] - (long)&f32a[0] != 4L) return 57;
  array[long double, 2] lda;
  if ((long)&lda[1] - (long)&lda[0] != 16L) return 58;
  array[long*, 2] pta;
  if ((long)&pta[1] - (long)&pta[0] != 8L) return 59;
  array[Color, 2] cola;
  if ((long)&cola[1] - (long)&cola[0] != 4L) return 60;
  array[Pair, 2] pairArr;
  if ((long)&pairArr[1] - (long)&pairArr[0] != 16L) return 61;
  array[Tiny, 2] tinyArr;
  if ((long)&tinyArr[1] - (long)&tinyArr[0] != 7L) return 62;
  array[Bits, 2] unionArr;
  if ((long)&unionArr[1] - (long)&unionArr[0] != 8L) return 63;
  Mat nested;
  if ((long)&nested[1][0] - (long)&nested[0][0] != 16L) return 64;
  if ((long)&nested[0][3] - (long)&nested[0][0] != 12L) return 65;
  array[array[byte, 3], 2] nestedBytes;
  if ((long)&nestedBytes[1][0] - (long)&nestedBytes[0][0] != 8L) return 66;

  int* ap = &a[0];
  if (ap[1] != a[1] || (ap + 1L) - ap != 1L) return 67;
  ap[3] = 123;
  if (a[3] != 123) return 68;
  if (&a[1] - &a[0] != 1L) return 69;
  const int* cap = &a[0];
  if (cap[0] != a[0] || cap[3] != 123) return 70;
  span[int] si = span[int](&a[0], 4L);
  if (si.count != 4L || si.data != (long)&a[0]) return 71;
  if (si[2] != 65) return 72;
  si[1] = 55;
  if (a[1] != 55) return 73;
  a[2] = 66;
  if (si[2] != 66) return 74;
  span[int] siSub = si.sub(1L, 2L);
  if (siSub.count != 2L || siSub[0] != 55 || siSub[1] != 66) return 75;
  span[Pair] sp = span[Pair](&pairArr[0], 2L);
  pairArr[0].a = 7L;
  if (sp[0].a != 7L) return 76;
  sp[1].b = 9L;
  if (pairArr[1].b != 9L) return 77;

  /* Element types: byte/short/int/long/unsigned/boolean/char/float/double/float32/
     long double/pointer/enum/struct/@Packed/union/nested fixed array. */
  ba[1] = (byte)200;
  if ((long)ba[1] != 200L) return 78;
  sa[1] = (short)-3;
  if (sa[1] != (short)-3) return 79;
  usa[1] = (ushort)65535;
  if (usa[1] != (ushort)65535) return 80;
  uia[1] = 4000000000U;
  if (uia[1] != 4000000000U) return 81;
  ula[1] = 1234567890123UL;
  if (ula[1] != 1234567890123UL) return 82;
  booa[0] = true; booa[1] = false;
  if (!booa[0] || booa[1]) return 83;
  cha[1] = 'Z';
  if (cha[1] != 'Z') return 84;
  fla[1] = 1.5;
  dba[1] = 2.5D;
  if (fla[1] != 1.5 || dba[1] != 2.5D) return 85;
  f32a[1] = 1.25F32;
  if (f32a[1] != 1.25F32) return 86;
  lda[1] = 3.5LD;
  if (lda[1] != 3.5LD) return 87;
  long lv = 77L;
  pta[0] = &lv;
  pta[1] = null;
  if (pta[0] == null || *pta[0] != 77L || pta[1] != null) return 88;
  array[const long*, 2] cptrs;
  cptrs[0] = pta[0];
  cptrs[1] = null;
  if (cptrs[0] == null || *cptrs[0] != 77L || cptrs[1] != null) return 89;
  cola[1] = Color::Blue;
  if (cola[1] != Color::Blue) return 90;
  pairArr[0] = pairArr[1];
  if (pairArr[0].a != 0L || pairArr[0].b != 9L) return 91;
  tinyArr[0].a = (byte)1; tinyArr[0].b = (short)2; tinyArr[0].c = 3;
  tinyArr[1] = tinyArr[0];
  tinyArr[1].c = 9;
  if (tinyArr[0].c != 3 || tinyArr[1].c != 9) return 92;
  if ((long)tinyArr[1].a != 1L || (long)tinyArr[1].b != 2L) return 93;
  Bits bits;
  bits.whole = 0x1122334455667788L;
  unionArr[0] = bits;
  if (unionArr[0].whole != 0x1122334455667788L) return 94;
  if ((long)unionArr[0].first != 0x88L) return 95;
  unionArr[0].first = (byte)0xAA;
  if (unionArr[0].whole != 0x11223344556677AAL) return 96;
  nested[1][2] = 7;
  if (nested[1][2] != 7 || nested[0][2] != 0) return 97;

  /* length() and for-in (value copy; modifying the loop variable does not write back). */
  if (length(a) != 4 || length(nested) != 3) return 98;
  long sum = 0L;
  for (int v in a) {
    sum += (long)v;
    v = 999;
  }
  if (sum != 13L + 55L + 66L + 123L) return 99;
  if (a[0] != 13 || a[1] != 55 || a[2] != 66 || a[3] != 123) return 100;
  int existing = 0;
  long sum2 = 0L;
  for (existing in a) sum2 += (long)existing;
  if (sum2 != sum) return 101;
  int rowSum = 0;
  for (Vec row in nested) {
    rowSum += row[2];
    row[2] = 444;
  }
  if (rowSum != 7 || nested[1][2] != 7) return 102;
  long byteSum = 0L;
  for (var[byte] bv in ba) byteSum += (long)bv;
  if (byteSum != 204L) return 103;

  /* Value copies: init, assignment, arguments, returns, struct fields, collections. */
  Vec b = a;
  b[0] = 1000;
  if (a[0] != 13) return 104;
  b = a;
  b[1] = 1001;
  if (a[1] != 55) return 105;
  if (mutateVec(a) != 176L) return 106;
  if (a[0] != 13 || a[3] != 123) return 107;
  Vec made = makeVec();
  if (made[0] != 5 || made[3] != 8) return 108;
  made[0] = 500;
  Vec made2 = makeVec();
  if (made2[0] != 5) return 109;
  Vec echoed = echoVec(a);
  echoed[1] = 222;
  if (a[1] != 55) return 110;
  Boxed box = makeBox();
  if (box.v[0] != 5 || box.p.a != 1L || box.tiny[1].c != 3 || (long)box.tail != 4L) return 111;
  Boxed boxCopy = box;
  boxCopy.v[0] = 700;
  boxCopy.p.a = 701L;
  if (box.v[0] != 5 || box.p.a != 1L) return 112;
  if (sumBox(box) != 6L + 2L + 3L) return 113;
  if (box.v[0] != 5 || box.p.a != 1L) return 114;
  Boxed boxField;
  boxField.v = a;
  boxField.v[2] = 321;
  if (a[2] != 66 || boxField.v[2] != 321) return 115;
  long fieldSum = 0L;
  for (int fv in boxField.v) fieldSum += (long)fv;
  if (fieldSum != 13L + 55L + 321L + 123L) return 116;
  Pair p0; p0.a = 11L; p0.b = 22L;
  array[Pair, 2] parr;
  parr[0] = p0; parr[1].a = 33L; parr[1].b = 44L;
  Pair gp = firstIn[Pair](parr);
  if (gp.a != 11L || gp.b != 22L) return 117;
  Vec ev = echo[Vec](a);
  ev[0] = 900;
  if (a[0] != 13) return 118;
  array[Point, 2] pts;
  pts[1].x = 5; pts[1].y = 6;
  if (pts[1].x != 5 || pts[1].y != 6 || pts[0].x != 0) return 119;

  array[Vec] rows = new array[Vec](3);
  if (length(rows) != 3 || rows[0][0] != 0) return 120;
  rows[0] = a;
  rows[1][2] = 42;
  if (rows[0][2] != 66 || a[2] != 66) return 121;
  rows[0][0] = 701;
  if (a[0] != 13) return 122;
  a[0] = 14;
  if (rows[0][0] != 701) return 123;
  long rowsSum = 0L;
  for (Vec row in rows) {
    rowsSum += (long)row[2];
    row[2] = 800;
  }
  if (rowsSum != 66L + 42L + 0L) return 124;
  if (rows[0][2] != 66 || rows[1][2] != 42) return 125;
  list[Vec] lst = new list[Vec]();
  Vec pushVal = makeVec();
  lst.push(pushVal);
  pushVal[0] = 555;
  Vec popped = lst.pop();
  if (popped[0] != 5 || popped[3] != 8) return 126;
  popped[1] = 666;
  lst.push(popped);
  Vec popped2 = lst.pop();
  if (popped2[1] != 666) return 127;
  map[long, Vec] mp = new map[long, Vec]();
  mp.put(1L, a);
  Vec mv = mp.get(1L);
  mv[0] = 777;
  Vec mv2 = mp[1L];
  if (mv2[0] != 14 || a[0] != 14) return 128;

  /* Runtime bounds: out-of-range is failure code 1 (try / @Fails); valid edges succeed. */
  if ((long)arrayAt(a, 0L) != 14L || (long)arrayAt(a, 3L) != 123L) return 129;
  int caught = 0;
  try { arrayAt(a, 4L); } catch (fail e) { if (e.code != 1L) return 130; caught += 1; }
  try { arrayAt(a, -1L); } catch (fail e) { if (e.code != 1L) return 131; caught += 1; }
  try { long badv = (long)a[4L]; } catch (fail e) { if (e.code != 1L) return 132; caught += 1; }
  try { long badv = (long)a[-1L]; } catch (fail e) { if (e.code != 1L) return 133; caught += 1; }
  try { long badv = arrayAtWrap(a, 5L); } catch (fail e) { if (e.code != 1L) return 134; caught += 1; }
  if (caught != 5) return 135;
  return 0;
}
`;

const unhandledSource = `#VERSION 2
deRfun main(): int {
  array[int, 2] a;
  return a[2];
}
`;

const linkHeader = `deRfun sumVec(array[int, 3] v): long;
`;

const linkLibSource = `#VERSION 2
import arr_link;

export deRfun sumVec(array[int, 3] v): long {
  long total = 0L;
  for (int item in v) total += (long)item;
  return total;
}
`;

const linkMainSource = `#VERSION 2
import arr_link;

deRfun main(): int {
  array[int, 3] v;
  v[0] = 4; v[1] = 5; v[2] = 6;
  if (sumVec(v) != 15L) return 1;
  array[array[int, 3], 2] m;
  m[1] = v;
  if (sumVec(m[1]) != 15L) return 2;
  return 0;
}
`;

const negatives = [
  ["len-zero", "#VERSION 2\ndeRfun main(): int { array[int, 0] a; return 0; }\n", /array 长度必须是正整数常量/],
  ["len-negative", "#VERSION 2\ndeRfun main(): int { array[int, -2] a; return 0; }\n", /array 长度必须是正整数常量/],
  ["len-nonint", "#VERSION 2\ndeRfun main(): int { int n = 2; array[int, n] a; return 0; }\n", /array 长度必须是正整数常量/],
  ["len-multi", "#VERSION 2\ndeRfun main(): int { array[int, 2, 3] a; return 0; }\n", /array 只接受 array\[T\] 或 array\[T, N\]/],
  ["elem-string", "#VERSION 2\ndeRfun main(): int { array[string, 2] a; return 0; }\n", /定长数组的元素类型只接受/],
  ["elem-heap-array", "#VERSION 2\ndeRfun main(): int { array[array[int], 2] a; return 0; }\n", /定长数组的元素类型只接受/],
  ["elem-list", "#VERSION 2\ndeRfun main(): int { array[list[int], 2] a; return 0; }\n", /定长数组的元素类型只接受/],
  ["elem-span", "#VERSION 2\ndeRfun main(): int { array[span[int], 2] a; return 0; }\n", /定长数组的元素类型只接受/],
  ["elem-interface", "#VERSION 2\ninterface I { deRfun f(): long; }\ndeRfun main(): int { array[I, 2] a; return 0; }\n", /定长数组的元素类型只接受/],
  ["elem-fn", "#VERSION 2\ndeRfun main(): int { array[fn(long):long, 2] a; return 0; }\n", /定长数组的元素类型不能是函数指针或闭包/],
  ["elem-void", "#VERSION 2\ndeRfun main(): int { array[void, 2] a; return 0; }\n", /定长数组的元素类型不能是 void/],
  ["class-field", "#VERSION 2\nclass C { array[int, 2] a; }\ndeRfun main(): int { return 0; }\n", /类字段不能内嵌定长数组/],
  ["static-local", "#VERSION 2\ndeRfun main(): int { static array[int, 2] a; return 0; }\n", /定长数组不能是 static/],
  ["union-member", "#VERSION 2\nunion U { array[int, 2] a; }\ndeRfun main(): int { return 0; }\n", /union 成员不能是定长数组/],
  ["packed-field", "#VERSION 2\n@Packed struct S { array[byte, 2] a; }\ndeRfun main(): int { return 0; }\n", /packed 结构体不能内嵌定长数组/],
  ["const-local", "#VERSION 2\ndeRfun main(): int { const array[int, 2] a = 1; return 0; }\n", /定长数组不支持 const 变量/],
  ["new-fixed", "#VERSION 2\ndeRfun main(): int { array[int, 2] a = new array[int, 2](2); return 0; }\n", /定长数组是内联值类型，不能 new/],
  ["ptr-to-fixed", "#VERSION 2\ndeRfun main(): int { array[int, 2]* p = null; return 0; }\n", /定长数组是内联值类型，不能写 \*/],
  ["set-element", "#VERSION 2\ndeRfun main(): int { set[array[int, 2]] s = new set[array[int, 2]](); return 0; }\n", /set 的元素不能是定长数组/],
  ["map-key", "#VERSION 2\ndeRfun main(): int { map[array[int, 2], long] m = new map[array[int, 2], long](); return 0; }\n", /map 的键不能是定长数组/],
  ["span-element", "#VERSION 2\ndeRfun main(): int { span[array[int, 2]] s = span[array[int, 2]](0L, 1L); return 0; }\n", /span 的元素类型只接受/],
  ["member", "#VERSION 2\ndeRfun main(): int { array[int, 2] a; int x = a.length; return 0; }\n", /定长数组没有成员/],
  ["compare", "#VERSION 2\ndeRfun main(): int { array[int, 2] a; array[int, 2] b; if (a == b) return 1; return 0; }\n", /定长数组不能比较/],
  ["ternary", "#VERSION 2\ndeRfun main(): int { array[int, 2] a; array[int, 2] b; array[int, 2] c = true ? a : b; return 0; }\n", /三元表达式不能选定长数组值/],
  ["address-whole", "#VERSION 2\ndeRfun main(): int { array[int, 2] a; long* p = (long*)&a; return 0; }\n", /定长数组不能整体取址/],
  ["index-type", "#VERSION 2\ndeRfun main(): int { array[int, 2] a; long x = (long)a[1.5D]; return 0; }\n", /下标/],
  ["legacy-local", "#VERSION 2\ndeRfun main(): int { array[int, 2] a; return 0; }\n", /定长数组 array\[T, N\] 只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
  ["legacy-param", "#VERSION 2\ndeRfun f(array[int, 2] a): int { return 0; }\ndeRfun main(): int { return 0; }\n", /定长数组 array\[T, N\] 只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
  ["legacy-struct-field", "#VERSION 2\nstruct S { array[int, 2] a; }\ndeRfun main(): int { return 0; }\n", /定长数组 array\[T, N\] 只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
  ["legacy-sizeof", "#VERSION 2\ndeRfun main(): int { long n = sizeof(array[int, 2]); return 0; }\n", /定长数组 array\[T, N\] 只在 ZCP3\/ZBIN 后端支持/, ["--legacy"]],
];

try {
  /* Positive fixture + determinism + debug sidecar. */
  const first = compile(arraySource, ["-zbin", "-debug"], "inline-array-a");
  const second = compile(arraySource, ["-zbin", "-debug"], "inline-array-b");
  assert.deepEqual(fs.readFileSync(first.output), fs.readFileSync(second.output), "inline array binary deterministic");
  const debugText = fs.readFileSync(`${first.output}.debug`, "utf8");
  assert.ok(debugText.startsWith("obr-zbin-debug 1\n"), "inline array debug sidecar header");
  assert.ok(debugText.includes("main"), "inline array debug sidecar records main");
  assert.equal(executeZcp3(first.output, "inline array fixture"), 0n, "inline array fixture returns zero");

  /* -pie compatibility layout and driver kind. */
  const pie = compile(arraySource, ["-zbin", "-pie"], "inline-array-pie");
  assert.equal(executeZcp3(pie.output, "inline array -pie"), 0n, "inline array fixture works with -pie");
  const driver = compile(arraySource, ["-zbin", "-driver"], "inline-array-driver");
  assert.equal(fs.readFileSync(driver.output).subarray(0, 4).toString("ascii"), "ZBIN");
  assert.equal(fs.readFileSync(driver.output).readUInt16LE(6), 3, "inline array driver kind=3");

  /* Unhandled out-of-range follows the existing failure chain: halt with r0 = -1. */
  const unhandled = compile(unhandledSource, ["-zbin"], "inline-array-unhandled");
  const unhandledRun = runZcp3(unhandled.output);
  assert.equal(unhandledRun.result.kind, "halt", "unhandled out-of-range halts");
  assert.equal(BigInt.asIntN(64, unhandledRun.core.getRegister(0)), -1n, "unhandled out-of-range r0=-1");

  /* Object -> archive -> link across separate compilation units. */
  fs.writeFileSync(path.join(work, "arr_link.mr"), linkHeader, "utf8");
  compile(linkLibSource, ["-zbin", "-c"], "arr_link", 0, "arr_link.zlo");
  compile(linkMainSource, ["-zbin", "-c"], "arr_main", 0, "arr_main.zlo");
  const archiveResult = spawnSync(
    archiver,
    ["r", "arr_link.zla", "arr_link.zlo", "--zbin", "--sort", "name"],
    { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 },
  );
  assert.equal(archiveResult.status, 0, `obrar inline array archive: ${archiveResult.stderr}`);
  const archivePath = path.join(work, "arr_link.zla");
  assert.equal(fs.readFileSync(archivePath).subarray(0, 4).toString("ascii"), "ZBIN");
  const linkResult = spawnSync(
    linker,
    ["arr_main.zlo", path.basename(archivePath), "-zbin", "--entry", "main", "--stack", "65536", "-o", "inline-array-linked.zbin"],
    { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 },
  );
  assert.equal(
    linkResult.status,
    0,
    `obrld inline array archive failed: ${linkResult.stdout}\n${linkResult.stderr}`,
  );
  assert.equal(executeZcp3(path.join(work, "inline-array-linked.zbin"), "linked inline array"), 0n);

  /* Explicit diagnostics with locations; legacy rejections keep file:line. */
  for (const [name, source, pattern, extra = ["-zbin"]] of negatives) {
    const compiled = compile(source, extra, `inline-neg-${name}`, 1);
    const text = `${compiled.result.stdout}\n${compiled.result.stderr}`;
    assert.match(text, pattern, `${name}: diagnostic ${pattern}`);
    assert.match(text, /\.obr(?::\s*line\s*|:)\d+:/, `${name}: located diagnostic`);
  }

  console.log(
    `obr-inline-array: layout/strides, value semantics, elements, structs/collections, span/pointer interop, ` +
      `object/archive/link, debug/determinism and ${negatives.length} diagnostics ok`,
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
