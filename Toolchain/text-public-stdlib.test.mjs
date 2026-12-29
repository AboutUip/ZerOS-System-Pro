/**
 * Public text standard-library contract and native behavior regression:
 * - obr.text.escape/width are part of the home-free public contract;
 * - obr.text.number provides canonical-status integer/float parse/format;
 * - obr.text.bytes provides safe string <-> UTF-8/octet array conversion;
 * - production module sources compile through their manifests and run natively
 *   without window/home/ABI stubs.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const lib = path.join(repo, "Compiler/ObrCompiler/lib/obr");
const compiler = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const memoryDir = path.join(repo, "ZerOS-PRO/Hardware/Memory");
fs.mkdirSync(path.join(repo, "dev/tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev/tmp", "text-public-stdlib-"));

const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8").replace(/\r\n/gu, "\n");
const readLib = (rel) => read(path.join("Compiler/ObrCompiler/lib/obr", rel));
const codeOnly = (text) => text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/\/\/[^\n]*/gu, "");
const hasWord = (text, word) => new RegExp(`\\b${word}\\b`).test(text);

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const nativeFaultDetail = Run.Hardware.Cpu.nativeFaultDetail;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "text-public-native-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const runtime = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { runNative, fresh, nativeFaultDetail } = runtime;

try {
  /* Static public-contract checks for all new/contracted text modules. */
  const publicTextModules = [
    "text/escape",
    "text/width",
    "text/number",
    "text/bytes",
  ];
  for (const rel of publicTextModules) {
    const mr = readLib(`${rel}.mr`);
    const obr = readLib(`${rel}.obr`);
    const manifest = readLib(`${rel}.manifest`);
    for (const [name, source] of [["mr", mr], ["obr", obr]]) {
      const code = codeOnly(source);
      assert.equal(hasWord(code, "home"), false, `${rel}.${name} is home-free`);
      assert.equal(code.includes("obr::proc::"), false, `${rel}.${name} has no raw proc/window access`);
      assert.equal(code.includes("obr.sys.print"), false, `${rel}.${name} has no legacy print API`);
      assert.equal(code.includes("obr::sys::invoke("), false, `${rel}.${name} has no legacy syscall invoke`);
      assert.equal(/\benum\s+Status\b/.test(code), false, `${rel}.${name} reuses obr.sys.status`);
    }
    assert.ok(manifest.includes(`module obr.${rel.replace(/\//gu, ".")}`), `${rel}.manifest declares module`);
    assert.ok(/^impl \S+\.obr$/mu.test(manifest), `${rel}.manifest lists implementation`);
    assert.ok(manifest.includes("status.obr"), `${rel}.manifest links obr.sys.status`);
  }
  assert.ok(readLib("text/escape.mr").includes("deRfun parse(long addr, long count, long index, long* kind, long* value, long* next): void;"));
  assert.ok(readLib("text/escape.obr").includes("deRfun obr::escape::encode(long dest, long scalar): long"));
  assert.ok(readLib("text/width.mr").includes("deRfun scalar(long cp): long;"));
  assert.ok(readLib("text/width.obr").includes("deRfun obr::width::text(string text): long"));
  const numberMr = readLib("text/number.mr");
  const numberObr = readLib("text/number.obr");
  for (const declaration of [
    "const long AutoBase = 0L;",
    "const long MaxWidth = 4096L;",
    "struct IntegerStyle {",
    "@Fails deRfun parseInteger(string text, long base): long;",
    "@Fails deRfun parseDecimal(string text): long;",
    "@Fails deRfun parseFloat(string text): double;",
    "@Fails deRfun integer(long value, long base, long width, long fill, long align): string;",
    "@Fails deRfun format(long value, obr::number::IntegerStyle style): string;",
    "@Fails deRfun pad(string text, long width, long fill, long align): string;",
    "@Fails deRfun formatFloat(double value, long precision): string;",
  ]) {
    assert.ok(numberMr.includes(declaration), `number declares ${declaration}`);
  }
  for (const token of [
    "obr::status::Status::Invalid",
    "obr::status::Status::TooBig",
    "obr::text::from(out, total)",
    "obr::text::from(out, width)",
  ]) {
    assert.ok(numberObr.includes(token), `number uses ${token}`);
  }
  const bytesMr = readLib("text/bytes.mr");
  const bytesObr = readLib("text/bytes.obr");
  for (const declaration of [
    "const long MaxBytes = 262144L;",
    "@Fails deRfun size(string text): long;",
    "@Fails deRfun encode(string text): array[long];",
    "@Fails deRfun decode(array[long] value): string;",
    "@Fails deRfun toOctets(string text): array[long];",
    "@Fails deRfun fromOctets(array[long] value): string;",
  ]) {
    assert.ok(bytesMr.includes(declaration), `bytes declares ${declaration}`);
  }
  for (const token of [
    "obr::status::Status::Invalid",
    "obr::status::Status::TooBig",
    "unit < 0L || unit > 255L",
    "lead >= 194L && lead <= 223L",
    "obr::text::from(scalars, filled)",
  ]) {
    assert.ok(bytesObr.includes(token), `bytes uses ${token}`);
  }
  const contractTest = read("Toolchain/public-stdlib.test.mjs");
  for (const mod of ["text/escape", "text/width", "text/number", "text/bytes"]) {
    assert.ok(contractTest.includes("${lib}/" + mod), `public-stdlib contract lists ${mod}`);
  }

  /* Compile production modules through their manifests (no copied slices). */
  const probe = `#VERSION 2
import memory;
import obr.text.number;
import obr.text.bytes;
import obr.text.escape;
import obr.text.width;
import obr.sys.status;

struct Buf {
  long w0; long w1; long w2; long w3; long w4; long w5; long w6; long w7;
  long w8; long w9; long w10; long w11; long w12; long w13; long w14; long w15;
}

deRfun intError(string text, long base, long want): int {
  try {
    long value = obr::number::parseInteger(text, base)?;
    if (value == 1234567L) { return 3; }
    return 1;
  } catch (fail bad) {
    if (bad.code != want) { return 2; }
  }
  return 0;
}

deRfun floatError(string text, long want): int {
  try {
    double value = obr::number::parseFloat(text)?;
    if (value == 987654.0D) { return 3; }
    return 1;
  } catch (fail bad) {
    if (bad.code != want) { return 2; }
  }
  return 0;
}

deRfun bytesError(array[long] value, long want): int {
  try {
    string text = obr::bytes::decode(value)?;
    if (text != "") { return 3; }
    return 1;
  } catch (fail bad) {
    if (bad.code != want) { return 2; }
  }
  return 0;
}

deRfun cellError(long width, long fill, long align, long want): int {
  try {
    string text = obr::number::integer(1L, 10L, width, fill, align)?;
    if (text != "") { return 3; }
    return 1;
  } catch (fail bad) {
    if (bad.code != want) { return 2; }
  }
  return 0;
}

deRfun doubleFromBits(long raw): double {
  long slot = 0L;
  memory::store64(raw, (long)&slot);
  return memory::loadFloat64((long)&slot);
}

@Fails deRfun checkEscapeWidth(): int {
  if (obr::escape::valid(65L) != 1L || obr::escape::valid(55296L) != 0L
      || obr::escape::valid(1114111L) != 1L) { return 83; }
  if (obr::escape::utf8Len(233L) != 2L || obr::escape::utf8Len(20013L) != 3L) { return 84; }
  long packedScalar = obr::escape::utf8Pack(233L);
  if (packedScalar % 256L != 195L) { return 85; }
  if ((packedScalar / 256L) % 256L != 169L) { return 86; }
  Buf buffer;
  long space = (long)&buffer;
  memory::storeOctet(97L, space + 0L * 8L);
  memory::storeOctet(92L, space + 1L * 8L);
  memory::storeOctet(110L, space + 2L * 8L);
  memory::storeOctet(92L, space + 3L * 8L);
  memory::storeOctet(120L, space + 4L * 8L);
  memory::storeOctet(52L, space + 5L * 8L);
  memory::storeOctet(49L, space + 6L * 8L);
  long kind = 0L;
  long value = 0L;
  long next = 0L;
  obr::escape::parse(space, 7L, 0L, &kind, &value, &next);
  if (kind != EscKindChar || value != 97L || next != 1L) { return 87; }
  obr::escape::parse(space, 7L, 1L, &kind, &value, &next);
  if (kind != EscKindByte || value != 10L || next != 3L) { return 88; }
  obr::escape::parse(space, 7L, 3L, &kind, &value, &next);
  if (kind != EscKindByte || value != 65L || next != 7L) { return 89; }
  if (obr::escape::encode(space, 233L) != 2L) { return 90; }
  long firstByte = memory::loadOctet(space + 0L * 8L);
  if (firstByte < 0L) { firstByte = firstByte + 256L; }
  if (firstByte != 195L) { return 91; }
  long secondByte = memory::loadOctet(space + 1L * 8L);
  if (secondByte < 0L) { secondByte = secondByte + 256L; }
  if (secondByte != 169L) { return 92; }
  if (obr::width::scalar(65L) != 1L) { return 93; }
  if (obr::width::scalar(0L) != 0L) { return 96; }
  if (obr::width::scalar(20013L) != 2L) { return 97; }
  if (obr::width::scalar(0x301L) != 0L) { return 98; }
  if (obr::width::tab(0L) != 8L) { return 99; }
  if (obr::width::tab(8L) != 16L) { return 100; }
  if (obr::width::tab(-1L) != 0L) { return 101; }
  if (obr::width::text("a中") != 3L) { return 102; }
  return 0;
}

@Fails deRfun checkInteger(): int {
    /* Integer parsing: bases, prefixes, full signed range, canonical failures. */
    if ((obr::number::parseDecimal("42")?) != 42L) { return 1; }
    if ((obr::number::parseDecimal("-9223372036854775808")?) != 0L - 9223372036854775807L - 1L) { return 2; }
    if ((obr::number::parseDecimal("9223372036854775807")?) != 9223372036854775807L) { return 3; }
    if ((obr::number::parseInteger("0x10", 0L)?) != 16L) { return 4; }
    if ((obr::number::parseInteger("010", 0L)?) != 8L) { return 5; }
    if ((obr::number::parseInteger("0", 0L)?) != 0L) { return 6; }
    if ((obr::number::parseInteger("-0XfF", 0L)?) != 0L - 255L) { return 7; }
    if ((obr::number::parseInteger("0xff", 16L)?) != 255L) { return 8; }
    if ((obr::number::parseInteger("z", 36L)?) != 35L) { return 9; }
    if ((obr::number::parseInteger("1010", 2L)?) != 10L) { return 10; }
    if (intError("", 10L, -22L) != 0) { return 11; }
    if (intError("+", 10L, -22L) != 0) { return 12; }
    if (intError("09", 0L, -22L) != 0) { return 13; }
    if (intError("0x", 0L, -22L) != 0) { return 14; }
    if (intError("1_0", 10L, -22L) != 0) { return 15; }
    if (intError("1.2", 10L, -22L) != 0) { return 16; }
    if (intError(" 1", 10L, -22L) != 0) { return 17; }
    if (intError("1", 1L, -22L) != 0) { return 18; }
    if (intError("9223372036854775808", 10L, -7L) != 0) { return 19; }
    if (intError("-9223372036854775809", 10L, -7L) != 0) { return 20; }

    /* Integer formatting: base/width/align/fill/min long/style. */
    string text = obr::number::integer(42L, 10L, 0L, 32L, 0L)?;
    if (text != "42") { return 21; }
    text = obr::number::integer(0L - 255L, 16L, 4L, 48L, 0L)?;
    if (text != "-0ff") { return 22; }
    text = obr::number::integer(0L - 42L, 10L, 5L, 32L, 0L)?;
    if (text != "  -42") { return 23; }
    text = obr::number::integer(7L, 10L, 4L, 46L, 1L)?;
    if (text != "7...") { return 24; }
    text = obr::number::integer(10L, 2L, 8L, 48L, 0L)?;
    if (text != "00001010") { return 25; }
    text = obr::number::integer(1234L, 36L, 0L, 32L, 0L)?;
    if (text != "ya") { return 26; }
    text = obr::number::integer(0L - 9223372036854775807L - 1L, 10L, 0L, 32L, 0L)?;
    if (text != "-9223372036854775808") { return 27; }
    text = obr::number::integer(0L - 1L, 16L, 0L, 32L, 0L)?;
    if (text != "-1") { return 28; }

    obr::number::IntegerStyle style = obr::number::style(16L);
    style.width = 8L;
    style.fill = 48L;
    style.upper = 1L;
    style.sign = obr::number::SignPlus;
    style.prefix = 1L;
    text = obr::number::format(48879L, style)?;
    if (text != "+0X0BEEF") { return 29; }
    style = obr::number::style(10L);
    style.precision = 4L;
    text = obr::number::format(42L, style)?;
    if (text != "0042") { return 30; }
    style.precision = 0L;
    text = obr::number::format(0L, style)?;
    if (text != "") { return 31; }
    style = obr::number::style(8L);
    style.prefix = 1L;
    text = obr::number::format(8L, style)?;
    if (text != "010") { return 32; }
    style = obr::number::style(16L);
    style.prefix = 1L;
    style.magnitude = 1L;
    text = obr::number::format(0L - 9223372036854775807L - 1L, style)?;
    if (text != "0x8000000000000000") { return 33; }
    style = obr::number::style(10L);
    style.magnitude = 1L;
    text = obr::number::format(0L - 1L, style)?;
    if (text != "1") { return 34; }
    if (cellError(4097L, 32L, 0L, -22L) != 0) { return 35; }
    if (cellError(-1L, 32L, 0L, -22L) != 0) { return 36; }
    if (cellError(10L, 256L, 0L, -22L) != 0) { return 37; }
    if (cellError(10L, 32L, 2L, -22L) != 0) { return 38; }
    text = obr::number::pad("hi", 5L, 46L, 0L)?;
    if (text != "...hi") { return 39; }
    text = obr::number::pad("hi", 5L, 46L, 1L)?;
    if (text != "hi...") { return 40; }
    text = obr::number::pad("hello", 3L, 46L, 0L)?;
    if (text != "hello") { return 41; }
    return 0;
}

@Fails deRfun checkFloat(): int {
    string text = "";
    /* Basic decimal float parse/format, rounding, signed zero, inf/nan. */
    double number = obr::number::parseFloat("3.14")?;
    text = obr::number::formatFloat(number, 2L)?;
    if (text != "3.14") { return 42; }
    number = obr::number::parseFloat("-12.5")?;
    text = obr::number::formatFloat(number, 2L)?;
    if (text != "-12.50") { return 43; }
    number = obr::number::parseFloat("1.2e3")?;
    if (number != 1200.0D) { return 44; }
    number = obr::number::parseFloat(".5")?;
    if (number != 0.5D) { return 45; }
    number = obr::number::parseFloat("5.")?;
    if (number != 5.0D) { return 46; }
    text = obr::number::formatFloat(1.25D, 1L)?;
    if (text != "1.3") { return 47; }
    text = obr::number::formatFloat(9.99D, 1L)?;
    if (text != "10.0") { return 48; }
    text = obr::number::formatFloat(0.999D, 2L)?;
    if (text != "1.00") { return 49; }
    text = obr::number::formatFloat(0.009D, 2L)?;
    if (text != "0.01") { return 50; }
    text = obr::number::formatFloat(0.001D, 2L)?;
    if (text != "0.00") { return 51; }
    text = obr::number::formatFloat(12345.678D, 2L)?;
    if (text != "12345.68") { return 52; }
    number = obr::number::parseFloat("1e20")?;
    text = obr::number::formatFloat(number, 0L)?;
    if (text != "100000000000000000000") { return 53; }
    text = obr::number::formatFloat(0.0D, 2L)?;
    if (text != "0.00") { return 54; }
    double negZero = obr::number::parseFloat("-0.0")?;
    text = obr::number::formatFloat(negZero, 2L)?;
    if (text != "-0.00") { return 55; }
    double inf = doubleFromBits(9218868437227405312L);
    if ((obr::number::formatFloat(inf, 2L)?) != "inf") { return 56; }
    double negInf = doubleFromBits(-4503599627370496L);
    if ((obr::number::formatFloat(negInf, 2L)?) != "-inf") { return 57; }
    double nanValue = doubleFromBits(9221120237041090560L);
    if ((obr::number::formatFloat(nanValue, 2L)?) != "nan") { return 58; }
    if (floatError("", -22L) != 0) { return 59; }
    if (floatError(".", -22L) != 0) { return 60; }
    if (floatError("1e", -22L) != 0) { return 61; }
    if (floatError("1e+", -22L) != 0) { return 62; }
    if (floatError(" 1", -22L) != 0) { return 63; }
    if (floatError("1.2.3", -22L) != 0) { return 64; }
    if (floatError("1e400", -7L) != 0) { return 65; }
    try {
      text = obr::number::formatFloat(1.0D, 1001L)?;
      return 66;
    } catch (fail bad) {
      if (bad.code != -22L) { return 67; }
    }
    return 0;
}

@Fails deRfun checkBytes(): int {
    /* Safe string <-> UTF-8/octet arrays and malformed input rejection. */
    if ((obr::bytes::size("hé")?) != 3L) { return 68; }
    array[long] packed = obr::bytes::encode("hé")?;
    if (length(packed) != 3) { return 69; }
    if (packed[0] != 104L || packed[1] != 195L || packed[2] != 169L) { return 70; }
    if ((obr::bytes::decode(packed)?) != "hé") { return 71; }
    string rawText = obr::bytes::fromOctets(packed)?;
    array[long] round = obr::bytes::toOctets(rawText)?;
    if (length(round) != 3 || round[0] != 104L || round[1] != 195L || round[2] != 169L) { return 72; }
    array[long] raw = obr::bytes::toOctets("hé")?;
    if (length(raw) != 2 || raw[0] != 104L || raw[1] != 233L) { return 73; }
    if ((obr::bytes::fromOctets(raw)?) != "hé") { return 74; }
    try {
      string invalidUtf8 = obr::bytes::decode(raw)?;
      if (invalidUtf8 != "") { return 75; }
      return 175;
    } catch (fail badDecode) {
      if (badDecode.code != -22L) { return 176; }
    }
    array[long] bad = new array[long](2);
    bad[0] = 192L;
    bad[1] = 128L;
    if (bytesError(bad, -22L) != 0) { return 77; }
    bad = new array[long](3);
    bad[0] = 237L;
    bad[1] = 160L;
    bad[2] = 128L;
    if (bytesError(bad, -22L) != 0) { return 78; }
    bad = new array[long](2);
    bad[0] = 226L;
    bad[1] = 130L;
    if (bytesError(bad, -22L) != 0) { return 79; }
    bad = new array[long](1);
    bad[0] = 256L;
    if (bytesError(bad, -22L) != 0) { return 80; }
    try {
      array[long] unused = obr::bytes::toOctets("€")?;
      return 81;
    } catch (fail badBytes) {
      if (badBytes.code != -22L) { return 82; }
    }
    return 0;
}

__PROBE_MAIN__
`;
  const probeCases = [
    ["integer", "int code = checkInteger()?; return code;"],
    ["float", "int code = checkFloat()?; return code;"],
    ["bytes", "int code = checkBytes()?; return code;"],
    ["escape-width", "int code = checkEscapeWidth()?; return code;"],
  ];
  for (const [name, body] of probeCases) {
    const main = `deRfun main(): int {
  try {
    ${body}
  } catch (fail unexpected) {
    return 200;
  }
}`;
    const source = probe.replace("__PROBE_MAIN__", main);
    const input = path.join(work, `text-public-probe-${name}.obr`);
    const output = path.join(work, `text-public-probe-${name}`);
    fs.writeFileSync(input, source, "utf8");
    const compiled = spawnSync(compiler, [
      input, "--legacy", "-zap", "-slot", "0", "-I", memoryDir, "-o", output,
    ], { encoding: "utf8", timeout: 120000, windowsHide: true });
    assert.equal(compiled.status, 0, `${name} probe compile failed: ${compiled.stderr || compiled.stdout}`);
    const image = fs.readFileSync(output);
    assert.equal(image.subarray(0, 4).toString("ascii"), "ZNB1", `${name} probe uses native image`);
    const memory = new Uint8Array(32 * 1024 * 1024);
    memory.set(image, 0);
    const result = runNative(fresh(96n), {
      limitBit: BigInt(memory.length) * 8n,
      load: (bit) => memory[Number(bit / 8n)] ?? 0,
      store: (bit, value) => { memory[Number(bit / 8n)] = value & 255; },
    }, 80_000_000);
    assert.equal(result.kind, "halt", `${name} probe: ${nativeFaultDetail?.() ?? "native fault"}`);
    const code = BigInt.asIntN(64, result.state.reg[0]);
    assert.equal(code, 0n, `${name} public probe exit code ${code}`);
  }
  console.log("text-public-stdlib: escape/width contract, integer/float parse+format and safe byte arrays ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
