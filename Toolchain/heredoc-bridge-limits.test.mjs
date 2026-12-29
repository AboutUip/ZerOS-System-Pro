/**
 * L69: here-documents use heap-backed metadata and growable body buffers
 * (no 4-total / 2-per-command / 128-byte delimiter / 4096-byte body caps),
 * and the host bridge + host shell transport no longer reject commands at
 * 8192 characters (including >64 KiB WebSocket frames).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const parse = read("ZerOS-PRO/Resource/App/sh/Parse/parse.obr");
const parseMr = read("ZerOS-PRO/Resource/App/sh/Parse/parse.mr");
const run = read("ZerOS-PRO/Resource/App/sh/Run/run.obr");
const runMr = read("ZerOS-PRO/Resource/App/sh/Run/run.mr");
const sh = read("ZerOS-PRO/Resource/App/sh/sh.obr");
const editCheck = read("ZerOS-PRO/Resource/App/sh/edit-check.obr");
const span = read("ZerOS-PRO/Resource/App/sh/Layout/span.obr");
const spanMr = read("ZerOS-PRO/Resource/App/sh/Layout/span.mr");
const bjob = read("ZerOS-PRO/Resource/App/sh/Builtin/bjob.obr");
const shellbridge = read("ZerOS-PRO/Kernel/Drv/shellbridge.obr");
const hostsh = read("ZerOS-PRO/Resource/Bin/hostsh.obr");
const shellConfig = read("ZerOS-PRO/Hardware/Shell/Config/ShellConfig.ts");
const serve = read("ZerOS-PRO/Hardware/Shell/Server/serve.mjs");
const usage = read("ZerOS-PRO/Hardware/Shell/Docs/Usage.md");

/* Parser metadata is a heap linked list; no fixed total/per-command/word caps. */
const takeHere = parse.slice(parse.indexOf("deRfun takeHere("), parse.indexOf("/* hdWait 为 1"));
assert.ok(takeHere.length > 100, "takeHere found");
assert.ok(takeHere.includes("parseAlloc(512L + wordLen * 8L)"), "descriptor and delimiter allocated from heap");
assert.ok(takeHere.includes("memory::store64(-1L, node + 448L)"), "descriptor carries its own read fd");
assert.equal(/total\s*>=\s*4L/.test(takeHere), false, "total-4 heredoc cap retired");
assert.equal(takeHere.includes("hdFor"), false, "per-command-2 heredoc check retired");
assert.equal(takeHere.includes("wordLen > 128L"), false, "128-byte delimiter cap retired");
assert.ok(parse.includes("deRfun parseReset(long out): void"), "parseReset initializes the dynamic header");
assert.ok(parse.includes("deRfun hdSlot(long out, long index): long"), "hdSlot walks the linked descriptors");
assert.ok(parse.includes("deRfun hdFd(long out, long index): long"), "read fd lives on the descriptor");
assert.ok(parse.includes("deRfun parseFree(long block, long size): void"), "previous line allocations are freed");
assert.ok(parse.includes("if (put != 0L) {\n          return put;\n        }"), "parseLine propagates allocation failure code 2");
assert.equal(parseMr.includes("deRfun parseReset(long out): void;"), true);
assert.ok(parseMr.includes("deRfun hdBodyAddr(long out, long index): long;"));
assert.ok(parseMr.includes("deRfun hdBodyCap(long out, long index): long;"));
assert.ok(parseMr.includes("deRfun hdLast(long out, long cmd): long;"));

/* Body buffers double in heap and are piped directly; no 4x4096 body table. */
assert.equal(run.includes("bodyAt("), false, "fixed bodyAt slot table retired");
assert.equal(run.includes("appendBody("), false, "fixed appendBody helper retired");
assert.equal(run.includes("4096L"), false, "run has no fixed 4096 body cap");
assert.ok(run.includes("deRfun absorbLine(long home, long state, long out, long index, long* tooBig): long"));
assert.ok(run.includes("long grown = next + next;"), "body capacity doubles");
assert.ok(run.includes("obr::proc::alloc(home, next * 8L)"), "grown body allocates from task heap");
assert.ok(run.includes("obr::proc::free(home, addr, cap * 8L)"), "old body block released after growth");
assert.ok(run.includes("obr::proc::writeFrom(home, writing, 0L, addr, count)"), "body streams directly into pipe service 79");
assert.ok(run.includes("hdBodyAddr(out, live)") && run.includes("hdBodyLen(out, live)"), "run consumes descriptor body address/length");
assert.ok(run.includes("closeHere(home, out)") && run.includes("hdSetFd(out, live, hereFd)"), "descriptor fd lifecycle replaces 4-slot work table");
assert.ok(runMr.includes("deRfun absorbLine(long home, long state, long out, long index, long* tooBig): long;"));
assert.equal(/hereFdAt/.test(span + spanMr + run), false, "fixed 4-entry hereFdAt table retired");
assert.ok(bjob.includes("parseReset(pool + runSlot * 393216L)"), "all four nested parse slots initialize dynamic headers");
assert.ok(sh.includes("parseReset(out);"), "interactive shell initializes dynamic header");
assert.ok(sh.includes("absorbLine(home, state, out, hdCursor, &tooBig)"), "shell passes home to dynamic body collector");
assert.ok(sh.includes('say(home, work, "sh: out of memory\\n")'), "shell distinguishes allocation failure");
assert.ok(editCheck.includes("parseReset(out);"), "edit-check initializes parse header");
assert.ok(editCheck.includes('feedCmd("cat <<A <<B <<C", 0L) == 0L && hdCount(out) == 3L'));
assert.ok(editCheck.includes('feedCmd("cat <<A <<B; cat <<C <<D; cat <<E <<F", 0L) == 0L && hdCount(out) == 6L'));

/* Bridge/kernel/host limits removed. */
assert.equal(shellbridge.includes("8192L"), false, "shellbridge has no 8192 command cap");
assert.ok(shellbridge.includes("commandAt < 0L || commandLen < 1L"), "shellbridge keeps only non-empty/address basics");
assert.equal(hostsh.includes("8192L"), false, "hostsh has no 8192 encode cap");
assert.ok(hostsh.includes("obr::text::span(command)"), "hostsh measures encoded command length");
assert.ok(hostsh.includes("obr::proc::alloc(home, len * 8L)"), "hostsh allocates command buffer by actual length");
assert.ok(hostsh.includes("obr::proc::free(home, cmdBits, len * 8L)"), "hostsh releases command buffer");
assert.equal(shellConfig.includes("CommandMax"), false, "ShellConfig no longer publishes CommandMax 8192");
assert.equal(shellConfig.includes("8192"), false, "ShellConfig has no 8192 command cap");
assert.equal(serve.includes("CommandMax"), false, "serve.mjs no longer rejects with CommandMax");
assert.equal(serve.includes("8192"), false, "serve.mjs has no 8192 command cap");
assert.ok(serve.includes("header.writeBigUInt64BE(BigInt(payload.length), 2)"), "server sends >64 KiB WebSocket frames");
assert.ok(serve.includes("const wide = buffer.readBigUInt64BE(2)"), "server receives >64 KiB WebSocket frames");
assert.ok(serve.includes("if (command === null || command.length < 1)"), "server rejects only missing/empty command");
assert.equal(usage.includes("长于 8192"), false, "usage docs no longer claim 8192 character rejection");

/* Real host bridge behavior across >8192 and >65535 command lengths. */
const { startShellServer } = await import(pathToFileURL(path.join(repo, "ZerOS-PRO/Hardware/Shell/Server/serve.mjs")).href);
const listening = await startShellServer(0);
function requestExec(port, requestPath, method = "GET") {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: "127.0.0.1", port, method, path: requestPath, headers: { Connection: "close" } },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        });
      },
    );
    request.on("error", reject);
    request.end();
  });
}
function execLarge(port, command) {
  return requestExec(port, `/exec?command=${encodeURIComponent(command)}`);
}
try {
  const missing = await requestExec(listening.port, "/exec");
  assert.equal(missing.status, 400, "missing command rejected");
  const empty = await execLarge(listening.port, "");
  assert.equal(empty.status, 400, "empty command rejected");
  const wrongMethod = await requestExec(listening.port, "/exec?command=id", "POST");
  assert.equal(wrongMethod.status, 405, "POST rejected");
  const wrongPath = await requestExec(listening.port, "/nope");
  assert.equal(wrongPath.status, 405, "wrong path rejected");

  const socket = new WebSocket(`ws://127.0.0.1:${String(listening.port)}/session`);
  const seen = [];
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    seen.push(message.command);
    socket.send(JSON.stringify({
      type: "result",
      id: message.id,
      code: 0,
      stdout: message.command,
      stderr: "",
    }));
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", () => resolve());
    socket.addEventListener("error", () => reject(new Error("session failed")));
  });

  const over8192 = "a".repeat(12000);
  const first = await execLarge(listening.port, over8192);
  assert.equal(first.status, 200);
  assert.equal(first.body.stdout, over8192, "12000-char command preserved end-to-end");
  assert.equal(seen[0], over8192);

  const over65535 = "b".repeat(70000);
  const second = await execLarge(listening.port, over65535);
  assert.equal(second.status, 200);
  assert.equal(second.body.stdout, over65535, "70000-char command crosses 64-bit WebSocket frame boundary");
  assert.equal(seen[1], over65535);

  const unicode = "界".repeat(9000);
  const third = await execLarge(listening.port, unicode);
  assert.equal(third.status, 200);
  assert.equal(third.body.stdout, unicode, "9000-scalar UTF-8 command preserved");

  socket.close();
  await new Promise((resolve) => socket.addEventListener("close", () => resolve()));
} finally {
  await new Promise((resolve, reject) => {
    listening.server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

console.log("heredoc-bridge-limits: heap descriptors, growable bodies, no 4/2/128/4096 caps; bridge accepts 12k/70k/UTF-8 commands");
