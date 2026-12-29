/**
 * L67/L68: shell parsing and glob expansion use heap-grown structures with no
 * 32-argument / 64-byte-word / 16-command / 4-list / 128-candidate caps;
 * argv 128 entries + 8192 bytes and environment 128 entries + 16384 bytes are
 * enforced independently only at the execution/spawn ABI boundary.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const parse = read("ZEROS-PRO/Resource/App/sh/Parse/parse.obr");
const parseMr = read("ZEROS-PRO/Resource/App/sh/Parse/parse.mr");
const expand = read("ZEROS-PRO/Resource/App/sh/Expand/expand.obr");
const env = read("ZEROS-PRO/Resource/App/sh/Env/env.obr");
const envMr = read("ZEROS-PRO/Resource/App/sh/Env/env.mr");
const span = read("ZEROS-PRO/Resource/App/sh/Layout/span.obr");
const spanMr = read("ZEROS-PRO/Resource/App/sh/Layout/span.mr");
const run = read("ZEROS-PRO/Resource/App/sh/Run/run.obr");
const bcmd = read("ZEROS-PRO/Resource/App/sh/Builtin/bcmd.obr");
const bvar = read("ZEROS-PRO/Resource/App/sh/Builtin/bvar.obr");
const bcore = read("ZEROS-PRO/Resource/App/sh/Builtin/bcore.obr");
const sh = read("ZEROS-PRO/Resource/App/sh/sh.obr");
const spawn = read("ZEROS-PRO/Kernel/Exec/spawn.obr");
const argsCpp = read("Compiler/ObrCompiler/src/codegen/Args.cpp");
const xargs = read("ZEROS-PRO/Resource/Bin/xargs.obr");

/* L67 parser: dynamic lists/commands/arguments/words, no old shared layouts. */
for (const retired of [
  "argLimit", "extraMax", "extraStride", "argInline", "cmdStride", "lexScratchAt",
  "extraSlot", "200704L", "200640L", "6144L", "5824L", "1728L",
  "wordLen > 64L", "wordLen >= 64L", "wordLen >= 128L", "wordLen >= 160L",
  "lists >= 4L", "cmds >= 16L", "cmdIndex >= 16L",
]) {
  assert.equal(parse.includes(retired), false, `parse.obr retired ${retired}`);
}
for (const required of [
  "deRfun parseEnsureState(long out): long",
  "deRfun ensureWord(long out, long need): long",
  "deRfun cmdArgEnsure(long cmd): long",
  "deRfun addArg(long out, long cmdIndex, long len): long",
  "deRfun listAppend(long out, long joiner, long first): long",
  "deRfun cmdAppend(long out): long",
  "deRfun cmdIndexOf(long out, long cmd): long",
  "parseAlloc(128L + len * 16L)",
  "parseAlloc(next * 64L)",
]) {
  assert.ok(parse.includes(required), `parse.obr has ${required}`);
}
assert.equal(parse.includes("deRfun keepByte(long out, long index, long value, long literal): long"), true);
assert.ok(parse.includes("if (keepByte(out, wordLen, value, 1L) != 0L) {\n          return 2L;\n        }"));
assert.ok(parse.includes("if (keepByte(out, wordLen, value, 0L) != 0L) {\n      return 2L;\n    }"));
assert.ok(parse.includes("if (listCount(out) < 1L) {\n          return 1L;\n        }"));
assert.ok(parse.includes("deRfun argLiteral(long out, long cmdIndex, long argIndex, long byteIndex): long"));
assert.equal(parse.includes("byteIndex >= 64L"), false, "argLiteral no longer has 64-byte flag cap");
assert.equal(parse.includes("argc >= argLimit()"), false, "parser does not apply argv entry count");
assert.equal(parse.includes("used >= extraMax()"), false, "parser extra argument table retired");
assert.ok(parseMr.includes("deRfun cmdIndexOf(long out, long cmd): long;"));
assert.equal(parseMr.includes("cmdStride"), false, "cmdStride address-layout API retired");
assert.ok(parseMr.includes("deRfun parseLine(long src, long count, long out, long status): long;"));
assert.ok(sh.includes("parseReset(out);"));
assert.equal(sh.includes("obr::proc::alloc(home, 262144L)"), false, "shell parse root no longer reserves fixed 32 KiB table");

/* L67 expansion: heap candidate sets/components, ABI budget only when packing argv. */
for (const retired of [
  "count >= 128L", "used + len > 8192L", "argc > 128L",
  "count >= 32L", "69824L", "4288L", "180224L", "12288L",
]) {
  assert.equal(expand.includes(retired), false, `expand.obr retired ${retired}`);
}
for (const required of [
  "deRfun sideEnsureOffsets(long home, long side, long needEntries): long",
  "deRfun sideEnsureBytes(long home, long side, long needBytes): long",
  "deRfun compPush(long home, long comps, long start, long len, long meta): long",
  "deRfun sideDestroy(long home, long side): void",
  "obr::proc::alloc(home, 69632L)",
  "long which = cmdIndexOf(out, cmd);",
  "argEntryMax()",
  "argByteMax()",
]) {
  assert.ok(expand.includes(required), `expand.obr has ${required}`);
}
assert.ok(expand.includes("if (*count < 0L || *count >= argEntryMax() || len < 0L)"));
assert.ok(expand.includes("if (*used < 0L || *used > maxBytes || len > maxBytes - *used)"));
assert.ok(expand.includes("if (argc < 0L || argc > argEntryMax())"));
assert.ok(expand.includes("total > maxBytes - len"));
assert.ok(expand.includes("if (total > 8192L)") && expand.includes("if (cwdLen < 1L || cwdLen > 8192L)"));

/* L68 env: shell storage is dynamic; pack checks separate 128/16384 ABI before writing. */
for (const retired of [
  "envStride", "4736L", "nameLen > 64L", "valueLen > 512L",
  "count > 128L", "total + len > 16384L", "index > 64L",
]) {
  assert.equal(env.includes(retired), false, `env.obr retired ${retired}`);
}
for (const required of [
  "deRfun envEntryAt(long env, long index): long",
  "deRfun envGrow(long env): long",
  "deRfun copyEnv(long from, long to): long",
  "deRfun envClearEntries(long home, long env): void",
  "deRfun packEnv(long home, long env): long",
  "envEntryMax()", "envByteMax()",
  "if (total > maxBytes - len) {\n      return 1L;\n    }",
  "memory::move(at, node + 128L, nameLen)",
]) {
  assert.ok(env.includes(required), `env.obr has ${required}`);
}
assert.ok(env.includes("if (count < 0L || count > envEntryMax())"));
assert.ok(env.includes("if (count < 0L || count > envEntryMax() || total < 0L || total > envByteMax())"));
assert.ok(env.includes("if (sum != total) {\n    return 1L;\n  }"));
assert.ok(envMr.includes("deRfun copyEnv(long from, long to): long;"));
assert.equal(envMr.includes("copyEnv(long from, long to): void"), false);
assert.ok(span.includes("deRfun argEntryMax(): long {\n  return 128L;\n}"));
assert.ok(span.includes("deRfun argByteMax(): long {\n  return 8192L;\n}"));
assert.ok(span.includes("deRfun envEntryMax(): long {\n  return 128L;\n}"));
assert.ok(span.includes("deRfun envByteMax(): long {\n  return 16384L;\n}"));
assert.ok(spanMr.includes("deRfun argEntryMax(): long;") && spanMr.includes("deRfun envByteMax(): long;"));
const bcName = bcore.slice(bcore.indexOf("deRfun bcName("), bcore.indexOf("deRfun bcSay("));
assert.equal(bcName.includes("count > 64L"), false, "variable identifiers no longer cap at 64 bytes");
assert.ok(run.includes("if (packArgs(home, work, out, cmd, command) != 0L) {\n    say(home, work, \"sh: argument list too long\\n\");\n    return 1L;\n  }"));
assert.ok(run.includes("if (packEnv(home, envTmp) != 0L) {\n    say(home, work, \"sh: environment too large\\n\");\n    return 1L;\n  }"));
assert.ok(run.includes("if (copyEnv(env, envTmp) != 0L)"));
assert.ok(bcmd.includes("if (copyEnv(env, envTmp) != 0L)"));
const bsu = bvar.slice(bvar.indexOf("deRfun bsu("));
assert.equal(bsu.includes("cmd + 192L"), false, "su no longer reads inline command layout");
assert.equal(bsu.includes("cmd + 1728L"), false, "su uses cmdArgAt/cmdArgLen");

/* L68 ABI: kernel validates both windows before loader/fd effects and copies actual bytes only. */
for (const required of [
  "deRfun userArgsOk(long fromHome): long",
  "if (argc < 0L || argc > 128L || envc < 0L || envc > 128L)",
  "if (argBytes < 0L || argBytes > 8192L || envBytes < 0L || envBytes > 16384L)",
  "len > 8192L - sum",
  "len > 16384L - sum",
  "if (sum != argBytes)",
  "if (sum != envBytes)",
  "long fromHome = userHome(caller);",
  "if (userArgsOk(fromHome) == 0L) {\n    return -7L;\n  }",
  "memory::move(to, from, 16640L / 8L);",
  "memory::move(to + 16640L, from + 16640L, argBytes);",
  "memory::move(to + 82176L, from + 82176L, envBytes);",
]) {
  assert.ok(spawn.includes(required), `spawn.obr has ${required}`);
}
assert.equal(spawn.includes("213248L / 8L"), false, "spawn copies only actual argv/env bytes");
assert.equal(spawn.includes("memory::move(toHome + MachineWindowArgBlockBits, fromHome + MachineWindowArgBlockBits"), false);
assert.ok(spawn.indexOf("if (userArgsOk(fromHome) == 0L)") < spawn.indexOf("loaderInstall(core, launchPath, &size)"),
  "argument window validation precedes loader side effects");
assert.ok(spawn.indexOf("loaderInstall(core, launchPath, &size)") < spawn.indexOf("userCopyArgs(fromHome, childHome)"),
  "arg window is copied after loader install");
assert.ok(argsCpp.includes("emit(\"place r1, 128\");"));
assert.ok(argsCpp.includes("emit(\"place r1, 8192\");"));
assert.ok(xargs.includes("return 128L;") && xargs.includes("return 8192L;") && xargs.includes("return 16384L;"));

console.log("l67-l68-argv-budget: parser/expand/env dynamic heap storage; argv 128/8192 and env 128/16384 enforced independently at shell pack and kernel spawn before side effects");
