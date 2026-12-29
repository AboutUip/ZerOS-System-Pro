/**
 * Home-free calendar and TZif timezone library regressions.
 *
 * The public modules are compiled as part of a native fixture with a recording
 * stream double. Real IANA TZif files from Resource/TimeZone/zoneinfo are
 * loaded into the executor memory and served through /usr/share/zoneinfo paths,
 * so both v2/v3 transition tables and POSIX footer rules are checked against an
 * independent JavaScript reference. A small manifest-linked guest compile
 * probe checks module discovery and complete manifest dependencies.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const libRoot = path.join(repo, "Compiler/ObrCompiler/lib");
const lib = path.join(libRoot, "obr");
const compiler = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const memoryDir = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const motherboardDir = path.join(repo, "ZerOS-PRO/Hardware/Motherboard");
const zoneRoot = path.join(repo, "ZerOS-PRO/Resource/TimeZone/zoneinfo");
const work = path.join(repo, "dev/tmp", `time-calendar-zone-${String(process.pid)}`);
fs.mkdirSync(work, { recursive: true });

const read = (file) => fs.readFileSync(file, "utf8").replace(/\r\n/gu, "\n");
const codeOnly = (text) => text.replace(/\/\*[\s\S]*?\*\//gu, "");
const hasWord = (text, word) => new RegExp(`\\b${word}\\b`).test(text);
const withoutImports = (text) => text.split("\n").filter((line) => !/^import\s/u.test(line.trim())).join("\n");
const fixtureBody = (text) => withoutImports(text).replace(/^#VERSION 2\s*/u, "");

/* ---------- independent JavaScript calendar reference ---------- */
const isLeapRef = (year) => year % 400 === 0 || (year % 4 === 0 && year % 100 !== 0);
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const daysInMonthRef = (year, month) => {
  if (month < 1 || month > 12) return 0;
  if (month === 2) return isLeapRef(year) ? 29 : 28;
  return MONTH_DAYS[month - 1];
};
const floorDivRef = (a, b) => Math.floor(a / b);
const mod7Ref = (value) => ((value % 7) + 7) % 7;
const daysFromCivilRef = (year, month, day) => {
  let y = year;
  if (month <= 2) y -= 1;
  const era = floorDivRef(y, 400);
  const yoe = y - era * 400;
  const mp = month > 2 ? month - 3 : month + 9;
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
};
const civilFromDaysRef = (days) => {
  const z = days + 719468;
  const era = floorDivRef(z, 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const year = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp >= 10 ? mp - 9 : mp + 3;
  return { year: month <= 2 ? year + 1 : year, month, day };
};
const yeardayRef = (year, month, day) => {
  let total = day - 1;
  for (let m = 1; m < month; m += 1) total += daysInMonthRef(year, m);
  return total;
};
const fromMsRef = (ms) => {
  const days = floorDivRef(ms, 86400000);
  const tod = ms - days * 86400000;
  const civil = civilFromDaysRef(days);
  const second = Math.floor(tod / 1000);
  return {
    year: civil.year,
    month: civil.month,
    day: civil.day,
    hour: Math.floor(second / 3600),
    minute: Math.floor((second % 3600) / 60),
    second: second % 60,
    millisecond: tod % 1000,
    weekday: mod7Ref(days + 4),
    yearday: yeardayRef(civil.year, civil.month, civil.day),
  };
};
const toSecondsRef = (parts) => daysFromCivilRef(parts.year, parts.month, parts.day) * 86400
  + parts.hour * 3600 + parts.minute * 60 + parts.second;
const toMsRef = (parts) => daysFromCivilRef(parts.year, parts.month, parts.day) * 86400000
  + parts.hour * 3600000 + parts.minute * 60000 + parts.second * 1000 + parts.millisecond;

/* ---------- independent JavaScript TZif reference ---------- */
const parseTzifRef = (bytes) => {
  assert.equal(bytes.subarray(0, 4).toString("ascii"), "TZif");
  const mark = bytes[4];
  const version = mark === 0 ? 1 : mark === 0x32 ? 2 : mark === 0x33 ? 3 : 0;
  assert.ok(version >= 1, "fixture uses supported TZif version");
  const counts = (offset) => ({
    gmt: bytes.readUInt32BE(offset + 20),
    std: bytes.readUInt32BE(offset + 24),
    leap: bytes.readUInt32BE(offset + 28),
    times: bytes.readUInt32BE(offset + 32),
    types: bytes.readUInt32BE(offset + 36),
    chars: bytes.readUInt32BE(offset + 40),
  });
  let countsNow = counts(0);
  let header = 0;
  let width = 4;
  let leapWidth = 8;
  if (version >= 2) {
    const firstSize = 44 + countsNow.times * 4 + countsNow.times + countsNow.types * 6
      + countsNow.chars + countsNow.leap * 8 + countsNow.std + countsNow.gmt;
    header = firstSize;
    countsNow = counts(header);
    width = 8;
    leapWidth = 12;
  }
  const block = header + 44;
  const timeAt = block;
  const indexAt = timeAt + countsNow.times * width;
  const typeAt = indexAt + countsNow.times;
  const abbrAt = typeAt + countsNow.types * 6;
  const end = abbrAt + countsNow.chars + countsNow.leap * leapWidth + countsNow.std + countsNow.gmt;
  const transitions = [];
  for (let i = 0; i < countsNow.times; i += 1) {
    const at = timeAt + i * width;
    const when = width === 8 ? Number(bytes.readBigInt64BE(at)) : bytes.readInt32BE(at);
    transitions.push({ at: when, type: bytes[indexAt + i] });
  }
  const types = [];
  for (let i = 0; i < countsNow.types; i += 1) {
    const at = typeAt + i * 6;
    const offset = bytes.readInt32BE(at);
    const isDst = bytes[at + 4] !== 0 ? 1 : 0;
    const abbrIndex = bytes[at + 5];
    const nameStart = abbrAt + abbrIndex;
    const nameEnd = bytes.indexOf(0, nameStart);
    assert.ok(nameEnd >= nameStart && nameEnd < abbrAt + countsNow.chars, "TZif abbreviation terminator");
    types.push({ offset, isDst, abbreviation: bytes.subarray(nameStart, nameEnd).toString("ascii") });
  }
  let footer = "";
  if (version >= 2 && end < bytes.length) {
    assert.equal(bytes[end], 10, "TZif footer starts with newline");
    const footerEnd = bytes.indexOf(10, end + 1);
    assert.ok(footerEnd > end + 1, "TZif footer ends with newline");
    footer = bytes.subarray(end + 1, footerEnd).toString("ascii");
  }
  return { version, transitions, types, footer, length: bytes.length };
};

const posixRef = (spec) => {
  let at = 0;
  const fail = () => { throw new Error(`bad POSIX TZ ${spec}`); };
  const parseName = () => {
    if (spec[at] === "<") {
      const end = spec.indexOf(">", at + 1);
      if (end < 0 || end === at + 1) fail();
      const name = spec.slice(at + 1, end);
      at = end + 1;
      return name;
    }
    const match = /^[A-Za-z]{3,}/u.exec(spec.slice(at));
    if (!match) fail();
    at += match[0].length;
    return match[0];
  };
  const parseNumber = (digits, limit) => {
    const match = new RegExp(`^\\d{1,${String(digits)}}`, "u").exec(spec.slice(at));
    if (!match) fail();
    const value = Number(match[0]);
    if (value > limit) fail();
    at += match[0].length;
    return value;
  };
  const parseOffset = () => {
    let sign = 1;
    if (spec[at] === "+") at += 1;
    else if (spec[at] === "-") { sign = -1; at += 1; }
    const hours = parseNumber(3, 167);
    let minutes = 0;
    let seconds = 0;
    if (spec[at] === ":") {
      at += 1;
      minutes = parseNumber(2, 59);
      if (spec[at] === ":") {
        at += 1;
        seconds = parseNumber(2, 59);
      }
    }
    return sign * (hours * 3600 + minutes * 60 + seconds);
  };
  const parseRule = () => {
    let kind;
    let month = 0;
    let week = 0;
    let day = 0;
    if (spec[at] === "M") {
      at += 1;
      kind = 0;
      month = parseNumber(2, 12);
      if (spec[at] !== ".") fail();
      at += 1;
      week = parseNumber(1, 5);
      if (spec[at] !== ".") fail();
      at += 1;
      day = parseNumber(1, 6);
    } else if (spec[at] === "J") {
      at += 1;
      kind = 1;
      day = parseNumber(3, 365);
      if (day < 1) fail();
    } else {
      kind = 2;
      day = parseNumber(3, 365);
    }
    let time = 7200;
    let mode = "w";
    if (spec[at] === "/") {
      at += 1;
      let sign = 1;
      if (spec[at] === "+") at += 1;
      else if (spec[at] === "-") { sign = -1; at += 1; }
      const hours = parseNumber(3, 167);
      let minutes = 0;
      let seconds = 0;
      if (spec[at] === ":") {
        at += 1;
        minutes = parseNumber(2, 59);
        if (spec[at] === ":") {
          at += 1;
          seconds = parseNumber(2, 59);
        }
      }
      time = sign * (hours * 3600 + minutes * 60 + seconds);
      if (/[wsugz]/u.test(spec[at] ?? "")) {
        mode = spec[at];
        at += 1;
      }
    }
    return { kind, month, week, day, time, mode };
  };
  const stdName = parseName();
  const stdPosix = parseOffset();
  const std = { offset: stdPosix === 0 ? 0 : -stdPosix, isDst: 0, abbreviation: stdName };
  if (at >= spec.length) return { std, dst: null };
  const dstName = parseName();
  let dstPosix = stdPosix - 3600;
  if (at < spec.length && spec[at] !== ",") dstPosix = parseOffset();
  if (spec[at] !== ",") fail();
  at += 1;
  const dst = { offset: dstPosix === 0 ? 0 : -dstPosix, isDst: 1, abbreviation: dstName };
  const start = parseRule();
  if (spec[at] !== ",") fail();
  at += 1;
  const end = parseRule();
  if (at !== spec.length) fail();
  return { std, dst, start, end };
};
const ruleLocalSecondsRef = (rule, year) => {
  let days;
  if (rule.kind === 0) {
    const firstWeekday = mod7Ref(daysFromCivilRef(year, rule.month, 1) + 4);
    let dayOfMonth = 1 + mod7Ref(rule.day - firstWeekday) + (rule.week - 1) * 7;
    const length = daysInMonthRef(year, rule.month);
    if (dayOfMonth > length) dayOfMonth -= 7;
    days = daysFromCivilRef(year, rule.month, dayOfMonth);
  } else if (rule.kind === 1) {
    const yday = rule.day - 1 + (isLeapRef(year) && rule.day >= 60 ? 1 : 0);
    days = daysFromCivilRef(year, 1, 1) + yday;
  } else {
    days = daysFromCivilRef(year, 1, 1) + rule.day;
  }
  return days * 86400 + rule.time;
};
const resolvePosixRef = (parsed, seconds) => {
  if (!parsed.dst) return parsed.std;
  const year = civilFromDaysRef(floorDivRef(seconds + parsed.std.offset, 86400)).year;
  const startLocal = ruleLocalSecondsRef(parsed.start, year);
  const endLocal = ruleLocalSecondsRef(parsed.end, year);
  const utcMode = (mode) => mode === "u" || mode === "g" || mode === "z";
  const startOffset = utcMode(parsed.start.mode) ? 0 : parsed.std.offset;
  const endOffset = utcMode(parsed.end.mode) ? 0 : parsed.end.mode === "s" ? parsed.std.offset : parsed.dst.offset;
  const startUtc = startLocal - startOffset;
  const endUtc = endLocal - endOffset;
  const active = startUtc < endUtc
    ? seconds >= startUtc && seconds < endUtc
    : seconds >= startUtc || seconds < endUtc;
  return active ? parsed.dst : parsed.std;
};
const queryTzifRef = (tz, seconds) => {
  if (tz.transitions.length === 0) {
    return tz.footer ? resolvePosixRef(posixRef(tz.footer), seconds) : tz.types[0];
  }
  const last = tz.transitions[tz.transitions.length - 1];
  if (seconds > last.at) {
    return tz.footer ? resolvePosixRef(posixRef(tz.footer), seconds) : tz.types[last.type];
  }
  let low = 0;
  let high = tz.transitions.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (tz.transitions[middle].at <= seconds) low = middle + 1;
    else high = middle;
  }
  const typeIndex = low === 0 ? 0 : tz.transitions[low - 1].type;
  return tz.types[typeIndex];
};

/* ---------- zone files and reference sanity ---------- */
const makeFooterOnlyTzif = (footer) => {
  const header = () => {
    const out = Buffer.alloc(44);
    out.write("TZif", 0, "ascii");
    out[4] = 0x32;
    out.writeUInt32BE(0, 20);
    out.writeUInt32BE(0, 24);
    out.writeUInt32BE(0, 28);
    out.writeUInt32BE(0, 32);
    out.writeUInt32BE(1, 36);
    out.writeUInt32BE(4, 40);
    return out;
  };
  const block = Buffer.alloc(10);
  block.writeInt32BE(0, 0);
  block[4] = 0;
  block[5] = 0;
  block.write("UTC\0", 6, "ascii");
  return Buffer.concat([header(), block, header(), block, Buffer.from(`\n${footer}\n`, "ascii")]);
};
const makeV1Tzif = () => {
  const out = Buffer.alloc(74);
  out.write("TZif", 0, "ascii");
  out[4] = 0;
  out.writeUInt32BE(0, 20);
  out.writeUInt32BE(0, 24);
  out.writeUInt32BE(0, 28);
  out.writeUInt32BE(2, 32);
  out.writeUInt32BE(2, 36);
  out.writeUInt32BE(8, 40);
  out.writeInt32BE(1000, 44);
  out.writeInt32BE(2000, 48);
  out[52] = 0;
  out[53] = 1;
  out.writeInt32BE(0, 54);
  out[58] = 0;
  out[59] = 0;
  out.writeInt32BE(3600, 60);
  out[64] = 1;
  out[65] = 4;
  out.write("STD\0DST\0", 66, "ascii");
  return out;
};
const realZoneNames = [
  "UTC",
  "Asia/Shanghai",
  "America/New_York",
  "Europe/London",
  "Australia/Sydney",
  "America/Nuuk",
  "Australia/Lord_Howe",
  "Asia/Gaza",
  "America/St_Johns",
  "Asia/Kolkata",
  "Pacific/Chatham",
  "Africa/Casablanca",
];
const syntheticZones = new Map([
  ["Test/JDays", makeFooterOnlyTzif("STD5DST,J60/0,J300/0")],
  ["Test/NDays", makeFooterOnlyTzif("STD5DST,59/0,300/0")],
  ["Test/Suffix", makeFooterOnlyTzif("AAA0BBB,M3.1.0/0s,M11.1.0/0u")],
  ["Test/V1", makeV1Tzif()],
]);
const zoneNames = [...realZoneNames, ...syntheticZones.keys()];
const zoneData = new Map();
for (const name of realZoneNames) {
  const bytes = fs.readFileSync(path.join(zoneRoot, name));
  zoneData.set(name, { bytes, ref: parseTzifRef(bytes) });
}
for (const [name, bytes] of syntheticZones) {
  zoneData.set(name, { bytes, ref: parseTzifRef(bytes) });
}
const ny = zoneData.get("America/New_York").ref;
assert.equal(queryTzifRef(ny, Date.UTC(2024, 0, 15, 12) / 1000).offset, -18000);
assert.equal(queryTzifRef(ny, Date.UTC(2024, 6, 15, 12) / 1000).offset, -14400);
assert.equal(queryTzifRef(ny, Date.UTC(2050, 6, 15, 12) / 1000).offset, -14400);
assert.equal(queryTzifRef(zoneData.get("Asia/Shanghai").ref, 0).offset, 28800);
assert.equal(queryTzifRef(zoneData.get("Australia/Sydney").ref, Date.UTC(2050, 0, 15, 12) / 1000).offset, 39600);
assert.equal(queryTzifRef(zoneData.get("Australia/Sydney").ref, Date.UTC(2050, 6, 15, 12) / 1000).offset, 36000);
assert.equal(queryTzifRef(zoneData.get("Asia/Gaza").ref, Date.UTC(2050, 6, 15, 12) / 1000).offset, 10800);
assert.equal(queryTzifRef(zoneData.get("Pacific/Chatham").ref, Date.UTC(2050, 0, 15, 12) / 1000).offset, 49500);
assert.equal(queryTzifRef(zoneData.get("America/St_Johns").ref, Date.UTC(2050, 6, 15, 12) / 1000).offset, -9000);
assert.equal(queryTzifRef(zoneData.get("America/Nuuk").ref, Date.UTC(2050, 0, 15, 12) / 1000).offset, -7200);
assert.equal(queryTzifRef(zoneData.get("America/Nuuk").ref, Date.UTC(2050, 6, 15, 12) / 1000).offset, -3600);
assert.equal(queryTzifRef(zoneData.get("Australia/Lord_Howe").ref, Date.UTC(2050, 0, 15, 12) / 1000).offset, 39600);
assert.equal(queryTzifRef(zoneData.get("Australia/Lord_Howe").ref, Date.UTC(2050, 6, 15, 12) / 1000).offset, 37800);
assert.equal(queryTzifRef(zoneData.get("Test/JDays").ref, Date.UTC(2024, 2, 1, 4, 59, 59) / 1000).offset, -18000);
assert.equal(queryTzifRef(zoneData.get("Test/JDays").ref, Date.UTC(2024, 2, 1, 5, 0, 0) / 1000).offset, -14400);
assert.equal(queryTzifRef(zoneData.get("Test/JDays").ref, Date.UTC(2024, 9, 27, 3, 59, 59) / 1000).offset, -14400);
assert.equal(queryTzifRef(zoneData.get("Test/JDays").ref, Date.UTC(2024, 9, 27, 4, 0, 0) / 1000).offset, -18000);
assert.equal(queryTzifRef(zoneData.get("Test/NDays").ref, Date.UTC(2024, 1, 29, 4, 59, 59) / 1000).offset, -18000);
assert.equal(queryTzifRef(zoneData.get("Test/NDays").ref, Date.UTC(2024, 1, 29, 5, 0, 0) / 1000).offset, -14400);
assert.equal(queryTzifRef(zoneData.get("Test/NDays").ref, Date.UTC(2025, 1, 28, 4, 59, 59) / 1000).offset, -18000);
assert.equal(queryTzifRef(zoneData.get("Test/Suffix").ref, Date.UTC(2024, 2, 3, 0, 0, 0) / 1000 - 1).offset, 0);
assert.equal(queryTzifRef(zoneData.get("Test/Suffix").ref, Date.UTC(2024, 2, 3, 0, 0, 0) / 1000).offset, 3600);
assert.equal(queryTzifRef(zoneData.get("Test/Suffix").ref, Date.UTC(2024, 10, 3, 0, 0, 0) / 1000 - 1).offset, 3600);
assert.equal(queryTzifRef(zoneData.get("Test/Suffix").ref, Date.UTC(2024, 10, 3, 0, 0, 0) / 1000).offset, 0);
assert.equal(zoneData.get("Test/V1").ref.version, 1);
assert.equal(queryTzifRef(zoneData.get("Test/V1").ref, 999).offset, 0);
assert.equal(queryTzifRef(zoneData.get("Test/V1").ref, 1500).abbreviation, "STD");
assert.equal(queryTzifRef(zoneData.get("Test/V1").ref, 2000).offset, 3600);
assert.equal(queryTzifRef(zoneData.get("Test/V1").ref, 2000).isDst, 1);
assert.equal(queryTzifRef(zoneData.get("Test/V1").ref, 2000).abbreviation, "DST");

/* ---------- library source and manifest checks ---------- */
const calendarMr = read(path.join(lib, "time/calendar.mr"));
const calendarObr = read(path.join(lib, "time/calendar.obr"));
const zoneMr = read(path.join(lib, "time/zone.mr"));
const zoneObr = read(path.join(lib, "time/zone.obr"));
const calendarManifest = read(path.join(lib, "time/calendar.manifest"));
const zoneManifest = read(path.join(lib, "time/zone.manifest"));
for (const [rel, source] of [
  ["time/calendar.mr", calendarMr],
  ["time/calendar.obr", calendarObr],
  ["time/zone.mr", zoneMr],
  ["time/zone.obr", zoneObr],
]) {
  const code = codeOnly(source);
  assert.equal(hasWord(code, "home"), false, `${rel} stays home-free`);
  assert.equal(code.includes("obr::proc::"), false, `${rel} does not call raw proc APIs`);
  assert.equal(/\benum\s+Status\b/u.test(code), false, `${rel} reuses obr.sys.status`);
}
for (const token of [
  "struct DateTime",
  "deRfun isLeapYear(long year): boolean;",
  "deRfun daysInMonth(long year, long month): long;",
  "deRfun fromEpochSeconds(long seconds): obr::calendar::DateTime;",
  "deRfun fromEpochMilliseconds(long milliseconds): obr::calendar::DateTime;",
  "@Fails deRfun toEpochSeconds(obr::calendar::DateTime value): long;",
  "@Fails deRfun toEpochMilliseconds(obr::calendar::DateTime value): long;",
  "@Fails deRfun formatIso(obr::calendar::DateTime value): string;",
  "@Fails deRfun parseIso(string text): obr::calendar::DateTime;",
]) {
  assert.ok(calendarMr.includes(token), `calendar declares ${token}`);
}
for (const token of [
  "struct ZoneTime",
  "const long MaxBytes = 65536L;",
  "@Fails deRfun load(string name): array[long];",
  "@Fails deRfun loadPath(string path): array[long];",
  "@Fails deRfun query(array[long] data, long epochSeconds): obr::zone::ZoneTime;",
  "@Fails deRfun offsetAt(array[long] data, long epochSeconds): long;",
  "@Fails deRfun isDstAt(array[long] data, long epochSeconds): boolean;",
  "@Fails deRfun abbreviationAt(array[long] data, long epochSeconds): string;",
]) {
  assert.ok(zoneMr.includes(token), `zone declares ${token}`);
}
assert.ok(calendarManifest.includes("module obr.time.calendar") && calendarManifest.includes("impl calendar.obr"));
assert.ok(calendarManifest.includes("impl ../sys/status.obr"));
assert.ok(zoneManifest.includes("module obr.time.zone") && zoneManifest.includes("impl zone.obr"));
for (const dep of ["impl calendar.obr", "impl ../fs/stream.obr", "impl ../abi/core.obr", "impl ../proc/proc.obr", "impl ../mem/heap.obr", "impl ../sys/status.obr"]) {
  assert.ok(zoneManifest.includes(dep), `zone manifest links ${dep}`);
}
assert.ok(zoneObr.includes("obr::stream::open(path, obr::stream::OpenRead)"));
assert.ok(zoneObr.includes("obr::stream::readBytes(fd, total, ask)?"));
assert.ok(zoneObr.includes("obr::stream::close(fd)"));
assert.ok(zoneObr.includes("Status::NotImplemented"), "v4 TZif is explicitly rejected");

/* ---------- manifest-linked guest compile probe ---------- */
const compileProbe = path.join(work, "manifest-probe.obr");
const compileProbeOutput = path.join(work, "manifest-probe.bin");
fs.writeFileSync(compileProbe, [
  "#VERSION 2",
  "import obr.time.calendar;",
  "import obr.time.zone;",
  "import obr.sys.status;",
  "deRfun main(): int {",
  "  obr::calendar::DateTime t = obr::calendar::fromEpochSeconds(0L);",
  "  if (t.year != 1970L) { return 1; }",
  "  try {",
  "    obr::zone::ZoneTime z = obr::zone::lookup(\"UTC\", 0L)?;",
  "    if (z.offset != 0L) { return 2; }",
  "  } catch (fail bad) { return 3; }",
  "  return 0;",
  "}",
  "",
].join("\n"), "utf8");
const probeResult = spawnSync(compiler, [
  compileProbe, "--legacy", "-pie", "-slot", "0",
  "-I", libRoot, "-I", memoryDir, "-I", motherboardDir,
  "-o", compileProbeOutput,
], { encoding: "utf8", timeout: 120000, windowsHide: true });
assert.equal(probeResult.status, 0, `manifest probe compile: ${probeResult.stderr || probeResult.stdout}`);
assert.ok(fs.statSync(compileProbeOutput).size > 0, "manifest probe produced an image");

/* ---------- native fixture generation ---------- */
const DATA_BASE_BITS = 200000000n;
const DATA_BASE_BYTE = Number(DATA_BASE_BITS / 8n);
let dataCursor = 0;
const zoneLayout = [];
for (const name of zoneNames) {
  const bytes = zoneData.get(name).bytes;
  zoneLayout.push({
    name,
    fd: zoneLayout.length + 1,
    byteOffset: dataCursor,
    bitOffset: Number(DATA_BASE_BITS) + dataCursor * 8,
    length: bytes.length,
  });
  dataCursor += bytes.length;
}
assert.ok(DATA_BASE_BITS + BigInt(dataCursor * 8) < 210000000n, "fixture data stays below fake slots");

/* calendar expected tables */
const epochCases = [
  0, -1, 1, 86399, 86400, -86400, -2208988800, 951782400,
  1710053999, 1710054000, 2147483647, 2147483648, 4102444800,
  253402300799, -62135596800, 1721044800,
];
const msCases = [
  0, -1, -999, 1710053999999, 1721044800123, -2208988800000,
  253402300799999, 951782400789,
];
const dateCases = [
  [1970, 1, 1], [1969, 12, 31], [2000, 2, 29], [2024, 3, 10],
  [1900, 1, 1], [2100, 1, 1], [9999, 12, 31], [1, 1, 1], [2023, 2, 28],
];
const parseCases = [
  ["2024-03-10T06:59:59", { year: 2024, month: 3, day: 10, hour: 6, minute: 59, second: 59, millisecond: 0 }],
  ["2024-03-10 06:59:59.5", { year: 2024, month: 3, day: 10, hour: 6, minute: 59, second: 59, millisecond: 500 }],
  ["2024-02-29", { year: 2024, month: 2, day: 29, hour: 0, minute: 0, second: 0, millisecond: 0 }],
  ["2024-02-29T12:34", { year: 2024, month: 2, day: 29, hour: 12, minute: 34, second: 0, millisecond: 0 }],
  ["2024-03-10T08:00:00+01:30", { utc: true, local: "2024-03-10T08:00:00", offsetMinutes: 90 }],
  ["2024-03-10T06:00:00-02:00", { utc: true, local: "2024-03-10T06:00:00", offsetMinutes: -120 }],
  ["2023-12-31T23:30:00-02:00", { utc: true, local: "2023-12-31T23:30:00", offsetMinutes: -120 }],
  ["2024-01-01T00:30:00+02:00", { utc: true, local: "2024-01-01T00:30:00", offsetMinutes: 120 }],
  ["2024-03-10T06:59:59.05Z", { year: 2024, month: 3, day: 10, hour: 6, minute: 59, second: 59, millisecond: 50 }],
];
const parseBad = [
  "2023-02-29T00:00:00",
  "2024-13-01T00:00:00",
  "2024-00-01T00:00:00",
  "2024-01-32T00:00:00",
  "2024-01-01T24:00:00",
  "2024-01-01T00:60:00",
  "2024-01-01T00:00:60",
  "2024-01-01T00:00:00.1234",
  "2024-01-01T00:00:00+1:00",
  "2024-01-01T00:00:00+24:00",
  "2024-01-01T00:00:00Zx",
  "2024-1-01",
  "2024-01-01T00:0",
  "2024-01-01X00:00:00",
];

const gen = [];
gen.push("#VERSION 2");
gen.push("import memory;");
gen.push("import fixture;");
gen.push(fixtureBody(calendarObr));
gen.push(fixtureBody(zoneObr));
gen.push(`
const long FakeOpenStatus = 210000000L;
const long FakeReadStatus = 210000064L;
const long FakeCloseStatus = 210000128L;
const long FakeOpenCalls = 210000192L;
const long FakeReadCalls = 210000256L;
const long FakeCloseCalls = 210000320L;
const long FakeLastFlags = 210000384L;
deRfun fakeRead(long slot): long { return memory::load64(slot); }
deRfun fakeWrite(long slot, long value): void { memory::store64(value, slot); }
deRfun fakeReset(long openStatus, long readStatus, long closeStatus): void {
  fakeWrite(FakeOpenStatus, openStatus);
  fakeWrite(FakeReadStatus, readStatus);
  fakeWrite(FakeCloseStatus, closeStatus);
  fakeWrite(FakeOpenCalls, 0L);
  fakeWrite(FakeReadCalls, 0L);
  fakeWrite(FakeCloseCalls, 0L);
  fakeWrite(FakeLastFlags, -1L);
}
deRfun fakeZoneBase(long fd): long {
`);
for (const item of zoneLayout) gen.push(`  if (fd == ${item.fd}L) { return ${item.bitOffset}L; }`);
gen.push(`  if (fd == 90L) { return 200000000L; }
  return 0L;
}
deRfun fakeZoneLength(long fd): long {
`);
for (const item of zoneLayout) gen.push(`  if (fd == ${item.fd}L) { return ${item.length}L; }`);
gen.push(`  if (fd == 90L) { return ${zoneLayout[0].length}L; }
  return 0L;
}
deRfun obr::stream::open(string path, long flags): long {
  fakeWrite(FakeOpenCalls, fakeRead(FakeOpenCalls) + 1L);
  fakeWrite(FakeLastFlags, flags);
  long forced = fakeRead(FakeOpenStatus);
  if (forced != 0L) { return forced; }
`);
for (const item of zoneLayout) gen.push(`  if (path == "/usr/share/zoneinfo/${item.name}") { return ${item.fd}L; }`);
gen.push(`  if (path == "/fixture/utc") { return 90L; }
  return -2L;
}
@Fails deRfun obr::stream::readBytes(long fd, long offset, long count): array[long] {
  fakeWrite(FakeReadCalls, fakeRead(FakeReadCalls) + 1L);
  long forced = fakeRead(FakeReadStatus);
  if (forced != 0L) { throw fail.of((obr::status::Status)forced); }
  long base = fakeZoneBase(fd);
  long total = fakeZoneLength(fd);
  if (base == 0L) { throw fail.of(obr::status::Status::BadHandle); }
  long available = total - offset;
  if (offset < 0L) { throw fail.of(obr::status::Status::Invalid); }
  if (available < 0L) { available = 0L; }
  long got = count < available ? count : available;
  if (got < 0L) { got = 0L; }
  array[long] out = new array[long](got);
  long at = 0L;
  while (at < got) {
    long unit = memory::loadOctet(base + (offset + at) * 8L) & 255L;
    out[(int)at] = unit;
    at = at + 1L;
  }
  return out;
}
deRfun obr::stream::close(long fd): long {
  fakeWrite(FakeCloseCalls, fakeRead(FakeCloseCalls) + 1L);
  return fakeRead(FakeCloseStatus);
}
deRfun checkLeap(long code, long year, long expected): int {
  long got = 0L;
  if (obr::calendar::isLeapYear(year)) { got = 1L; }
  if (got != expected) { return (int)code; }
  return 0;
}
deRfun checkMonthDays(long code, long year, long month, long expected): int {
  if (obr::calendar::daysInMonth(year, month) != expected) { return (int)code; }
  return 0;
}
deRfun checkFields(long code, long sec, long y, long mo, long d, long h, long mi, long s, long wd, long yd): int {
  obr::calendar::DateTime t = obr::calendar::fromEpochSeconds(sec);
  if (t.year != y || t.month != mo || t.day != d || t.hour != h || t.minute != mi
      || t.second != s || t.millisecond != 0L || t.weekday != wd || t.yearday != yd) {
    return (int)code;
  }
  return 0;
}
deRfun checkMs(long code, long ms, long y, long mo, long d, long h, long mi, long s, long milli, long wd, long yd): int {
  obr::calendar::DateTime t = obr::calendar::fromEpochMilliseconds(ms);
  if (t.year != y || t.month != mo || t.day != d || t.hour != h || t.minute != mi
      || t.second != s || t.millisecond != milli || t.weekday != wd || t.yearday != yd) {
    return (int)code;
  }
  return 0;
}
@Fails deRfun checkRoundtripSeconds(long code, long sec): int {
  obr::calendar::DateTime t = obr::calendar::fromEpochSeconds(sec);
  long back = obr::calendar::toEpochSeconds(t)?;
  if (back != sec) { return (int)code; }
  return 0;
}
@Fails deRfun checkRoundtripMillis(long code, long ms): int {
  obr::calendar::DateTime t = obr::calendar::fromEpochMilliseconds(ms);
  long back = obr::calendar::toEpochMilliseconds(t)?;
  if (back != ms) { return (int)code; }
  return 0;
}
@Fails deRfun checkCivil(long code, long y, long mo, long d, long days, long wd, long yd): int {
  long gotDays = obr::calendar::daysFromCivil(y, mo, d)?;
  long gotWd = obr::calendar::weekday(y, mo, d)?;
  long gotYd = obr::calendar::dayOfYear(y, mo, d)?;
  if (gotDays != days || gotWd != wd || gotYd != yd) { return (int)code; }
  return 0;
}
@Fails deRfun checkFormat(long code, long ms, string expectedIso, string expectedMillis): int {
  obr::calendar::DateTime t = obr::calendar::fromEpochMilliseconds(ms);
  string iso = obr::calendar::formatIso(t)?;
  string isoMs = obr::calendar::formatIsoMillis(t)?;
  if (iso != expectedIso || isoMs != expectedMillis) { return (int)code; }
  return 0;
}
@Fails deRfun checkParse(long code, string input, long y, long mo, long d, long h, long mi, long s, long milli, long wd, long yd): int {
  obr::calendar::DateTime t = obr::calendar::parseIso(input)?;
  if (t.year != y || t.month != mo || t.day != d || t.hour != h || t.minute != mi
      || t.second != s || t.millisecond != milli || t.weekday != wd || t.yearday != yd) {
    return (int)code;
  }
  return 0;
}
deRfun expectParseBad(string text, long expected): int {
  try {
    obr::calendar::DateTime t = obr::calendar::parseIso(text)?;
    return 1;
  } catch (fail bad) {
    if (bad.code != expected) { return 2; }
  }
  return 0;
}
deRfun expectCivilBad(long y, long mo, long d): int {
  try {
    long value = obr::calendar::daysFromCivil(y, mo, d)?;
    return 1;
  } catch (fail bad) {
    if (bad.code != (long)obr::status::Status::Invalid) { return 2; }
  }
  try {
    long value2 = obr::calendar::weekday(y, mo, d)?;
    return 3;
  } catch (fail bad) {
    if (bad.code != (long)obr::status::Status::Invalid) { return 4; }
  }
  return 0;
}
deRfun expectYearBad(long y): int {
  obr::calendar::DateTime t;
  t.year = y; t.month = 1L; t.day = 1L; t.hour = 0L; t.minute = 0L; t.second = 0L; t.millisecond = 0L;
  t.weekday = 0L; t.yearday = 0L;
  try {
    long value = obr::calendar::toEpochSeconds(t)?;
    return 1;
  } catch (fail bad) {
    if (bad.code != (long)obr::status::Status::Invalid) { return 2; }
  }
  try {
    long value2 = obr::calendar::toEpochMilliseconds(t)?;
    return 3;
  } catch (fail bad) {
    if (bad.code != (long)obr::status::Status::Invalid) { return 4; }
  }
  return 0;
}
deRfun expectTimeBad(long y, long mo, long d, long h, long mi, long s, long milli): int {
  obr::calendar::DateTime t;
  t.year = y; t.month = mo; t.day = d; t.hour = h; t.minute = mi; t.second = s; t.millisecond = milli;
  t.weekday = 0L; t.yearday = 0L;
  try {
    long value = obr::calendar::toEpochSeconds(t)?;
    return 1;
  } catch (fail bad) {
    if (bad.code != (long)obr::status::Status::Invalid) { return 2; }
  }
  try {
    long value2 = obr::calendar::toEpochMilliseconds(t)?;
    return 3;
  } catch (fail bad) {
    if (bad.code != (long)obr::status::Status::Invalid) { return 4; }
  }
  try {
    string value3 = obr::calendar::formatIso(t)?;
    return 5;
  } catch (fail bad) {
    if (bad.code != (long)obr::status::Status::Invalid) { return 6; }
  }
  return 0;
}
@Fails deRfun checkZoneAt(array[long] data, long sec, long offset, long dst, string abbr): int {
  obr::zone::ZoneTime z = obr::zone::query(data, sec)?;
  if (z.offset != offset || z.isDst != dst || z.abbreviation != abbr) { return 1; }
  return 0;
}
`);

let nextCode = 1000;
gen.push(`@Fails deRfun checkCalendar(): int {
  int r = 0;
`);
for (const [year, expected] of [[2000, 1], [1900, 0], [2024, 1], [2023, 0], [2100, 0], [0, 1], [-4, 1], [-100, 0]]) {
  gen.push(`  r = checkLeap(${nextCode++}L, ${year}L, ${expected}L); if (r != 0) { return r; }`);
}
for (const [year, month, expected] of [[2024, 2, 29], [2023, 2, 28], [2024, 4, 30], [2024, 12, 31], [2024, 0, 0], [2024, 13, 0]]) {
  gen.push(`  r = checkMonthDays(${nextCode++}L, ${year}L, ${month}L, ${expected}L); if (r != 0) { return r; }`);
}
for (const sec of epochCases) {
  const t = fromMsRef(sec * 1000);
  gen.push(`  r = checkFields(${nextCode++}L, ${sec}L, ${t.year}L, ${t.month}L, ${t.day}L, ${t.hour}L, ${t.minute}L, ${t.second}L, ${t.weekday}L, ${t.yearday}L); if (r != 0) { return r; }`);
  gen.push(`  r = checkRoundtripSeconds(${nextCode++}L, ${sec}L)?; if (r != 0) { return r; }`);
}
for (const ms of msCases) {
  const t = fromMsRef(ms);
  gen.push(`  r = checkMs(${nextCode++}L, ${ms}L, ${t.year}L, ${t.month}L, ${t.day}L, ${t.hour}L, ${t.minute}L, ${t.second}L, ${t.millisecond}L, ${t.weekday}L, ${t.yearday}L); if (r != 0) { return r; }`);
  gen.push(`  r = checkRoundtripMillis(${nextCode++}L, ${ms}L)?; if (r != 0) { return r; }`);
}
for (const [year, month, day] of dateCases) {
  const ms = toMsRef({ year, month, day, hour: 0, minute: 0, second: 0, millisecond: 0 });
  const days = floorDivRef(ms, 86400000);
  const t = fromMsRef(ms);
  gen.push(`  r = checkCivil(${nextCode++}L, ${year}L, ${month}L, ${day}L, ${days}L, ${t.weekday}L, ${t.yearday}L)?; if (r != 0) { return r; }`);
}
for (const [ms, iso, isoMs] of [
  [0, "1970-01-01T00:00:00", "1970-01-01T00:00:00.000"],
  [1710053999999, "2024-03-10T06:59:59", "2024-03-10T06:59:59.999"],
  [-1, "1969-12-31T23:59:59", "1969-12-31T23:59:59.999"],
  [-62135596800000, "0001-01-01T00:00:00", "0001-01-01T00:00:00.000"],
  [253402300799999, "9999-12-31T23:59:59", "9999-12-31T23:59:59.999"],
]) {
  gen.push(`  r = checkFormat(${nextCode++}L, ${ms}L, ${JSON.stringify(iso)}, ${JSON.stringify(isoMs)})?; if (r != 0) { return r; }`);
}
for (const [input, spec] of parseCases) {
  let parts;
  if (spec.utc) {
    const parsedLocal = fromIsoParts(spec.local);
    parts = fromMsRef(toMsRef(parsedLocal) - spec.offsetMinutes * 60000);
  } else if (typeof spec.year === "number") {
    const base = { year: spec.year, month: spec.month, day: spec.day, hour: spec.hour, minute: spec.minute, second: spec.second, millisecond: spec.millisecond };
    parts = { ...base, weekday: fromMsRef(toMsRef({ ...base, hour: 0, minute: 0, second: 0, millisecond: 0 })).weekday, yearday: yeardayRef(base.year, base.month, base.day) };
  } else {
    const parsed = fromIsoParts(input);
    parts = { ...parsed, weekday: fromMsRef(toMsRef({ ...parsed, hour: 0, minute: 0, second: 0, millisecond: 0 })).weekday, yearday: yeardayRef(parsed.year, parsed.month, parsed.day) };
  }
  gen.push(`  r = checkParse(${nextCode++}L, ${JSON.stringify(input)}, ${parts.year}L, ${parts.month}L, ${parts.day}L, ${parts.hour}L, ${parts.minute}L, ${parts.second}L, ${parts.millisecond}L, ${parts.weekday}L, ${parts.yearday}L)?; if (r != 0) { return r; }`);
}
for (const bad of parseBad) {
  gen.push(`  if (expectParseBad(${JSON.stringify(bad)}, -22L) != 0) { return ${nextCode++}; }`);
}
for (const [y, mo, d] of [[2023, 2, 29], [2024, 13, 1], [2024, 0, 1], [2024, 4, 31]]) {
  gen.push(`  if (expectCivilBad(${y}L, ${mo}L, ${d}L) != 0) { return ${nextCode++}; }`);
}
for (const parts of [
  [2024, 13, 1, 0, 0, 0, 0], [2023, 2, 29, 0, 0, 0, 0], [2024, 1, 1, 24, 0, 0, 0],
  [2024, 1, 1, 0, 60, 0, 0], [2024, 1, 1, 0, 0, 60, 0], [2024, 1, 1, 0, 0, 0, 1000],
]) {
  gen.push(`  if (expectTimeBad(${parts[0]}L, ${parts[1]}L, ${parts[2]}L, ${parts[3]}L, ${parts[4]}L, ${parts[5]}L, ${parts[6]}L) != 0) { return ${nextCode++}; }`);
}
gen.push(`  if (expectYearBad(-292000001000L) != 0) { return ${nextCode++}; }`);
const zoneTimes = [
  0, -2208988800, 946684800, 1705320000, 1710053999, 1710054000,
  1721044800, 1730613599, 1730613600, 2147483647, 2147483648,
  2525860800, 2533636800, 2541499200, 2549448000, 4102444800,
];
const zoneCaseBase = 5000;
gen.push(`  return 0;
}
@Fails deRfun checkZones(): int {
  int r = 0;
  long version = 0L;
  long i = 0L;
  array[long] data = null;
  array[long] secs = new array[long](${zoneTimes.length}L);
  array[long] offsets = new array[long](${zoneTimes.length}L);
  array[long] dsts = new array[long](${zoneTimes.length}L);
  array[string] abbrs = new array[string](${zoneTimes.length}L);
`);
for (let zoneIndex = 0; zoneIndex < zoneLayout.length; zoneIndex += 1) {
  const item = zoneLayout[zoneIndex];
  const ref = zoneData.get(item.name).ref;
  const expected = zoneTimes.map((sec) => queryTzifRef(ref, sec));
  gen.push(`  data = obr::zone::load(${JSON.stringify(item.name)})?;`);
  gen.push(`  if ((long)length(data) != ${item.length}L) { return ${nextCode++}; }`);
  gen.push(`  version = obr::zone::version(data)?; if (version != ${ref.version}L) { return ${nextCode++}; }`);
  for (let index = 0; index < zoneTimes.length; index += 1) {
    const wanted = expected[index];
    gen.push(`  secs[${index}] = ${zoneTimes[index]}L; offsets[${index}] = ${wanted.offset}L; dsts[${index}] = ${wanted.isDst}L; abbrs[${index}] = ${JSON.stringify(wanted.abbreviation)};`);
  }
  gen.push(`  i = 0L;
  while (i < ${zoneTimes.length}L) {
    r = checkZoneAt(data, secs[(int)i], offsets[(int)i], dsts[(int)i], abbrs[(int)i])?;
    if (r != 0) { return ${zoneCaseBase + zoneIndex * 100} + (int)i; }
    i = i + 1L;
  }`);
}
gen.push(`  array[long] utcData = obr::zone::load("UTC")?;
  obr::zone::ZoneTime one = obr::zone::query(utcData, 0L)?;
  if (one.offset != 0L || one.isDst != 0L || one.abbreviation != "UTC") { return ${nextCode++}; }
  long offsetProbe = obr::zone::offsetAt(utcData, 0L)?;
  if (offsetProbe != 0L) { return ${nextCode++}; }
  if (obr::zone::isDstAt(utcData, 0L)) { return ${nextCode++}; }
  string abbreviationProbe = obr::zone::abbreviationAt(utcData, 0L)?;
  if (abbreviationProbe != "UTC") { return ${nextCode++}; }
  obr::zone::ZoneTime looked = obr::zone::lookup("America/New_York", 1721044800L)?;
  if (looked.offset != -14400L || looked.isDst != 1L || looked.abbreviation != "EDT") { return ${nextCode++}; }
  return 0;
}
@Fails deRfun checkZoneErrors(): int {
  fakeReset(0L, 0L, 0L);
  array[long] data = obr::zone::load("UTC")?;
  if (fakeRead(FakeOpenCalls) != 1L || fakeRead(FakeCloseCalls) != 1L) { return ${nextCode++}; }
  if (fakeRead(FakeLastFlags) != obr::stream::OpenRead) { return ${nextCode++}; }
  array[long] viaPath = obr::zone::loadPath("/fixture/utc")?;
  if ((long)length(viaPath) != ${zoneLayout[0].length}L) { return ${nextCode++}; }

  fakeReset(0L, 0L, 0L);
  try {
    array[long] badName = obr::zone::load("../etc/passwd")?;
    return ${nextCode++};
  } catch (fail bad) {
    if (bad.code != (long)obr::status::Status::Invalid) { return ${nextCode++}; }
  }
  if (fakeRead(FakeOpenCalls) != 0L || fakeRead(FakeCloseCalls) != 0L) { return ${nextCode++}; }

  fakeReset(-2L, 0L, 0L);
  try {
    array[long] missing = obr::zone::load("UTC")?;
    return ${nextCode++};
  } catch (fail bad) {
    if (bad.code != (long)obr::status::Status::Missing) { return ${nextCode++}; }
  }
  if (fakeRead(FakeOpenCalls) != 1L || fakeRead(FakeCloseCalls) != 0L) { return ${nextCode++}; }

  fakeReset(0L, -5L, 0L);
  try {
    array[long] readFail = obr::zone::load("UTC")?;
    return ${nextCode++};
  } catch (fail bad) {
    if (bad.code != (long)obr::status::Status::Io) { return ${nextCode++}; }
  }
  if (fakeRead(FakeCloseCalls) != 1L) { return ${nextCode++}; }

  fakeReset(0L, 0L, -16L);
  try {
    array[long] closeFail = obr::zone::load("UTC")?;
    return ${nextCode++};
  } catch (fail bad) {
    if (bad.code != (long)obr::status::Status::Busy) { return ${nextCode++}; }
  }
  if (fakeRead(FakeCloseCalls) != 1L) { return ${nextCode++}; }

  fakeReset(0L, -5L, -16L);
  try {
    array[long] preserveFail = obr::zone::load("UTC")?;
    return ${nextCode++};
  } catch (fail bad) {
    if (bad.code != (long)obr::status::Status::Io) { return ${nextCode++}; }
  }
  if (fakeRead(FakeCloseCalls) != 1L) { return ${nextCode++}; }

  fakeReset(0L, 0L, 0L);
  array[long] unit = obr::zone::load("UTC")?;
  array[long] shortData = new array[long](40);
  long i = 0L;
  while (i < 40L) { shortData[(int)i] = unit[(int)i]; i = i + 1L; }
  try {
    obr::zone::ZoneTime truncated = obr::zone::query(shortData, 0L)?;
    return ${nextCode++};
  } catch (fail bad) {
    if (bad.code != (long)obr::status::Status::Invalid) { return ${nextCode++}; }
  }
  array[long] oversized = new array[long](1);
  oversized[0] = 256L;
  try {
    obr::zone::ZoneTime badByte = obr::zone::query(oversized, 0L)?;
    return ${nextCode++};
  } catch (fail bad) {
    if (bad.code != (long)obr::status::Status::Invalid) { return ${nextCode++}; }
  }
  unit[4] = 52L;
  try {
    obr::zone::ZoneTime v4 = obr::zone::query(unit, 0L)?;
    return ${nextCode++};
  } catch (fail bad) {
    if (bad.code != (long)obr::status::Status::NotImplemented) { return ${nextCode++}; }
  }
  try {
    long version = obr::zone::version(unit)?;
    return ${nextCode++};
  } catch (fail bad) {
    if (bad.code != (long)obr::status::Status::NotImplemented) { return ${nextCode++}; }
  }
  unit[4] = 50L;
  unit[0] = 0L;
  try {
    obr::zone::ZoneTime badMagic = obr::zone::query(unit, 0L)?;
    return ${nextCode++};
  } catch (fail bad) {
    if (bad.code != (long)obr::status::Status::Invalid) { return ${nextCode++}; }
  }
  return 0;
}
deRfun main(): int {
  fakeReset(0L, 0L, 0L);
  try {
    int first = checkCalendar()?;
    if (first != 0) { return first; }
    int second = checkZones()?;
    if (second != 0) { return second; }
    int third = checkZoneErrors()?;
    if (third != 0) { return third; }
    return 0;
  } catch (fail bad) {
    return 200000 + (int)(0L - bad.code);
  }
}
`);

function fromIsoParts(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/u.exec(text);
  assert.ok(match, `reference ISO local parse ${text}`);
  const fraction = match[7] ? Number(match[7].padEnd(3, "0")) : 0;
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4] ?? "0"),
    minute: Number(match[5] ?? "0"),
    second: Number(match[6] ?? "0"),
    millisecond: fraction,
  };
}

/* ---------- bundle native runtime and execute fixture ---------- */
const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const nativeFaultDetail = Run.Hardware.Cpu.nativeFaultDetail;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "time-calendar-zone-native-entry.ts",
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
  fs.writeFileSync(path.join(work, "fixture.mr"), [
    read(path.join(lib, "sys/status.mr")),
    read(path.join(lib, "fs/stream.mr")),
    calendarMr,
    zoneMr,
  ].join("\n"), "utf8");
  const input = path.join(work, "time-calendar-zone-native.obr");
  const output = path.join(work, "time-calendar-zone-native");
  fs.writeFileSync(input, gen.join("\n"), "utf8");
  const compiled = spawnSync(compiler, [
    input, "--legacy", "-slot", "0", "-I", memoryDir, "-o", output,
  ], { encoding: "utf8", timeout: 120000, windowsHide: true });
  assert.equal(compiled.status, 0, compiled.stderr || compiled.stdout);
  const image = fs.readFileSync(output);
  assert.equal(image.subarray(0, 4).toString("ascii"), "ZNB1", "native fixture uses the native executor");

  const memory = new Uint8Array(32 * 1024 * 1024);
  memory.set(image, 0);
  for (const item of zoneLayout) {
    memory.set(zoneData.get(item.name).bytes, DATA_BASE_BYTE + item.byteOffset);
  }
  const result = runNative(fresh(96n), {
    limitBit: BigInt(memory.length) * 8n,
    load: (bit) => memory[Number(bit / 8n)] ?? 0,
    store: (bit, value) => { memory[Number(bit / 8n)] = value & 255; },
  }, 100_000_000);
  assert.equal(result.kind, "halt", nativeFaultDetail?.() ?? "native fault");
  const code = Number(BigInt.asIntN(64, result.state.reg[0]));
  assert.equal(code, 0, `calendar/timezone fixture exit code ${String(code)}`);
  console.log(`time-calendar-zone: ${String(zoneNames.length)} real TZif zones, calendar roundtrips, ISO parse/format, footer rules, streaming and error paths ok`);
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
